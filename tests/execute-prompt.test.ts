import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, makeTestLocalAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { encryptPassword } from '../src/utils/crypto.js';
import { addAgent, getAgent } from '../src/services/registry.js';
import { executePrompt, buildFailureMessage, inFlightAgents, provisionedRemoteAgents } from '../src/tools/execute-prompt.js';
import { getStallDetector } from '../src/services/stall/index.js';
import { setStoredPid, clearStoredPid, getStoredPid, getAgentOS } from '../src/utils/agent-helpers.js';
import { getDetached, runningDetached } from '../src/services/detached-dispatch.js';
import { writeStatusline } from '../src/services/statusline.js';
import { getOsCommands } from '../src/os/index.js';
import type { SSHExecResult } from '../src/types.js';
import { setBudget, _resetBudgetState } from '../src/services/budget-awareness.js';
import { recordSessionUsage, _resetSessionUsage, DEFAULT_SIZE_BUCKET_TOKENS } from '../src/services/context-admission.js';
import { recordKnownSession, isKnownSession } from '../src/services/known-sessions.js';
import { localWorkspaceId } from '../src/services/token-issuer.js';
// apra-fleet-63x.2: the same pricing function FleetWorkflow.agent() calls
// (packages/apra-fleet-workflow/src/workflow/index.mjs's _resolveCost ->
// calculateCost) to turn a dispatch's reported usage into a real budget-
// tracked cost figure -- imported directly (relative path, not the package's
// "exports" map, which does not expose this submodule) so this test can
// prove the fix all the way through pricing, not just that a `usage` field
// exists on the structured error.
import { calculateCost } from '../packages/apra-fleet-workflow/src/workflow/pricing.mjs';
// apra-fleet-y8q.2: the client-side timeout-derivation function
// (packages/apra-fleet-client/src/client/api.mjs) whose sufficiency depends
// entirely on the server sharing one max_total_s deadline budget across an
// attempt and its retry (apra-fleet-y8q.1) -- imported here so the test can
// pin the client formula and the server's real retry-budget behavior
// together, not just each in isolation.
import { deriveTimeoutMs } from '@apralabs/apra-fleet-client';
// apra-fleet-6a7.1: mocked below so these tests can assert the self-heal
// CALL SITE in execute-prompt.ts (classified once, invoked once, gated by
// trustHealAttempted) without needing to also drive the real
// ClaudeProvider.ensureWorkspaceTrusted exec sequence -- that real
// implementation is already covered by tests/ensure-workspace-trusted.test.ts.
import { seedWorkspaceTrust } from '../src/utils/workspace-trust.js';
// tests/setup.ts globally mocks preflight-check.js (preflightCheck always
// resolves {ok: true} by default) so pre-existing dispatch tests are
// unaffected -- overridden per-test below to assert the preflight_* reason
// code mapping at the execute-prompt call site.
import { preflightCheck } from '../src/services/preflight-check.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import type { UsageLimitSignal } from '../src/providers/provider.js';

// AGY project binding (src/services/agy-project.ts) is covered by
// tests/agy-project.test.ts and tests/tool-provider.test.ts; here it is
// stubbed so agy dispatches keep their exec-call sequence.
vi.mock('../src/services/agy-project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/agy-project.js')>()),
  ensureAgyProject: vi.fn(async (agent: { agyProjectId?: string }) => {
    agent.agyProjectId = agent.agyProjectId ?? '1afd6dbb-498f-4918-a9d9-6da64b75a204';
    return { projectId: agent.agyProjectId };
  }),
}));


vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

const mockExecCommand = vi.fn<(cmd: string, timeout?: number, maxTotalMs?: number) => Promise<SSHExecResult>>();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: vi.fn(),
    transferFiles: vi.fn(),
    writeSecretFile: vi.fn(async (name: string) => `/home/testuser/${name}`),
    removeSecretFile: vi.fn(async () => {}),
    close: vi.fn(),
  }),
}));

// Agent-file provisioning (#336 / auto-refresh on dispatch) is covered in its own
// suite (execute-prompt-provisioning.test.ts) -- mock it away here so it doesn't
// consume the mockExecCommand queue and shift the call-index assertions below.
vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: vi.fn().mockReturnValue('.claude/agents/pm'),
}));

// apra-fleet-6a7.1: seedWorkspaceTrust is mocked so the workspace_not_trusted
// self-heal tests below can assert on the CALL SITE (invoked once, gated by
// trustHealAttempted) without also having to drive ClaudeProvider's real
// ensureWorkspaceTrusted exec sequence through mockExecCommand.
vi.mock('../src/utils/workspace-trust.js', () => ({
  seedWorkspaceTrust: vi.fn().mockResolvedValue(undefined),
}));

