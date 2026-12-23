import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executePrompt, inFlightAgents, provisionedRemoteAgents, runningDispatches } from '../src/tools/execute-prompt.js';
import { stopPrompt } from '../src/tools/stop-prompt.js';
import { preflightCheck } from '../src/services/preflight-check.js';
import { _resetKnownSessions, recordKnownSession } from '../src/services/known-sessions.js';
import { getStallDetector } from '../src/services/stall/index.js';
import { setStoredPid, clearStoredPid, getStoredPid } from '../src/utils/agent-helpers.js';
import { encryptPassword } from '../src/utils/crypto.js';
import type { SSHExecResult } from '../src/types.js';

// A stop, cancel or stall that lands while no CLI process is running has
// nothing to kill, so the launch that would follow it must not happen.

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: vi.fn().mockReturnValue('.claude/agents/pm'),
}));

type OnPid = (pid: number) => void;
const { strategy } = vi.hoisted(() => ({
  strategy: {
    execCommand: vi.fn(),
    writeSecretFile: vi.fn(),
    removeSecretFile: vi.fn(),
    testConnection: vi.fn(),
    transferFiles: vi.fn(),
    close: vi.fn(),
  },
}));
vi.mock('../src/services/strategy.js', () => ({ getStrategy: () => strategy }));

const OK: SSHExecResult = { stdout: '', stderr: '', code: 0 };
const sc = (r: unknown) => (r as { structuredContent: Record<string, any> }).structuredContent;
const newIdOf = (cmd: string) => /--session-id "([^"]+)"/.exec(cmd)?.[1];
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { open, opened };
}

