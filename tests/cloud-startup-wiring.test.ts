import { describe, it, expect, vi } from 'vitest';
import { startCloudServices, type CloudStartupDeps } from '../src/services/cloud-startup.js';

// The heartbeat's replies feed the cloud device sync. startCloudServices
// connects the two, and still starts the heartbeat without the sync.
function setup(importSync: () => Promise<unknown>) {
  const realHeartbeatDeps = vi.fn(() => ({}));
  const heartbeatStop = vi.fn();
  const deps = {
    importDevice: async () => ({ realHeartbeatDeps, startDeviceHeartbeat: () => ({ stop: heartbeatStop }) }),
    importSync,
    usesCloud: () => false,
  } as unknown as CloudStartupDeps;
  return { deps, realHeartbeatDeps, heartbeatStop };
}

describe('startCloudServices wiring', () => {
  it('gives the heartbeat the feeds of the running sync, and stops both', async () => {
    const sync = { heartbeatFeed: vi.fn(), setPingInterval: vi.fn(), stop: vi.fn() };
    const log = vi.fn();
    const { deps, realHeartbeatDeps, heartbeatStop } = setup(async () => ({ startCloudSecretSyncIfEnabled: () => sync }));
    const handle = await startCloudServices(log, deps);
    expect(realHeartbeatDeps).toHaveBeenCalledWith(log, sync.heartbeatFeed, sync.setPingInterval);
    handle.stop();
    expect(heartbeatStop).toHaveBeenCalledTimes(1);
    expect(sync.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['is off', async () => ({ startCloudSecretSyncIfEnabled: () => null })],
    ['fails to load', () => Promise.reject(new Error('boom'))],
  ])('starts the heartbeat without feeds when the sync %s', async (_what, importSync) => {
    const log = vi.fn();
    const { deps, realHeartbeatDeps, heartbeatStop } = setup(importSync);
    const handle = await startCloudServices(log, deps);
    expect(realHeartbeatDeps).toHaveBeenCalledWith(log, undefined, undefined);
    expect(log).not.toHaveBeenCalled();
    handle.stop();
    expect(heartbeatStop).toHaveBeenCalledTimes(1);
  });
});
