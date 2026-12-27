import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { backupAndResetRegistry, restoreRegistry, makeConfigAwareExec } from './test-helpers.js';
import { registerMember } from '../src/tools/register-member.js';
import { decryptPassword, encryptPassword } from '../src/utils/crypto.js';
import { getAllAgents } from '../src/services/registry.js';
import { credentialResolve, credentialDelete, credentialSet, findCredentialInTier } from '../src/services/credential-store.js';
import type { SSHExecResult } from '../src/types.js';

const mockExecCommand = vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>();
const mockTestConnection = vi.fn();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: mockTestConnection,
    transferFiles: async (paths: string[]) => ({ success: paths, failed: [] }),
    writeSecretFile: async () => '/home/testuser/.apra-fleet-secret',
    removeSecretFile: async () => undefined,
    close: vi.fn(),
  }),
}));

vi.mock('../src/services/statusline.js', () => ({
  writeStatusline: vi.fn(),
}));

// Agent provisioning is exercised in tests/agent-provisioner.test.ts and the
// dedicated register/update-member provisioning tests -- stub it out here so
// these unrelated OOB tests don't attempt real SFTP uploads.
vi.mock('../src/services/agent-provisioner.js', () => ({
  provisionAgents: vi.fn().mockResolvedValue({ pushed: [] }),
  remoteAgentsDir: () => '.claude/agents',
}));

const mockCollectOobPassword = vi.fn<(name: string, tool: string, opts?: any) => Promise<{ password?: string; fallback?: string; persist?: boolean }>>();
const mockCollectOobApiKey = vi.fn<(name: string, tool: string, opts?: any) => Promise<{ password?: string; fallback?: string; persist?: boolean }>>();

vi.mock('../src/services/auth-socket.js', () => ({
  collectOobPassword: (name: string, tool: string, opts?: any) => mockCollectOobPassword(name, tool, opts),
  collectOobApiKey: (name: string, tool: string, opts?: any) => mockCollectOobApiKey(name, tool, opts),
}));

// ---------------------------------------------------------------------------
// Test 3: Anonymous OOB use-and-throw
// ---------------------------------------------------------------------------

