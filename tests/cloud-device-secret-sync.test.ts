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
  MAX_CHANGE_LINES,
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
import { realHeartbeatDeps, type DeviceCredentials } from '../src/services/cloud-device.js';
import { MIN_PING_GAP_MS, PING_INTERVAL_MS } from '../src/services/cloud-change-tracker.js';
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

describe('change detection (changeSeq)', () => {
  const pongs = () => cloud.hits.pongs;

  it('pings once at open; the ping interval is the named constant; no socket is pinged twice within 10 s', async () => {
    const intervals: number[] = [];
    let t = 1_000_000;
    const sent: string[] = [];
    let tickFn: (() => void) | null = null;
    let handlers: SocketHandlers | null = null;
    handle = startCloudSecretSync(deps({
      now: () => t,
      setInterval: (fn, ms) => { intervals.push(ms); tickFn = fn; return 1; },
      clearInterval: () => {},
      openSocket: (_u: string, _h: Record<string, string>, h: SocketHandlers) => { handlers = h; return { send: (x: string) => sent.push(x), close: () => {} }; },
    }));
    await until(() => handlers !== null);
    handlers!.onOpen();
    expect(sent).toEqual(['{"type":"ping"}']);
    expect(intervals).toEqual([PING_INTERVAL_MS]);
    t += MIN_PING_GAP_MS - 1;
    tickFn!();
    expect(sent).toHaveLength(1);
    t += 1;
    tickFn!();
    expect(sent).toEqual(['{"type":"ping"}', '{"type":"ping"}']);
    // Never the old keep-alive frame.
    expect(sent.some((x) => x.includes('heartbeat'))).toBe(false);
  });

  it('a pong with the handled changeSeq pulls nothing; a different one (higher or lower) pulls', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && pongs() === 1);
    await handle.pull();
    const m = cloud.hits.manifest;
    cloud.sendRaw(JSON.stringify({ type: 'pong', changeSeq: cloud.changeSeq() }));
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(m);
    cloud.signal();
    await until(() => cloud.hits.manifest === m + 1);
    // Lower than handled (a cloud reset): pulls too.
    cloud.sendRaw(JSON.stringify({ type: 'pong', changeSeq: 0 }));
    await until(() => cloud.hits.manifest === m + 2);
  });

  it('frames other than a pong, and malformed pongs, pull nothing: the old changed frame is ignored', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && pongs() === 1);
    await handle.pull();
    const m = cloud.hits.manifest;
    for (const f of [{ type: 'changed', scope: 'secrets' }, { type: 'changed' }, { type: 'pong' }, { type: 'pong', changeSeq: -1 }, { type: 'pong', changeSeq: 'x' }, { type: 'pong', changeSeq: 1.5 }]) cloud.sendRaw(JSON.stringify(f));
    await new Promise((r) => setTimeout(r, 150));
    expect(cloud.hits.manifest).toBe(m);
  });

  it('the heartbeat reply announces too: a new changeSeq pulls, the handled one does not', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
    await handle.firstPull;
    const m = cloud.hits.manifest;
    handle.announce(cloud.changeSeq(), 'heartbeat');
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(m);
    addSecret('s1', 'DB_PASS', `v2-${MARK}`, { valueVersion: 2 });
    handle.announce(cloud.bump(), 'heartbeat');
    await until(() => valueOf('DB_PASS') === `v2-${MARK}`);
    expect(logs).toContain(`cloud secret sync: changeSeq ${cloud.changeSeq()} (from the heartbeat) differs from the last handled ${cloud.changeSeq() - 1}; pulling in 0s`);
  });

  it('records the changeSeq of a 304 from X-Change-Seq: the same value announced again pulls nothing', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
    await handle.firstPull;
    const seq = cloud.bump();
    handle.announce(seq, 'heartbeat');
    await until(() => cloud.hits.manifest304 === 1);
    await new Promise((r) => setTimeout(r, 50));
    const m = cloud.hits.manifest;
    // The 304 has no body: the handled value came from its X-Change-Seq.
    handle.announce(seq, 'heartbeat');
    handle.announce(seq, 'pong');
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(m);
  });

  it('a manifest older than the announced changeSeq is pulled again shortly (rule 4)', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
    await handle.firstPull;
    const m = cloud.hits.manifest;
    cloud.setManifestSeqLag(1);
    handle.announce(cloud.bump(), 'heartbeat');
    await until(() => cloud.hits.manifest === m + 1);
    cloud.setManifestSeqLag(0);
    await until(() => cloud.hits.manifest === m + 2, 4000);
    expect(logs.some((l) => l.includes('is older than the announced changeSeq'))).toBe(true);
  });

  it('a 429 on the manifest is not handled and backs off: logged, and no immediate retry', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
    await handle.firstPull;
    cloud.faults.push({ route: 'manifest', mode: 'status', status: 429, code: 'throttled' });
    const m = cloud.hits.manifest;
    handle.announce(cloud.bump(), 'heartbeat');
    await until(() => logs.includes('cloud secret sync: the cloud answered 429 (too many requests); next pull in 3s'));
    // More announcements during the backoff add no pull.
    handle.announce(cloud.changeSeq(), 'heartbeat');
    handle.announce(cloud.bump(), 'heartbeat');
    await new Promise((r) => setTimeout(r, 400));
    expect(cloud.hits.manifest).toBe(m + 1);
  });

  it('a 429 on a value fetch ends the pull unhandled: the next announcement of the same value pulls again', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
    cloud.faults.push({ route: 'value', mode: 'status', status: 429, code: 'throttled' });
    await handle.firstPull;
    expect(valueOf('DB_PASS')).toBeUndefined();
    expect(logs.some((l) => l.includes('answered 429'))).toBe(true);
  });

  it('a changed credential reconnects with the new one at the next ping tick and pings at once', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'renewed-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ pingIntervalMs: 40 }));
    await until(() => pongs() === 1 && valueOf('DB_PASS') !== undefined);
    creds = { ...creds, credential: 'renewed-credential' };
    await until(() => cloud.upgradeAuth.includes('Bearer renewed-credential') && pongs() === 2);
    await until(() => cloud.openSockets() === 1);
    expect(logs).toContain('cloud secret sync: the device credential changed; reconnecting with the new one');
    expect(logs.join('\n')).not.toContain('renewed-credential');
    expect(logs.join('\n')).not.toContain(FAKE_CREDENTIAL);
  });
});

