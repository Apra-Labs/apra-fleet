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
 *    the secret was uploaded with. The manifest carries neither, so this is
 *    how a migrated secret keeps its deny or member limit after the local
 *    copy is gone (cloudPolicyFor in cloud-secret-store.ts).
 *  - secrets.failed: a refusal (400, devices_may_not_update) for one local
 *    record, so the same record is not sent again at every signal.
 *  - members, repositories: what was created (or refused) in the cloud, so a
 *    member or repository is uploaded once. Neither is ever deleted locally.
 *
 * Written only while device sync runs (joined AND cloud.deviceSync on).
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';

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
  /** 'patch': a rotation of a secret this device uploaded; resent until read back. */
  op?: 'post' | 'patch';
}

export interface UploadedSecret {
  name: string;
  networkPolicy: CloudNetworkPolicy;
  members: string[] | '*';
}

export interface FailedUpload {
  createdAt: string;
  code: string;
}

export interface UploadedMember {
  name: string;
  /** friendlyName + workFolder when sent; a change sends it again after a refusal. */
  sig: string;
  cloudId?: string;
  refused?: string;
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

/** Reads the file; a missing or unreadable file is an empty state. Malformed entries are dropped. */
export function readUploadState(file: string = cloudUploadStatePath()): CloudUploadState {
  const out = emptyUploadState();
  let raw: Record<string, unknown>;
  try { raw = obj(JSON.parse(fs.readFileSync(file, 'utf-8'))); } catch { return out; }
  const secrets = obj(raw.secrets);
  for (const [name, v] of Object.entries(obj(secrets.pending))) {
    const p = obj(v);
    if (typeof p.createdAt === 'string' && POLICIES.has(p.networkPolicy as string) && isMembers(p.members)
      && (p.cloudId === undefined || typeof p.cloudId === 'string')) {
      out.secrets.pending[name] = { createdAt: p.createdAt, networkPolicy: p.networkPolicy as CloudNetworkPolicy, members: p.members, ...(p.cloudId ? { cloudId: p.cloudId as string } : {}), ...(p.op === 'patch' || p.op === 'post' ? { op: p.op } : {}) };
    }
  }
  for (const [id, v] of Object.entries(obj(secrets.uploaded))) {
    const u = obj(v);
    if (typeof u.name === 'string' && POLICIES.has(u.networkPolicy as string) && isMembers(u.members)) {
      out.secrets.uploaded[id] = { name: u.name, networkPolicy: u.networkPolicy as CloudNetworkPolicy, members: u.members };
    }
  }
  for (const [name, v] of Object.entries(obj(secrets.failed))) {
    const f = obj(v);
    if (typeof f.createdAt === 'string' && typeof f.code === 'string') out.secrets.failed[name] = { createdAt: f.createdAt, code: f.code };
  }
  for (const [id, v] of Object.entries(obj(raw.members))) {
    const m = obj(v);
    if (typeof m.name === 'string' && typeof m.sig === 'string') {
      out.members[id] = { name: m.name, sig: m.sig, ...(typeof m.cloudId === 'string' ? { cloudId: m.cloudId } : {}), ...(typeof m.refused === 'string' ? { refused: m.refused } : {}) };
    }
  }
  for (const [key, v] of Object.entries(obj(raw.repositories))) {
    const r = obj(v);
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
    fs.renameSync(tmp, file);
    enforceOwnerOnly(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
