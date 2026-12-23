import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AgyProvider, detectAgyPermissionDenial } from '../src/providers/agy.js';
import { LinuxCommands, WindowsCommands } from '../src/os/index.js';
import { executePrompt, runningDispatches } from '../src/tools/execute-prompt.js';
import { ensureAgyProject } from '../src/services/agy-project.js';
import { setBudget, estimatedSpendFor, _resetBudgetState } from '../src/services/budget-awareness.js';
import { addAgent } from '../src/services/registry.js';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry } from './test-helpers.js';
import type { Agent, SSHExecResult } from '../src/types.js';

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
  readMemberStatus: vi.fn(() => 'idle'),
}));

const mockExecCommand = vi.fn<(cmd: string, timeout?: number, maxTotalMs?: number) => Promise<SSHExecResult>>();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: vi.fn().mockResolvedValue({ ok: true, latencyMs: 5 }),
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

vi.mock('../src/services/agy-project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/agy-project.js')>()),
  ensureAgyProject: vi.fn(async (agent: { agyProjectId?: string }) => {
    agent.agyProjectId = agent.agyProjectId ?? '1afd6dbb-498f-4918-a9d9-6da64b75a204';
    return { projectId: agent.agyProjectId };
  }),
}));

vi.mock('../src/services/agent-shadow.js', () => ({
  ensureNoProjectAgentShadows: vi.fn(async () => undefined),
}));

function makeResult(stdout: string, code = 0): SSHExecResult {
  return { stdout, stderr: '', code };
}

// -- apra-fleet-qmb: parseResponse --
//
// execute_prompt against an agy member used to hand callers back an empty
// reply (structuredContent.response effectively "{}") because parseResponse
// was never exercised against a realistic captured transcript, and never
// captured the conversation id agy assigns even when the transcript exposed
// one. These tests pin both against a recorded (fixture) AGY CLI output --
// no live AGY dispatch involved anywhere here.
describe('AgyProvider parseResponse', () => {
  const p = new AgyProvider();
  const fixturePath = path.join(__dirname, 'fixtures', 'agy-transcript-output.txt');

  it('extracts the final PLANNER_RESPONSE reply text from the FLEET_TRANSCRIPT-wrapped JSONL', () => {
    const raw = fs.readFileSync(fixturePath, 'utf-8');
    const parsed = p.parseResponse(makeResult(raw));
    expect(parsed.result).toBe('Implemented the change in src/foo.ts and verified it builds cleanly.');
    expect(parsed.isError).toBe(false);
  });

  it('captures the conversation id exposed on an earlier transcript entry (not just the final one)', () => {
    const raw = fs.readFileSync(fixturePath, 'utf-8');
    const parsed = p.parseResponse(makeResult(raw));
    expect(parsed.sessionId).toBe('conv-9f8e7d6c-aaaa-bbbb-cccc-000000000001');
  });

  it('reflects a non-zero exit code as isError even with a captured reply', () => {
    const raw = fs.readFileSync(fixturePath, 'utf-8');
    const parsed = p.parseResponse(makeResult(raw, 1));
    expect(parsed.result).toBe('Implemented the change in src/foo.ts and verified it builds cleanly.');
    expect(parsed.isError).toBe(true);
  });

  it('leaves sessionId undefined when no transcript entry exposes a conversation id', () => {
    const raw = [
      'FLEET_TRANSCRIPT_START',
      '{"type":"USER_QUERY","status":"DONE","content":"do the task"}',
      '{"type":"PLANNER_RESPONSE","status":"DONE","content":"done"}',
      'FLEET_TRANSCRIPT_END',
    ].join('\n');
    const parsed = p.parseResponse(makeResult(raw));
    expect(parsed.result).toBe('done');
    expect(parsed.sessionId).toBeUndefined();
  });

  it('ignores non-DONE PLANNER_RESPONSE entries and malformed JSON lines, keeping the last valid DONE reply', () => {
    const raw = [
      'FLEET_TRANSCRIPT_START',
      '{not valid json}',
      '{"type":"PLANNER_RESPONSE","status":"IN_PROGRESS","content":"still working"}',
      '{"type":"PLANNER_RESPONSE","status":"DONE","content":"first done"}',
      '{"type":"PLANNER_RESPONSE","status":"DONE","content":"final done"}',
      'FLEET_TRANSCRIPT_END',
    ].join('\n');
    const parsed = p.parseResponse(makeResult(raw));
    expect(parsed.result).toBe('final done');
  });

  it('falls back to ANSI-stripped raw stdout when the transcript markers are missing entirely (e.g. FLEET_TRANSCRIPT_MISSING)', () => {
    const raw = 'FLEET_PID:1234\nFLEET_TRANSCRIPT_MISSING:NOT_IN_CACHE:/home/user/project\n';
    const parsed = p.parseResponse(makeResult(raw));
    expect(parsed.result).toContain('FLEET_TRANSCRIPT_MISSING');
    expect(parsed.sessionId).toBeUndefined();
    expect(parsed.isError).toBe(false);
  });

  it('never returns an empty {} result when the transcript carries a real reply (apra-fleet-qmb regression guard)', () => {
    const raw = fs.readFileSync(fixturePath, 'utf-8');
    const parsed = p.parseResponse(makeResult(raw));
    expect(parsed.result).not.toBe('');
    expect(parsed.result.length).toBeGreaterThan(0);
  });
});

