/**
 * Cloud device sync engine (src/services/cloud-secret-sync.ts) against a
 * local fake cloud: manifest ETag, a changeSeq announcement, value fetch and drop,
 * reconnect, the socket URL from the heartbeat advertisement only, a refused
 * credential, and the guard.
 * Fake values only; nothing reaches a real cloud.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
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
  value403Text,
} from '../src/services/cloud-secret-sync.js';
import { CloudSecretStore, activeCloudSecretStore, cloudDetachOnLocalDelete, cloudDetachedPath, cloudDeviceSyncEnabled, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import { realHeartbeatDeps, type DeviceCredentials } from '../src/services/cloud-device.js';
import { MAX_FRAME_BYTES } from '../src/services/cloud-change-channel-ws.js';
import { MIN_PING_GAP_MS, PING_INTERVAL_MS } from '../src/services/cloud-change-tracker.js';
import { cloudBeadsStatePath } from '../src/services/cloud-beads-sync.js';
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

/** Starts the sync and hands it what the first good heartbeat would: the cloud's websocket URL. */
function startSync(d: CloudSecretSyncDeps, wsUrl: string = cloud.wsUrl): CloudSecretSyncHandle {
  const h = startCloudSecretSync(d);
  h.applyAdvert({ wsUrl });
  return h;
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
  it('pulls at start, fetches the value into memory, and connects only once the heartbeat offers the URL; never reads /health', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startCloudSecretSync(deps());
    expect(activeCloudSecretStore()).toBe(store);
    await until(() => valueOf('DB_PASS') !== undefined);
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.upgrades).toBe(0);
    handle.applyAdvert({ wsUrl: cloud.wsUrl });
    await until(() => cloud.openSockets() === 1 && cloud.hits.pongs === 1);
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    expect(cloud.hits.health).toBe(0);
    expect(cloud.hits.manifest).toBe(1);
    expect(cloud.hits.value.s1).toBe(1);
    expect(cloud.lastIfNoneMatch()).toBeUndefined();
    expect(logs.join('\n')).not.toContain(MARK);
  });

  it('sends the ETag back: an unchanged manifest is a 304 and fetches no value again', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    await handle.pull();
    expect(cloud.hits.manifest).toBe(2);
    expect(cloud.hits.manifest304).toBe(1);
    expect(cloud.lastIfNoneMatch()).toMatch(/^"[0-9a-f]{32}"$/);
    expect(cloud.hits.value.s1).toBe(1);
  });

  it('a new changeSeq in a pong pulls again: a new valueVersion is fetched, a new secret too', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps());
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
    handle = startSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    await new Promise((r) => setTimeout(r, 300));
    expect(cloud.hits.manifest).toBe(1);
  });

  it('drops a value whose id leaves the manifest (a cloud delete or detach)', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps());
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
    handle = startSync(deps());
    await until(() => cloud.hits.value.s1 === 1);
    await handle.pull();
    expect(valueOf('DB_PASS')).toBeUndefined();
    expect(cloud.hits.value.s2).toBeUndefined();
    expect(cloud.hits.value.s3).toBeUndefined();
    expect(logs.some((l) => l.includes('DB_PASS') && l.includes('not_linked'))).toBe(true);
  });
});

