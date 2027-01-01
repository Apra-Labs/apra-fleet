/**
 * credential_store_set stores nothing: it refuses a session value that a
 * persistent record would hide and otherwise returns the store-it instruction.
 * The re-set rule itself (omitted policy / members / expiry are kept) is
 * covered for `apra-fleet secret --set` in secret-set-keeps-restrictions.
 * Uses the real credential store in an isolated data dir.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../src/utils/log-helpers.js', () => ({
  logLine: vi.fn(),
}));

import { credentialStoreSet, credentialStoreSetSchema } from '../src/tools/credential-store-set.js';
import { credentialStoreUpdate } from '../src/tools/credential-store-update.js';
import { credentialSet, credentialDelete, credentialResolve, credentialSetValue, findCredentialInTier } from '../src/services/credential-store.js';

const NAME = 'reset_keep_tok';

describe('credential_store_set re-set keeps omitted restrictions', () => {
  let dir: string;
  const origDir = process.env.APRA_FLEET_DATA_DIR;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-cred-set-keep-'));
    process.env.APRA_FLEET_DATA_DIR = dir;
  });

  afterEach(() => {
    credentialDelete(NAME); // clears the in-memory session tier too
    if (origDir) process.env.APRA_FLEET_DATA_DIR = origDir; else delete process.env.APRA_FLEET_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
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
  });

  afterEach(() => {
    credentialDelete(NAME);
    if (origDir) process.env.APRA_FLEET_DATA_DIR = origDir; else delete process.env.APRA_FLEET_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('credential_store_set with persist false is refused with the instruction, and writes nothing', async () => {
    const before = credentialSet(NAME, 'old-value', true, 'deny', ['a'], -60);

    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: false });

    expect(typeof out).toBe('object');
    const res = out as { text: string; isError: boolean };
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain('stored [');
    expect(res.text).toContain('NOT stored');
    expect(res.text).toContain('persistent tier');
    expect(res.text).toContain('secret --set');
    expect(res.text).toContain(`apra-fleet secret --set ${NAME}`);
    expect(res.text).toContain(`apra-fleet secret --delete ${NAME}`);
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

  it('a session set over an unexpired persistent record is refused too: that record would hide it', async () => {
    credentialSet(NAME, 'old-value', true, 'deny', ['a'], 3600);
    const out = await credentialStoreSet({ name: NAME, prompt: 'p', persist: false });
    expect(out).toMatchObject({ isError: true });
    const text = (out as { text: string }).text;
    expect(text).toContain('NOT stored');
    expect(text).toContain('is persistent');
    // Both fixes: re-set it persistently, or delete the persistent record first.
    expect(text).toContain('persist: true');
    expect(text).toContain(`apra-fleet secret --set ${NAME}`);
    expect(text).toContain('credential_store_delete');
    expect(text).toContain(`apra-fleet secret --delete ${NAME}`);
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
        expect(p.expired).toContain(`apra-fleet secret --set ${NAME}`);
    expect(p.expired).toContain(`apra-fleet secret --update ${NAME} --ttl`);
    credentialDelete(NAME);

    credentialSet(NAME, 'old-value', false, 'deny', ['a'], -60);
    const s = credentialResolve(NAME) as { expired: string };
    expect(s.expired).toContain('(session) has expired');
    expect(s.expired).toContain('credential_store_update ttl_seconds');
    expect(s.expired).toContain(`apra-fleet secret --set ${NAME} --persist:false`);
  });
});
