import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { makeTestAgent, makeTestLocalAgent, backupAndResetRegistry, restoreRegistry } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { getOsCommands } from '../src/os/index.js';
import { trackTreeKill } from '../src/utils/tree-kill-tracker.js';
import type { Agent, SSHExecResult } from '../src/types.js';

// A dispatch stopped on max_total_s must take down the agent's WHOLE process
// tree on the member -- including a grandchild that started its own process
// group and one whose parent already exited (re-parented to init) -- and
// nothing outside it. Driven with REAL timers against the REAL LocalStrategy
// running a harmless fake agent (node scripts, never a provider CLI) under the
// same FLEET_PID wrapper a provider launch gets (wrapPidCapture).

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

const { realExec } = vi.hoisted(() => ({
  realExec: { fn: null as null | ((cmd: string, t?: number, m?: number, p?: (pid: number) => void, s?: AbortSignal, o?: { llmDispatch?: boolean }) => Promise<SSHExecResult>) },
}));

vi.mock('../src/services/strategy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/strategy.js')>();
  return {
    ...actual,
    getStrategy: () => ({
      execCommand: (cmd: string, t?: number, m?: number, onPid?: (pid: number) => void, signal?: AbortSignal, o?: { llmDispatch?: boolean }) =>
        // The main dispatch passes onPidCaptured (and llmDispatch); setup/cleanup calls do not.
        onPid ? realExec.fn!(cmd, t, m, onPid, signal, o) : Promise.resolve({ stdout: '', stderr: '', code: 0 }),
      testConnection: vi.fn(),
      transferFiles: vi.fn(),
      close: vi.fn(),
    }),
  };
});

vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: vi.fn().mockReturnValue('.claude/agents/pm'),
}));

import { executePrompt } from '../src/tools/execute-prompt.js';

const isWindows = process.platform === 'win32';

