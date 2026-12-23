import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText, decodePowerShellEncodedCommand } from './test-helpers.js';
import { addAgent, getAgent } from '../src/services/registry.js';
import { executePrompt, provisionedRemoteAgents } from '../src/tools/execute-prompt.js';
import { isKnownSession, recordKnownSession, _resetKnownSessions } from '../src/services/known-sessions.js';
import { getStallDetector } from '../src/services/stall/index.js';
import type { SSHExecResult } from '../src/types.js';

// GitHub #1005: every result of a launched dispatch carries the session id of
// the latest attempt when fleet knows it, and a later explicit resume of that
// id is accepted. Results where no session can exist carry none.

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

vi.mock('../src/services/agy-project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/agy-project.js')>()),
  ensureAgyProject: vi.fn(async () => ({ projectId: '1afd6dbb-498f-4918-a9d9-6da64b75a204' })),
}));

type Exec = (cmd: string, t?: number, m?: number, onPid?: (pid: number) => void, signal?: AbortSignal) => Promise<SSHExecResult>;
const { exec } = vi.hoisted(() => ({ exec: { fn: null as null | Exec } }));

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: (...a: Parameters<Exec>) => exec.fn!(...a),
    testConnection: vi.fn(),
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: vi.fn().mockReturnValue('.claude/agents/pm'),
}));

const OK: SSHExecResult = { stdout: '', stderr: '', code: 0 };
/** Every launch of the provider CLI, in order (setup and cleanup calls excluded). */
let launches: string[];

/** Answer the n-th CLI launch with the n-th step; every other command succeeds. */
function onLaunch(...steps: Array<(signal?: AbortSignal) => Promise<SSHExecResult>>): void {
  exec.fn = async (cmd, _t, _m, onPid, signal) => {
    // Only the CLI launch passes onPidCaptured.
    if (!onPid) return OK;
    launches.push(decodePowerShellEncodedCommand(cmd));
    const step = steps[launches.length - 1];
    if (!step) throw new Error(`unexpected launch ${launches.length}`);
    return step(signal);
  };
}
const answers = (r: Partial<SSHExecResult>) => async () => ({ ...OK, ...r });
const throws = (msg: string) => async () => { throw new Error(msg); };
/** The limit is reached, then the kill rejects: no budget is left for a retry. */
const killedAtLimit = async () => {
  vi.setSystemTime(Date.now() + 60_000);
  throw new Error('Command exceeded max total time of 55000ms');
};
const untilAborted = (signal?: AbortSignal) => new Promise<SSHExecResult>((_res, rej) => {
  signal?.addEventListener('abort', () => rej(new Error('Command aborted by client')), { once: true });
});

/** The id a launch named: --session-id for a new session, --resume for a continued one. */
const newIdOf = (cmd: string) => /--session-id "([^"]+)"/.exec(cmd)?.[1];
const sc = (r: unknown) => (r as { structuredContent?: Record<string, any> }).structuredContent!;

function expectReturnedAndResumable(memberId: string, result: any, id: string | undefined): void {
  expect(id).toBeTruthy();
  expect(sc(result).sessionId).toBe(id);
  expect(isKnownSession(memberId, id!)).toBe(true);
  // A person or agent reading only the text can resume too.
  expect(resultText(result)).toContain(`resume: "${id}"`);
}

