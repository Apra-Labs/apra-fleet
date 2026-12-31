import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  HEARTBEAT_CONNECTED_LINE,
  HEARTBEAT_INTERVAL_MS,
  LEGACY_RETRY_MS,
  collectDeviceFacts,
  collectHeartbeatFacts,
  createHealthSampler,
  installedLlmProviders,
  sendHeartbeatOnce,
  startDeviceHeartbeat,
  type DeviceHealth,
  type DeviceCredentials,
  type DeviceFacts,
  type HeartbeatDeps,
} from '../src/services/cloud-device.js';

const CREDS: DeviceCredentials = {
  server: 'https://cloud.example.com',
  workspaceId: 'ws-1',
  deviceId: 'dev-1',
  installId: 'inst-1',
  credential: 'cred-1',
};

const FACTS: DeviceFacts = {
  hostname: 'h', osUser: 'u', os: 'linux', osVersion: '6.1', arch: 'x64',
  homeDir: '/home/u', agentVersion: 'v1.0.0', llmProviders: [],
};

function makeDeps(fetchImpl: ReturnType<typeof vi.fn>, creds: () => DeviceCredentials | null = () => CREDS, facts = () => FACTS) {
  const log = vi.fn();
  const deps: HeartbeatDeps = {
    fetch: fetchImpl as unknown as typeof fetch,
    readCredentials: creds,
    collectFacts: facts,
    // The one line of the first good beat has its own tests below; `log` sees every other line.
    log: (m) => { if (m !== HEARTBEAT_CONNECTED_LINE) log(m); },
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
  return { deps, log };
}

const ok = () => vi.fn().mockResolvedValue({ ok: true, status: 200 });
const bodyOf = (f: ReturnType<typeof vi.fn>, i: number) => JSON.parse(f.mock.calls[i][1].body);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('startDeviceHeartbeat', () => {
  it('beats at once, then every 2 minutes, with the bearer credential', async () => {
    const fetchMock = ok();
    const { deps } = makeDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cloud.example.com/v1/ws/ws-1/device/heartbeat');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer cred-1');

    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(HEARTBEAT_INTERVAL_MS).toBe(120_000);
    hb.stop();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends facts on the first beat and again only when they change', async () => {
    const fetchMock = ok();
    let facts = FACTS;
    const { deps } = makeDeps(fetchMock, () => CREDS, () => facts);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodyOf(fetchMock, 0)).toEqual({ facts: FACTS });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(bodyOf(fetchMock, 1)).toEqual({});
    facts = { ...FACTS, agentVersion: 'v1.0.1' };
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(bodyOf(fetchMock, 2)).toEqual({ facts });
    hb.stop();
  });

  describe('with the cloud device sync on', () => {
    const refusal = { ok: false, status: 401 };
    const good = { ok: true, status: 200 };
    const beats = (f: ReturnType<typeof vi.fn>, t0: number, at: number[]) => { f.mockImplementation(async () => { at.push((Date.now() - t0) / 60_000); return refusal; }); };

    it.each([401, 403])('one refusal (%i): tried again at the next beat, and then as before', async (status) => {
      const fetchMock = vi.fn().mockResolvedValueOnce(new Response('{"error":{"code":"forbidden"}}', { status })).mockResolvedValue(good);
      const { deps, log } = makeDeps(fetchMock);
      const hb = startDeviceHeartbeat(deps, true);
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toMatch(/refused.*tried again at growing intervals/);
      hb.stop();
    });

    it('refused for good: slower and slower up to half an hour, one log line; nothing after a leave', async () => {
      const fetchMock = vi.fn();
      const at: number[] = [];
      beats(fetchMock, Date.now(), at);
      let creds: DeviceCredentials | null = CREDS;
      const { deps, log } = makeDeps(fetchMock, () => creds);
      const hb = startDeviceHeartbeat(deps, true);
      await vi.advanceTimersByTimeAsync(120 * 60_000);
      expect(at).toEqual([0, 2, 6, 14, 30, 60, 90, 120]);
      expect(log).toHaveBeenCalledTimes(1);
      creds = null;
      await vi.advanceTimersByTimeAsync(120 * 60_000);
      expect(at).toHaveLength(8);
      hb.stop();
    });

    it('the cloud accepts the credential elsewhere: a beat at once; for another credential, or while all is well, none', async () => {
      const fetchMock = vi.fn().mockResolvedValue(refusal);
      const { deps, log } = makeDeps(fetchMock);
      const hb = startDeviceHeartbeat(deps, true);
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      hb.accepted('another');
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      // Still refused here: no new line, and as slow as before.
      hb.accepted('cred-1');
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(6);
      expect(log).toHaveBeenCalledTimes(1);
      fetchMock.mockResolvedValue(good);
      hb.accepted('cred-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(7);
      hb.accepted('cred-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(7);
      hb.stop();
    });
  });

  it('stops on 401 and logs it once', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    const { deps, log } = makeDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 5);
    hb.accepted('cred-1');
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/stopped.*refused \(401\)/);
    // Revoked credentials keep their install claim in the cloud: the log must
    // point at deleting or replacing the device, not just "join again".
    expect(log.mock.calls[0][0]).toMatch(/Delete the old device in the cloud console \(or replace it.*new key/);
    hb.stop();
  });

  it('resumes after a "forbidden" 403 only when a new join stores a different credential', async () => {
    let creds = CREDS;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'forbidden', message: 'x' } }), { status: 403 }))
      .mockResolvedValue({ ok: true, status: 200 });
    const { deps } = makeDeps(fetchMock, () => creds);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    creds = { ...CREDS, credential: 'cred-2' };
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer cred-2');
    expect(bodyOf(fetchMock, 1)).toEqual({ facts: FACTS });
    hb.stop();
  });

  it.each([
    ['bare', () => new Response(null, { status: 403 })],
    ['non-JSON', () => new Response('<html>RAW-BODY</html>', { status: 403 })],
    ['gateway JSON', () => new Response('{"message":"Forbidden"}', { status: 403 })],
    ['other code', () => new Response('{"error":{"code":"RAW-BODY"}}', { status: 403 })],
  ])('a %s 403 is temporary: keeps beating with the same credential, logged once', async (_name, reply) => {
    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => reply())
      .mockImplementationOnce(async () => reply())
      .mockResolvedValue({ ok: true, status: 200 });
    const { deps, log } = makeDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][1].headers.Authorization).toBe('Bearer cred-1');
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'cloud heartbeat failing: HTTP 403 (retrying every 120s)',
      'cloud heartbeat recovered',
    ]);
    hb.stop();
  });

  it('logs a failure streak once, keeps beating, and logs recovery', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValue({ ok: true, status: 200 });
    const { deps, log } = makeDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/failing: ECONNRESET/);
    // Facts were never accepted, so the recovering beat still carries them.
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(bodyOf(fetchMock, 3)).toEqual({ facts: FACTS });
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1][0]).toBe('cloud heartbeat recovered');
    hb.stop();
  });

  it('does nothing until the device has joined, then starts without a restart', async () => {
    let creds: DeviceCredentials | null = null;
    const fetchMock = ok();
    const { deps } = makeDeps(fetchMock, () => creds);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).not.toHaveBeenCalled();
    creds = CREDS;
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    hb.stop();
  });

  it('unrefs its timer so it never keeps the process alive', () => {
    const unref = vi.fn();
    const { deps } = makeDeps(ok(), () => null);
    deps.setInterval = () => ({ unref });
    startDeviceHeartbeat(deps);
    expect(unref).toHaveBeenCalled();
  });
});

