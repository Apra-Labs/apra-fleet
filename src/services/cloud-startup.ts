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
 * A sync that is switched on while the server runs (apra-fleet join,
 * apra-fleet cloud sync on) is started by the next heartbeat that the cloud
 * accepts, without a restart. Sprints may run then, so that start is all or
 * nothing: secrets resolve as before until the sync has everything it needs,
 * and when it does not get there it is stopped, everything goes on as before,
 * and it is tried again later. It never blocks a secret.
 *
 * This module imports no cloud module at load time on purpose.
 */
import fs from 'node:fs';
import { cloudSyncEnded, deviceCredentialsUnusable, deviceUsesCloud, readDeviceCredentials } from './cloud-joined.js';
import { readDeviceSyncSwitch, refreshCloudConfig } from './user-config.js';
import { blockSecretsWithoutCloudStore, cloudSecretsBlocked, cloudSecretsPath } from './cloud-secret-gate.js';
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

/** After a live start that failed it is tried again this soon, then at growing intervals up to the second. */
export const LIVE_RETRY_MS = 2 * 60 * 1000;
export const LIVE_RETRY_MAX_MS = 30 * 60 * 1000;
const CREDENTIAL_RETRIES = 2;
type Sync = ReturnType<typeof import('./cloud-secret-sync.js').startCloudSecretSyncIfEnabled>;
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
  let stopped = false;
  let sync: Sync = null;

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
  /** The credential with which the sync failed at this server start: that one needs a restart. */
  let failedFor: string | null = null;
  if (!sync && blockSecretsWithoutCloudStore()) {
    try { failedFor = readDeviceCredentials()?.credential ?? null; } catch { /* not readable */ }
    try { log(`cloud secret sync is on but did not start${deviceCredentialsUnusable() ? ' (hub-credentials.json, the cloud credential of this computer, cannot be read; if it stays so, run apra-fleet join with a new key, and the sync starts without a restart)' : ''}: every secret is refused until ${deviceCredentialsUnusable() ? 'the sync works' : 'the server restarts with it working'}, or restarts with cloud.deviceSync off`); } catch { /* never stops the server */ }
  }

  // Keeps a joined device marked Connected in the cloud (apra-fleet join).
  // It runs on every server, so a join done later takes effect without a restart.
  // Its reply's changeSeq and channel advertisement go to the sync, and
  // nowhere when the sync is off or failed to load.
  const startHeartbeat = async (): Promise<void> => {
    const { startDeviceHeartbeat, realHeartbeatDeps } = await deps.importDevice();
    if (stopped) return;
    const beatDeps = realHeartbeatDeps(log, sync?.heartbeatFeed, sync?.applyAdvert, ...(sync?.orders ? [sync.orders] : []));
    // Each tells the other when the cloud accepts the credential.
    if (sync) beatDeps.onAccepted = sync.heartbeatAccepted;
    else {
      // Never called on a computer that has not joined.
      beatDeps.onAccepted = (credential) => { void startLive(credential); };
      const off = beatDeps.syncOff;
      beatDeps.syncOff = () => {
        const now = readDeviceSyncSwitch();
        return now === 'off' || now === 'absent' ? true : liveProblem ?? (starting || off?.() ? '' : false);
      };
    }
    if (sync?.sprintTexts) beatDeps.onSprintTexts = sync.sprintTexts;
    const before = heartbeat;
    heartbeat = startDeviceHeartbeat(beatDeps, sync !== null);
    before?.stop();
    if (sync) sync.onAccepted = (credential) => heartbeat?.accepted?.(credential);
  };

  let starting = false;
  /** A live start that is not finished: stopped with the server. */
  let liveSync: Sync = null;
  /** For the console: why the sync that is switched on does not run. */
  let liveProblem: string | null = failedFor
    ? 'The sync is switched on, but did not start with the apra-fleet server; the log of the server says why. Every secret is refused there until the server is restarted with the sync working or switched off, or until this computer is joined again with a new key.'
    : null;
  let liveTries = 0;
  let nextTry = -Infinity;
  let triedFor: string | null = null;
  /** The heartbeat was accepted while no sync runs: starts it when it was switched on since. Never throws. */
  async function startLive(credential: string): Promise<void> {
    if (stopped || starting || sync || credential === failedFor) return;
    if (readDeviceSyncSwitch() !== 'on') { liveProblem = null; triedFor = null; return; }
    // Another join, or switched off and on: not held up by what failed before.
    if (triedFor !== credential) { triedFor = credential; liveTries = 0; nextTry = -Infinity; }
    if (performance.now() < nextTry || readDeviceCredentials()?.credential !== credential) return;
    starting = true;
    let undoConfig: (() => void) | null = null;
    let started = null as Sync;
    let why = 'its first exchange with the cloud did not complete; the log of the apra-fleet server says more';
    try {
      const { startCloudSecretSyncIfEnabled } = await deps.importSync();
      if (stopped) return;
      undoConfig = refreshCloudConfig();
      // It would delete the secrets file that the sync writes.
      leftovers?.stop();
      started = startCloudSecretSyncIfEnabled(log, true);
      if (started) liveSync = started;
      await started?.firstPull;
    } catch (err) {
      why = 'a part of it could not be loaded or started; the log of the apra-fleet server says more';
      try { log(`cloud secret sync: the start failed (${reason(err)})`); } catch { /* never stops the server */ }
    }
    try {
      if (stopped) return;
      if (started?.inUse?.()) {
        sync = started;
        liveProblem = null;
        log('cloud secret sync started while the server runs; no restart is needed');
        await startHeartbeat();
        return;
      }
      try { started?.stop(); } catch { /* already stopped */ }
      undoConfig?.();
      try { (await (deps.importOutbox ?? (() => import('./cloud-outbox.js')))()).turnOutboxOff(); } catch { /* the next try, or start, sets it */ }
      const wait = Math.min(LIVE_RETRY_MAX_MS, LIVE_RETRY_MS * 2 ** Math.min(liveTries++, 10));
      nextTry = performance.now() + wait - 1000;
      const now = readDeviceSyncSwitch();
      if (now === 'off' || now === 'absent') {
        liveProblem = null;
        triedFor = null;
        log('cloud secret sync: it was switched off while it started; it does not run, and everything goes on as before');
        return;
      }
      const blocked = cloudSecretsBlocked();
      const text = `The sync is switched on, but could not start: ${why}. ${blocked ? 'No secret can be used there until it starts' : 'Everything there goes on as without it'}. It is tried again by itself.`;
      if (liveProblem !== text) log(`cloud secret sync is switched on but could not start: ${why.split(';')[0]}. ${blocked ? 'Every secret stays refused until it does' : 'Secrets and running sprints go on as before'}; it is tried again at growing intervals, and when the server restarts`);
      liveProblem = text;
    } catch (err) {
      try { log(`cloud heartbeat: could not start again (${reason(err)})`); } catch { /* never stops the server */ }
    } finally { liveSync = null; starting = false; }
  }

  try {
    await startHeartbeat();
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
      stopped = true;
      try { liveSync?.stop(); } catch { /* already stopped */ }
      try { heartbeat?.stop(); } catch { /* already stopped */ }
      try { sync?.stop(); } catch { /* already stopped */ }
      try { leftovers?.stop(); } catch { /* already stopped */ }
    },
  };
}