describe('AgyProvider parseResponse -- Windows structured output and CRLF capture', () => {
  const p = new AgyProvider();

  const doerOutput = {
    status: 'VERIFY',
    closedIds: ['test-task-1'],
    notes: 'Fixed CRLF parsing on Windows',
  };
  const doerOutputJson = JSON.stringify(doerOutput, null, 2).replace(/\n/g, '\r\n');

  it('correctly extracts structured response from Windows single-line AGY native JSON envelope with CRLF', () => {
    const rawEnvelope = JSON.stringify({
      conversation_id: 'conv-win-001',
      status: 'SUCCESS',
      response: doerOutputJson,
      usage: { input_tokens: 250, output_tokens: 120 },
    });
    const stdout = `FLEET_PID:9876\r\nFLEET_SESSION_ID:conv-win-001\r\n${rawEnvelope}\r\n`;
    const parsed = p.parseResponse(makeResult(stdout));

    expect(parsed.isError).toBe(false);
    expect(parsed.sessionId).toBe('conv-win-001');
    expect(parsed.usage).toEqual({ input_tokens: 250, output_tokens: 120 });
    // Inner structured output is extracted, not outer envelope
    expect(parsed.result).toBe(doerOutputJson);
    const structured = JSON.parse(parsed.result);
    expect(structured.status).toBe('VERIFY');
    expect(structured.closedIds).toEqual(['test-task-1']);
  });

  it('correctly extracts structured response from Windows multiline AGY native JSON envelope with CRLF and trailing transcript', () => {
    const rawEnvelopeMultiline = [
      '{',
      '  "conversation_id": "conv-win-002",',
      '  "status": "SUCCESS",',
      `  "response": ${JSON.stringify(doerOutputJson)},`,
      '  "usage": {',
      '    "input_tokens": 300,',
      '    "output_tokens": 150',
      '  }',
      '}',
    ].join('\r\n');

    const transcript = [
      'FLEET_TRANSCRIPT_START',
      '{"type":"PLANNER_RESPONSE","status":"DONE","content":"some earlier note"}',
      'FLEET_TRANSCRIPT_END',
    ].join('\r\n');

    const stdout = `FLEET_PID:1122\r\nFLEET_SESSION_ID:conv-win-002\r\n${rawEnvelopeMultiline}\r\n${transcript}\r\n`;
    const parsed = p.parseResponse(makeResult(stdout));

    expect(parsed.isError).toBe(false);
    expect(parsed.sessionId).toBe('conv-win-002');
    expect(parsed.usage).toEqual({ input_tokens: 300, output_tokens: 150 });
    expect(parsed.result).toBe(doerOutputJson);
    const structured = JSON.parse(parsed.result);
    expect(structured.status).toBe('VERIFY');
    expect(structured.closedIds).toEqual(['test-task-1']);
  });

  it('handles CRLF line endings in error envelope from Windows AGY', () => {
    const rawEnvelope = JSON.stringify({
      conversation_id: 'conv-win-err',
      status: 'ERROR',
      error: 'Simulated Windows error occurred\r\nDetails on line 2',
    });
    const stdout = `FLEET_PID:4321\r\nFLEET_SESSION_ID:conv-win-err\r\n${rawEnvelope}\r\n`;
    const parsed = p.parseResponse(makeResult(stdout, 0));

    expect(parsed.isError).toBe(true);
    expect(parsed.sessionId).toBe('conv-win-err');
    expect(parsed.result).toBe('Simulated Windows error occurred\r\nDetails on line 2');
  });

  it('handles Windows envelope when FLEET_PID / FLEET_SESSION_ID prefixes have CRLF without transcript markers', () => {
    const rawEnvelope = JSON.stringify({
      conversation_id: 'conv-win-003',
      status: 'SUCCESS',
      response: 'Plain text output with \r\n CRLF preserved',
    });
    const stdout = `FLEET_PID:5555\r\nFLEET_SESSION_ID:conv-win-003\r\n${rawEnvelope}\r\n`;
    const parsed = p.parseResponse(makeResult(stdout));

    expect(parsed.isError).toBe(false);
    expect(parsed.sessionId).toBe('conv-win-003');
    expect(parsed.result).toBe('Plain text output with \r\n CRLF preserved');
  });
});