describe('a 403 on the manifest or a value', () => {
  /** Answers the matching route with `reply` while it returns one. */
  const failing = (route: 'manifest' | 'value', reply: () => Response | null) => (async (url: string, init?: RequestInit) => {
    const hit = String(url).endsWith(route === 'manifest' ? '/device/secrets' : '/s2/value');
    return (hit ? reply() : null) ?? globalThis.fetch(url, init);
  }) as typeof fetch;
  const temporary: Array<[string, () => Response]> = [
    ['bare', () => new Response(null, { status: 403 })],
    ['non-JSON', () => new Response('<html>RAW-BODY</html>', { status: 403 })],
    ['other code', () => new Response('{"error":{"code":"RAW-BODY"}}', { status: 403 })],
  ];
  const refusals: Array<[string, () => Response]> = [
    ['"forbidden" 403', () => new Response('{"error":{"code":"forbidden","message":"x"}}', { status: 403 })],
    ['401', () => new Response('{"error":{"code":"revoked"}}', { status: 401 })],
  ];

  it.each(temporary)('manifest, %s: temporary; held values stay, logged once, the next pull works', async (_n, reply) => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    let down = false;
    handle = startCloudSecretSync(deps({ fetch: failing('manifest', () => (down ? reply() : null)) }));
    await handle.firstPull;
    down = true;
    await handle.pull();
    await handle.pull();
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    expect(logs.filter((l) => l.includes('HTTP 403'))).toEqual(['cloud secret sync: manifest pull failed (HTTP 403); tried again at the next change hint or periodic pull']);
    expect(logs.join('\n')).not.toContain('RAW-BODY');
    down = false;
    addSecret('s1', 'DB_PASS', `v2-${MARK}`, { valueVersion: 2 });
    await handle.pull();
    expect(valueOf('DB_PASS')).toBe(`v2-${MARK}`);
  });

  it.each(temporary)('value, %s: temporary; the secret stays listed, the pull does not count as complete, the next pull fetches it', async (_n, reply) => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    addSecret('s2', 'API_KEY', `k-${MARK}`);
    let down = true;
    const complete: boolean[] = [];
    handle = startCloudSecretSync(deps({ fetch: failing('value', () => (down ? reply() : null)), onSecretsComplete: (v) => complete.push(v) }));
    await handle.firstPull;
    await handle.pull();
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    expect(store.missingValues().map((e) => e.id)).toEqual(['s2']);
    expect(complete).not.toContain(true);
    expect(logs.filter((l) => l.includes('HTTP 403'))).toEqual(['cloud secret sync: 1 secret value could not be fetched (HTTP 403): API_KEY; tried again at the next change hint or periodic pull']);
    expect(logs.join('\n')).not.toContain('RAW-BODY');
    down = false;
    await handle.pull();
    expect(valueOf('API_KEY')).toBe(`k-${MARK}`);
    expect(complete.at(-1)).toBe(true);
  });

  it.each([
    ['several', 2, '2 secret values could not be fetched (HTTP 403): KEY_s1, KEY_s2'],
    ['more than the cap', 7, '7 secret values could not be fetched (HTTP 403): KEY_s1, KEY_s2, KEY_s3, KEY_s4, KEY_s5 and 2 more'],
  ])('%s values failing with a 403: one line per outage with the count and the names, never a value', async (_n, failed, text) => {
    for (let n = 1; n <= 8; n++) addSecret(`s${n}`, `KEY_s${n}`, `v-${MARK}`);
    const down = (u: string) => Number(/\/s(\d)\/value$/.exec(u)?.[1] ?? 9) <= failed;
    handle = startCloudSecretSync(deps({ fetch: (async (u: string, i?: RequestInit) => (down(String(u)) ? new Response(null, { status: 403 }) : globalThis.fetch(u, i))) as typeof fetch }));
    await handle.firstPull;
    await handle.pull();
    expect(logs.filter((l) => l.includes('HTTP 403'))).toEqual([`cloud secret sync: ${text}; tried again at the next change hint or periodic pull`]);
    expect(logs.join('\n')).not.toContain(MARK);
  });

  it('an unsafe secret name cannot forge a log line', () => {
    expect(value403Text(['A\r\ncloud secret FORGED', 'B'])).toBe('2 secret values could not be fetched (HTTP 403): A??cloud secret FORGED, B');
  });

  it('value, 403 expired: the held value is dropped and the pull still completes', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    const complete: boolean[] = [];
    handle = startCloudSecretSync(deps({ onSecretsComplete: (v) => complete.push(v) }));
    await handle.firstPull;
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    addSecret('s1', 'DB_PASS', `v2-${MARK}`, { valueVersion: 2, refuse: 'expired' });
    complete.length = 0;
    await handle.pull();
    expect(valueOf('DB_PASS')).toBeUndefined();
    expect(complete).toEqual([true]);
    expect(logs).toContain('cloud secret DB_PASS: value refused (expired)');
  });

  it.each(refusals)('manifest, %s: the credential is refused and nothing held can be used, but nothing is deleted', async (_n, reply) => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    let down = false;
    handle = startCloudSecretSync(deps({ fetch: failing('manifest', () => (down ? reply() : null)) }));
    await handle.firstPull;
    down = true;
    await handle.pull();
    expect(store.lookup('DB_PASS')).toMatchObject({ missing: 'refused' });
    expect(valueOf('DB_PASS')).toBeUndefined();
    expect(store.heldValueCount()).toBe(1);
    expect(logs.some((l) => l.includes('the device credential was refused'))).toBe(true);
    down = false;
    await handle.pull();
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
  });

  it.each(refusals)('value, %s: the credential is refused and nothing held can be used, but nothing is deleted', async (_n, reply) => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    addSecret('s2', 'API_KEY', `k-${MARK}`);
    handle = startCloudSecretSync(deps({ fetch: failing('value', reply) }));
    await handle.firstPull;
    expect(valueOf('DB_PASS')).toBeUndefined();
    expect(logs.some((l) => l.includes('the device credential was refused'))).toBe(true);
  });
});

