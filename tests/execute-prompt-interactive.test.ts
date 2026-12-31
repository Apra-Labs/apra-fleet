import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executePrompt, inFlightAgents } from '../src/tools/execute-prompt.js';
import { respondToMessage } from '../src/tools/respond-to-message.js';
import { encryptPassword } from '../src/utils/crypto.js';
import { stopPrompt } from '../src/tools/stop-prompt.js';
import { sessionRegistry } from '../src/services/session-registry.js';
import { getTokenIssuer } from '../src/services/token-issuer.js';
import { setDispatchPidListener } from '../src/utils/dispatch-pid-hook.js';
import { writeStatusline } from '../src/services/statusline.js';

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

// execute_prompt's interactive routing (apra-fleet-2xs.8) never touches
// strategy/execCommand at all for an interactively-connected member --
// asserted via mockExecCommand.mock.calls.length in the tests below rather
// than a throwing mock (a rejected-but-uncaught promise from deep inside
// the retry logic is a real risk with mockRejectedValue and would report
// as an unhandled rejection regardless of whether execute_prompt's own
// try/catch eventually runs).
const mockExecCommand = vi.fn().mockResolvedValue({ stdout: JSON.stringify({ result: 'ok', session_id: 'sess-x' }), stderr: '', code: 0 });

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: vi.fn(),
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

// The project-level agent shadow check runs before the interactive split (so
// interactive dispatches are covered); its own member commands are exercised
// in tests/agent-shadow*.test.ts. Stubbed here so "never touches execCommand"
// keeps meaning the dispatch itself.
const mockShadowCheck = vi.fn(async () => undefined as string | undefined);
vi.mock('../src/services/agent-shadow.js', () => ({
  ensureNoProjectAgentShadows: (...args: any[]) => mockShadowCheck(...(args as [])),
}));

