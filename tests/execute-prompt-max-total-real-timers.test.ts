import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeTestAgent, makeTestLocalAgent, backupAndResetRegistry, restoreRegistry, decodePowerShellEncodedCommand } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import type { Agent, SSHExecResult } from '../src/types.js';

// GitHub #563 review: when timeout_s >= max_total_s the exec-level inactivity
// timer and the max-total timer come due together and the inactivity one
// (armed first) wins the tie. Driven here with REAL timers against the REAL
// LocalStrategy running a silent, harmless node child (never a provider CLI):
// the dispatch must still come back as the typed max_total_time error.

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

const { realExec } = vi.hoisted(() => ({
  realExec: { fn: null as null | ((cmd: string, t?: number, m?: number, p?: (pid: number) => void, s?: AbortSignal) => Promise<SSHExecResult>),
    kill: null as null | { cmd: () => string; run: (cmd: string) => Promise<SSHExecResult> } },
}));

vi.mock('../src/services/strategy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/strategy.js')>();
  return {
    ...actual,
    getStrategy: () => ({
      execCommand: (cmd: string, t?: number, m?: number, onPid?: (pid: number) => void, signal?: AbortSignal) =>
        // The main dispatch passes onPidCaptured; setup/cleanup calls do not.
        onPid ? realExec.fn!(cmd, t, m, onPid, signal)
          : realExec.kill && cmd === realExec.kill.cmd() ? realExec.kill.run(cmd)
            : Promise.resolve({ stdout: '', stderr: '', code: 0 }),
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

const { cloudHang } = vi.hoisted(() => ({ cloudHang: { on: false } }));
vi.mock('../src/services/cloud/lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/cloud/lifecycle.js')>();
  return {
    ...actual,
    ensureCloudReady: (agent: Agent) => (cloudHang.on ? new Promise<Agent>(() => {}) : actual.ensureCloudReady(agent)),
  };
});

import { executePrompt } from '../src/tools/execute-prompt.js';
import { stopPrompt } from '../src/tools/stop-prompt.js';
import { getOsCommands } from '../src/os/index.js';
import { getAgentOS, getAgentShell, getStoredPid } from '../src/utils/agent-helpers.js';
import { serverVersion } from '../src/version.js';

describe('execute_prompt max_total_s with real timers', () => {
  let tmpDir: string;

  beforeEach(async () => {
    backupAndResetRegistry();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-maxtotal-real-'));
    const actual = await vi.importActual<typeof import('../src/services/strategy.js')>('../src/services/strategy.js');
    const sleeper: Agent = makeTestLocalAgent({ friendlyName: 'sleeper', workFolder: tmpDir });
    const local = actual.getStrategy(sleeper);
    // Ignore the provider command: run a silent node child for 30s instead.
    const silent = 'node -e "setTimeout(function () {}, 30000)"';
    realExec.fn = (_cmd, t, m, p, s) => local.execCommand(silent, t, m, p, s);
  });

  afterEach(() => {
    cloudHang.on = false;
    realExec.kill = null;
    restoreRegistry();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* child may still hold it briefly */ }
  });

  it('timeout_s == max_total_s: the tie-winning inactivity kill is reported as max_total_time, within max_total_s + 30s', async () => {
    const member = makeTestAgent({ friendlyName: 'tie' });
    addAgent(member);
    const start = Date.now();
    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 3, max_total_s: 3 });
    const elapsed = Date.now() - start;
    expect((result as any).structuredContent).toMatchObject({ isError: true, reason: 'max_total_time' });
    // The agent ran: not marked as a setup-time (nothing dispatched) failure.
    expect((result as any).structuredContent.dispatched).toBeUndefined();
    expect(elapsed).toBeLessThan(3000 + 30_000);
  }, 30_000);

  // GitHub #1005: a real process, really killed at the limit. The provider
  // command is built for a POSIX and for a Windows member; the process that is
  // killed is node on whatever OS runs this test.
  it.each(['linux', 'windows'] as const)('a process killed at max_total_s returns its session id, and a resume by that id continues it (%s member)', async (memberOs) => {
    const local = (await vi.importActual<typeof import('../src/services/strategy.js')>('../src/services/strategy.js'))
      .getStrategy(makeTestLocalAgent({ friendlyName: 'child', workFolder: tmpDir }));
    const run = (script: string) => {
      const file = path.join(tmpDir, 'child.cjs');
      fs.writeFileSync(file, script);
      return `node "${file.replace(/\\/g, '/')}"`;
    };
    const pidFile = path.join(tmpDir, 'pid');
    const launched: string[] = [];
    realExec.fn = (cmd, t, m, p, s) => {
      launched.push(decodePowerShellEncodedCommand(cmd));
      const script = launched.length === 1
        ? `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`
        : `console.log(JSON.stringify({ type: 'result', result: 'continued' }));`;
      return local.execCommand(run(script), t, m, p, s);
    };
    const member = makeTestAgent({ friendlyName: `killed-${memberOs}`, os: memberOs });
    addAgent(member);

    const killed = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 4, max_total_s: 4 }) as any;
    expect(killed.structuredContent).toMatchObject({ isError: true, reason: 'max_total_time' });
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(childPid, 0)).toThrow(), { timeout: 5000 });
    const id = killed.structuredContent.sessionId;
    expect(id).toBeTruthy();
    expect(launched[0]).toContain(`--session-id "${id}"`);

    const resumed = await executePrompt({ member_id: member.id, prompt: 'go on', resume: id, timeout_s: 20 }) as any;
    expect(launched[1]).toContain(`--resume "${id}"`);
    expect(resumed.structuredContent).toMatchObject({ response: 'continued', sessionId: id });
  }, 60_000);

  // GitHub #1005: a real process stopped by the real kill command of this OS.
  it('stop_prompt ends a default-resume run for good: nothing is launched again, and the id is returned', async () => {
    const member = makeTestLocalAgent({ friendlyName: 'stopped', workFolder: tmpDir, sessionId: 'stored-1', sessionServerVersion: serverVersion });
    addAgent(member);
    const actual = await vi.importActual<typeof import('../src/services/strategy.js')>('../src/services/strategy.js');
    const local = actual.getStrategy(member);
    const file = path.join(tmpDir, 'stopme.cjs');
    fs.writeFileSync(file, `console.log('FLEET_PID:' + process.pid); setTimeout(() => {}, 30000);`);
    let launches = 0;
    let pid = 0;
    realExec.fn = (_cmd, t, m, p, s) => {
      launches += 1;
      if (launches > 1) return Promise.resolve({ stdout: JSON.stringify({ result: 'ran again' }), stderr: '', code: 0 });
      return local.execCommand(`node "${file.replace(/\\/g, '/')}"`, t, m, (n) => { pid = n; p?.(n); }, s);
    };
    realExec.kill = {
      cmd: () => getOsCommands(getAgentOS(member), getAgentShell(member)).killPid(pid),
      run: (cmd) => local.execCommand(cmd, 5000),
    };

    const run = executePrompt({ member_id: member.id, prompt: 'work', resume: true, timeout_s: 25 });
    await vi.waitFor(() => expect(getStoredPid(member.id)).toBeTruthy(), { timeout: 15_000 });
    await stopPrompt({ member_id: member.id });
    const result = await run as any;
    expect(() => process.kill(pid, 0)).toThrow();
    expect(launches).toBe(1);
    expect(result.structuredContent).toMatchObject({ isError: true, sessionId: 'stored-1' });
  }, 60_000);

  it('timeout_s < max_total_s: a genuine inactivity kill stays a dispatch failure (not max_total_time)', async () => {
    // codex arms the exec timer from timeout_s (inactivity_timeout), so there is no tie.
    const member = makeTestAgent({ friendlyName: 'inactive', llmProvider: 'codex' });
    addAgent(member);
    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 1, max_total_s: 20 });
    expect((result as any).structuredContent?.reason).not.toBe('max_total_time');
  }, 60_000);

  it('a cloud start slower than max_total_s returns max_total_time instead of outliving the client deadline', async () => {
    cloudHang.on = true;
    const member = makeTestAgent({ friendlyName: 'cold-cloud' });
    addAgent(member);
    const start = Date.now();
    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 2, max_total_s: 2 });
    // Nothing was dispatched: callers must not publish post-dispatch work.
    expect((result as any).structuredContent).toMatchObject({ isError: true, reason: 'max_total_time', dispatched: false });
    expect(Date.now() - start).toBeLessThan(2000 + 1000);
  }, 20_000);
});
