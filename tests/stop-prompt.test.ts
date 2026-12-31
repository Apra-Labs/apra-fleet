import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { setStoredPid, clearStoredPid, getStoredPid } from '../src/utils/agent-helpers.js';
import { stopPrompt } from '../src/tools/stop-prompt.js';
import { inFlightAgents, executePrompt } from '../src/tools/execute-prompt.js';
import { writeStatusline } from '../src/services/statusline.js';
import { isKnownSession } from '../src/services/known-sessions.js';
import { serverVersion } from '../src/version.js';
import type { SSHExecResult } from '../src/types.js';
import { TRY_KILL_PID_TIMEOUT_MS } from '../src/utils/pid-helpers.js';

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

const mockExecCommand = vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: vi.fn(),
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

// execute_prompt now auto-provisions agent files on first dispatch (see
// execute-prompt-provisioning.test.ts) -- mock it away here so it doesn't
// consume the mockExecCommand queue and shift the call-index assertions below.
vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: vi.fn().mockReturnValue('.claude/agents/pm'),
}));

describe('stop_prompt (T8)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
    if (memberId) clearStoredPid(memberId);
  });

  it('returns not-found error for unknown member', async () => {
    const result = await stopPrompt({ member_id: 'nonexistent-id' });
    expect(result).toContain('not found');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('kills active PID when PID is stored', async () => {
    const member = makeTestAgent({ friendlyName: 'kill-me' });
    memberId = member.id;
    addAgent(member);
    setStoredPid(memberId, 9999);

    mockExecCommand.mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 }); // kill

    const result = await stopPrompt({ member_id: memberId });

    expect(mockExecCommand).toHaveBeenCalledTimes(1);
    expect(mockExecCommand.mock.calls[0][0]).toContain('9999');
    expect(getStoredPid(memberId)).toBeUndefined();
    expect(result).toContain('9999');
    expect(result).toContain('stopped');
  });

  it('returns stopped message when no PID is stored', async () => {
    const member = makeTestAgent({ friendlyName: 'idle-member' });
    memberId = member.id;
    addAgent(member);

    const result = await stopPrompt({ member_id: memberId });

    expect(mockExecCommand).not.toHaveBeenCalled();
    expect(result).toContain('stopped');
  });

  it('resolves member by friendly name', async () => {
    const member = makeTestAgent({ friendlyName: 'name-lookup-member' });
    memberId = member.id;
    addAgent(member);

    const result = await stopPrompt({ member_name: 'name-lookup-member' });

    expect(result).toContain('name-lookup-member');
  });

  it('kill command uses the short tree-kill timeout (TRY_KILL_PID_TIMEOUT_MS)', async () => {
    const member = makeTestAgent({ friendlyName: 'kill-timeout-member' });
    memberId = member.id;
    addAgent(member);
    setStoredPid(memberId, 1234);

    mockExecCommand.mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });

    await stopPrompt({ member_id: memberId });

    expect(mockExecCommand.mock.calls[0][1]).toBe(TRY_KILL_PID_TIMEOUT_MS);
  });
});

describe('stop_prompt busy-clear (T6)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
    if (memberId) {
      inFlightAgents.delete(memberId);
      clearStoredPid(memberId);
    }
  });

  it('clears inFlightAgents and calls writeStatusline when pid=none', async () => {
    const member = makeTestAgent({ friendlyName: 'sp-pid-none' });
    memberId = member.id;
    addAgent(member);
    inFlightAgents.add(memberId);

    const result = await stopPrompt({ member_id: memberId });

    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(vi.mocked(writeStatusline)).toHaveBeenCalled();
    expect(result).toContain('stopped');
  });

  it('stop_prompt followed by execute_prompt does not return already-running error', async () => {
    const member = makeTestAgent({ friendlyName: 'sp-redispatch' });
    memberId = member.id;
    addAgent(member);
    inFlightAgents.add(memberId);  // simulate busy with no PID

    await stopPrompt({ member_id: memberId });  // clears inFlightAgents

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'done', session_id: 'sess-r' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).not.toContain('already running');
    expect(resultText(result)).toContain('done');
  });
});