describe('executePrompt', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
    provisionedRemoteAgents.clear();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('rejects prompt containing {{secret.NAME}} token without executing', async () => {
    const member = makeTestAgent({ friendlyName: 'secret-guard' });
    addAgent(member);

    const result = await executePrompt({ member_id: member.id, prompt: 'use {{secret.github_pat}} to auth', resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('{{secret.NAME}} token');
    expect(resultText(result)).toContain('execute_command');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('rejects prompt with {{secret.NAME}} token regardless of surrounding text', async () => {
    const member = makeTestAgent({ friendlyName: 'secret-guard-2' });
    addAgent(member);

    const result = await executePrompt({ member_id: member.id, prompt: 'auth with {{secret.my_token_123}} please', resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('{{secret.NAME}} token');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('rejects prompt containing legacy {{secure.NAME}} token without executing', async () => {
    const member = makeTestAgent({ friendlyName: 'secure-guard-legacy' });
    addAgent(member);

    const result = await executePrompt({ member_id: member.id, prompt: 'use {{secure.github_pat}} to auth', resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('{{secret.NAME}} token');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('rejects prompt containing a mix of {{secret.NAME}} and {{secure.NAME}} tokens', async () => {
    const member = makeTestAgent({ friendlyName: 'mixed-guard' });
    addAgent(member);

    const result = await executePrompt({ member_id: member.id, prompt: 'use {{secret.a}} and {{secure.b}} to auth', resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('{{secret.NAME}} token');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('allows prompt without {{secret.NAME}} token', async () => {
    const member = makeTestAgent({ friendlyName: 'secure-allow' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-ok' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'authenticate using credential github_pat', resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('ok');
    expect(mockExecCommand).toHaveBeenCalled();
  });

  it('parses JSON response and returns result + session_id', async () => {
    const member = makeTestAgent({ friendlyName: 'ok-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'Hello world', session_id: 'sess-123' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('Hello world');
    expect(resultText(result)).toContain('sess-123');
    // 3 calls: writePromptFile + main command + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });

  it('returns auth advice on auth error without retry', async () => {
    const member = makeTestAgent({ friendlyName: 'auth-fail' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })          // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'Not logged in', code: 1 }) // main
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });         // deletePromptFile

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(resultText(result)).toContain('/login');
    expect(resultText(result)).toContain('provision_llm_auth');
    // 3 calls: writePromptFile + main command + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });

  it('buildFailureMessage: an auth-classified failure yields the member-kind wording', () => {
    const provider = { classifyError: () => 'auth' } as any;
    const result = { stdout: '', stderr: 'Not logged in', code: 1 } as any;
    const local = buildFailureMessage('m-local', 'local', result, provider);
    expect(local).toContain('interactively');
    expect(local).toContain('on this host');
    expect(local).not.toContain('provision_llm_auth');
    expect(buildFailureMessage('m-remote', 'remote', result, provider)).toContain('provision_llm_auth');
  });

  it('retries on server error after 5s delay and returns recovered result', async () => {
    const member = makeTestAgent({ friendlyName: 'retry-ok' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'HTTP 500 Internal Server Error', code: 1 })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ result: 'recovered', session_id: 'sess-r' }),
        stderr: '',
        code: 0,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;

    expect(resultText(result)).toContain('recovered');
    // 4 calls: writePromptFile + main (500) + retry (recovered) + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });

  it('returns error after server error retry also fails', async () => {
    const member = makeTestAgent({ friendlyName: 'retry-fail' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'HTTP 500 Internal Server Error', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: 'HTTP 500 Internal Server Error', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;

    expect(resultText(result)).toContain('500');
    expect(resultText(result)).toContain('failed');
    // 4 calls: writePromptFile + main (500) + retry (500) + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });

  it('compounds stale-session retry with server-error retry (3 calls)', async () => {
    const member = makeTestAgent({ friendlyName: 'compound', sessionId: 'old-sess' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })                    // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'session not found', code: 1 })   // stale session
      .mockResolvedValueOnce({ stdout: '', stderr: 'HTTP 500 error', code: 1 })       // stale retry -> 500
      .mockResolvedValueOnce({                                                          // server retry -> ok
        stdout: JSON.stringify({ result: 'finally', session_id: 'sess-new' }),
        stderr: '',
        code: 0,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });                   // deletePromptFile

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;

    expect(resultText(result)).toContain('finally');
    // 5 calls: writePromptFile + main (stale) + stale-retry (500) + server-retry (ok) + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(5);
  });

  it('retries stale session without session ID', async () => {
    const member = makeTestAgent({ friendlyName: 'stale', sessionId: 'old-sess' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })           // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'session error', code: 1 })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ result: 'fresh', session_id: 'sess-new' }),
        stderr: '',
        code: 0,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });          // deletePromptFile

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(resultText(result)).toContain('fresh');
    // 4 calls: writePromptFile + main (stale) + stale-retry (fresh) + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });

  it('passes model parameter to the generated command', async () => {
    const member = makeTestAgent({ friendlyName: 'model-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-m' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'opus' });
    // calls[0] = writePromptFile, calls[1] = main prompt command
    expect(mockExecCommand.mock.calls[1][0]).toContain('--model');
    expect(mockExecCommand.mock.calls[1][0]).toContain('opus');
  });

  it('defaults to standard tier model when model param is omitted', async () => {
    const member = makeTestAgent({ friendlyName: 'default-model-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-d' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    // Default provider is Claude; standard tier is the bare alias "sonnet"
    // (auto-resolves to the current generation -- never a pinned dated ID)
    // calls[0] = writePromptFile, calls[1] = main prompt command
    expect(mockExecCommand.mock.calls[1][0]).toContain('--model');
    expect(mockExecCommand.mock.calls[1][0]).toContain('"sonnet"');
  });

  it('uses explicit model param unchanged when provided', async () => {
    const member = makeTestAgent({ friendlyName: 'explicit-model-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-e' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'claude-opus-4-6' });
    // calls[0] = writePromptFile, calls[1] = main prompt command
    expect(mockExecCommand.mock.calls[1][0]).toContain('--model');
    expect(mockExecCommand.mock.calls[1][0]).toContain('claude-opus-4-6');
    expect(mockExecCommand.mock.calls[1][0]).not.toContain('"sonnet"');
  });

  it('resolves tier name "standard" to the "sonnet" alias', async () => {
    const member = makeTestAgent({ friendlyName: 'tier-standard-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-ts' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'standard' });
    // calls[0] = writePromptFile, calls[1] = main prompt command
    expect(mockExecCommand.mock.calls[1][0]).toContain('--model');
    expect(mockExecCommand.mock.calls[1][0]).toContain('"sonnet"');
    expect(mockExecCommand.mock.calls[1][0]).not.toContain('"standard"');
  });

  it('resolves tier name "cheap" to the "haiku" alias', async () => {
    const member = makeTestAgent({ friendlyName: 'tier-cheap-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-tc' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'cheap' });
    // calls[0] = writePromptFile, calls[1] = main prompt command
    expect(mockExecCommand.mock.calls[1][0]).toContain('--model');
    expect(mockExecCommand.mock.calls[1][0]).toContain('"haiku"');
    expect(mockExecCommand.mock.calls[1][0]).not.toContain('"cheap"');
  });

  it('resolves tier name "premium" to the "opus" alias', async () => {
    const member = makeTestAgent({ friendlyName: 'tier-premium-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-tp' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'premium' });
    // calls[0] = writePromptFile, calls[1] = main prompt command
    expect(mockExecCommand.mock.calls[1][0]).toContain('--model');
    expect(mockExecCommand.mock.calls[1][0]).toContain('"opus"');
    expect(mockExecCommand.mock.calls[1][0]).not.toContain('"premium"');
  });

  it('reports the resolved model id in structuredContent on success (premium tier -> opus)', async () => {
    const member = makeTestAgent({ friendlyName: 'model-id-success-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-mid' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'premium' });
    expect(result.structuredContent?.model).toBe('opus');
  });

  it('prefers the provider-reported model id (result modelUsage) over the resolved alias, and labels it reported', async () => {
    const member = makeTestAgent({ friendlyName: 'model-id-reported-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({
        type: 'result', result: 'done', session_id: 'sess-mid-rep',
        modelUsage: {
          'claude-haiku-9-9': { inputTokens: 10, outputTokens: 5 },
          'claude-opus-9-9': { inputTokens: 900, outputTokens: 400 },
        },
      }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'premium' });
    expect(result.structuredContent).toMatchObject({ model: 'claude-opus-9-9', modelSource: 'reported' });
  });

  it('picks the reported model by cache-inclusive tokens (or cost), not uncached tokens alone', async () => {
    const run = async (name: string, modelUsage: object) => {
      const member = makeTestAgent({ friendlyName: name });
      addAgent(member);
      mockExecCommand.mockResolvedValue({
        stdout: JSON.stringify({ type: 'result', result: 'done', session_id: `sess-${name}`, modelUsage }),
        stderr: '', code: 0,
      });
      return executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'premium' });
    };
    const byTokens = await run('model-cache-member', {
      'side-model': { inputTokens: 50, outputTokens: 20 },
      'main-model': { inputTokens: 3, outputTokens: 10, cacheReadInputTokens: 40000, cacheCreationInputTokens: 500 },
    });
    expect(byTokens.structuredContent?.model).toBe('main-model');
    const byCost = await run('model-cost-member', {
      'side-model': { inputTokens: 900, outputTokens: 900, costUSD: 0.001 },
      'main-model': { inputTokens: 10, outputTokens: 10, costUSD: 0.5 },
    });
    expect(byCost.structuredContent?.model).toBe('main-model');
  });

  it('labels the model as resolved when the provider reports none', async () => {
    const member = makeTestAgent({ friendlyName: 'model-id-resolved-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-mid-res' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'premium' });
    expect(result.structuredContent).toMatchObject({ model: 'opus', modelSource: 'resolved' });
  });

  it('reports the resolved model id on a max_turns_exhausted typed failure', async () => {
    const member = makeTestAgent({ friendlyName: 'model-id-max-turns-member' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ type: 'result', subtype: 'error_max_turns', terminal_reason: 'max_turns', result: 'stopped', session_id: 'sess-mid-mt' }),
        stderr: '',
        code: 1,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'premium' });
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_turns_exhausted', sessionId: 'sess-mid-mt', model: 'opus' });
  });

  it('reports usage via structuredContent when present in response', async () => {
    const member = makeTestAgent({ friendlyName: 'token-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-t', usage: { input_tokens: 100, output_tokens: 200 } }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(resultText(result)).not.toContain('Tokens:');
    if (typeof result !== 'string') {
      expect(result.structuredContent).toMatchObject({
        response: 'done',
        usage: { input_tokens: 100, output_tokens: 200, total_tokens: 300 },
      });
    }
  });

  it('does not append token line when usage is absent', async () => {
    const member = makeTestAgent({ friendlyName: 'no-token-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-nt' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(resultText(result)).not.toContain('Tokens:');
    expect(getAgent(member.id)?.tokenUsage).toBeUndefined();
  });

  it('accumulates tokenUsage on member when usage is present in response', async () => {
    const member = makeTestAgent({ friendlyName: 'accumulate-token-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-acc', usage: { input_tokens: 50, output_tokens: 75 } }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(getAgent(member.id)?.tokenUsage).toEqual({ input: 50, output: 75 });
  });

  it('accumulates tokenUsage on top of existing values when member already has tokenUsage', async () => {
    const member = makeTestAgent({ friendlyName: 'accumulate-existing-member', tokenUsage: { input: 30, output: 20 } });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'done', session_id: 'sess-acc2', usage: { input_tokens: 10, output_tokens: 5 } }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(getAgent(member.id)?.tokenUsage).toEqual({ input: 40, output: 25 });
  });

  it('returns raw error for unknown error without retry', async () => {
    const member = makeTestAgent({ friendlyName: 'unknown-err' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: '',
      stderr: 'something unexpected happened',
      code: 1,
    });

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(resultText(result)).toContain('something unexpected happened');
    expect(resultText(result)).toContain('failed');
    // 3 calls: writePromptFile + main command + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });
});

describe('session-id collision fix', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('fresh session command contains --session-id <uuid>, never -c', async () => {
    const member = makeTestAgent({ friendlyName: 'fresh-sid' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'any' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toMatch(/--session-id "[0-9a-f-]+"/);
    expect(cmd).not.toContain(' -c');
    expect(cmd).not.toContain('--resume');
  });

  it('resumed session command contains --resume <stored-id>, never -c', async () => {
    const member = makeTestAgent({ friendlyName: 'resume-sid', sessionId: 'stored-sess-42' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'stored-sess-42' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });

    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toContain('--resume "stored-sess-42"');
    expect(cmd).not.toContain(' -c');
    expect(cmd).not.toContain('--session-id');
  });

  it('resume=true with no stored ID mints fresh --session-id, not -c', async () => {
    const member = makeTestAgent({ friendlyName: 'resume-no-id' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'any' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });

    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toMatch(/--session-id "[0-9a-f-]+"/);
    expect(cmd).not.toContain(' -c');
    expect(cmd).not.toContain('--resume');
  });

  it('session-id mismatch: does not persist wrong id', async () => {
    const member = makeTestAgent({ friendlyName: 'mismatch-sid' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'wrong-id-from-cli' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    const updated = getAgent(member.id);
    expect(updated?.sessionId).not.toBe('wrong-id-from-cli');
  });

  it('session-id match: persists the minted id', async () => {
    const member = makeTestAgent({ friendlyName: 'match-sid', sessionId: 'stored-id' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'stored-id' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });

    const updated = getAgent(member.id);
    expect(updated?.sessionId).toBe('stored-id');
  });
});

describe('kill-before-retry (T5)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) clearStoredPid(memberId);
  });

  it('issues kill command as first call when a PID is stored', async () => {
    const member = makeTestAgent({ friendlyName: 'kill-first' });
    memberId = member.id;
    addAgent(member);
    setStoredPid(memberId, 5555);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // tryKillPid -> kill -9 5555
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok', session_id: 's1' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('ok');
    // 4 calls: kill + writePromptFile + main + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
    expect(mockExecCommand.mock.calls[0][0]).toContain('kill');
    expect(mockExecCommand.mock.calls[0][0]).toContain('5555');
  });

  it('clears stored PID on successful completion', async () => {
    const member = makeTestAgent({ friendlyName: 'clear-on-success' });
    memberId = member.id;
    addAgent(member);
    setStoredPid(memberId, 7777);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // tryKillPid
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'done', session_id: 's2' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(getStoredPid(memberId)).toBeUndefined();
  });

  it('does not issue a kill command when no PID is stored', async () => {
    const member = makeTestAgent({ friendlyName: 'no-kill' });
    memberId = member.id;
    addAgent(member);
    // no PID stored

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok', session_id: 's3' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    // 3 calls (no kill): writePromptFile + main + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });

  it('kill command has short timeout (5000ms)', async () => {
    const member = makeTestAgent({ friendlyName: 'kill-timeout' });
    memberId = member.id;
    addAgent(member);
    setStoredPid(memberId, 4444);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // kill
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok', session_id: 's4' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 300 });

    // Kill call must use 5000ms timeout, not the full 300000ms prompt timeout
    expect(mockExecCommand.mock.calls[0][1]).toBe(5000);
  });
});

describe('inv token prepend (T4)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('prepends [inv] token to -p argument in fresh session', async () => {
    const member = makeTestAgent({ friendlyName: 'inv-fresh' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-inv-1' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    // calls[1] = main prompt command (calls[0] = writePromptFile)
    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toContain('-p "[');
    expect(cmd).toContain('] Your task is described in');
    // Check inv token is a 5-character alphanumeric string
    const invMatch = cmd.match(/-p "\[([a-z0-9]{5})\]/);
    expect(invMatch).not.toBeNull();
  });

  it('prepends [inv] token to -p argument in resumed session', async () => {
    const member = makeTestAgent({ friendlyName: 'inv-resume', sessionId: 'old-sess' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-inv-2' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });

    // calls[1] = main prompt command (calls[0] = writePromptFile)
    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toContain('-p "[');
    expect(cmd).toContain('] Your task is described in');
    // Check inv token is a 5-character alphanumeric string
    const invMatch = cmd.match(/-p "\[([a-z0-9]{5})\]/);
    expect(invMatch).not.toBeNull();
  });

  it('inv token is unique across calls', async () => {
    const member1 = makeTestAgent({ friendlyName: 'inv-unique-1' });
    const member2 = makeTestAgent({ friendlyName: 'inv-unique-2' });
    addAgent(member1);
    addAgent(member2);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-unique' }),
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member1.id, prompt: 'hi1', resume: false, timeout_s: 5 });
    await executePrompt({ member_id: member2.id, prompt: 'hi2', resume: false, timeout_s: 5 });

    // Extract inv tokens from both commands
    const cmd1 = mockExecCommand.mock.calls[1][0];
    const cmd2 = mockExecCommand.mock.calls[4][0]; // [0]=writePromptFile, [1]=main, [2]=deletePromptFile, [3]=writePromptFile, [4]=main

    const invMatch1 = cmd1.match(/-p "\[([a-z0-9]{5})\]/);
    const invMatch2 = cmd2.match(/-p "\[([a-z0-9]{5})\]/);

    expect(invMatch1).not.toBeNull();
    expect(invMatch2).not.toBeNull();
    // The tokens should be different (statistically very likely with 5 random alphanumeric chars)
    expect(invMatch1![1]).not.toBe(invMatch2![1]);
  });
});

describe('busy-state clear on all exit paths (T5)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) inFlightAgents.delete(memberId);
  });

  it('clears inFlightAgents and calls writeStatusline after success (exit=0)', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-exit0' });
    memberId = member.id;
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok', session_id: 's1' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });

    await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(vi.mocked(writeStatusline).mock.calls.some(
      c => c[0] instanceof Map && c[0].get(memberId) === 'idle'
    )).toBe(true);
  });

  it('clears inFlightAgents and sets idle after failure (exit=1)', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-exit1' });
    memberId = member.id;
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: 'unexpected error', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });

    await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(vi.mocked(writeStatusline).mock.calls.some(
      c => c[0] instanceof Map && c[0].get(memberId) === 'idle'
    )).toBe(true);
  });

  it('clears inFlightAgents and sets offline after SSH connection failure survives the apra-fleet-02s.1 dispatch-exception retry', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-exception' });
    memberId = member.id;
    addAgent(member);
    // apra-fleet-02s.1 gives the main execCommand call one bounded retry on a
    // thrown exception -- a persistent SSH failure must reject BOTH attempts
    // (not just the first) to still reach the outer catch's offline marking.
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })
      .mockRejectedValueOnce(new Error('ssh connection lost'))
      .mockRejectedValueOnce(new Error('ssh connection lost'))
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(vi.mocked(writeStatusline).mock.calls.some(
      c => c[0] instanceof Map && c[0].get(memberId) === 'offline'
    )).toBe(true);
  });

  it('clears inFlightAgents and sets idle after AbortSignal fires', async () => {
    const controller = new AbortController();
    const member = makeTestAgent({ friendlyName: 'ep-abort' });
    memberId = member.id;
    addAgent(member);

    let resolveMain!: (v: SSHExecResult) => void;
    const mainPromise = new Promise<SSHExecResult>(res => { resolveMain = res; });

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce(() => mainPromise)                    // main -- hangs until killed
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });      // tryKillPid + deletePromptFile

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal },
    );

    controller.abort();
    resolveMain({ stdout: '', stderr: 'killed', code: 1 });

    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(vi.mocked(writeStatusline).mock.calls.some(
      c => c[0] instanceof Map && c[0].get(memberId) === 'idle'
    )).toBe(true);
  });
});

describe('server-side member reservation enforced at dispatch (apra-fleet-eft.10.3)', () => {
  let memberId: string;
  const savedSprintEnv = process.env.APRA_FLEET_SPRINT_ID;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
    delete process.env.APRA_FLEET_SPRINT_ID;
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) inFlightAgents.delete(memberId);
    if (savedSprintEnv === undefined) delete process.env.APRA_FLEET_SPRINT_ID;
    else process.env.APRA_FLEET_SPRINT_ID = savedSprintEnv;
  });

  it('rejects a dispatch to a member reserved by a DIFFERENT sprint, naming the owning sprint, without dispatching', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-reserved', reservedBy: 'sprint-owner' });
    memberId = member.id;
    addAgent(member);
    process.env.APRA_FLEET_SPRINT_ID = 'sprint-other';

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('reserved by sprint "sprint-owner"');
    expect(resultText(result)).toContain('ep-reserved');
    expect(mockExecCommand).not.toHaveBeenCalled();
    expect(inFlightAgents.has(memberId)).toBe(false);
    if (typeof result !== 'string' && result.structuredContent) {
      expect(result.structuredContent.reason).toBe('reserved');
    }
  });

  it('rejects a manual dispatch (no APRA_FLEET_SPRINT_ID) to a reserved member -- closes the manual-CLI bypass', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-manual', reservedBy: 'sprint-owner' });
    memberId = member.id;
    addAgent(member);

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('reserved by sprint "sprint-owner"');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('allows a dispatch from the OWNING sprint against its reserved member', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-owner', reservedBy: 'sprint-owner' });
    memberId = member.id;
    addAgent(member);
    process.env.APRA_FLEET_SPRINT_ID = 'sprint-owner';
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'owner-ok', session_id: 'sess-owner' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('owner-ok');
    expect(mockExecCommand).toHaveBeenCalled();
  });

  it('allows a dispatch to an UNRESERVED member regardless of sprint env (no-reservation behavior unchanged)', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-free' });
    memberId = member.id;
    addAgent(member);
    process.env.APRA_FLEET_SPRINT_ID = 'sprint-other';
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'free-ok', session_id: 'sess-free' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('free-ok');
    expect(mockExecCommand).toHaveBeenCalled();
  });

  // apra-fleet-eft.29 / eft.29.1: the CLI/shared-fleet-server path (eft.7.1)
  // never stamps APRA_FLEET_SPRINT_ID on the (pre-existing, never-spawned-by-
  // the-sprint) fleet server process, so a member reserved by ITS OWN owning
  // sprint was rejected as if from another sprint. A per-call `sprint_id`
  // (the same opaque token the caller already passed to member_reservation)
  // must be preferred over the env var for this comparison.
  it('allows a dispatch from the OWNING sprint via per-call sprint_id, even with no/mismatched APRA_FLEET_SPRINT_ID env (eft.29.1)', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-owner-sprintid', reservedBy: 'integ-smoke-1784570804' });
    memberId = member.id;
    addAgent(member);
    // Deliberately left unset (the eft.29 repro condition): the shared fleet
    // server process was never stamped with this sprint's identity.
    expect(process.env.APRA_FLEET_SPRINT_ID).toBeUndefined();
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'owner-ok-via-sprint-id', session_id: 'sess-owner-2' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({
      member_id: memberId,
      prompt: 'hi',
      resume: false,
      timeout_s: 5,
      sprint_id: 'integ-smoke-1784570804',
    });

    expect(resultText(result)).toContain('owner-ok-via-sprint-id');
    expect(mockExecCommand).toHaveBeenCalled();
  });

  it('still rejects a dispatch whose sprint_id names a DIFFERENT sprint than the reservation, even if APRA_FLEET_SPRINT_ID happens to match the owner (sprint_id takes precedence)', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-cross-sprintid', reservedBy: 'sprint-owner' });
    memberId = member.id;
    addAgent(member);
    process.env.APRA_FLEET_SPRINT_ID = 'sprint-owner';

    const result = await executePrompt({
      member_id: memberId,
      prompt: 'hi',
      resume: false,
      timeout_s: 5,
      sprint_id: 'sprint-intruder',
    });

    expect(resultText(result)).toContain('reserved by sprint "sprint-owner"');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  // apra-fleet-eft.29.2 acceptance criterion 3: an UNRESERVED member with NO
  // per-call sprint_id and currentSprintId() undefined (no APRA_FLEET_SPRINT_ID
  // env either) must dispatch unchanged -- the eft.29.1 sprint_id plumbing
  // must not regress the pre-existing no-reservation path.
  it('dispatches unchanged for an unreserved member with no sprint_id and no APRA_FLEET_SPRINT_ID env (no regression to the no-reservation path)', async () => {
    const member = makeTestAgent({ friendlyName: 'ep-free-no-token' });
    memberId = member.id;
    addAgent(member);
    expect(process.env.APRA_FLEET_SPRINT_ID).toBeUndefined();
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'free-no-token-ok', session_id: 'sess-free-no-token' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('free-no-token-ok');
    expect(mockExecCommand).toHaveBeenCalled();
    if (typeof result !== 'string' && result.structuredContent) {
      expect(result.structuredContent.reason).not.toBe('reserved');
    }
  });
});

describe('no-LLM members are rejected, never dispatched (apra-fleet-us9.14)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) inFlightAgents.delete(memberId);
  });

  it('rejects execute_prompt for a member with llm_provider "none", with a clear error pointing to execute_command, without ever entering busy state', async () => {
    const member = makeTestAgent({ friendlyName: 'no-llm-member', llmProvider: 'none' });
    memberId = member.id;
    addAgent(member);

    const result = await executePrompt({ member_id: memberId, prompt: 'do something', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('no-llm-member');
    expect(resultText(result)).toContain('execute_command');
    expect(mockExecCommand).not.toHaveBeenCalled();
    expect(inFlightAgents.has(memberId)).toBe(false);
  });
});

describe('MCP disconnect cleanup (T10)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) {
      inFlightAgents.delete(memberId);
      getStallDetector().stallCheckList.delete(memberId);
    }
  });

  // An MCP session's handler gets extra.signal (aborted by the SDK on an
  // explicit cancel AND when the session's transport closes) plus
  // extra.cancelSignal (aborted on an explicit cancel only).
  it('caller disconnect (extra.signal aborted, cancelSignal not) neither kills nor aborts the dispatch; its outcome is recorded', async () => {
    const sdk = new AbortController();
    const cancel = new AbortController();
    const member = makeTestAgent({ friendlyName: 'disconnect-continues' });
    memberId = member.id;
    addAgent(member);

    let dispatchSignalSeen: AbortSignal | undefined;
    let finish!: (v: SSHExecResult) => void;
    const commands: string[] = [];
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((cmd: string, _t?: number, _m?: number, onPid?: (pid: number) => void, signal?: AbortSignal) => {
        commands.push(cmd);
        dispatchSignalSeen = signal;
        setStoredPid(memberId, 4343);
        onPid?.(4343);
        return new Promise<SSHExecResult>((resolve) => { finish = resolve; });
      })
      .mockImplementation(async (cmd: string) => {
        commands.push(cmd);
        // The busy gate's liveness probe of the locked pid: still running.
        return { stdout: cmd.includes('kill -0') ? 'ALIVE' : '', stderr: '', code: 0 };
      });

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 600 },
      { signal: sdk.signal, cancelSignal: cancel.signal },
    );
    await vi.advanceTimersByTimeAsync(0);
    sdk.abort(); // the transport closed under the request
    await vi.advanceTimersByTimeAsync(0);

    expect(dispatchSignalSeen?.aborted).toBe(false);
    expect(commands.some((c) => c.includes('4343') && !c.includes('kill -0'))).toBe(false);
    expect(inFlightAgents.has(memberId)).toBe(true);
    expect(runningDetached(memberId, 'execute_prompt')?.tool).toBe('execute_prompt');

    // A re-issued call is busy-rejected with the detached record attached.
    const again = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 600 });
    const sc = (again as { structuredContent?: Record<string, any> }).structuredContent;
    expect(sc?.reason).toBe('busy');
    expect(sc?.detachedDispatch).toMatchObject({ tool: 'execute_prompt' });
    expect(sc?.detachedDispatch.finishedAt).toBeUndefined();

    finish({ stdout: JSON.stringify({ type: 'result', result: 'done-after-disconnect', session_id: 'sess-detached' }), stderr: '', code: 0 });
    const result = await promise;
    expect(resultText(result)).toContain('done-after-disconnect');
    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(getStallDetector().stallCheckList.has(memberId)).toBe(false);
    expect(getDetached(memberId)).toMatchObject({ tool: 'execute_prompt', outcome: 'ok', exitCode: 0, sessionId: 'sess-detached' });
    expect(getDetached(memberId)?.finishedAt).toBeTruthy();
  });

  it('a detached dispatch that fails records the typed reason it returned', async () => {
    const sdk = new AbortController();
    const cancel = new AbortController();
    const member = makeTestAgent({ friendlyName: 'disconnect-fails' });
    memberId = member.id;
    addAgent(member);

    let finish!: (v: SSHExecResult) => void;
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce(() => new Promise<SSHExecResult>((resolve) => { finish = resolve; }))
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 600 },
      { signal: sdk.signal, cancelSignal: cancel.signal },
    );
    await vi.advanceTimersByTimeAsync(0);
    sdk.abort();
    await vi.advanceTimersByTimeAsync(0);
    finish({ stdout: '', stderr: 'boom', code: 1 });
    const result = await promise;
    const reason = (result as { structuredContent?: { reason?: string } }).structuredContent?.reason;
    expect(reason).toBeTruthy();
    expect(getDetached(memberId)).toMatchObject({ tool: 'execute_prompt', outcome: 'failed', reason });
  });

  it('explicit cancel (cancelSignal) kills the member pid and aborts the dispatch', async () => {
    const sdk = new AbortController();
    const cancel = new AbortController();
    const member = makeTestAgent({ friendlyName: 'explicit-cancel' });
    memberId = member.id;
    addAgent(member);

    const commands: string[] = [];
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _t?: number, _m?: number, onPid?: (pid: number) => void, signal?: AbortSignal) => {
        setStoredPid(memberId, 4444);
        onPid?.(4444);
        return new Promise<SSHExecResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Command aborted by client')), { once: true });
        });
      })
      .mockImplementation(async (cmd: string) => { commands.push(cmd); return { stdout: '', stderr: '', code: 0 }; });

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 600 },
      { signal: sdk.signal, cancelSignal: cancel.signal },
    );
    await vi.advanceTimersByTimeAsync(0);
    cancel.abort('user pressed Esc'); // the tracker aborts cancelSignal first,
    sdk.abort('user pressed Esc');    // then the SDK aborts extra.signal
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(resultText(result)).toContain('aborted');
    expect(commands.some((c) => c.includes('4444'))).toBe(true);
    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(getDetached(memberId)).toBeUndefined();
  });

  it('abort signal unblocks execCommand and triggers finally cleanup when subprocess never exits', async () => {
    const controller = new AbortController();
    const member = makeTestAgent({ friendlyName: 'abort-hang' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _t?: number, _m?: number, _p?: (pid: number) => void, signal?: AbortSignal) => {
        return new Promise<SSHExecResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Command aborted by client')), { once: true });
        });
      })
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });  // tryKillPid + deletePromptFile

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal },
    );

    // Flush microtasks so executePrompt reaches the main execCommand and attaches the abort listener
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(resultText(result)).toContain('aborted');
    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(getStallDetector().stallCheckList.has(memberId)).toBe(false);
    expect(vi.mocked(writeStatusline).mock.calls.some(
      c => c[0] instanceof Map && c[0].get(memberId) === 'idle'
    )).toBe(true);
  });

  it('finally runs and cleans up even when tryKillPid rejects', async () => {
    const controller = new AbortController();
    const member = makeTestAgent({ friendlyName: 'abort-kill-fail' });
    memberId = member.id;
    addAgent(member);
    setStoredPid(memberId, 9999);

    let callCount = 0;
    mockExecCommand.mockImplementation((_cmd: string, _t?: number, _m?: number, _p?: (pid: number) => void, signal?: AbortSignal) => {
      callCount++;
      if (callCount === 1) {
        // tryKillPid for stored PID 9999
        return Promise.resolve({ stdout: '', stderr: '', code: 0 });
      }
      if (callCount === 2) {
        // writePromptFile
        return Promise.resolve({ stdout: '', stderr: '', code: 0 });
      }
      if (callCount === 3) {
        // main execCommand -- hangs until abort
        return new Promise<SSHExecResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Command aborted by client')), { once: true });
        });
      }
      if (callCount === 4) {
        // tryKillPid from abortHandler -- rejects (kill failed)
        return Promise.reject(new Error('kill failed: no such process'));
      }
      // deletePromptFile
      return Promise.resolve({ stdout: '', stderr: '', code: 0 });
    });

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal },
    );

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(getStallDetector().stallCheckList.has(memberId)).toBe(false);
  });

  it('does not mark agent offline for abort errors', async () => {
    const controller = new AbortController();
    const member = makeTestAgent({ friendlyName: 'abort-not-offline' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _t?: number, _m?: number, _p?: (pid: number) => void, signal?: AbortSignal) => {
        return new Promise<SSHExecResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Command aborted by client')), { once: true });
        });
      })
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal },
    );

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    const offlineCalls = vi.mocked(writeStatusline).mock.calls.filter(
      c => c[0] instanceof Map && c[0].get(memberId) === 'offline'
    );
    expect(offlineCalls).toHaveLength(0);
    expect(vi.mocked(writeStatusline).mock.calls.some(
      c => c[0] instanceof Map && c[0].get(memberId) === 'idle'
    )).toBe(true);
  });

  // apra-fleet-d64.1: MCP transport drops must NOT abort the in-flight SSH
  // dispatch -- a caller disconnect is in neither half of dispatchSignal
  // (explicit cancelSignal + stall controller), so aborting extra.signal
  // while cancelSignal stays live (a transport drop) must NOT reach
  // strategy.execCommand. The remote command keeps running until it settles
  // on its own; the dispatch resolves normally once it does.
  it('MCP client disconnect (aborting extra.signal) does not abort execCommand -- the remote command keeps running until it settles on its own', async () => {
    const controller = new AbortController();
    const member = makeTestAgent({ friendlyName: 'mcp-disconnect-no-abort' });
    memberId = member.id;
    addAgent(member);

    let dispatchSignalSeen: AbortSignal | undefined;
    let resolveMain!: (v: SSHExecResult) => void;

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _t?: number, _m?: number, _p?: (pid: number) => void, signal?: AbortSignal) => {
        dispatchSignalSeen = signal;
        return new Promise<SSHExecResult>((resolve) => { resolveMain = resolve; });
      })
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal, cancelSignal: new AbortController().signal },
    );

    // Flush microtasks so executePrompt reaches the main execCommand and attaches the abort listener
    await vi.advanceTimersByTimeAsync(0);

    // Simulate an MCP transport drop.
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    // dispatchSignal (what execCommand actually receives) must NOT have been
    // aborted by the MCP client disconnect, and the dispatch must still be
    // in flight -- it does not settle just because the client went away.
    expect(dispatchSignalSeen?.aborted).toBe(false);
    expect(inFlightAgents.has(memberId)).toBe(true);

    // The remote command eventually finishes on its own.
    resolveMain({ stdout: JSON.stringify({ result: 'done-after-disconnect', session_id: 's1' }), stderr: '', code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(resultText(result)).toContain('done-after-disconnect');
    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(getStallDetector().stallCheckList.has(memberId)).toBe(false);
  });

  // apra-fleet-d64.1: cleanup-despite-a-failed-kill on the stall path --
  // the stall detector's onStall callback fires tryKillPid best-effort and
  // swallows its rejection. This test
  // drives onStall directly, mirroring the "confirmed stall" describe block
  // below, to prove the finally block still cleans up when that kill fails.
  it('finally runs and cleans up even when the stall-triggered tryKillPid rejects', async () => {
    const member = makeTestAgent({ friendlyName: 'abort-kill-fail' });
    memberId = member.id;
    addAgent(member);
    // No PID stored yet -- the pre-check tryKillPid at the top of executePrompt is a no-op.

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _t?: number, _m?: number, onPidCaptured?: (pid: number) => void, signal?: AbortSignal) => {
        // Simulate the remote pid being captured mid-flight (as the real
        // strategy does via setStoredPid + onPidCaptured), then hang until
        // the stall detector aborts it.
        setStoredPid(memberId, 9999);
        onPidCaptured?.(9999);
        return new Promise<SSHExecResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Command aborted by client')), { once: true });
        });
      })
      .mockRejectedValueOnce(new Error('kill failed: no such process'))  // tryKillPid from onStall -- rejects (swallowed)
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5, max_total_s: 3600 });

    await vi.advanceTimersByTimeAsync(0);

    const entry = getStallDetector().getEntry(memberId);
    expect(entry).toBeDefined();

    // Simulate the poll loop confirming a stall, bypassing the real threshold.
    entry?.onStall?.();
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(getStoredPid(memberId)).toBeUndefined();
    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(getStallDetector().stallCheckList.has(memberId)).toBe(false);
  });

  // apra-fleet-d64.1: an MCP disconnect is a graceful, logged event (see
  // watchCaller's onDisconnect in execute-prompt.ts) rather than a kill -- it must never mark
  // the agent offline, and once the remote command finishes on its own the
  // dispatch settles idle exactly as a normal completion would.
  it('does not mark agent offline when the MCP client disconnects -- the session settles idle once the remote command finishes', async () => {
    const controller = new AbortController();
    const member = makeTestAgent({ friendlyName: 'abort-not-offline' });
    memberId = member.id;
    addAgent(member);

    let resolveMain!: (v: SSHExecResult) => void;
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce(() => new Promise<SSHExecResult>((resolve) => { resolveMain = resolve; }))
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal, cancelSignal: new AbortController().signal },
    );

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();  // simulate an MCP transport drop
    await vi.advanceTimersByTimeAsync(0);

    resolveMain({ stdout: JSON.stringify({ result: 'ok-after-disconnect', session_id: 's2' }), stderr: '', code: 0 });
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    const offlineCalls = vi.mocked(writeStatusline).mock.calls.filter(
      c => c[0] instanceof Map && c[0].get(memberId) === 'offline'
    );
    expect(offlineCalls).toHaveLength(0);
    expect(vi.mocked(writeStatusline).mock.calls.some(
      c => c[0] instanceof Map && c[0].get(memberId) === 'idle'
    )).toBe(true);
  });
});