describe('AgyProvider headless permission mapping for Develop dispatch commands', () => {
  const p = new AgyProvider();
  const profilesDir = path.join(__dirname, '..', 'skills', 'fleet', 'profiles');
  const baseDev = JSON.parse(fs.readFileSync(path.join(profilesDir, 'base-dev.json'), 'utf-8'));
  const baseDevAllow: string[] = baseDev.permissions.allow;

  // The concrete commands and MCP tools executed during a doer Develop dispatch
  const developCommands = [
    'bd memories role:all',
    'bd memories doer:',
    'bd show test-task-1 --json',
    'bd list --parent test-task-1 --json',
    'bd update test-task-1 --claim',
    'bd show test-task-1',
    'bd close test-task-1',
    'git branch --show-current',
    'git log --oneline -10',
    'git diff --stat',
    'git status --short',
    'git commit -m "feat: implement test task"',
  ];

  const developMcpTools = [
    'apra-fleet/kb_session_prime',
    'apra-fleet/kb_query',
    'apra-fleet/code_impact',
    'apra-fleet/code_context',
    'apra-fleet/code_graph',
    'apra-fleet/code_query',
    'apra-fleet/kb_capture',
    'apra-fleet/kb_stats',
    'apra-fleet/kb_feedback',
  ];

  function isCommandAllowed(rules: string[], cmd: string): boolean {
    return rules.some(r => {
      if (r === 'command(*)') return true;
      if (r.startsWith('command(') && r.endsWith(')')) {
        const inner = r.slice(8, -1);
        if (inner.startsWith('regex:')) {
          const re = new RegExp(`^${inner.slice(6)}$`);
          return re.test(cmd);
        }
        return cmd === inner || cmd.startsWith(inner + ' ');
      }
      return false;
    });
  }

  function isMcpToolAllowed(rules: string[], serverAndTool: string): boolean {
    return rules.some(r => {
      if (r === 'mcp(*)') return true;
      if (r.startsWith('mcp(') && r.endsWith(')')) {
        return r.slice(4, -1) === serverAndTool;
      }
      return false;
    });
  }

  for (const os of ['linux', 'windows', 'macos'] as const) {
    it(`properly maps and allows all Develop dispatch commands and MCP tools on ${os}`, () => {
      const agent = { agyProjectId: 'proj-001', os } as unknown as Agent;
      const config = p.composePermissionConfig('doer', baseDevAllow, agent)[0] as any;
      const allowRules: string[] = config.permissionGrants.permissionGrants.allow;

      // Verify that every single Develop dispatch command is mapped and allowed
      for (const cmd of developCommands) {
        expect(isCommandAllowed(allowRules, cmd)).toBe(true);
      }

      // Verify that every single Develop dispatch MCP tool is mapped and allowed
      for (const tool of developMcpTools) {
        expect(isMcpToolAllowed(allowRules, tool)).toBe(true);
      }
    });
  }

  it('fails allow check when required develop commands or MCP tools are missing from compose permissions', () => {
    // Simulated config with empty or unmapped allowlist
    const restrictedAllow: string[] = ['read_file(*)', 'write_file(*)'];
    for (const cmd of developCommands) {
      expect(isCommandAllowed(restrictedAllow, cmd)).toBe(false);
    }
    for (const tool of developMcpTools) {
      expect(isMcpToolAllowed(restrictedAllow, tool)).toBe(false);
    }
  });

  it('detects auto-denial when an unmapped command is executed by headless AGY and suggests proper grant', () => {
    const unmappedCommand = 'docker run --rm test';
    const stderr = 'jetski: no output produced - a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.';
    const transcript = [
      'FLEET_TRANSCRIPT_START',
      '{"type":"USER_INPUT","status":"DONE"}',
      JSON.stringify({
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        error: `permission check failed for command "${unmappedCommand}": user denied permission to run command`,
      }),
      'FLEET_TRANSCRIPT_END',
    ].join('\n');
    const stdout = `FLEET_PID:9999\n{"conversation_id":"conv-deny-01","status":"SUCCESS","response":"","denied_actions":[{"action":"command"}]}\n${transcript}\n`;
    const denial = detectAgyPermissionDenial(makeResult(stdout), 'linux');

    expect(denial).toBeDefined();
    expect(denial?.actions).toContain('command');
    expect(denial?.denials[0]).toEqual({
      action: 'command',
      target: unmappedCommand,
      suggestedGrants: ['Bash(docker:*)', `Bash(${unmappedCommand})`],
    });
    expect(denial?.suggestedGrants).toContain('Bash(docker:*)');
  });

  it('detects auto-denial when an unmapped MCP tool is called by headless AGY and suggests proper grant', () => {
    const transcript = [
      'FLEET_TRANSCRIPT_START',
      '{"type":"USER_INPUT","status":"DONE"}',
      JSON.stringify({
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        error: 'user denied permission for mcp(apra-fleet/unmapped_tool)',
      }),
      'FLEET_TRANSCRIPT_END',
    ].join('\n');
    const stdout = `FLEET_PID:9999\n{"conversation_id":"conv-deny-02","status":"SUCCESS","response":"","denied_actions":[{"action":"mcp"}]}\n${transcript}\n`;
    const denial = detectAgyPermissionDenial(makeResult(stdout), 'linux');

    expect(denial).toBeDefined();
    expect(denial?.actions).toContain('mcp');
    expect(denial?.denials[0]).toEqual({
      action: 'mcp',
      target: 'apra-fleet/unmapped_tool',
      suggestedGrants: ['mcp__apra-fleet__unmapped_tool'],
    });
    expect(denial?.suggestedGrants).toEqual(['mcp__apra-fleet__unmapped_tool']);
  });
});