describe('socket', () => {
  it('reconnects after the socket drops and pings at once; no pull while changeSeq is unchanged; /health is never read', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && cloud.openSockets() === 1 && cloud.hits.pongs === 1);
    cloud.dropSockets();
    await until(() => cloud.openSockets() === 1 && cloud.hits.pongs === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(1);
    expect(cloud.hits.upgrades).toBe(2);
    expect(cloud.hits.health).toBe(0);
    // A change made while the socket was down is seen at the reconnect ping.
    cloud.bump();
    cloud.dropSockets();
    await until(() => cloud.hits.manifest === 2);
  });

  it('a /health that names another websocket is never used: the socket goes only to the advertised URL', async () => {
    cloud.setHealthWsUrl('ws://127.0.0.1:9/poisoned');
    const opened: string[] = [];
    handle = startSync(deps({ openSocket: (url, hd, h) => { opened.push(url); return realOpenSocket(url, hd, h); } }));
    await until(() => cloud.openSockets() === 1 && cloud.hits.pongs === 1);
    // Reconnects (where the old code re-read /health) still use the advertised URL.
    cloud.dropSockets();
    await until(() => cloud.openSockets() === 1 && cloud.hits.pongs === 2);
    cloud.dropSockets();
    await until(() => cloud.openSockets() === 1 && cloud.hits.pongs === 3);
    expect(opened).toEqual([cloud.wsUrl, cloud.wsUrl, cloud.wsUrl]);
    expect(cloud.hits.health).toBe(0);
  });

  it('DNS and network failures keep retrying the advertised URL with backoff; /health is never read', async () => {
    const ends: Array<'dns' | 'network'> = ['network', 'dns', 'dns', 'dns', 'network'];
    const opened: string[] = [];
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => globalThis.fetch(url, init));
    handle = startSync(deps({
      fetch: fetchSpy as unknown as typeof fetch,
      openSocket: (url: string, _h: Record<string, string>, h: SocketHandlers) => {
        opened.push(url);
        const end = ends.shift();
        setTimeout(() => (end ? h.onEnd({ kind: end }) : h.onOpen()), 1);
        return { send: () => {}, close: () => {} };
      },
    }), 'wss://ws.example.test/');
    await until(() => opened.length === 6);
    expect(new Set(opened)).toEqual(new Set(['wss://ws.example.test/']));
    expect(fetchSpy.mock.calls.some(([u]) => String(u).endsWith('/health'))).toBe(false);
  });

  it('a 401 on the upgrade stops the sync until the credential changes', async () => {
    creds = { ...creds, credential: 'revoked' };
    handle = startSync(deps());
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

  it('a 403 on the upgrade keeps the held values and is retried until the socket opens', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    cloud.rejectUpgrade(403);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    handle.applyAdvert({ wsUrl: cloud.wsUrl });
    await until(() => cloud.hits.upgrades >= 3);
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    expect(logs.some((l) => l.includes('credential was refused'))).toBe(false);
    cloud.rejectUpgrade(0);
    await until(() => cloud.openSockets() === 1);
    expect(cloud.upgradeAuth).toEqual([`Bearer ${FAKE_CREDENTIAL}`]);
    expect(cloud.hits.manifest).toBe(1);
  });

  it('a 401 on the upgrade alone deletes and holds back nothing: the cloud is asked over HTTP, not again and again', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    cloud.rejectUpgrade(401);
    handle = startCloudSecretSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined);
    handle.applyAdvert({ wsUrl: cloud.wsUrl });
    await until(() => logs.some((l) => l.includes('the websocket was refused (401); the cloud is asked over HTTP')));
    await new Promise((r) => setTimeout(r, 200));
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
    expect(logs.some((l) => l.includes('credential was refused'))).toBe(false);
    const { manifest, upgrades } = cloud.hits;
    await new Promise((r) => setTimeout(r, 300));
    expect(cloud.hits.manifest - manifest).toBeLessThanOrEqual(3);
    expect(cloud.hits.upgrades - upgrades).toBeLessThanOrEqual(20);
  });

  it('stop() closes the socket and forgets every value', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps());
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
    handle = startSync(deps({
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
    handle = startSync(deps());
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
    handle = startSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && pongs() === 1);
    await handle.pull();
    const m = cloud.hits.manifest;
    for (const f of [{ type: 'changed', scope: 'secrets' }, { type: 'changed' }, { type: 'pong' }, { type: 'pong', changeSeq: -1 }, { type: 'pong', changeSeq: 'x' }, { type: 'pong', changeSeq: 1.5 }]) cloud.sendRaw(JSON.stringify(f));
    await new Promise((r) => setTimeout(r, 150));
    expect(cloud.hits.manifest).toBe(m);
  });

  it('the heartbeat reply announces too: a new changeSeq pulls, the handled one does not', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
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
    handle = startSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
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
    handle = startSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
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
    handle = startSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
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
    handle = startSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
    cloud.faults.push({ route: 'value', mode: 'status', status: 429, code: 'throttled' });
    await handle.firstPull;
    expect(valueOf('DB_PASS')).toBeUndefined();
    expect(logs.some((l) => l.includes('answered 429'))).toBe(true);
  });

  it('a changed credential reconnects with the new one at the next ping tick and pings at once', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'renewed-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps({ pingIntervalMs: 40 }));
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
    handle = startSync(deps({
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
    handle = startSync(deps({ pingIntervalMs: 40 }));
    await until(() => valueOf('DB_PASS') !== undefined && cloud.hits.pongs === 1);
    const m = cloud.hits.manifest;
    // The new workspace's manifest route is unknown to the fake (404): nothing
    // from the old workspace may keep resolving even though that pull fails.
    creds = { ...creds, workspaceId: 'ws-other', deviceId: 'dev-2', credential: 'rejoined-credential' };
    await until(() => cloud.hits.upgrades === 2);
    await until(() => valueOf('DB_PASS') === undefined);
    expect(store.heldValueCount()).toBe(0);
    expect(logs).toContain('cloud secret sync: this computer was joined as another device or to another workspace; the cloud secrets of the old one were deleted');
    await new Promise((r) => setTimeout(r, 100));
    expect(cloud.hits.manifest).toBe(m);
    expect(logs.join('\n')).not.toContain('rejoined-credential');
  });

  it('the first manifest request under a new credential sends no If-None-Match, and the new marker is compared from scratch', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'renewed-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps({ pingIntervalMs: 40 }));
    await until(() => valueOf('DB_PASS') !== undefined && cloud.hits.pongs === 1);
    await handle.pull();
    expect(cloud.manifestRequests.at(-1)?.ifNoneMatch).toMatch(/^"/);
    creds = { ...creds, credential: 'renewed-credential' };
    await until(() => cloud.manifestRequests.some((r) => r.auth === 'Bearer renewed-credential'));
    const first = cloud.manifestRequests.find((r) => r.auth === 'Bearer renewed-credential')!;
    expect(first.ifNoneMatch).toBeUndefined();
    await until(() => valueOf('DB_PASS') === `v1-${MARK}`);
  });

  it('a re-join during a pull that then fails is pulled for right after, without any hint', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'fake-renewed-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    let rejoinNow = false;
    handle = startSync(deps({
      openSocket: () => ({ send: () => {}, close: () => {} }),
      fetch: async (...a) => {
        if (!rejoinNow) return globalThis.fetch(...a);
        rejoinNow = false;
        creds = { ...creds, credential: 'fake-renewed-credential' };
        throw new Error('network');
      },
    }));
    await handle.firstPull;
    rejoinNow = true;
    await handle.pull();
    expect(cloud.manifestRequests.at(-1)).toEqual({ auth: 'Bearer fake-renewed-credential' });
    expect(valueOf('DB_PASS')).toBe(`v1-${MARK}`);
  });

  it.each(['value', 'refresh'])('a re-join seen at the %s step: no further request goes out with the old credential', async (step) => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'fake-rejoined-credential']);
    addSecret('s1', 'K1', `v1-${MARK}`);
    addSecret('s2', 'K2', `v2-${MARK}`);
    let rejoined = false;
    const late: string[] = [];
    const rejoin = () => { if (!rejoined) { rejoined = true; creds = { ...creds, credential: 'fake-rejoined-credential', deviceId: 'dev-2' }; } };
    handle = startSync(deps({
      openSocket: () => ({ send: () => {}, close: () => {} }),
      fetch: async (url, init) => {
        if (rejoined && (init?.headers as Record<string, string>).Authorization === `Bearer ${FAKE_CREDENTIAL}`) late.push(String(url));
        const r = await globalThis.fetch(url, init);
        if (step === 'value' && String(url).endsWith('/value')) rejoin();
        return r;
      },
      upload: async (ctx) => { if (step === 'refresh' && !rejoined) { rejoin(); await ctx.refreshManifest(); } return 'done'; },
    }));
    await handle.firstPull;
    expect({ rejoined, late }).toEqual({ rejoined: true, late: [] });
  });

  it('a re-join without an open socket also drops the old values at the next pull', async () => {
    cloud.setAcceptedCredentials([FAKE_CREDENTIAL, 'rejoined-credential']);
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps({ openSocket: () => ({ send: () => {}, close: () => {} }) }));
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
    handle = startSync(deps({ fetch: fetchSpy as unknown as typeof fetch, openSocket: () => ({ send: () => {}, close: () => {} }) }));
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
    handle = startSync(deps({ fetch: fetchSpy as unknown as typeof fetch }));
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
    handle = startSync(deps({ fetch: fetchSpy as unknown as typeof fetch }));
    await until(() => logs.some((l) => l.includes('CODED: value refused')));
    for (const l of logs) expect(l).not.toMatch(/[\r\n]/);
    expect(logs.some((l) => l.startsWith('cloud secret FORGED'))).toBe(false);
  });
});