const HEALTH: DeviceHealth = { cpuLoad: 12.5, memUsedBytes: 1000, memTotalBytes: 4000, diskFreeBytes: 9000, sampledAt: 1_700_000_000_000 };
const FULL_FACTS: DeviceFacts = { ...FACTS, llmProviders: [{ provider: 'claude' }, { provider: 'codex' }] };

function makeFullDeps(fetchImpl: ReturnType<typeof vi.fn>) {
  const made = makeDeps(fetchImpl, () => CREDS, () => FULL_FACTS);
  made.deps.collectHealth = async () => HEALTH;
  return made;
}

/** A cloud that validates heartbeats strictly: any key but facts/memberStatus, or a provider outside its list, is a 400. */
function strictCloud() {
  return vi.fn().mockImplementation(async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    const keysOk = Object.keys(body).every((k) => k === 'facts' || k === 'memberStatus');
    const providersOk = (body.facts?.llmProviders ?? []).every((p: any) => ['claude', 'agy', 'opencode'].includes(p.provider));
    return keysOk && providersOk
      ? { ok: true, status: 200 }
      : { ok: false, status: 400 };
  });
}

describe('heartbeat body: providers and health', () => {
  it('sends facts with llmProviders and health on the first beat, health on every beat, and no memberStatus', async () => {
    const fetchMock = ok();
    const { deps } = makeFullDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodyOf(fetchMock, 0)).toEqual({
      facts: FULL_FACTS,
      health: HEALTH,
    });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(bodyOf(fetchMock, 1)).toEqual({ health: HEALTH });
    hb.stop();
  });

  it('omits a field whose probe fails and still beats', async () => {
    const fetchMock = ok();
    const { deps, log } = makeFullDeps(fetchMock);
    deps.collectHealth = async () => { throw new Error('probe broke'); };
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodyOf(fetchMock, 0)).toEqual({ facts: FULL_FACTS });
    expect(log).not.toHaveBeenCalled();
    hb.stop();
  });
});

