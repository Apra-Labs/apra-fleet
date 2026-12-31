/** The member's stored auth env vars are in the environment of what it runs:
 *  no tool may return or log their values. All keys here are made up. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SSHExecResult } from '../src/types.js';

const { strategy, logged } = vi.hoisted(() => ({
  logged: [] as string[],
  strategy: {
    execCommand: vi.fn(), writeSecretFile: vi.fn(async () => '/tmp/staged'), removeSecretFile: vi.fn(async () => {}),
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1 })), transferFiles: vi.fn(async () => ({ success: [], failed: [] })), close: vi.fn(),
  },
}));
vi.mock('../src/services/strategy.js', () => ({ getStrategy: () => strategy }));
vi.mock('../src/utils/log-helpers.js', async (original) => {
  const real = await original<typeof import('../src/utils/log-helpers.js')>();
  const keep = (...args: unknown[]) => { logged.push(args.filter((a) => typeof a === 'string').join(' ')); };
  return { ...real, logLine: keep, logWarn: keep, logError: keep };
});
vi.mock('../src/services/agent-provisioner.js', () => ({ provisionAgents: async () => ({ pushed: [] }), remoteAgentsDir: () => '.claude/agents/pm' }));

import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { encryptPassword } from '../src/utils/crypto.js';
import { storedEnvSecrets } from '../src/utils/auth-env.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { executePrompt } from '../src/tools/execute-prompt.js';
import { monitorTask } from '../src/tools/monitor-task.js';
import { maskStoredEnv } from '../src/services/member-secret-env.js';
import { provisionAgyProject } from '../src/services/agy-project.js';

const KEY = 'sk-ant-api03-Kq7Zp2xVb9Lm4Rt8Wn3Yc6Hd1Js5Gf0';
const PIECE = KEY.slice(20);
const M = '[REDACTED]';
const stored = (vars: Record<string, string>) => Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, encryptPassword(v)]));
const answer = (over: Partial<SSHExecResult>) => strategy.execCommand.mockImplementation(async () => ({ stdout: '', stderr: '', code: 0, ...over }));

beforeEach(() => { backupAndResetRegistry(); vi.clearAllMocks(); logged.length = 0; });
afterEach(restoreRegistry);
const member = (over = {}) => {
  const m = makeTestAgent({ encryptedEnvVars: stored({ ANTHROPIC_API_KEY: KEY }), ...over });
  addAgent(m);
  return m;
};
const clean = (r: unknown) => {
  const all = JSON.stringify(r) + logged.join('\n');
  expect(all).toContain(M);
  expect(all).not.toContain(PIECE);
};

describe('the values of stored auth env vars', () => {
  it('count as secrets, other stored settings do not', () => {
    const secrets = storedEnvSecrets(member({ encryptedEnvVars: stored({
      ANTHROPIC_API_KEY: KEY, HTTPS_PROXY: 'http://me:Zx9mQ4tW7@proxy:8080', NO_PROXY: 'localhost,.corp.example', HTTP_PROXY: 'http://proxy:8080',
      CLAUDE_CONFIG_DIR: '/home/me/.claude-work', ANTHROPIC_BASE_URL: 'https://relay.example/', AWS_REGION: 'us-east-1', CLAUDE_CODE_USE_BEDROCK: '1',
      ALL_PROXY: 'proxy.corp.example:3128', AWS_PROFILE: 'my-profile', NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem', ANTHROPIC_MODEL: 'some-model-name', SECRET_MODEL: 'Zx9mQ4tW7rT2',
    }) }));
    expect(secrets).toEqual([KEY, 'http://me:Zx9mQ4tW7@proxy:8080', 'Zx9mQ4tW7rT2']);
    expect(storedEnvSecrets(member({ encryptedEnvVars: { ANTHROPIC_API_KEY: 'not encrypted' } }))).toEqual([]);
  });

  it('execute_command masks them in both streams and the log', async () => {
    answer({ stdout: `KEY=${KEY}\n`, stderr: `bad key ${KEY}\n` });
    const r = await executeCommand({ member_id: member().id, command: 'echo "KEY=$ANTHROPIC_API_KEY"', timeout_s: 5 } as never);
    clean(r);
    expect(resultText(r)).toContain(`KEY=${M}`);
    expect((r as any).structuredContent).toMatchObject({ stdout: `KEY=${M}\n`, stderr: `bad key ${M}\n` });
    expect(logged.join('\n')).toContain(`KEY=${M}`);
  });

  it('execute_command masks a piece in a shell error, and an error it throws', async () => {
    const m = member();
    answer({ stdout: `bash: line 1: ${PIECE}: command not found\n` });
    clean(await executeCommand({ member_id: m.id, command: 'x 2>&1 | tail', timeout_s: 5 } as never));
    strategy.execCommand.mockRejectedValue(new Error(`relay said ${KEY}`));
    clean(await executeCommand({ member_id: m.id, command: 'x', timeout_s: 5 } as never));
  });

  it('a failed long_running launch and monitor_task mask them', async () => {
    const m = member();
    answer({ stderr: `cannot start ${KEY}`, code: 1 });
    clean(await executeCommand({ member_id: m.id, command: 'x', long_running: true, timeout_s: 5 } as never));
    logged.length = 0;
    strategy.execCommand.mockImplementation(async (c: string) => ({
      stdout: c.includes('task.log') ? `KEY=${KEY}` : c.includes('status.json') ? '{"status":"completed","exitCode":0}' : 'dead', stderr: '', code: 0,
    }));
    clean(await monitorTask({ member_id: m.id, task_id: 'task-abc123', auto_stop: false } as never));
  });

  it('execute_prompt masks them in an answer, a failure and an error', async () => {
    const m = member();
    const prompt = () => executePrompt({ member_id: m.id, prompt: 'hi', resume: false, timeout_s: 5 } as never);
    const claude = (reply: SSHExecResult) => strategy.execCommand.mockImplementation(async (c: string) => (/--session-id/.test(c) ? reply : { stdout: '', stderr: '', code: 0 }));
    claude({ stdout: JSON.stringify({ type: 'result', result: `the key is ${KEY}`, session_id: 's' }), stderr: '', code: 0 });
    const r = await prompt();
    clean(r);
    expect(resultText(r)).toContain(`the key is ${M}`);
    claude({ stdout: '', stderr: `weird failure with ${KEY}`, code: 1 });
    clean(await prompt());
    strategy.execCommand.mockImplementation(async (c: string) => { if (/--session-id/.test(c)) throw new Error(`lost ${KEY}`); return { stdout: '', stderr: '', code: 0 }; });
    clean(await prompt());
  });

  it('keeps the error object, also one with a read-only message', async () => {
    const m = member();
    const error = new DOMException(`lost ${KEY}`, 'AbortError');
    await expect(maskStoredEnv(m, () => Promise.reject(error))).rejects.toBe(error);
    expect(error.message).toBe(`lost ${M}`);
    await expect(maskStoredEnv(m, () => Promise.reject(Object.freeze(new Error(`lost ${KEY}`))))).rejects.toThrow(`lost ${M}`);
  });

  it('a failed agy project masks them', async () => {
    const m = member({ llmProvider: 'agy', encryptedEnvVars: stored({ ANTIGRAVITY_API_KEY: KEY }) });
    answer({ stderr: `agy: bad key ${KEY}`, code: 1 });
    const err = await provisionAgyProject(m, strategy.execCommand).catch((e: Error) => e.message);
    clean(err);
  });
});
