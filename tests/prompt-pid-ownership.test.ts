/**
 * The pid stored for a member is its execute_prompt run's, and nothing else
 * that runs on the member may set, replace or clear it. The real SSH and local
 * strategies run here, over a fake member: a table of processes the test
 * starts, reports the pid of, and ends.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Agent } from '../src/types.js';

/** One process on the fake member; `end` closes its channel (SSH) or child (local). */
interface Proc { command: string; pid?: number; ended: boolean; report(pid: number): void; error(): void; end(code: number, stdout?: string): void }

const member = vi.hoisted(() => ({
  procs: [] as any[],
  /** Kill commands sent to the member or run on this host, in order. */
  kills: [] as string[],
  /** Processes that survive a kill until the test ends them. */
  unkillable: new Set<number>(),
  start: null as null | ((command: string, channel: any) => void),
  staged: null as null | string,
  onRemoveStaged: async (): Promise<void> => {},
  /** What the member answers when asked whether a pid still runs. */
  probe: 'ALIVE' as 'ALIVE' | 'DEAD' | 'empty output' | 'channel error' | 'timeout',
}));

vi.mock('ssh2', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class Client extends Emitter {
    connect() { queueMicrotask(() => this.emit('ready')); }
    end() { this.emit('close'); }
    exec(command: string, cb: (err: Error | null, stream: any) => void) {
      const stream: any = new Emitter();
      stream.stderr = new Emitter();
      stream.write = () => true;
      stream.end = () => {};
      stream.close = () => {};
      cb(null, stream);
      member.start!(command, stream);
    }
  }
  return { Client, default: { Client } };
});

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    ...real,
    spawn: (command: string) => {
      const child: any = new Emitter();
      child.stdout = new Emitter();
      child.stderr = new Emitter();
      child.stdin = { end: () => {} };
      child.pid = 900_000 + member.procs.length;
      child.kill = () => true;
      member.start!(command, child);
      return child;
    },
    // The host-side tree kill of a local command, and the clean-env probe.
    execSync: (command: string) => { if (command.includes('kill -9')) member.kills.push(command); return ''; },
    execFileSync: (file: string, args: string[]) => { member.kills.push([file, ...args].join(' ')); return ''; },
  };
});

vi.mock('../src/utils/crypto.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/crypto.js')>()),
  decryptPassword: () => 'pw',
}));
vi.mock('../src/services/preflight-check.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/preflight-check.js')>()),
  preflightCheck: async () => ({ ok: true }),
}));
vi.mock('../src/services/statusline.js', () => ({ writeStatusline: vi.fn(), readMemberStatus: vi.fn(() => 'idle') }));
vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: vi.fn().mockReturnValue('.claude/agents/pm'),
}));
vi.mock('../src/services/agent-shadow.js', () => ({ ensureNoProjectAgentShadows: vi.fn(async () => undefined) }));
vi.mock('../src/services/member-secret-env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/member-secret-env.js')>()),
  stageAuthEnv: async () => ({ prefix: '', path: member.staged }),
  removeMemberSecretFile: () => member.onRemoveStaged(),
}));

import { makeTestAgent, makeTestLocalAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executePrompt, inFlightAgents, runningDispatches } from '../src/tools/execute-prompt.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { stopPrompt } from '../src/tools/stop-prompt.js';
import { memberDetail } from '../src/tools/member-detail.js';
import { getStrategy } from '../src/services/strategy.js';
import { closeAllConnections } from '../src/services/ssh.js';
import { getStallDetector } from '../src/services/stall/index.js';
import { getStoredPid, setStoredPid, clearStoredPid, clearStoredPidIf } from '../src/utils/agent-helpers.js';

const PROMPT = 1001;
const PROMPT_2 = 1002;
const COMMAND = 2001;

describe('clearStoredPidIf', () => {
  afterEach(() => clearStoredPid('m'));
  it('clears only the pid it is given', () => {
    setStoredPid('m', 5);
    clearStoredPidIf('m', 6);
    clearStoredPidIf('m', undefined);
    expect(getStoredPid('m')).toBe(5);
    clearStoredPidIf('m', 5);
    expect(getStoredPid('m')).toBeUndefined();
  });
});

