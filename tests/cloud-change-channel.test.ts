/**
 * Change channels (src/services/cloud-change-channel.ts and
 * cloud-change-channel-ws.ts): the sync and the tracker take hints from any
 * channel, the selection by cloud.changeChannel, and each channel's health.
 * Against a local fake cloud; nothing reaches a real cloud.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { startCloudSecretSync, realOpenSocket, type CloudSecretSyncDeps, type CloudSecretSyncHandle, type SocketHandlers } from '../src/services/cloud-secret-sync.js';
import { createHeartbeatChannel, resolveChangeChannels, type ChangeChannel, type ChannelGate, type ChannelHealth } from '../src/services/cloud-change-channel.js';
import { createWsChannel } from '../src/services/cloud-change-channel-ws.js';
import { PING_INTERVAL_MS, resolvePingIntervalMs } from '../src/services/cloud-change-tracker.js';
import { CloudSecretStore, setActiveCloudSecretStore } from '../src/services/cloud-secret-store.js';
import type { DeviceCredentials } from '../src/services/cloud-device.js';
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
    const line = 'cloud secret sync: manifest pull failed (HTTP 500); retrying with backoff';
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
    await until(() => cloud.hits.pongs === 1);
    expect(handle.heartbeatFeed).toBeUndefined();
  });

  it('default (absent) and a bad value: both channels', async () => {
    handle = startCloudSecretSync(deps({ changeChannel: 'redis' }));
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
    const base = { fetch: (...a: Parameters<typeof fetch>) => globalThis.fetch(...a), log: (m: string) => logs.push(m), setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>), setInterval: () => 0, clearInterval: () => {}, random: () => 0 };
    let refusedWith = 0;
    const ws = createWsChannel({ ...base, gate: gate({ refuse: (_c, s) => { refusedWith = s; } }), openSocket: (_u, _hd, handlers) => { h = handlers; return { send: () => {}, close: () => {} }; } });
    let hints: unknown[] = [];
    ws.onHint((s) => hints.push(s));
    expect(ws.health().state).toBe('idle');
    ws.start();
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

  it('ws: drops a socket whose credential was refused, and reconnects only with a new credential', async () => {
    let refusedCred: string | null = null;
    const opened: string[] = [];
    let closed = 0;
    const handlers: SocketHandlers[] = [];
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const ws = createWsChannel({
      gate: gate({ isRefused: (c) => c === refusedCred }),
      fetch: (...a: Parameters<typeof fetch>) => globalThis.fetch(...a),
      log: (m: string) => logs.push(m),
      setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      random: () => 0,
      openSocket: (_u, hd, h) => { opened.push(hd.Authorization); handlers.push(h); return { send: () => {}, close: () => { closed++; } }; },
    });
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
  it('resolves: in range kept, clamped to 60..540 s, absent or non-numeric gives 300 s', () => {
    expect(PING_INTERVAL_MS).toBe(300_000);
    expect(resolvePingIntervalMs(120)).toBe(120_000);
    expect(resolvePingIntervalMs(60)).toBe(60_000);
    expect(resolvePingIntervalMs(540)).toBe(540_000);
    expect(resolvePingIntervalMs(5)).toBe(60_000);
    expect(resolvePingIntervalMs(-1)).toBe(60_000);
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
    f.channel.setPingIntervalMs = (ms) => { got.push(ms); };
    handle = startCloudSecretSync(deps({ channels: [f.channel] }));
    await handle.firstPull;
    handle.setPingInterval(undefined);
    handle.setPingInterval(120);
    handle.setPingInterval(120);
    handle.setPingInterval(10);
    handle.setPingInterval(9999);
    handle.setPingInterval('fast');
    expect(got).toEqual([120_000, 60_000, 540_000, 300_000]);
    expect(logs.filter((l) => l.includes('ping interval'))).toEqual([
      'cloud secret sync: ping interval is now 120s',
      'cloud secret sync: ping interval is now 60s',
      'cloud secret sync: ping interval is now 540s',
      'cloud secret sync: ping interval is now 300s',
    ]);
  });

  it('ws: a new period re-arms the ping timer on the same socket, from the next ping on', async () => {
    const handlers: SocketHandlers[] = [];
    const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let sent = 0;
    const ws = createWsChannel({
      gate: { creds: () => creds, isRefused: () => false, refuse: () => {}, credentialChanged: () => {} },
      fetch: (...a: Parameters<typeof fetch>) => globalThis.fetch(...a),
      log: (m: string) => logs.push(m),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>),
      setInterval: (fn: () => void, ms: number) => { intervals.push({ fn, ms, cleared: false }); return intervals.length - 1; },
      clearInterval: (i: unknown) => { intervals[i as number].cleared = true; },
      random: () => 0,
      now: () => 1_000_000 + intervals.length * 60_000,
      openSocket: (_u, _hd, h) => { handlers.push(h); return { send: () => { sent++; }, close: () => {} }; },
    });
    ws.setPingIntervalMs!(120_000);
    ws.start();
    await until(() => handlers.length === 1);
    handlers[0].onOpen();
    expect(intervals.map((i) => i.ms)).toEqual([120_000]);
    expect(sent).toBe(1);
    ws.setPingIntervalMs!(60_000);
    expect(intervals.map((i) => [i.ms, i.cleared])).toEqual([[120_000, true], [60_000, false]]);
    intervals[1].fn();
    expect(sent).toBe(2);
    expect(handlers).toHaveLength(1);
    ws.stop();
  });
});
