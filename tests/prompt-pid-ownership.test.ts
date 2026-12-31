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
interface Proc { command: string; pid?: number; ended: boolean; report(pid: number): void; print(text: string): void; error(): void; end(code: number, stdout?: string): void }

// A member kill: main's plain `kill -9`, or the tree kill (posixTreeKill),
// which walks the tree from the stored pid and signals TERM, then KILL.
const KILL_RE = /kill -9|_fleet_kill_tree/;
const member = vi.hoisted(() => ({
  procs: [] as any[],
  /** Kill commands sent to the member or run on this host, in order. */
  kills: [] as string[],
  /** Processes that survive a kill until the test ends them. */
  unkillable: new Set<number>(),
  start: null as null | ((command: string, channel: any) => void),
  staged: null as null | string,
  onRemoveStaged: async (): Promise<void> => {},
  onPreflight: async (): Promise<void> => {},
  /** What the member answers when asked whether a pid still runs. */
  probe: 'ALIVE' as 'ALIVE' | 'DEAD' | 'empty output' | 'channel error' | 'timeout',
  /** Commands whose answers wait in `held` until the test releases them. */
  hold: null as null | RegExp,
  held: [] as (() => void)[],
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
    // The async host-side tree kill of a local POSIX prompt (own process
    // group): recorded like the synchronous one, never run for real.
    exec: (command: string, _opts: unknown, cb?: (err: Error | null, stdout: string, stderr: string) => void) => {
      if (KILL_RE.test(command)) member.kills.push(command);
      setTimeout(() => cb?.(null, '', ''), 0);
      return new Emitter();
    },
    // The host-side tree kill of a local command, and the clean-env probe.
    execSync: (command: string) => { if (KILL_RE.test(command)) member.kills.push(command); return ''; },
    execFileSync: (file: string, args: string[]) => { const line = [file, ...args].join(' '); if (/kill\b/i.test(line)) member.kills.push(line); return ''; },
  };
});

vi.mock('../src/utils/crypto.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/crypto.js')>()),
  decryptPassword: () => 'pw',
}));
vi.mock('../src/services/preflight-check.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/preflight-check.js')>()),
  preflightCheck: async () => { await member.onPreflight(); return { ok: true }; },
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
import { addAgent, getAgent } from '../src/services/registry.js';
import { executePrompt, inFlightAgents, runningDispatches } from '../src/tools/execute-prompt.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { stopPrompt, STOP_CONFIRM_MS } from '../src/tools/stop-prompt.js';
import { memberDetail } from '../src/tools/member-detail.js';
import { writeStatusline } from '../src/services/statusline.js';
import { recordKnownSession } from '../src/services/known-sessions.js';
import { getStrategy } from '../src/services/strategy.js';
import { closeAllConnections } from '../src/services/ssh.js';
import { setDispatchPidListener } from '../src/utils/dispatch-pid-hook.js';
import { getStallDetector } from '../src/services/stall/index.js';
import { getStoredPid, setStoredPid, clearStoredPid, clearStoredPidIf } from '../src/utils/agent-helpers.js';

