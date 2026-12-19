/**
 * Starts the cloud device services of the HTTP server: the heartbeat of a
 * joined device and, when cloud.deviceSync is on, the secret sync.
 *
 * Each cloud module is imported here, lazily and inside try/catch, so a cloud
 * module that fails to load (bundling, an import cycle, a dependency
 * regression) can never stop the server from starting. A failure is logged
 * in one line, and only on a device that uses the cloud (joined, or with
 * cloud.deviceSync configured); a device that never joined stays silent.
 *
 * This module imports no cloud module at load time on purpose.
 */
import { deviceHasJoined } from './cloud-joined.js';
import { cloudDeviceSyncSwitchOn } from './user-config.js';

export interface CloudServicesHandle {
  stop(): void;
}

export interface CloudStartupDeps {
  importDevice: () => Promise<Pick<typeof import('./cloud-device.js'), 'startDeviceHeartbeat' | 'realHeartbeatDeps'>>;
  importSync: () => Promise<Pick<typeof import('./cloud-secret-sync.js'), 'startCloudSecretSyncIfEnabled'>>;
  /** True when the device uses the cloud, so a failure is worth a log line. */
  usesCloud: () => boolean;
}

export const realCloudStartupDeps: CloudStartupDeps = {
  importDevice: () => import('./cloud-device.js'),
  importSync: () => import('./cloud-secret-sync.js'),
  usesCloud: () => {
    if (deviceHasJoined()) return true;
    try { return cloudDeviceSyncSwitchOn(); } catch { return false; }
  },
};

function reason(err: unknown): string {
  return (err as Error)?.message ?? String(err);
}

/** Never throws. The handle stops whatever did start. */
export async function startCloudServices(
  log: (msg: string) => void,
  deps: CloudStartupDeps = realCloudStartupDeps,
): Promise<CloudServicesHandle> {
  const failures: string[] = [];
  let heartbeat: { stop(): void } | null = null;
  let sync: { stop(): void } | null = null;

  // Keeps a joined device marked Connected in the cloud (apra-fleet join).
  // It runs on every server, so a join done later takes effect without a restart.
  try {
    const { startDeviceHeartbeat, realHeartbeatDeps } = await deps.importDevice();
    heartbeat = startDeviceHeartbeat(realHeartbeatDeps(log));
  } catch (err) {
    failures.push(`heartbeat (${reason(err)})`);
  }

  // Cloud device sync of workspace secrets: only on a joined device with
  // cloud.deviceSync=true in config.json; otherwise nothing starts.
  try {
    const { startCloudSecretSyncIfEnabled } = await deps.importSync();
    sync = startCloudSecretSyncIfEnabled(log);
  } catch (err) {
    failures.push(`secret sync (${reason(err)})`);
  }

  if (failures.length > 0) {
    let usesCloud = false;
    try { usesCloud = deps.usesCloud(); } catch { /* reads as not using the cloud */ }
    if (usesCloud) log(`cloud services did not start: ${failures.join('; ')}. The server runs without them.`);
  }

  return {
    stop() {
      try { heartbeat?.stop(); } catch { /* already stopped */ }
      try { sync?.stop(); } catch { /* already stopped */ }
    },
  };
}
