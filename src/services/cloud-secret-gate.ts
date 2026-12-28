/**
 * What credential-store.ts needs of the cloud device sync, without loading
 * any cloud module: the slot the running sync puts its secret store in, the
 * block that replaces it when the sync could not start, the manifest policy
 * reading, the list of detached secrets, and the notes of what was made from a
 * cloud secret. Keep cloud imports out of this file (types only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { cloudDeviceSyncEnabled, deviceCredentialsUnusable, deviceHasJoined } from './cloud-joined.js';
import { cloudDeviceSyncSwitchOn } from './user-config.js';
import type { CloudSecretEntry, CloudSecretStore } from './cloud-secret-store.js';

export type ManifestPolicy = 'allow' | 'confirm' | 'deny';

/** The policy a manifest entry gives: allow, confirm or deny; absent or unknown -> deny (fail closed). */
export function manifestPolicy(entry: Pick<CloudSecretEntry, 'networkPolicy'>): ManifestPolicy {
  const p = entry.networkPolicy;
  return p === 'allow' || p === 'confirm' || p === 'deny' ? p : 'deny';
}

/** A detach record: by id once known; a CLI delete records the name only (bound to ids at the next read). */
export interface DetachRecord {
  id?: string;
  name: string;
  at: number;
}

export const CLOUD_SECRETS_FILE = 'cloud-secrets.json';

/** The stored cloud secrets (cloud-secret-file.ts), in the folder of credentials.json. */
export function cloudSecretsPath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_SECRETS_FILE);
}

export const CLOUD_DETACHED_FILE = 'cloud-detached-secrets.json';

/** Same folder as credentials.json. */
export function cloudDetachedPath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_DETACHED_FILE);
}

/** `unread`: told when the file is there but could not be read just now (not when it is damaged). */
export function readDetachFile(file: string, unread: () => void = () => {}): DetachRecord[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch (err: any) {
    if (err?.code !== 'ENOENT') unread();
    return [];
  }
  try {
    const parsed = JSON.parse(text) as { detached?: unknown };
    if (!Array.isArray(parsed?.detached)) return [];
    return parsed.detached.filter((r): r is DetachRecord =>
      !!r && typeof r === 'object'
      && typeof (r as DetachRecord).name === 'string'
      && typeof (r as DetachRecord).at === 'number'
      && ((r as DetachRecord).id === undefined || typeof (r as DetachRecord).id === 'string'));
  } catch {
    return [];
  }
}

export function writeDetachFile(file: string, records: DetachRecord[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, detached: records }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    enforceOwnerOnly(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

let active: CloudSecretStore | null = null;

/** The store of the running sync, or null (not joined, switch off, or not started). */
export function activeCloudSecretStore(): CloudSecretStore | null {
  return active;
}

export function setActiveCloudSecretStore(store: CloudSecretStore | null): void {
  active = store;
  // A sync that started after all replaces the block of an earlier try, also once it stops.
  if (store) blocked = false;
}

let blocked = false;

/** Whether the sync applies to this device, also when its credential file cannot be read. */
function cloudSyncApplies(): boolean {
  return cloudDeviceSyncEnabled() || (cloudDeviceSyncSwitchOn() && deviceCredentialsUnusable());
}

/**
 * Called when the cloud secret sync could not load or start, so no sync runs. If the sync
 * applies to this device (joined, also when its credential file cannot be
 * read, and cloud.deviceSync on), the cloud may hold a
 * stricter policy, or a detach, for any secret name, and it cannot be read:
 * until the next server start no secret resolves here (fail closed). Two uses
 * of a live secret are the exceptions, and a running sync does not override
 * them either: as the KB token, and to give a member its KB token
 * (provision_kb_auth, provision-auth-kinds.ts). On any other device this does nothing. Returns
 * whether secrets are now blocked.
 */
export function blockSecretsWithoutCloudStore(enabled: () => boolean = cloudSyncApplies): boolean {
  // Whether the sync applies is unknown: a joined device is blocked, any other is not.
  try { blocked = enabled(); } catch { blocked = deviceHasJoined(); }
  // A start that threw half way may have left its empty store here.
  if (blocked) active = null;
  return blocked;
}

/**
 * Why every secret is refused now, or null: the cloud secret store could not
 * start, or its file is damaged and the cloud has not sent its list yet. In
 * both cases a stricter cloud rule for any name cannot be ruled out.
 */
export function cloudSecretsBlockedWhy(): 'not-started' | 'damaged' | null {
  if (active) return active.rulesUnknown() ? 'damaged' : null;
  return blocked ? 'not-started' : null;
}

/** True while every secret is refused (cloudSecretsBlockedWhy). */
export function cloudSecretsBlocked(): boolean {
  return cloudSecretsBlockedWhy() !== null;
}

let signInsChanged: (() => void) | null = null;

/** Set by the running sync: looks at the git sign-ins made from cloud secrets again. */
export function setCloudSignInsListener(fn: (() => void) | null): void {
  signInsChanged = fn;
}

/** A git sign-in was made from a cloud secret (provision_vcs_auth). Never throws. */
/** True while cloud secrets are in use on this computer. */
export function cloudSecretsInUse(): boolean {
  return activeCloudSecretStore() !== null;
}

export function cloudSignInsChanged(): void {
  try { signInsChanged?.(); } catch { /* looked at again after the next pull */ }
}

/**
 * A secret was copied to a place where a new value does not reach it (the SSH
 * password of a member, an AI sign-in, a KB token, the GitHub App key), so that
 * the log can name that place when the cloud secret changes. `cloud`: the
 * secret it came from, absent for a local one. Does nothing without a running
 * sync. Never throws.
 */
export function noteCloudSecretCopy(
  cloud: { id: string; name: string; valueVersion: number } | undefined,
  use: Parameters<CloudSecretStore['noteCopy']>[2],
  memberId?: string,
): void {
  try { active?.noteCopy(cloud, cloud?.name ?? '', use, memberId); } catch { /* only a log line depends on it */ }
}

/** Test helper: lifts the block. */
export function resetCloudSecretsBlock(): void {
  blocked = false;
}

/**
 * A local delete of `name`. In the server (sync running) it detaches the
 * cloud secret of that name and answers whether one was attached. In another
 * process (the CLI), which cannot see the cloud manifest, it records a
 * name-only detach (bound by the server at its next read) only when a local
 * secret of that name was deleted and sync applies to this device, and
 * answers false. A name that exists nowhere locally records nothing, so a
 * mistyped name is reported as not found. Otherwise it does nothing.
 */
export function cloudDetachOnLocalDelete(
  name: string,
  deletedLocally: boolean,
  enabled: () => boolean = cloudSyncApplies,
): boolean {
  const store = activeCloudSecretStore();
  if (store) return store.detachName(name);
  if (!deletedLocally || !enabled()) return false;
  const file = cloudDetachedPath();
  const records = readDetachFile(file);
  if (!records.some((r) => r.id === undefined && r.name === name)) {
    records.push({ name, at: Date.now() });
    writeDetachFile(file, records);
  }
  return false;
}