describe('AgyProvider model resolution and execute_prompt dispatch', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  it('execute_prompt with model "gemini-4-neon-xhigh" produces --model "gemini-4-neon-xhigh" on POSIX and Windows', async () => {
    for (const os of ['linux', 'windows'] as const) {
      const member = makeTestAgent({
        friendlyName: `agy-explicit-${os}`,
        llmProvider: 'agy',
        agyProjectId: `proj-${os}`,
        os,
      });
      addAgent(member);
      mockExecCommand.mockResolvedValue({ stdout: '{"result":"done"}', stderr: '', code: 0 });

      await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'gemini-4-neon-xhigh' });

      const dispatchCall = mockExecCommand.mock.calls.find(c => c[0].includes('agy'));
      expect(dispatchCall).toBeDefined();
      expect(dispatchCall![0]).toContain('--model "gemini-4-neon-xhigh"');
    }
  });

  it('execute_prompt with model "foo-bar-model" passes it through unchanged on POSIX and Windows', async () => {
    for (const os of ['linux', 'windows'] as const) {
      const member = makeTestAgent({
        friendlyName: `agy-custom-${os}`,
        llmProvider: 'agy',
        agyProjectId: `proj-${os}`,
        os,
      });
      addAgent(member);
      mockExecCommand.mockResolvedValue({ stdout: '{"result":"done"}', stderr: '', code: 0 });

      await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'foo-bar-model' });

      const dispatchCall = mockExecCommand.mock.calls.find(c => c[0].includes('agy'));
      expect(dispatchCall).toBeDefined();
      expect(dispatchCall![0]).toContain('--model "foo-bar-model"');
    }
  });

  it('an agy member with modelTiers {premium: "gemini-4-neon-xhigh"} dispatched with tier "premium" gets --model "gemini-4-neon-xhigh"', async () => {
    for (const os of ['linux', 'windows'] as const) {
      const member = makeTestAgent({
        friendlyName: `agy-tier-${os}`,
        llmProvider: 'agy',
        agyProjectId: `proj-tier-${os}`,
        os,
        modelTiers: {
          premium: 'gemini-4-neon-xhigh',
        },
      });
      addAgent(member);
      mockExecCommand.mockResolvedValue({ stdout: '{"result":"done"}', stderr: '', code: 0 });

      await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'premium' });

      const dispatchCall = mockExecCommand.mock.calls.find(c => c[0].includes('agy'));
      expect(dispatchCall).toBeDefined();
      expect(dispatchCall![0]).toContain('--model "gemini-4-neon-xhigh"');
    }

    // Also assert custom member modelTiers override (not matching any provider default)
    const customMember = makeTestAgent({
      friendlyName: 'agy-custom-tier',
      llmProvider: 'agy',
      agyProjectId: 'proj-custom-tier',
      modelTiers: {
        premium: 'custom-premium-override',
      },
    });
    addAgent(customMember);
    await executePrompt({ member_id: customMember.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'premium' });
    const customCall = mockExecCommand.mock.calls.find(c => c[0].includes('custom-premium-override'));
    expect(customCall).toBeDefined();
  });

  it('direct command builder tests for explicit model and tier overrides (POSIX and Windows)', () => {
    const p = new AgyProvider();
    const linux = new LinuxCommands();
    const windows = new WindowsCommands();

    const baseOpts = {
      folder: '/repo',
      promptFile: '.fleet-task.md',
      projectId: 'proj-direct',
    };

    // Explicit model passed through unchanged
    expect(p.buildPromptCommand({ ...baseOpts, model: 'gemini-4-neon-xhigh' })).toContain('--model "gemini-4-neon-xhigh"');
    expect(p.buildPromptCommand({ ...baseOpts, model: 'foo-bar-model' })).toContain('--model "foo-bar-model"');
    expect(linux.buildAgentPromptCommand(p, { ...baseOpts, model: 'gemini-4-neon-xhigh' })).toContain('--model "gemini-4-neon-xhigh"');
    expect(linux.buildAgentPromptCommand(p, { ...baseOpts, model: 'foo-bar-model' })).toContain('--model "foo-bar-model"');
    expect(windows.buildAgentPromptCommand(p, { ...baseOpts, model: 'gemini-4-neon-xhigh' })).toContain('--model "gemini-4-neon-xhigh"');
    expect(windows.buildAgentPromptCommand(p, { ...baseOpts, model: 'foo-bar-model' })).toContain('--model "foo-bar-model"');

    // Tier defaults apply correctly
    expect(p.buildPromptCommand({ ...baseOpts, tier: 'cheap' })).toContain(`--model "${p.modelForTier('cheap')}"`);
    expect(p.buildPromptCommand({ ...baseOpts, tier: 'standard' })).toContain(`--model "${p.modelForTier('standard')}"`);
    expect(p.buildPromptCommand({ ...baseOpts, tier: 'premium' })).toContain(`--model "${p.modelForTier('premium')}"`);
  });
});