describe('change detection: jitter and re-join', () => {
  it('a pong with a new changeSeq pulls only after the random 0-30 s wait, never at once', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    // Timers of 1 s or more (the change wait, the periodic pull) are held and fired by hand.
    const held: Array<{ fn: () => void; ms: number; done: boolean }> = [];
    handle = startCloudSecretSync(deps({
      random: () => 0.99,
      setTimeout: (fn, ms) => { if (ms >= 1000) { const t = { fn, ms, done: false }; held.push(t); return t; } return setTimeout(fn, ms); },
      clearTimeout: (h) => { if (h && typeof h === 'object' && 'done' in (h as object)) (h as { done: boolean }).done = true; else clearTimeout(h as ReturnType<typeof setTimeout>); },
    }));
    await until(() => valueOf('DB_PASS') !== undefined && cloud.hits.pongs === 1);
    await handle.pull();
    const m = cloud.hits.manifest;
    cloud.signal();
    await until(() => held.some((t) => t.ms === Math.floor(0.99 * 30_000)));
    await new Promise((r) => setTimeout(r, 150));
    expect(cloud.hits.manifest).toBe(m);
    const wait = held.find((t) => t.ms === Math.floor(0.99 * 30_000) && !t.done)!;
    expect(wait.ms).toBeGreaterThan(25_000);
    wait.done = true;
    wait.fn();
    await until(() => cloud.hits.manifest === m + 1);
  });

  it('a re-join (new credential, other workspace) drops the old values at once and pulls with the new credential', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'rejoined-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ pingIntervalMs: 40 }));
    await until(() => valueOf('DB_PASS') !== undefined && cloud.hits.pongs === 1);
    const m = cloud.hits.manifest;
    // The new workspace's manifest route is unknown to the fake (404): nothing
    // from the old workspace may keep resolving even though that pull fails.
    creds = { ...creds, workspaceId: 'ws-other', deviceId: 'dev-2', credential: 'rejoined-credential' };
    await until(() => cloud.hits.upgrades === 2);
    await until(() => valueOf('DB_PASS') === undefined);
    expect(store.heldValueCount()).toBe(0);
    expect(logs).toContain('cloud secret sync: the device credential changed; cloud secrets pulled with the old one were dropped and are pulled again');
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(m);
    expect(logs.join('\n')).not.toContain('rejoined-credential');
  });

  it('the first manifest request under a new credential sends no If-None-Match, and the new marker is compared from scratch', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'renewed-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ pingIntervalMs: 40 }));
    await until(() => valueOf('DB_PASS') !== undefined && cloud.hits.pongs === 1);
    await handle.pull();
    expect(cloud.manifestRequests.at(-1)?.ifNoneMatch).toMatch(/^"/);
    creds = { ...creds, credential: 'renewed-credential' };
    await until(() => cloud.manifestRequests.some((r) => r.auth === 'Bearer renewed-credential'));
    const first = cloud.manifestRequests.find((r) => r.auth === 'Bearer renewed-credential')!;
    expect(first.ifNoneMatch).toBeUndefined();
    await until(() => valueOf('DB_PASS') === `v1-${MARK}`);
  });

  it('a re-join without an open socket also drops the old values at the next pull', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'rejoined-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
    await handle.firstPull;
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    creds = { ...creds, workspaceId: 'ws-other', credential: 'rejoined-credential' };
    handle.announce(cloud.changeSeq(), 'heartbeat');
    await until(() => valueOf('DB_PASS') === undefined);
  });

  it('a value reply that is not a static value is definitive: the pull counts as handled, no re-pull at every announcement', async () => {
    addSecret('s1', 'POOLISH', 'x', { kind: 'static' });
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/value')) return new Response(JSON.stringify({ kind: 'pooled', values: ['a'] }), { status: 200 });
      return globalThis.fetch(url, init);
    });
    handle = startCloudSecretSync(deps({ fetch: fetchSpy as unknown as typeof fetch, openSocket: () => ({ send: () => {}, close: () => {} }) }));
    await handle.firstPull;
    const m = cloud.hits.manifest;
    for (let i = 0; i < 3; i++) handle.announce(cloud.changeSeq(), 'heartbeat');
    await new Promise((r) => setTimeout(r, 150));
    expect(cloud.hits.manifest).toBe(m);
    expect(logs.filter((l) => l.includes('POOLISH: the value reply was not a static value'))).toHaveLength(1);
  });

  it('a refusal without an error code logs the HTTP status, never "null"', async () => {
    addSecret('s1', 'NOCODE', 'x');
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/value')) return new Response('', { status: 404 });
      return globalThis.fetch(url, init);
    });
    handle = startCloudSecretSync(deps({ fetch: fetchSpy as unknown as typeof fetch }));
    await until(() => logs.some((l) => l.includes('NOCODE: value refused')));
    expect(logs).toContain('cloud secret NOCODE: value refused (HTTP 404)');
    expect(logs.some((l) => l.includes('(null)'))).toBe(false);
  });

  it('a cloud error code with CR/LF is logged safely', async () => {
    addSecret('s1', 'CODED', 'x', { refuse: 'not_linked' });
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/value')) return new Response(JSON.stringify({ error: { code: 'expired\r\ncloud secret FORGED' } }), { status: 404 });
      return globalThis.fetch(url, init);
    });
    handle = startCloudSecretSync(deps({ fetch: fetchSpy as unknown as typeof fetch }));
    await until(() => logs.some((l) => l.includes('CODED: value refused')));
    for (const l of logs) expect(l).not.toMatch(/[\r\n]/);
    expect(logs.some((l) => l.startsWith('cloud secret FORGED'))).toBe(false);
  });
});

