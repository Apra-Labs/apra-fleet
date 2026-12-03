import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { credentialStoreSet } from '../src/tools/credential-store-set.js';
import * as authSocket from '../src/services/auth-socket.js';
import * as logHelpers from '../src/utils/log-helpers.js';
import { credentialResolve, credentialDelete, credentialSet } from '../src/services/credential-store.js';
import { encryptPassword } from '../src/utils/crypto.js';

const TEST_DATA_DIR = path.join(os.tmpdir(), `fleet-test-cred-set-${Date.now()}`);

vi.mock('../src/services/auth-socket.js', () => ({
  collectOobApiKey: vi.fn(),
}));

vi.mock('../src/utils/log-helpers.js', () => ({
  logLine: vi.fn(),
}));

describe('credentialStoreSet', () => {
  const originalDataDir = process.env.APRA_FLEET_DATA_DIR;

  beforeEach(() => {
    process.env.APRA_FLEET_DATA_DIR = TEST_DATA_DIR;
    if (!fs.existsSync(TEST_DATA_DIR)) {
      fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
    }
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalDataDir) {
      process.env.APRA_FLEET_DATA_DIR = originalDataDir;
    } else {
      delete process.env.APRA_FLEET_DATA_DIR;
    }
    try {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    } catch { /* best effort */ }
  });

  it('returns fallback message from collectOobApiKey', async () => {
    vi.mocked(authSocket.collectOobApiKey).mockResolvedValue({ fallback: 'Waiting for secret...' });

    const result = await credentialStoreSet({
      name: 'test_cred',
      prompt: 'Enter key:',
      persist: false,
      network_policy: 'confirm'
    });

    expect(result).toBe('Waiting for secret...');
    expect(authSocket.collectOobApiKey).toHaveBeenCalledWith('test_cred', 'credential_store_set', { prompt: 'Enter key:', validator: expect.any(Function) });
  });

  it('returns error if no password received', async () => {
    vi.mocked(authSocket.collectOobApiKey).mockResolvedValue({});

    const result = await credentialStoreSet({
      name: 'test_cred',
      prompt: 'Enter key:',
      persist: false,
      network_policy: 'confirm'
    });

    expect(result).toContain('No secret received');
  });

  it('sets credential and returns handle when password arrives', async () => {
    const encrypted = encryptPassword('secret-value');
    vi.mocked(authSocket.collectOobApiKey).mockResolvedValue({ password: encrypted });

    const result = await credentialStoreSet({
      name: 'test_cred',
      prompt: 'Enter key:',
      persist: true,
      network_policy: 'allow',
      members: 'agent1, agent2'
    });

    expect(result).toContain('test_cred stored [persistent]');

    const resolved = credentialResolve('test_cred');
    expect(resolved).not.toBeNull();
    if (resolved && 'plaintext' in resolved) {
      expect(resolved.plaintext).toBe('secret-value');
      expect(resolved.meta.allowedMembers).toEqual(['agent1', 'agent2']);
    }

    expect(logHelpers.logLine).toHaveBeenCalledWith('credential_store_set', 'name=test_cred persist=true');
    
    credentialDelete('test_cred');
  });

  it('handles TTL and "*" member scope correctly', async () => {
    const encrypted = encryptPassword('ttl-secret');
    vi.mocked(authSocket.collectOobApiKey).mockResolvedValue({ password: encrypted });

    const result = await credentialStoreSet({
      name: 'ttl_cred',
      prompt: 'Enter key:',
      persist: false,
      network_policy: 'deny',
      members: '*',
      ttl_seconds: 3600
    });

    expect(result).toContain('ttl_cred stored [session]');

    const resolved = credentialResolve('ttl_cred');
    expect(resolved).not.toBeNull();
    if (resolved && 'plaintext' in resolved) {
      expect(resolved.meta.allowedMembers).toBe('*');
      expect(resolved.meta.expiresAt).toBeDefined();
    }

    credentialDelete('ttl_cred');
  });

  it('a new name with network_policy and members omitted gets confirm and all members', async () => {
    const encrypted = encryptPassword('default-secret');
    vi.mocked(authSocket.collectOobApiKey).mockResolvedValue({ password: encrypted });

    // network_policy and members carry no zod default any more (omission means
    // "keep on re-set"); the confirm / "*" defaults apply only to a new name.
    const result = await credentialStoreSet({
      name: 'default_cred',
      prompt: 'test',
      persist: false,
    });

    expect(result).toContain('default_cred stored [session]');
    expect(result).not.toContain('Kept existing restrictions');
    const resolved = credentialResolve('default_cred');
    expect(resolved).not.toBeNull();
    if (resolved && 'meta' in resolved) {
      expect(resolved.meta.network_policy).toBe('confirm');
      expect(resolved.meta.allowedMembers).toBe('*');
    }
    credentialDelete('default_cred');
  });

  it('a spawned terminal that exits after a refused delivery returns the refusal, not cancelled', async () => {
    // Real collectOobApiKey/submitPassword with a fake terminal: the expired
    // persistent record appears during the wait (the pre-collection check has
    // already passed), the session-tier delivery is refused, then the terminal
    // exits 1 as the CLI does after printing the refusal.
    const actual = await vi.importActual<typeof import('../src/services/auth-socket.js')>('../src/services/auth-socket.js');
    const NAME = 'refused_terminal_cred';
    const PAST = new Date(Date.now() - 3600_000).toISOString();
    let ack: { ok: boolean; reason?: string } | undefined;
    vi.mocked(authSocket.collectOobApiKey).mockImplementationOnce((name, tool, opts) => actual.collectOobApiKey(name, tool, {
      ...opts,
      waitTimeoutMs: 10_000,
      launchFn: (n, _extra, onExit) => {
        setTimeout(() => {
          credentialSet(NAME, 'old-value', true, 'deny', '*', undefined, PAST);
          ack = actual.submitPassword(n, 'new-value', false);
          onExit(1);
        }, 10);
        return 'launched';
      },
    }));

    try {
      const result = await credentialStoreSet({ name: NAME, persist: false });

      expect(ack).toMatchObject({ ok: false, reason: 'refused' });
      expect(result).toMatchObject({ isError: true });
      const text = (result as { text: string }).text;
      expect(text).toContain('was NOT stored');
      expect(text).not.toContain('Password entry cancelled');
      expect(credentialResolve(NAME)).not.toHaveProperty('plaintext', 'new-value');
    } finally {
      credentialDelete(NAME);
      await actual.cleanupAuthSocket();
    }
  });

  it('registers a delivery validator that checks the tier input.persist names, not the delivered flag', async () => {
    const validators: Record<string, (persist: boolean) => string | null> = {};
    vi.mocked(authSocket.collectOobApiKey).mockImplementation(async (name: string, _tool: string, opts?: any) => {
      validators[name] = opts?.validator;
      return { fallback: 'cancelled' };
    });

    await credentialStoreSet({ name: 'val_session', prompt: 'p', persist: false });
    await credentialStoreSet({ name: 'val_persist', prompt: 'p', persist: true });
    expect(typeof validators.val_session).toBe('function');
    expect(typeof validators.val_persist).toBe('function');

    // An expired persistent record appears while the request is waiting.
    const past = new Date(Date.now() - 3600_000).toISOString();
    credentialSet('val_session', 'old', true, 'deny', '*', undefined, past);
    credentialSet('val_persist', 'old', true, 'deny', '*', undefined, past);

    // Session-tier request: refused whatever flag the delivering CLI sent.
    expect(validators.val_session(false)).toContain('was NOT stored');
    expect(validators.val_session(true)).toContain('was NOT stored');
    // Persistent-tier request: accepted even though its CLI sends persist=false.
    expect(validators.val_persist(false)).toBeNull();

    credentialDelete('val_session');
    credentialDelete('val_persist');
  });
});


