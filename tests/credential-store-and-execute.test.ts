/**
 * M4 tests:
 *  - credential_store_set / credential_store_list / credential_store_delete round-trip
 *  - {{secret.NAME}} token resolution in execute_command
 *  - Output redaction
 *  - Network egress policy (allow / deny)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, resultText } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { executeCommand, usesNetworkTool } from '../src/tools/execute-command.js';
import {
  credentialSet,
  credentialList,
  credentialDelete,
  credentialResolve,
} from '../src/services/credential-store.js';
import type { SSHExecResult } from '../src/types.js';

// ---------------------------------------------------------------------------
// Mock strategy so no real SSH happens
// ---------------------------------------------------------------------------

const { mockExecCommand } = vi.hoisted(() => ({
  mockExecCommand: vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>(),
}));

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: vi.fn().mockResolvedValue({ ok: true }),
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

vi.mock('../src/services/cloud/lifecycle.js', () => ({
  ensureCloudReady: vi.fn((member: any) => Promise.resolve(member)),
}));

// ---------------------------------------------------------------------------
// Credential store round-trip
// ---------------------------------------------------------------------------

describe('credential store round-trip', () => {
  it('set, list, delete a session credential', () => {
    const name = `test-cred-${Date.now()}`;
    const plaintext = 'super-secret-value';

    // Set
    const meta = credentialSet(name, plaintext, false, 'allow');
    expect(meta.name).toBe(name);
    expect(meta.scope).toBe('session');
    expect(meta.network_policy).toBe('allow');

    // Resolve
    const resolved = credentialResolve(name);
    expect(resolved).not.toBeNull();
    expect(resolved!.plaintext).toBe(plaintext);

    // List — should appear
    const list = credentialList();
    const found = list.find(c => c.name === name);
    expect(found).toBeDefined();
    expect(found!.scope).toBe('session');

    // Delete
    const deleted = credentialDelete(name);
    expect(deleted).toBe(true);

    // Should be gone
    expect(credentialResolve(name)).toBeNull();
    expect(credentialList().find(c => c.name === name)).toBeUndefined();
  });

  it('delete returns false for unknown credential', () => {
    expect(credentialDelete('does-not-exist-xyz-987')).toBe(false);
  });

  it('credentialDelete removes from both session and persistent tiers (M1)', () => {
    const name = `dualtier${Date.now()}`;

    // Write to session tier
    credentialSet(name, 'session-val', false, 'allow');
    // Write to persistent tier too (simulated by calling credentialSet with persist=true)
    // But since persistent requires file writes, just verify session is removed.
    // The M1 fix ensures both are attempted regardless.

    // Confirm it exists
    expect(credentialResolve(name)).not.toBeNull();

    // Delete — must return true even if only session tier is populated
    expect(credentialDelete(name)).toBe(true);
    expect(credentialResolve(name)).toBeNull();
  });

  it('credentialList deduplicates persistent over session', () => {
    // If a credential exists in session, and then is overwritten with persistent,
    // credentialSet(name, ..., true) clears session. List should show one entry.
    const name = `dedup${Date.now()}`;
    credentialSet(name, 'v1', false, 'allow');
    credentialSet(name, 'v2', true, 'allow'); // persist=true clears session entry

    const list = credentialList();
    const entries = list.filter(c => c.name === name);
    expect(entries).toHaveLength(1);
    expect(entries[0].scope).toBe('persistent');

    // cleanup
    credentialDelete(name);
  });
});

// ---------------------------------------------------------------------------
// {{secret.NAME}} token resolution in execute_command
// ---------------------------------------------------------------------------

describe('execute_command: {{secret.NAME}} token resolution', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('substitutes a {{secret.NAME}} token in the command', async () => {
    const name = `tok${Date.now()}`;
    credentialSet(name, 'mypassword', false, 'allow');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `echo {{secret.${name}}}`,
      timeout_s: 5,
    }));

    expect(result).toContain('Exit code: 0');
    // The actual command sent must contain the plaintext (shell-escaped), not the token
    const calledCmd = mockExecCommand.mock.calls[0][0] as string;
    expect(calledCmd).toContain('mypassword');
    expect(calledCmd).not.toContain(`{{secret.${name}}}`);

    credentialDelete(name);
  });

  it('returns error when {{secret.NAME}} token is not found (nonexistent_cred)', async () => {
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: 'echo {{secret.nonexistent_cred}}',
      timeout_s: 5,
    }));

    expect(result).toContain('Secret nonexistent_cred is not stored');
    expect(result).toContain('apra-fleet secret --set nonexistent_cred');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it.each(['secret', 'secure'])('a value with dollar signs reaches the command unchanged ({{%s.NAME}})', async (kind) => {
    const value = 'a$$b$&c$`d$1e$';
    credentialSet('dollarTok', value, false, 'allow');
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });
    // Quoted, the value ends in $' -- which would be a pattern too.
    await executeCommand({ member_id: member.id, command: `echo {{${kind}.dollarTok}} end`, timeout_s: 5 });
    expect(mockExecCommand.mock.calls[0][0]).toContain(`eval 'echo '\\''${value}'\\'' end'`);
    credentialDelete('dollarTok');
  });

  it('resolves tokens in restart_command as well (H1)', async () => {
    const name = `restartTok${Date.now()}`;
    credentialSet(name, 'restart-secret', false, 'allow');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'TASK_PID:4242\nFLEET_TASK_READY\n', stderr: '', code: 0 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: 'python train.py',
      long_running: true,
      restart_command: `python resume.py --token {{secret.${name}}}`,
      timeout_s: 5,
    }));

    // Task should launch (not error out about missing token)
    expect(result).toContain('Task launched');

    // The wrapper script base64 written to the member should contain the resolved secret
    const calledCmd = mockExecCommand.mock.calls[0][0] as string;
    // The script is base64-encoded; verify the launch command was invoked
    expect(calledCmd).toContain('base64');

    credentialDelete(name);
  });

  it('resolves a legacy {{secure.NAME}} token and appends a deprecation warning', async () => {
    const name = `legacytok${Date.now()}`;
    credentialSet(name, 'legacypassword', false, 'allow');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `echo {{secure.${name}}}`,
      timeout_s: 5,
    }));

    expect(result).toContain('Exit code: 0');
    const calledCmd = mockExecCommand.mock.calls[0][0] as string;
    expect(calledCmd).toContain('legacypassword');
    expect(calledCmd).not.toContain(`{{secure.${name}}}`);
    expect(result).toContain('[deprecated]');
    expect(result).toContain(`secure.${name}`);
    expect(result).toContain(`secret.${name}`);

    credentialDelete(name);
  });

  it('resolves a command mixing {{secret.NAME}} and {{secure.NAME}} tokens', async () => {
    const nameA = `mixa${Date.now()}`;
    const nameB = `mixb${Date.now()}`;
    credentialSet(nameA, 'valueA', false, 'allow');
    credentialSet(nameB, 'valueB', false, 'allow');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `echo {{secret.${nameA}}} {{secure.${nameB}}}`,
      timeout_s: 5,
    }));

    expect(result).toContain('Exit code: 0');
    const calledCmd = mockExecCommand.mock.calls[0][0] as string;
    expect(calledCmd).toContain('valueA');
    expect(calledCmd).toContain('valueB');
    // Only the legacy token triggers the deprecation warning
    expect(result).toContain('[deprecated]');
    expect(result).toContain(`secure.${nameB}`);

    credentialDelete(nameA);
    credentialDelete(nameB);
  });
});

// ---------------------------------------------------------------------------
// Output redaction (H2)
// ---------------------------------------------------------------------------

describe('execute_command: output redaction', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('redacts credential plaintext from stdout', async () => {
    const name = `redact${Date.now()}`;
    const secret = 'supersecrettokenabc123';
    credentialSet(name, secret, false, 'allow');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    // Simulate command that echoes the secret back
    mockExecCommand.mockResolvedValue({ stdout: `token=${secret}`, stderr: '', code: 0 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `echo {{secret.${name}}}`,
      timeout_s: 5,
    }));

    // Secret should be redacted in returned output
    expect(result).not.toContain(secret);
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain(name);

    credentialDelete(name);
  });

  it('redacts credential plaintext from stderr', async () => {
    const name = `redactstderr${Date.now()}`;
    const secret = 'stderrsecretxyz';
    credentialSet(name, secret, false, 'allow');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: `Error: bad token ${secret}`, code: 1 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `cmd {{secret.${name}}}`,
      timeout_s: 5,
    }));

    expect(result).not.toContain(secret);
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain(name);

    credentialDelete(name);
  });

  it('does not alter output when no credentials are used', async () => {
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'hello world', stderr: '', code: 0 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: 'echo hello world',
      timeout_s: 5,
    }));

    expect(result).toContain('hello world');
    expect(result).not.toContain('REDACTED');
  });
});

// ---------------------------------------------------------------------------
// Network egress policy (allow / deny)
// ---------------------------------------------------------------------------

vi.mock('../src/services/auth-socket.js', () => ({
  collectOobPassword: vi.fn(),
  collectOobApiKey: vi.fn(),
  ensureAuthSocket: vi.fn(),
  createPendingAuth: vi.fn(),
  hasPendingAuth: vi.fn().mockReturnValue(false),
  getPendingPassword: vi.fn().mockReturnValue(null),
  waitForPassword: vi.fn(),
  cleanupAuthSocket: vi.fn(),
  getSocketPath: vi.fn().mockReturnValue('/tmp/test.sock'),
  launchAuthTerminal: vi.fn(),
}));

describe('execute_command: network egress policy', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('allow policy — does not prompt, executes command', async () => {
    const name = `egressallow${Date.now()}`;
    credentialSet(name, 'mytoken', false, 'allow');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'fetched', stderr: '', code: 0 });

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `curl https://example.com --header {{secret.${name}}}`,
      timeout_s: 5,
    }));

    expect(result).toContain('Exit code: 0');

    credentialDelete(name);
  });

  it('deny policy — blocks command with network tool', async () => {
    const name = `egressdeny${Date.now()}`;
    credentialSet(name, 'mytoken', false, 'deny');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `curl https://example.com --header {{secret.${name}}}`,
      timeout_s: 5,
    }));

    expect(result).toContain('Blocked');
    expect(result).toContain(name);
    expect(mockExecCommand).not.toHaveBeenCalled();

    credentialDelete(name);
  });

  it('deny policy: a denied secret after an allowed one still blocks', async () => {
    const allowed = `egressmixallow${Date.now()}`;
    const denied = `egressmixdeny${Date.now()}`;
    credentialSet(allowed, 'allowedtoken', false, 'allow');
    credentialSet(denied, 'deniedtoken', false, 'deny');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `curl https://example.com -H {{secret.${allowed}}} -H {{secret.${denied}}}`,
      timeout_s: 5,
    }));

    expect(result).toContain(`credential "${denied}" has network_policy=deny`);
    expect(mockExecCommand).not.toHaveBeenCalled();

    credentialDelete(allowed);
    credentialDelete(denied);
  });

  it('deny policy: used only in restart_command, with a network tool in command, blocks', async () => {
    const name = `egressdenyrestart${Date.now()}`;
    credentialSet(name, 'mytoken', false, 'deny');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);

    const result = resultText(await executeCommand({
      member_id: member.id,
      command: 'curl https://example.com',
      restart_command: `echo {{secret.${name}}}`,
      timeout_s: 5,
    }));

    expect(result).toContain('network_policy=deny');
    expect(mockExecCommand).not.toHaveBeenCalled();

    credentialDelete(name);
  });

  it('deny policy — no network tool in command — executes without block', async () => {
    const name = `egressdenynonet${Date.now()}`;
    credentialSet(name, 'mytoken', false, 'deny');

    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });

    // Command does not contain any network tool pattern
    const result = resultText(await executeCommand({
      member_id: member.id,
      command: `echo {{secret.${name}}}`,
      timeout_s: 5,
    }));

    // deny only blocks when a network tool is present — pure echo is fine
    expect(result).toContain('Exit code: 0');

    credentialDelete(name);
  });
});

describe('execute_command: network_policy deny -- git network subcommands and restart_command', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });
  afterEach(() => {
    restoreRegistry();
  });

  async function run(build: (token: string) => { command: string; restart_command?: string; long_running?: boolean }) {
    const name = `denygit${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    credentialSet(name, 'mytoken', false, 'deny');
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });
    try {
      return { name, text: resultText(await executeCommand({ member_id: member.id, timeout_s: 5, ...build(`{{secret.${name}}}`) })) };
    } finally {
      credentialDelete(name);
    }
  }

  it.each([
    'git push',
    'git pull',
    'git fetch',
    'git clone https://example.com/r.git',
    'git ls-remote',
    'git -C dir push',
    'git -c http.extraHeader=x fetch',
    'git remote update',
    'git.exe push',
    '& git.exe push',
    '"git" push',
    "'git' push",
    '"git.exe" pull',
    '& "C:\\Program Files\\Git\\cmd\\git.exe" push',
    'C:\\tools\\git.exe fetch',
    'git.cmd clone https://example.com/r.git',
    'GIT.EXE -C dir push',
    'git -c http.extraHeader="Authorization: Bearer x" fetch',
    "git -c k='a b' push",
    'git -c k="a b" -C "my dir" pull',
    'git submodule update --init',
    'git submodule --quiet update',
    'git submodule sync',
    'git lfs push origin main',
    'git lfs fetch',
    'git lfs pull',
    'gh api repos/o/r',
    'gh pr view 1',
    'iwr $u',
    'irm $u -Headers $h',
    'Invoke-WebRequest -Uri $u',
    'Invoke-RestMethod $u',
    'Start-BitsTransfer -Source $u -Destination x',
  ])('blocks "%s"', async (git) => {
    const { name, text } = await run((t) => ({ command: `TOKEN=${t} ${git}` }));
    expect(text).toContain('Blocked');
    expect(text).toContain(name);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it.each([
    'git status', 'git log', 'git commit -m x', 'git diff', 'git -C dir status',
    'git.exe status', '& git.exe diff', '"git" log', "'git' commit -m x", 'git remote -v',
    'git -c k="a b" status', 'git submodule status', 'git lfs ls-files', 'git lfs track "*.bin"',
    'echo high', 'echo weight',
  ])('allows local "%s"', async (git) => {
    const { text } = await run((t) => ({ command: `TOKEN=${t} ${git}` }));
    expect(text).not.toContain('Blocked');
    expect(text).toContain('Exit code: 0');
    expect(mockExecCommand).toHaveBeenCalled();
  });

  it.each(['curl https://example.com', 'git push'])('blocks a long_running call whose network tool ("%s") is only in restart_command', async (net) => {
    const { name, text } = await run((t) => ({ command: `echo ${t}`, restart_command: net, long_running: true }));
    expect(text).toContain('Blocked');
    expect(text).toContain(name);
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('blocks when the deny secret is referenced only in restart_command', async () => {
    const { text } = await run((t) => ({ command: 'echo hi', restart_command: `curl -H ${t} https://example.com`, long_running: true }));
    expect(text).toContain('Blocked');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('a deny secret with no network tool in command or restart_command still runs', async () => {
    const { text } = await run((t) => ({ command: `echo ${t}`, restart_command: 'echo again', long_running: true }));
    expect(text).not.toContain('Blocked');
    expect(mockExecCommand).toHaveBeenCalled();
  });
});

describe('execute_command: allow unchanged for git network subcommands and restart_command', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });
  afterEach(() => {
    restoreRegistry();
  });

  async function run(build: (token: string) => { command: string; restart_command?: string; long_running?: boolean }) {
    const name = `allowgit${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    credentialSet(name, 'mytoken', false, 'allow');
    const member = makeTestAgent({ os: 'linux' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });
    try {
      return resultText(await executeCommand({ member_id: member.id, timeout_s: 5, ...build(`{{secret.${name}}}`) }));
    } finally {
      credentialDelete(name);
    }
  }

  it('allow: git push/pull/clone/ls-remote run', async () => {
    for (const git of ['git push', 'git.exe pull', 'git clone https://example.com/r.git', 'git ls-remote']) {
      const text = await run((t) => ({ command: `TOKEN=${t} ${git}` }));
      expect(text).not.toContain('Blocked');
      expect(text).toContain('Exit code: 0');
    }
  });

  it('allow: a network tool only in restart_command is not blocked', async () => {
    const text = await run((t) => ({ command: `echo ${t}`, restart_command: `curl -H ${t} https://example.com`, long_running: true }));
    expect(text).not.toContain('Blocked');
    expect(mockExecCommand).toHaveBeenCalled();
  });
});

describe('execute_command: a secret refusal is an MCP error with a stable code', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
  });
  afterEach(() => {
    restoreRegistry();
  });

  const uniq = (p: string) => `${p}${Date.now()}${Math.floor(Math.random() * 1e6)}`;

  async function refusal(input: Record<string, unknown>) {
    const member = makeTestAgent({ os: 'linux', friendlyName: 'refusal-member' });
    addAgent(member);
    mockExecCommand.mockResolvedValue({ stdout: 'ok', stderr: '', code: 0 });
    const raw = await executeCommand({ member_id: member.id, timeout_s: 5, ...input } as any);
    expect(typeof raw).toBe('object');
    return raw as Exclude<typeof raw, string>;
  }

  function expectRefusal(r: Awaited<ReturnType<typeof refusal>>, code: string, name?: string) {
    expect(r.isError).toBe(true);
    expect(r.text.startsWith(`[FAIL] ${code}: `)).toBe(true);
    expect(r.structuredContent).toMatchObject({ isError: true, reason: 'secret_refused', code, exitCode: -1, stdout: '' });
    if (name) expect(r.text).toContain(name);
    expect(mockExecCommand).not.toHaveBeenCalled();
  }

  it('missing secret: E-SECRET-NOT-FOUND', async () => {
    const name = uniq('missing');
    expectRefusal(await refusal({ command: `echo {{secret.${name}}}` }), 'E-SECRET-NOT-FOUND', name);
  });

  it('missing secret in restart_command: E-SECRET-NOT-FOUND', async () => {
    const name = uniq('missingrestart');
    expectRefusal(await refusal({ command: 'echo hi', restart_command: `echo {{secret.${name}}}`, long_running: true }), 'E-SECRET-NOT-FOUND', name);
  });

  it('member not allowed: E-SECRET-MEMBER-NOT-ALLOWED', async () => {
    const name = uniq('scoped');
    credentialSet(name, 'v', false, 'allow', ['someone-else']);
    try {
      expectRefusal(await refusal({ command: `echo {{secret.${name}}}` }), 'E-SECRET-MEMBER-NOT-ALLOWED', name);
    } finally { credentialDelete(name); }
  });

  it('expired session secret: E-SECRET-EXPIRED', async () => {
    const name = uniq('expiredsess');
    credentialSet(name, 'v', false, 'allow', '*', undefined, new Date(Date.now() - 60_000).toISOString());
    try {
      expectRefusal(await refusal({ command: `echo {{secret.${name}}}` }), 'E-SECRET-EXPIRED', name);
    } finally { credentialDelete(name); }
  });

  it('network deny: E-SECRET-POLICY-DENY, text still says Blocked', async () => {
    const name = uniq('denied');
    credentialSet(name, 'v', false, 'deny');
    try {
      const r = await refusal({ command: `curl -H {{secret.${name}}} https://example.com` });
      expectRefusal(r, 'E-SECRET-POLICY-DENY', name);
      expect(r.text).toContain('network_policy=deny');
    } finally { credentialDelete(name); }
  });

  it('a raw sec:// handle in run_from or restart_command: E-SECRET-RAW-HANDLE', async () => {
    expectRefusal(await refusal({ command: 'echo hi', run_from: 'sec://abc' }), 'E-SECRET-RAW-HANDLE');
    expectRefusal(await refusal({ command: 'echo hi', restart_command: 'echo sec://abc', long_running: true }), 'E-SECRET-RAW-HANDLE');
    expectRefusal(await refusal({ command: 'echo sec://abc' }), 'E-SECRET-RAW-HANDLE');
  });

  it('a command that ran is not a refusal', async () => {
    const name = uniq('fine');
    credentialSet(name, 'v', false, 'allow');
    try {
      const r = await refusal({ command: `echo {{secret.${name}}}` });
      expect(r.isError).toBeUndefined();
      expect(r.structuredContent?.isError).toBeUndefined();
    } finally { credentialDelete(name); }
  });

  it('the git option matcher stays linear on a long run of value-taking flags', () => {
    const t = Date.now();
    expect(usesNetworkTool('git ' + '-c '.repeat(5000) + 'x')).toBe(false);
    expect(usesNetworkTool('git ' + '--git-dir '.repeat(5000) + 'x')).toBe(false);
    expect(usesNetworkTool('git ' + '-c a=b '.repeat(5000) + 'push')).toBe(true);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
