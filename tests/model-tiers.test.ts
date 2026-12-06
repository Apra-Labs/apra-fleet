import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveModelForTier, resolveTierForMember } from '../src/tools/execute-prompt.js';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, makeConfigAwareExec } from './test-helpers.js';
import { addAgent, getAgent, getAllAgents } from '../src/services/registry.js';
import { executePrompt } from '../src/tools/execute-prompt.js';
import { registerMember } from '../src/tools/register-member.js';
import { updateMember } from '../src/tools/update-member.js';
import { OpenCodeProvider } from '../src/providers/opencode.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import type { SSHExecResult } from '../src/types.js';

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

const mockExecCommand = vi.fn<(cmd: string, timeout?: number, maxTotalMs?: number) => Promise<SSHExecResult>>();

const mockTestConnection = vi.fn();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: mockTestConnection,
    transferFiles: vi.fn(),
    // The owner-only secret-file channel every real strategy has: an opencode
    // member's per-folder entry carries the member access secret, so it is
    // staged here and moved into place (never written through a command).
    writeSecretFile: vi.fn(async (name: string) => `/tmp/${name}`),
    removeSecretFile: vi.fn(async () => undefined),
    close: vi.fn(),
  }),
}));

// Agent provisioning is exercised in tests/agent-provisioner.test.ts and the
// dedicated register/update-member provisioning tests -- stub it out here so
// these unrelated model-tier tests don't attempt real SFTP uploads.
vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: () => '.claude/agents',
}));

// -- resolveModelForTier unit tests --

describe('resolveModelForTier', () => {
  const opencode = new OpenCodeProvider();
  const claude = new ClaudeProvider();

  it('resolves each tier from a full model_tiers map', () => {
    const agent = makeTestAgent({
      modelTiers: {
        cheap: 'ollama/small:7b',
        standard: 'ollama/medium:14b',
        premium: 'ollama/large:70b',
      },
    });

    expect(resolveModelForTier(agent, 'cheap', opencode)).toBe('ollama/small:7b');
    expect(resolveModelForTier(agent, 'standard', opencode)).toBe('ollama/medium:14b');
    expect(resolveModelForTier(agent, 'premium', opencode)).toBe('ollama/large:70b');
  });

  it('single-model map (all tiers identical) resolves correctly', () => {
    const agent = makeTestAgent({
      modelTiers: {
        cheap: 'ollama/only-model:30b',
        standard: 'ollama/only-model:30b',
        premium: 'ollama/only-model:30b',
      },
    });

    expect(resolveModelForTier(agent, 'cheap', opencode)).toBe('ollama/only-model:30b');
    expect(resolveModelForTier(agent, 'standard', opencode)).toBe('ollama/only-model:30b');
    expect(resolveModelForTier(agent, 'premium', opencode)).toBe('ollama/only-model:30b');
  });

  it('falls back to standard when requested tier is missing', () => {
    const agent = makeTestAgent({
      modelTiers: {
        standard: 'ollama/fallback:14b',
      },
    });

    expect(resolveModelForTier(agent, 'cheap', opencode)).toBe('ollama/fallback:14b');
    expect(resolveModelForTier(agent, 'premium', opencode)).toBe('ollama/fallback:14b');
  });

  it('falls back to cheap when standard is also missing', () => {
    const agent = makeTestAgent({
      modelTiers: {
        cheap: 'ollama/cheap-only:7b',
      },
    });

    expect(resolveModelForTier(agent, 'standard', opencode)).toBe('ollama/cheap-only:7b');
    expect(resolveModelForTier(agent, 'premium', opencode)).toBe('ollama/cheap-only:7b');
  });

  it('falls back to first non-empty value as last resort', () => {
    const agent = makeTestAgent({
      modelTiers: {
        premium: 'ollama/premium-only:70b',
      },
    });

    expect(resolveModelForTier(agent, 'cheap', opencode)).toBe('ollama/premium-only:70b');
    expect(resolveModelForTier(agent, 'standard', opencode)).toBe('ollama/premium-only:70b');
  });

  it('nearest-tier rule rounds down first: {cheap, standard} asked for premium runs standard', () => {
    const agent = makeTestAgent({ modelTiers: { cheap: 'm-cheap', standard: 'm-std' } });
    expect(resolveTierForMember(agent, 'premium', opencode)).toEqual({ tier: 'standard', model: 'm-std' });
  });

  it('nearest-tier rule rounds up when nothing is lower: {premium} asked for cheap runs premium', () => {
    const agent = makeTestAgent({ modelTiers: { premium: 'm-prem' } });
    expect(resolveTierForMember(agent, 'cheap', opencode)).toEqual({ tier: 'premium', model: 'm-prem' });
    expect(resolveTierForMember(agent, 'standard', opencode)).toEqual({ tier: 'premium', model: 'm-prem' });
  });

  it('nearest-tier rule: {cheap, premium} asked for standard rounds down to cheap; {standard, premium} asked for cheap rounds up to standard', () => {
    expect(resolveTierForMember(makeTestAgent({ modelTiers: { cheap: 'c', premium: 'p' } }), 'standard', opencode)).toEqual({ tier: 'cheap', model: 'c' });
    expect(resolveTierForMember(makeTestAgent({ modelTiers: { standard: 's', premium: 'p' } }), 'cheap', opencode)).toEqual({ tier: 'standard', model: 's' });
  });

  it('falls back to adapter defaults when modelTiers is undefined', () => {
    const agent = makeTestAgent({ modelTiers: undefined });

    expect(resolveModelForTier(agent, 'cheap', opencode)).toBe('opencode/north-mini-code-free');
    expect(resolveModelForTier(agent, 'standard', opencode)).toBe('opencode/deepseek-v4-flash-free');
    expect(resolveModelForTier(agent, 'premium', opencode)).toBe('opencode/nemotron-3-ultra-free');
  });

  it('falls back to claude adapter modelForTier when modelTiers is undefined', () => {
    const agent = makeTestAgent({ modelTiers: undefined });

    expect(resolveModelForTier(agent, 'cheap', claude)).toBe(claude.modelForTier('cheap'));
    expect(resolveModelForTier(agent, 'standard', claude)).toBe(claude.modelForTier('standard'));
    expect(resolveModelForTier(agent, 'premium', claude)).toBe(claude.modelForTier('premium'));
  });
});