describe('heartbeat reply handling', () => {
  it('logs the ignored paths with control characters replaced', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ serverTime: 1, ignored: ['a\r\ncloud heartbeat stopped: FORGED'] }) });
    const { deps, log } = makeFullDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.mock.calls.map((c) => c[0])).toEqual(['cloud heartbeat: the cloud ignored a??cloud heartbeat stopped: FORGED']);
    hb.stop();
  });

  it('a 401 from a redirected reply does not stop the heartbeat or refuse the credential', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, redirected: true, url: 'https://elsewhere.example.test/x', json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 403, redirected: false, url: 'https://elsewhere.example.test/x', json: async () => ({}) })
      .mockResolvedValue({ ok: true, status: 200, url: `${CREDS.server}/v1/ws/ws-1/device/heartbeat`, json: async () => ({ serverTime: 1, changeSeq: 5 }) });
    const { deps, log } = makeFullDeps(fetchMock);
    const got: unknown[] = [];
    deps.onChangeSeq = (v) => { got.push(v); };
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(got).toEqual([5]);
    const lines = log.mock.calls.map((c) => c[0]);
    expect(lines.some((l) => l.includes('stopped'))).toBe(false);
    expect(lines.filter((l) => l.includes('another address'))).toHaveLength(1);
    hb.stop();
  });

  it('ignores unknown reply fields and logs the ignored paths once', async () => {
    const reply = { serverTime: 1, ignored: ['health.cpuLoad'], minAgentVersion: '0.4.7', somethingNew: { a: [1] } };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => reply });
    const { deps, log } = makeFullDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toBe('cloud heartbeat: the cloud ignored health.cpuLoad');
    hb.stop();
  });

  it('hands the reply changeSeq to onChangeSeq (with the ignored list read from the same body); a throw there never fails the beat', async () => {
    let seq = 4;
    const fetchMock = vi.fn().mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ serverTime: 1, changeSeq: seq++, ignored: ['x.y'] }) }));
    const { deps, log } = makeFullDeps(fetchMock);
    const got: unknown[] = [];
    deps.onChangeSeq = (n) => { got.push(n); if (got.length === 2) throw new Error('boom'); };
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(got).toEqual([4, 5, 6]);
    expect(log.mock.calls.map((c) => c[0])).toEqual(['cloud heartbeat: the cloud ignored x.y']);
    hb.stop();
  });

  it('hands the reply channel fields to onAdvert raw, absent included; not on a failed beat', async () => {
    const channels = { v: 1, rev: 1, pingIntervalSec: 120, hint: [{ kind: 'heartbeat' }], msg: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1, pingIntervalSec: 120, wsUrl: 'wss://ws.example.test/', channels }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1, pingIntervalSec: 'x' }) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ pingIntervalSec: 90 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1 }) });
    const { deps } = makeFullDeps(fetchMock);
    const got: unknown[] = [];
    deps.onAdvert = (v) => { got.push(v); };
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(got).toEqual([
      { channels, wsUrl: 'wss://ws.example.test/', pingIntervalSec: 120 },
      { channels: undefined, wsUrl: undefined, pingIntervalSec: 'x' },
      { channels: undefined, wsUrl: undefined, pingIntervalSec: undefined },
    ]);
    hb.stop();
  });

  it('hands sprintTexts to onSprintTexts: null when a read reply has none (off), nothing when the body could not be read or the beat failed', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1, sprintTexts: { on: true, days: 90 } }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ sprintTexts: { on: true } }) })
      .mockResolvedValueOnce({ ok: true, status: 200, redirected: true, url: 'https://elsewhere.example.test/x', json: async () => ({ sprintTexts: { on: true } }) });
    const { deps } = makeFullDeps(fetchMock);
    const got: unknown[] = [];
    deps.onSprintTexts = (v) => { got.push(v); };
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 4);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(got).toEqual([{ on: true, days: 90 }, null]);
    hb.stop();
  });

  it('sprintTexts of a late answer to an earlier join is not handed on', async () => {
    let creds = CREDS;
    const fetchMock = vi.fn().mockImplementation(async () => { creds = { ...CREDS, workspaceId: 'ws-other', credential: 'other' }; return { ok: true, status: 200, json: async () => ({ serverTime: 1, sprintTexts: { on: true, days: 90 } }) }; });
    const { deps } = makeFullDeps(fetchMock);
    deps.readCredentials = () => creds;
    const got: unknown[] = [];
    deps.onSprintTexts = (v) => { got.push(v); };
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(got).toEqual([]);
    hb.stop();
  });

  it('hands beadsSeq beside changeSeq; a redirected reply hands neither', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1, changeSeq: 4, beadsSeq: 7 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, redirected: true, url: 'https://elsewhere.example.test/x', json: async () => ({ serverTime: 1, changeSeq: 5, beadsSeq: 8 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1, changeSeq: 6 }) });
    const { deps } = makeFullDeps(fetchMock);
    const got: unknown[][] = [];
    deps.onChangeSeq = (...a: unknown[]) => { got.push(a); };
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(got).toEqual([[4, 7], [6]]);
    hb.stop();
  });

  it('a reply without changeSeq, or a failed beat, calls no onChangeSeq', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ serverTime: 1 }) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ changeSeq: 9 }) });
    const { deps } = makeFullDeps(fetchMock);
    const onChangeSeq = vi.fn();
    deps.onChangeSeq = onChangeSeq;
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onChangeSeq).not.toHaveBeenCalled();
    hb.stop();
  });

  it('tolerates a reply that is not JSON', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } });
    const { deps, log } = makeFullDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
    hb.stop();
  });

  it('on a non-2xx keeps running, logs one line and retries on the next interval, never spinning', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 502 });
    const { deps, log } = makeFullDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/failing: HTTP 502/);
    hb.stop();
  });

  it('a strict cloud that refuses the extended body (400) still gets a beat it accepts, then the full body is retried later', async () => {
    const fetchMock = strictCloud();
    let t = 0;
    const { deps, log } = makeFullDeps(fetchMock);
    deps.now = () => t;
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    // Full body refused, then the basic body (no providers or health) accepted in the same beat.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodyOf(fetchMock, 1)).toEqual({ facts: { ...FULL_FACTS, llmProviders: [] } });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/refused the extended body \(400\)/);
    // Later beats go straight to the basic body: one request per interval.
    t += HEARTBEAT_INTERVAL_MS;
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bodyOf(fetchMock, 2)).toEqual({});
    // After LEGACY_RETRY_MS the full body is tried again (the cloud may have been upgraded).
    t += LEGACY_RETRY_MS;
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(bodyOf(fetchMock, 3)).toHaveProperty('health');
    // The fallback line is not repeated on the hourly retry.
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.some((c) => /failing/.test(c[0]))).toBe(false);
    hb.stop();
  });
});

