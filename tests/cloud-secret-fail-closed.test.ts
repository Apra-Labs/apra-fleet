import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// A joined device with cloud.deviceSync on whose cloud secret sync cannot load
// or start: the policies the cloud sets are unknown, so no secret resolves.
// Everywhere else a load failure changes nothing about secrets.

import { startCloudServices, realCloudStartupDeps, type CloudStartupDeps } from '../src/services/cloud-startup.js';
import { HUB_CREDENTIALS_PATH, INSTALL_ID_PATH } from '../src/services/cloud-joined.js';
import { cloudDetachedPath, cloudSecretsBlocked, resetCloudSecretsBlock, setActiveCloudSecretStore } from '../src/services/cloud-secret-gate.js';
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
  for (const f of [CONFIG, INSTALL_ID_PATH, HUB_CREDENTIALS_PATH]) fs.rmSync(f, { recursive: true, force: true });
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
      const refusal = { denied: expect.stringContaining('the policy the cloud sets for this name is unknown'), unavailable: true };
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

describe('the backlog snapshots fail to load on a joined device with cloud.deviceSync on', () => {
  it('only the snapshots stop: the sync runs, secrets resolve, one log line', async () => {
    device({ joined: true, sync: true });
    vi.resetModules();
    vi.doMock('../src/services/cloud-beads-sync.js', () => { throw new Error('simulated load failure'); });
    // Never a real network: the manifest pull fails at once.
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
    const logs: string[] = [];
    let handle: { stop(): void } | undefined;
    try {
      const startup = await import('../src/services/cloud-startup.js');
      const gate = await import('../src/services/cloud-secret-gate.js');
      const creds = await import('../src/services/credential-store.js');
      handle = await startup.startCloudServices((m) => logs.push(m), { ...deps(() => import('../src/services/cloud-secret-sync.js')) });
      await vi.waitFor(() => expect(logs.filter((l) => l.includes('the backlog snapshots could not load'))).toHaveLength(1));
      expect(gate.cloudSecretsBlocked()).toBe(false);
      expect(gate.activeCloudSecretStore()).not.toBeNull();
      expect(creds.credentialResolve(NAME, 'm')).toMatchObject({ plaintext: 'fake-local-value' });
      expect(logs.some((l) => l.includes('every secret is refused'))).toBe(false);
    } finally {
      handle?.stop();
      fetchMock.mockRestore();
      vi.doUnmock('../src/services/cloud-beads-sync.js');
      vi.resetModules();
    }
  });

  it('hints and detections that arrive while it loads are handed over; a stop before that starts nothing', async () => {
    const { lazyBeadsSync } = await import('../src/services/cloud-secret-sync.js');
    const got: unknown[] = [];
    const real = { hint: (s: unknown) => got.push(s), detect: () => got.push('detect'), stop: () => got.push('stop'), idle: async () => {} };
    const early = lazyBeadsSync(async () => real, () => {});
    early.hint(1); early.hint(2); early.detect();
    await early.idle();
    expect(got).toEqual([2, 'detect']);
    got.length = 0;
    const stopped = lazyBeadsSync(async () => real, () => {});
    stopped.detect(); stopped.stop();
    await stopped.idle();
    expect(got).toEqual(['stop']);
  });
});

describe('a joined device with cloud.deviceSync on whose credential file cannot be used', () => {
  it.each([['damaged', '{"ser'], ['empty', ''], ['incomplete', '{"server":"https://cloud.invalid"}'], ['unreadable', null]])('%s: every secret is refused, and the log names the file', async (_what, content) => {
    device({ joined: true, sync: true });
    fs.rmSync(HUB_CREDENTIALS_PATH);
    if (content === null) fs.mkdirSync(HUB_CREDENTIALS_PATH); else fs.writeFileSync(HUB_CREDENTIALS_PATH, content);
    const logs: string[] = [];
    // The real sync: without a credential it does not start.
    const handle = await startCloudServices((m) => logs.push(m), deps(realCloudStartupDeps.importSync));
    handle.stop();
    expect(credentialResolve(NAME, 'm')).toEqual({ denied: expect.stringContaining('the policy the cloud sets for this name is unknown'), unavailable: true });
    expect(logs.filter((l) => l.includes('hub-credentials.json') && l.includes('every secret is refused'))).toHaveLength(1);
  });
});