describe('AgyProvider compose_permissions unmappable token warnings', () => {
  const p = new AgyProvider();

  it('surfaces dropped unmappable tokens (Agent, unmapped mcp, custom) in opts.warnings', () => {
    const warnings: string[] = [];
    const mockAgent = {
      id: 'agent-123',
      friendlyName: 'agy-agent',
      llmProvider: 'agy',
      workFolder: '/home/user/my-project',
      agyProjectId: '1afd6dbb-498f-4918-a9d9-6da64b75a204',
      os: 'linux',
    } as any;

    p.composePermissionConfig('doer', ['Agent', 'mcp__badformat', 'UnknownToken', 'Read'], mockAgent, {
      memberHomeDir: '/home/user',
      warnings,
    });

    expect(warnings.some(w => w.includes('agy: dropped "Agent"'))).toBe(true);
    expect(warnings.some(w => w.includes('agy: dropped "mcp__badformat"'))).toBe(true);
    expect(warnings.some(w => w.includes('agy: dropped "UnknownToken"'))).toBe(true);
  });
});

// agy refuses an unknown --model before any turn, and the trailing transcript
// reader makes the run exit 0 -- so the refusal used to come back from
// execute_prompt as a successful reply.
const AGY_REJECTION = [
  'invalid model selection (--model "stale-model" --effort ""): model stale-model is not recognized as a known model or custom model in settings',
  'Available models:',
  '  Gemini 4 Neon (High)',
  '  Gemini 4 Neon (XHigh)',
  '',
].join('\n');
const AGY_MODELS_OUTPUT = [
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
].join('\n');
const AGY_OK = JSON.stringify({ conversation_id: 'conv-ok', status: 'SUCCESS', response: 'done', usage: { input_tokens: 10, output_tokens: 5 } });