describe('register_member: anonymous OOB password (Test 3)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockImplementation(makeConfigAwareExec());
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('calls collectOobPassword when auth_type=password and no password provided', async () => {
    const encPw = encryptPassword('test-pw');
    mockCollectOobPassword.mockResolvedValueOnce({ password: encPw });

    const result = await registerMember({
      friendly_name: 'oob-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test',
      auth_type: 'password',
    });

    expect(result).toContain('✅ Member registered successfully');
    expect(mockCollectOobPassword).toHaveBeenCalledOnce();
  });

  it('passes username@host in the OOB prompt', async () => {
    const encPw = encryptPassword('test-pw');
    mockCollectOobPassword.mockResolvedValueOnce({ password: encPw });

    await registerMember({
      friendly_name: 'prompt-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test2',
      auth_type: 'password',
    });

    const opts = mockCollectOobPassword.mock.calls[0][2];
    expect(opts).toBeDefined();
    expect(opts.prompt).toContain('akhil@192.168.1.102');
  });

  it('returns fallback when OOB terminal is unavailable', async () => {
    mockCollectOobPassword.mockResolvedValueOnce({ fallback: 'No terminal available' });

    const result = await registerMember({
      friendly_name: 'fallback-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test3',
      auth_type: 'password',
    });

    expect(result).toContain('No terminal available');
    expect(result).not.toContain('✅');
  });

  it('does NOT call collectOobPassword when password is provided inline', async () => {
    const result = await registerMember({
      friendly_name: 'inline-pw',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test4',
      auth_type: 'password',
      password: 'my-password',
    });

    expect(result).toContain('✅ Member registered successfully');
    expect(mockCollectOobPassword).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Test 4: Named credential auto-create via OOB
// ---------------------------------------------------------------------------

describe('register_member: named credential auto-create (Test 4)', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockImplementation(makeConfigAwareExec());
    // Clean up any stale credentials from prior runs
    credentialDelete('MyLinPass');
    credentialDelete('PersistCred');
    credentialDelete('SessionCred');
    credentialDelete('FailCred');
  });

  afterEach(() => {
    restoreRegistry();
  });

  it('opens OOB when {{secret.NAME}} credential does not exist', async () => {
    const encPw = encryptPassword('collected-value');
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encPw, persist: false });

    const result = await registerMember({
      friendly_name: 'auto-create-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test5',
      auth_type: 'password',
      password: '{{secret.MyLinPass}}',
    });

    expect(result).toContain('✅ Member registered successfully');
    expect(mockCollectOobApiKey).toHaveBeenCalledOnce();
    expect(mockCollectOobApiKey).toHaveBeenCalledWith(
      'MyLinPass',
      'register_member',
      expect.objectContaining({ storesSecret: true, tierFromDelivery: true }),
    );
    expect(mockCollectOobApiKey.mock.calls[0][2]).not.toHaveProperty('askPersist');
    // The prompt (also the headless fallback label) asks for the SSH password, not an API key.
    const prompt = mockCollectOobApiKey.mock.calls[0][2].prompt as string;
    expect(prompt).toContain('SSH password for akhil@192.168.1.102');
    expect(prompt).not.toMatch(/API key/i);
  });

  it('a delivery that names no tier (e.g. the browser form) stores the credential persistently, policy deny', async () => {
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encryptPassword('default-value') });
    const result = await registerMember({
      friendly_name: 'default-tier-test',
      member_type: 'remote',
      host: '192.168.1.103',
      username: 'akhil',
      work_folder: '/home/testuser/git/test-default-tier',
      auth_type: 'password',
      password: '{{secret.DefaultTierCred}}',
    });
    expect(result).toContain('Member registered successfully');
    const stored = credentialResolve('DefaultTierCred') as any;
    expect(stored.meta.scope).toBe('persistent');
    expect(stored.meta.network_policy).toBe('deny');
    credentialDelete('DefaultTierCred');
  });

  it.each([['secret', 'stored'], ['secure', 'stored'], ['secret', 'typed'], ['secure', 'typed']])('a password with dollar signs is kept unchanged ({{%s.NAME}}, %s)', async (kind, from) => {
    const value = 'a$$b$&c$`d$1e$';
    if (from === 'stored') credentialSet('SessionCred', value, false, 'deny');
    else mockCollectOobApiKey.mockResolvedValueOnce({ password: encryptPassword(value), persist: false });
    await registerMember({
      friendly_name: 'dollar-test', member_type: 'remote', host: '192.168.1.104', username: 'akhil',
      work_folder: '/home/testuser/git/dollar', auth_type: 'password', password: `{{${kind}.SessionCred}}`,
    });
    const added = getAllAgents().find((a) => a.friendlyName === 'dollar-test');
    expect(decryptPassword(added!.encryptedPassword!)).toBe(value);
  });

  it('resolves an existing credential via legacy {{secure.NAME}} spelling and warns', async () => {
    credentialSet('SessionCred', 'legacy-value', false, 'deny');

    const result = await registerMember({
      friendly_name: 'legacy-secure-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test6b',
      auth_type: 'password',
      password: '{{secure.SessionCred}}',
    });

    expect(result).toContain('✅ Member registered successfully');
    expect(mockCollectOobApiKey).not.toHaveBeenCalled();
    expect(result).toContain('[deprecated]');
    expect(result).toContain('secure.SessionCred');
    expect(result).toContain('secret.SessionCred');
  });

  it('stores credential as persistent when the delivery says persist', async () => {
    const encPw = encryptPassword('persist-value');
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encPw, persist: true });

    const result = await registerMember({
      friendly_name: 'persist-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test6',
      auth_type: 'password',
      password: '{{secret.PersistCred}}',
    });

    expect(result).toContain('✅ Member registered successfully');
    const stored = credentialResolve('PersistCred');
    expect(stored).not.toBeNull();
    expect(stored).toHaveProperty('plaintext', 'persist-value');
    expect(stored).toHaveProperty('meta');
    expect((stored as any).meta.scope).toBe('persistent');
  });

  it('stores credential as session-only when the delivery says --persist:false', async () => {
    const encPw = encryptPassword('session-value');
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encPw, persist: false });

    const result = await registerMember({
      friendly_name: 'session-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test7',
      auth_type: 'password',
      password: '{{secret.SessionCred}}',
    });

    expect(result).toContain('✅ Member registered successfully');
    const stored = credentialResolve('SessionCred');
    expect(stored).not.toBeNull();
    expect(stored).toHaveProperty('plaintext', 'session-value');
    expect((stored as any).meta.scope).toBe('session');
  });

  it('returns error when OOB collection fails for missing credential', async () => {
    mockCollectOobApiKey.mockResolvedValueOnce({ fallback: 'Terminal unavailable' });

    const result = await registerMember({
      friendly_name: 'oob-fail-test',
      member_type: 'remote',
      host: '192.168.1.102',
      username: 'akhil',
      work_folder: '/home/testuser/git/test8',
      auth_type: 'password',
      password: '{{secret.FailCred}}',
    });

    expect(result).toContain('Terminal unavailable');
    expect(result).not.toContain('✅');
  });
});

// ---------------------------------------------------------------------------
// Expired-persistent race during the OOB wait
// ---------------------------------------------------------------------------