describe('health sampler', () => {
  const base = {
    totalmem: () => 8000,
    freemem: () => 3000,
    statfs: async () => ({ bavail: 10n, bsize: 4096 }),
    folder: () => '/x',
    now: () => 42,
  };

  it('reports memory and disk at once, cpuLoad from the second sample on', async () => {
    const times = [{ idle: 100, total: 200 }, { idle: 150, total: 400 }];
    const sample = createHealthSampler({ ...base, cpuTimes: () => times.shift() ?? null });
    expect(await sample()).toEqual({ memTotalBytes: 8000, memUsedBytes: 5000, diskFreeBytes: 40960, sampledAt: 42 });
    expect(await sample()).toEqual({ cpuLoad: 75, memTotalBytes: 8000, memUsedBytes: 5000, diskFreeBytes: 40960, sampledAt: 42 });
  });

  it('omits disk when statfs fails or is slower than its bound', async () => {
    const failing = createHealthSampler({ ...base, cpuTimes: () => null, statfs: async () => { throw new Error('EACCES'); } });
    expect(await failing()).toEqual({ memTotalBytes: 8000, memUsedBytes: 5000, sampledAt: 42 });
    const slow = createHealthSampler({ ...base, cpuTimes: () => null, diskTimeoutMs: 50, statfs: () => new Promise(() => {}) });
    const p = slow();
    await vi.advanceTimersByTimeAsync(50);
    expect(await p).toEqual({ memTotalBytes: 8000, memUsedBytes: 5000, sampledAt: 42 });
  });
  it('starts no new disk check while the previous statfs is still pending', async () => {
    let release: (v: { bavail: number; bsize: number }) => void = () => {};
    const statfs = vi.fn(() => new Promise<{ bavail: number; bsize: number }>((r) => { release = r; }));
    const sample = createHealthSampler({ ...base, cpuTimes: () => null, diskTimeoutMs: 50, statfs });
    const first = sample();
    await vi.advanceTimersByTimeAsync(50);
    expect(await first).not.toHaveProperty('diskFreeBytes');
    // The stuck statfs still holds its worker: the next beat omits disk without a new call.
    expect(await sample()).toEqual({ memTotalBytes: 8000, memUsedBytes: 5000, sampledAt: 42 });
    expect(statfs).toHaveBeenCalledTimes(1);
    // Once it settles, the next beat checks the disk again.
    release({ bavail: 2, bsize: 100 });
    await vi.advanceTimersByTimeAsync(0);
    statfs.mockImplementation(async () => ({ bavail: 3, bsize: 100 }));
    expect(await sample()).toHaveProperty('diskFreeBytes', 300);
    expect(statfs).toHaveBeenCalledTimes(2);
  });
});