describe('execute_prompt never launches after a stop, cancel or stall', () => {
  let launches: string[];
  /** Every non-launch command sent to the member. */
  let others: string[];
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.useFakeTimers();
    vi.clearAllMocks();
    provisionedRemoteAgents.clear();
    _resetKnownSessions();
    launches = [];
    others = [];
    strategy.removeSecretFile.mockResolvedValue(undefined);
    strategy.writeSecretFile.mockImplementation(async (name: string) => `/home/u/${name}`);
  });

  afterEach(() => {
    restoreRegistry();
    inFlightAgents.delete(memberId);
    clearStoredPid(memberId);
    getStallDetector().remove(memberId);
    vi.useRealTimers();
    _resetKnownSessions();
  });

  const add = (name: string, over: Record<string, unknown> = {}) => {
    const member = makeTestAgent({ friendlyName: name, ...over });
    memberId = member.id;
    addAgent(member);
    return member;
  };
  const onLaunch = (...steps: Array<(onPid: OnPid) => Promise<SSHExecResult>>) => {
    strategy.execCommand.mockImplementation(async (cmd: string, _t?: number, _m?: number, onPid?: OnPid) => {
      if (!onPid) { others.push(cmd); return OK; }
      launches.push(cmd);
      return (steps[launches.length - 1] ?? (async () => ({ ...OK, stdout: JSON.stringify({ result: 'ran again' }) })))(onPid);
    });
  };
  const run = (extra?: any, over: Record<string, unknown> = {}) =>
    executePrompt({ member_id: memberId, prompt: 'work', resume: false, timeout_s: 60, ...over }, extra);

  describe('while the credential file of a retry is being written', () => {
    const cancel = { current: new AbortController() };
    beforeEach(() => { cancel.current = new AbortController(); });

    it.each([
      ['stop', async () => { await stopPrompt({ member_id: memberId }); }, 'dispatch_failed', 'stopped by stop_prompt'],
      ['cancel', async () => { cancel.current.abort('esc'); }, 'dispatch_failed', 'cancelled by the caller'],
      ['stall', async () => { getStallDetector().getEntry(memberId)!.onStall!(); }, 'stalled', 'confirmed stall'],
    ])('%s: launches nothing more, returns the first id, and removes the staged file', async (_name, end, reason, text) => {
      add('staging', { encryptedEnvVars: { ANTHROPIC_API_KEY: encryptPassword('k') } });
      onLaunch(async () => { throw new Error('hiccup'); });
      const retryStaging = gate();
      const staged: string[] = [];
      strategy.writeSecretFile.mockImplementation(async (name: string) => {
        staged.push(`/home/u/${name}`);
        if (staged.length === 2) await retryStaging.opened;
        return `/home/u/${name}`;
      });

      const p = run({ cancelSignal: cancel.current.signal });
      await vi.advanceTimersByTimeAsync(0);
      expect(staged).toHaveLength(2);
      expect(launches).toHaveLength(1);
      await end();
      retryStaging.open();
      await vi.runAllTimersAsync();
      const r = await p;

      expect(launches).toHaveLength(1);
      expect(sc(r)).toMatchObject({ isError: true, reason, sessionId: newIdOf(launches[0]) });
      expect(sc(r)).not.toHaveProperty('dispatched');
      expect(resultText(r as any)).toContain(text);
      const cleaned = [...others, ...strategy.removeSecretFile.mock.calls.map((c) => c[0])].join('\n');
      expect(cleaned).toContain(staged[1].split('/').pop());
    });
  });

  it('a cancel in the pause before an overload retry launches nothing and returns the id the first attempt reported', async () => {
    add('overload-cancel');
    onLaunch(async () => ({ code: 1, stdout: JSON.stringify({ type: 'result', result: 'x', is_error: true, session_id: 'first-real' }), stderr: 'overloaded_error: 529' }));
    const cancel = new AbortController();
    const p = run({ cancelSignal: cancel.signal });
    await vi.advanceTimersByTimeAsync(1000);
    expect(launches).toHaveLength(1);
    cancel.abort('esc');
    await vi.runAllTimersAsync();
    const r = await p;
    expect(launches).toHaveLength(1);
    expect(sc(r)).toMatchObject({ isError: true, reason: 'dispatch_failed', sessionId: 'first-real' });
    expect(resultText(r as any)).toContain('cancelled by the caller');
  });

  it('a caller that only disconnects does not prevent the retry', async () => {
    add('overload-disconnect');
    onLaunch(async () => ({ code: 1, stdout: '', stderr: 'overloaded_error: 529' }));
    const sdk = new AbortController();
    const p = run({ signal: sdk.signal, cancelSignal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(1000);
    sdk.abort();
    await vi.runAllTimersAsync();
    expect(sc(await p).response).toBe('ran again');
    expect(launches).toHaveLength(2);
  });

  it('a stop between the launch and the pid capture kills the process once its pid is known', async () => {
    add('late-pid');
    let report!: () => void;
    let finish!: (r: SSHExecResult) => void;
    onLaunch((onPid) => new Promise((resolve) => {
      finish = resolve;
      report = () => { setStoredPid(memberId, 7777); onPid(7777); };
    }));
    const p = run();
    await vi.advanceTimersByTimeAsync(0);
    expect(launches).toHaveLength(1);
    await stopPrompt({ member_id: memberId });
    const before = others.length;
    report();
    await vi.advanceTimersByTimeAsync(0);
    expect(others.slice(before).some((c) => c.includes('7777'))).toBe(true);
    expect(getStoredPid(memberId)).toBeUndefined();
    finish({ stdout: '', stderr: 'Terminated', code: 143 });
    await vi.runAllTimersAsync();
    const r = await p;
    expect(launches).toHaveLength(1);
    expect(sc(r)).toMatchObject({ isError: true, sessionId: newIdOf(launches[0]) });
  });

  describe('during setup', () => {
    it('a stop prevents the first launch, and leaves the pid of a newer run alone', async () => {
      add('setup-stop');
      onLaunch();
      const preflight = gate();
      vi.mocked(preflightCheck).mockImplementationOnce(async () => { await preflight.opened; return { ok: true } as any; });
      const p = run();
      await vi.advanceTimersByTimeAsync(0);
      await stopPrompt({ member_id: memberId });
      setStoredPid(memberId, 8888); // the member was released: another run has it
      preflight.open();
      await vi.runAllTimersAsync();
      const r = await p;
      expect(launches).toHaveLength(0);
      expect(sc(r)).toMatchObject({ isError: true, reason: 'dispatch_failed', dispatched: false });
      expect(sc(r)).not.toHaveProperty('sessionId');
      expect(sc(r)).not.toHaveProperty('toolErrors');
      expect(resultText(r as any)).toContain('stopped by stop_prompt');
      expect(others.some((c) => c.includes('8888'))).toBe(false);
      expect(getStoredPid(memberId)).toBe(8888);
      expect(runningDispatches.has(memberId)).toBe(false);
    });

    it('an early rejection leaves no marker, and never removes the marker of a newer run', async () => {
      add('setup-reject');
      onLaunch();
      const rejected = { ok: false, code: 'offline', reason: 'offline' } as any;
      vi.mocked(preflightCheck).mockResolvedValueOnce(rejected);
      expect(sc(await run()).reason).toBe('preflight_offline');
      expect(runningDispatches.has(memberId)).toBe(false);

      const newer = { stopped: false };
      vi.mocked(preflightCheck).mockImplementationOnce(async () => { runningDispatches.set(memberId, newer); return rejected; });
      await run();
      expect(runningDispatches.get(memberId)).toBe(newer);
      runningDispatches.delete(memberId);
    });
  });

  it('a cancel during setup launches nothing', async () => {
    add('setup-cancel');
    onLaunch();
    const cancel = new AbortController();
    cancel.abort('esc');
    const r = await run({ cancelSignal: cancel.signal });
    expect(launches).toHaveLength(0);
    expect(sc(r)).toMatchObject({ reason: 'dispatch_failed', dispatched: false });
    expect(sc(r)).not.toHaveProperty('sessionId');
  });

  it('an explicit resume stopped before its launch does not claim an id either', async () => {
    add('setup-stop-resume');
    recordKnownSession(memberId, 'known-1');
    onLaunch();
    vi.mocked(preflightCheck).mockImplementationOnce(async () => { await stopPrompt({ member_id: memberId }); return { ok: true } as any; });
    const r = await run(undefined, { resume: 'known-1' });
    expect(launches).toHaveLength(0);
    expect(sc(r)).toMatchObject({ reason: 'dispatch_failed', dispatched: false });
    expect(sc(r)).not.toHaveProperty('sessionId');
  });
});