// -- executePrompt integration: model_tiers dispatch --

describe('executePrompt model_tiers dispatch', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('resolves tier "standard" from member model_tiers instead of adapter default', async () => {
    const member = makeTestAgent({
      friendlyName: 'mt-standard',
      llmProvider: 'opencode',
      modelTiers: {
        cheap: 'ollama/small:7b',
        standard: 'ollama/medium:14b',
        premium: 'ollama/large:70b',
      },
    });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: '{"type":"text","sessionID":"ses_t","part":{"text":"ok"}}\n{"type":"step_finish","sessionID":"ses_t","part":{"reason":"stop","tokens":{"total":10,"input":8,"output":2,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}',
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'standard' });

    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toContain('ollama/medium:14b');
    expect(cmd).not.toContain('ollama/qwen3-coder:30b');
  });

  it('resolves tier "cheap" from member model_tiers', async () => {
    const member = makeTestAgent({
      friendlyName: 'mt-cheap',
      llmProvider: 'opencode',
      modelTiers: {
        cheap: 'ollama/small:7b',
        standard: 'ollama/medium:14b',
        premium: 'ollama/large:70b',
      },
    });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: '{"type":"text","sessionID":"ses_t","part":{"text":"ok"}}\n{"type":"step_finish","sessionID":"ses_t","part":{"reason":"stop","tokens":{"total":10,"input":8,"output":2,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}',
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'cheap' });

    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toContain('ollama/small:7b');
  });

  it('resolves tier "premium" from member model_tiers', async () => {
    const member = makeTestAgent({
      friendlyName: 'mt-premium',
      llmProvider: 'opencode',
      modelTiers: {
        cheap: 'ollama/small:7b',
        standard: 'ollama/medium:14b',
        premium: 'ollama/large:70b',
      },
    });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: '{"type":"text","sessionID":"ses_t","part":{"text":"ok"}}\n{"type":"step_finish","sessionID":"ses_t","part":{"reason":"stop","tokens":{"total":10,"input":8,"output":2,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}',
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'premium' });

    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toContain('ollama/large:70b');
  });

  it('falls back to adapter defaults when member has no model_tiers', async () => {
    const member = makeTestAgent({
      friendlyName: 'mt-fallback',
      llmProvider: 'opencode',
    });
    addAgent(member);
    mockExecCommand.mockResolvedValue({
      stdout: '{"type":"text","sessionID":"ses_t","part":{"text":"ok"}}\n{"type":"step_finish","sessionID":"ses_t","part":{"reason":"stop","tokens":{"total":10,"input":8,"output":2,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}',
      stderr: '',
      code: 0,
    });

    await executePrompt({ member_id: member.id, prompt: 'hi', resume: false, timeout_s: 5, model: 'standard' });

    const cmd = mockExecCommand.mock.calls[1][0];
    expect(cmd).toContain('opencode/deepseek-v4-flash-free');
  });
});

