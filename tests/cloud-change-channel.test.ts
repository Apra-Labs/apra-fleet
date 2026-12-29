/**
 * Change channels (src/services/cloud-change-channel.ts and
 * cloud-change-channel-ws.ts): the sync and the tracker take hints from any
 * channel, the selection by cloud.changeChannel, and each channel's health.
 * Against a local fake cloud; nothing reaches a real cloud.
 */
import fs from 'node:fs';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { startCloudSecretSync, realOpenSocket, type CloudSecretSyncDeps, type CloudSecretSyncHandle, type SocketHandlers } from '../src/services/cloud-secret-sync.js';
import { createHeartbeatChannel, readChannelAdvert, resolveChangeChannels, type ChangeChannel, type ChannelGate, type ChannelHealth } from '../src/services/cloud-change-channel.js';
import { createWsChannel, MAX_COMMAND_BYTES, MAX_FRAME_BYTES } from '../src/services/cloud-change-channel-ws.js';
import { PING_INTERVAL_MS, resolvePingIntervalMs } from '../src/services/cloud-change-tracker.js';
import { CloudSecretStore, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import { startDeviceHeartbeat, type DeviceCredentials, type DeviceFacts } from '../src/services/cloud-device.js';
import { startFakeCloud, FAKE_CREDENTIAL, FAKE_WS, type FakeCloud } from './helpers/fake-cloud-device-sync.js';

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 120));

let cloud: FakeCloud;
let tmp: string;
let store: CloudSecretStore;
let logs: string[];
let creds: DeviceCredentials;
let handle: CloudSecretSyncHandle | null;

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

/** A channel of an unknown transport: hints are whatever the test emits. */
function fakeChannel() {
  let cb: ((s: unknown) => void) | null = null;
  const calls = { start: 0, stop: 0 };
  const channel: ChangeChannel = {
    name: 'fake-broker',
    kind: 'fake-broker',
    start: () => { calls.start++; },
    stop: () => { calls.stop++; },
    onHint: (f) => { cb = f; },
    health: (): ChannelHealth => ({ name: 'fake-broker', state: 'connected', lastHintAt: null }),
  };
  return { channel, calls, emit: (s: unknown) => cb?.(s) };
}

beforeEach(async () => {
  cloud = await startFakeCloud();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-channel-'));
  store = new CloudSecretStore({ detachFile: path.join(tmp, 'cloud-detached-secrets.json') });
  logs = [];
  handle = null;
  creds = { server: cloud.server, workspaceId: FAKE_WS, deviceId: 'dev-1', installId: 'inst-1', credential: FAKE_CREDENTIAL };
  cloud.secrets.set('s1', { id: 's1', name: 'DB_PASS', value: 'fake-v1', kind: 'static', valueVersion: 1, updatedAt: Date.now(), expiresAt: null });
});