describe('confirmed stall aborts the in-flight dispatch (apra-fleet-3c9.2)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) {
      inFlightAgents.delete(memberId);
      getStallDetector().stallCheckList.delete(memberId);
    }
  });

  // apra-fleet-3c9 (root cause of a 60.5-minute hung dispatch): before
  // apra-fleet-3c9.1, the stall detector's onStall callback killed the remote
  // pid but had no handle on the pending strategy.execCommand() promise, so a
  // CONFIRMED stall still left the client waiting out its full
  // deriveTimeoutMs()/max_total_s deadline. This test drives onStall directly
  // (bypassing the real poll interval/threshold -- exactly as the bead
  // describes: "simulates a confirmed stall ... asserts onStall's
  // AbortController rejects/settles it promptly") against a fake
  // RemoteStrategy whose execCommand hangs forever unless aborted. Against
  // pre-fix code (no stallAbortController wired into onStall, or its signal
  // not threaded into strategy.execCommand), this test hangs until vitest's
  // own test timeout instead of resolving -- a clear, loud failure rather
  // than a silent pass.
  it('a confirmed stall settles the pending execCommand promptly via abort and returns a typed "stalled" error, never waiting out max_total_s', async () => {
    const member = makeTestAgent({ friendlyName: 'confirmed-stall' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _t?: number, _m?: number, _p?: (pid: number) => void, signal?: AbortSignal) => {
        // Simulates a hung remote dispatch: this promise NEVER settles on its
        // own -- only a fired abort signal can resolve it. If onStall's
        // AbortController were not wired into this call's signal, this
        // promise (and therefore the whole dispatch) would hang forever.
        return new Promise<SSHExecResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Command aborted by client')), { once: true });
        });
      })
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    // A deliberately huge max_total_s: if a regression fell back to waiting
    // out the client hard deadline instead of a prompt abort, this test would
    // hang rather than pass -- proving the fix, not just a lucky short timer.
    const promise = executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5, max_total_s: 3600 });

    // Flush microtasks so executePrompt reaches the main execCommand call and
    // registers this dispatch's stall-detector entry (stallDetector.add runs
    // before the main dispatch, see execute-prompt.ts).
    await vi.advanceTimersByTimeAsync(0);

    const entry = getStallDetector().getEntry(memberId);
    expect(entry).toBeDefined();
    expect(typeof entry?.onStall).toBe('function');

    // Simulate the poll loop confirming a stall (StallDetector._poll() calling
    // entry.onStall() after the threshold elapses) -- directly, without
    // waiting out any real/fake threshold timer ourselves.
    entry?.onStall?.();
    await vi.advanceTimersByTimeAsync(0);

    const result = await promise;

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'stalled' });
    expect(resultText(result)).toContain('confirmed stall');
    expect(inFlightAgents.has(memberId)).toBe(false);
    expect(getStallDetector().stallCheckList.has(memberId)).toBe(false);
  });

  // GitHub #562: the stall detector's agent_never_started kill surfaces as its
  // own typed reason, distinct from a frozen-transcript 'stalled'.
  it('an agent_never_started stall returns the distinct typed reason', async () => {
    const member = makeTestAgent({ friendlyName: 'never-started' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _t?: number, _m?: number, _p?: (pid: number) => void, signal?: AbortSignal) =>
        new Promise<SSHExecResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Command aborted by client')), { once: true });
        }))
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5, max_total_s: 3600 });
    await vi.advanceTimersByTimeAsync(0);

    const entry = getStallDetector().getEntry(memberId);
    expect(entry).toBeDefined();
    entry?.onStall?.('agent_never_started');
    await vi.advanceTimersByTimeAsync(0);

    const result = await promise;
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'agent_never_started' });
    expect(resultText(result)).toContain('never started');
    expect(inFlightAgents.has(memberId)).toBe(false);
  });

  it('does not abort a live (non-stalled) dispatch -- onStall never fires, and the dispatch completes normally', async () => {
    const member = makeTestAgent({ friendlyName: 'no-stall-live-dispatch' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok-no-stall', session_id: 's-no-stall' }), stderr: '', code: 0 })  // main: completes normally
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5, max_total_s: 3600 });

    expect(result.structuredContent).not.toMatchObject({ isError: true });
    expect(resultText(result)).toContain('ok-no-stall');
    expect(getStallDetector().stallCheckList.has(memberId)).toBe(false);
  });
});

