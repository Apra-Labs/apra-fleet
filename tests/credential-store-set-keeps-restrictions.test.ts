/**
 * credential_store_set re-set rule: omitted network_policy / members / expiry
 * keep the existing record's values in the same tier, explicit fields win,
 * an already-passed expiry is dropped and reported, and a new name gets
 * allow and all members. Uses the real credential store in an isolated
 * data dir; only the out-of-band collection is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../src/services/auth-socket.js', () => ({
  collectOobApiKey: vi.fn(),
}));
vi.mock('../src/utils/log-helpers.js', () => ({
  logLine: vi.fn(),
}));

import { credentialStoreSet, credentialStoreSetSchema } from '../src/tools/credential-store-set.js';
import { credentialStoreUpdate } from '../src/tools/credential-store-update.js';
import * as authSocket from '../src/services/auth-socket.js';
import { credentialSet, credentialDelete, credentialResolve, credentialSetValue, findCredentialInTier } from '../src/services/credential-store.js';
import { encryptPassword } from '../src/utils/crypto.js';

const NAME = 'reset_keep_tok';

describe('credential_store_set re-set keeps omitted restrictions', () => {
  let dir: string;
  const origDir = process.env.APRA_FLEET_DATA_DIR;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-cred-set-keep-'));
    process.env.APRA_FLEET_DATA_DIR = dir;
    vi.mocked(authSocket.collectOobApiKey).mockReset();
    vi.mocked(authSocket.collectOobApiKey).mockResolvedValue({ password: encryptPassword('new-value') });
  });

  afterEach(() => {
    credentialDelete(NAME); // clears the in-memory session tier too
    if (origDir) process.env.APRA_FLEET_DATA_DIR = origDir; else delete process.env.APRA_FLEET_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps deny, members and a future expiry when only name/prompt/persist are passed', async () => {
    const before = credentialSet(NAME, 'old-value', true, 'deny', ['a'], 3600);
    expect(before.expiresAt).toBeDefined();

    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: true });

    const rec = findCredentialInTier(NAME, true);
    expect(rec?.network_policy).toBe('deny');
    expect(rec?.allowedMembers).toEqual(['a']);
    expect(rec?.expiresAt).toBe(before.expiresAt);
    expect(out).toContain(`${NAME} stored [persistent]`);
    expect(out).toContain('Kept existing restrictions: policy=deny, members=a');
  });

  it('an explicit network_policy wins while members and expiry are kept', async () => {
    const before = credentialSet(NAME, 'old-value', true, 'deny', ['a'], 3600);

    await credentialStoreSet({ name: NAME, prompt: 'p', persist: true, network_policy: 'allow' });

    const rec = findCredentialInTier(NAME, true);
    expect(rec?.network_policy).toBe('allow');
    expect(rec?.allowedMembers).toEqual(['a']);
    expect(rec?.expiresAt).toBe(before.expiresAt);
  });

  it('keeps policy and members but drops an already-passed expiry and says so', async () => {
    const before = credentialSet(NAME, 'old-value', true, 'deny', ['a', 'b'], -60);

    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: true });

    const rec = findCredentialInTier(NAME, true);
    expect(rec?.network_policy).toBe('deny');
    expect(rec?.allowedMembers).toEqual(['a', 'b']);
    expect(rec?.expiresAt).toBeUndefined();
    expect(out).toContain(`old expiry (${before.expiresAt}) had already passed`);
  });

  it('a new name with no overrides gets allow and all members, no expiry', async () => {
    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: true });

    const rec = findCredentialInTier(NAME, true);
    expect(rec?.network_policy).toBe('allow');
    expect(rec?.allowedMembers).toBe('*');
    expect(rec?.expiresAt).toBeUndefined();
    expect(out).not.toContain('Kept existing restrictions');
  });

  it('a session-tier re-set keeps the session entry restrictions', async () => {
    const before = credentialSet(NAME, 'old-value', false, 'deny', ['s1'], 3600);

    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: false });

    const rec = findCredentialInTier(NAME, false);
    expect(rec?.scope).toBe('session');
    expect(rec?.network_policy).toBe('deny');
    expect(rec?.allowedMembers).toEqual(['s1']);
    expect(rec?.expiresAt).toBe(before.expiresAt);
    expect(out).toContain(`${NAME} stored [session]`);
    expect(out).toContain('Kept existing restrictions');
  });

  it('the schema injects no network_policy or members default', () => {
    const parsed = credentialStoreSetSchema.parse({ name: NAME, prompt: 'p' });
    expect(parsed.network_policy).toBeUndefined();
    expect(parsed.members).toBeUndefined();
  });
});

describe('session-tier set over an expired persistent record', () => {
  let dir: string;
  const origDir = process.env.APRA_FLEET_DATA_DIR;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-cred-set-xtier-'));
    process.env.APRA_FLEET_DATA_DIR = dir;
    vi.mocked(authSocket.collectOobApiKey).mockReset();
    vi.mocked(authSocket.collectOobApiKey).mockResolvedValue({ password: encryptPassword('new-value') });
  });

  afterEach(() => {
    credentialDelete(NAME);
    if (origDir) process.env.APRA_FLEET_DATA_DIR = origDir; else delete process.env.APRA_FLEET_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('credential_store_set with persist false is refused before collecting a value, and writes nothing', async () => {
    const before = credentialSet(NAME, 'old-value', true, 'deny', ['a'], -60);

    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: false });

    expect(typeof out).toBe('object');
    const res = out as { text: string; isError: boolean };
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain('stored [');
    expect(res.text).toContain('NOT stored');
    expect(res.text).toContain('persistent tier');
    expect(res.text).toContain('persist=true');
    expect(res.text).toContain(`apra-fleet secret --set ${NAME} --persist`);
    expect(res.text).toContain(`apra-fleet secret --delete ${NAME}`);
    expect(authSocket.collectOobApiKey).not.toHaveBeenCalled();
    expect(findCredentialInTier(NAME, false)).toBeUndefined();
    const rec = findCredentialInTier(NAME, true);
    expect(rec?.network_policy).toBe('deny');
    expect(rec?.allowedMembers).toEqual(['a']);
    expect(rec?.expiresAt).toBe(before.expiresAt);
  });

  it('the shared helper throws on a session set and writes nothing', () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a'], -60);
    expect(() => credentialSetValue(NAME, 'v', { persist: false }))
      .toThrow(/persistent tier holds an expired record/);
    expect(findCredentialInTier(NAME, false)).toBeUndefined();
  });

  it('persist=true over the expired record still works and keeps policy and members', async () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a'], -60);
    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: true });
    expect(out).toContain(`${NAME} stored [persistent]`);
    expect(credentialResolve(NAME, 'a')).toMatchObject({ plaintext: 'new-value' });
    expect('denied' in credentialResolve(NAME, 'b')!).toBe(true);
  });

  it('persist omitted over the expired record stores it persistently, keeping policy and members', async () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a'], -60);
    const out = await credentialStoreSet({ name: NAME, prompt: 'p' });
    expect(out).toContain(`${NAME} stored [persistent]`);
    expect(credentialResolve(NAME, 'a')).toMatchObject({ plaintext: 'new-value' });
  });

  it('a session set over an unexpired persistent record is refused too: that record would hide it', async () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a'], 3600);
    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: false });
    expect(out).toMatchObject({ isError: true });
    const text = (out as { text: string }).text;
    expect(text).toContain('NOT stored');
    expect(text).toContain('is persistent');
    // Both fixes: re-set it persistently, or delete the persistent record first.
    expect(text).toContain('persist: true');
    expect(text).toContain(`apra-fleet secret --set ${NAME} --persist`);
    expect(text).toContain('credential_store_delete');
    expect(text).toContain(`apra-fleet secret --delete ${NAME}`);
    expect(authSocket.collectOobApiKey).not.toHaveBeenCalled();
    expect(findCredentialInTier(NAME, false)).toBeUndefined();
  });

  it('the advertised update recovery works in both tiers', async () => {
    for (const persist of [true, false]) {
      credentialSet(NAME, 'old-value', persist, 'deny', ['a'], -60);
      await credentialStoreUpdate({ name: NAME, ttl_seconds: 3600 });
      expect(credentialResolve(NAME, 'a')).toMatchObject({ plaintext: 'old-value' });
      credentialDelete(NAME);
    }
  });

  it('the expired message names the tier and a working recovery', () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a'], -60);
    const p = credentialResolve(NAME) as { expired: string };
    expect(p.expired).toContain('(persistent) has expired');
    expect(p.expired).toContain('persist=true');
    expect(p.expired).toContain(`apra-fleet secret --set ${NAME} --persist`);
    expect(p.expired).toContain(`apra-fleet secret --update ${NAME} --ttl`);
    credentialDelete(NAME);

    credentialSet(NAME, 'old-value', false, 'deny', ['a'], -60);
    const s = credentialResolve(NAME) as { expired: string };
    expect(s.expired).toContain('(session) has expired');
    expect(s.expired).toContain('credential_store_update ttl_seconds');
    expect(s.expired).not.toContain('apra-fleet secret');
  });
});
