import os from 'node:os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executeCommand, resolveTilde } from '../src/tools/execute-command.js';
import type { ExecuteCommandResult } from '../src/tools/execute-command.js';
import type { SSHExecResult } from '../src/types.js';
import { preflightCheck } from '../src/services/preflight-check.js';

const mockPreflight = vi.mocked(preflightCheck);

const mockExecCommand = vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: vi.fn(),
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

describe('executeCommand', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('returns stdout on success', async () => {
    const member = makeTestAgent({ friendlyName: 'cmd-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'hello world\n', stderr: '', code: 0 });

    const result = await executeCommand({ member_id: member.id, command: 'echo hello world', timeout_s: 5 });
    expect(result).not.toBeTypeOf('string');
    const { text, structuredContent } = result as Exclude<typeof result, string>;
    expect(text).toContain('Exit code: 0');
    expect(text).toContain('hello world');
    expect(structuredContent).toEqual({ exitCode: 0, stdout: 'hello world\n', stderr: '' });
  });

  it('wraps command with work folder', async () => {
    const member = makeTestAgent({ workFolder: '/home/user/project' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await executeCommand({ member_id: member.id, command: 'ls', timeout_s: 5 });
    expect(mockExecCommand).toHaveBeenCalledWith(
      expect.stringContaining('/home/user/project'),
      5000,
      undefined,
      expect.any(Function)
    );
  });

  it('uses custom run_from when provided', async () => {
    const member = makeTestAgent({ workFolder: '/home/user/project' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await executeCommand({ member_id: member.id, command: 'ls', timeout_s: 5, run_from: '/tmp/other' });
    expect(mockExecCommand).toHaveBeenCalledWith(
      expect.stringContaining('/tmp/other'),
      5000,
      undefined,
      expect.any(Function)
    );
    expect(mockExecCommand).toHaveBeenCalledWith(
      expect.not.stringContaining('/home/user/project'),
      5000,
      undefined,
      expect.any(Function)
    );
  });

  it('returns non-zero exit code and stderr', async () => {
    const member = makeTestAgent({ friendlyName: 'fail-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: 'command not found', code: 127 });

    const result = await executeCommand({ member_id: member.id, command: 'nonexistent', timeout_s: 5 });
    const { text, structuredContent } = result as Exclude<typeof result, string>;
    expect(text).toContain('Exit code: 127');
    expect(text).toContain('command not found');
    expect(structuredContent).toEqual({ exitCode: 127, stdout: '', stderr: 'command not found' });
  });

  it('returns an isError transport_error result on a transport exception', async () => {
    const member = makeTestAgent({ friendlyName: 'err-member' });
    addAgent(member);
    mockExecCommand.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:22'));

    const result = await executeCommand({ member_id: member.id, command: 'echo hi', timeout_s: 5 });
    expect(typeof result).not.toBe('string');
    const { text, structuredContent } = result as Exclude<typeof result, string>;
    expect(text).toContain('Failed to execute command on "err-member"');
    expect(text).toContain('ECONNREFUSED');
    expect(text).not.toContain('Exit code: 0');
    expect(structuredContent).toEqual({
      isError: true,
      reason: 'transport_error',
      exitCode: -1,
      stdout: '',
      stderr: 'connect ECONNREFUSED 10.0.0.5:22',
    });
  });

  it('returns an isError timeout result when the exec hits the inactivity timeout', async () => {
    const member = makeTestAgent({ friendlyName: 'slow-member' });
    addAgent(member);
    mockExecCommand.mockRejectedValue(new Error('Command timed out after 600000ms of inactivity'));

    const result = await executeCommand({ member_id: member.id, command: 'bd dolt push', timeout_s: 600 });
    expect(typeof result).not.toBe('string');
    const { text, structuredContent } = result as Exclude<typeof result, string>;
    expect(text).toContain('Command timed out after 600000ms of inactivity');
    expect(structuredContent?.isError).toBe(true);
    expect(structuredContent?.reason).toBe('timeout');
    expect(structuredContent?.exitCode).toBe(-1);
  });

  it('classifies a max-total-time rejection as max_total_time', async () => {
    const member = makeTestAgent({ friendlyName: 'cap-member' });
    addAgent(member);
    mockExecCommand.mockRejectedValue(new Error('Command exceeded max total time of 5000ms'));

    const result = await executeCommand({ member_id: member.id, command: 'sleep 99', timeout_s: 5 });
    const { structuredContent } = result as Exclude<typeof result, string>;
    expect(structuredContent?.isError).toBe(true);
    expect(structuredContent?.reason).toBe('max_total_time');
  });

  it('returns member not found for invalid ID', async () => {
    const result = await executeCommand({ member_id: 'nonexistent', command: 'echo hi', timeout_s: 5 });
    expect(result).toContain('not found');
  });

  it('shows (no output) when stdout and stderr are empty', async () => {
    const member = makeTestAgent();
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const result = await executeCommand({ member_id: member.id, command: 'true', timeout_s: 5 });
    const { text } = result as Exclude<typeof result, string>;
    expect(text).toContain('(no output)');
  });

  it('includes both stdout and stderr when both present', async () => {
    const member = makeTestAgent();
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'output', stderr: 'warning', code: 0 });

    const result = await executeCommand({ member_id: member.id, command: 'cmd', timeout_s: 5 });
    const { text, structuredContent } = result as Exclude<typeof result, string>;
    expect(text).toContain('output');
    expect(text).toContain('[stderr]');
    expect(text).toContain('warning');
    // structuredContent.stdout stays clean -- no "[stderr]" marker mixed in,
    // this is exactly the field a JSON-parsing caller like fleet-sprint's
    // parseBdJson() should read instead of the display text.
    expect(structuredContent).toEqual({ exitCode: 0, stdout: 'output', stderr: 'warning' });
  });

  it('does not kill remote process on MCP client disconnect (abort signal)', async () => {
    // apra-fleet-d64.1: MCP transport drops must NOT kill the remote process.
    // Verify that firing the abort signal does not trigger additional
    // execCommand calls (which tryKillPid would do).
    const member = makeTestAgent({ friendlyName: 'abort-member' });
    addAgent(member);

    let resolveExec!: (v: SSHExecResult) => void;
    const execPromise = new Promise<SSHExecResult>((resolve) => { resolveExec = resolve; });
    mockExecCommand.mockReturnValueOnce(execPromise);

    // The SDK aborts extra.signal on a transport close; an explicit cancel
    // would also abort the session server's per-request cancelSignal. Passing
    // a cancelSignal that never aborts models a pure transport drop.
    const abortController = new AbortController();
    const cancelController = new AbortController();
    const resultPromise = executeCommand(
      { member_id: member.id, command: 'long-running-cmd', timeout_s: 60 },
      { signal: abortController.signal, cancelSignal: cancelController.signal },
    );

    // Fire the abort signal mid-flight (simulates MCP transport drop)
    abortController.abort();

    // Resolve the command normally -- the abort should NOT have killed it
    resolveExec({ stdout: 'done', stderr: '', code: 0 });

    const result = await resultPromise;
    const { text } = result as Exclude<typeof result, string>;
    expect(text).toContain('Exit code: 0');
    expect(text).toContain('done');

    // execCommand should have been called exactly once (the command itself),
    // NOT a second time for a kill command
    expect(mockExecCommand).toHaveBeenCalledTimes(1);
  });

  it('returns structuredContent with isError on preflight failure', async () => {
    const member = makeTestAgent({ friendlyName: 'offline-member' });
    addAgent(member);
    mockPreflight.mockResolvedValueOnce({
      ok: false,
      connectivity: false,
      authValid: false,
      reason: 'Member "offline-member" is unreachable: ECONNREFUSED',
      code: 'offline',
    });

    const result = await executeCommand({ member_id: member.id, command: 'echo hi', timeout_s: 5 });
    expect(typeof result).not.toBe('string');
    const { text, structuredContent } = result as ExecuteCommandResult;
    expect(text).toContain('[FAIL]');
    expect(text).toContain('offline-member');
    expect(structuredContent).toBeDefined();
    expect(structuredContent!.isError).toBe(true);
    expect(structuredContent!.reason).toBe('preflight_offline');
    expect(structuredContent!.exitCode).toBe(-1);
  });
});

describe('resolveTilde', () => {
  it('expands ~/path to homedir/path', () => {
    expect(resolveTilde('~/git/project')).toBe(os.homedir() + '/git/project');
  });

  it('expands bare ~ to homedir', () => {
    expect(resolveTilde('~')).toBe(os.homedir());
  });

  it('passes through absolute paths unchanged', () => {
    expect(resolveTilde('/absolute/path')).toBe('/absolute/path');
  });

  it('passes through relative paths unchanged', () => {
    expect(resolveTilde('relative/path')).toBe('relative/path');
  });
});