describe('dispatch-exception retry (apra-fleet-02s.1)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) clearStoredPid(memberId);
  });

  it('retries once with a fresh session after the main execCommand throws, and succeeds', async () => {
    const member = makeTestAgent({ friendlyName: 'dispatch-retry-ok' });
    memberId = member.id;
    addAgent(member);
    // no PID stored, so the pre-check tryKillPid at the top of executePrompt is a no-op.

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockRejectedValueOnce(new Error('inactivity timeout'))       // main execCommand throws
      // no kill call here: onPidCaptured never fired since the main call rejected
      // before invoking it, so tryKillPid inside the catch is also a no-op
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok-on-retry', session_id: 's-retry' }), stderr: '', code: 0 }) // retry execCommand succeeds
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('ok-on-retry');
    expect(result.structuredContent).not.toMatchObject({ isError: true });
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });

  it('uses a fresh, non-resumed session on the retry command', async () => {
    const member = makeTestAgent({ friendlyName: 'dispatch-retry-fresh-session', sessionId: 'old-sess' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockRejectedValueOnce(new Error('inactivity timeout'))       // main execCommand throws
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok-on-retry', session_id: 's-retry' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    await executePrompt({ member_id: memberId, prompt: 'hi', resume: true, timeout_s: 5 });

    // calls[2] is the retry command -- it must not carry the `--resume old-sess`
    // flag a resumed dispatch would otherwise use, since the retry starts a
    // deliberately fresh session rather than continuing the failed one.
    const retryCmd = mockExecCommand.mock.calls[2][0];
    expect(retryCmd).not.toContain('old-sess');
  });

  it('still returns a dispatch_failed structured error if the retry also throws', async () => {
    const member = makeTestAgent({ friendlyName: 'dispatch-retry-fails-too' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockRejectedValueOnce(new Error('inactivity timeout'))       // main execCommand throws
      .mockRejectedValueOnce(new Error('inactivity timeout again')); // retry execCommand also throws

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'dispatch_failed' });
    expect(resultText(result)).toContain('inactivity timeout again');
  });

  it('does not retry when the client already cancelled the request (signal aborted)', async () => {
    const controller = new AbortController();
    controller.abort();
    const member = makeTestAgent({ friendlyName: 'dispatch-retry-skip-on-abort' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockRejectedValueOnce(new Error('Command aborted by client')) // main execCommand throws
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });  // deletePromptFile (finally block)

    const result = await executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal },
    );

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'dispatch_failed' });
    // 3 calls: writePromptFile + the one failed main call (no retry attempt) +
    // deletePromptFile in the finally block.
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });

  it('retries even when the MCP client has already disconnected (signal aborted) -- d64.1 follow-up', async () => {
    // apra-fleet-d64.1 follow-up: dispatchSignal does not carry a caller
    // disconnect (extra.signal aborted while cancelSignal stays live), so an
    // MCP disconnect is independent of the dispatch error. Retry should
    // proceed for unrelated SSH/stream errors regardless of whether the MCP
    // client also disconnected.
    const controller = new AbortController();
    controller.abort();
    const member = makeTestAgent({ friendlyName: 'dispatch-retry-despite-abort' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockRejectedValueOnce(new Error('SSH stream closed'))        // main execCommand throws
      // tryKillPid is a no-op here (no pid was captured before the throw)
      .mockResolvedValueOnce({ stdout: '{"type":"result","result":"recovered","session_id":"s1"}', stderr: '', code: 0 })  // retry execCommand succeeds
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });     // deletePromptFile (finally block)

    const result = await executePrompt(
      { member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 },
      { signal: controller.signal, cancelSignal: new AbortController().signal },
    );

    // Retry succeeded -- the result should NOT be an error
    expect(resultText(result)).toContain('recovered');
    // Verify a retry attempt was made (more than 3 calls: writePromptFile +
    // main dispatch + tryKillPid + retry dispatch + deletePromptFile).
    expect(mockExecCommand.mock.calls.length).toBeGreaterThan(3);
  });
});

describe('shared retry deadline budget (apra-fleet-y8q.1)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) clearStoredPid(memberId);
  });

  it("caps a dispatch-exception retry's maxTotalMs/timeoutMs to whatever remains of max_total_s since the original attempt started", async () => {
    const member = makeTestAgent({ friendlyName: 'shared-budget-caps-retry' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce(async () => {
        // Simulate 60s of elapsed wall-clock time before the SSH inactivity
        // exception fires, out of a 100s max_total_s budget.
        vi.setSystemTime(new Date(Date.now() + 60_000));
        throw new Error('inactivity timeout');
      })
      .mockImplementationOnce(async (_cmd: string, retryTimeoutMs?: number, retryMaxTotalMs?: number) => {
        // Only ~40s of the original 100s max_total_s budget is left -- the
        // retry must not get a fresh full 100s (or 1000s inactivity) budget.
        expect(retryMaxTotalMs).toBeGreaterThan(0);
        expect(retryMaxTotalMs).toBeLessThanOrEqual(40_000);
        expect(retryTimeoutMs).toBeLessThanOrEqual(40_000);
        return { stdout: JSON.stringify({ result: 'ok-on-retry', session_id: 's-retry' }), stderr: '', code: 0 };
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 1000, max_total_s: 100 });

    expect(resultText(result)).toContain('ok-on-retry');
    expect(result.structuredContent).not.toMatchObject({ isError: true });
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });

  // GitHub #563 review: setup that eats the whole budget returns max_total_time
  // marked dispatched:false -- nothing reached the member, so fleet-sprint
  // skips its post-dispatch sync for it.
  it('setup exhausts max_total_s -> max_total_time with dispatched:false, no attempt is run', async () => {
    const member = makeTestAgent({ friendlyName: 'setup-eats-budget' });
    memberId = member.id;
    addAgent(member);
    vi.mocked(preflightCheck).mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(Date.now() + 120_000)); // longer than max_total_s
      return { ok: true, connectivity: true, authValid: true, latencyMs: 120_000 } as any;
    });
    const attempts: string[] = [];
    mockExecCommand.mockImplementation(async (cmd: string, _t?: number, maxTotal?: number) => {
      if (maxTotal !== undefined) attempts.push(cmd);
      return { stdout: '', stderr: '', code: 0 };
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 1000, max_total_s: 100 });
    mockExecCommand.mockReset();

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_total_time', dispatched: false });
    expect(resultText(result)).toContain('nothing was dispatched');
    expect(attempts).toEqual([]);
  });

  // GitHub #563: max_total_s is anchored at handler entry, so slow setup
  // (preflight here) is charged to it, and the FIRST attempt gets only what
  // remains minus the cleanup reserve. A long attempt then ends with the typed
  // max_total_time error before the client's max_total_s + 30s deadline.
  it('slow preflight + long first attempt -> typed max_total_time, first attempt capped by the shared budget, within max_total_s + 30s', async () => {
    const member = makeTestAgent({ friendlyName: 'slow-preflight-long-attempt' });
    memberId = member.id;
    addAgent(member);
    expect(member.agentType).not.toBe('local'); // preflight only runs for remote members

    const maxTotalS = 100;
    const start = Date.now();
    vi.mocked(preflightCheck).mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(Date.now() + 40_000)); // 40s of setup
      return { ok: true, connectivity: true, authValid: true, latencyMs: 40_000 } as any;
    });

    let firstAttemptMaxTotalMs: number | undefined;
    let firstAttemptTimeoutMs: number | undefined;
    mockExecCommand.mockImplementation(async (cmd: string, timeoutMs?: number, maxTotal?: number) => {
      if (firstAttemptMaxTotalMs === undefined && maxTotal !== undefined && maxTotal > 1000 && !/rm -f|Remove-Item/.test(cmd)) {
        firstAttemptMaxTotalMs = maxTotal;
        firstAttemptTimeoutMs = timeoutMs;
        // The attempt runs until its (capped) ceiling fires.
        vi.setSystemTime(new Date(Date.now() + maxTotal));
        throw new Error(`Command exceeded max total time of ${maxTotal}ms`);
      }
      return { stdout: '', stderr: '', code: 0 };
    });

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 1000, max_total_s: maxTotalS });
    mockExecCommand.mockReset();

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_total_time' });
    expect((result.structuredContent as any).dispatched).toBeUndefined(); // the attempt ran
    // First attempt: 100s - 40s setup - 5s cleanup reserve = 55s, not a fresh 100s.
    expect(firstAttemptMaxTotalMs).toBeDefined();
    expect(firstAttemptMaxTotalMs!).toBeLessThanOrEqual(55_000);
    expect(firstAttemptMaxTotalMs!).toBeGreaterThan(50_000);
    expect(firstAttemptTimeoutMs!).toBeLessThanOrEqual(55_000);
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(maxTotalS * 1000 + 30_000);
    expect(elapsedMs).toBeLessThanOrEqual(maxTotalS * 1000);
  });

  it('skips the dispatch-exception retry entirely once the shared max_total_s budget is already exhausted', async () => {
    const member = makeTestAgent({ friendlyName: 'shared-budget-exhausted' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce(async () => {
        // The original attempt already burned the entire 10s max_total_s
        // budget by the time the inactivity exception fires.
        vi.setSystemTime(new Date(Date.now() + 20_000));
        throw new Error('inactivity timeout');
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile (finally block)

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 1000, max_total_s: 10 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'dispatch_failed' });
    expect(resultText(result)).toContain('inactivity timeout');
    // 3 calls: writePromptFile + the one failed main call (no retry attempt,
    // shared budget already exhausted) + deletePromptFile.
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });
});