const PROMPT = 1001;
const PROMPT_2 = 1002;
const COMMAND = 2001;
const KNOWN = '11111111-2222-4333-8444-555555555555';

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
    member.onPreflight = async () => {};
    member.probe = 'ALIVE';
    member.hold = null;
    member.held = [];
    member.start = (command, ch) => {
      const out: EventEmitter = kind === 'ssh' ? ch : ch.stdout;
      const proc: Proc = {
        command,
        ended: false,
        report(pid) { this.pid = pid; out.emit('data', Buffer.from(`FLEET_PID:${pid}\n`)); },
        print(text) { out.emit('data', Buffer.from(text)); },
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
      const target = KILL_RE.test(command) ? member.procs.find((p) => p.pid && new RegExp(`\\b${p.pid}\\b`).test(command)) : undefined;
      if (KILL_RE.test(command)) member.kills.push(command);
      const answer = () => {
        if (target && !member.unkillable.has(target.pid)) target.end(137);
        if (!command.includes('kill -0')) return proc.end(0);
        if (member.probe === 'timeout') return;
        if (member.probe === 'channel error') return proc.error();
        proc.end(0, member.probe === 'empty output' ? undefined : `${member.probe}\n`);
      };
      if (member.hold?.test(command)) member.held.push(answer);
      else setTimeout(answer, 0);
    };
    agent = kind === 'ssh'
      ? makeTestAgent({ friendlyName: 'pid-ssh', os: 'linux' })
      : makeTestLocalAgent({ friendlyName: 'pid-local', os: 'linux' });
    if (kind === 'local') fs.mkdirSync(agent.workFolder, { recursive: true });
    addAgent(agent);
  });

  afterEach(async () => {
    vi.useRealTimers();
    release();
    for (const p of member.procs) p.end(1);
    await new Promise((r) => setTimeout(r, 20));
    clearStoredPid(agent.id);
    inFlightAgents.delete(agent.id);
    runningDispatches.delete(agent.id);
    getStallDetector().remove(agent.id);
    closeAllConnections();
    if (kind === 'local') fs.rmSync(agent.workFolder, { recursive: true, force: true });
    restoreRegistry();
  });

  const tick = () => new Promise((r) => setTimeout(r, 20));
  const release = () => { member.hold = null; for (const answer of member.held.splice(0)) answer(); };
  const waitHeld = (n: number) => vi.waitFor(() => expect(member.held.length).toBe(n), { timeout: 5000 });
  const killed = (pid: number) => member.kills.some((k) => new RegExp(`\\b${pid}\\b`).test(k));
  const waitProc = (match: string, nth = 0): Promise<Proc> => vi.waitFor(() => {
    const found = member.procs.filter((p) => p.command.includes('FLEET_PID') && p.command.includes(match))[nth];
    expect(found).toBeDefined();
    return found;
  }, { timeout: 5000 });
  const reply = (text: string) => JSON.stringify({ type: 'result', result: text, session_id: 's' });

  /**
   * Time limits run on fake timers. max_total_s also counts the setup before the
   * launch, so with a real limit of 0.3 s a runner that stalled for that long
   * ended the run before it launched, or before the test reported its pid.
   */
  const LIMIT_S = 10;
  const atTheLimit = async (run: Promise<unknown>): Promise<any> => {
    let ended = false;
    void run.finally(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(LIMIT_S * 1000);
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 5000 });
    return run;
  };

  /** Starts a prompt run; `nth` counts CLI launches on the member. */
  const startPrompt = async (nth = 0, extra?: any) => {
    const result = executePrompt({ member_id: agent.id, prompt: 'work', resume: false, timeout_s: 60 }, extra);
    return { result, proc: await waitProc('--session-id', nth) };
  };
  const startCommand = async (extra?: any, over: Record<string, unknown> = {}) => {
    const result = executeCommand({ member_id: agent.id, command: 'echo user-command', timeout_s: 60, ...over } as any, extra);
    return { result, proc: await waitProc('user-command') };
  };

  it('the listener hears the pid of a sprint prompt with its sprint; a throw in it changes nothing', async () => {
    const heard: unknown[] = [];
    setDispatchPidListener((d) => { heard.push(d); throw new Error('listener'); });
    try {
      const result = executePrompt({ member_id: agent.id, prompt: 'work', resume: false, timeout_s: 60, sprint_id: 'cloud-x' });
      const proc = await waitProc('--session-id');
      proc.report(PROMPT);
      await tick();
      expect(heard).toEqual([{ memberId: agent.id, sprintId: 'cloud-x', pid: PROMPT }]);
      expect(getStoredPid(agent.id)).toBe(PROMPT);
      proc.end(0, reply('fine'));
      expect(resultText(await result as any)).toContain('fine');
    } finally { setDispatchPidListener(null); }
  });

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

  it.each([
    ['in the middle of a line', ['partFLEET_PID:2001\n', 'ial\n']],
    ['split across chunks', ['partFLEET', '_PID:20', '01\n', 'ial\n']],
  ])('a pid marker %s is captured and never shown', async (_name, chunks) => {
    const cmd = await startCommand({ signal: new AbortController().signal });
    for (const c of chunks) cmd.proc.print(c);
    cmd.proc.pid = COMMAND;
    cmd.proc.end(0);
    const text = resultText(await cmd.result as any);
    expect(text).toContain('partial');
    expect(text).not.toContain('FLEET_PID');

    // The captured pid is what a timeout kills on the member.
    vi.useFakeTimers();
    const timed = executeCommand({ member_id: agent.id, command: 'echo user-command', timeout_s: LIMIT_S } as any);
    const proc = await waitProc('user-command', 1);
    for (const c of chunks.slice(0, -1)) proc.print(c);
    await atTheLimit(timed);
    if (kind === 'ssh') await vi.waitFor(() => expect(killed(COMMAND)).toBe(true));
  });

  it('a command that times out during the prompt kills its own process only', async () => {
    const prompt = await startPrompt();
    prompt.proc.report(PROMPT);
    vi.useFakeTimers();
    const cmd = await startCommand(undefined, { max_total_s: LIMIT_S });
    cmd.proc.report(COMMAND);
    expect(resultText(await atTheLimit(cmd.result))).toContain('exceeded max total time');
    vi.useRealTimers();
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
    const sent = member.procs.slice(before).filter((p) => KILL_RE.test(p.command) && p.command.includes(String(PROMPT)));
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
    // The session the old run landed on is not the one to watch for a stall.
    expect(getStallDetector().getEntry(agent.id)!.sessionId).not.toBe('s');
    expect(await stopPrompt({ member_id: agent.id })).toContain(`killed PID ${PROMPT_2}`);
    await next.result;
  });

  it('a second stall report of an old run leaves the new run alone', async () => {
    const old = await startPrompt();
    const { onStall } = getStallDetector().getEntry(agent.id)!;
    onStall!();
    await old.result;
    const next = await startPrompt(1);
    next.proc.report(PROMPT_2);
    onStall!();
    await tick();
    expect(killed(PROMPT_2)).toBe(false);
    expect(getStoredPid(agent.id)).toBe(PROMPT_2);
    expect(inFlightAgents.has(agent.id)).toBe(true);
    next.proc.end(0, reply('next done'));
    expect(resultText(await next.result as any)).toContain('next done');
  });

  it.each([
    ['cancelled', (cancel: AbortController) => cancel.abort('esc')],
    ['stalled', () => getStallDetector().getEntry(agent.id)!.onStall!()],
  ])('a %s run whose pid arrives afterwards has its own process killed', async (_name, end) => {
    const cancel = new AbortController();
    const run = await startPrompt(0, { cancelSignal: cancel.signal });
    end(cancel);
    run.proc.report(PROMPT);
    await run.result;
    await vi.waitFor(() => expect(killed(PROMPT)).toBe(true));
    expect(getStoredPid(agent.id)).toBeUndefined();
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
    await vi.waitFor(() => expect(killed(PROMPT)).toBe(true));
    expect(killed(PROMPT_2)).toBe(false);
  });

  it('a run that timed out before its pid was known has its own process killed when the pid arrives', async () => {
    vi.useFakeTimers();
    const result = executePrompt({ member_id: agent.id, prompt: 'work', resume: false, timeout_s: 60, max_total_s: LIMIT_S });
    const proc = await waitProc('--session-id');
    expect((await atTheLimit(result)).structuredContent.isError).toBe(true);
    proc.report(PROMPT);
    await vi.waitFor(() => expect(killed(PROMPT)).toBe(true));
    expect(getStoredPid(agent.id)).toBeUndefined();
  });

  // A timer can fire while Date.now() still says that 1 ms is left. Output
  // decides which of the two timers of an attempt ends it at the limit.
  it.each([
    ['the total timer', true],
    ['the inactivity timer, due at the same moment', false],
  ])('a run that its time limit ended is not launched again when the clock is 1 ms short (%s)', async (_timer, output) => {
    member.unkillable.add(PROMPT);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); // not Date
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const run = executePrompt({ member_id: agent.id, prompt: 'work', resume: false, timeout_s: 60, max_total_s: LIMIT_S });
      const proc = await waitProc('--session-id');
      now += LIMIT_S * 900 - 1; // 10% of the limit is kept back from the attempt
      if (output) proc.report(PROMPT);
      expect((await atTheLimit(run)).structuredContent.reason).toBe('max_total_time');
      expect(member.procs.filter((p) => p.command.includes('--session-id')).length).toBe(1);
      // Still stored, so the next call ends this process before it launches.
      expect(getStoredPid(agent.id)).toBe(output ? PROMPT : undefined);
    } finally {
      clock.mockRestore();
    }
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
      expect(resultText(old)).toContain('a newer run took over the member');
      expect(launches()).toBe(2);
      expect(killed(PROMPT_2)).toBe(false);
      expect(getStoredPid(agent.id)).toBe(PROMPT_2);
      next.proc.end(0, reply('second done'));
      expect(resultText(await next.result as any)).toContain('second done');
      expect(inFlightAgents.has(agent.id)).toBe(false);
    });

    it('takes over from a dead process and keeps the member while it is still in preflight', async () => {
      const first = await startPrompt(); // its process is dead, but its channel stays open
      first.proc.report(PROMPT);
      member.probe = 'DEAD';
      let pass = () => {};
      const entered = new Promise<void>((inPreflight) => {
        member.onPreflight = () => { inPreflight(); return new Promise<void>((r) => { pass = r; }); };
      });
      const taker = second();
      await entered;
      member.onPreflight = async () => {};
      const third = second();
      const early = await Promise.race([third, tick().then(tick).then(() => 'launched instead')]);
      pass();
      expect(early).toMatchObject({ structuredContent: { reason: 'busy' } });
      const next = await waitProc('--session-id', 1);
      next.report(PROMPT_2);
      next.end(0, reply('took over'));
      expect(resultText(await taker as any)).toContain('took over');
      expect(member.kills).toEqual([]);
      expect(launches()).toBe(2);
    });

    describe('after a run that its time limit ended', () => {
      const firstAtItsLimit = async () => {
        vi.useFakeTimers();
        const first = executePrompt({ member_id: agent.id, prompt: 'work', resume: false, timeout_s: 60, max_total_s: LIMIT_S });
        const proc = await waitProc('--session-id');
        proc.report(PROMPT);
        expect(reasonOf(await atTheLimit(first))).toBe('max_total_time');
        await vi.waitFor(() => expect(killed(PROMPT)).toBe(true));
        vi.useRealTimers();
        expect(proc.ended).toBe(false);
        return proc;
      };

      it('the kill at the limit was lost: the next call ends the survivor before it launches', async () => {
        member.unkillable.add(PROMPT);
        const survivor = await firstAtItsLimit();
        await tick();
        member.unkillable.clear();
        const next = second();
        const proc = await waitProc('--session-id', 1);
        expect(survivor.ended).toBe(true);
        proc.end(0, reply('next done'));
        expect(resultText(await next as any)).toContain('next done');
      });

      it('the kill at the limit is still under way: the next call waits for the process to end', async () => {
        member.hold = KILL_RE;
        const dying = await firstAtItsLimit();
        const next = second();
        await tick().then(tick);
        expect(launches()).toBe(1);
        release();
        const proc = await waitProc('--session-id', 1);
        expect(dying.ended).toBe(true);
        proc.end(0, reply('next done'));
        expect(resultText(await next as any)).toContain('next done');
      });
    });

    it('takes over for good: the old run launches nothing after the new one has ended', async () => {
      const first = await startPrompt();
      member.unkillable.add(PROMPT);
      first.proc.report(PROMPT);
      member.probe = 'DEAD';
      const next = await startPrompt(1);
      next.proc.end(0, reply('second done'));
      await next.result;
      expect(runningDispatches.has(agent.id)).toBe(false);
      first.proc.error();
      expect(resultText(await first.result as any)).toContain('a newer run took over the member');
      expect(launches()).toBe(2);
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

    describe('the holder changes while its process is being probed', () => {
      beforeEach(() => { member.hold = /kill -0/; });

      it('the first run ends and a third takes the member: it is not killed', async () => {
        const first = await startPrompt();
        first.proc.report(PROMPT);
        const late = second();
        await waitHeld(1);
        first.proc.end(0, reply('first done'));
        await first.result;
        const third = await startPrompt(1);
        third.proc.report(PROMPT_2);
        member.probe = 'DEAD';
        release();
        expect(reasonOf(await late)).toBe('busy');
        expect(member.kills).toEqual([]);
        third.proc.end(0, reply('third done'));
        expect(resultText(await third.result as any)).toContain('third done');
      });

      it('the first run ends and nobody takes the member: the caller is accepted, and resumes the session that run stored', async () => {
        const first = await startPrompt();
        first.proc.report(PROMPT);
        const late = executePrompt({ member_id: agent.id, prompt: 'second', resume: true, timeout_s: 60 });
        await waitHeld(1);
        const sid = /--session-id "([^"]+)"/.exec(first.proc.command)![1];
        first.proc.end(0, JSON.stringify({ type: 'result', result: 'first done', session_id: sid }));
        await first.result;
        expect(getAgent(agent.id)!.sessionId).toBe(sid);
        member.probe = 'DEAD';
        release();
        const next = await waitProc(`--resume "${sid}"`);
        next.end(0, JSON.stringify({ type: 'result', result: 'second done', session_id: sid }));
        expect(resultText(await late as any)).toContain('second done');
        expect(member.kills).toEqual([]);
        expect(inFlightAgents.has(agent.id)).toBe(false);
      });

      it('the first run retries: the retry is not killed', async () => {
        const first = await startPrompt();
        first.proc.report(PROMPT);
        const late = second();
        await waitHeld(1);
        member.unkillable.add(PROMPT);
        first.proc.error();
        const retry = await waitProc('--session-id', 1);
        retry.report(PROMPT_2);
        member.probe = 'DEAD';
        release();
        expect(reasonOf(await late)).toBe('busy');
        expect(killed(PROMPT_2)).toBe(false);
        retry.end(0, reply('retried'));
        expect(resultText(await first.result as any)).toContain('retried');
      });

      it('two callers find the same dead process: only one takes over', async () => {
        const first = await startPrompt();
        member.unkillable.add(PROMPT);
        first.proc.report(PROMPT);
        const callers = [second(), second()];
        await waitHeld(2);
        member.probe = 'DEAD';
        release();
        const next = await waitProc('--session-id', 1);
        next.end(0, reply('took over'));
        const results: any[] = await Promise.all(callers);
        expect(results.filter((r) => reasonOf(r) === 'busy').length).toBe(1);
        expect(results.filter((r) => resultText(r).includes('took over')).length).toBe(1);
        expect(launches()).toBe(2);
      });
    });

    it('is not touched by a stop_prompt of the run before it', async () => {
      const first = await startPrompt();
      first.proc.report(PROMPT);
      member.hold = KILL_RE;
      const stop = stopPrompt({ member_id: agent.id });
      await waitHeld(1);
      first.proc.end(1); // dead already, while the kill command is still returning
      await first.result;
      const next = await startPrompt(1);
      next.proc.report(PROMPT_2);
      vi.mocked(writeStatusline).mockClear();
      const released = Date.now();
      release();
      await stop;
      expect(Date.now() - released).toBeLessThan(1500);
      expect(vi.mocked(writeStatusline).mock.calls).toEqual([]);
      expect(inFlightAgents.has(agent.id)).toBe(true);
      expect(getStallDetector().getEntry(agent.id)).toBeDefined();
      expect(reasonOf(await second())).toBe('busy');
      expect(killed(PROMPT_2)).toBe(false);
      next.proc.end(0, reply('next done'));
      expect(resultText(await next.result as any)).toContain('next done');
    });

    it.each([
      ['finished', false],
      ['failed on a session mismatch', true],
    ])('is refused until a run that %s has deleted the shared prompt file', async (_name, mismatch) => {
      if (mismatch) recordKnownSession(agent.id, KNOWN);
      const run = executePrompt({ member_id: agent.id, prompt: 'work', resume: mismatch ? KNOWN : false, timeout_s: 60 } as any);
      const proc = await waitProc('claude');
      proc.report(PROMPT);
      member.hold = /rm -f .*fleet-task/;
      proc.end(0, reply('done'));
      await waitHeld(1);
      expect(reasonOf(await second())).toBe('busy');
      release();
      const result: any = await run;
      expect(!!result.structuredContent?.isError).toBe(mismatch);
      expect(inFlightAgents.has(agent.id)).toBe(false);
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

  describe('stop_prompt with sprint_id', () => {
    const startSprintPrompt = async (sprintId: string | undefined, nth = 0) => {
      const result = executePrompt({ member_id: agent.id, prompt: 'work', resume: false, timeout_s: 60, ...(sprintId ? { sprint_id: sprintId } : {}) } as any);
      return { result, proc: await waitProc('--session-id', nth) };
    };
    const stop = async (sprintId = 'mine') => (await stopPrompt({ member_id: agent.id, sprint_id: sprintId })).structuredContent;
    beforeEach(() => {
      // Is a pid still running? Local: signal 0. SSH: the probe on the member.
      const running = (pid: number) => member.procs.some((p) => p.pid === pid && !p.ended);
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        if (running(pid)) return true;
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }) as any);
      const start = member.start!;
      member.start = (command, ch) => {
        const pid = command.includes('kill -0') ? member.procs.find((p) => p.pid && new RegExp(`\\b${p.pid}\\b`).test(command))?.pid : undefined;
        if (pid !== undefined && !running(pid) && member.probe === 'ALIVE') member.probe = 'DEAD';
        start(command, ch);
      };
    });
    afterEach(() => { vi.mocked(process.kill).mockRestore(); });
    /** Local members are killed on this host, not through member.start. */
    const endWhenKilled = (proc: Proc) => {
      const timer = setInterval(() => { if (killed(proc.pid!)) { clearInterval(timer); proc.end(137); } }, 5);
    };

    it('ends the prompt of this sprint and frees the member', async () => {
      const prompt = await startSprintPrompt('mine');
      prompt.proc.report(PROMPT);
      endWhenKilled(prompt.proc);
      expect(await stop()).toMatchObject({ outcome: 'stopped', pid: PROMPT });
      expect(killed(PROMPT)).toBe(true);
      expect(inFlightAgents.has(agent.id)).toBe(false);
      expect(getStoredPid(agent.id)).toBeUndefined();
      await prompt.result;
      expect(await stop()).toMatchObject({ outcome: 'not_running' });
    });

    it.each([['another sprint', 'other'], ['a manual prompt', undefined]])('leaves %s alone', async (_name, owner) => {
      const prompt = await startSprintPrompt(owner);
      prompt.proc.report(PROMPT);
      expect(await stop()).toMatchObject({ outcome: 'not_running' });
      expect(member.kills).toEqual([]);
      expect(getStoredPid(agent.id)).toBe(PROMPT);
      expect(inFlightAgents.has(agent.id)).toBe(true);
      prompt.proc.end(0, reply('done'));
      expect(resultText(await prompt.result as any)).toContain('done');
    });

    it('a prompt of someone else that begins while this sprint\'s one is being ended is not touched', async () => {
      const mine = await startSprintPrompt('mine');
      mine.proc.report(PROMPT);
      member.hold = KILL_RE;
      const stopping = stop();
      // It ends by itself; the member's next prompt begins before the stop is through.
      mine.proc.end(0, reply('mine done'));
      await mine.result;
      const other = await startSprintPrompt('other', 1);
      other.proc.report(PROMPT_2);
      release();
      expect((await stopping).outcome).toBe('stopped');
      expect(killed(PROMPT_2)).toBe(false);
      expect(getStoredPid(agent.id)).toBe(PROMPT_2);
      expect(inFlightAgents.has(agent.id)).toBe(true);
      other.proc.end(0, reply('other done'));
      expect(resultText(await other.result as any)).toContain('other done');
    });

    it('a prompt that survives the kill: not confirmed in a bounded time, and the member stays busy until it ends', async () => {
      const prompt = await startSprintPrompt('mine');
      prompt.proc.report(PROMPT);
      member.unkillable.add(PROMPT);
      const began = Date.now();
      const out = await stop();
      expect(Date.now() - began).toBeLessThan(STOP_CONFIRM_MS + 3000);
      expect(out).toMatchObject({ outcome: 'not_confirmed', pid: PROMPT });
      expect(inFlightAgents.has(agent.id)).toBe(true);
      expect(getStoredPid(agent.id)).toBe(PROMPT);
      prompt.proc.end(0, reply('late'));
      await prompt.result;
      expect(inFlightAgents.has(agent.id)).toBe(false);
    }, 25_000);

    it.runIf(kind === 'ssh')('a member that cannot be reached: not confirmed, and it stays busy', async () => {
      const prompt = await startSprintPrompt('mine');
      prompt.proc.report(PROMPT);
      // Neither the kill nor the question whether the pid still runs gets an answer.
      member.hold = /kill -(9|0)|_fleet_kill_tree/;
      expect(await stop()).toMatchObject({ outcome: 'not_confirmed', pid: PROMPT });
      expect(inFlightAgents.has(agent.id)).toBe(true);
      expect(getStoredPid(agent.id)).toBe(PROMPT);
      release();
      prompt.proc.end(0, reply('late'));
      await prompt.result;
      expect(inFlightAgents.has(agent.id)).toBe(false);
    }, 25_000);

    it('a prompt whose pid is not known yet is not started, or killed when the pid arrives', async () => {
      const prompt = await startSprintPrompt('mine');
      const stopping = stop();
      await tick();
      expect(member.kills).toEqual([]);
      endWhenKilled(prompt.proc);
      prompt.proc.report(PROMPT);
      expect(await stopping).toMatchObject({ outcome: 'stopped', pid: PROMPT });
      expect(killed(PROMPT)).toBe(true);
      await prompt.result;
    });

    it('two stops at once are harmless', async () => {
      const prompt = await startSprintPrompt('mine');
      prompt.proc.report(PROMPT);
      endWhenKilled(prompt.proc);
      const outcomes = (await Promise.all([stop(), stop()])).map((o) => o.outcome);
      expect(outcomes).toEqual(['stopped', 'stopped']);
      await prompt.result;
    });

    it('says so when the member is not registered', async () => {
      expect((await stopPrompt({ member_name: 'nobody', sprint_id: 'mine' })).structuredContent.outcome).toBe('member_not_found');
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

/**
 * Three callers compete for one SSH member and poll while it is busy, with
 * random stops, failed attempts, channels that close late and failed probes.
 * Time is faked and the seed is fixed, so every schedule is repeatable.
 */
describe('stop_prompt with sprint_id on a relay member', () => {
  it('says plainly that the prompt cannot be ended, and leaves the member busy', async () => {
    backupAndResetRegistry();
    const agent = { ...makeTestAgent({ friendlyName: 'pid-relay' }), agentType: 'relay' } as Agent;
    addAgent(agent);
    runningDispatches.set(agent.id, { stopped: false, sprintId: 'mine' });
    inFlightAgents.add(agent.id);
    try {
      const { text, structuredContent } = await stopPrompt({ member_id: agent.id, sprint_id: 'mine' });
      expect(structuredContent.outcome).toBe('not_confirmed');
      expect(text).toContain('cannot be ended');
      expect(inFlightAgents.has(agent.id)).toBe(true);
    } finally {
      runningDispatches.delete(agent.id);
      inFlightAgents.delete(agent.id);
      restoreRegistry();
    }
  });
});

describe('random schedules of competing callers (ssh member)', () => {
  const SCHEDULES = Number(process.env.PID_SCHEDULES ?? 10);
  interface Cli { pid: number; alive: boolean; stopped: boolean; end(code: number, text?: string): void }

  beforeEach(() => { backupAndResetRegistry(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); closeAllConnections(); restoreRegistry(); });

  /** One schedule; returns every broken rule. */
  const runSchedule = async (seed: number, probeFailureRate: number): Promise<string[]> => {
    let state = seed * 7919 + 1;
    const random = () => { // mulberry32
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ms = (max: number) => Math.floor(random() * max);
    const later = (max: number, fn: () => void) => { setTimeout(fn, 1 + ms(max)); };
    const sleep = (n: number) => new Promise((r) => setTimeout(r, n));
    const broken: string[] = [];
    const clis: Cli[] = [];
    let file: string | null = null;
    let finished = false;
    let abandoned = false;
    const agent = makeTestAgent({ friendlyName: `random-${seed}`, os: 'linux' });
    addAgent(agent);
    member.staged = null;
    member.onRemoveStaged = async () => {};

    member.start = (command, ch) => {
      let closed = false;
      const close = (code: number, text?: string) => {
        if (closed) return;
        closed = true;
        if (text) ch.emit('data', Buffer.from(text));
        ch.emit('close', code);
      };
      if (command.includes('--session-id')) {
        if (runningDispatches.get(agent.id)?.stopped) broken.push('launch after a stop');
        if (clis.some((c) => c.alive && !c.stopped)) broken.push('two live runs');
        const prompt = file ?? 'NO PROMPT FILE';
        const cli: Cli = {
          pid: 5000 + clis.length, alive: true, stopped: false,
          end(code, text) {
            if (!this.alive) return;
            this.alive = false;
            if (random() < 0.3) later(60, () => close(code, text)); else close(code, text);
          },
        };
        clis.push(cli);
        later(8, () => { if (!closed) ch.emit('data', Buffer.from(`FLEET_PID:${cli.pid}\n`)); });
        const ending = random(); // a broken channel is retried at once, an overloaded server after a pause
        setTimeout(() => {
          if (ending < 0.15 && cli.alive && !closed) { cli.alive = false; closed = true; ch.emit('error', new Error('channel broke')); return; }
          cli.end(ending < 0.3 ? 1 : 0, ending < 0.3 ? 'overloaded' : JSON.stringify({ type: 'result', result: prompt, session_id: `s${cli.pid}` }));
        }, 10 + ms(60));
        return;
      }
      later(8, () => {
        const written = /echo '([^']+)' \| base64 -d >/.exec(command);
        if (written) file = Buffer.from(written[1], 'base64').toString();
        if (/rm -f .*fleet-task/.test(command)) file = null;
        const cli = clis.find((c) => new RegExp(`\\b${c.pid}\\b`).test(command));
        if (KILL_RE.test(command) && cli) {
          if (cli.alive && !cli.stopped) broken.push('live run killed');
          cli.end(137);
        }
        if (!command.includes('kill -0')) return close(0);
        // The answer is what was true when the command ran, not when it arrives.
        const answer = random() < probeFailureRate ? undefined : `${cli?.alive ? 'ALIVE' : 'DEAD'}\n`;
        later(8, () => close(0, answer));
      });
    };

    const caller = async (name: string) => {
      for (let i = 0; i < 2; i++) {
        const prompt = `work ${name}${i}`;
        while (!abandoned) {
          const r: any = await executePrompt({ member_id: agent.id, prompt, resume: false, timeout_s: 60 });
          if (r.structuredContent?.reason === 'busy') { await sleep(3 + ms(20)); continue; }
          if (!r.structuredContent?.isError && !resultText(r).includes(prompt)) broken.push(`ran without its own prompt: ${resultText(r).slice(0, 60)}`);
          break;
        }
        await sleep(ms(10));
      }
    };
    const stopper = async () => {
      for (let i = 0; i < 2; i++) {
        await sleep(20 + ms(150));
        if (random() < 0.5) continue;
        for (const c of clis) c.stopped = true;
        await stopPrompt({ member_id: agent.id });
      }
    };

    const all = Promise.all([caller('a'), caller('b'), caller('c'), stopper()]).then(() => { finished = true; });
    for (let i = 0; i < 300 && !finished && !broken.length; i++) await vi.advanceTimersByTimeAsync(100);
    if (!finished) { abandoned = true; return broken.length ? broken : ['never finished']; }
    await all;
    await vi.advanceTimersByTimeAsync(200);
    if (inFlightAgents.has(agent.id) || runningDispatches.has(agent.id) || getStoredPid(agent.id) !== undefined
      || getStallDetector().getEntry(agent.id)) broken.push('something left behind');
    return broken;
  };

  it.each([0, 0.4, 1])('no live run is killed, joined or misfed when %s of the probes fail', async (rate) => {
    for (let seed = 1; seed <= SCHEDULES; seed++) {
      expect(await runSchedule(seed, rate), `schedule ${seed}`).toEqual([]);
    }
  }, 60_000);
});
