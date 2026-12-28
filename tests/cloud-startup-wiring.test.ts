import { describe, it, expect, vi } from 'vitest';
import { startCloudServices, type CloudStartupDeps } from '../src/services/cloud-startup.js';

// The heartbeat's replies feed the cloud device sync. startCloudServices
// connects the two, and still starts the heartbeat without the sync.
function setup(importSync: () => Promise<unknown>) {
  const realHeartbeatDeps = vi.fn(() => ({}));
  const heartbeatStop = vi.fn();
  const heartbeatAccepted = vi.fn();
  const startDeviceHeartbeat = vi.fn(() => ({ stop: heartbeatStop, accepted: heartbeatAccepted }));
  const deps = {
    importDevice: async () => ({ realHeartbeatDeps, startDeviceHeartbeat }),
    importSync,
    usesCloud: () => false,
  } as unknown as CloudStartupDeps;
  return { deps, realHeartbeatDeps, heartbeatStop, heartbeatAccepted, startDeviceHeartbeat };
}

describe('startCloudServices wiring', () => {
  it('gives the heartbeat the feeds of the running sync, and stops both', async () => {
    const sync: Record<string, any> = { heartbeatFeed: vi.fn(), applyAdvert: vi.fn(), heartbeatAccepted: vi.fn(), stop: vi.fn() };
    const log = vi.fn();
    const { deps, realHeartbeatDeps, heartbeatStop, heartbeatAccepted, startDeviceHeartbeat } = setup(async () => ({ startCloudSecretSyncIfEnabled: () => sync }));
    const handle = await startCloudServices(log, deps);
    expect(realHeartbeatDeps).toHaveBeenCalledWith(log, sync.heartbeatFeed, sync.applyAdvert);
    // Keeps trying after a refusal.
    expect(startDeviceHeartbeat).toHaveBeenCalledWith({ onAccepted: sync.heartbeatAccepted }, true);
    sync.onAccepted('cred');
    expect(heartbeatAccepted).toHaveBeenCalledWith('cred');
    handle.stop();
    expect(heartbeatStop).toHaveBeenCalledTimes(1);
    expect(sync.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['is off', async () => ({ startCloudSecretSyncIfEnabled: () => null })],
    ['fails to load', () => Promise.reject(new Error('boom'))],
  ])('starts the heartbeat without feeds when the sync %s', async (_what, importSync) => {
    const log = vi.fn();
    const { deps, realHeartbeatDeps, heartbeatStop, startDeviceHeartbeat } = setup(importSync);
    const handle = await startCloudServices(log, deps);
    expect(realHeartbeatDeps).toHaveBeenCalledWith(log, undefined, undefined);
    expect(startDeviceHeartbeat).toHaveBeenCalledWith({}, false);
    expect(log).not.toHaveBeenCalled();
    handle.stop();
    expect(heartbeatStop).toHaveBeenCalledTimes(1);
  });
});