describe('client timeout budget covers the shared server-side retry budget (apra-fleet-y8q.2)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) clearStoredPid(memberId);
  });

  // apra-fleet-y8q.1 made the server share ONE max_total_s deadline budget
  // across an original attempt and its retry, capping total server-side
  // wall-clock time at max_total_s -- not the pre-fix ~2x max_total_s.
  // deriveTimeoutMs (packages/apra-fleet-client/src/client/api.mjs) only adds
  // a fixed 30s grace margin on top of max_total_s*1000, so it is sufficient
  // ONLY because of that shared-budget invariant. Pin this for representative
  // max_total_s values: the client's derived deadline always covers the
  // server's actual (shared-budget) worst case, with margin to spare.
  it.each([10, 60, 300, 900, 3600, 7200])(
    'client deadline covers the shared-budget server worst case for max_total_s=%i',
    (maxTotalS) => {
      const sharedBudgetWorstCaseMs = maxTotalS * 1000; // apra-fleet-y8q.1: one shared budget
      const clientDeadlineMs = deriveTimeoutMs({ max_total_s: maxTotalS });

      expect(clientDeadlineMs).toBeGreaterThan(sharedBudgetWorstCaseMs);
    }
  );

  // The fixed 30s grace margin alone is NOT enough to cover a full second
  // retry budget once max_total_s grows past it -- proving the client relies
  // on the server's shared-budget invariant (apra-fleet-y8q.1), not an
  // oversized client margin, to stay safe. Restricted to max_total_s values
  // where the old unshared ~2x worst case actually exceeds the 30s margin
  // (below that, even the old worst case happened to fit -- not a meaningful
  // regression pin).
  it.each([60, 300, 900, 3600, 7200])(
    'client deadline would NOT have covered the old unshared ~2x worst case for max_total_s=%i',
    (maxTotalS) => {
      const oldUnsharedWorstCaseMs = maxTotalS * 2 * 1000; // pre-fix: a full second retry budget
      const clientDeadlineMs = deriveTimeoutMs({ max_total_s: maxTotalS });

      expect(clientDeadlineMs).toBeLessThan(oldUnsharedWorstCaseMs);
    }
  );

  // End-to-end: drive the REAL executePrompt() through an inactivity retry
  // that exhausts the shared max_total_s budget (apra-fleet-y8q.1's
  // retryBudget() skips the retry once exhausted), and assert the server's
  // typed dispatch_failed error comes back well within the client's
  // deriveTimeoutMs-derived window -- i.e. a real caller would see a clean
  // typed error, not a raw client-side McpClient TIMEOUT rejection. Fails
  // against pre-apra-fleet-y8q.1 code: the unconditional retry would consume
  // a second full max_total_s budget (mockExecCommand's queue would also be
  // exhausted, since this test supplies none for a retry attempt), pushing
  // total elapsed server time past deriveTimeoutMs's window.
  it('an inactivity-retry that exhausts the shared budget returns the typed dispatch_failed error within the client-derived timeout window, not a raw timeout (apra-fleet-y8q.2)', async () => {
    const member = makeTestAgent({ friendlyName: 'y8q2-exhausted-within-client-budget' });
    memberId = member.id;
    addAgent(member);

    const maxTotalS = 100;
    const start = Date.now();

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce(async () => {
        // The original attempt burns the ENTIRE max_total_s budget before the
        // SSH inactivity exception fires -- the worst case the shared-budget
        // fix caps total server time to.
        vi.setSystemTime(new Date(Date.now() + maxTotalS * 1000));
        throw new Error('inactivity timeout');
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile (retry skipped -- shared budget exhausted)

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 1000, max_total_s: maxTotalS });

    // The server surfaced its own typed dispatch_failed error...
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'dispatch_failed' });

    // ...and did so within the client's derived timeout budget, not after it
    // -- a real client using deriveTimeoutMs() would have received this
    // clean typed error instead of giving up first with a raw TIMEOUT.
    const elapsedMs = Date.now() - start;
    const clientDeadlineMs = deriveTimeoutMs({ max_total_s: maxTotalS });
    expect(elapsedMs).toBeLessThan(clientDeadlineMs);
    // Sanity: this really did hit (not comfortably undershoot) the shared
    // budget ceiling, proving the assertion above is a real race rather than
    // trivially true because nothing took any time.
    expect(elapsedMs).toBeGreaterThanOrEqual(maxTotalS * 1000);
  });
});

describe('dispatch-exception retry -- process-tree termination on kill (apra-fleet-eft.13.4)', () => {
  let memberId: string;

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    if (memberId) clearStoredPid(memberId);
  });

  it('invokes process-tree termination of the prior CLI invocation before retrying on a simulated timeout', async () => {
    const member = makeTestAgent({ friendlyName: 'dispatch-retry-tree-kill' });
    memberId = member.id;
    addAgent(member);

    // Real (unmocked) OS commands -- lets us assert the exact kill command
    // the retry path issues, not just a loose substring match.
    const cmds = getOsCommands(getAgentOS(member));
    const expectedKillCmd = cmds.killPid(9001);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _timeout?: number, _maxTotal?: number, onPidCaptured?: (pid: number) => void) => {
        // Simulate the prior CLI invocation's PID being captured mid-flight
        // (as the real ssh strategy does via setStoredPid + onPidCaptured,
        // src/services/strategy.ts), then the call times out before the
        // process exits -- mirroring a backgrounded server left running as
        // an orphan across the retry (the apra-fleet-eft.13 cascade).
        setStoredPid(memberId, 9001);
        onPidCaptured?.(9001);
        return Promise.reject(new Error('inactivity timeout'));
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // tryKillPid inside the catch -> process-tree kill
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok-on-retry', session_id: 's-retry' }), stderr: '', code: 0 }) // retry succeeds
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('ok-on-retry');
    expect(result.structuredContent).not.toMatchObject({ isError: true });
    // 5 calls: writePromptFile, main (throws), kill, retry, deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(5);

    const killCall = mockExecCommand.mock.calls[2][0];
    expect(killCall).toBe(expectedKillCmd);
    // Assert it is a genuine process-tree termination (apra-fleet-eft.13.3),
    // not a bare `kill -9 <pid>`: it must recurse through descendants via
    // pgrep -P before killing the pid itself, so a backgrounded child of the
    // abandoned CLI invocation (e.g. a fixed-port test/dev server) doesn't
    // survive the retry still holding its port.
    expect(killCall).toContain('pgrep -P');
    expect(killCall).toContain('9001');
  });

  it('tolerates a failed kill (process-tree termination rejects) without throwing -- the retry still proceeds and succeeds', async () => {
    const member = makeTestAgent({ friendlyName: 'dispatch-retry-kill-fails' });
    memberId = member.id;
    addAgent(member);

    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockImplementationOnce((_cmd: string, _timeout?: number, _maxTotal?: number, onPidCaptured?: (pid: number) => void) => {
        setStoredPid(memberId, 9002);
        onPidCaptured?.(9002);
        return Promise.reject(new Error('inactivity timeout'));
      })
      .mockRejectedValueOnce(new Error('kill: no such process'))  // tryKillPid's process-tree kill command fails
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok-on-retry', session_id: 's-retry' }), stderr: '', code: 0 }) // retry still proceeds
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: memberId, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(resultText(result)).toContain('ok-on-retry');
    expect(result.structuredContent).not.toMatchObject({ isError: true });
    expect(mockExecCommand).toHaveBeenCalledTimes(5);
  });
});

describe('max_turns classification (apra-fleet-p4f.2)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('classifies a max_turns-exhausted transcript as max_turns_exhausted even when stderr has auth-like noise', async () => {
    const member = makeTestAgent({ friendlyName: 'max-turns-with-auth-noise' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error_max_turns',
          terminal_reason: 'max_turns',
          result: 'stopped after max turns',
          session_id: 'sess-mt',
        }),
        // Auth-like noise unrelated to the real failure -- the structured
        // terminalReason must take priority over this regex-bait.
        stderr: 'warning: Not logged in to an unrelated helper tool',
        code: 1,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_turns_exhausted' });
    expect(resultText(result)).toContain('max_turns');
    expect(resultText(result)).not.toContain('/login');
  });

  // apra-fleet-63x.1: a max_turns-exhausted CLI invocation still ran real
  // turns and burned real tokens before hitting its ceiling -- the parsed
  // usage figure must reach the caller so FleetWorkflow.agent() can price and
  // record the partial spend instead of silently under-counting it as $0.
  it('carries partial usage on a max_turns_exhausted structured error rather than dropping it (apra-fleet-63x.1)', async () => {
    const member = makeTestAgent({ friendlyName: 'max-turns-with-usage' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error_max_turns',
          terminal_reason: 'max_turns',
          result: 'stopped after max turns',
          session_id: 'sess-mt-usage',
          usage: { input_tokens: 12345, output_tokens: 6789 },
        }),
        stderr: '',
        code: 1,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({
      isError: true,
      reason: 'max_turns_exhausted',
      usage: { input_tokens: 12345, output_tokens: 6789, total_tokens: 12345 + 6789 },
    });
  });

  it('reports no usage field on a max_turns_exhausted error when the CLI reported none (nothing fabricated)', async () => {
    const member = makeTestAgent({ friendlyName: 'max-turns-no-usage' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error_max_turns',
          terminal_reason: 'max_turns',
          result: 'stopped after max turns',
          session_id: 'sess-mt-no-usage',
        }),
        stderr: '',
        code: 1,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_turns_exhausted' });
    expect(result.structuredContent).not.toHaveProperty('usage');
  });

  // apra-fleet-63x.2 (verification for apra-fleet-63x.1's cost half): it is
  // not enough for the structuredContent to merely CARRY a `usage` field --
  // the whole point of apra-fleet-63x was that a max_turns/timeout dispatch's
  // spend was reported as undefined downstream (observed: a 10-hour run with
  // dozens of max_turns exhaustions reporting stats.totalCost of $0). This
  // drives the real executePrompt() through an exhausted (max_turns) dispatch
  // that still burned real partial tokens, then feeds the resulting usage
  // through the SAME calculateCost() FleetWorkflow.agent() prices every
  // dispatch's cost with (packages/apra-fleet-workflow/src/workflow/
  // index.mjs's _resolveCost), asserting the budget-tracked cost is a
  // defined, non-negative number reflecting that partial usage -- never
  // undefined/null. Fails against pre-apra-fleet-63x.1 code: before that fix,
  // the nonzero-exit branch attached no `usage` field at all, so
  // calculateCost(model, undefined) -> null here, not a number.
  it('an exhausted (max_turns) dispatch with partial usage prices to a real, defined, non-negative cost via calculateCost -- never undefined/null (apra-fleet-63x.2)', async () => {
    const member = makeTestAgent({ friendlyName: 'max-turns-cost-tracking' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error_max_turns',
          terminal_reason: 'max_turns',
          result: 'stopped after max turns',
          session_id: 'sess-mt-cost',
          usage: { input_tokens: 8000, output_tokens: 4000 },
        }),
        stderr: '',
        code: 1,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_turns_exhausted' });

    const usage = (result.structuredContent as any)?.usage;
    const cost = calculateCost('sonnet', usage);

    expect(typeof cost).toBe('number');
    expect(Number.isFinite(cost)).toBe(true);
    expect(cost).toBeGreaterThanOrEqual(0);
    // A genuinely partial (non-zero) usage figure must price to a strictly
    // positive cost, not the "no usage available" $0/null case.
    expect(cost).toBeGreaterThan(0);
  });

  it('a successful dispatch exposes cache-read/cache-write counts in structured usage; total_tokens stays input+output', async () => {
    const member = makeTestAgent({ friendlyName: 'cache-usage' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'success',
          result: 'ok',
          session_id: 'sess-cache-usage',
          usage: { input_tokens: 30, output_tokens: 900, cache_read_input_tokens: 250_000, cache_creation_input_tokens: 12_000 },
        }),
        stderr: '',
        code: 0,
      })
      .mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent?.isError).toBeFalsy();
    expect((result.structuredContent as any)?.usage).toEqual({
      input_tokens: 30,
      output_tokens: 900,
      cache_read_input_tokens: 250_000,
      cache_creation_input_tokens: 12_000,
      // Context-admission figure: deliberately excludes the cache counts.
      total_tokens: 930,
    });
  });

  it('classifies a genuine auth error as a structured "auth" reason with login advice when there is no max_turns signal', async () => {
    const member = makeTestAgent({ friendlyName: 'genuine-auth-fail' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'Not logged in', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    // apra-fleet-391: 'auth' is a structured reason (not overloaded onto
    // 'nonzero_exit') so fleet-sprint's LLM-auth self-heal can key off
    // err.details.reason directly instead of regexing the message text.
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'auth' });
    expect(resultText(result)).toContain('/login');
  });

  it('maps an expired-OAuth api_error result to structured reason "auth"', async () => {
    const member = makeTestAgent({ friendlyName: 'oauth-expired' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: '{"type":"result","is_error":true,"terminal_reason":"api_error","result":"Failed to authenticate: OAuth session expired and could not be refreshed"}\n',
        stderr: '',
        code: 1,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'auth' });
  });

  // GitHub #585: a non-zero exit logs a capped, redacted stderr tail plus the
  // last result/error event; a success logs nothing extra.
  it('logs a capped, redacted prompt_failure_output on a non-zero exit, and nothing on success', async () => {
    const { getActiveLogFile } = await import('../src/utils/log-helpers.js');
    const logFile = getActiveLogFile()!;
    const failureLines = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tag: string; msg: string })
      .filter((r) => r.tag === 'prompt_failure_output');
    const before = failureLines().length;

    const member = makeTestAgent({ friendlyName: 'failure-tail' });
    addAgent(member);
    const noisy = Array.from({ length: 60 }, (_, i) => `noise line ${i}`).join('\n');
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: '{"type":"system"}\n{"type":"result","is_error":true,"result":"API Error: 500 boom"}\n',
        stderr: `${noisy}\nfatal: token {{secret.MY_TOKEN}} rejected`,
        code: 2,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    const after = failureLines();
    expect(after.length).toBe(before + 1);
    const payload = JSON.parse(after[after.length - 1].msg) as { exit: number; stderrTail: string; lastEvent?: string };
    expect(payload.exit).toBe(2);
    expect(payload.stderrTail).toContain('fatal: token [REDACTED] rejected'); // the tail, redacted
    expect(payload.stderrTail).not.toContain('noise line 0');                // capped to the last lines
    expect(payload.stderrTail.split('\n').length).toBeLessThanOrEqual(20);
    expect(payload.lastEvent).toContain('API Error: 500 boom');

    // Success: nothing extra.
    const ok = makeTestAgent({ friendlyName: 'failure-tail-ok' });
    addAgent(ok);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'fine', session_id: 's-ok' }), stderr: 'warn', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });
    await executePrompt({ member_id: ok.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(failureLines().length).toBe(before + 1);
  });

  // apra-fleet-eft.14 (2026-07-19 stabilization loop): the member CLI can
  // die silently mid-turn -- its session transcript stops at a tool_result
  // with no final assistant message -- and still exit 0 with EMPTY stdout.
  // parseResponse then falls through to its plain-text fallback with
  // result: ''. That must be classified as a typed dispatch failure at the
  // source, never returned as a wrapper-only "success".
  it('classifies exit-0-with-empty-stdout as a typed empty_response dispatch error', async () => {
    const member = makeTestAgent({ friendlyName: 'silent-death' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'some late unrelated warning', code: 0 })  // main: exit 0, NO output
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'review the plan', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'empty_response' });
    expect(resultText(result)).toContain('no parseable output');
    expect(resultText(result)).toContain('some late unrelated warning');
  });

  it('a whitespace-only parsed result is also empty_response, not a success', async () => {
    const member = makeTestAgent({ friendlyName: 'whitespace-death' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: JSON.stringify({ type: 'result', result: '   \n  ', session_id: 'sess-ws' }), stderr: '', code: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'empty_response' });
  });

  // apra-fleet-eft.28.7: end-to-end regression for the eft.28.6 server-side
  // output-extraction fix. This mirrors the real trust-probe capture named in
  // eft.28 NEW EVIDENCE: the final `type:result` event's session_id parses fine
  // but its own `result` field is blank, even though the assistant's full reply
  // (incl. tool use) is present in the preceding `type:assistant` stream events.
  // Pre-eft.28.6, ClaudeProvider.parseResponse returned `result: ''` for this
  // exact stream, which execute-prompt.ts's empty-result guard (apra-fleet-eft.14,
  // just above) then classified as a typed `empty_response` failure -- so the
  // caller got only the {usage, sessionId} wrapper and lost the reply text, even
  // though it was fully present member-side. This test fails against that
  // pre-fix behavior and passes once the assistant text is recovered.
  it('recovers and returns the assistant reply text (not just {usage, sessionId}) when the result event text is blank but session_id parses', async () => {
    const member = makeTestAgent({ friendlyName: 'recovers-reply' });
    addAgent(member);
    const stream = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-recover' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Here is the full ' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'bash' }, { type: 'text', text: 'answer.' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', result: '', session_id: 'sid-recover', usage: { input_tokens: 5, output_tokens: 7 } }),
    ].join('\n');
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: stream, stderr: '', code: 0 })  // main: exit 0, blank result event, recoverable assistant text
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).not.toMatchObject({ isError: true });
    expect(result.structuredContent).toMatchObject({ sessionId: 'sid-recover' });
    expect(resultText(result)).toContain('Here is the full answer.');
    expect(resultText(result)).toContain('sid-recover');
  });

  it('still classifies a genuinely empty result (no recoverable assistant text) as empty_response, not a silent success', async () => {
    const member = makeTestAgent({ friendlyName: 'genuinely-empty' });
    addAgent(member);
    const stream = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-empty' }),
      JSON.stringify({ type: 'result', subtype: 'success', result: '', session_id: 'sid-empty' }),
    ].join('\n');
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: stream, stderr: '', code: 0 })  // main: exit 0, blank result, no assistant text at all
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'empty_response' });
    expect(resultText(result)).toContain('no parseable output');
  });
});