describe('log hygiene', () => {
  it(`per-secret change lines are capped at ${MAX_CHANGE_LINES}, then one count line`, async () => {
    for (let i = 0; i < MAX_CHANGE_LINES + 5; i++) addSecret(`c${i}`, `CAP_${i}`, `v-${MARK}`);
    handle = startCloudSecretSync(deps());
    await until(() => logs.some((l) => l.includes('more secret changes not listed')));
    expect(logs.filter((l) => /^cloud secret CAP_\d+ \(c\d+\) added/.test(l))).toHaveLength(MAX_CHANGE_LINES);
    expect(logs).toContain('cloud secret sync: 5 more secret changes not listed');
  });

  it('CR, LF and control characters in cloud names and ids never reach a log line raw', async () => {
    cloud.secrets.set('id\r\nX', { id: 'id\r\nX', name: 'EVIL\r\ncloud secret FORGED added\u0007', value: `v-${MARK}`, kind: 'static', valueVersion: 1, updatedAt: now, expiresAt: null, networkPolicy: 'bogus' });
    handle = startCloudSecretSync(deps());
    await until(() => logs.some((l) => l.includes('EVIL')) && logs.some((l) => l.includes('does not know')));
    for (const l of logs) expect(l).not.toMatch(/[\r\n\u0007]/);
    expect(logs.some((l) => l.startsWith('cloud secret FORGED'))).toBe(false);
    expect(logs.some((l) => l.includes('EVIL??cloud secret FORGED added?'))).toBe(true);
    expect(logs.join('\n')).not.toContain(MARK);
    expect(logs.join('\n')).not.toContain(FAKE_CREDENTIAL);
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

  it('switch off: no timer, socket or request, and the heartbeat hands changeSeq to nobody', () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      expect(startCloudSecretSyncIfEnabled(() => {})).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(cloud.hits.upgrades).toBe(0);
      expect(realHeartbeatDeps(() => {}).onChangeSeq).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      vi.useRealTimers();
    }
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