// -- register_member model_tiers validation --

describe('register_member model_tiers normalization', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockImplementation(makeConfigAwareExec());
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('a one-entry map is stored as declared (serves only that tier)', async () => {
    const result = await registerMember({
      friendly_name: 'mt-single-test',
      member_type: 'local',
      work_folder: `/tmp/mt-single-${Date.now()}`,
      llm_provider: 'opencode',
      model_tiers: { standard: 'ollama/qwen3-coder:30b' },
    });

    expect(result).toContain('registered successfully');
    const agents = getAllAgents();
    const created = agents.find(a => a.friendlyName === 'mt-single-test');
    expect(created).toBeDefined();
    expect(created!.modelTiers).toEqual({ standard: 'ollama/qwen3-coder:30b' });
  });

  it('rejects empty model_tiers', async () => {
    const result = await registerMember({
      friendly_name: 'mt-empty-test',
      member_type: 'local',
      work_folder: `/tmp/mt-empty-${Date.now()}`,
      llm_provider: 'opencode',
      model_tiers: {},
    });

    expect(result).toContain('no models');
    expect(result).toContain('NOT registered');
  });

  it('keeps a partial map as declared -- no missing tier is filled', async () => {
    const result = await registerMember({
      friendly_name: 'mt-partial-test',
      member_type: 'local',
      work_folder: `/tmp/mt-partial-${Date.now()}`,
      llm_provider: 'opencode',
      model_tiers: { cheap: 'ollama/small:7b', standard: 'ollama/medium:14b' },
    });

    expect(result).toContain('registered successfully');
    const agents = getAllAgents();
    const created = agents.find(a => a.friendlyName === 'mt-partial-test');
    expect(created).toBeDefined();
    expect(created!.modelTiers).toEqual({ cheap: 'ollama/small:7b', standard: 'ollama/medium:14b' });
    expect(created!.modelTiers!.premium).toBeUndefined();
    // The result says which tiers the partial map serves.
    expect(result).toContain('Serves:  cheap, standard (only these tiers');
  });

  it('stores full model_tiers map on member record', async () => {
    const result = await registerMember({
      friendly_name: 'mt-full-test',
      member_type: 'local',
      work_folder: `/tmp/mt-full-${Date.now()}`,
      llm_provider: 'opencode',
      model_tiers: {
        cheap: 'ollama/small:7b',
        standard: 'ollama/medium:14b',
        premium: 'ollama/large:70b',
      },
    });

    expect(result).toContain('registered successfully');
    expect(result).toContain('Model Tiers');
    expect(result).not.toContain('Serves:');
    const agents = getAllAgents();
    const created = agents.find(a => a.friendlyName === 'mt-full-test');
    expect(created).toBeDefined();
    expect(created!.modelTiers).toEqual({
      cheap: 'ollama/small:7b',
      standard: 'ollama/medium:14b',
      premium: 'ollama/large:70b',
    });
  });

  it('opencode member without model_tiers emits warning but registers', async () => {
    const result = await registerMember({
      friendly_name: 'mt-warn-test',
      member_type: 'local',
      work_folder: `/tmp/mt-warn-${Date.now()}`,
      llm_provider: 'opencode',
    });

    expect(result).toContain('registered successfully');
    expect(result).toContain('adapter defaults');
  });
});

// -- update_member model_tiers normalization --