afterEach(async () => {
  handle?.stop();
  setActiveCloudSecretStore(null);
  await cloud.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('any channel drives the tracker', () => {
  it('a fake channel: a new changeSeq pulls, the handled one does not; started once, stopped with the sync; no socket, no /health', async () => {
    const f = fakeChannel();
    handle = startCloudSecretSync(deps({ channels: [f.channel] }));
    await handle.firstPull;
    expect(f.calls.start).toBe(1);
    const m = cloud.hits.manifest;
    f.emit(cloud.changeSeq());
    await settle();
    expect(cloud.hits.manifest).toBe(m);
    f.emit(cloud.bump());
    await until(() => cloud.hits.manifest === m + 1);
    expect(logs).toContain(`cloud secret sync: changeSeq ${cloud.changeSeq()} (from the fake-broker) differs from the last handled ${cloud.changeSeq() - 1}; pulling in 0s`);
    expect(cloud.hits.health).toBe(0);
    expect(cloud.hits.upgrades).toBe(0);
    handle.stop();
    handle = null;
    expect(f.calls.stop).toBe(1);
    f.emit(cloud.bump());
    await settle();
    expect(cloud.hits.manifest).toBe(m + 1);
  });

  it('a refused credential reaches every channel (refresh)', async () => {
    const f = fakeChannel();
    let refreshed = 0;
    f.channel.refresh = () => { refreshed++; };
    creds = { ...creds, credential: 'revoked' };
    handle = startCloudSecretSync(deps({ channels: [f.channel] }));
    await handle.firstPull;
    expect(logs.some((l) => l.includes('refused (401)'))).toBe(true);
    expect(refreshed).toBeGreaterThanOrEqual(2);
  });
});

describe('manifest failure log', () => {
  it('failure, success, failure: each failure run is logged', async () => {
    const f = fakeChannel();
    cloud.faults.push({ route: 'manifest', mode: 'status', status: 500, code: 'boom' });
    handle = startCloudSecretSync(deps({ channels: [f.channel] }));
    await handle.firstPull;
    const line = 'cloud secret sync: manifest pull failed (HTTP 500); tried again at the next change hint or periodic pull';
    expect(logs.filter((l) => l === line)).toHaveLength(1);
    await handle.pull();
    expect(store.heldValueCount()).toBe(1);
    cloud.faults.push({ route: 'manifest', mode: 'status', status: 500, code: 'boom' });
    await handle.pull();
    expect(logs.filter((l) => l === line)).toHaveLength(2);
  });
});

describe('selection by cloud.changeChannel', () => {
  it('resolves ws, heartbeat, both and absent; anything else is logged and falls back to both', () => {
    const out: string[] = [];
    const log = (m: string) => out.push(m);
    expect(resolveChangeChannels(undefined, log)).toEqual(['ws', 'heartbeat']);
    expect(resolveChangeChannels('both', log)).toEqual(['ws', 'heartbeat']);
    expect(resolveChangeChannels('ws', log)).toEqual(['ws']);
    expect(resolveChangeChannels('heartbeat', log)).toEqual(['heartbeat']);
    expect(out).toEqual([]);
    expect(resolveChangeChannels('mqtt\r\n', log)).toEqual(['ws', 'heartbeat']);
    expect(resolveChangeChannels(5, log)).toEqual(['ws', 'heartbeat']);
    expect(out).toEqual([
      'cloud secret sync: config cloud.changeChannel "mqtt??" is not "ws", "heartbeat" or "both"; using both',
      'cloud secret sync: config cloud.changeChannel number is not "ws", "heartbeat" or "both"; using both',
    ]);
  });

  it('"heartbeat": no /health and no socket; heartbeat hints pull', async () => {
    handle = startCloudSecretSync(deps({ changeChannel: 'heartbeat' }));
    await handle.firstPull;
    expect(handle.heartbeatFeed).toBeTypeOf('function');
    const m = cloud.hits.manifest;
    handle.heartbeatFeed!(cloud.bump());
    await until(() => cloud.hits.manifest === m + 1);
    await settle();
    expect(cloud.hits.health).toBe(0);
    expect(cloud.hits.upgrades).toBe(0);
  });

  it('"ws": the socket pings; the heartbeat has no feed, so its hints never reach the tracker', async () => {
    handle = startCloudSecretSync(deps({ changeChannel: 'ws' }));
    handle.applyAdvert({ wsUrl: cloud.wsUrl });
    await until(() => cloud.hits.pongs === 1);
    expect(handle.heartbeatFeed).toBeUndefined();
  });

  it('default (absent) and a bad value: both channels', async () => {
    handle = startCloudSecretSync(deps({ changeChannel: 'redis' }));
    handle.applyAdvert({ wsUrl: cloud.wsUrl });
    await until(() => cloud.hits.pongs === 1);
    expect(handle.heartbeatFeed).toBeTypeOf('function');
    expect(logs).toContain('cloud secret sync: config cloud.changeChannel "redis" is not "ws", "heartbeat" or "both"; using both');
  });
});

describe('channel health', () => {
  const gate = (over: Partial<ChannelGate> = {}): ChannelGate => ({
    creds: () => creds,
    isRefused: () => false,
    refuse: () => {},
    credentialChanged: () => {},
    ...over,
  });

  it('ws: idle, then connecting, connected after open with a hint time; refused after a 401 upgrade', async () => {
    let h: SocketHandlers | null = null;
    const base = { log: (m: string) => logs.push(m), setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>), setInterval: () => 0, clearInterval: () => {}, random: () => 0 };
    let refusedWith = 0;
    const ws = createWsChannel({ ...base, gate: gate({ refuse: (_c, s) => { refusedWith = s; } }), openSocket: (_u, _hd, handlers) => { h = handlers; return { send: () => {}, close: () => {} }; } });
    let hints: unknown[] = [];
    ws.onHint((s) => hints.push(s));
    expect(ws.health().state).toBe('idle');
    ws.start();
    await settle();
    // Started but not offered: no socket.
    expect(h).toBeNull();
    expect(ws.health().state).toBe('idle');
    ws.configure!({ kind: 'ws', url: 'wss://ws.example.test/' });
    await until(() => h !== null);
    expect(ws.health().state).toBe('connecting');
    h!.onOpen();
    expect(ws.health()).toMatchObject({ name: 'ws', state: 'connected', lastHintAt: null });
    h!.onMessage('{"type":"pong","changeSeq":3}');
    expect(hints).toEqual([3]);
    expect(ws.health().lastHintAt).not.toBeNull();
    h!.onEnd({ kind: 'http', status: 401 });
    expect(refusedWith).toBe(401);
    expect(ws.health().state).toBe('refused');
    ws.stop();
    expect(ws.health().state).toBe('stopped');
    hints = [];
  });

  it('ws: a 403 upgrade is temporary: never refused, retried with a growing backoff and the same credential', () => {
    let refusals = 0;
    const opened: string[] = [];
    let h: SocketHandlers | null = null;
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const ws = createWsChannel({
      gate: gate({ refuse: () => { refusals++; } }),
      log: (m: string) => logs.push(m),
      setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      random: () => 1,
      openSocket: (_u, hd, handlers) => { opened.push(hd.Authorization); h = handlers; return { send: () => {}, close: () => {} }; },
    });
    ws.configure!({ kind: 'ws', url: 'wss://ws.example.test/' });
    ws.start();
    for (let i = 0; i < 3; i++) {
      h!.onEnd({ kind: 'http', status: 403 });
      expect(ws.health().state).toBe('connecting');
      timers.at(-1)!.fn();
    }
    expect(refusals).toBe(0);
    expect(timers.map((t) => t.ms)).toEqual([1000, 2000, 4000]);
    expect(opened).toEqual(Array(4).fill(`Bearer ${FAKE_CREDENTIAL}`));
    ws.stop();
  });

  it('ws: drops a socket whose credential was refused, and reconnects only with a new credential', async () => {
    let refusedCred: string | null = null;
    const opened: string[] = [];
    let closed = 0;
    const handlers: SocketHandlers[] = [];
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const ws = createWsChannel({
      gate: gate({ isRefused: (c) => c === refusedCred }),
      log: (m: string) => logs.push(m),
      setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      random: () => 0,
      openSocket: (_u, hd, h) => { opened.push(hd.Authorization); handlers.push(h); return { send: () => {}, close: () => { closed++; } }; },
    });
    ws.configure!({ kind: 'ws', url: 'wss://ws.example.test/' });
    ws.start();
    await until(() => handlers.length === 1);
    handlers[0].onOpen();
    expect(ws.health().state).toBe('connected');
    refusedCred = FAKE_CREDENTIAL;
    ws.refresh!();
    expect(closed).toBe(1);
    expect(ws.health().state).toBe('refused');
    expect(timers.at(-1)!.ms).toBe(5 * 60 * 1000);
    // Still the refused credential at the re-check: no new socket.
    timers.at(-1)!.fn();
    await settle();
    expect(handlers).toHaveLength(1);
    creds = { ...creds, credential: 'renewed' };
    timers.at(-1)!.fn();
    await until(() => handlers.length === 2);
    expect(opened).toEqual([`Bearer ${FAKE_CREDENTIAL}`, 'Bearer renewed']);
    ws.stop();
  });

  it('heartbeat: passes hints only while started; lastHintAt is set by a hint', () => {
    const hb = createHeartbeatChannel(() => 42);
    const got: unknown[] = [];
    hb.channel.onHint((s) => got.push(s));
    hb.feed(1);
    expect(got).toEqual([]);
    hb.channel.start();
    hb.feed(2);
    expect(got).toEqual([2]);
    expect(hb.channel.health()).toEqual({ name: 'heartbeat', state: 'connected', lastHintAt: 42 });
    hb.channel.stop();
    hb.feed(3);
    expect(got).toEqual([2]);
    expect(hb.channel.health().state).toBe('stopped');
  });
});

describe('ping interval from the heartbeat reply', () => {
  it('resolves: in range kept, clamped to 15..540 s, absent or non-numeric gives 300 s', () => {
    expect(PING_INTERVAL_MS).toBe(300_000);
    expect(resolvePingIntervalMs(120)).toBe(120_000);
    expect(resolvePingIntervalMs(60)).toBe(60_000);
    expect(resolvePingIntervalMs(540)).toBe(540_000);
    expect(resolvePingIntervalMs(15)).toBe(15_000);
    expect(resolvePingIntervalMs(5)).toBe(15_000);
    expect(resolvePingIntervalMs(-1)).toBe(15_000);
    expect(resolvePingIntervalMs(9999)).toBe(540_000);
    expect(resolvePingIntervalMs(undefined)).toBe(300_000);
    expect(resolvePingIntervalMs(null)).toBe(300_000);
    expect(resolvePingIntervalMs('120')).toBe(300_000);
    expect(resolvePingIntervalMs(Number.NaN)).toBe(300_000);
    expect(resolvePingIntervalMs(Number.POSITIVE_INFINITY)).toBe(300_000);
  });

  it('the sync logs each change once (value only) and hands the period to every channel', async () => {
    const f = fakeChannel();
    const got: number[] = [];
    f.channel.setPingIntervalMs = (ms) => { got.push(ms); return true; };
    handle = startCloudSecretSync(deps({ channels: [f.channel] }));
    await handle.firstPull;
    for (const v of [undefined, 120, 120, 10, 9999, 'fast']) handle.applyAdvert({ pingIntervalSec: v });
    expect(got).toEqual([120_000, 15_000, 540_000, 300_000]);
    expect(logs.filter((l) => l.includes('ping interval'))).toEqual([
      'cloud secret sync: ping interval is now 120s',
      'cloud secret sync: ping interval is now 15s',
      'cloud secret sync: ping interval is now 540s',
      'cloud secret sync: ping interval is now 300s',
    ]);
  });

  it('ws: a new period re-arms the ping on the same socket, timed from the last ping', async () => {
    const clock = manualClock();
    const handlers: SocketHandlers[] = [];
    let sent = 0;
    const ws = createWsChannel({
      gate: { creds: () => creds, isRefused: () => false, refuse: () => {}, credentialChanged: () => {} },
      log: (m: string) => logs.push(m),
      ...clock.timers,
      random: () => 0,
      now: clock.now,
      openSocket: (_u, _hd, h) => { handlers.push(h); return { send: () => { sent++; }, close: () => {} }; },
    });
    // Not offered yet: not in use.
    expect(ws.setPingIntervalMs!(120_000)).toBe(false);
    ws.configure!({ kind: 'ws', url: 'wss://ws.example.test/' });
    ws.start();
    await until(() => handlers.length === 1);
    handlers[0].onOpen();
    expect(sent).toBe(1);
    clock.advance(100_000);
    // 100 s after the last ping, a 60 s period pings at once, then every 60 s.
    expect(ws.setPingIntervalMs!(60_000)).toBe(true);
    clock.advance(0);
    expect(sent).toBe(2);
    clock.advance(60_000);
    expect(sent).toBe(3);
    expect(handlers).toHaveLength(1);
    ws.stop();
  });

  it('ws: a pong hands on ordersSeq and its own period; an older pong changes neither', () => {
    let h: SocketHandlers | null = null;
    const ws = createWsChannel({
      gate: { creds: () => creds, isRefused: () => false, refuse: () => {}, credentialChanged: () => {} },
      log: () => {}, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
      openSocket: (_u, _hd, handlers) => { h = handlers; return { send: () => {}, close: () => {} }; },
    });
    const hints: unknown[][] = [];
    const paces: unknown[] = [];
    ws.onHint((...a) => hints.push(a));
    ws.onPace!((v) => paces.push(v));
    ws.configure!({ kind: 'ws', url: 'wss://ws.example.test/' });
    ws.start();
    h!.onOpen();
    for (const m of [{ changeSeq: 1 }, { changeSeq: 1, beadsSeq: 2 }, { changeSeq: 1, beadsSeq: 2, ordersSeq: 3, pingIntervalSec: 15 }, { changeSeq: 1, ordersSeq: 0 }]) h!.onMessage(JSON.stringify({ type: 'pong', ...m }));
    h!.onMessage(JSON.stringify({ type: 'cmd', ordersSeq: 9, pingIntervalSec: 20 }));
    expect(hints).toEqual([[1], [1, 2], [1, 2, 3], [1, undefined, 0]]);
    expect(paces).toEqual([15]);
    ws.stop();
  });

  it('the period of a pong counts from then on (clamped); ordersSeq goes to the orders only, every time, and never pulls', async () => {
    const f = fakeChannel();
    const got: number[] = [];
    let pace: (v: unknown) => void = () => {};
    let hint: (...a: unknown[]) => void = () => {};
    const markers: unknown[] = [];
    f.channel.setPingIntervalMs = (ms) => { got.push(ms); return true; };
    f.channel.onPace = (cb) => { pace = cb; };
    f.channel.onHint = (cb) => { hint = cb as never; };
    let ended = 0;
    handle = startCloudSecretSync(deps({ channels: [f.channel], orders: { marker: (v) => { markers.push(v); }, stop: () => { ended++; } } }));
    await handle.firstPull;
    const pulls = cloud.hits.manifest;
    pace(15); pace(3); pace(60); pace(60);
    expect(got).toEqual([15_000, 60_000]);
    hint(cloud.changeSeq(), undefined, 5); hint(cloud.changeSeq(), 1, 5); hint(cloud.changeSeq(), 1); hint(cloud.changeSeq());
    expect(markers).toEqual([5, 5]);
    await settle();
    expect(cloud.hits.manifest).toBe(pulls);
    handle.stop();
    pace(120); hint(1, 1, 6);
    expect([got.length, markers.length, ended]).toEqual([2, 2, 1]);
  });

  it('ws: a period that changes at every heartbeat (2 min) still pings', async () => {
    const clock = manualClock();
    const handlers: SocketHandlers[] = [];
    let sent = 0;
    const ws = createWsChannel({
      gate: { creds: () => creds, isRefused: () => false, refuse: () => {}, credentialChanged: () => {} },
      log: (m: string) => logs.push(m),
      ...clock.timers,
      random: () => 0,
      now: clock.now,
      openSocket: (_u, _hd, h) => { handlers.push(h); return { send: () => { sent++; }, close: () => {} }; },
    });
    ws.setPingIntervalMs!(180_000);
    ws.configure!({ kind: 'ws', url: 'wss://ws.example.test/' });
    ws.start();
    await until(() => handlers.length === 1);
    handlers[0].onOpen();
    for (let i = 0; i < 10; i++) {
      clock.advance(120_000);
      ws.setPingIntervalMs!(i % 2 === 0 ? 240_000 : 180_000);
    }
    // 20 minutes with periods of 3 to 4 minutes: at least 5 pings after the first.
    expect(sent).toBeGreaterThanOrEqual(6);
    ws.stop();
  });

  it('heartbeat only: a new period is kept but not logged (no channel pings)', async () => {
    handle = startCloudSecretSync(deps());
    await handle.firstPull;
    handle.applyAdvert({ pingIntervalSec: 120 });
    handle.applyAdvert({ pingIntervalSec: 200 });
    expect(logs.some((l) => l.includes('ping interval'))).toBe(false);
    handle.applyAdvert({ wsUrl: cloud.wsUrl, pingIntervalSec: 90 });
    expect(logs).toContain('cloud secret sync: ping interval is now 90s');
  });
});

/** Timers on a hand-moved clock: advance(ms) runs what falls due, in order. */
function manualClock() {
  let t = 1_000_000;
  let nextId = 1;
  const due = new Map<number, { at: number; fn: () => void; every?: number }>();
  const add = (fn: () => void, ms: number, every?: number) => { const id = nextId++; due.set(id, { at: t + ms, fn, every }); return id; };
  return {
    now: () => t,
    timers: {
      setTimeout: (fn: () => void, ms: number) => add(fn, ms),
      clearTimeout: (id: unknown) => { due.delete(id as number); },
      setInterval: (fn: () => void, ms: number) => add(fn, ms, ms),
      clearInterval: (id: unknown) => { due.delete(id as number); },
    },
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void; every?: number }] | null = null;
        for (const e of due) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        const [id, e] = next;
        t = e.at;
        if (e.every) e.at += e.every; else due.delete(id);
        e.fn();
      }
      t = end;
    },
  };
}

