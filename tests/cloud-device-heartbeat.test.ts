import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  HEARTBEAT_INTERVAL_MS,
  startDeviceHeartbeat,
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
    log,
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

  it('stops on 401 and logs it once', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    const { deps, log } = makeDeps(fetchMock);
    const hb = startDeviceHeartbeat(deps);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 5);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/stopped.*refused \(401\)/);
    // Revoked credentials keep their install claim in the cloud: the log must
    // point at deleting or replacing the device, not just "join again".
    expect(log.mock.calls[0][0]).toMatch(/Delete the old device in the cloud console \(or replace it.*new key/);
    hb.stop();
  });

  it('resumes after a 403 only when a new join stores a different credential', async () => {
    let creds = CREDS;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 403 })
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