/** Alive and not a zombie (a zombie is dead, it only waits for its reap). */
function isAlive(pid: number): boolean {
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  const stat = (r.stdout ?? '').trim();
  return stat !== '' && !stat.startsWith('Z');
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

// The fake agent: agent.js starts mid.js, which starts the grandchild.
//  own-group:  the grandchild is detached (setsid: its own session and
//              process group); mid.js stays alive.
//  reparented: the grandchild stays in the dispatch's process group; mid.js
//              exits at once, so the grandchild is re-parented to init and no
//              longer a descendant a parent-pid walk can find.
const AGENT_JS = `
const { spawn } = require('child_process');
const fs = require('fs');
const [mode, out] = process.argv.slice(2);
spawn(process.execPath, [__dirname + '/mid.js', mode, out], { stdio: 'ignore' });
fs.writeFileSync(out + '.agent', String(process.pid));
setInterval(() => {}, 1000);
`;
const MID_JS = `
const { spawn } = require('child_process');
const fs = require('fs');
const [mode, out] = process.argv.slice(2);
const gc = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], { stdio: 'ignore', detached: mode === 'own-group' });
fs.writeFileSync(out + '.gc', String(gc.pid));
fs.writeFileSync(out + '.mid', String(process.pid));
if (mode === 'reparented') { gc.unref(); process.exit(0); }
setInterval(() => {}, 1000);
`;

describe.skipIf(isWindows)('execute_prompt max_total_s reaps the whole member process tree (POSIX host)', () => {
  let tmpDir: string;
  let sibling: ChildProcess | undefined;
  const tracked: number[] = [];

  const readPid = (name: string): number | undefined => {
    try { return Number.parseInt(fs.readFileSync(path.join(tmpDir, `run.${name}`), 'utf8'), 10); } catch { return undefined; }
  };

  beforeEach(async () => {
    backupAndResetRegistry();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-reap-tree-'));
    fs.writeFileSync(path.join(tmpDir, 'agent.js'), AGENT_JS);
    fs.writeFileSync(path.join(tmpDir, 'mid.js'), MID_JS);
    tracked.length = 0;
  });

  afterEach(async () => {
    // Test-owned cleanup only: the sibling this test started, plus any pid of
    // the fake agent's tree the reaper failed to take (so a failing run does
    // not leak processes).
    for (const name of ['agent', 'mid', 'gc']) {
      const p = readPid(name);
      if (p !== undefined) tracked.push(p);
    }
    for (const p of tracked) {
      if (isAlive(p)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    }
    if (sibling && sibling.exitCode === null) sibling.kill('SIGKILL');
    sibling = undefined;
    restoreRegistry();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function runDispatch(mode: 'own-group' | 'reparented') {
    const actual = await vi.importActual<typeof import('../src/services/strategy.js')>('../src/services/strategy.js');
    const local: Agent = makeTestLocalAgent({ friendlyName: 'reaper-local', workFolder: tmpDir });
    const strategy = actual.getStrategy(local);
    const cmds = getOsCommands(local.os!);
    const out = path.join(tmpDir, 'run');
    // Ignore the provider command; run the fake agent under the same
    // FLEET_PID wrapper buildAgentPromptCommand puts around a provider CLI.
    const fake = cmds.wrapPidCapture(`"${process.execPath}" "${path.join(tmpDir, 'agent.js')}" ${mode} "${out}"`);
    realExec.fn = (_cmd, t, m, p, s, o) => {
      // execute_prompt marks its dispatch as an LLM dispatch (own process group).
      expect(o).toEqual({ llmDispatch: true });
      return strategy.execCommand(fake, t, m, p, s, o);
    };

    // A process the test starts OUTSIDE the dispatch: must survive the reap.
    sibling = spawn(process.execPath, ['-e', 'setInterval(function () {}, 1000)'], { stdio: 'ignore' });

    const member = makeTestAgent({ friendlyName: `reap-${mode}` });
    addAgent(member);
    return executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 4, max_total_s: 4 }) as Promise<{ structuredContent?: Record<string, unknown> }>;
  }

  const pgidOf = (pid: number): number =>
    Number.parseInt(spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim(), 10);

  for (const mode of ['own-group', 'reparented'] as const) {
    it(`${mode}: neither the agent nor its grandchild is alive after a max_total_time kill; a sibling is untouched`, async () => {
      const pending = runDispatch(mode);
      // While the dispatch runs: the tree is up and shaped as intended.
      expect(await waitFor(() => readPid('agent') !== undefined && readPid('gc') !== undefined && readPid('mid') !== undefined, 3000)).toBe(true);
      const agentPid = readPid('agent')!;
      const gcPid = readPid('gc')!;
      expect(isAlive(gcPid)).toBe(true);
      if (mode === 'own-group') {
        // The grandchild leads its own process group, apart from the agent's.
        expect(pgidOf(gcPid)).toBe(gcPid);
        expect(pgidOf(agentPid)).not.toBe(gcPid);
      } else {
        // Its parent is gone: no parent-pid walk from the agent reaches it.
        expect(await waitFor(() => !isAlive(readPid('mid')!), 3000)).toBe(true);
        expect(pgidOf(gcPid)).toBe(pgidOf(agentPid));
      }

      const result = await pending;
      expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_total_time' });

      // Within the kill's grace period (TERM, ~2s, then KILL).
      expect(await waitFor(() => !isAlive(agentPid!), 3000)).toBe(true);
      expect(await waitFor(() => !isAlive(gcPid!), 3000)).toBe(true);
      expect(await waitFor(() => !isAlive(readPid('mid')!), 3000)).toBe(true);

      // Not descended from the dispatch: still running.
      expect(sibling!.pid).toBeGreaterThan(0);
      expect(isAlive(sibling!.pid!)).toBe(true);
      // The whole tree went down, so no survivors are reported.
      expect(result.structuredContent?.reapSurvivors).toBeUndefined();
    }, 30_000);
  }
});

describe('execute_prompt reports tree-kill survivors in the structured result', () => {
  beforeEach(() => backupAndResetRegistry());
  afterEach(() => restoreRegistry());

  it('a max_total_time result carries reapSurvivors when the kill left processes alive', async () => {
    const member = makeTestAgent({ friendlyName: 'survivors' });
    addAgent(member);
    // Stand-in for the strategy's max_total timer: it kills the tree (here:
    // reports two survivors) and rejects the dispatch.
    realExec.fn = async () => {
      trackTreeKill(member.id, Promise.resolve([4242, 4343]));
      throw new Error('Command exceeded max total time of 1000ms');
    };
    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 1, max_total_s: 1 }) as { text: string; structuredContent?: Record<string, unknown> };
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_total_time', reapSurvivors: [4242, 4343] });
    expect(result.text).toContain('pid 4242, 4343');
  });

  it('no reapSurvivors field when the kill reported none', async () => {
    const member = makeTestAgent({ friendlyName: 'no-survivors' });
    addAgent(member);
    realExec.fn = async () => {
      trackTreeKill(member.id, Promise.resolve([]));
      throw new Error('Command exceeded max total time of 1000ms');
    };
    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 1, max_total_s: 1 }) as { structuredContent?: Record<string, unknown> };
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_total_time' });
    expect(result.structuredContent?.reapSurvivors).toBeUndefined();
  });
});