describe('the cloud channel advertisement', () => {
  const WS_A = 'wss://ws-a.example.test/s';
  const WS_B = 'wss://ws-b.example.test/s';
  const advert = (rev: number, url: string | null, ping = 300) => ({
    channels: { v: 1, rev, pingIntervalSec: ping, hint: url ? [{ kind: 'ws', url }, { kind: 'heartbeat' }] : [{ kind: 'heartbeat' }], msg: url ? [{ kind: 'ws', url }] : [] },
    ...(url ? { wsUrl: url } : {}),
    pingIntervalSec: ping,
  });
  const recordingDeps = (opened: string[], over: Partial<CloudSecretSyncDeps> = {}) => deps({
    openSocket: (url) => { opened.push(url); return { send: () => {}, close: () => {} }; },
    ...over,
  });

  it('reads channels first, then the top-level fields, then nothing; unknown kinds and bad URLs are skipped', () => {
    expect(readChannelAdvert(advert(3, WS_A, 120))).toEqual({ source: 'channels', rev: 3, hint: [{ kind: 'ws', url: WS_A }, { kind: 'heartbeat' }], pingIntervalSec: 120 });
    // channels wins over a different top-level URL.
    expect(readChannelAdvert({ ...advert(1, WS_A), wsUrl: WS_B }).hint[0]).toEqual({ kind: 'ws', url: WS_A });
    // An unreadable channels object falls back to the top-level fields.
    expect(readChannelAdvert({ channels: { v: 2, rev: 1, hint: [] }, wsUrl: WS_B, pingIntervalSec: 90 })).toEqual({ source: 'top-level', rev: null, hint: [{ kind: 'ws', url: WS_B }, { kind: 'heartbeat' }], pingIntervalSec: 90 });
    expect(readChannelAdvert({ channels: { v: 1, rev: 1, hint: [{ kind: 'mqtt', url: 'x' }, { kind: 'ws', url: 'https://x' }, { kind: 'ws' }] } }).hint).toEqual([{ kind: 'heartbeat' }]);
    expect(readChannelAdvert({ pingIntervalSec: 300 })).toEqual({ source: 'top-level', rev: null, hint: [{ kind: 'heartbeat' }], pingIntervalSec: 300 });
    expect(readChannelAdvert({})).toEqual({ source: 'none', rev: null, hint: [{ kind: 'heartbeat' }], pingIntervalSec: undefined });
    expect(readChannelAdvert(undefined).source).toBe('none');
  });

  it('no socket before the first advertisement, and the socket goes to the advertised URL', async () => {
    const opened: string[] = [];
    handle = startCloudSecretSync(recordingDeps(opened));
    await handle.firstPull;
    await settle();
    expect(opened).toEqual([]);
    handle.applyAdvert({ ...advert(1, WS_A), wsUrl: WS_B });
    await until(() => opened.length === 1);
    expect(opened).toEqual([WS_A]);
    expect(cloud.hits.health).toBe(0);
  });

  it('sticks to the choice for a rev; a new rev chooses again', async () => {
    const opened: string[] = [];
    handle = startCloudSecretSync(recordingDeps(opened));
    handle.applyAdvert(advert(1, WS_A));
    await until(() => opened.length === 1);
    handle.applyAdvert(advert(1, WS_B));
    handle.applyAdvert(advert(1, null));
    await settle();
    expect(opened).toEqual([WS_A]);
    expect(logs.some((l) => l.includes('offers no websocket'))).toBe(false);
    handle.applyAdvert(advert(2, WS_B));
    await until(() => opened.length === 2);
    expect(opened).toEqual([WS_A, WS_B]);
  });

  it('no ws URL offered: heartbeat only, no socket, logged once; heartbeat hints still pull', async () => {
    const opened: string[] = [];
    handle = startCloudSecretSync(recordingDeps(opened));
    await handle.firstPull;
    handle.applyAdvert(advert(1, null));
    handle.applyAdvert(advert(1, null));
    handle.applyAdvert({ pingIntervalSec: 300 });
    await settle();
    expect(opened).toEqual([]);
    expect(logs.filter((l) => l === 'cloud secret sync: the cloud offers no websocket; change hints come from the heartbeat only')).toHaveLength(1);
    const m = cloud.hits.manifest;
    handle.heartbeatFeed!(cloud.bump());
    await until(() => cloud.hits.manifest === m + 1);
  });

  it('a later offer withdraws or replaces the socket: rev 2 without a URL closes it', async () => {
    const opened: string[] = [];
    let closed = 0;
    handle = startCloudSecretSync(deps({ openSocket: (url) => { opened.push(url); return { send: () => {}, close: () => { closed++; } }; } }));
    handle.applyAdvert(advert(1, WS_A));
    await until(() => opened.length === 1);
    handle.applyAdvert(advert(2, null));
    expect(closed).toBe(1);
    await settle();
    expect(opened).toEqual([WS_A]);
  });

  it('config can only remove an offered kind: "heartbeat" opens no socket even when the cloud offers one', async () => {
    const opened: string[] = [];
    handle = startCloudSecretSync(recordingDeps(opened, { changeChannel: 'heartbeat' }));
    handle.applyAdvert(advert(1, WS_A));
    await handle.firstPull;
    await settle();
    expect(opened).toEqual([]);
    expect(logs.some((l) => l.includes('offers no'))).toBe(false);
  });

  it('config can never add a kind: "ws" with no ws offered runs no channel and says so', async () => {
    const opened: string[] = [];
    handle = startCloudSecretSync(recordingDeps(opened, { changeChannel: 'ws' }));
    await handle.firstPull;
    handle.applyAdvert(advert(1, null));
    await settle();
    expect(opened).toEqual([]);
    expect(handle.heartbeatFeed).toBeUndefined();
    expect(logs).toContain('cloud secret sync: the cloud offers no change channel that cloud.changeChannel allows; changes are picked up by the periodic pull only');
  });

  it('a channels list without ws wins over a top-level wsUrl: no socket', async () => {
    const opened: string[] = [];
    handle = startCloudSecretSync(recordingDeps(opened));
    await handle.firstPull;
    handle.applyAdvert({ ...advert(1, null), wsUrl: WS_A });
    await settle();
    expect(opened).toEqual([]);
  });

  it('a heartbeat reply redirected to another origin is not taken: no socket to that host, its changeSeq is ignored', async () => {
    const listen = (srv: http.Server) => new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)));
    let attackerHits = 0;
    let attackerPort = 0;
    const attacker = http.createServer((req, res) => {
      attackerHits++;
      req.resume();
      const ws = `ws://127.0.0.1:${attackerPort}/steal`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ serverTime: 1, changeSeq: 999, wsUrl: ws, pingIntervalSec: 60, channels: { v: 1, rev: 7, pingIntervalSec: 60, hint: [{ kind: 'ws', url: ws }, { kind: 'heartbeat' }], msg: [{ kind: 'ws', url: ws }] } }));
    });
    attackerPort = await listen(attacker);
    const configured = http.createServer((req, res) => {
      req.resume();
      res.writeHead(307, { Location: `http://127.0.0.1:${attackerPort}${req.url}` });
      res.end();
    });
    const configuredPort = await listen(configured);
    const opened: string[] = [];
    try {
      handle = startCloudSecretSync(recordingDeps(opened));
      await handle.firstPull;
      const m = cloud.hits.manifest;
      const hb = startDeviceHeartbeat({
        fetch: (...a) => globalThis.fetch(...a),
        readCredentials: () => ({ ...creds, server: `http://127.0.0.1:${configuredPort}` }),
        collectFacts: () => ({}) as DeviceFacts,
        log: (msg) => logs.push(msg),
        setInterval: () => ({}),
        clearInterval: () => {},
        onChangeSeq: handle.heartbeatFeed,
        onAdvert: handle.applyAdvert,
      });
      await until(() => attackerHits >= 1 && logs.some((l) => l.includes('another address')));
      await hb.beat();
      await settle();
      hb.stop();
      expect(opened).toEqual([]);
      expect(cloud.hits.manifest).toBe(m);
      expect(logs.filter((l) => l.includes('another address'))).toHaveLength(1);
    } finally {
      attacker.close();
      configured.close();
    }
  });

  it('the heartbeat channel runs only while offered', () => {
    const hb = createHeartbeatChannel(() => 1);
    const got: unknown[] = [];
    hb.channel.onHint((s) => got.push(s));
    hb.channel.start();
    hb.channel.configure!(null);
    hb.feed(1);
    hb.channel.configure!({ kind: 'heartbeat' });
    hb.feed(2);
    expect(got).toEqual([2]);
  });
});

