import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { startCloudServices, type CloudStartupDeps } from '../src/services/cloud-startup.js';
import { createTextsSwitch } from '../src/services/cloud-texts-switch.js';
import { SPRINT_TEXTS_DIR, SPRINT_TEXTS_SWITCH_FILE } from '../src/services/sprint-texts-files.js';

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
    // It starts a sync that is switched on later.
    expect(startDeviceHeartbeat).toHaveBeenCalledWith({ onAccepted: expect.any(Function), syncOff: expect.any(Function) }, false);
    expect(log).not.toHaveBeenCalled();
    handle.stop();
    expect(heartbeatStop).toHaveBeenCalledTimes(1);
  });

  describe('sprint texts', () => {
    const before = process.env.APRA_FLEET_DATA_DIR;
    let dataDir: string;
    const useDataDir = () => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-texts-')); process.env.APRA_FLEET_DATA_DIR = dataDir; };
    afterEach(() => {
      if (before === undefined) delete process.env.APRA_FLEET_DATA_DIR; else process.env.APRA_FLEET_DATA_DIR = before;
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('the heartbeat answer reaches the switch of the running sync: the switch file comes and goes', async () => {
      useDataDir();
      const textsSwitch = createTextsSwitch({ log: () => {}, dataDir });
      const sync: Record<string, any> = { heartbeatFeed: vi.fn(), applyAdvert: vi.fn(), heartbeatAccepted: vi.fn(), stop: vi.fn(), sprintTexts: (raw: unknown) => textsSwitch.fromHeartbeat(raw) };
      const { deps, startDeviceHeartbeat } = setup(async () => ({ startCloudSecretSyncIfEnabled: () => sync }));
      const handle = await startCloudServices(vi.fn(), deps);
      const beat = (startDeviceHeartbeat.mock.calls[0] as unknown[])[0] as { onSprintTexts?(raw: unknown): void };
      beat.onSprintTexts!({ on: true, days: 30 });
      expect(fs.existsSync(path.join(dataDir, SPRINT_TEXTS_SWITCH_FILE))).toBe(true);
      beat.onSprintTexts!(null);
      expect(fs.existsSync(path.join(dataDir, SPRINT_TEXTS_SWITCH_FILE))).toBe(false);
      handle.stop();
    });

    it('without the sync the start removes the switch and every recorded text; with nothing there it writes nothing', async () => {
      useDataDir();
      const { deps } = setup(async () => ({ startCloudSecretSyncIfEnabled: () => null }));
      (await startCloudServices(vi.fn(), deps)).stop();
      expect(fs.readdirSync(dataDir)).toEqual([]);
      fs.writeFileSync(path.join(dataDir, SPRINT_TEXTS_SWITCH_FILE), '{"days":90}');
      fs.mkdirSync(path.join(dataDir, SPRINT_TEXTS_DIR, 'run-1'), { recursive: true });
      fs.writeFileSync(path.join(dataDir, SPRINT_TEXTS_DIR, 'run-1', '1.jsonl'), '{}\n');
      fs.writeFileSync(path.join(dataDir, 'other.json'), '{}');
      (await startCloudServices(vi.fn(), deps)).stop();
      expect(fs.readdirSync(dataDir)).toEqual(['other.json']);
    });
  });
});
