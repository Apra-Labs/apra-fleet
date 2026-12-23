import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executePrompt, inFlightAgents, provisionedRemoteAgents, runningDispatches } from '../src/tools/execute-prompt.js';
import { stopPrompt } from '../src/tools/stop-prompt.js';
import { writeStatusline } from '../src/services/statusline.js';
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

  it('a stall during setup launches nothing and says so', async () => {
    add('setup-stall', { encryptedEnvVars: { ANTHROPIC_API_KEY: encryptPassword('k') } });
    onLaunch();
    strategy.writeSecretFile.mockImplementationOnce(async (name: string) => {
      getStallDetector().getEntry(memberId)!.onStall!();
      return `/home/u/${name}`;
    });
    const r = await run();
    expect(launches).toHaveLength(0);
    expect(sc(r)).toMatchObject({ isError: true, reason: 'stalled', dispatched: false });
    expect(resultText(r as any)).toContain('before anything was launched');
    expect(others.some((c) => c.includes('base64 -d'))).toBe(false); // no prompt written
    expect(getStallDetector().getEntry(memberId)).toBeUndefined();
    expect(inFlightAgents.has(memberId)).toBe(false);
  });

  // stop_prompt releases the member at once, so a new run can hold it while the
  // stopped one is still unwinding.
  describe('a stopped run leaves a newer run on the member alone', () => {
    /** The member's shared prompt file; null when absent. */
    let promptFile: string | null;
    let killed: string[];
    let finishNew: () => void;
    let releaseOld: () => void;

    /** Drives the member: the old run's launch (if any) fails overloaded; the new run's launch reports pid 9001 and waits. */
    const drive = (oldLaunches: number) => {
      promptFile = null;
      killed = [];
      strategy.execCommand.mockImplementation(async (cmd: string, _t?: number, _m?: number, onPid?: OnPid) => {
        if (onPid) {
          launches.push(cmd);
          if (launches.length <= oldLaunches) return { code: 1, stdout: '', stderr: 'overloaded_error: 529' };
          setStoredPid(memberId, 9001);
          onPid(9001);
          return new Promise<SSHExecResult>((resolve) => {
            finishNew = () => { clearStoredPid(memberId); resolve({ ...OK, stdout: JSON.stringify({ result: 'new done' }) }); };
          });
        }
        if (cmd.startsWith('kill -0 ')) return { ...OK, stdout: 'ALIVE' };
        const written = /echo '([^']+)' \| base64 -d >+ *\.fleet-task\.md/.exec(cmd);
        if (written) promptFile = Buffer.from(written[1], 'base64').toString();
        else if (/rm -f \.fleet-task\.md/.test(cmd)) promptFile = null;
        else if (cmd.includes('9001')) killed.push(cmd);
        return OK;
      });
    };

    /** Start the old run and hold it at the named point. */
    const oldRunAt: Record<string, (extra?: any) => Promise<unknown>> = {
      preflight: (extra) => {
        const g = gate();
        releaseOld = g.open;
        vi.mocked(preflightCheck).mockImplementationOnce(async () => { await g.opened; return { ok: true } as any; });
        drive(0);
        return run(extra, { prompt: 'old work' });
      },
      'credential staging': (extra) => {
        const g = gate();
        releaseOld = g.open;
        strategy.writeSecretFile.mockImplementationOnce(async (name: string) => { await g.opened; return `/home/u/${name}`; });
        drive(0);
        return run(extra, { prompt: 'old work' });
      },
      'overload pause': (extra) => {
        releaseOld = () => { vi.advanceTimersByTime(6000); };
        drive(1);
        return run(extra, { prompt: 'old work' });
      },
    };
    const points = Object.keys(oldRunAt);

    const startOldAndStop = async (point: string, extra?: any) => {
      add('two-runs', { encryptedEnvVars: { ANTHROPIC_API_KEY: encryptPassword('k') } });
      const oldRun = oldRunAt[point](extra);
      await vi.advanceTimersByTimeAsync(0);
      await stopPrompt({ member_id: memberId });
      return { oldRun }; // wrapped: returned bare, awaiting this would await the run
    };
    const startNew = async () => {
      const newRun = run(undefined, { prompt: 'new work' });
      await vi.advanceTimersByTimeAsync(0);
      expect(promptFile).toContain('new work');
      return { newRun };
    };
    const expectReleased = () => {
      expect(inFlightAgents.has(memberId)).toBe(false);
      expect(runningDispatches.has(memberId)).toBe(false);
      expect(getStallDetector().getEntry(memberId)).toBeUndefined();
      expect(promptFile).toBeNull();
      expect([...vi.mocked(writeStatusline).mock.lastCall![0]!.values()]).toEqual(['idle']);
    };

    it.each(points)('stopped in %s, the new run still active', async (point) => {
      const { oldRun } = await startOldAndStop(point);
      const { newRun } = await startNew();
      const entry = getStallDetector().getEntry(memberId);
      expect(entry).toBeDefined();

      releaseOld();
      expect(sc(await oldRun).isError).toBe(true);

      expect(promptFile).toContain('new work');
      expect(inFlightAgents.has(memberId)).toBe(true);
      expect(getStallDetector().getEntry(memberId)).toBe(entry);
      expect(killed).toEqual([]);
      expect(sc(await run()).reason).toBe('busy');

      finishNew();
      expect(sc(await newRun).response).toBe('new done');
      expectReleased();
    });

    it.each(points)('stopped in %s, the new run already finished', async (point) => {
      const { oldRun } = await startOldAndStop(point);
      const { newRun } = await startNew();
      finishNew();
      await newRun;
      releaseOld();
      expect(sc(await oldRun).isError).toBe(true);
      expectReleased();
    });

    it.each(points)('stopped in %s, no newer run: everything is cleaned up', async (point) => {
      const { oldRun } = await startOldAndStop(point);
      releaseOld();
      expect(sc(await oldRun).isError).toBe(true);
      expectReleased();
    });

    it('its own staged credential file is still removed', async () => {
      const { oldRun } = await startOldAndStop('overload pause');
      const own = strategy.writeSecretFile.mock.calls[0][0] as string;
      const { newRun } = await startNew();
      others.length = 0;
      const before = strategy.execCommand.mock.calls.length;
      releaseOld();
      await oldRun;
      expect(strategy.execCommand.mock.calls.slice(before).some((c) => /rm -f/.test(c[0]) && c[0].includes(own))).toBe(true);
      finishNew();
      await newRun;
    });

    it('a late cancel of it does not kill the new run', async () => {
      const cancel = new AbortController();
      const { oldRun } = await startOldAndStop('overload pause', { cancelSignal: cancel.signal });
      const { newRun } = await startNew();
      cancel.abort('esc');
      await vi.advanceTimersByTimeAsync(0);
      expect(killed).toEqual([]);
      releaseOld();
      await oldRun;
      finishNew();
      await newRun;
    });

    it('a preflight failure of it does not release the new run', async () => {
      add('two-runs-preflight');
      drive(0);
      const g = gate();
      vi.mocked(preflightCheck).mockImplementationOnce(async () => { await g.opened; return { ok: false, code: 'offline', reason: 'offline' } as any; });
      const oldRun = run();
      await vi.advanceTimersByTimeAsync(0);
      expect(await stopPrompt({ member_id: memberId })).toContain('will not launch anything more');
      const { newRun } = await startNew();
      g.open();
      expect(sc(await oldRun).reason).toBe('preflight_offline');
      expect(inFlightAgents.has(memberId)).toBe(true);
      finishNew();
      await newRun;
    });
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