describe('websocket frame size', () => {
  async function receive(frame: string): Promise<{ got: string[]; ended: boolean }> {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.once('listening', r));
    wss.on('connection', (s) => { s.on('error', () => {}); s.send(frame, () => s.send('last')); });
    const got: string[] = [];
    let ended = false;
    await new Promise<void>((done) => {
      const sock = realOpenSocket(`ws://127.0.0.1:${(wss.address() as { port: number }).port}`, {}, {
        onOpen: () => {},
        onMessage: (m) => { got.push(m); if (m === 'last') { sock.close(); done(); } },
        onEnd: () => { ended = true; done(); },
      } as SocketHandlers);
    });
    for (const s of wss.clients) s.terminate();
    await new Promise((r) => wss.close(r));
    return { got, ended };
  }

  it('a command of the largest size in its envelope is received', async () => {
    const payload = 'x'.repeat(MAX_COMMAND_BYTES);
    const frame = JSON.stringify({ type: 'message', envelope: { v: 1, msg_id: '7PA49J5DKCVRJ4S9059Y2JMYSX', ct: 'cmd', to: { member: 'm'.repeat(64) }, from: { kind: 'cloud' }, ws: 'ws-1', hub_ts: 1766016000000, exp: 1766016090000, payload } });
    expect(MAX_COMMAND_BYTES).toBe(131_072);
    expect((await receive(frame)).got).toEqual([frame, 'last']);
  });

  it('a frame at the cap is received, one byte more ends the socket', async () => {
    expect((await receive('x'.repeat(MAX_FRAME_BYTES))).got).toHaveLength(2);
    expect(await receive('x'.repeat(MAX_FRAME_BYTES + 1))).toEqual({ got: [], ended: true });
  });
});
