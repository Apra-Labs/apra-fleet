/**
 * Cloud device sync engine (src/services/cloud-secret-sync.ts) against a
 * local fake cloud: manifest ETag, a changeSeq announcement, value fetch and drop,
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
  MAX_REPLY_BYTES,
  maybeStartCloudSecretSync,
  readJsonCapped,
  realOpenSocket,
  wsUrlRefusal,
  startCloudSecretSync,
  startCloudSecretSyncIfEnabled,
  type CloudSecretSyncDeps,
  type CloudSecretSyncHandle,
  type SocketHandlers,
} from '../src/services/cloud-secret-sync.js';
import { CloudSecretStore, activeCloudSecretStore, cloudDetachOnLocalDelete, cloudDetachedPath, cloudDeviceSyncEnabled, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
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

  it('a new changeSeq in a pong pulls again: a new valueVersion is fetched, a new secret too', async () => {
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

  it('no second pull while changeSeq does not move (the periodic pull is 25 to 35 minutes away)', async () => {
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
  it('reconnects after the socket drops and pings at once; no pull while changeSeq is unchanged; /health is not re-read', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && cloud.openSockets() === 1 && cloud.hits.pongs === 1);
    cloud.dropSockets();
    await until(() => cloud.openSockets() === 1 && cloud.hits.pongs === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(1);
    expect(cloud.hits.upgrades).toBe(2);
    expect(cloud.hits.health).toBe(1);
    // A change made while the socket was down is seen at the reconnect ping.
    cloud.bump();
    cloud.dropSockets();
    await until(() => cloud.hits.manifest === 2);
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
    await new Promise((r) => setTimeout(r, 50));
    const upgrades = cloud.hits.upgrades;
    const manifests = cloud.hits.manifest;
    await new Promise((r) => setTimeout(r, 200));
    expect(cloud.hits.upgrades).toBe(upgrades);
    // At most the one start pull (refused too); nothing after.
    expect(manifests).toBeLessThanOrEqual(1);
    expect(cloud.hits.manifest).toBe(manifests);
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

describe('transport hardening', () => {
  it('wsUrl must be wss://; ws:// only when the server is http on loopback and so is the socket', () => {
    expect(wsUrlRefusal('wss://ws.example.test/', 'https://api.example.test')).toBeNull();
    expect(wsUrlRefusal('ws://127.0.0.1:9/', 'http://127.0.0.1:8')).toBeNull();
    expect(wsUrlRefusal('ws://localhost:9/', 'http://localhost:8')).toBeNull();
    expect(wsUrlRefusal('ws://ws.example.test/', 'https://api.example.test')).toContain('not wss://');
    expect(wsUrlRefusal('ws://ws.example.test/', 'http://127.0.0.1:8')).toContain('not wss://');
    expect(wsUrlRefusal('ws://127.0.0.1:9/', 'https://api.example.test')).toContain('not wss://');
    expect(wsUrlRefusal('http://ws.example.test/', 'https://api.example.test')).toContain('not wss://');
  });

  it('a ws:// URL from a non-local cloud is refused loudly and the credential is never sent', async () => {
    const opened: string[] = [];
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.endsWith('/health')) return new Response(JSON.stringify({ wsUrl: 'ws://ws.example.test/' }), { status: 200 });
      return new Response('{}', { status: 500 });
    });
    creds = { ...creds, server: 'https://api.example.test' };
    handle = startCloudSecretSync(deps({
      fetch: fetchSpy as unknown as typeof fetch,
      openSocket: (url: string) => { opened.push(url); return { send: () => {}, close: () => {} }; },
    }));
    await until(() => fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/health')).length >= 3);
    expect(opened).toEqual([]);
    // The only other request is the start pull, over https.
    expect(fetchSpy.mock.calls.every(([u]) => String(u).endsWith('/health') || String(u).startsWith('https://api.example.test/'))).toBe(true);
    expect(logs.filter((l) => l.includes('refused to connect') && l.includes('not wss://'))).toHaveLength(1);
  });

  it('a gateway that accepts and then closes at once is retried with growing backoff, not in a tight loop', async () => {
    cloud.closeOnAccept(true);
    handle = startCloudSecretSync(deps({ reconnectBaseMs: 50, reconnectMaxMs: 5000 }));
    await new Promise((r) => setTimeout(r, 700));
    // Delays 25, 50, 100, 200, 400 ms (jitter 0): at most about 5 upgrades; a reset on open would give 20+.
    expect(cloud.hits.upgrades).toBeGreaterThanOrEqual(2);
    expect(cloud.hits.upgrades).toBeLessThanOrEqual(6);
  });

  it('every authenticated request refuses redirects', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    const seen: Array<{ url: string; redirect?: string }> = [];
    handle = startCloudSecretSync(deps({
      fetch: (async (url: string, init?: RequestInit) => { seen.push({ url, redirect: init?.redirect }); return globalThis.fetch(url, init); }) as unknown as typeof fetch,
    }));
    await until(() => valueOf('DB_PASS') !== undefined);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((r) => r.redirect === 'error')).toBe(true);
  });

  it('replies above the cap are not parsed: an oversized manifest changes nothing', async () => {
    const big = JSON.stringify({ manifestVersion: 'x', secrets: [{ id: 'a', name: 'BIG', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: 1, pad: 'p'.repeat(MAX_REPLY_BYTES) }] });
    expect(await readJsonCapped(new Response(big), MAX_REPLY_BYTES)).toBeNull();
    expect(await readJsonCapped(new Response('{"a":1}'), MAX_REPLY_BYTES)).toEqual({ a: 1 });
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.endsWith('/health')) return new Response(JSON.stringify({ wsUrl: cloud.wsUrl }), { status: 200 });
      return new Response(big, { status: 200 });
    });
    handle = startCloudSecretSync(deps({ fetch: fetchSpy as unknown as typeof fetch }));
    await until(() => logs.some((l) => l.includes('manifest reply was not understood')));
    expect(store.lookup('BIG').status).toBe('none');
  });

  it('a websocket frame above the cap closes the socket instead of being read', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && cloud.openSockets() === 1);
    cloud.sendRaw('x'.repeat(70 * 1024));
    await until(() => cloud.hits.upgrades === 2);
  });
});

describe('CLI delete (no running sync)', () => {
  afterEach(() => fs.rmSync(cloudDetachedPath(), { force: true }));

  it('a name with no local secret records no detach; a deleted local secret does', () => {
    fs.rmSync(cloudDetachedPath(), { force: true });
    expect(cloudDetachOnLocalDelete('TYPO_NAME', false, () => true)).toBe(false);
    expect(fs.existsSync(cloudDetachedPath())).toBe(false);
    expect(cloudDetachOnLocalDelete('REAL_NAME', true, () => true)).toBe(false);
    expect(JSON.parse(fs.readFileSync(cloudDetachedPath(), 'utf-8')).detached).toEqual([expect.objectContaining({ name: 'REAL_NAME' })]);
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