describe('executePrompt -- interactive routing (apra-fleet-2xs.8)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
    if (memberId) {
      inFlightAgents.delete(memberId);
      sessionRegistry.unregister(getTokenIssuer().workspaceId(), memberId);
    }
  });

  it.each(['stop', 'cancel'])('a %s during setup prevents the delivery to the interactive session', async (how) => {
    const member = makeTestAgent({ friendlyName: 'interactive-stopped' });
    memberId = member.id;
    addAgent(member);
    const notification = vi.fn().mockResolvedValue(undefined);
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: getTokenIssuer().workspaceId(),
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });
    const cancel = new AbortController();
    mockShadowCheck.mockImplementationOnce(async () => {
      if (how === 'stop') await stopPrompt({ member_id: memberId });
      else cancel.abort('esc');
      return undefined;
    });

    const r = await executePrompt({ member_id: memberId, prompt: 'do the thing', resume: false, timeout_s: 1 }, { cancelSignal: cancel.signal }) as any;

    expect(notification).not.toHaveBeenCalled();
    expect(r.structuredContent).toMatchObject({ isError: true, reason: 'dispatch_failed', dispatched: false });
    expect(inFlightAgents.has(memberId)).toBe(false);
  });

  it('routes via send_message + wait-for-response when the member has a live interactive session, never spawning a subprocess', async () => {
    const member = makeTestAgent({ friendlyName: 'interactive-member' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const promptPromise = executePrompt({ member_id: memberId, prompt: 'do the thing', resume: false, timeout_s: 5 });

    // Let the send_message push land, then the member "responds" via
    // respond_to_message with the msgid it received in the notification.
    await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    expect(typeof msgid).toBe('string');

    const respondResult = await respondToMessage({ reply_to: msgid, content: 'all done, here is the summary' });
    expect(JSON.parse(respondResult)).toEqual({ ok: true });

    const result = await promptPromise;
    expect(resultText(result)).toContain('interactive-member');
    expect(resultText(result)).toContain('all done, here is the summary');
    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('masks the stored auth values of the member in the reply of an interactive session', async () => {
    const member = makeTestAgent({ friendlyName: 'interactive-member', encryptedEnvVars: { ANTHROPIC_API_KEY: encryptPassword('sk-ant-api03-Kq7Zp2xVb9Lm4Rt8') } });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const promptPromise = executePrompt({ member_id: memberId, prompt: 'do the thing', resume: false, timeout_s: 5 });

    // Let the send_message push land, then the member "responds" via
    // respond_to_message with the msgid it received in the notification.
    await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    expect(typeof msgid).toBe('string');

    const respondResult = await respondToMessage({ reply_to: msgid, content: 'the key is sk-ant-api03-Kq7Zp2xVb9Lm4Rt8' });
    expect(JSON.parse(respondResult)).toEqual({ ok: true });

    const result = await promptPromise;
    expect(resultText(result)).toContain('the key is [REDACTED]');
    expect(JSON.stringify(result)).not.toContain('Kq7Zp2');
  });

  it('runs the project-level agent shadow check on interactive dispatches and surfaces its warning', async () => {
    mockShadowCheck.mockResolvedValueOnce('Project-level agent file(s) shadow test warning');
    const member = makeTestAgent({ friendlyName: 'interactive-shadow-member' });
    memberId = member.id;
    addAgent(member);
    const notification = vi.fn().mockResolvedValue(undefined);
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: getTokenIssuer().workspaceId(),
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });
    const promptPromise = executePrompt({ member_id: memberId, prompt: 'x', resume: false, timeout_s: 5 });
    await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    await respondToMessage({ reply_to: msgid, content: 'ok' });
    const text = resultText(await promptPromise);
    expect(mockShadowCheck).toHaveBeenCalledWith(expect.objectContaining({ id: memberId }));
    expect(text).toContain('[WARN] Project-level agent file(s) shadow test warning');
  });

  it('the busy status set by the interactive push is cleared once respond_to_message resolves it', async () => {
    const member = makeTestAgent({ friendlyName: 'interactive-status-member' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const promptPromise = executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.waitFor(() => expect(inFlightAgents.has(memberId)).toBe(true));

    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    await respondToMessage({ reply_to: msgid, content: 'done' });
    await promptPromise;

    expect(inFlightAgents.has(memberId)).toBe(false);
  });

  it('rejects a SECOND execute_prompt call while the interactive call is still awaiting a response (same concurrency guard as subprocess mode)', async () => {
    const member = makeTestAgent({ friendlyName: 'interactive-concurrent' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const firstPromise = executePrompt({ member_id: memberId, prompt: 'first', resume: false, timeout_s: 5 });
    await vi.waitFor(() => expect(inFlightAgents.has(memberId)).toBe(true));

    const secondResult = await executePrompt({ member_id: memberId, prompt: 'second', resume: false, timeout_s: 5 });
    expect(resultText(secondResult)).toContain('already running');

    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    await respondToMessage({ reply_to: msgid, content: 'first response' });
    await firstPromise;
  });

  it('times out and returns a clear error if the member never responds', async () => {
    const member = makeTestAgent({ friendlyName: 'interactive-timeout' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'nobody answers', resume: false, timeout_s: 0.2 });

    expect(resultText(result)).toContain('Timed out');
    expect(resultText(result)).toContain('interactive-timeout');
    // Typed failure; the prompt WAS delivered, so no dispatched:false.
    const sc = (result as any).structuredContent;
    expect(sc).toMatchObject({ isError: true, reason: 'interactive_failed' });
    expect(sc.dispatched).toBeUndefined();
    expect(inFlightAgents.has(memberId)).toBe(false);
  }, 10000);

  it('falls through to the subprocess path (unaffected) for a member with NO live interactive session', async () => {
    const member = makeTestAgent({ friendlyName: 'subprocess-only-member' });
    memberId = member.id;
    addAgent(member);
    // No sessionRegistry entry at all -- this member has never connected interactively.

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    // The subprocess path was taken (execCommand called, normal success
    // result), not interactive routing (which never touches execCommand).
    expect(mockExecCommand).toHaveBeenCalled();
    expect(resultText(result)).toContain('subprocess-only-member');
    expect(resultText(result)).toContain('ok');
  });

  it('falls through to the subprocess path even WITH a live session, for a non-Claude provider that has NOT declared the channel capability (apra-fleet-us9.9: mode b was only proven on Claude)', async () => {
    const member = makeTestAgent({ friendlyName: 'codex-with-live-session', llmProvider: 'codex' });
    memberId = member.id;
    addAgent(member);

    // This member DOES have a live sessionRegistry entry -- its MCP entry
    // gives Codex/OpenCode/Copilot basic MCP tool access,
    // but docs/interactive-injection-provider-survey.md confirms none of them
    // can receive/act on a server-push mid-session prompt injection the way
    // Claude can, so none of them declare channelCapable in practice.
    // Routing is decided purely by channelCapable (apra-fleet-cqa) -- this
    // session falls through because it is not channel-capable, not because of
    // its provider name.
    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(mockExecCommand).toHaveBeenCalled();
    expect(notification).not.toHaveBeenCalled();
    expect(resultText(result)).toContain('codex-with-live-session');
  });

  // apra-fleet-cqa: routing is gated solely by SessionState.channelCapable, not
  // by provider name -- a non-Claude provider that DOES advertise the
  // notifications/claude/channel capability at MCP initialize time must be
  // routed over the interactive channel exactly like a Claude member would be.
  // This proves the old isClaudeMember provider-name pre-filter is gone: were
  // it still present, this channel-capable non-Claude session would have been
  // skipped before channelCapable was ever consulted.
  it('routes interactively for a non-Claude provider whose session HAS declared the channel capability (provider-agnostic routing, apra-fleet-cqa)', async () => {
    const member = makeTestAgent({ friendlyName: 'codex-channel-capable', llmProvider: 'codex' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const promptPromise = executePrompt({ member_id: memberId, prompt: 'do it interactively', resume: false, timeout_s: 5 });
    await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    const respondResult = await respondToMessage({ reply_to: msgid, content: 'codex replied interactively' });
    expect(JSON.parse(respondResult)).toEqual({ ok: true });

    const result = await promptPromise;
    expect(resultText(result)).toContain('codex-channel-capable');
    expect(resultText(result)).toContain('codex replied interactively');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });
});

// apra-fleet-eft.28.1: a persistent interactive session whose underlying
// member claude process has already died must never be silently reused --
// this is the fix for the bug in apra-fleet-eft.28, where a dead launch-time
// process left a reusable-looking sessionRegistry entry and the dispatch
// hung silently for the full timeout_s (observed up to 3600s) with no
// watchdog coverage.
describe('dead interactive session detection (apra-fleet-eft.28.1)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreRegistry();
    if (memberId) {
      inFlightAgents.delete(memberId);
      sessionRegistry.unregister(getTokenIssuer().workspaceId(), memberId);
    }
  });

  it('pre-dispatch check: a session whose pid is already dead is discarded and RE-DISPATCHED FRESH via the subprocess path, never reused (apra-fleet-eft.28.5)', async () => {
    const member = makeTestAgent({ friendlyName: 'dead-pid-member' });
    memberId = member.id;
    addAgent(member);

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err: any = new Error('kill ESRCH');
      err.code = 'ESRCH';
      throw err;
    });

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      pid: 424242,
      status: 'online',
      channelCapable: true,
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    // The dead-PID liveness check (eft.28.1 detection) still fires ...
    expect(killSpy).toHaveBeenCalledWith(424242, 0);
    // ... but eft.28.5 no longer surfaces a terminal dispatch_failed and stops:
    // it evicts the dead session and RE-DISPATCHES FRESH via the subprocess
    // path, so the caller gets a real response instead of an error that forces
    // a manual register_member.
    expect(result).not.toBe(undefined);
    expect(mockExecCommand).toHaveBeenCalled();
    expect(resultText(result)).toContain('dead-pid-member');
    // Interactive routing (send_message/notification) must NEVER fire against
    // the dead session -- nothing would ever answer it.
    expect(notification).not.toHaveBeenCalled();
    // The stale session entry is discarded, not left behind for a future
    // dispatch to trip over again.
    expect(sessionRegistry.get(workspaceId, memberId)).toBeUndefined();
    expect(inFlightAgents.has(memberId)).toBe(false);
  });

  it('a session with no captured pid is left to the pre-existing (unchanged) behavior', async () => {
    const member = makeTestAgent({ friendlyName: 'no-pid-member' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      // no pid captured
      status: 'online',
      channelCapable: true,
    });

    const promptPromise = executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    await respondToMessage({ reply_to: msgid, content: 'still works' });

    const result = await promptPromise;
    expect(resultText(result)).toContain('still works');
  });

  it('mid-wait liveness poll: rejects with a terminal error (not a full-timeout hang) when the member process dies AFTER dispatch has started waiting', async () => {
    const member = makeTestAgent({ friendlyName: 'dies-mid-wait-member' });
    memberId = member.id;
    addAgent(member);

    // Alive for the pre-dispatch check (call #1), then dead from the first
    // mid-wait liveness poll onward (apra-fleet-eft.28.1's
    // INTERACTIVE_LIVENESS_POLL_MS = 5000ms poll interval) -- simulating the
    // process dying right after send_message lands, mid-turn, with no
    // further signal ever arriving.
    let killCalls = 0;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      killCalls += 1;
      if (killCalls === 1) return true as any;
      const err: any = new Error('kill ESRCH');
      err.code = 'ESRCH';
      throw err;
    });

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      pid: 777,
      status: 'online',
      channelCapable: true,
    });

    vi.useFakeTimers();
    // timeout_s is deliberately large (matching the playbook's real-world
    // 3600s interactive timeout) -- the liveness poll must short-circuit the
    // wait well before this, not fall back on it as the only backstop.
    const promptPromise = executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 3600 });

    // Let send_message's (awaited, microtask-resolving) notification land
    // before advancing the fake-timer poll interval.
    await vi.advanceTimersByTimeAsync(0);
    expect(notification).toHaveBeenCalledTimes(1);

    // First liveness poll tick: the process is now dead.
    await vi.advanceTimersByTimeAsync(5000);

    const result = await promptPromise;

    expect(killSpy).toHaveBeenCalledWith(777, 0);
    expect(resultText(result)).toContain('died while this dispatch was waiting for a response');
    expect(resultText(result)).toContain('dies-mid-wait-member');
    const sc = (result as any).structuredContent;
    expect(sc).toMatchObject({ isError: true, reason: 'interactive_failed' });
    expect(sc.dispatched).toBeUndefined();
    expect(inFlightAgents.has(memberId)).toBe(false);
    // The dead session must be discarded here too, not left registered.
    expect(sessionRegistry.get(workspaceId, memberId)).toBeUndefined();
  });
});