describe('providers', () => {
  it('lists the providers apra-fleet is installed for, skipping unsafe names', () => {
    expect(installedLlmProviders(() => ({ providers: { claude: {}, codex: {}, 'bad name': {} } })))
      .toEqual([{ provider: 'claude' }, { provider: 'codex' }]);
    expect(installedLlmProviders(() => { throw new Error('unreadable'); })).toEqual([]);
  });
});

describe('facts.attributes (what this device does in the device sync)', () => {
  it('only with cloud.deviceSync on; with it off the facts have no such key', () => {
    expect('attributes' in collectDeviceFacts(() => false)).toBe(false);
    expect(collectDeviceFacts(() => true).attributes).toEqual({ beadsPrefix: '1' });
    const { attributes: _a, ...rest } = collectDeviceFacts(() => true);
    expect(JSON.stringify(rest)).toBe(JSON.stringify(collectDeviceFacts(() => false)));
  });

  it('the fallback body for an older cloud leaves them out', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    const { deps } = makeDeps(fetchMock, () => CREDS, () => ({ ...FULL_FACTS, attributes: { beadsPrefix: '1' } }));
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodyOf(fetchMock, 0).facts.attributes).toEqual({ beadsPrefix: '1' });
    expect(bodyOf(fetchMock, 1)).toEqual({ facts: { ...FULL_FACTS, llmProviders: [] } });
    hb.stop();
  });
});

describe('ordersSeq in the reply', () => {
  it('goes on raw with the other markers, also alone, and is left out when the cloud sends none', async () => {
    const replies = [{ changeSeq: 1, beadsSeq: 2, ordersSeq: 3 }, { ordersSeq: 0 }, { changeSeq: 1, beadsSeq: 2 }, { changeSeq: 1 }, {}];
    const got: unknown[][] = [];
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => replies.shift() }));
    const { deps } = makeDeps(fetchMock as never);
    const hb = startDeviceHeartbeat({ ...deps, onChangeSeq: (...a) => { got.push(a); } });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 4);
    expect(got).toEqual([[1, 2, 3], [undefined, undefined, 0], [1, 2], [1]]);
    hb.stop();
  });
});

