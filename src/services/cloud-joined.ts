/**
 * The cloud questions non-cloud code may ask, answered without loading any
 * cloud module (so they also work when one of them fails to load): where the
 * credential files are, whether this device has joined, and whether cloud
 * device sync applies to it. Keep cloud imports out of this file.
 *
 * `apra-fleet join` creates install-id before it contacts the cloud
 * (getOrCreateInstallId in cloud-device.ts), and nothing else creates it: the
 * cloud device sync that also reads it only runs on a joined device. A device
 * that never ran join therefore has no install-id, whatever else is in its
 * data dir (for example a credential file left by the retired hub flow).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { cloudDeviceSyncSwitchOn, cloudDeviceSyncTurnedOff } from './user-config.js';

export const INSTALL_ID_PATH = path.join(FLEET_DIR, 'install-id');
export const HUB_CREDENTIALS_PATH = path.join(FLEET_DIR, 'hub-credentials.json');

export interface DeviceCredentials {
  server: string;
  workspaceId: string;
  deviceId: string;
  installId: string;
  credential: string;
}

/** True when both are the same join: server, workspace, device and credential. */
export function sameJoin(a: DeviceCredentials | null | undefined, b: DeviceCredentials | null | undefined): boolean {
  return !!a && !!b && a.server === b.server && a.workspaceId === b.workspaceId && a.deviceId === b.deviceId && a.credential === b.credential;
}

/** Credential shape of an older, retired join flow; read only by legacy readers. */
export interface HubCredentials {
  hubUrl: string;
  machineId: string;
  workspaceId: string;
  jwt: string;
}

/** True once `apra-fleet join` has run on this data dir. Never creates a file. */
export function deviceHasJoined(): boolean {
  try {
    return fs.existsSync(INSTALL_ID_PATH);
  } catch {
    return false;
  }
}

/**
 * True when the device uses the cloud (joined, or cloud.deviceSync
 * configured), so a cloud failure is worth a log line. Never throws.
 */
export function deviceUsesCloud(): boolean {
  if (deviceHasJoined()) return true;
  try { return cloudDeviceSyncSwitchOn(); } catch { return false; }
}

/**
 * Whether the use of cloud secrets has ended on this device for certain: it
 * left the workspace (it joined once and the credential file is gone), or
 * config.json says that cloud.deviceSync is not on. A file that is there but
 * cannot be read says nothing: null, as on a device that never joined.
 */
export function cloudSyncEnded(turnedOff: () => boolean = cloudDeviceSyncTurnedOff): 'left' | 'off' | null {
  if (!deviceHasJoined()) return null;
  try { fs.statSync(HUB_CREDENTIALS_PATH); } catch (err: any) {
    if (err?.code === 'ENOENT') return 'left';
  }
  return turnedOff() ? 'off' : null;
}

let warnedUnreadableCredentials = false;

/** The stored device credentials, or null when this device has not joined. */
export function readDeviceCredentials(): DeviceCredentials | null {
  let parsed: Partial<DeviceCredentials> & { jwt?: string };
  try {
    parsed = JSON.parse(fs.readFileSync(HUB_CREDENTIALS_PATH, 'utf-8'));
  } catch (err: any) {
    if (err?.code !== 'ENOENT') warnUnreadableOnce();
    return null;
  }
  const fields = ['server', 'workspaceId', 'deviceId', 'installId', 'credential'] as const;
  if (!parsed || fields.some((f) => typeof parsed[f] !== 'string' || !parsed[f])) {
    // A credential file of the retired join flow is a known shape, not damage.
    if (!(parsed && typeof parsed.jwt === 'string')) warnUnreadableOnce();
    return null;
  }
  return parsed as DeviceCredentials;
}

/**
 * One stderr line for a credential file that exists but cannot be used. Only
 * on a device that has joined: a stray or leftover file on a device that
 * never joined is not this device's credential, so it stays silent there.
 */
function warnUnreadableOnce(): void {
  if (warnedUnreadableCredentials || !deviceHasJoined()) return;
  warnedUnreadableCredentials = true;
  console.error(`cloud device credentials at ${HUB_CREDENTIALS_PATH} could not be read, so this device is treated as not joined. Run apra-fleet join with a new key.`);
}

/**
 * True when cloud device sync applies to this device: cloud.deviceSync is on
 * AND the device is joined. The switch is read first, so a device with it off
 * never reads the device credential file.
 */
export function cloudDeviceSyncEnabled(
  switchOn: () => boolean = cloudDeviceSyncSwitchOn,
  joined: () => boolean = () => readDeviceCredentials() !== null,
): boolean {
  return switchOn() && joined();
}

/**
 * True when this device has joined and its credential file is there but cannot
 * be used, so the sync cannot start although it may apply. A missing file (it
 * left) and the file of the retired join flow are not that.
 */
export function deviceCredentialsUnusable(): boolean {
  if (!deviceHasJoined()) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(HUB_CREDENTIALS_PATH, 'utf-8')) as { jwt?: unknown } | null;
    return typeof parsed?.jwt !== 'string' && readDeviceCredentials() === null;
  } catch (err: any) {
    return err?.code !== 'ENOENT';
  }
}
