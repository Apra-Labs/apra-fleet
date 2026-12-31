/**
 * The device's record of what it uploaded to the cloud workspace (cloud
 * device upload, src/services/cloud-device-upload.ts). Ids, names and
 * policies only: never a value, a hash of a value or a credential.
 *
 * Kept on disk (cloud-upload-state.json next to credentials.json, owner-only)
 * because it must survive a crash between an upload and the local delete:
 *  - secrets.pending: an upload in flight. Written before the POST (no id
 *    yet) and again right after the 201 (with the new id), so a restart goes
 *    straight to the read-back instead of uploading a second copy.
 *  - secrets.uploaded: per cloud id, the network policy and allowed members
 *    the secret was uploaded with, so a migrated secret keeps its deny or
 *    member limit after the local copy is gone even if the cloud's own policy
 *    is looser (uploadedPolicy in cloud-secret-store.ts).
 *  - members: keyed by the local member id (stable across renames), with the
 *    member's cloud id. That pair is the only link between a cloud member and
 *    a local one: a manifest scope's member ids map to local members through
 *    it (manifestScope in cloud-secret-store.ts), never by name.
 *  - memberIds on a secret record: the local member ids its limit names, so
 *    a renamed member keeps it. `members` (names) is kept beside it for older
 *    versions; a record without memberIds is converted at the next pass.
 *  - secrets.failed: a refusal (400, devices_may_not_update) for one local
 *    record, so the same record is not sent again at every signal.
 *  - A refusal recorded as a bare HTTP 403 (BARE_403) is ignored on read: it
 *    was not about the item, so the item is sent again.
 *  - members, repositories: what was created (or refused) in the cloud, so a
 *    member or repository is uploaded once. Neither is ever deleted locally.
 *
 * Written only while device sync runs (joined AND cloud.deviceSync on).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';

/** The code an older version recorded for a 403 without a cloud error code (a gateway's, not the cloud's). */
const BARE_403 = 'HTTP 403';

export const CLOUD_UPLOAD_STATE_FILE = 'cloud-upload-state.json';

/** The cloud's network policy values. The device itself runs allow or deny. */
export type CloudNetworkPolicy = 'allow' | 'confirm' | 'deny';

export interface PendingUpload {
  /** The local record's created_at when the upload started (its identity). */
  createdAt: string;
  /** Set once the cloud answered 201 (or a 409 was matched to an id). */
  cloudId?: string;
  networkPolicy: CloudNetworkPolicy;
  /** Local member names, or '*' for every member of this device. */
  members: string[] | '*';
  /** The same members as local member ids (absent on records written before ids). */
  memberIds?: string[] | '*';
  /** 'patch': a rotation of a secret this device uploaded; resent until read back. */
  op?: 'post' | 'patch';
  /** cloudId is a secret this device created (from its own 201). */
  own?: boolean;
}

export interface UploadedSecret {
  name: string;
  networkPolicy: CloudNetworkPolicy;
  /** Local member names when recorded (older versions read this). */
  members: string[] | '*';
  /** The same members as local member ids: what the device enforces (absent on records written before ids). */
  memberIds?: string[] | '*';
  /**
   * True only when this device created the cloud secret (it saw the 201). A
   * same-named cloud secret found by 409 or the manifest is not its own: the
   * device never updates it, and keeps only its limits here.
   */
  own?: boolean;
}

export interface FailedUpload {
  createdAt: string;
  code: string;
}

export interface UploadedMember {
  /** The member's name when it was last seen; for log lines only, never matched. */
  name: string;
  /** friendlyName + workFolder when sent; a change sends it again after a refusal. */
  sig: string;
  cloudId?: string;
  refused?: string;
  /** The cloud member of a member order that had the name or folder at the refusal: once it is gone, sent again. */
  takenBy?: string;
  /** The member's name in the cloud as last seen or set by this device. A local name that differs is a local rename to send. */
  cloudName?: string;
  /** The cloud row's version that cloudName belongs to (last write wins on it). */
  version?: number;
  /** A rename the cloud refused (name_taken, in_use, or a local name clash): not sent or applied again until the name changes. */
  renameRefused?: { name: string; code: string };
}

export interface UploadedRepository {
  cloudId?: string;
  refused?: string;
}

export interface CloudUploadState {
  version: 1;
  secrets: {
    pending: Record<string, PendingUpload>;
    uploaded: Record<string, UploadedSecret>;
    failed: Record<string, FailedUpload>;
  };
  /** Keyed by the local member id. */
  members: Record<string, UploadedMember>;
  /** Keyed by the repository match key (see repositoryKey). */
  repositories: Record<string, UploadedRepository>;
  /**
   * The joined device and workspace this state belongs to. A state bound to
   * another device or workspace (a re-join) is never reused: the upload
   * starts over from an empty state. Absent in files from before it existed:
   * bound to the current join at the next pass.
   */
  binding?: { deviceId: string; workspaceId: string };
}

export function emptyUploadState(): CloudUploadState {
  return { version: 1, secrets: { pending: {}, uploaded: {}, failed: {} }, members: {}, repositories: {} };
}

/** Same folder as credentials.json. */
export function cloudUploadStatePath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_UPLOAD_STATE_FILE);
}

