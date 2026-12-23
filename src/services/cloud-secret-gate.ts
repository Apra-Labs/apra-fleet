/**
 * What credential-store.ts needs of the cloud device sync, without loading
 * any cloud module: the slot the running sync puts its secret store in, the
 * block that replaces it when the sync could not start, the manifest policy
 * reading, and the list of detached secrets. Keep cloud imports out of this
 * file (types only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { cloudDeviceSyncEnabled, deviceHasJoined } from './cloud-joined.js';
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

export const CLOUD_DETACHED_FILE = 'cloud-detached-secrets.json';

/** Same folder as credentials.json. */
export function cloudDetachedPath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_DETACHED_FILE);
}

export function readDetachFile(file: string): DetachRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { detached?: unknown };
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
}

let blocked = false;

/**
 * Called when the cloud secret sync could not load or start, so no sync runs. If the sync
 * applies to this device (joined, cloud.deviceSync on), the cloud may hold a
 * stricter policy, or a detach, for any secret name, and it cannot be read:
 * until the next server start no secret resolves here (fail closed). Two uses
 * of a live secret are the exceptions, and a running sync does not override
 * them either: as the KB token, and to give a member its KB token
 * (provision_kb_auth, provision-auth-kinds.ts). On any other device this does nothing. Returns
 * whether secrets are now blocked.
 */
export function blockSecretsWithoutCloudStore(enabled: () => boolean = () => cloudDeviceSyncEnabled()): boolean {
  // Whether the sync applies is unknown: a joined device is blocked, any other is not.
  try { blocked = enabled(); } catch { blocked = deviceHasJoined(); }
  // A start that threw half way may have left its empty store here.
  if (blocked) active = null;
  return blocked;
}

/** True while secrets are refused because the cloud secret store could not start. */
export function cloudSecretsBlocked(): boolean {
  return blocked && active === null;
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
  enabled: () => boolean = () => cloudDeviceSyncEnabled(),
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