describe.each(['ssh', 'local'] as const)('the stored pid is the prompt run\'s (%s member)', (kind) => {
  let agent: Agent;

  beforeEach(() => {
    backupAndResetRegistry();
    member.procs = [];
    member.kills = [];
    member.unkillable.clear();
    member.staged = null;
    member.onRemoveStaged = async () => {};
    member.probe = 'ALIVE';
    member.start = (command, ch) => {
      const out: EventEmitter = kind === 'ssh' ? ch : ch.stdout;
      const proc: Proc = {
        command,
        ended: false,
        report(pid) { this.pid = pid; out.emit('data', Buffer.from(`FLEET_PID:${pid}\n`)); },
        error() { ch.emit('error', new Error('channel broke')); },
        end(code, stdout) {
          if (this.ended) return;
          this.ended = true;
          if (stdout) out.emit('data', Buffer.from(stdout));
          ch.emit('close', code);
        },
      };
      member.procs.push(proc);
      // Prompts and user commands stay up until the test ends them; a kill
      // ends its target; anything else (probes, file writes) returns at once.
      if (command.includes('FLEET_PID')) return;
      const target = /kill -9/.test(command) ? member.procs.find((p) => p.pid && new RegExp(`\\b${p.pid}\\b`).test(command)) : undefined;
      if (/kill -9/.test(command)) member.kills.push(command);
      setTimeout(() => {
        if (target && !member.unkillable.has(target.pid)) target.end(137);
        if (!command.includes('kill -0')) return proc.end(0);
        if (member.probe === 'timeout') return;
        if (member.probe === 'channel error') return proc.error();
        proc.end(0, member.probe === 'empty output' ? undefined : `${member.probe}\n`);
      }, 0);
    };
    agent = kind === 'ssh'
      ? makeTestAgent({ friendlyName: 'pid-ssh', os: 'linux' })
      : makeTestLocalAgent({ friendlyName: 'pid-local', os: 'linux' });
    if (kind === 'local') fs.mkdirSync(agent.workFolder, { recursive: true });
    addAgent(agent);
  });

  afterEach(async () => {
    for (const p of member.procs) p.end(1);
    await new Promise((r) => setTimeout(r, 20));
    clearStoredPid(agent.id);
    inFlightAgents.delete(agent.id);
    runningDispatches.delete(agent.id);
    getStallDetector().remove(agent.id);
    vi.useRealTimers();
    closeAllConnections();
    if (kind === 'local') fs.rmSync(agent.workFolder, { recursive: true, force: true });
    restoreRegistry();
  });

  const tick = () => new Promise((r) => setTimeout(r, 20));
  const killed = (pid: number) => member.kills.some((k) => new RegExp(`\\b${pid}\\b`).test(k));
  const waitProc = (match: string, nth = 0): Promise<Proc> => vi.waitFor(() => {
    const found = member.procs.filter((p) => p.command.includes('FLEET_PID') && p.command.includes(match))[nth];
    expect(found).toBeDefined();
    return found;
  }, { timeout: 5000 });
  const reply = (text: string) => JSON.stringify({ type: 'result', result: text, session_id: 's' });

  /** Starts a prompt run; `nth` counts CLI launches on the member. */
  const startPrompt = async (nth = 0, extra?: any) => {
    const result = executePrompt({ member_id: agent.id, prompt: 'work', resume: false, timeout_s: 60 }, extra);
    return { result, proc: await waitProc('--session-id', nth) };
  };
  const startCommand = async (extra?: any, over: Record<string, unknown> = {}) => {
    const result = executeCommand({ member_id: agent.id, command: 'echo user-command', timeout_s: 60, ...over } as any, extra);
    return { result, proc: await waitProc('user-command') };
  };

  it('a command that finishes during the prompt leaves the pid; member_detail reports it and stop kills it', async () => {
    const cmd = await startCommand();
    cmd.proc.report(COMMAND);
    const prompt = await startPrompt();
    prompt.proc.report(PROMPT);
    cmd.proc.end(0, 'done\n');
    expect(resultText(await cmd.result as any)).toContain('Exit code: 0');
    expect(getStoredPid(agent.id)).toBe(PROMPT);

    // member_detail's own probes report no pid and end during the prompt.
    const detail = JSON.parse(await memberDetail({ member_id: agent.id, format: 'json' }));
    expect(detail.session).toMatchObject({ status: 'busy', busyPid: PROMPT });
    expect(getStoredPid(agent.id)).toBe(PROMPT);

    expect(await stopPrompt({ member_id: agent.id })).toContain(`killed PID ${PROMPT}`);
    expect(killed(PROMPT)).toBe(true);
    await prompt.result;
    expect(getStoredPid(agent.id)).toBeUndefined();
  });

  it('a command that starts during the prompt does not replace the pid; stop during both kills only the prompt', async () => {
    const prompt = await startPrompt();
    prompt.proc.report(PROMPT);
    const cmd = await startCommand();
    cmd.proc.report(COMMAND);
    expect(getStoredPid(agent.id)).toBe(PROMPT);

    expect(await stopPrompt({ member_id: agent.id })).toContain(`killed PID ${PROMPT}`);
    await prompt.result;
    expect(killed(PROMPT)).toBe(true);
    expect(killed(COMMAND)).toBe(false);
    expect(cmd.proc.ended).toBe(false);
    cmd.proc.end(0, 'done\n');
    expect(resultText(await cmd.result as any)).toContain('done');
  });

  it('stop with only a command running kills nothing', async () => {
    const cmd = await startCommand();
    cmd.proc.report(COMMAND);
    expect(await stopPrompt({ member_id: agent.id })).toContain('no active session was running');
    expect(member.kills).toEqual([]);
    cmd.proc.end(0);
    await cmd.result;
  });

  it('cancelling the command kills only the command', async () => {
    const prompt = await startPrompt();
    prompt.proc.report(PROMPT);
    const cancel = new AbortController();
    const cmd = await startCommand({ cancelSignal: cancel.signal });
    cmd.proc.report(COMMAND);
    cancel.abort('esc');
    await cmd.result;
    expect(killed(COMMAND)).toBe(true);
    expect(killed(PROMPT)).toBe(false);
    expect(getStoredPid(agent.id)).toBe(PROMPT);
    prompt.proc.end(0, reply('prompt done'));
    expect(resultText(await prompt.result as any)).toContain('prompt done');
    expect(getStoredPid(agent.id)).toBeUndefined();
  });

  it('cancelling the command before its pid is known does not kill the prompt', async () => {
    const prompt = await startPrompt();
    prompt.proc.report(PROMPT);
    const cancel = new AbortController();
    const cmd = await startCommand({ cancelSignal: cancel.signal });
    cancel.abort('esc');
    await tick();
    expect(member.kills).toEqual([]);
    cmd.proc.end(0);
    await cmd.result;
  });

  it('cancelling the command once its process has ended kills nothing', async () => {
    member.staged = '/tmp/staged-env';
    const cancel = new AbortController();
    member.onRemoveStaged = async () => { cancel.abort('esc'); };
    const cmd = await startCommand({ cancelSignal: cancel.signal });
    cmd.proc.report(COMMAND);
    cmd.proc.end(1);
    await cmd.result;
    await tick();
    expect(cancel.signal.aborted).toBe(true);
    expect(member.kills).toEqual([]);
  });

  it('a command that times out during the prompt kills its own process only', async () => {
    const prompt = await startPrompt();
    prompt.proc.report(PROMPT);
    const cmd = await startCommand(undefined, { max_total_s: 0.3 });
    cmd.proc.report(COMMAND);
    expect(resultText(await cmd.result as any)).toContain('exceeded max total time');
    await tick();
    // A local command is killed from its child process, an SSH one by its pid.
    expect(killed(kind === 'ssh' ? COMMAND : 900_000 + member.procs.indexOf(cmd.proc))).toBe(true);
    expect(killed(PROMPT)).toBe(false);
    cmd.proc.end(137);
    expect(getStoredPid(agent.id)).toBe(PROMPT);
  });

  it.each([
    ['cancelling the prompt', (cancel: AbortController) => cancel.abort('esc')],
    ['a stall', () => getStallDetector().getEntry(agent.id)!.onStall!()],
  ])('%s after a command has come and gone kills the prompt', async (_name, end) => {
    const cancel = new AbortController();
    const prompt = await startPrompt(0, { cancelSignal: cancel.signal });
    prompt.proc.report(PROMPT);
    const cmd = await startCommand();
    cmd.proc.report(COMMAND);
    cmd.proc.end(0);
    await cmd.result;
    const before = member.procs.length;
    end(cancel);
    await prompt.result;
    // The kill command sent to the member, not only the strategy's own abort kill.
    const sent = member.procs.slice(before).filter((p) => p.command.includes('kill -9') && p.command.includes(String(PROMPT)));
    expect(sent.length).toBeGreaterThanOrEqual(kind === 'ssh' ? 2 : 1);
    expect(killed(COMMAND)).toBe(false);
  });

  it('any other wrapped command reports its pid to its caller and never touches the stored one', async () => {
    setStoredPid(agent.id, PROMPT);
    const seen: number[] = [];
    const run = getStrategy(agent).execCommand('echo FLEET_PID wrapped-step', 60_000, undefined, (pid) => seen.push(pid));
    const proc = await waitProc('wrapped-step');
    proc.report(COMMAND);
    expect(getStoredPid(agent.id)).toBe(PROMPT);
    proc.end(0);
    await run;
    expect(seen).toEqual([COMMAND]);
    expect(getStoredPid(agent.id)).toBe(PROMPT);
  });

  it('an old run that ends after a new one started leaves the new pid', async () => {
    member.unkillable.add(PROMPT);
    const old = await startPrompt();
    old.proc.report(PROMPT);
    await stopPrompt({ member_id: agent.id });
    const next = await startPrompt(1);
    next.proc.report(PROMPT_2);
    old.proc.end(0, reply('old done'));
    await old.result;
    expect(getStoredPid(agent.id)).toBe(PROMPT_2);
    expect(await stopPrompt({ member_id: agent.id })).toContain(`killed PID ${PROMPT_2}`);
    await next.result;
  });

  it('a stopped run whose pid arrives after a new one started has its own process killed', async () => {
    const old = await startPrompt();
    await stopPrompt({ member_id: agent.id });
    const next = await startPrompt(1);
    next.proc.report(PROMPT_2);
    old.proc.report(PROMPT);
    await old.result;
    expect(killed(PROMPT)).toBe(true);
    expect(killed(PROMPT_2)).toBe(false);
    expect(getStoredPid(agent.id)).toBe(PROMPT_2);
  });

  it('a stalled run whose pid arrives after a new one started does not replace the new pid', async () => {
    const old = await startPrompt();
    getStallDetector().getEntry(agent.id)!.onStall!();
    await old.result;
    const next = await startPrompt(1);
    next.proc.report(PROMPT_2);
    const entry = { ...getStallDetector().getEntry(agent.id)! };
    old.proc.report(PROMPT);
    expect(getStoredPid(agent.id)).toBe(PROMPT_2);
    expect(getStallDetector().getEntry(agent.id)!.sessionId).toBe(entry.sessionId);
  });

  // Local members are checked with a signal on this host, which cannot fail this way.
  if (kind === 'ssh') describe('a second dispatch while the first run holds the member', () => {
    const second = () => executePrompt({ member_id: agent.id, prompt: 'second', resume: false, timeout_s: 60 });
    const launches = () => member.procs.filter((p) => p.command.includes('--session-id')).length;
    const reasonOf = (r: any) => r.structuredContent.reason;
    const failures = ['empty output', 'channel error', 'timeout'] as const;

    it.each(failures)('is refused as busy when the probe fails (%s), and the first run goes on', async (failure) => {
      const first = await startPrompt();
      first.proc.report(PROMPT);
      member.probe = failure;
      if (failure === 'timeout') vi.useFakeTimers();
      const refused = second();
      if (failure === 'timeout') {
        await vi.advanceTimersByTimeAsync(15_100);
        vi.useRealTimers();
      }
      expect(reasonOf(await refused)).toBe('busy');
      expect(member.kills).toEqual([]);
      expect(launches()).toBe(1);
      expect(getStoredPid(agent.id)).toBe(PROMPT);
      first.proc.end(0, reply('first done'));
      expect(resultText(await first.result as any)).toContain('first done');
      expect(inFlightAgents.has(agent.id)).toBe(false);
    });

    it('takes over from a process that is DEAD, once a probe says so; the old run launches nothing more', async () => {
      const first = await startPrompt(); // its process ends, but its channel never closes
      member.unkillable.add(PROMPT);
      first.proc.report(PROMPT);
      for (const failure of ['empty output', 'channel error'] as const) {
        member.probe = failure;
        expect(reasonOf(await second())).toBe('busy');
      }
      member.probe = 'DEAD';
      const next = await startPrompt(1);
      next.proc.report(PROMPT_2);
      // The failure of the old run would otherwise be retried next to the new one.
      first.proc.error();
      const old: any = await first.result;
      expect(old.structuredContent.isError).toBe(true);
      expect(resultText(old)).toContain('a newer run holds the member');
      expect(launches()).toBe(2);
      expect(killed(PROMPT_2)).toBe(false);
      expect(getStoredPid(agent.id)).toBe(PROMPT_2);
      next.proc.end(0, reply('second done'));
      expect(resultText(await next.result as any)).toContain('second done');
      expect(inFlightAgents.has(agent.id)).toBe(false);
    });

    it('is accepted again once an unreachable member has ended the first run, though no probe ever answered', async () => {
      const first = await startPrompt();
      first.proc.report(PROMPT);
      member.probe = 'channel error';
      expect(reasonOf(await second())).toBe('busy');
      first.proc.end(undefined as any); // the connection is lost: every channel closes, no exit status
      expect((await first.result as any).structuredContent.isError).toBe(true);
      const next = await startPrompt(1);
      next.proc.end(0, reply('accepted'));
      expect(resultText(await next.result as any)).toContain('accepted');
    });

    it('is accepted at once after stop_prompt, though no probe ever answered', async () => {
      const first = await startPrompt();
      first.proc.report(PROMPT);
      member.probe = 'empty output';
      expect(reasonOf(await second())).toBe('busy');
      await stopPrompt({ member_id: agent.id });
      const next = await startPrompt(1);
      next.proc.end(0, reply('accepted'));
      expect(resultText(await next.result as any)).toContain('accepted');
      await first.result;
    });
  });

  it('a failed run leaves no pid behind', async () => {
    const run = await startPrompt();
    run.proc.report(PROMPT);
    run.proc.end(1, 'something unexpected');
    expect((await run.result as any).structuredContent.isError).toBe(true);
    expect(getStoredPid(agent.id)).toBeUndefined();
  });

  it('a failed attempt that closes after the retry reported its pid leaves the retry\'s pid', async () => {
    const run = await startPrompt();
    run.proc.report(PROMPT);
    member.unkillable.add(PROMPT);
    run.proc.error();
    expect(getStoredPid(agent.id)).toBeUndefined();
    const retry = await waitProc('--session-id', 1);
    retry.report(PROMPT_2);
    run.proc.end(1);
    expect(getStoredPid(agent.id)).toBe(PROMPT_2);
    retry.end(0, reply('retried'));
    expect(resultText(await run.result as any)).toContain('retried');
    expect(getStoredPid(agent.id)).toBeUndefined();
  });
});