const POLICIES = new Set(['allow', 'confirm', 'deny']);

function isMembers(v: unknown): v is string[] | '*' {
  return v === '*' || (Array.isArray(v) && v.every((m) => typeof m === 'string'));
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

/** The upload state file exists but cannot be read or parsed. */
export class UploadStateUnreadableError extends Error {
  readonly code = 'E-CLOUD-UPLOAD-STATE';
  constructor(readonly file: string, cause: string) {
    super(`cloud upload state ${file} could not be read (${cause}). It holds the network policy and members of secrets already moved to the cloud, so no cloud secret resolves on this device and nothing is uploaded until it reads again. To recover, fix that file (valid JSON, not held open by another program) or restore it from a backup; it is read again at the next cloud signal or reconnect, or restart the server. Removing the file also recovers, but forgets those policies and members (migrated secrets then resolve as allow for all members).`);
    this.name = 'UploadStateUnreadableError';
  }
}

/**
 * Reads the file. Only a missing file (ENOENT) is an empty state. Any other
 * read or parse failure throws UploadStateUnreadableError: an empty state
 * would forget the limits of migrated secrets, so the callers fail closed.
 * Malformed entries inside a readable file are dropped.
 */
export function readUploadState(file: string = cloudUploadStatePath()): CloudUploadState {
  const out = emptyUploadState();
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return out;
    throw new UploadStateUnreadableError(file, code ?? 'read error');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new UploadStateUnreadableError(file, 'not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UploadStateUnreadableError(file, 'not a JSON object');
  const raw = obj(parsed);
  const secrets = obj(raw.secrets);
  for (const [name, v] of Object.entries(obj(secrets.pending))) {
    const p = obj(v);
    if (typeof p.createdAt === 'string' && POLICIES.has(p.networkPolicy as string) && isMembers(p.members)
      && (p.cloudId === undefined || typeof p.cloudId === 'string')) {
      out.secrets.pending[name] = { createdAt: p.createdAt, networkPolicy: p.networkPolicy as CloudNetworkPolicy, members: p.members, ...(isMembers(p.memberIds) ? { memberIds: p.memberIds } : {}), ...(p.cloudId ? { cloudId: p.cloudId as string } : {}), ...(p.op === 'patch' || p.op === 'post' ? { op: p.op } : {}), ...(p.own === true ? { own: true } : {}) };
    }
  }
  for (const [id, v] of Object.entries(obj(secrets.uploaded))) {
    const u = obj(v);
    if (typeof u.name === 'string' && POLICIES.has(u.networkPolicy as string) && isMembers(u.members)) {
      out.secrets.uploaded[id] = { name: u.name, networkPolicy: u.networkPolicy as CloudNetworkPolicy, members: u.members, ...(isMembers(u.memberIds) ? { memberIds: u.memberIds } : {}), ...(u.own === true ? { own: true } : {}) };
    }
  }
  for (const [name, v] of Object.entries(obj(secrets.failed))) {
    const f = obj(v);
    if (typeof f.createdAt === 'string' && typeof f.code === 'string' && f.code !== BARE_403) out.secrets.failed[name] = { createdAt: f.createdAt, code: f.code };
  }
  for (const [id, v] of Object.entries(obj(raw.members))) {
    const m = obj(v);
    if (m.refused === BARE_403 && typeof m.cloudId !== 'string') continue;
    if (typeof m.name === 'string' && typeof m.sig === 'string') {
      const rr = obj(m.renameRefused);
      out.members[id] = {
        name: m.name, sig: m.sig,
        ...(typeof m.cloudId === 'string' ? { cloudId: m.cloudId } : {}),
        ...(typeof m.refused === 'string' ? { refused: m.refused } : {}),
        ...(typeof m.takenBy === 'string' ? { takenBy: m.takenBy } : {}),
        ...(typeof m.cloudName === 'string' ? { cloudName: m.cloudName } : {}),
        ...(typeof m.version === 'number' && Number.isFinite(m.version) ? { version: m.version } : {}),
        ...(typeof rr.name === 'string' && typeof rr.code === 'string' && rr.code !== BARE_403 ? { renameRefused: { name: rr.name, code: rr.code } } : {}),
      };
    }
  }
  const b = obj(raw.binding);
  if (typeof b.deviceId === 'string' && typeof b.workspaceId === 'string') out.binding = { deviceId: b.deviceId, workspaceId: b.workspaceId };
  for (const [key, v] of Object.entries(obj(raw.repositories))) {
    const r = obj(v);
    if (r.refused === BARE_403 && typeof r.cloudId !== 'string') continue;
    out.repositories[key] = { ...(typeof r.cloudId === 'string' ? { cloudId: r.cloudId } : {}), ...(typeof r.refused === 'string' ? { refused: r.refused } : {}) };
  }
  return out;
}

/** Atomic write (tmp + rename), owner-only. Throws when the file cannot be written. */
export function writeUploadState(state: CloudUploadState, file: string = cloudUploadStatePath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameWithRetry(tmp, file);
    enforceOwnerOnly(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Windows: renaming over a file another process (a scanner) has open can fail
// for a moment with EPERM, EACCES or EBUSY.
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') || attempt >= 10) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