describe('update_member model_tiers normalization', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockImplementation(makeConfigAwareExec());
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('a one-entry map is stored as declared (serves only that tier)', async () => {
    await registerMember({
      friendly_name: 'upd-mt-single',
      member_type: 'local',
      work_folder: `/tmp/upd-mt-single-${Date.now()}`,
      llm_provider: 'opencode',
    });
    const created = getAllAgents().find(a => a.friendlyName === 'upd-mt-single')!;

    const result = await updateMember({ member_id: created.id, model_tiers: { standard: 'ollama/qwen3-coder:30b' } });

    const updated = getAgent(created.id)!;
    expect(updated.modelTiers).toEqual({ standard: 'ollama/qwen3-coder:30b' });
    expect(result).toContain('Serves:  standard (only these tiers');
  });

  it('rejects empty model_tiers', async () => {
    await registerMember({
      friendly_name: 'upd-mt-empty',
      member_type: 'local',
      work_folder: `/tmp/upd-mt-empty-${Date.now()}`,
      llm_provider: 'opencode',
    });
    const created = getAllAgents().find(a => a.friendlyName === 'upd-mt-empty')!;

    const result = await updateMember({ member_id: created.id, model_tiers: {} });

    expect(result).toContain('no models');
    expect(result).toContain('NOT updated');
  });

  it('keeps a partial map as declared -- no missing tier is filled', async () => {
    await registerMember({
      friendly_name: 'upd-mt-partial',
      member_type: 'local',
      work_folder: `/tmp/upd-mt-partial-${Date.now()}`,
      llm_provider: 'opencode',
    });
    const created = getAllAgents().find(a => a.friendlyName === 'upd-mt-partial')!;

    await updateMember({ member_id: created.id, model_tiers: { cheap: 'ollama/small:7b', standard: 'ollama/medium:14b' } });

    const updated = getAgent(created.id)!;
    expect(updated.modelTiers).toEqual({ cheap: 'ollama/small:7b', standard: 'ollama/medium:14b' });
    expect(updated.modelTiers!.premium).toBeUndefined();
  });

  it('an already-stored filled map is left unchanged by an update that does not touch model_tiers', async () => {
    await registerMember({
      friendly_name: 'upd-mt-legacy',
      member_type: 'local',
      work_folder: `/tmp/upd-mt-legacy-${Date.now()}`,
      llm_provider: 'opencode',
      model_tiers: { cheap: 'ollama/m:14b', standard: 'ollama/m:14b', premium: 'ollama/m:14b' },
    });
    const created = getAllAgents().find(a => a.friendlyName === 'upd-mt-legacy')!;

    await updateMember({ member_id: created.id, tags: ['x'] });

    expect(getAgent(created.id)!.modelTiers).toEqual({ cheap: 'ollama/m:14b', standard: 'ollama/m:14b', premium: 'ollama/m:14b' });
  });

  it('stores full model_tiers map on member record', async () => {
    await registerMember({
      friendly_name: 'upd-mt-full',
      member_type: 'local',
      work_folder: `/tmp/upd-mt-full-${Date.now()}`,
      llm_provider: 'opencode',
    });
    const created = getAllAgents().find(a => a.friendlyName === 'upd-mt-full')!;

    const result = await updateMember({
      member_id: created.id,
      model_tiers: { cheap: 'ollama/small:7b', standard: 'ollama/medium:14b', premium: 'ollama/large:70b' },
    });

    expect(result).toContain('Model Tiers');
    const updated = getAgent(created.id)!;
    expect(updated.modelTiers).toEqual({
      cheap: 'ollama/small:7b',
      standard: 'ollama/medium:14b',
      premium: 'ollama/large:70b',
    });
  });

  it('output displays model tiers correctly', async () => {
    await registerMember({
      friendly_name: 'upd-mt-display',
      member_type: 'local',
      work_folder: `/tmp/upd-mt-display-${Date.now()}`,
      llm_provider: 'opencode',
    });
    const created = getAllAgents().find(a => a.friendlyName === 'upd-mt-display')!;

    const result = await updateMember({
      member_id: created.id,
      model_tiers: { cheap: 'ollama/small:7b', standard: 'ollama/medium:14b', premium: 'ollama/large:70b' },
    });

    expect(result).toContain('cheap=ollama/small:7b');
    expect(result).toContain('standard=ollama/medium:14b');
    expect(result).toContain('premium=ollama/large:70b');
  });
});