describe('register_member: OOB store vs expired persistent record', () => {
  const NAME = 'RaceCred';
  const PAST = () => new Date(Date.now() - 3600_000).toISOString();

  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockImplementation(makeConfigAwareExec());
    credentialDelete(NAME);
  });

  afterEach(() => {
    credentialDelete(NAME);
    restoreRegistry();
  });

  const input = (friendly_name: string, work_folder: string) => ({
    friendly_name,
    member_type: 'remote' as const,
    host: '192.168.1.102',
    username: 'akhil',
    work_folder,
    auth_type: 'password' as const,
    password: `{{secret.${NAME}}}`,
  });

  it('an expired secret in the password field is an MCP error with E-SECRET-EXPIRED', async () => {
    credentialSet(NAME, 'old', true, 'deny', '*', undefined, PAST());
    const result = await registerMember(input('expired-pw', '/home/testuser/git/expired-pw'));
    expect(typeof result).toBe('object');
    const r = result as { text: string; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.text.startsWith('[FAIL] E-SECRET-EXPIRED: ')).toBe(true);
    expect(r.text).toContain('Member was NOT registered.');
    expect(mockCollectOobApiKey).not.toHaveBeenCalled();
  });

  it('refuses a session-tier store when an expired persistent record appears during the OOB wait', async () => {
    // Planted INSIDE the mock: a pre-seeded record would be rejected earlier by credentialResolve.
    mockCollectOobApiKey.mockImplementationOnce(async () => {
      credentialSet(NAME, 'old-value', true, 'deny', '*', undefined, PAST());
      return { password: encryptPassword('new-value'), persist: false };
    });
    const before = getAllAgents().length;

    const result = await registerMember(input('race-session', '/home/testuser/git/race1'));

    expect(result).toContain('was NOT stored');
    expect(result).toContain('Member was NOT registered.');
    expect(findCredentialInTier(NAME, false)).toBeUndefined();
    expect(getAllAgents().length).toBe(before);
  });

  it('registers a delivery validator that refuses a session-tier value while an expired persistent record exists', async () => {
    let validator: ((persist: boolean) => string | null) | undefined;
    mockCollectOobApiKey.mockImplementationOnce(async (_name, _tool, opts) => {
      validator = opts?.validator;
      return { fallback: 'cancelled' };
    });

    await registerMember(input('validator-wiring', '/home/testuser/git/race3'));

    expect(typeof validator).toBe('function');
    expect(validator!(false)).toBeNull(); // no expired record yet
    credentialSet(NAME, 'old-value', true, 'deny', '*', undefined, PAST());
    expect(validator!(false)).toContain('was NOT stored');
    expect(validator!(true)).toBeNull();
  });

  it('a spawned terminal that exits after a refused delivery returns the refusal, not cancelled', async () => {
    // Real collectOobApiKey/submitPassword with a fake terminal: it plants the
    // expired persistent record during the wait, delivers a session-tier value
    // (refused by the validator register_member registered), then exits 1 as
    // the CLI does after printing the refusal.
    const actual = await vi.importActual<typeof import('../src/services/auth-socket.js')>('../src/services/auth-socket.js');
    let ack: { ok: boolean; reason?: string } | undefined;
    mockCollectOobApiKey.mockImplementationOnce((name, tool, opts) => actual.collectOobApiKey(name, tool, {
      ...opts,
      waitTimeoutMs: 10_000,
      launchFn: (n: string, _extra: string[] | undefined, onExit: (code: number | null) => void) => {
        setTimeout(() => {
          credentialSet(NAME, 'old-value', true, 'deny', '*', undefined, PAST());
          ack = actual.submitPassword(n, 'new-value', false);
          onExit(1);
        }, 10);
        return 'launched';
      },
    }));
    const before = getAllAgents().length;

    try {
      const result = await registerMember(input('refused-terminal', '/home/testuser/git/race4'));

      expect(ack).toMatchObject({ ok: false, reason: 'refused' });
      expect(result).toContain('was NOT stored');
      expect(result).toContain('Member was NOT registered.');
      expect(result).not.toContain('Password entry cancelled');
      expect(getAllAgents().length).toBe(before);
      expect(findCredentialInTier(NAME, false)).toBeUndefined();
      expect(credentialResolve(NAME)).not.toHaveProperty('plaintext', 'new-value');
    } finally {
      await actual.cleanupAuthSocket();
    }
  });

  it('registers and replaces the persistent record when persist=true is chosen in the same race', async () => {
    mockCollectOobApiKey.mockImplementationOnce(async () => {
      credentialSet(NAME, 'old-value', true, 'deny', '*', undefined, PAST());
      return { password: encryptPassword('new-value'), persist: true };
    });

    const result = await registerMember(input('race-persist', '/home/testuser/git/race2'));

    expect(result).toContain('Member registered successfully');
    const stored = credentialResolve(NAME);
    expect(stored).toHaveProperty('plaintext', 'new-value');
    expect((stored as any).meta.scope).toBe('persistent');
  });
});