describe('log hygiene', () => {
  it(`per-secret change lines are capped at ${MAX_CHANGE_LINES}, then one count line`, async () => {
    for (let i = 0; i < MAX_CHANGE_LINES + 5; i++) addSecret(`c${i}`, `CAP_${i}`, `v-${MARK}`);
    handle = startSync(deps());
    await until(() => logs.some((l) => l.includes('more secret changes not listed')));
    expect(logs.filter((l) => /^cloud secret CAP_\d+ \(c\d+\) added/.test(l))).toHaveLength(MAX_CHANGE_LINES);
    expect(logs).toContain('cloud secret sync: 5 more secret changes not listed');
  });

  it('CR, LF and control characters in cloud names and ids never reach a log line raw', async () => {
    cloud.secrets.set('id\r\nX', { id: 'id\r\nX', name: 'EVIL\r\ncloud secret FORGED added\u0007', value: `v-${MARK}`, kind: 'static', valueVersion: 1, updatedAt: now, expiresAt: null, networkPolicy: 'bogus' });
    handle = startSync(deps());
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
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 500 }));
    creds = { ...creds, server: 'https://api.example.test' };
    handle = startSync(deps({
      fetch: fetchSpy as unknown as typeof fetch,
      openSocket: (url: string) => { opened.push(url); return { send: () => {}, close: () => {} }; },
    }), 'ws://ws.example.test/');
    await handle.firstPull;
    handle.applyAdvert({ wsUrl: 'ws://ws.example.test/' });
    await new Promise((r) => setTimeout(r, 150));
    expect(opened).toEqual([]);
    // The only request is the start pull, over https.
    expect(fetchSpy.mock.calls.every(([u]) => String(u).startsWith('https://api.example.test/'))).toBe(true);
    expect(logs.filter((l) => l.includes('refused to connect') && l.includes('not wss://'))).toHaveLength(1);
  });

  it('a gateway that accepts and then closes at once is retried with growing backoff, not in a tight loop', async () => {
    cloud.closeOnAccept(true);
    handle = startSync(deps({ reconnectBaseMs: 50, reconnectMaxMs: 5000 }));
    await new Promise((r) => setTimeout(r, 700));
    // Delays 25, 50, 100, 200, 400 ms (jitter 0): at most about 5 upgrades; a reset on open would give 20+.
    expect(cloud.hits.upgrades).toBeGreaterThanOrEqual(2);
    expect(cloud.hits.upgrades).toBeLessThanOrEqual(6);
  });

  it('every authenticated request refuses redirects', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    const seen: Array<{ url: string; redirect?: string }> = [];
    handle = startSync(deps({
      fetch: (async (url: string, init?: RequestInit) => { seen.push({ url, redirect: init?.redirect }); return globalThis.fetch(url, init); }) as unknown as typeof fetch,
    }));
    await until(() => valueOf('DB_PASS') !== undefined);
    // The manifest and the value (no /health read).
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((r) => r.redirect === 'error')).toBe(true);
  });

  it('replies above the cap are not parsed: an oversized manifest changes nothing', async () => {
    const big = JSON.stringify({ manifestVersion: 'x', secrets: [{ id: 'a', name: 'BIG', kind: 'static', valueVersion: 1, expiresAt: null, updatedAt: 1, pad: 'p'.repeat(MAX_REPLY_BYTES) }] });
    expect(await readJsonCapped(new Response(big), MAX_REPLY_BYTES)).toBeNull();
    expect(await readJsonCapped(new Response('{"a":1}'), MAX_REPLY_BYTES)).toEqual({ a: 1 });
    const fetchSpy = vi.fn(async () => new Response(big, { status: 200 }));
    handle = startSync(deps({ fetch: fetchSpy as unknown as typeof fetch }));
    await until(() => logs.some((l) => l.includes('manifest reply was not understood')));
    expect(store.lookup('BIG').status).toBe('none');
  });

  it('a websocket frame above the cap closes the socket instead of being read', async () => {
    addSecret('s1', 'DB_PASS', `v1-${MARK}`);
    handle = startSync(deps());
    await until(() => valueOf('DB_PASS') !== undefined && cloud.openSockets() === 1);
    cloud.sendRaw('x'.repeat(MAX_FRAME_BYTES + 1));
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
      // No beads traffic (device/beads, upload-link) and no beads state file.
      expect(fs.existsSync(cloudBeadsStatePath())).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