describe('AgyProvider invalid-model detection', () => {
  const p = new AgyProvider();

  it('recognises the plain-text refusal (exit 0) and lists the display names', () => {
    const rej = p.detectInvalidModel(makeResult(AGY_REJECTION), p.parseResponse(makeResult(AGY_REJECTION)));
    expect(rej?.requestedModel).toBe('stale-model');
    expect(rej?.availableNames).toEqual(['Gemini 4 Neon (High)', 'Gemini 4 Neon (XHigh)']);
  });

  it('recognises the refusal inside a JSON ERROR envelope', () => {
    const json = JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error: AGY_REJECTION, usage: { input_tokens: 0, output_tokens: 0 } });
    expect(p.detectInvalidModel(makeResult(json, 1), p.parseResponse(makeResult(json, 1)))?.requestedModel).toBe('stale-model');
  });

  it('ignores a real reply that merely quotes the refusal, and any run that used tokens', () => {
    const quoted = JSON.stringify({ conversation_id: 'c', status: 'SUCCESS', response: `The log said: ${AGY_REJECTION}`, usage: { input_tokens: 0, output_tokens: 0 } });
    expect(p.detectInvalidModel(makeResult(quoted), p.parseResponse(makeResult(quoted)))).toBeNull();
    const spent = JSON.stringify({ conversation_id: 'c', status: 'SUCCESS', response: AGY_REJECTION, usage: { input_tokens: 5, output_tokens: 1 } });
    expect(p.detectInvalidModel(makeResult(spent), p.parseResponse(makeResult(spent)))).toBeNull();
  });

  it('parses `agy models` slug/display-name columns in order', () => {
    expect(p.parseModelList(`Fetching available models...\nslug\tname\n${AGY_MODELS_OUTPUT}\n`)).toEqual([
      { id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)' },
      { id: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' },
    ]);
  });
});