// apra-fleet-eft.40.3: workspace-not-trusted degrades composed permissions without
// killing the CLI, so the pre-fix behavior fell through into the stale-session /
// server-overloaded retries below and could walk into eft.28's dead-session hang.
// It must instead be classified as a typed dispatch error and fail fast, before
// either retry path fires.
describe('workspace-not-trusted classification (apra-fleet-eft.40.3)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('fails fast with a typed workspace_not_trusted error naming ensureWorkspaceTrusted', async () => {
    const member = makeTestAgent({ friendlyName: 'untrusted-folder' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'Ignoring 17 permissions.allow entries -- this workspace has not been trusted', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'workspace_not_trusted' });
    expect(resultText(result)).toContain('ensureWorkspaceTrusted');
    // Only 3 calls: writePromptFile + main (untrusted) + deletePromptFile -- no retry.
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });

  it('does not fall through to the stale-session retry, even with a resumable session', async () => {
    const member = makeTestAgent({ friendlyName: 'untrusted-with-session', sessionId: 'old-sess' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'this workspace has not been trusted', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(0);
    const result = await promise;

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'workspace_not_trusted' });
    // 3 calls only -- proves the stale-session retry (which would add a 4th call) never fired.
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });
});

// apra-fleet-hzeb.2: execute_prompt relays a provider usage-limit signal
// (detectUsageLimit) as a terminal `reason: 'usage_limit'` result, checked
// immediately after EVERY provider.parseResponse() call in the dispatch path
// and regardless of exit code -- a fresh session can never cure a plan/quota
// limit, so it must short-circuit the stale-session and server-overloaded
// retries below it rather than burning the shared retry budget.
describe('execute_prompt: usage-limit relay (apra-fleet-hzeb.2)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('relays a usage_limit signal, skips the stale-session AND server-overloaded retries even though both would otherwise fire, and clears inFlightAgents', async () => {
    const member = makeTestAgent({ friendlyName: 'usage-limit-member', sessionId: 'old-sess' });
    addAgent(member);
    const signal: UsageLimitSignal = {
      type: 'usage_limit',
      resumeAt: '2024-01-15T13:20:00.000Z',
      resumeAtSource: 'parsed',
      message: "You've hit your session limit",
    };
    const detectSpy = vi.spyOn(ClaudeProvider.prototype, 'detectUsageLimit').mockReturnValue(signal);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      // Deliberately shaped so that, absent the usage-limit short-circuit,
      // BOTH the stale-session retry (member.sessionId set + resume:true +
      // code!==0) and the server-overloaded retry (stderr matches the
      // overloaded classifier) would otherwise fire.
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ type: 'result', api_error_status: 429, result: "You've hit your session limit", session_id: 'sess-ul-1' }),
        stderr: 'HTTP 429 Too Many Requests',
        code: 1,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    expect(inFlightAgents.has(member.id)).toBe(false);
    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });

    expect(detectSpy).toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'usage_limit', sessionId: 'sess-ul-1' });
    // The resolved model id rides on a usage_limit failure too (default tier: standard).
    expect(typeof result.structuredContent?.model).toBe('string');
    expect(result.structuredContent?.model).not.toBe('standard');
    expect(result.structuredContent?.usageLimit).toBe(signal);
    expect(resultText(result)).toContain('usage limit');
    expect(resultText(result)).toContain(signal.resumeAt);
    // 3 calls: writePromptFile + ONE main dispatch + deletePromptFile -- no
    // stale-session or server-overloaded retry dispatch was made.
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
    expect(inFlightAgents.has(member.id)).toBe(false);
  });

  it('classifies an exit-0 result whose text carries the usage-limit message as usage_limit, never as a success response', async () => {
    const member = makeTestAgent({ friendlyName: 'usage-limit-exit0' });
    addAgent(member);
    const signal: UsageLimitSignal = {
      type: 'usage_limit',
      resumeAt: '2024-01-15T20:00:00.000Z',
      resumeAtSource: 'guessed',
      message: "You've hit your weekly limit",
    };
    vi.spyOn(ClaudeProvider.prototype, 'detectUsageLimit').mockReturnValue(signal);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ type: 'result', result: "You've hit your weekly limit", session_id: 'sess-ul-exit0' }),
        stderr: '',
        code: 0,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'usage_limit' });
    expect(result.structuredContent?.usageLimit).toBe(signal);
    // A success response wraps the reply as "[RESULT] Response from ..." --
    // must never appear for a usage_limit classification, even at exit 0.
    expect(resultText(result)).not.toContain('[RESULT]');
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });

  // Regression pin: a genuinely transient 529 overload (no api_error_status,
  // no 'api_error' terminalReason -- just a stderr string) must NOT be
  // reclassified as a usage limit. detectUsageLimit stays null and the
  // pre-existing single 5s retry-then-fail path is unchanged.
  it('a 529 overloaded fixture leaves detectUsageLimit null and takes the existing single 5s retry path, returning reason: overloaded', async () => {
    const member = makeTestAgent({ friendlyName: 'overloaded-529' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'HTTP 529 Overloaded', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: 'HTTP 529 Overloaded', code: 1 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const promise = executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'overloaded' });
    expect(result.structuredContent?.usageLimit).toBeUndefined();
    // 4 calls: writePromptFile + main (529) + overloaded-retry (529) + deletePromptFile.
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });
});

// apra-fleet-6a7.1: the code!==0 workspace_not_trusted classification above
// (eft.40.3) never runs for an exit-0/empty-stdout dispatch -- a SEPARATE
// branch. Live evidence (apra-fleet-2g2, fleet-win-dev1, 2026-08-02) showed
// exactly that: exit 0, empty stdout, and a stderr tail carrying the same
// trust phrase, so the existing reactive self-heal never fired and the
// dispatch fell through as a generic empty_response. These tests cover the
// new self-heal-and-retry-once path added for that gap.
describe('exit-0/empty-stdout workspace_not_trusted self-heal-and-retry (apra-fleet-6a7.1)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('self-heals once via seedWorkspaceTrust and retries the dispatch, returning the retry\'s real result on success', async () => {
    const member = makeTestAgent({ friendlyName: 'untrusted-empty-heals' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'Ignoring 4 permissions.allow entries -- this workspace has not been trusted', code: 0 })  // main: exit 0, empty stdout, trust phrase in stderr
      .mockResolvedValueOnce({  // heal-retry: succeeds now that trust was seeded
        stdout: JSON.stringify({ result: 'recovered after trust heal', session_id: 'sess-healed' }),
        stderr: '',
        code: 0,
      })
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).not.toMatchObject({ isError: true });
    expect(resultText(result)).toContain('recovered after trust heal');
    expect(vi.mocked(seedWorkspaceTrust)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(seedWorkspaceTrust).mock.calls[0][0]).toMatchObject({ friendlyName: 'untrusted-empty-heals' });
    // 4 calls: writePromptFile + main (untrusted, empty) + heal-retry (ok) + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });

  it('classifies as workspace_not_trusted (not generic empty_response) when the heal-and-retry is still empty', async () => {
    const member = makeTestAgent({ friendlyName: 'untrusted-empty-still-fails' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'this workspace has not been trusted', code: 0 })  // main: exit 0, empty stdout
      .mockResolvedValueOnce({ stdout: '', stderr: 'this workspace has not been trusted', code: 0 })  // heal-retry: still untrusted/empty
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'workspace_not_trusted' });
    expect(resultText(result)).toContain('ensureWorkspaceTrusted');
    expect(vi.mocked(seedWorkspaceTrust)).toHaveBeenCalledTimes(1);
    // 4 calls: writePromptFile + main + heal-retry + deletePromptFile -- exactly
    // ONE retry, never a second heal/retry loop even though it failed again.
    expect(mockExecCommand).toHaveBeenCalledTimes(4);
  });

  it('a plain (non-trust) exit-0/empty-stdout dispatch is unaffected -- no self-heal, still generic empty_response', async () => {
    const member = makeTestAgent({ friendlyName: 'plain-empty-unaffected' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })  // writePromptFile
      .mockResolvedValueOnce({ stdout: '', stderr: 'some unrelated late warning', code: 0 })  // main: exit 0, empty, no trust phrase
      .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });  // deletePromptFile

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'empty_response' });
    expect(vi.mocked(seedWorkspaceTrust)).not.toHaveBeenCalled();
    // 3 calls only -- no heal-retry fired for a non-trust empty response.
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });
});

// apra-fleet-eft.80.3: hard-threshold budget exhaustion must reject the NEW
// dispatch with a structured budget_exhausted error BEFORE any LLM call --
// unlike workspace_not_trusted (which fails after the main exec has already
// run), this gate sits ahead of writePromptFile, so the spawn-spy assertion
// here is a hard 0 calls, not "3 calls, no retry."
describe('budget_exhausted admission gate (apra-fleet-eft.80.3)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetBudgetState();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    _resetBudgetState();
  });

  it('rejects with budget_exhausted and makes no LLM call (spawn-spy: 0 execCommand calls)', async () => {
    const member = makeTestAgent({ friendlyName: 'budget-exhausted-member' });
    addAgent(member);
    setBudget(member.id, { limit: 1000, unit: 'tokens', hardFraction: 1.0 });
    // Provider has no getUsage() capability here (see providerWithoutUsage in
    // budget-awareness.test.ts) -- makeTestAgent's default provider setup does
    // not implement getUsage, so this exercises the estimated-source path.
    // Directly seed the estimated spend past the hard threshold rather than
    // round-tripping through recordAndEvaluate.
    const { recordEstimatedSpend } = await import('../src/services/budget-awareness.js');
    recordEstimatedSpend(member.id, 1000); // 100% of a 1000-token budget

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({
      isError: true,
      reason: 'budget_exhausted',
      budgetUsage: { spent: 1000, budget: 1000, scope: member.id, unit: 'tokens', source: 'estimated' },
    });
    expect(resultText(result)).toContain('budget exhausted');
    expect(resultText(result)).toContain('No LLM call was made');
    // No writePromptFile, no main command, no deletePromptFile: the gate sits
    // ahead of every exec, so the spawn-spy sees zero calls.
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('does not reject when spend is below the hard threshold -- dispatch proceeds normally', async () => {
    const member = makeTestAgent({ friendlyName: 'budget-below-threshold' });
    addAgent(member);
    setBudget(member.id, { limit: 1000, unit: 'tokens', hardFraction: 1.0 });
    const { recordEstimatedSpend } = await import('../src/services/budget-awareness.js');
    recordEstimatedSpend(member.id, 500); // 50% -- warn band and hard threshold both uncrossed
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-budget-ok' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });

    expect(result.structuredContent).not.toMatchObject({ reason: 'budget_exhausted' });
    expect(mockExecCommand).toHaveBeenCalled();
  });
});
// apra-fleet-<bead>: a prompt written whole into a single remote exec command
// line can exceed the SSH exec channel's / Windows CreateProcess's
// command-line ceiling once the Windows path's UTF-16LE + base64
// -EncodedCommand encoding (~2.67x inflation) is applied -- observed live
// (2026-07-30, fleet-win-dev1) as a garbled "Unable to exec ..." response
// instead of real review output for a large (multi-bead `bd show --json`)
// Review-phase prompt. writePromptFile() now chunks any content over
// REMOTE_PROMPT_CHUNK_CHARS across multiple bounded exec calls (first
// creates/overwrites, the rest append) rather than embedding it whole.
describe('writePromptFile chunking (large remote prompts)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
    provisionedRemoteAgents.clear();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('writes a large prompt to a Windows remote member in multiple bounded Set-Content/Add-Content calls', async () => {
    const member = makeTestAgent({ friendlyName: 'win-chunk-member', os: 'windows' });
    addAgent(member);
    const bigPrompt = 'A'.repeat(9500); // > 2 chunks at 4000 chars/chunk
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-chunked' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: bigPrompt, resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('ok');

    // 3 chunks (4000 + 4000 + 1500) + main command + deletePromptFile = 5 calls.
    const calls = mockExecCommand.mock.calls;
    expect(calls.length).toBe(5);
    const writeCalls = calls.slice(0, 3).map((c) => c[0] as string);
    // Every write call must stay well under a Windows CreateProcess-safe ceiling.
    for (const cmd of writeCalls) {
      expect(cmd.length).toBeLessThan(20000);
    }

    // Decode each -EncodedCommand blob and confirm the chunks reconstruct the
    // exact original prompt in order (accounting for the doubled '' escaping
    // Set-Content/Add-Content -Value apply to single quotes).
    const decoded = writeCalls.map((cmd) => {
      const b64 = cmd.replace(/^powershell -EncodedCommand /, '').trim();
      return Buffer.from(b64, 'base64').toString('utf16le');
    });
    expect(decoded[0]).toContain('Set-Content');
    expect(decoded[1]).toContain('Add-Content');
    expect(decoded[2]).toContain('Add-Content');
    const reconstructed = decoded
      .map((psScript) => {
        const m = psScript.match(/-Value '([\s\S]*)' -NoNewline/);
        return m ? m[1].replace(/''/g, "'") : '';
      })
      .join('');
    expect(reconstructed).toBe(bigPrompt);
  });

  it('writes a large prompt to a POSIX remote member in multiple bounded base64 append calls', async () => {
    const member = makeTestAgent({ friendlyName: 'posix-chunk-member', os: 'linux' });
    addAgent(member);
    const bigPrompt = 'B'.repeat(8200); // > 2 chunks at 4000 chars/chunk
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-chunked-posix' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: bigPrompt, resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('ok');

    // 3 chunks (4000 + 4000 + 200) + main command + deletePromptFile = 5 calls.
    const calls = mockExecCommand.mock.calls;
    expect(calls.length).toBe(5);
    const writeCalls = calls.slice(0, 3).map((c) => c[0] as string);
    expect(writeCalls[0]).toContain('mkdir -p');
    expect(writeCalls[0]).toMatch(/> \.fleet-task\.md$/);
    expect(writeCalls[1]).toMatch(/>> \.fleet-task\.md$/);
    expect(writeCalls[2]).toMatch(/>> \.fleet-task\.md$/);

    const reconstructed = writeCalls
      .map((cmd) => {
        const m = cmd.match(/echo '([^']+)' \| base64 -d/);
        return m ? Buffer.from(m[1], 'base64').toString('utf-8') : '';
      })
      .join('');
    expect(reconstructed).toBe(bigPrompt);
  });

  it('small prompts still write in a single exec call on both OS paths (no behavior change under the chunk threshold)', async () => {
    const member = makeTestAgent({ friendlyName: 'small-prompt-member', os: 'windows' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-small' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'a short prompt', resume: false, timeout_s: 5 });
    expect(resultText(result)).toContain('ok');
    // 3 calls: single writePromptFile chunk + main command + deletePromptFile
    expect(mockExecCommand).toHaveBeenCalledTimes(3);
  });
});


