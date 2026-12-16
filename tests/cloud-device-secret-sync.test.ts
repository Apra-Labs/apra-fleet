/**
 * Cloud device sync engine (src/services/cloud-secret-sync.ts) against a
 * local fake cloud: manifest ETag, the changed signal, value fetch and drop,
 * reconnect, the /health re-read rule, a refused credential, and the guard.
 * Fake values only; nothing reaches a real cloud.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  HEALTH_REREAD_AFTER,
  maybeStartCloudSecretSync,
  realOpenSocket,
  startCloudSecretSync,
  startCloudSecretSyncIfEnabled,
  type CloudSecretSyncDeps,
  type CloudSecretSyncHandle,
  type SocketHandlers,
} from '../src/services/cloud-secret-sync.js';
import { CloudSecretStore, activeCloudSecretStore, cloudDeviceSyncEnabled, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import type { DeviceCredentials } from '../src/services/cloud-device.js';
import { startFakeCloud, FAKE_CREDENTIAL, FAKE_WS, type FakeCloud } from './helpers/fake-cloud-device-sync.js';

const MARK = crypto.randomBytes(12).toString('hex');
const now = Date.now();

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

let cloud: FakeCloud;
let tmp: string;
let handle: CloudSecretSyncHandle | null;
let store: CloudSecretStore;
let logs: string[];
let creds: DeviceCredentials;

function deps(over: Partial<CloudSecretSyncDeps> = {}): CloudSecretSyncDeps {
  return {
    fetch: (...a) => globalThis.fetch(...a),
    openSocket: realOpenSocket,
    readCredentials: () => creds,
    store,
    log: (m) => logs.push(m),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    random: () => 0,
    reconnectBaseMs: 20,
    reconnectMaxMs: 80,
    ...over,
  };
}

function addSecret(id: string, name: string, value: string, extra: Partial<{ kind: string; valueVersion: number; updatedAt: number; refuse: string }> = {}) {
  cloud.secrets.set(id, { id, name, value, kind: extra.kind ?? 'static', valueVersion: extra.valueVersion ?? 1, updatedAt: extra.updatedAt ?? now, expiresAt: null, refuse: extra.refuse });
}

const valueOf = (name: string) => {
  const hit = store.lookup(name);
  return hit.status === 'found' ? hit.value : undefined;
};

beforeEach(async () => {
  cloud = await startFakeCloud();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-sync-'));
  store = new CloudSecretStore({ detachFile: path.join(tmp, 'cloud-detached-secrets.json') });
  logs = [];
  handle = null;
  creds = { server: cloud.server, workspaceId: FAKE_WS, deviceId: 'dev-1', installId: 'inst-1', credential: FAKE_CREDENTIAL };
});

afterEach(async () => {
  handle?.stop();
  setActiveCloudSecretStore(null);
  await cloud.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('manifest and values', () => {
  it('reads wsUrl from /health, connects, pulls once on connect and fetches the value into memory', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    expect(activeCloudSecretStore()).toBe(store);
    await until(() => valueOf('DB_PASS') !== undefined);
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    expect(cloud.hits.health).toBe(1);
    expect(cloud.hits.manifest).toBe(1);
    expect(cloud.hits.value.s1).toBe(1);
    expect(cloud.lastIfNoneMatch()).toBeUndefined();
    expect(logs.join('\n')).not.toContain(MARK);
  });

  it('sends the ETag back: an unchanged manifest is a 304 and fetches no value again', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    await handle.pull();
    expect(cloud.hits.manifest).toBe(2);
    expect(cloud.hits.manifest304).toBe(1);
    expect(cloud.lastIfNoneMatch()).toMatch(/^"[0-9a-f]{32}"$/);
    expect(cloud.hits.value.s1).toBe(1);
  });

  it('a changed signal pulls again: a new valueVersion is fetched, a new secret too', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    addSecret('s1', 'DB_PASS', `v2-${MARK}`, { valueVersion: 2 });
    addSecret('s2', 'API_KEY', `k-${MARK}`);
    cloud.signal();
    await until(() => valueOf('DB_PASS') === `v2-${MARK}` && valueOf('API_KEY') === `k-${MARK}`);
    expect(cloud.hits.manifest).toBe(2);
    expect(cloud.hits.value.s1).toBe(2);
  });

  it('does not poll: with no signal and no reconnect there is no second pull', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    await new Promise((r) => setTimeout(r, 300));
    expect(cloud.hits.manifest).toBe(1);
  });

  it('drops a value whose id leaves the manifest (a cloud delete or detach)', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    cloud.secrets.delete('s1');
    cloud.signal();
    await until(() => store.lookup('DB_PASS').status === 'none');
    expect(store.heldValueCount()).toBe(0);
  });

  it('a value refused as not_linked is dropped; pooled and live kinds are listed but not fetched', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`, { refuse: 'not_linked' });
    addSecret('s2', 'POOL', 'p', { kind: 'pooled' });
    addSecret('s3', 'LIVE', 'l', { kind: 'live' });
    handle = startCloudSecretSync(deps());
    await until(() => cloud.hits.value.s1 === 1);
    await handle.pull();
    expect(valueOf('DB_PASS')).toBeUndefined();
    expect(cloud.hits.value.s2).toBeUndefined();
    expect(cloud.hits.value.s3).toBeUndefined();
    expect(logs.some((l) => l.includes('DB_PASS') && l.includes('not_linked'))).toBe(true);
  });
});

describe('socket', () => {
  it('reconnects after the socket drops and pulls once more; /health is not re-read', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && cloud.openSockets() === 1);
    cloud.dropSockets();
    await until(() => cloud.hits.manifest === 2 && cloud.openSockets() === 1);
    expect(cloud.hits.upgrades).toBe(2);
    expect(cloud.hits.health).toBe(1);
  });

  it(`re-reads /health only after ${HEALTH_REREAD_AFTER} upgrades refused with a 4xx in a row`, async () => {
    cloud.rejectUpgrade(404);
    handle = startCloudSecretSync(deps());
    await until(() => cloud.hits.health === 2);
    // Read once at start (no upgrade yet), then again after exactly the run of refused upgrades.
    expect(cloud.hits.upgradesAtHealth).toEqual([0, HEALTH_REREAD_AFTER]);
    cloud.rejectUpgrade(0);
    await until(() => cloud.openSockets() === 1 && cloud.hits.manifest === 1);
    expect(cloud.hits.health).toBe(2);
  });

  it('a DNS failure counts toward the re-read; a plain network drop does not', async () => {
    const ends: Array<'dns' | 'network'> = ['network', 'network', 'network', 'dns', 'dns', 'dns'];
    const opened: string[] = [];
    let healthHits = 0;
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.endsWith('/health')) { healthHits++; return new Response(JSON.stringify({ wsUrl: 'wss://ws.example.test/' }), { status: 200 }); }
      return new Response('{}', { status: 500 });
    });
    handle = startCloudSecretSync(deps({
      fetch: fetchSpy as unknown as typeof fetch,
      openSocket: (url: string, _h: Record<string, string>, h: SocketHandlers) => {
        opened.push(url);
        const end = ends.shift();
        setTimeout(() => (end ? h.onEnd({ kind: end }) : h.onOpen()), 1);
        return { send: () => {}, close: () => {} };
      },
    }));
    await until(() => opened.length === 7);
    // 3 network failures: no re-read. 3 DNS failures: one re-read before the 7th attempt.
    expect(healthHits).toBe(2);
  });

  it('a 401 on the upgrade stops the sync until the credential changes', async () => {
    creds = { ...creds, credential: 'revoked' };
    handle = startCloudSecretSync(deps());
    await until(() => logs.some((l) => l.includes('refused (401)')));
    const upgrades = cloud.hits.upgrades;
    await new Promise((r) => setTimeout(r, 200));
    expect(cloud.hits.upgrades).toBe(upgrades);
    expect(cloud.hits.manifest).toBe(0);
  });

  it('stop() closes the socket and forgets every value', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && cloud.openSockets() === 1);
    handle.stop();
    handle = null;
    expect(activeCloudSecretStore()).toBeNull();
    expect(store.heldValueCount()).toBe(0);
    await until(() => cloud.openSockets() === 0);
  });
});

describe('the guard: not joined, or cloud.deviceSync off', () => {
  it('switch off: the device credential is never read and nothing starts', () => {
    const joined = vi.fn(() => true);
    expect(cloudDeviceSyncEnabled(() => false, joined)).toBe(false);
    expect(joined).not.toHaveBeenCalled();
    const start = vi.fn();
    expect(maybeStartCloudSecretSync({ enabled: () => false, start, log: () => {} })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('switch on but not joined: nothing starts', () => {
    expect(cloudDeviceSyncEnabled(() => true, () => false)).toBe(false);
  });

  it('this sandbox (no config switch, not joined): server startup opens no socket and sends no request', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      expect(startCloudSecretSyncIfEnabled(() => {})).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(activeCloudSecretStore()).toBeNull();
      expect(cloud.hits.upgrades).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
