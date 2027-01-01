import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { credentialStoreSet } from '../src/tools/credential-store-set.js';
import { secretInstruction } from '../src/services/secret-instruction.js';
import { credentialDelete, credentialSet, credentialResolve, prepareLiveSecret, saveLiveSecret, findCredentialInTier } from '../src/services/credential-store.js';

vi.mock('../src/utils/log-helpers.js', () => ({
  logLine: vi.fn(),
}));

/** A credential_store_* refusal: an MCP error result. Returns its text. */
function refusal(out: unknown): string {
  expect(out).toMatchObject({ isError: true });
  return (out as { text: string }).text;
}

describe('credentialStoreSet', () => {
  let dir: string;
  const originalDataDir = process.env.APRA_FLEET_DATA_DIR;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-cred-set-'));
    process.env.APRA_FLEET_DATA_DIR = dir;
  });

  afterEach(() => {
    credentialDelete('test_cred');
    if (originalDataDir) process.env.APRA_FLEET_DATA_DIR = originalDataDir;
    else delete process.env.APRA_FLEET_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns the fixed store-it instruction at once and stores nothing', async () => {
    const text = refusal(await credentialStoreSet({ name: 'test_cred', prompt: 'Enter key:' }));
    expect(text).toContain(secretInstruction('test_cred'));
    expect(text).not.toContain('--persist:false');
    expect(credentialResolve('test_cred')).toBeNull();
  });

  it('persist false adds the memory-only sentence after the fixed instruction', async () => {
    const text = refusal(await credentialStoreSet({ name: 'test_cred', prompt: 'p', persist: false }));
    expect(text).toContain(secretInstruction('test_cred'));
    expect(text).toContain('add --persist:false to the secret --set command');
    expect(findCredentialInTier('test_cred', false)).toBeUndefined();
  });

  it('persist false over a persistent record is refused with the existing reason, not the instruction', async () => {
    credentialSet('test_cred', 'old', true);
    const text = refusal(await credentialStoreSet({ name: 'test_cred', prompt: 'p', persist: false }));
    expect(text).toContain('persistent');
    expect(text).not.toContain(secretInstruction('test_cred'));
  });

  describe('a name bound to a live secret', () => {
    const bound = 'bound_input';

    beforeEach(() => {
      const js = path.join(dir, 'mint.js');
      fs.writeFileSync(js, '');
      credentialSet(bound, 'v', true, 'allow');
      saveLiveSecret(prepareLiveSecret('consumer_live', { program: process.execPath, args: [js], env: [{ env: 'R', value: `{{secret.${bound}}}` }] }));
    });

    afterEach(() => { credentialDelete('consumer_live'); credentialDelete(bound); });

    it('persist omitted: no refusal, the instruction comes back', async () => {
      expect(refusal(await credentialStoreSet({ name: bound, prompt: 'p' }))).toContain(secretInstruction(bound));
    });

    it('explicit persist: false: refused, naming the consumer', async () => {
      const result = refusal(await credentialStoreSet({ name: bound, prompt: 'p', persist: false }));
      expect(result).toContain('cannot have a session value');
      expect(result).toContain('consumer_live');
      expect(credentialResolve(bound)).toMatchObject({ plaintext: 'v' });
    });
  });

  it('a live secret name is refused with the CLI pointer', async () => {
    const js = path.join(dir, 'mint2.js');
    fs.writeFileSync(js, '');
    saveLiveSecret(prepareLiveSecret('live_one', { program: process.execPath, args: [js], env: [] }));
    const text = refusal(await credentialStoreSet({ name: 'live_one', prompt: 'p' }));
    expect(text).toContain('is a live secret');
    expect(text).not.toContain(secretInstruction('live_one'));
    credentialDelete('live_one');
  });
});
