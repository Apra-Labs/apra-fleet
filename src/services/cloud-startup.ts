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
 * When the secret sync applies to this device but does not start, secrets are
 * refused rather than resolved without the cloud's policies.
 *
 * When the use of cloud secrets has ended here (the computer left the
 * workspace, or cloud.deviceSync is off) and something of them is left, that
 * is removed (cloud-secret-signins.ts); without leftovers nothing is loaded.
 *
 * This module imports no cloud module at load time on purpose.
 */
import fs from 'node:fs';
import { cloudSyncEnded, deviceCredentialsUnusable, deviceUsesCloud } from './cloud-joined.js';
import { blockSecretsWithoutCloudStore, cloudSecretsPath } from './cloud-secret-gate.js';
import { anyCloudSignIn } from './vcs-credential-record.js';
import { removeAllSprintTexts } from './sprint-texts-files.js';

export interface CloudServicesHandle {
  stop(): void;
}

export interface CloudStartupDeps {
  importDevice: () => Promise<Pick<typeof import('./cloud-device.js'), 'startDeviceHeartbeat' | 'realHeartbeatDeps'>>;
  importSync: () => Promise<Pick<typeof import('./cloud-secret-sync.js'), 'startCloudSecretSyncIfEnabled'>>;
  /** Default: the real one. */
  importSignIns?: () => Promise<Pick<typeof import('./cloud-secret-signins.js'), 'endCloudSecrets'>>;
  /** True when the device uses the cloud, so a failure is worth a log line. */
  usesCloud: () => boolean;
  /** Default: the real one. */
  importOutbox?: () => Promise<Pick<typeof import('./cloud-outbox.js'), 'turnOutboxOff'>>;
}

export const realCloudStartupDeps: CloudStartupDeps = {
  importDevice: () => import('./cloud-device.js'),
  importSync: () => import('./cloud-secret-sync.js'),
  importSignIns: () => import('./cloud-secret-signins.js'),
  usesCloud: deviceUsesCloud,
};

const CREDENTIAL_RETRIES = 2;
const CREDENTIAL_RETRY_MS = 400;

function reason(err: unknown): string {
  return (err as Error)?.message ?? String(err);
}

/** Never throws. The handle stops whatever did start. */
export async function startCloudServices(
  log: (msg: string) => void,
  deps: CloudStartupDeps = realCloudStartupDeps,
): Promise<CloudServicesHandle> {
  let heartbeatFailure: string | null = null;
  let syncFailure: string | null = null;
  let heartbeat: { stop(): void; accepted?(credential: string): void } | null = null;
  let sync: ReturnType<typeof import('./cloud-secret-sync.js').startCloudSecretSyncIfEnabled> = null;

  // Cloud device sync of workspace secrets: only on a joined device with
  // cloud.deviceSync=true in config.json; otherwise nothing starts. It starts
  // before the heartbeat, whose replies feed it.
  try {
    const { startCloudSecretSyncIfEnabled } = await deps.importSync();
    sync = startCloudSecretSyncIfEnabled(log);
    // Another program can hold the credential file for a moment: read it again. No secret is used meanwhile.
    for (let i = 0; i < CREDENTIAL_RETRIES && !sync && deviceCredentialsUnusable() && blockSecretsWithoutCloudStore(); i++) {
      await new Promise((r) => setTimeout(r, CREDENTIAL_RETRY_MS));
      sync = startCloudSecretSyncIfEnabled(log);
    }
  } catch (err) {
    syncFailure = `secret sync (${reason(err)})`;
  }

  // Sprint texts are recorded only while the sync runs (and the cloud keeps
  // them): without it, the switch and whatever was recorded go. Two stats when
  // there is nothing, which is every computer that never used the cloud.
  if (!sync) removeAllSprintTexts();

  // The use of cloud secrets has ended for certain and something of them is left.
  let leftovers: { stop(): void } | null = null;
  try {
    const ended = sync || syncFailure ? null : cloudSyncEnded();
    if (ended && deps.importSignIns && (fs.existsSync(cloudSecretsPath()) || anyCloudSignIn())) {
      const { endCloudSecrets } = await deps.importSignIns();
      leftovers = endCloudSecrets(ended, log);
    }
  } catch (err) {
    log(`cloud secrets: what is left of them could not be removed (${reason(err)}); it is tried again when the server starts`);
  }

  // Cloud device sync has ended for certain (left, or cloud.deviceSync off):
  // the supervisor's cloud outbox goes with it (cloud-outbox.ts). Nothing
  // is loaded or touched on a device that never joined.
  try {
    if (!sync && !syncFailure && cloudSyncEnded()) {
      const { turnOutboxOff } = await (deps.importOutbox ?? (() => import('./cloud-outbox.js')))();
      turnOutboxOff();
    }
  } catch { /* removed at a later start */ }

  // Fail closed: where the sync applies but did not start, the cloud's secret
  // policies are unknown, so no secret resolves (see cloud-secret-gate.ts).
  if (!sync && blockSecretsWithoutCloudStore()) {
    try { log(`cloud secret sync is on but did not start${deviceCredentialsUnusable() ? ' (hub-credentials.json, the cloud credential of this computer, cannot be read; if a restart does not help, run apra-fleet join with a new key)' : ''}: every secret is refused until the server restarts with it working, or with cloud.deviceSync off`); } catch { /* never stops the server */ }
  }

  // Keeps a joined device marked Connected in the cloud (apra-fleet join).
  // It runs on every server, so a join done later takes effect without a restart.
  // Its reply's changeSeq and channel advertisement go to the sync, and
  // nowhere when the sync is off or failed to load.
  try {
    const { startDeviceHeartbeat, realHeartbeatDeps } = await deps.importDevice();
    const beatDeps = realHeartbeatDeps(log, sync?.heartbeatFeed, sync?.applyAdvert, ...(sync?.orders ? [sync.orders] : []));
    // Each tells the other when the cloud accepts the credential.
    if (sync) beatDeps.onAccepted = sync.heartbeatAccepted;
    if (sync?.sprintTexts) beatDeps.onSprintTexts = sync.sprintTexts;
    heartbeat = startDeviceHeartbeat(beatDeps, sync !== null);
    if (sync) sync.onAccepted = (credential) => heartbeat?.accepted?.(credential);
  } catch (err) {
    heartbeatFailure = `heartbeat (${reason(err)})`;
  }

  const failures = [heartbeatFailure, syncFailure].filter((f): f is string => f !== null);
  if (failures.length > 0) {
    let usesCloud = false;
    try { usesCloud = deps.usesCloud(); } catch { /* reads as not using the cloud */ }
    if (usesCloud) log(`cloud services did not start: ${failures.join('; ')}. The server runs without them.`);
  }

  return {
    stop() {
      try { heartbeat?.stop(); } catch { /* already stopped */ }
      try { sync?.stop(); } catch { /* already stopped */ }
      try { leftovers?.stop(); } catch { /* already stopped */ }
    },
  };
}
