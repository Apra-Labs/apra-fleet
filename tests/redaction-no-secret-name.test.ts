/**
 * A redacted secret value is replaced by the plain `[REDACTED]` marker only.
 * The marker must never carry the secret's name (or a type label), in
 * execute_command or monitor_task output.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executeCommand } from '../src/tools/execute-command.js';
import { monitorTask } from '../src/tools/monitor-task.js';
import { credentialSet, credentialDelete, registerTaskCredentials } from '../src/services/credential-store.js';
import type { SSHExecResult } from '../src/types.js';

const { mockExecCommand } = vi.hoisted(() => ({
  mockExecCommand: vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>(),
}));

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({ execCommand: mockExecCommand, testConnection: vi.fn(), close: vi.fn() }),
}));
vi.mock('../src/services/cloud/lifecycle.js', () => ({
  ensureCloudReady: (agent: unknown) => Promise.resolve(agent),
}));
vi.mock('../src/services/auth-socket.js', () => ({ collectOobApiKey: vi.fn() }));

const NAME = 'UNIQUE_NAME_MARKER_Zq81';
const SECRET = 'dummy-secret-value-4c2e9a';

describe('redaction never reveals the secret name', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });
  afterEach(() => {
    credentialDelete(NAME);
    restoreRegistry();
  });

  it('execute_command: stdout and stderr carry [REDACTED] and no name', async () => {
    credentialSet(NAME, SECRET, false, 'allow');
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: `out ${SECRET}`, stderr: `err ${SECRET}`, code: 0 });
    const result = await executeCommand({ member_id: member.id, command: `echo {{secret.${NAME}}}`, timeout_s: 5 });
    const text = resultText(result);
    const all = JSON.stringify(result);
    expect(text).toContain('[REDACTED]');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(NAME);
    expect(all).not.toMatch(/REDACTED:/);
  });

  // One secret is a prefix of the other, listed shorter-first: masking in that
  // order would leave "SUFFIXsecret" of the longer value in the output.
  const SHORT = 'tok123abc';
  const LONG = 'tok123abcSUFFIXsecret';

  it('execute_command: a secret that prefixes another does not leak the longer one', async () => {
    credentialSet('PFX_SHORT', SHORT, false, 'allow');
    credentialSet('PFX_LONG', LONG, false, 'allow');
    try {
      const member = makeTestAgent({ os: 'linux' });
      addAgent(member);
      mockExecCommand.mockResolvedValue({ stdout: `v=${LONG}`, stderr: '', code: 0 });
      const result = await executeCommand({
        member_id: member.id, command: 'echo {{secret.PFX_SHORT}} {{secret.PFX_LONG}}', timeout_s: 5,
      });
      const all = JSON.stringify(result);
      expect(all).toContain('v=[REDACTED]');
      expect(all).not.toContain('SUFFIXsecret');
    } finally {
      credentialDelete('PFX_SHORT');
      credentialDelete('PFX_LONG');
    }
  });

  it('monitor_task: a secret that prefixes another does not leak the longer one', async () => {
    registerTaskCredentials('task-prefix-secret', [
      { name: 'PFX_SHORT', plaintext: SHORT },
      { name: 'PFX_LONG', plaintext: LONG },
    ]);
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (cmd.includes('status.json')) return { stdout: '{"status":"running","retries":0}', stderr: '', code: 0 };
      if (cmd.includes('task.pid')) return { stdout: 'alive', stderr: '', code: 0 };
      if (cmd.includes('task.log')) return { stdout: `log ${LONG}`, stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const out = await monitorTask({ member_id: member.id, task_id: 'task-prefix-secret', auto_stop: false });
    expect(out).toContain('log [REDACTED]');
    expect(out).not.toContain('SUFFIXsecret');
  });

  it('monitor_task: logTail carries [REDACTED] and no name', async () => {
    credentialSet(NAME, SECRET, false, 'allow');
    registerTaskCredentials('task-redact-name', [{ name: NAME, plaintext: SECRET }]);
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (cmd.includes('status.json')) return { stdout: '{"status":"running","retries":0}', stderr: '', code: 0 };
      if (cmd.includes('task.pid')) return { stdout: 'alive', stderr: '', code: 0 };
      if (cmd.includes('task.log')) return { stdout: `log line ${SECRET}`, stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const out = await monitorTask({ member_id: member.id, task_id: 'task-redact-name', auto_stop: false });
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(NAME);
    expect(out).not.toMatch(/REDACTED:/);
  });
});