describe('execute_prompt returns the session id however a launched dispatch ends', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.useFakeTimers();
    provisionedRemoteAgents.clear();
    _resetKnownSessions();
    launches = [];
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    vi.restoreAllMocks();
    _resetKnownSessions();
  });

  const add = (name: string, over: Record<string, unknown> = {}) => {
    const member = makeTestAgent({ friendlyName: name, ...over });
    addAgent(member);
    return member;
  };

  it('max_total_time: returns the id passed to the CLI, and an explicit resume of it is launched', async () => {
    const m = add('time-limit', { sessionId: 'stored-other' });
    onLaunch(killedAtLimit, answers({ stdout: JSON.stringify({ result: 'continued' }) }));
    const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 60, max_total_s: 60 });
    expect(sc(r).reason).toBe('max_total_time');
    const id = newIdOf(launches[0]);
    expectReturnedAndResumable(m.id, r, id);
    // A killed run does not become the member's last session.
    expect(getAgent(m.id)?.sessionId).toBe('stored-other');

    const again = await executePrompt({ member_id: m.id, prompt: 'go on', resume: id!, timeout_s: 60 });
    expect(launches[1]).toContain(`--resume "${id}"`);
    expect(sc(again).response).toBe('continued');
  });

  it('max_total_time during setup: nothing was launched, so no id and no resume hint', async () => {
    const m = add('setup-limit');
    onLaunch();
    vi.spyOn(Date, 'now').mockImplementationOnce(() => 0).mockImplementationOnce(() => 0);
    const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 5, max_total_s: 5 });
    expect(sc(r)).toMatchObject({ reason: 'max_total_time', dispatched: false });
    expect(launches).toHaveLength(0);
    expect(sc(r)).not.toHaveProperty('sessionId');
    expect(resultText(r as any)).not.toContain('resume: "');
  });

  it('a fresh-session retry killed at the limit returns the id of the retry, not of the first attempt', async () => {
    const m = add('retry-limit');
    onLaunch(throws('spawn hiccup'), killedAtLimit);
    const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 60, max_total_s: 60 });
    const [first, second] = launches.map(newIdOf);
    expect(second).not.toBe(first);
    expectReturnedAndResumable(m.id, r, second);
    expect(isKnownSession(m.id, first!)).toBe(false);
  });

  it('a retry that dies silently does not report the id the first attempt printed', async () => {
    const m = add('stale-retry', { sessionId: 'stored-1', sessionServerVersion: undefined });
    onLaunch(
      answers({ code: 1, stdout: JSON.stringify({ type: 'result', result: 'x', is_error: true, session_id: 'first-printed' }), stderr: 'overloaded_error: 529' }),
      killedAtLimit,
    );
    const p = executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 60, max_total_s: 60 });
    await vi.runAllTimersAsync();
    const r = await p;
    expect(launches).toHaveLength(2);
    expectReturnedAndResumable(m.id, r, newIdOf(launches[1]));
  });

  it('a resumed run killed at the limit returns the resumed id; a forked one returns the new id', async () => {
    const m = add('resume-fork-limit');
    recordKnownSession(m.id, 'source-1');
    onLaunch(killedAtLimit, killedAtLimit);
    const resumed = await executePrompt({ member_id: m.id, prompt: 'hi', resume: 'source-1', timeout_s: 60, max_total_s: 60 });
    expectReturnedAndResumable(m.id, resumed, 'source-1');
    const forked = await executePrompt({ member_id: m.id, prompt: 'hi', resume: true, fork: 'source-1', timeout_s: 60, max_total_s: 60 });
    const forkId = newIdOf(launches[1]);
    expect(forkId).not.toBe('source-1');
    expectReturnedAndResumable(m.id, forked, forkId);
  });

  it('stalled: returns the id', async () => {
    const m = add('stall');
    onLaunch(untilAborted);
    const p = executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(0);
    getStallDetector().getEntry(m.id)?.onStall?.();
    const r = await p;
    expect(sc(r).reason).toBe('stalled');
    expectReturnedAndResumable(m.id, r, newIdOf(launches[0]));
  });

  it('agent_never_started: no session exists, so no id, and the text says so', async () => {
    const m = add('never-started');
    onLaunch(untilAborted);
    const p = executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(0);
    getStallDetector().getEntry(m.id)?.onStall?.('agent_never_started');
    const r = await p;
    expect(sc(r).reason).toBe('agent_never_started');
    expect(sc(r)).not.toHaveProperty('sessionId');
    expect(isKnownSession(m.id, newIdOf(launches[0])!)).toBe(false);
    expect(resultText(r as any)).toContain('no session to resume');
  });

  it('an explicit cancel returns the id', async () => {
    const m = add('cancel');
    onLaunch(untilAborted);
    const cancel = new AbortController();
    const p = executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 60 }, { cancelSignal: cancel.signal });
    await vi.advanceTimersByTimeAsync(0);
    cancel.abort('stop');
    const r = await p;
    expect(sc(r).reason).toBe('dispatch_failed');
    expectReturnedAndResumable(m.id, r, newIdOf(launches[0]));
  });

  it.each([
    ['nonzero_exit', { code: 1, stderr: 'segfault' }],
    ['auth', { code: 1, stderr: 'Invalid API key. Please run /login' }],
    ['workspace_not_trusted', { code: 1, stderr: 'this workspace has not been trusted' }],
    ['empty_response', { code: 0 }],
  ])('%s without a readable result returns the id', async (reason, out) => {
    const m = add(`silent-${reason}`);
    onLaunch(answers(out), answers(out));
    const p = executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 60 });
    await vi.runAllTimersAsync();
    const r = await p;
    expect(sc(r).reason).toBe(reason);
    expectReturnedAndResumable(m.id, r, newIdOf(launches[launches.length - 1]));
  });

  it.each([
    ['overloaded', 'overloaded_error: 529'],
    ['server', 'API Error: 500 internal server error'],
  ])('%s after its internal retry returns the id of the retry', async (reason, stderr) => {
    const m = add(`retry-${reason}`);
    onLaunch(answers({ code: 1, stderr }), answers({ code: 1, stderr }));
    const p = executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 60 });
    await vi.runAllTimersAsync();
    const r = await p;
    expect(sc(r).reason).toBe(reason);
    expect(launches).toHaveLength(2);
    expectReturnedAndResumable(m.id, r, newIdOf(launches[1]));
  });

  it('a successful reply that named no session still returns the id', async () => {
    const m = add('plain-success');
    onLaunch(answers({ stdout: JSON.stringify({ result: 'fine' }) }));
    const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 60 });
    const id = newIdOf(launches[0]);
    expect(sc(r)).toMatchObject({ response: 'fine', sessionId: id });
    expect(isKnownSession(m.id, id!)).toBe(true);
    expect(resultText(r as any)).toContain(`session: ${id}`);
  });

  it.each(['codex', 'opencode', 'agy', 'copilot'] as const)('%s creates its own id: a fresh run killed early returns none, and says why', async (llmProvider) => {
    const m = add(`own-id-${llmProvider}`, { llmProvider });
    onLaunch(killedAtLimit);
    const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 50, max_total_s: 60 });
    expect(sc(r).reason).toBe('max_total_time');
    expect(sc(r)).not.toHaveProperty('sessionId');
    expect(resultText(r as any)).toContain('creates its own session id');
  });

  it.each([['opencode', 'ses_known1'], ['codex', undefined]] as const)('%s resumed by id and killed: the id is returned only when the CLI was really given it', async (llmProvider, expected) => {
    const m = add(`own-id-resume-${llmProvider}`, { llmProvider });
    recordKnownSession(m.id, 'ses_known1');
    onLaunch(killedAtLimit);
    const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: 'ses_known1', timeout_s: 50, max_total_s: 60 });
    expect(sc(r).reason).toBe('max_total_time');
    expect(sc(r).sessionId).toBe(expected);
  });

  describe('the member has no such conversation', () => {
    const gone = (id: string) => answers({ code: 1, stderr: `No conversation found with session ID: ${id}\n` });

    it('an explicit resume becomes session_not_found, launched once, with no hint to resume it again', async () => {
      const m = add('gone-resume');
      recordKnownSession(m.id, 'gone-1');
      onLaunch(gone('gone-1'));
      const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: 'gone-1', timeout_s: 60 });
      expect(sc(r)).toMatchObject({ isError: true, reason: 'session_not_found', sessionId: 'gone-1' });
      expect(launches).toHaveLength(1);
      expect(resultText(r as any)).not.toContain('resume: "gone-1"');
    });

    it('an explicit fork becomes session_not_found for the source id', async () => {
      const m = add('gone-fork');
      recordKnownSession(m.id, 'gone-2');
      onLaunch(gone('gone-2'));
      const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: true, fork: 'gone-2', timeout_s: 60 });
      expect(sc(r)).toMatchObject({ isError: true, reason: 'session_not_found', sessionId: 'gone-2' });
      expect(launches).toHaveLength(1);
    });

    it('the same words about another id, or in the reply text, do not count', async () => {
      const m = add('gone-other');
      recordKnownSession(m.id, 'here-1');
      onLaunch(answers({ code: 1, stdout: 'log: No conversation found with session ID: here-1', stderr: 'No conversation found with session ID: here-12' }));
      const r = await executePrompt({ member_id: m.id, prompt: 'hi', resume: 'here-1', timeout_s: 60 });
      expect(sc(r).reason).toBe('nonzero_exit');
    });
  });
});