// apra-fleet-eft.81.2: context-headroom admission control (apra-fleet-eft.81.1)
// pins the same 3-band decision at the execute_prompt tool boundary: a demand
// that doesn't fit a resumed session's remaining window rejects BEFORE any
// spawn; the identical demand against a fresh session passes; a demand that
// fits the raw window but eats into the reserved safety margin passes with a
// structured contextWarning attached; and declaring no demand at all (both
// expected_context_tokens and context_size omitted) is a total no-op --
// back-compat with every pre-eft.81.1 caller. The "engine supplies bucket"
// case pins that context_size ('S'/'M'/'L') alone -- with no explicit
// expected_context_tokens -- is enough to derive the numeric demand used in
// the admission decision (DEFAULT_SIZE_BUCKET_TOKENS), i.e. a caller (an
// orchestrating "engine") that only knows a task's S/M/L size metadata still
// gets a real admission check.
describe('context-headroom admission gate at the execute_prompt boundary (apra-fleet-eft.81.2)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
    _resetSessionUsage();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    _resetSessionUsage();
  });

  it('rejects with insufficient_context_headroom and makes no LLM call when a resumed session with high cumulative usage cannot fit an L-size demand', async () => {
    const member = makeTestAgent({ friendlyName: 'context-reject-resumed', sessionId: 'sess-high-cumulative' });
    addAgent(member);
    // claude (non-opus) window = 200_000. Cumulative usage of 150_000 leaves
    // only 50_000 raw remaining -- less than the L bucket's 60_000 demand, so
    // this does not fit at all (band 3: REJECT), regardless of the 20_000
    // safety margin.
    recordSessionUsage('sess-high-cumulative', { input_tokens: 100_000, output_tokens: 50_000 });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, context_size: 'L', timeout_s: 5 });

    expect(result.structuredContent).toMatchObject({
      isError: true,
      reason: 'insufficient_context_headroom',
      detail: { demand: DEFAULT_SIZE_BUCKET_TOKENS.L, window: 200_000 },
    });
    expect(resultText(result)).toContain('insufficient context headroom');
    // The gate sits ahead of writePromptFile/the main exec/deletePromptFile:
    // the spawn-spy sees zero calls, exactly like the budget_exhausted gate.
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('the identical L-size demand against a fresh session (no prior cumulative usage) passes and dispatches normally', async () => {
    const member = makeTestAgent({ friendlyName: 'context-pass-fresh' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-fresh-ok' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, context_size: 'L', timeout_s: 5 });

    expect(result.structuredContent).not.toMatchObject({ isError: true, reason: 'insufficient_context_headroom' });
    expect((result.structuredContent as any)?.contextWarning).toBeUndefined();
    expect(mockExecCommand).toHaveBeenCalled();
  });

  it('a near-margin demand (fits the raw window but eats into the safety margin) still dispatches, with a structured contextWarning attached', async () => {
    const member = makeTestAgent({ friendlyName: 'context-near-margin', sessionId: 'sess-near-margin' });
    addAgent(member);
    // window=200_000, cumulative=145_000 -> rawRemaining=55_000, margin=20_000
    // -> headroom=35_000. A 40_000-token demand fits the raw remaining window
    // (55_000) but lands inside the 20_000 safety margin (band 2: ALLOW +
    // structured warning), not a band-1 comfortable fit and not a band-3 reject.
    recordSessionUsage('sess-near-margin', { input_tokens: 100_000, output_tokens: 45_000 });
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-near-margin' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, expected_context_tokens: 40_000, timeout_s: 5 });

    expect(mockExecCommand).toHaveBeenCalled();
    expect((result.structuredContent as any)?.contextWarning).toMatchObject({
      detail: { demand: 40_000, window: 200_000 },
    });
    expect((result.structuredContent as any)?.contextWarning?.message).toContain('safety margin');
  });

  it('back-compat: omitting both expected_context_tokens and context_size skips the admission check entirely -- no rejection, no warning', async () => {
    const member = makeTestAgent({ friendlyName: 'context-omitted-backcompat', sessionId: 'sess-omitted' });
    addAgent(member);
    // Seed a cumulative total that WOULD reject any declared L/M/S demand, to
    // prove the gate is skipped altogether (not merely "always passes") when
    // the caller declares no demand at all.
    recordSessionUsage('sess-omitted', { input_tokens: 190_000, output_tokens: 5_000 });
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-omitted' }),
      stderr: '',
      code: 0,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, timeout_s: 5 });

    expect(result.structuredContent).not.toMatchObject({ isError: true, reason: 'insufficient_context_headroom' });
    expect((result.structuredContent as any)?.contextWarning).toBeUndefined();
    expect(mockExecCommand).toHaveBeenCalled();
  });

  it('engine supplies bucket: context_size alone (no explicit expected_context_tokens) derives the numeric demand from S/M/L size metadata', async () => {
    const member = makeTestAgent({ friendlyName: 'context-engine-bucket', sessionId: 'sess-engine-bucket' });
    addAgent(member);
    // Cumulative usage chosen so the S bucket (4_000) fits comfortably but the
    // M bucket (20_000) does not fit at all -- this proves the actual bucket
    // token VALUE (not just "some declared demand") reaches the admission
    // decision, i.e. the size metadata was really translated into a token
    // count rather than being ignored.
    recordSessionUsage('sess-engine-bucket', { input_tokens: 190_000, output_tokens: 0 });
    mockExecCommand.mockResolvedValue({
      stdout: JSON.stringify({ result: 'ok', session_id: 'sess-engine-bucket' }),
      stderr: '',
      code: 0,
    });

    const passing = await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, context_size: 'S', timeout_s: 5 });
    expect(passing.structuredContent).not.toMatchObject({ isError: true, reason: 'insufficient_context_headroom' });

    const rejecting = await executePrompt({ member_id: member.id, prompt: 'hi', resume: true, context_size: 'M', timeout_s: 5 });
    expect(rejecting.structuredContent).toMatchObject({
      isError: true,
      reason: 'insufficient_context_headroom',
      detail: { demand: DEFAULT_SIZE_BUCKET_TOKENS.M },
    });
  });

  describe('AGY provider dispatches', () => {
    it('fresh AGY dispatch (resume: false) emits no --conversation flag and records returned conversation_id', async () => {
      const agyMember = makeTestAgent({ friendlyName: 'agy-doer', llmProvider: 'agy' });
      addAgent(agyMember);

      const agyOutput = JSON.stringify({
        conversation_id: 'agy-conv-9876',
        status: 'SUCCESS',
        response: 'Done with AGY task',
        usage: { input_tokens: 1000, output_tokens: 200 },
      });
      mockExecCommand.mockResolvedValue({
        stdout: `FLEET_PID:1234\n${agyOutput}`,
        stderr: '',
        code: 0,
      });

      const result = await executePrompt({ member_id: agyMember.id, prompt: 'do task', resume: false, timeout_s: 5 });

      expect(mockExecCommand).toHaveBeenCalled();
      const promptCmdCall = mockExecCommand.mock.calls.find(call => call[0].includes('agy'));
      expect(promptCmdCall).toBeDefined();
      const executedCmd = promptCmdCall![0];
      expect(executedCmd).toContain('--output-format json');
      expect(executedCmd).not.toContain('--conversation');

      expect(resultText(result)).toContain('Done with AGY task');
      expect((result.structuredContent as any)?.sessionId).toBe('agy-conv-9876');

      const updatedAgent = getAgent(agyMember.id);
      expect(updatedAgent?.sessionId).toBe('agy-conv-9876');
    });

    it('resumed AGY dispatch (resume: true) passes --conversation with target session ID', async () => {
      const agyMember = makeTestAgent({ friendlyName: 'agy-resumer', llmProvider: 'agy', sessionId: 'agy-conv-existing' });
      addAgent(agyMember);
      recordKnownSession(agyMember.id, 'agy-conv-existing');

      const agyOutput = JSON.stringify({
        conversation_id: 'agy-conv-existing',
        status: 'SUCCESS',
        response: 'Resumed AGY task response',
        usage: { input_tokens: 500, output_tokens: 100 },
      });
      mockExecCommand.mockResolvedValue({
        stdout: agyOutput,
        stderr: '',
        code: 0,
      });

      const result = await executePrompt({ member_id: agyMember.id, prompt: 'continue task', resume: true, timeout_s: 5 });

      expect(mockExecCommand).toHaveBeenCalled();
      const promptCmdCall = mockExecCommand.mock.calls.find(call => call[0].includes('agy'));
      expect(promptCmdCall).toBeDefined();
      const executedCmd = promptCmdCall![0];
      expect(executedCmd).toContain('--conversation "agy-conv-existing"');
      expect(resultText(result)).toContain('Resumed AGY task response');
    });

    it('session_id parameter acts as explicit session resume', async () => {
      const agyMember = makeTestAgent({ friendlyName: 'agy-session-id-param', llmProvider: 'agy' });
      addAgent(agyMember);
      recordKnownSession(agyMember.id, 'agy-conv-shorthand');

      const agyOutput = JSON.stringify({
        conversation_id: 'agy-conv-shorthand',
        status: 'SUCCESS',
        response: 'Shorthand response',
      });
      mockExecCommand.mockResolvedValue({
        stdout: agyOutput,
        stderr: '',
        code: 0,
      });

      const result = await executePrompt({ member_id: agyMember.id, prompt: 'task with session_id', session_id: 'agy-conv-shorthand', timeout_s: 5 });
      expect(resultText(result)).toContain('Shorthand response');
    });

    it('explicit resume with returned session mismatch rejects with session_not_found', async () => {
      const agyMember = makeTestAgent({ friendlyName: 'agy-mismatch', llmProvider: 'agy' });
      addAgent(agyMember);
      recordKnownSession(agyMember.id, 'agy-expected-id');

      const agyOutput = JSON.stringify({
        conversation_id: 'agy-different-id',
        status: 'SUCCESS',
        response: 'Mismatched response',
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          total_tokens: 150,
        },
      });
      mockExecCommand.mockResolvedValue({
        stdout: agyOutput,
        stderr: '',
        code: 0,
      });

      const result = await executePrompt({ member_id: agyMember.id, prompt: 'task', session_id: 'agy-expected-id', timeout_s: 5 });
      expect(result.structuredContent?.reason).toBe('session_not_found');
      expect(result.structuredContent?.isError).toBe(true);
      expect((result.structuredContent as any)?.returnedSessionId).toBe('agy-different-id');
      expect(isKnownSession(agyMember.id, 'agy-different-id')).toBe(true);
      expect((result.structuredContent as any)?.usage).toEqual({ input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, total_tokens: 150 });

      const updatedAgent = getAgent(agyMember.id);
      expect(updatedAgent?.tokenUsage).toEqual({ input: 100, output: 50 });
    });

    it('explicit resume skips fresh-session trust-heal retry', async () => {
      const claudeMember = makeTestAgent({ friendlyName: 'claude-explicit-trust', llmProvider: 'claude' });
      addAgent(claudeMember);
      recordKnownSession(claudeMember.id, 'sess-untrusted-explicit');

      mockExecCommand.mockResolvedValue({
        stdout: '',
        stderr: 'this workspace has not been trusted -- ensureWorkspaceTrusted',
        code: 0,
      });

      mockExecCommand.mockClear();

      const result = await executePrompt({ member_id: claudeMember.id, prompt: 'task', session_id: 'sess-untrusted-explicit', timeout_s: 5 });
      expect(result.structuredContent?.reason).toBe('workspace_not_trusted');
      // Verify seedWorkspaceTrust was NOT invoked and no retry prompt was dispatched
      expect(seedWorkspaceTrust).not.toHaveBeenCalled();
      const promptCmdCalls = mockExecCommand.mock.calls.filter(c => c[0].includes('claude'));
      expect(promptCmdCalls).toHaveLength(1);
    });
  });
});