describe('the log line that shows a working connection', () => {
  const good = { ok: true, status: 200 };
  const bad = { ok: false, status: 503 };
  /** Every line the loop logs, for one reply per beat. */
  async function lines(replies: object[], creds: () => DeviceCredentials | null = () => CREDS): Promise<string[][]> {
    const fetchMock = vi.fn();
    for (const r of replies) fetchMock.mockResolvedValueOnce(r);
    const { deps } = makeDeps(fetchMock, creds);
    const got: string[] = [];
    const perBeat: string[][] = [];
    const hb = startDeviceHeartbeat({ ...deps, log: (m) => got.push(m) });
    for (let i = 0; i < replies.length; i++) {
      await vi.advanceTimersByTimeAsync(i === 0 ? 0 : HEARTBEAT_INTERVAL_MS);
      perBeat.push(got.splice(0));
    }
    hb.stop();
    return perBeat;
  }

  it('one line at the first good beat, nothing while it keeps working', async () => {
    expect(await lines([good, good, good, good])).toEqual([[HEARTBEAT_CONNECTED_LINE], [], [], []]);
    expect(HEARTBEAT_CONNECTED_LINE).not.toMatch(/ws-1|dev-1|inst-1|cred-1|cloud\.example/);
  });

  it('one line for a failure and one for the recovery, every time', async () => {
    const failing = expect.stringMatching(/^cloud heartbeat failing: HTTP 503/);
    expect(await lines([good, bad, bad, good, good, bad, good])).toEqual([
      [HEARTBEAT_CONNECTED_LINE], [failing], [], ['cloud heartbeat recovered'], [], [failing], ['cloud heartbeat recovered'],
    ]);
  });

  it('a start that fails first: the recovery is the one line, not two', async () => {
    expect((await lines([bad, good, good])).slice(1)).toEqual([['cloud heartbeat recovered'], []]);
  });

  it('a refused credential, then a new join: connected again', async () => {
    let creds = CREDS;
    const replies = [good, { ok: false, status: 401 }];
    const got: string[] = [];
    const fetchMock = vi.fn(async () => replies.shift() ?? good);
    const { deps } = makeDeps(fetchMock as never, () => creds);
    const hb = startDeviceHeartbeat({ ...deps, log: (m) => got.push(m) });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    creds = { ...CREDS, credential: 'cred-2' };
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(got).toEqual([HEARTBEAT_CONNECTED_LINE, expect.stringContaining('cloud heartbeat stopped'), HEARTBEAT_CONNECTED_LINE]);
    hb.stop();
  });

  it('a device that never joined logs nothing and sends nothing; the one beat of join has no line of its own', async () => {
    expect(await lines([good, good], () => null)).toEqual([[], []]);
    const log = vi.fn();
    const { deps } = makeDeps(ok());
    await sendHeartbeatOnce({ ...deps, log });
    expect(log).not.toHaveBeenCalled();
  });
});