describe('a credential file that another program holds for a moment', () => {
  it('is read again: the sync starts, and no secret is used before that', async () => {
    device({ joined: true, sync: true });
    const good = fs.readFileSync(HUB_CREDENTIALS_PATH, 'utf-8');
    fs.rmSync(HUB_CREDENTIALS_PATH); fs.mkdirSync(HUB_CREDENTIALS_PATH);
    const logs: string[] = [];
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    let starts = 0;
    const handle = await startCloudServices((m) => logs.push(m), deps(async () => ({ startCloudSecretSyncIfEnabled: () => {
      if (++starts === 1) return null;
      expect(credentialResolve(NAME, 'm')).toMatchObject({ unavailable: true });
      fs.rmSync(HUB_CREDENTIALS_PATH, { recursive: true }); fs.writeFileSync(HUB_CREDENTIALS_PATH, good);
      setActiveCloudSecretStore(new CloudSecretStore());
      return { stop() {} };
    } })));
    expect(starts).toBe(2);
    expect(logs.join()).not.toContain('every secret is refused');
    expect(credentialResolve(NAME, 'm')).toMatchObject({ plaintext: 'fake-local-value' });
    expect(said.mock.calls.join()).not.toContain('treated as not joined');
    said.mockRestore();
    handle.stop();
    // The sync stops later (the switch is turned off): the first try left no block behind.
    setActiveCloudSecretStore(null);
    expect(credentialResolve(NAME, 'm')).toMatchObject({ plaintext: 'fake-local-value' });
  });

  it.each([
    ['it is gone', null],
    ['it is of the retired join flow', '{"hubUrl":"h","jwt":"j"}'],
  ])('and then %s: secrets work, as on any computer that has not joined', async (_what, content) => {
    device({ joined: true, sync: true });
    fs.rmSync(HUB_CREDENTIALS_PATH); fs.mkdirSync(HUB_CREDENTIALS_PATH);
    const logs: string[] = [];
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    let starts = 0;
    await startCloudServices((m) => logs.push(m), deps(async () => ({ startCloudSecretSyncIfEnabled: () => {
      if (++starts === 2) {
        fs.rmSync(HUB_CREDENTIALS_PATH, { recursive: true });
        if (content) fs.writeFileSync(HUB_CREDENTIALS_PATH, content);
      }
      return null;
    } })));
    said.mockRestore();
    expect(starts).toBe(2);
    expect(logs.join()).not.toContain('every secret is refused');
    expect(credentialResolve(NAME, 'm')).toMatchObject({ plaintext: 'fake-local-value' });
  });

  it('a local delete in another process is noted for the cloud also when the file cannot be read', () => {
    device({ joined: true, sync: true });
    fs.writeFileSync(HUB_CREDENTIALS_PATH, '{"ser');
    fs.rmSync(cloudDetachedPath(), { force: true });
    credentialDelete(NAME);
    expect(fs.readFileSync(cloudDetachedPath(), 'utf-8')).toContain(NAME);
    fs.rmSync(cloudDetachedPath(), { force: true });
    fs.writeFileSync(HUB_CREDENTIALS_PATH, '{"hubUrl":"h","jwt":"j"}');
    credentialDelete(SESSION);
    expect(fs.existsSync(cloudDetachedPath())).toBe(false);
  });
});

describe('any other device', () => {
  it.each([
    ['left: no credential file', true, null],
    ['the file of the retired join flow', true, '{"hubUrl":"h","jwt":"j"}'],
    ['never joined, a damaged file', false, '{"ser'],
    ['cloud.deviceSync off, a damaged file', true, '{"ser', false],
  ] as [string, boolean, string | null, boolean?][])('%s: no secret is refused', async (_what, joined, content, sync = true) => {
    device({ joined, sync });
    fs.rmSync(HUB_CREDENTIALS_PATH, { force: true });
    if (content !== null) fs.writeFileSync(HUB_CREDENTIALS_PATH, content);
    (await startCloudServices(vi.fn(), deps(realCloudStartupDeps.importSync))).stop();
    expect(credentialResolve(NAME, 'm')).toMatchObject({ plaintext: 'fake-local-value' });
  });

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