// ---- R3 regression coverage: preflight_* reason code mapping ----
describe('executePrompt -- preflight reason code mapping', () => {
  const mockPreflightCheck = vi.mocked(preflightCheck);

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
    provisionedRemoteAgents.clear();
    mockPreflightCheck.mockReset();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('maps preflight code "offline" to reason preflight_offline and skips dispatch', async () => {
    const member = makeTestAgent({ friendlyName: 'preflight-offline-member' });
    addAgent(member);
    mockPreflightCheck.mockResolvedValue({
      ok: false,
      connectivity: false,
      authValid: false,
      reason: 'Member is unreachable',
      code: 'offline',
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 });
    expect(result.structuredContent?.reason).toBe('preflight_offline');
    expect(result.structuredContent?.isError).toBe(true);
    expect(resultText(result)).toContain('Pre-dispatch check failed');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('maps preflight code "auth_missing" to reason preflight_auth_missing and skips dispatch', async () => {
    const member = makeTestAgent({ friendlyName: 'preflight-auth-missing-member' });
    addAgent(member);
    mockPreflightCheck.mockResolvedValue({
      ok: false,
      connectivity: true,
      authValid: false,
      reason: 'No LLM credentials found',
      code: 'auth_missing',
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 });
    expect(result.structuredContent?.reason).toBe('preflight_auth_missing');
    expect(result.structuredContent?.isError).toBe(true);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('maps preflight code "auth_expired" to reason preflight_auth_expired and skips dispatch', async () => {
    const member = makeTestAgent({ friendlyName: 'preflight-auth-expired-member' });
    addAgent(member);
    mockPreflightCheck.mockResolvedValue({
      ok: false,
      connectivity: true,
      authValid: false,
      reason: 'OAuth token expired',
      code: 'auth_expired',
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 });
    expect(result.structuredContent?.reason).toBe('preflight_auth_expired');
    expect(result.structuredContent?.isError).toBe(true);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('falls back to reason dispatch_failed for an unrecognized preflight code', async () => {
    const member = makeTestAgent({ friendlyName: 'preflight-unknown-code-member' });
    addAgent(member);
    mockPreflightCheck.mockResolvedValue({
      ok: false,
      connectivity: true,
      authValid: false,
      reason: 'Something else went wrong',
      code: undefined,
    });

    const result = await executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 });
    expect(result.structuredContent?.reason).toBe('dispatch_failed');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('proceeds to dispatch when preflight passes (ok: true)', async () => {
    const member = makeTestAgent({ friendlyName: 'preflight-ok-member' });
    addAgent(member);
    mockPreflightCheck.mockResolvedValue({ ok: true, connectivity: true, authValid: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '{"is_error": false, "result": "done"}', stderr: '', code: 0 });

    const result = await executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 });
    expect(result.structuredContent?.reason ?? '').not.toMatch(/^preflight_/);
    expect(mockExecCommand).toHaveBeenCalled();
  });

  it('skips the preflight check entirely for local members', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-preflight-local-test-'));
    try {
      const member = makeTestLocalAgent({ friendlyName: 'preflight-local-member', workFolder: tmpDir });
      addAgent(member);
      mockExecCommand.mockResolvedValue({ stdout: '{"is_error": false, "result": "done"}', stderr: '', code: 0 });

      await executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 });
      expect(mockPreflightCheck).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // GitHub #562 review: only a path free of known mismatch causes may license
  // an agent_never_started kill.
  it('marks a plain local work folder authoritative, but not when CLAUDE_CONFIG_DIR relocates the transcripts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-authoritative-test-'));
    const { getStallDetector } = await import('../src/services/stall/index.js');
    const updateSpy = vi.spyOn(getStallDetector(), 'update');
    try {
      mockExecCommand.mockResolvedValue({ stdout: '{"is_error": false, "result": "done"}', stderr: '', code: 0 });
      const plain = makeTestLocalAgent({ friendlyName: 'auth-plain', workFolder: fs.realpathSync(tmpDir) });
      addAgent(plain);
      await executePrompt({ member_id: plain.id, prompt: 'task', resume: false, timeout_s: 5 });
      const plainCalls = updateSpy.mock.calls.filter((c) => c[0] === plain.id && 'logPathAuthoritative' in c[1]);
      expect(plainCalls.length).toBeGreaterThan(0);
      expect(plainCalls[0][1].logPathAuthoritative).toBe(true);

      const relocated = makeTestLocalAgent({
        friendlyName: 'auth-relocated', workFolder: fs.realpathSync(tmpDir), encryptedEnvVars: { CLAUDE_CONFIG_DIR: encryptPassword(path.join(tmpDir, 'cfg')) },
      });
      addAgent(relocated);
      await executePrompt({ member_id: relocated.id, prompt: 'task', resume: false, timeout_s: 5 });
      const relocatedCalls = updateSpy.mock.calls.filter((c) => c[0] === relocated.id && 'logPathAuthoritative' in c[1]);
      expect(relocatedCalls.length).toBeGreaterThan(0);
      expect(relocatedCalls.every((c) => c[1].logPathAuthoritative === false)).toBe(true);
    } finally {
      updateSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('a local work folder reached through a symlink is not authoritative (the CLI names the physical cwd)', async () => {
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-real-'));
    const link = path.join(os.tmpdir(), `fleet-link-${Date.now()}`);
    fs.symlinkSync(realDir, link);
    const { getStallDetector } = await import('../src/services/stall/index.js');
    const updateSpy = vi.spyOn(getStallDetector(), 'update');
    try {
      mockExecCommand.mockResolvedValue({ stdout: '{"is_error": false, "result": "done"}', stderr: '', code: 0 });
      const member = makeTestLocalAgent({ friendlyName: 'auth-symlink', workFolder: link });
      addAgent(member);
      await executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 });
      const calls = updateSpy.mock.calls.filter((c) => c[0] === member.id && 'logPathAuthoritative' in c[1]);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c[1].logPathAuthoritative === false)).toBe(true);
    } finally {
      updateSpy.mockRestore();
      fs.rmSync(link, { force: true });
      fs.rmSync(realDir, { recursive: true, force: true });
    }
  });

  it('claims the busy lock before the preflight await, so a second near-simultaneous dispatch to the same member is rejected as busy instead of racing past the busy check', async () => {
    const member = makeTestAgent({ friendlyName: 'preflight-race-member' });
    addAgent(member);

    let resolvePreflight: (value: unknown) => void = () => {};
    const pendingPreflight = new Promise((resolve) => { resolvePreflight = resolve; });
    mockPreflightCheck.mockReturnValueOnce(pendingPreflight as any);
    mockExecCommand.mockResolvedValue({ stdout: '{"is_error": false, "result": "done"}', stderr: '', code: 0 });

    // Fire the first dispatch but do not await it yet.
    const firstDispatch = executePrompt({ member_id: member.id, prompt: 'task-1', resume: false, timeout_s: 5 });

    // Drain microtasks until the first call has actually reached (and is
    // blocked inside) the preflight await -- this is the exact window the
    // fix closes: inFlightAgents.add() must have already run by this point.
    for (let i = 0; i < 20 && mockPreflightCheck.mock.calls.length < 1; i++) {
      await Promise.resolve();
    }
    expect(mockPreflightCheck).toHaveBeenCalledTimes(1);
    expect(inFlightAgents.has(member.id)).toBe(true);

    // Second near-simultaneous dispatch to the SAME member while the first
    // is still awaiting preflight. Before the fix, both calls would pass the
    // busy check (neither had claimed the lock yet) and double-dispatch.
    const secondDispatch = executePrompt({ member_id: member.id, prompt: 'task-2', resume: false, timeout_s: 5 });

    resolvePreflight({ ok: true, connectivity: true, authValid: true, latencyMs: 1 });

    const [firstResult, secondResult] = await Promise.all([firstDispatch, secondDispatch]);

    expect(secondResult.structuredContent?.reason).toBe('busy');
    expect(resultText(secondResult)).toContain('already running');
    expect(firstResult.structuredContent?.reason ?? '').not.toBe('busy');
    expect(firstResult.structuredContent?.reason ?? '').not.toMatch(/^preflight_/);
    // preflightCheck itself was only ever invoked once -- the second dispatch
    // never got far enough to call it at all, confirming no double-dispatch.
    expect(mockPreflightCheck).toHaveBeenCalledTimes(1);
    expect(inFlightAgents.has(member.id)).toBe(false);
  });

  it('releases the busy lock even when preflightCheck itself throws instead of resolving {ok: false}', async () => {
    const member = makeTestAgent({ friendlyName: 'preflight-throws-member' });
    addAgent(member);
    mockPreflightCheck.mockRejectedValueOnce(new Error('preflight blew up unexpectedly'));

    await expect(
      executePrompt({ member_id: member.id, prompt: 'task', resume: false, timeout_s: 5 }),
    ).rejects.toThrow('preflight blew up unexpectedly');

    // The lock claimed just before the preflight await must not leak just
    // because preflightCheck rejected instead of resolving a failure result.
    expect(inFlightAgents.has(member.id)).toBe(false);
  });

  it('releases the busy lock and stall entry when writePromptFile throws (SSH drop), so the next dispatch is not rejected as busy', async () => {
    const member = makeTestAgent({ friendlyName: 'prompt-write-throws-member' });
    addAgent(member);
    clearStoredPid(member.id);
    mockPreflightCheck.mockResolvedValue({ ok: true, connectivity: true, authValid: true, latencyMs: 5 });
    try {
      // No stored pid, so tryKillPid execs nothing and the first exec is writePromptFile.
      mockExecCommand.mockRejectedValueOnce(new Error('No response from server'));
      await expect(
        executePrompt({ member_id: member.id, prompt: 'task-1', resume: false, timeout_s: 5 }),
      ).rejects.toThrow('No response from server');
      expect(inFlightAgents.has(member.id)).toBe(false);
      expect(getStallDetector().stallCheckList.has(member.id)).toBe(false);
      // A stall tick may already have written busy(mm:ss): the release must
      // write idle explicitly, not just drop the stall entry.
      expect(vi.mocked(writeStatusline).mock.calls.some(
        ([m]) => m instanceof Map && m.get(member.id) === 'idle',
      )).toBe(true);

      mockExecCommand
        .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 })
        .mockResolvedValueOnce({ stdout: JSON.stringify({ result: 'ok', session_id: 's1' }), stderr: '', code: 0 })
        .mockResolvedValueOnce({ stdout: '', stderr: '', code: 0 });
      const second = await executePrompt({ member_id: member.id, prompt: 'task-2', resume: false, timeout_s: 5 });
      expect(second.structuredContent?.reason).not.toBe('busy');
      expect(inFlightAgents.has(member.id)).toBe(false);
    } finally {
      inFlightAgents.delete(member.id);
      getStallDetector().stallCheckList.delete(member.id);
    }
  });
});


// Typed failures return and record the session id the provider parsed, so an
// explicit-id resume of that exact session passes the isKnownSession gate.
describe('execute_prompt: typed failures carry a known sessionId', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const ok = { stdout: '', stderr: '', code: 0 };

  it('max_turns_exhausted carries sessionId S, records it, and a follow-up resume of S is not session_not_found', async () => {
    const member = makeTestAgent({ friendlyName: 'typed-fail-maxturns' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce(ok)  // writePromptFile
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ type: 'result', subtype: 'error_max_turns', terminal_reason: 'max_turns', result: 'stopped', session_id: 'sess-S' }),
        stderr: '',
        code: 1,
      })
      .mockResolvedValueOnce(ok);  // deletePromptFile

    expect(isKnownSession(member.id, 'sess-S')).toBe(false);
    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_turns_exhausted', sessionId: 'sess-S' });
    expect(isKnownSession(member.id, 'sess-S')).toBe(true);

    mockExecCommand
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ stdout: JSON.stringify({ type: 'result', result: 'resumed', session_id: 'sess-S' }), stderr: '', code: 0 })
      .mockResolvedValueOnce(ok);
    const follow = await executePrompt({ member_id: member.id, prompt: 'continue', resume: 'sess-S', timeout_s: 5 } as any);
    expect(follow.structuredContent?.reason).not.toBe('session_not_found');
    expect(follow.structuredContent).toMatchObject({ response: 'resumed' });
  });

  it('empty_response (exit 0, empty result) carries and records the parsed sessionId', async () => {
    const member = makeTestAgent({ friendlyName: 'typed-fail-empty' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ stdout: JSON.stringify({ type: 'result', result: '', session_id: 'sess-E' }), stderr: '', code: 0 })
      .mockResolvedValueOnce(ok);

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'empty_response', sessionId: 'sess-E' });
    expect(isKnownSession(member.id, 'sess-E')).toBe(true);
  });

  it('dispatch_failed after a parse carries and records the parsed sessionId', async () => {
    const member = makeTestAgent({ friendlyName: 'typed-fail-dispatch' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ stdout: JSON.stringify({ type: 'result', result: 'boom', session_id: 'sess-D' }), stderr: 'x', code: 1 })
      .mockResolvedValueOnce(ok);
    // A throw after the provider parse lands in the outer catch -> dispatch_failed.
    vi.spyOn(ClaudeProvider.prototype, 'classifyError').mockImplementation(() => { throw new Error('classifier exploded'); });

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'dispatch_failed', sessionId: 'sess-D' });
    expect(isKnownSession(member.id, 'sess-D')).toBe(true);
  });

  it('no session_id in output -> no sessionId field and nothing recorded', async () => {
    const member = makeTestAgent({ friendlyName: 'typed-fail-nosid' });
    addAgent(member);
    mockExecCommand
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ stdout: JSON.stringify({ type: 'result', subtype: 'error_max_turns', terminal_reason: 'max_turns', result: 'stopped' }), stderr: '', code: 1 })
      .mockResolvedValueOnce(ok);

    const result = await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5 });
    expect(result.structuredContent).toMatchObject({ isError: true, reason: 'max_turns_exhausted' });
    expect(result.structuredContent).not.toHaveProperty('sessionId');
  });
});