describe('sprint orders in a heartbeat', () => {
  it('member status and the runs of the orders go in one beat; a member where work was left is not said to be idle', async () => {
    vi.useRealTimers();
    const { deps, calls } = ORDERS_DEPS();
    const runs = [{ runId: 'r', status: 'running' }];
    let left: string[] | undefined = ['m-idle', 'm-busy', 'm-other'];
    deps.collectMemberStatus = () => ({ 'm-idle': 'idle', 'm-busy': 'busy', 'm-free': 'idle' });
    deps.orders = { heartbeat: () => ({ runs, ...(left ? { left } : {}) }), runsHint: () => {} };
    const { beat, stop } = startDeviceHeartbeat(deps);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    left = undefined;
    await beat();
    stop();
    expect(calls.map((b) => [b.runs, b.memberStatus])).toEqual([
      [runs, { 'm-idle': 'unknown', 'm-busy': 'busy', 'm-free': 'idle' }],
      [runs, { 'm-idle': 'idle', 'm-busy': 'busy', 'm-free': 'idle' }],
    ]);
    expect(calls[0]).not.toHaveProperty('left');
  });

  it('the sprint orders: their runs in every beat, the supervisors as a fact; the runs of the reply come before its markers', async () => {
    vi.useRealTimers();
    const { deps, calls } = ORDERS_DEPS();
    const got: string[] = [];
    let say: any = {};
    deps.orders = { heartbeat: () => { if (say instanceof Error) throw say; return say; }, runsHint: (r) => { got.push(`runs ${JSON.stringify(r)}`); } };
    deps.onChangeSeq = () => { got.push('marker'); };
    const { beat, stop } = startDeviceHeartbeat(deps);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(calls[0]).not.toHaveProperty('runs');
    expect(calls[0].facts).not.toHaveProperty('supervisors');
    say = { runs: [{ runId: 'r', status: 'running' }], supervisors: [{ memberId: 'm', commands: {}, orders: ['startSprint'] }] };
    await beat(); await beat();
    expect(calls[1]).toMatchObject({ facts: { supervisors: say.supervisors }, runs: say.runs });
    expect(calls[2].runs).toEqual(say.runs);
    expect(calls[2]).not.toHaveProperty('facts');
    say = new Error('x');
    await beat();
    expect(calls).toHaveLength(4);
    expect(calls[3]).not.toHaveProperty('runs');
    expect(got.slice(0, 2)).toEqual(['runs [{"runId":"r","action":"stop"}]', 'marker']);
    stop();
  });

  it('the problems of the orders go in every beat while they last, at the top level; the basic body for an older cloud has none', async () => {
    vi.useRealTimers();
    const { deps, calls } = ORDERS_DEPS();
    let problems: unknown[] | undefined = [{ code: 'supervisor_off' }];
    let strict = false;
    const send = deps.fetch;
    deps.fetch = (async (u: any, init: any) => { const r = await send(u, init); return strict && calls.at(-1).problems ? new Response('{}', { status: 400 }) : r; }) as typeof fetch;
    deps.orders = { heartbeat: () => ({ ...(problems ? { problems } : {}) }), runsHint: () => {} };
    const { beat, stop } = startDeviceHeartbeat(deps);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 10));
    await beat();
    problems = undefined;
    await beat();
    expect(calls.map((b) => b.problems)).toEqual([[{ code: 'supervisor_off' }], [{ code: 'supervisor_off' }], undefined]);
    expect(calls[2]).not.toHaveProperty('problems');
    problems = [{ code: 'x' }]; strict = true;
    await beat();
    expect(calls).toHaveLength(5);
    expect(calls[4]).not.toHaveProperty('problems');
    stop();
  });

  it('a change of the problems is told soon: one extra beat for a change, none for the same list, one in 30 seconds at the most', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { deps, calls } = ORDERS_DEPS();
      let problems: unknown[] = [];
      let tell = () => {};
      deps.orders = { heartbeat: () => ({ problems }), runsHint: () => {}, subscribe: (fn) => { tell = fn; } };
      // As the orders do it: each answer starts a round, and its end tells.
      deps.onChangeSeq = () => tell();
      const { stop } = startDeviceHeartbeat(deps);
      const flush = () => vi.advanceTimersByTimeAsync(0);
      await flush();
      tell(); await flush();
      expect(calls).toHaveLength(1);
      problems = [{ code: 'supervisor_off' }];
      tell(); tell(); await flush();
      expect(calls.map((b) => b.problems)).toEqual([undefined, problems]);
      problems = [];
      tell(); await vi.advanceTimersByTimeAsync(29_000);
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls).toHaveLength(3);
      expect(calls[2]).not.toHaveProperty('problems');
      // The list changes while a beat is on its way.
      const send = deps.fetch;
      deps.fetch = (async (u: any, init: any) => { const r = await send(u, init); if (calls.length === 4) problems = [{ code: 'second' }]; return r; }) as typeof fetch;
      problems = [{ code: 'first' }];
      tell(); await vi.advanceTimersByTimeAsync(31_000);
      expect(calls.slice(3).map((b) => b.problems[0].code)).toEqual(['first', 'second']);
      problems = [];
      tell(); stop(); await vi.advanceTimersByTimeAsync(300_000);
      expect(calls).toHaveLength(5);
    } finally { vi.useRealTimers(); }
  });

  it.each<[string, boolean | string, unknown]>([
    ['switched off', true, [{ code: 'device_sync_off' }]],
    ['switched on, the start failed', 'why', [{ code: 'device_sync_failed', message: 'why' }]],
    ['switched on, it starts now', '', undefined],
  ])('the sync does not run, %s: no supervisor, and its own problem', async (_what, off, problems) => {
    vi.useRealTimers();
    const { deps, calls } = ORDERS_DEPS();
    deps.syncOff = () => off;
    await sendHeartbeatOnce(deps);
    expect(calls[0].facts.supervisors).toEqual([]);
    expect(calls[0].problems?.length ? calls[0].problems : undefined).toEqual(problems);
  });

  it('the sync is off: no order is taken, and the beat says so; switched on, not joined, or with the orders there it does not', async () => {
    vi.useRealTimers();
    const { deps, calls } = ORDERS_DEPS();
    let off = true;
    deps.syncOff = () => off;
    await sendHeartbeatOnce(deps);
    expect([calls[0].facts.supervisors, calls[0].problems]).toEqual([[], [{ code: 'device_sync_off' }]]);
    await sendHeartbeatOnce({ ...deps, orders: { heartbeat: () => ({}), runsHint: () => {} } });
    off = false;
    await sendHeartbeatOnce(deps);
    for (const b of calls.slice(1)) { expect(b).not.toHaveProperty('problems'); expect(b.facts).not.toHaveProperty('supervisors'); }
    await sendHeartbeatOnce({ ...deps, syncOff: () => true, readCredentials: () => null });
    expect(calls).toHaveLength(3);
  });
});