// apra-fleet-eft.50.1: eft.28.1/28.5's dead-session guard was effectively armed
// only for a session that still carried its own launch-time pid. The specific
// eft.50 ordering slipped through: a Planner retry attempt 1 fails clean, then a
// reconnect on attempt 2+ re-registers the SAME persistent interactive session
// with pid=undefined (the priorPid carry-forward found no entry because the
// prior SessionState had already been unregistered). With no pid on the live
// session, execute_prompt's guard was skipped and the dispatch hung silently on
// the dead channel for the full timeout_s. The fix back-stops the guard with
// sessionRegistry.lastKnownPid -- the durable per-member launch-pid anchor that
// survives the unregister/reconnect churn -- so the check re-arms on EVERY
// dispatch attempt that reuses an interactive session, not just the first.
describe('dead interactive session detection across retries (apra-fleet-eft.50.1)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreRegistry();
    if (memberId) {
      inFlightAgents.delete(memberId);
      sessionRegistry.unregister(getTokenIssuer().workspaceId(), memberId);
    }
  });

  it('evicts and re-dispatches fresh a reused session whose live pid is undefined (lost on reconnect) but whose lastKnownPid points at a dead process', async () => {
    const member = makeTestAgent({ friendlyName: 'reconnect-dead-pid-member' });
    memberId = member.id;
    addAgent(member);

    // 424242 is the dead launch-time pid -- every liveness probe reports ESRCH.
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err: any = new Error('kill ESRCH');
      err.code = 'ESRCH';
      throw err;
    });

    const workspaceId = getTokenIssuer().workspaceId();

    // Attempt 1 registered the session with its real launch-time pid. This
    // seeds the durable lastKnownPid anchor with 424242.
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: null,
      pid: 424242,
      status: 'online',
    });
    expect(sessionRegistry.lastKnownPid(workspaceId, memberId)).toBe(424242);

    // The reconnect on retry attempt 2+ re-registers the SAME session with a
    // live server but pid=undefined (the priorPid carry-forward found nothing).
    // Pre-fix, this pid=undefined live session slipped past the guard and hung.
    const notification = vi.fn().mockResolvedValue(undefined);
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      // pid deliberately undefined -- lost on reconnect.
      status: 'online',
      channelCapable: true,
    });
    expect(sessionRegistry.get(workspaceId, memberId)?.pid).toBeUndefined();

    const result = await executePrompt({ member_id: memberId, prompt: 'attempt 2', resume: false, timeout_s: 5 });

    // The guard now resolves the pid via the durable anchor and probes it ...
    expect(killSpy).toHaveBeenCalledWith(424242, 0);
    // ... finds it dead, evicts the stale session, and RE-DISPATCHES FRESH via
    // the subprocess path instead of hanging on the dead interactive channel.
    expect(mockExecCommand).toHaveBeenCalled();
    expect(resultText(result)).toContain('reconnect-dead-pid-member');
    // Interactive routing must NEVER fire against the dead reconnected session.
    expect(notification).not.toHaveBeenCalled();
    // The stale session is discarded, not left behind to trip the next retry.
    expect(sessionRegistry.get(workspaceId, memberId)).toBeUndefined();
    expect(inFlightAgents.has(memberId)).toBe(false);
  });

  it('a reconnected session with an undefined pid AND no lastKnownPid anchor keeps the pre-existing interactive behavior (never had a captured pid)', async () => {
    const member = makeTestAgent({ friendlyName: 'reconnect-no-anchor-member' });
    memberId = member.id;
    addAgent(member);

    const workspaceId = getTokenIssuer().workspaceId();

    // This member never went through a local spawn, so no pid was ever
    // captured and lastKnownPid stays undefined -- the guard must not fire and
    // interactive routing must still work normally.
    expect(sessionRegistry.lastKnownPid(workspaceId, memberId)).toBeUndefined();

    const notification = vi.fn().mockResolvedValue(undefined);
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      // no pid ever captured
      status: 'online',
      channelCapable: true,
    });

    const promptPromise = executePrompt({ member_id: memberId, prompt: 'attempt 2 no anchor', resume: false, timeout_s: 5 });
    await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    await respondToMessage({ reply_to: msgid, content: 'answered normally' });

    const result = await promptPromise;
    expect(resultText(result)).toContain('answered normally');
    // No subprocess re-dispatch -- interactive routing carried it.
    expect(mockExecCommand).not.toHaveBeenCalled();
  });
});

