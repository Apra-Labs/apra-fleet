import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// A joined device with cloud.deviceSync on whose cloud secret sync cannot load
// or start: the policies the cloud sets are unknown, so no secret resolves.
// Everywhere else a load failure changes nothing about secrets.

import { startCloudServices, realCloudStartupDeps, type CloudStartupDeps } from '../src/services/cloud-startup.js';
import { HUB_CREDENTIALS_PATH, INSTALL_ID_PATH } from '../src/services/cloud-joined.js';
import { cloudSecretsBlocked, resetCloudSecretsBlock, setActiveCloudSecretStore } from '../src/services/cloud-secret-gate.js';
import { CloudSecretStore } from '../src/services/cloud-secret-store.js';
import { credentialDelete, credentialList, credentialResolve, credentialSet, lookupServerSecret, lookupServerSecretMeta } from '../src/services/credential-store.js';
import { resolveCommandSecret } from '../src/services/live-secret-cache.js';
import { _resetCache } from '../src/services/user-config.js';
import { FLEET_DIR } from '../src/paths.js';

const CONFIG = path.join(FLEET_DIR, 'config.json');
const NAME = 'FAIL_CLOSED_KEY';
const SESSION = 'FAIL_CLOSED_SESSION';

function device(opts: { joined: boolean; sync: boolean }): void {
  fs.mkdirSync(FLEET_DIR, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify({ cloud: { deviceSync: opts.sync } }));
  _resetCache();
  if (opts.joined) {
    fs.writeFileSync(INSTALL_ID_PATH, 'install-1');
    fs.writeFileSync(HUB_CREDENTIALS_PATH, JSON.stringify({ server: 'https://cloud.invalid', workspaceId: 'w', deviceId: 'd', installId: 'install-1', credential: 'fake' }));
  }
}

const deps = (importSync: () => Promise<unknown>): CloudStartupDeps => ({
  importDevice: async () => ({ realHeartbeatDeps: () => ({}), startDeviceHeartbeat: () => ({ stop() {} }) }),
  importSync,
  usesCloud: realCloudStartupDeps.usesCloud,
}) as unknown as CloudStartupDeps;
const loadFails = () => Promise.reject(new Error('boom'));

beforeEach(() => {
  credentialSet(NAME, 'fake-local-value', true, 'allow');
  credentialSet(SESSION, 'fake-session-value', false, 'allow');
});
afterEach(() => {
  setActiveCloudSecretStore(null);
  resetCloudSecretsBlock();
  for (const f of [CONFIG, INSTALL_ID_PATH, HUB_CREDENTIALS_PATH]) fs.rmSync(f, { force: true });
  _resetCache();
  credentialDelete(NAME);
  credentialDelete(SESSION);
});

describe('a joined device with cloud.deviceSync on', () => {
  it.each([
    ['fails to load', loadFails],
    ['does not start', async () => ({ startCloudSecretSyncIfEnabled: () => null })],
    ['throws half way, its empty store already published', async () => ({
      startCloudSecretSyncIfEnabled: () => { setActiveCloudSecretStore(new CloudSecretStore()); return null; },
    })],
  ])('refuses every secret when the secret sync %s', async (_what, importSync) => {
    device({ joined: true, sync: true });
    expect(credentialResolve(NAME, 'm')).toMatchObject({ plaintext: 'fake-local-value' });
    const logs: string[] = [];
    await startCloudServices((m) => logs.push(m), deps(importSync));
    expect(logs.filter((l) => l.includes('every secret is refused'))).toHaveLength(1);

    for (const name of [NAME, SESSION, 'ONLY_IN_THE_CLOUD']) {
      const refusal = { denied: expect.stringContaining('the policy the cloud sets for this name is unknown') };
      expect(credentialResolve(name, 'm')).toEqual(refusal);
      expect(credentialResolve(name, '*')).toEqual(refusal);
      expect(await resolveCommandSecret(name, 'm')).toEqual(refusal);
    }
    // Callers that apply the policy themselves (the KB provider) read deny, for nobody.
    for (const r of [lookupServerSecret(NAME), lookupServerSecretMeta(NAME), lookupServerSecret(SESSION)]) {
      expect(r).toMatchObject({ status: 'ok', meta: { network_policy: 'deny', allowedMembers: [] } });
    }
    expect(lookupServerSecret('ONLY_IN_THE_CLOUD')).toEqual({ status: 'missing' });
  });

  it('a value set, listed or deleted meanwhile works, but does not lift the refusal', async () => {
    device({ joined: true, sync: true });
    await startCloudServices(vi.fn(), deps(loadFails));
    credentialSet(NAME, 'fake-new-value', true, 'allow');
    expect(credentialResolve(NAME, 'm')).toHaveProperty('denied');
    expect(credentialList().map((c) => c.name)).toContain(NAME);
    expect(credentialDelete(NAME)).toBe(true);
    expect(credentialList().map((c) => c.name)).not.toContain(NAME);
  });

  it('a running cloud store is never blocked', async () => {
    device({ joined: true, sync: true });
    await startCloudServices(vi.fn(), deps(async () => ({
      startCloudSecretSyncIfEnabled: () => { setActiveCloudSecretStore(new CloudSecretStore()); return { stop() {} }; },
    })));
    expect(cloudSecretsBlocked()).toBe(false);
    expect(credentialResolve(NAME, 'm')).toMatchObject({ plaintext: 'fake-local-value' });
  });
});

describe('any other device', () => {
  it.each([
    ['never joined', { joined: false, sync: false }],
    ['never joined, cloud.deviceSync on', { joined: false, sync: true }],
    ['joined, cloud.deviceSync off', { joined: true, sync: false }],
  ])('%s: a load failure changes no secret', async (_what, opts) => {
    device(opts);
    const before = [credentialResolve(NAME, 'm'), credentialResolve(SESSION, 'm'), credentialResolve('NOT_THERE'), lookupServerSecret(NAME)];
    await startCloudServices(vi.fn(), deps(loadFails));
    expect(cloudSecretsBlocked()).toBe(false);
    expect([credentialResolve(NAME, 'm'), credentialResolve(SESSION, 'm'), credentialResolve('NOT_THERE'), lookupServerSecret(NAME)]).toEqual(before);
    expect(before[0]).toMatchObject({ plaintext: 'fake-local-value' });
  });
});