function ORDERS_DEPS() {
  const calls: any[] = [];
  const deps: HeartbeatDeps = {
    fetch: (async (_u: unknown, init: any) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ serverTime: 1, changeSeq: 1, ordersSeq: 1, runs: [{ runId: 'r', action: 'stop' }] })); }) as typeof fetch,
    readCredentials: () => ({ server: 'https://cloud.invalid', workspaceId: 'w', deviceId: 'd', installId: 'i', credential: 'c' }),
    collectFacts: () => ({ hostname: 'h', osUser: 'u', os: 'linux', osVersion: '1', arch: 'x', homeDir: '/', agentVersion: '1', llmProviders: [] }),
    log: () => {}, setInterval: () => ({}), clearInterval: () => {},
  };
  return { deps, calls };
}

describe('facts.memberOrders (where this device makes members)', () => {
  const WITH = { ...FACTS, memberOrders: { orders: ['addMember', 'removeMember'], mainFolder: '/m' } };
  const reply = (ignored?: string[]) => ({ ok: true, status: 200, json: async () => ({ serverTime: 1, ...(ignored ? { ignored } : {}) }) });

  it('is in every heartbeat with facts, and never in the join', () => {
    expect(collectHeartbeatFacts().memberOrders).toEqual({ orders: [] });
    expect('memberOrders' in collectDeviceFacts()).toBe(false);
  });

  it('a cloud that ignores it gets the facts with every beat, one log line; once it takes them they count as sent', async () => {
    const many = Array.from({ length: 12 }, (_, i) => `x.${i}`);
    const fetchMock = vi.fn().mockResolvedValueOnce(reply([...many, 'facts.memberOrders'])).mockResolvedValueOnce(reply([...many, 'facts.memberOrders'])).mockResolvedValue(reply());
    const { deps, log } = makeDeps(fetchMock, () => CREDS, () => WITH);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 3);
    expect([0, 1, 2, 3].map((i) => 'facts' in bodyOf(fetchMock, i))).toEqual([true, true, true, false]);
    expect(log).toHaveBeenCalledTimes(1);
    hb.stop();
  });

  it('a strict older cloud gets the basic body without it', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 400 }).mockResolvedValue({ ok: true, status: 200 });
    const { deps } = makeDeps(fetchMock, () => CREDS, () => WITH);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodyOf(fetchMock, 1)).toEqual({ facts: FACTS });
    hb.stop();
  });
});