// apra-fleet-eft.74.1: interactive routing requires the EXPLICIT channel
// opt-in handshake (the connecting client declared the `claude/channel`
// capability at MCP initialize, recorded as channelCapable), NOT mere JWT
// registration. The eft.74 wedge was a plain subprocess connect-back (a Doer
// that opened an MCP tool-access session with a member JWT, no pid, no channel
// capability) getting registered with a live `server` and thereby made
// interactive-routable -- so every later execute_prompt pushed a send_message
// to a session nothing reads and burned the full timeout_s.
describe('interactive routing requires the channel opt-in handshake (apra-fleet-eft.74.1)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
    if (memberId) {
      inFlightAgents.delete(memberId);
      sessionRegistry.unregister(getTokenIssuer().workspaceId(), memberId);
    }
  });

  it('a JWT connect-back session with a live server but NO channel capability does NOT interactive-route -- it falls through to the subprocess path', async () => {
    const member = makeTestAgent({ friendlyName: 'jwt-only-no-channel' });
    memberId = member.id;
    addAgent(member);

    // A plain subprocess connect-back: live MCP server (tool access), member
    // JWT, but channelCapable is unset/false -- it never declared the
    // `claude/channel` capability, so it can never receive the interactive push.
    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      // channelCapable deliberately omitted -- no interactive opt-in handshake.
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    // Subprocess path taken, interactive push NEVER fired.
    expect(mockExecCommand).toHaveBeenCalled();
    expect(notification).not.toHaveBeenCalled();
    expect(resultText(result)).toContain('jwt-only-no-channel');
    // The Doer's live tool-access session must be left untouched -- it is NOT a
    // dead interactive session to be evicted.
    expect(sessionRegistry.get(workspaceId, memberId)).toBeDefined();
    expect(inFlightAgents.has(memberId)).toBe(false);
  });

  it('a session that DID complete the channel handshake (channelCapable=true) still routes interactively (no regression)', async () => {
    const member = makeTestAgent({ friendlyName: 'channel-capable-member' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const promptPromise = executePrompt({ member_id: memberId, prompt: 'do it interactively', resume: false, timeout_s: 5 });
    await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
    const msgid = notification.mock.calls[0][0].params.meta.msgid;
    await respondToMessage({ reply_to: msgid, content: 'interactive reply' });

    const result = await promptPromise;
    expect(resultText(result)).toContain('interactive reply');
    // Interactive routing carried it -- no subprocess dispatch.
    expect(mockExecCommand).not.toHaveBeenCalled();
  });
});