describe('execute_prompt -- agy model refusal is never a success', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreRegistry();
    vi.useRealTimers();
  });

  function agyMember(os: 'linux' | 'windows', overrides: Partial<Agent> = {}): Agent {
    const member = makeTestAgent({ friendlyName: `agy-refused-${os}`, llmProvider: 'agy', agyProjectId: `proj-refused-${os}`, os, ...overrides });
    addAgent(member);
    return member;
  }

  // shape 'envelope' is what agy 1.x prints with --output-format json (captured
  // live); 'text' is the plain-text form. Both arrive with the trailing
  // transcript reader's exit 0.
  function fakeMember(models: { list?: SSHExecResult | Error; accepts: string[]; shape?: 'text' | 'envelope' }) {
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (/agy models/.test(cmd)) {
        if (models.list instanceof Error) throw models.list;
        return models.list ?? makeResult(AGY_MODELS_OUTPUT);
      }
      const m = cmd.match(/--model "([^"]*)"/);
      if (m && cmd.includes('--add-dir')) {
        if (models.accepts.includes(m[1])) return makeResult(AGY_OK);
        const text = AGY_REJECTION.replace(/stale-model/g, m[1]).trimEnd();
        return makeResult(models.shape === 'envelope'
          ? JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error: text, duration_seconds: 0, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, finished_reason: 'error' })
          : text);
      }
      return makeResult('{"result":"done"}');
    });
  }

  it('retries once on the first model `agy models` lists and reports the fallback loudly (POSIX and Windows)', async () => {
    for (const os of ['linux', 'windows'] as const) {
      vi.clearAllMocks();
      const member = agyMember(os, { modelTiers: { standard: 'stale-model' } });
      fakeMember({ accepts: ['gemini-4-neon-high'], shape: os === 'linux' ? 'envelope' : 'text' });

      const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'standard' }) as any;

      expect(res.structuredContent.isError).toBeFalsy();
      expect(res.structuredContent.response).toBe('done');
      expect(res.structuredContent.resolved_model).toBe('gemini-4-neon-high');
      expect(res.structuredContent.modelFallback).toMatchObject({ requestedModel: 'stale-model', fallbackModel: 'gemini-4-neon-high' });
      expect(res.structuredContent.modelFallback.message).toContain('model_tiers');
      expect(res.text).toContain('[WARN]');
      const listCall = mockExecCommand.mock.calls.find(c => /agy models/.test(c[0]));
      expect(listCall![0]).toContain(os === 'windows' ? '$env:Path' : 'export PATH');
      const dispatches = mockExecCommand.mock.calls.filter(c => c[0].includes('--add-dir')).map(c => c[0].match(/--model "([^"]*)"/)![1]);
      expect(dispatches).toEqual(['stale-model', 'gemini-4-neon-high']);
    }
  });

  it('prices a fallback run against the budget as the model that ran, not the refused one', async () => {
    _resetBudgetState();
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    setBudget(member.id, { limit: 100, unit: 'dollars' });
    fakeMember({ accepts: ['gemini-4-neon-high'] });

    const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'standard' }) as any;

    expect(res.structuredContent.modelFallback).toBeDefined();
    // AGY_OK used 10 input + 5 output tokens at gemini-4-neon-high's rate.
    expect(estimatedSpendFor(member.id)).toBeCloseTo((10 * 0.35 + 5 * 1.05) / 1_000_000, 12);
    _resetBudgetState();
  });

  it('caps the model listing to the time left of max_total_s', async () => {
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    fakeMember({ accepts: ['gemini-4-neon-high'] });

    await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, max_total_s: 20, model: 'standard' });

    const listCall = mockExecCommand.mock.calls.find(c => /agy models/.test(c[0]));
    // 20s less the 2s cleanup reserve; the clock does not move under fake timers.
    expect(listCall![1]).toBe(18_000);
  });

  it('skips the model listing and fails with invalid_model once the time budget is spent', async () => {
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    fakeMember({ accepts: ['gemini-4-neon-high'] });
    const inner = mockExecCommand.getMockImplementation()!;
    mockExecCommand.mockImplementation(async (cmd: string, ...rest: any[]) => {
      const r = await (inner as any)(cmd, ...rest);
      if (/--model "stale-model"/.test(cmd)) vi.setSystemTime(Date.now() + 25_000);
      return r;
    });

    const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, max_total_s: 20, model: 'standard' }) as any;

    expect(res.structuredContent.reason).toBe('invalid_model');
    expect(res.text).toContain('no time budget left to retry');
    expect(mockExecCommand.mock.calls.some(c => /agy models/.test(c[0]))).toBe(false);
  });

  it('keeps modelFallback and the warning when max_total_s kills the fallback retry', async () => {
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    fakeMember({ accepts: ['gemini-4-neon-high'] });
    const inner = mockExecCommand.getMockImplementation()!;
    mockExecCommand.mockImplementation(async (cmd: string, ...rest: any[]) => {
      if (/--model "gemini-4-neon-high"/.test(cmd)) throw new Error('Command exceeded max total time of 20000ms');
      return (inner as any)(cmd, ...rest);
    });

    const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, max_total_s: 20, model: 'standard' }) as any;

    expect(res.structuredContent.reason).toBe('max_total_time');
    expect(res.structuredContent.modelFallback).toMatchObject({ requestedModel: 'stale-model', fallbackModel: 'gemini-4-neon-high' });
    expect(res.structuredContent.resolved_model).toBe('gemini-4-neon-high');
    expect(res.text).toContain('[WARN]');
  });

  it('does not claim the fallback ran when a stop prevents the fallback retry', async () => {
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    fakeMember({ accepts: ['gemini-4-neon-high'] });
    const inner = mockExecCommand.getMockImplementation()!;
    mockExecCommand.mockImplementation(async (cmd: string, ...rest: any[]) => {
      if (/agy models/.test(cmd)) runningDispatches.get(member.id)!.stopped = true;
      return (inner as any)(cmd, ...rest);
    });

    const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'standard' }) as any;

    expect(mockExecCommand.mock.calls.some(c => /--model "gemini-4-neon-high"/.test(c[0]))).toBe(false);
    expect(res.text).toContain('stopped by stop_prompt');
    expect(res.structuredContent.modelFallback).toBeUndefined();
    expect(res.structuredContent.resolved_model).toBe('stale-model');
    expect(res.structuredContent.model).toBe('stale-model');
  });

  it("reuses a member's model listing across dispatches", async () => {
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    fakeMember({ accepts: ['gemini-4-neon-high'] });

    for (let i = 0; i < 2; i++) {
      const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'standard' }) as any;
      expect(res.structuredContent.modelFallback?.fallbackModel).toBe('gemini-4-neon-high');
    }
    expect(mockExecCommand.mock.calls.filter(c => /agy models/.test(c[0]))).toHaveLength(1);
  });

  it('fails with reason invalid_model, naming the valid models, when the fallback is refused too', async () => {
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    fakeMember({ accepts: [] });

    const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'standard' }) as any;

    expect(res.structuredContent.isError).toBe(true);
    expect(res.structuredContent.reason).toBe('invalid_model');
    expect(res.structuredContent.requestedModel).toBe('stale-model');
    expect(res.structuredContent.fallbackModel).toBe('gemini-4-neon-high');
    expect(res.structuredContent.availableModels).toContain('gemini-4-neon-xhigh (Gemini 4 Neon (XHigh))');
    expect(res.structuredContent.response).toBeUndefined();
    // The fallback stamp is undone when the fallback is refused too.
    expect(res.structuredContent.modelFallback).toBeUndefined();
    expect(res.structuredContent.resolved_model).toBe('stale-model');
    expect(JSON.stringify(res)).not.toContain('[WARN]');
  });

  it('fails with reason invalid_model, without a retry, when `agy models` cannot run', async () => {
    const member = agyMember('linux', { modelTiers: { standard: 'stale-model' } });
    fakeMember({ list: new Error('agy: command not found'), accepts: ['gemini-4-neon-high'] });

    const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'standard' }) as any;

    expect(res.structuredContent.isError).toBe(true);
    expect(res.structuredContent.reason).toBe('invalid_model');
    expect(res.structuredContent.availableModels).toEqual(['Gemini 4 Neon (High)', 'Gemini 4 Neon (XHigh)']);
    expect(mockExecCommand.mock.calls.filter(c => c[0].includes('--add-dir'))).toHaveLength(1);
  });

  it('dispatches on the built-in defaults agy accepts, with no listing and no warning', async () => {
    const member = agyMember('linux');
    fakeMember({ accepts: ['gemini-4-hydrogen-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'] });

    for (const tier of ['cheap', 'standard', 'premium'] as const) {
      const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: tier }) as any;
      expect(res.structuredContent.isError).toBeFalsy();
      expect(res.structuredContent.response).toBe('done');
      expect(res.structuredContent.modelFallback).toBeUndefined();
    }
    expect(mockExecCommand.mock.calls.some(c => /agy models/.test(c[0]))).toBe(false);
  });

  it('surfaces the warning of a project re-created on a fallback model during dispatch', async () => {
    const member = agyMember('linux');
    fakeMember({ accepts: ['gemini-4-neon-high'] });
    vi.mocked(ensureAgyProject).mockResolvedValueOnce({ projectId: 'proj-refused-linux', provisioned: 'missing', modelWarning: 'project created on fallback model X' });

    const res = await executePrompt({ member_id: member.id, prompt: 'hello', resume: false, timeout_s: 5, model: 'standard' }) as any;

    expect(res.structuredContent.isError).toBeFalsy();
    expect(res.structuredContent.warnings).toEqual(['project created on fallback model X']);
    expect(res.text).toContain('[WARN] project created on fallback model X');
  });

  // On resume the transcript reader prints the conversation's PREVIOUS turn,
  // and a plain-text refusal has no JSON envelope -- so the parsed reply is
  // that old turn. The refusal must still be caught from agy's own stdout.
  it.each(['linux', 'windows'] as const)('a plain-text refusal on a resumed run, with the old turn in the transcript, falls back (%s)', async (os) => {
    {
      const nl = os === 'windows' ? '\r\n' : '\n';
      const member = agyMember(os, { modelTiers: { standard: 'stale-model' }, sessionId: 'conv-prev' });
      const oldTurn = JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'the previous turn reply', conversation_id: 'conv-prev' });
      const accepted = JSON.stringify({ conversation_id: 'conv-prev', status: 'SUCCESS', response: 'done', usage: { input_tokens: 10, output_tokens: 5 } });
      mockExecCommand.mockImplementation(async (cmd: string) => {
        if (/agy models/.test(cmd)) return makeResult(AGY_MODELS_OUTPUT);
        const m = cmd.match(/--model "([^"]*)"/);
        if (m && cmd.includes('--add-dir')) {
          if (m[1] === 'gemini-4-neon-high') return makeResult(`FLEET_PID:4242${nl}${accepted}${nl}`);
          const refusal = AGY_REJECTION.replace(/stale-model/g, m[1]).trimEnd().split('\n').join(nl);
          return makeResult(`FLEET_PID:4242${nl}${refusal}${nl}FLEET_SESSION_ID:conv-prev${nl}FLEET_TRANSCRIPT_START${nl}${oldTurn}${nl}FLEET_TRANSCRIPT_END${nl}`);
        }
        return makeResult('{"result":"done"}');
      });

      const res = await executePrompt({ member_id: member.id, prompt: 'continue', resume: true, timeout_s: 5, model: 'standard' }) as any;

      expect(res.structuredContent.isError).toBeFalsy();
      expect(res.structuredContent.response).toBe('done');
      expect(res.text).not.toContain('the previous turn reply');
      expect(res.structuredContent.modelFallback).toMatchObject({ requestedModel: 'stale-model', fallbackModel: 'gemini-4-neon-high' });
      const dispatches = mockExecCommand.mock.calls.filter(c => c[0].includes('--add-dir'));
      expect(dispatches.map(c => c[0].match(/--model "([^"]*)"/)![1])).toEqual(['stale-model', 'gemini-4-neon-high']);
      expect(dispatches[0][0]).toContain('--conversation "conv-prev"');
    }
  });
});