// GitHub #1005: the run a stop_prompt kills ends as a nonzero exit, which must
// not look like a stale session or a passing fault that deserves a new run.
describe('stop_prompt ends the running execute_prompt', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockExecCommand.mockReset();
  });

  afterEach(() => {
    restoreRegistry();
    if (memberId) {
      inFlightAgents.delete(memberId);
      clearStoredPid(memberId);
    }
  });

  it.each([
    ['resume left at its default, with a stored session', { resume: true as const }, { stdout: '', stderr: 'Terminated', code: 143 }],
    ['resume=false, killed while the provider was overloaded', { resume: false as const }, { stdout: '', stderr: 'overloaded_error: 529', code: 143 }],
    ['resume=false, the kill surfaces as a thrown error', { resume: false as const }, new Error('channel closed')],
  ])('launches nothing more and returns the stopped session id: %s', async (_name, args, ending) => {
    const member = makeTestAgent({ friendlyName: 'stopped-run', sessionId: 'stored-1', sessionServerVersion: serverVersion });
    memberId = member.id;
    addAgent(member);

    const launches: string[] = [];
    let end!: () => void;
    mockExecCommand.mockImplementation((async (cmd: string, _t?: number, _m?: number, onPid?: (pid: number) => void) => {
      if (onPid) {
        launches.push(cmd);
        if (launches.length > 1) return { stdout: JSON.stringify({ result: 'ran again' }), stderr: '', code: 0 };
        setStoredPid(memberId, 7777);
        onPid(7777);
        return new Promise<SSHExecResult>((resolve, reject) => {
          end = () => (ending instanceof Error ? reject(ending) : resolve(ending));
        });
      }
      if (cmd.includes('7777')) end(); // the kill ends the run
      return { stdout: '', stderr: '', code: 0 };
    }) as any);

    const run = executePrompt({ member_id: memberId, prompt: 'work', timeout_s: 60, ...args });
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    await stopPrompt({ member_id: memberId });
    const result = await run as any;

    expect(launches).toHaveLength(1);
    expect(result.structuredContent.isError).toBe(true);
    const id = /--(?:session-id|resume) "([^"]+)"/.exec(launches[0])![1];
    expect(result.structuredContent.sessionId).toBe(id);
    expect(isKnownSession(memberId, id)).toBe(true);
  }, 15_000);

  it('a stop that arrives while a retry is waiting prevents that retry', async () => {
    const member = makeTestAgent({ friendlyName: 'stopped-between' });
    memberId = member.id;
    addAgent(member);
    const launches: string[] = [];
    mockExecCommand.mockImplementation((async (cmd: string, _t?: number, _m?: number, onPid?: (pid: number) => void) => {
      if (!onPid) return { stdout: '', stderr: '', code: 0 };
      launches.push(cmd);
      return { stdout: '', stderr: 'overloaded_error: 529', code: 1 };
    }) as any);
    const run = executePrompt({ member_id: memberId, prompt: 'work', resume: false, timeout_s: 60 });
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 200)); // now in the pause before the retry
    await stopPrompt({ member_id: memberId });
    const result = await run as any;
    expect(launches).toHaveLength(1);
    expect(result.text).toContain('stopped by stop_prompt');
    expect(result.structuredContent.sessionId).toBe(/--session-id "([^"]+)"/.exec(launches[0])![1]);
  }, 15_000);

  it('a stop does not carry over: the next run still gets its normal retry', async () => {
    const member = makeTestAgent({ friendlyName: 'after-stop' });
    memberId = member.id;
    addAgent(member);
    await stopPrompt({ member_id: memberId });
    let launched = 0;
    mockExecCommand.mockImplementation((async (_cmd: string, _t?: number, _m?: number, onPid?: (pid: number) => void) => {
      if (onPid && ++launched === 1) throw new Error('hiccup');
      return { stdout: onPid ? JSON.stringify({ result: 'fine' }) : '', stderr: '', code: 0 };
    }) as any);
    const result = await executePrompt({ member_id: memberId, prompt: 'work', resume: false, timeout_s: 60 }) as any;
    expect(launched).toBe(2);
    expect(result.structuredContent.response).toBe('fine');
  });
});