// apra-fleet-eft.74.2: self-heal. Even if a session IS interactive-routed, an
// interactive delivery that times out with no verifiable live pid must evict
// the sessionRegistry entry so the NEXT execute_prompt does not re-route to the
// phantom channel and re-burn the full timeout_s forever (the observed 5x 900s
// wedge). A session that still has a verifiably live pid is left registered.
describe('self-heal: evict a pid-less interactive session on interactive-route timeout (apra-fleet-eft.74.2)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreRegistry();
    if (memberId) {
      inFlightAgents.delete(memberId);
      sessionRegistry.unregister(getTokenIssuer().workspaceId(), memberId);
    }
  });

  it('evicts the interactive session on timeout when it has no verifiable live pid, so the NEXT dispatch takes the subprocess path', async () => {
    const member = makeTestAgent({ friendlyName: 'timeout-no-pid-member' });
    memberId = member.id;
    addAgent(member);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    // A channel-capable interactive session with NO pid and NO lastKnownPid --
    // the mid-wait liveness poll never fires (nothing to probe), so this reaches
    // the plain-timeout path.
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
    });

    const first = await executePrompt({ member_id: memberId, prompt: 'nobody answers', resume: false, timeout_s: 0.2 });
    expect(resultText(first)).toContain('Timed out');
    // The phantom session was evicted by the self-heal.
    expect(sessionRegistry.get(workspaceId, memberId)).toBeUndefined();
    expect(notification).toHaveBeenCalledTimes(1);

    // The NEXT dispatch finds no interactive session and falls back to subprocess.
    const second = await executePrompt({ member_id: memberId, prompt: 'retry after wedge', resume: false, timeout_s: 5 });
    expect(mockExecCommand).toHaveBeenCalled();
    expect(resultText(second)).toContain('timeout-no-pid-member');
    // No second interactive push -- the wedge did not repeat.
    expect(notification).toHaveBeenCalledTimes(1);
    expect(inFlightAgents.has(memberId)).toBe(false);
  }, 10000);

  it('does NOT evict a timed-out session that still has a verifiably live pid (member alive, just slow)', async () => {
    const member = makeTestAgent({ friendlyName: 'timeout-live-pid-member' });
    memberId = member.id;
    addAgent(member);

    // The pid is always reported alive -- kill(pid, 0) succeeds.
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true as any);

    const notification = vi.fn().mockResolvedValue(undefined);
    const workspaceId = getTokenIssuer().workspaceId();
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: workspaceId,
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      pid: 4242,
      status: 'online',
      channelCapable: true,
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'slow but alive', resume: false, timeout_s: 0.2 });
    expect(resultText(result)).toContain('Timed out');
    // The live-pid session is preserved -- the member is alive, merely slow.
    expect(sessionRegistry.get(workspaceId, memberId)).toBeDefined();
    expect(killSpy).toHaveBeenCalledWith(4242, 0);
    expect(inFlightAgents.has(memberId)).toBe(false);
  }, 10000);

  it.each<[string, object, number | null]>([
    ['with a process', { pid: 4242 }, 4242], ['connected by hand', {}, null],
  ])('a sprint prompt to a session %s is told to the listener, and so is every reply, in time or not', async (_n, extra, pid) => {
    const member = makeTestAgent({ friendlyName: 'interactive-order-member' });
    memberId = member.id;
    addAgent(member);
    const notification = vi.fn().mockResolvedValue(undefined);
    sessionRegistry.register({
      member_id: memberId,
      workspace_id: getTokenIssuer().workspaceId(),
      role: 'doer',
      work_folder: member.workFolder,
      server: { server: { notification } } as any,
      status: 'online',
      channelCapable: true,
      ...extra,
    });
    const heard: unknown[] = [];
    // A throw in the listener changes nothing for the prompt.
    setDispatchPidListener((d) => { heard.push(d); throw new Error('listener'); }, (m) => { heard.push(m); throw new Error('listener'); });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const promptPromise = executePrompt({ member_id: memberId, prompt: 'x', resume: false, timeout_s: 5, sprint_id: 'cloud-x' });
      await vi.waitFor(() => expect(notification).toHaveBeenCalledTimes(1));
      const message = notification.mock.calls[0][0].params.meta.msgid;
      await vi.waitFor(() => expect(heard).toEqual([{ memberId, sprintId: 'cloud-x', pid, message }]));
      await respondToMessage({ reply_to: message, content: 'fine' });
      expect(resultText(await promptPromise)).toContain('fine');
      await respondToMessage({ reply_to: 'from-before-the-restart', content: 'late' });
      expect(heard.slice(1)).toEqual([message, 'from-before-the-restart']);
    } finally { setDispatchPidListener(null); killSpy.mockRestore(); }
  });
});
