/**
 * The file the cloud secrets of this device are kept in (cloud-secrets.json,
 * next to credentials.json). Read and written by cloud-secret-store.ts only.
 *
 *  - A file of its own: a release that does not know it ignores it. In
 *    credentials.json such a release would take a cloud secret for a local
 *    one, without the cloud's rules.
 *  - Values are encrypted with the key of the local secrets. The entry of a
 *    temporary secret never has one.
 *  - Readable by this user only. A file that cannot be restricted is not
 *    written at all.
 *  - One record per secret holds the value and the version it belongs to, and
 *    the whole file is replaced by rename, so a crash leaves the old file or
 *    the new one.
 *  - It belongs to one join (server, workspace, device).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { restrictToOwner, type OwnerOnlyDeps } from '../utils/owner-only-fs.js';
import type { CloudSecretEntry } from './cloud-secret-store.js';

const FILE_VERSION = 1;

/** The join a file belongs to. The credential is not part of it: a renewed one is still the same device. */
export interface SecretFileJoin { server: string; workspaceId: string; deviceId: string }

export interface StoredSecret {
  entry: CloudSecretEntry;
  /** The encrypted value and the version it is of. */
  enc?: string;
  valueVersion?: number;
}

/** A place on this computer or a member that holds a copy of a cloud secret. Names and ids only. */
export interface CopyNote {
  id: string;
  name: string;
  valueVersion: number;
  use: 'ssh-password' | 'llm-auth' | 'kb-token' | 'github-app-key';
  /** The local member id; absent for a copy of the server itself. */
  memberId?: string;
}

/** The cloud refused the credential; `at401`: when its own 401 came first. `credential` is a fingerprint. */
export interface Suspension { credential: string; at401?: number }

export interface SecretFileContent {
  /** Written without the values: storing them failed. */
  unstored?: true;
  join: SecretFileJoin;
  refused?: Suspension;
  entries: StoredSecret[];
  copies: CopyNote[];
}

export type SecretFileRead =
  | { state: 'none' }
  | { state: 'damaged' }
  | { state: 'ok'; content: SecretFileContent };

export function sameSecretJoin(a: SecretFileJoin, b: SecretFileJoin): boolean {
  const s = (u: string) => u.replace(/\/+$/, '');
  return s(a.server) === s(b.server) && a.workspaceId === b.workspaceId && a.deviceId === b.deviceId;
}

/** A well-formed manifest entry (its policy and scope are judged where they are used). */
export function isCloudSecretEntry(e: unknown): e is CloudSecretEntry {
  if (!e || typeof e !== 'object') return false;
  const x = e as Record<string, unknown>;
  return typeof x.id === 'string' && x.id.length > 0
    && typeof x.name === 'string'
    && typeof x.kind === 'string'
    && typeof x.valueVersion === 'number'
    && (x.expiresAt === null || typeof x.expiresAt === 'number')
    && typeof x.updatedAt === 'number';
}

/** The known fields only: whatever else a manifest entry carries is never written. */
function entryFields(e: CloudSecretEntry): CloudSecretEntry {
  const { id, name, kind, valueVersion, expiresAt, updatedAt, networkPolicy, deviceLinked, members, transient } = e;
  return { id, name, kind, valueVersion, expiresAt, updatedAt, networkPolicy, deviceLinked, members, ...(transient !== undefined ? { transient } : {}) };
}

const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** On Windows a scanner can hold a file for a moment: try again for up to half a second. */
function whileBusy<T>(fn: () => T): T {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (err) {
      if (i >= 10 || !BUSY.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string';

function parse(raw: string): SecretFileContent | null {
  const f = JSON.parse(raw) as { version?: unknown; join?: SecretFileJoin; refused?: Suspension; unstored?: unknown; entries?: unknown; copies?: unknown } | null;
  if (!f || f.version !== FILE_VERSION || !f.join || !isStr(f.join.server) || !isStr(f.join.workspaceId) || !isStr(f.join.deviceId) || !Array.isArray(f.entries)) return null;
  const entries: StoredSecret[] = [];
  for (const e of f.entries as StoredSecret[]) {
    // One entry that cannot be read could be the one with the strict rule: the file counts as damaged.
    if (!e || !isCloudSecretEntry(e.entry)) return null;
    entries.push({ entry: entryFields(e.entry), ...(isStr(e.enc) && typeof e.valueVersion === 'number' ? { enc: e.enc, valueVersion: e.valueVersion } : {}) });
  }
  if (f.refused !== undefined && !isStr(f.refused?.credential)) return null;
  const copies = (Array.isArray(f.copies) ? f.copies as CopyNote[] : []).filter((c) => !!c && isStr(c.id) && isStr(c.name) && isStr(c.use) && typeof c.valueVersion === 'number');
  return {
    join: { server: f.join.server, workspaceId: f.join.workspaceId, deviceId: f.join.deviceId },
    ...(f.refused ? { refused: { credential: f.refused.credential, ...(typeof f.refused.at401 === 'number' ? { at401: f.refused.at401 } : {}) } } : {}),
    ...(f.unstored === true ? { unstored: true as const } : {}),
    entries,
    copies,
  };
}

export function readSecretFile(file: string): SecretFileRead {
  let raw: string;
  try { raw = whileBusy(() => fs.readFileSync(file, 'utf-8')); } catch (err) {
    return { state: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'damaged' };
  }
  try {
    const content = parse(raw);
    return content ? { state: 'ok', content } : { state: 'damaged' };
  } catch {
    return { state: 'damaged' };
  }
}

/** The text of the file; the same content gives the same text. */
export function secretFileText(c: SecretFileContent): string {
  return JSON.stringify({
    version: FILE_VERSION,
    join: { server: c.join.server, workspaceId: c.join.workspaceId, deviceId: c.join.deviceId },
    ...(c.refused ? { refused: c.refused } : {}),
    ...(c.unstored ? { unstored: true } : {}),
    entries: c.entries.map((e) => ({ entry: entryFields(e.entry), ...(e.enc !== undefined ? { enc: e.enc, valueVersion: e.valueVersion } : {}) })),
    copies: c.copies,
  }, null, 2);
}

/** Replaces the file in one step. Throws when it cannot be written or restricted; nothing of the new text is left then. */
export function writeSecretFile(file: string, text: string, deps: OwnerOnlyDeps = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    // Restricted while it is still empty.
    fs.writeFileSync(tmp, '', { mode: 0o600, flag: 'wx' });
    const why = restrictToOwner(tmp, 'file', deps);
    if (why) throw new Error('the file could not be restricted to this user');
    writeToDisk(tmp, text);
    whileBusy(() => fs.renameSync(tmp, file));
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* swept at the next start */ }
  }
}

/** Writes and waits until it is on the disk: a power cut then leaves the old file or the new one. */
function writeToDisk(file: string, text: string): void {
  const fd = fs.openSync(file, 'w', 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/**
 * Puts a text WITHOUT values over the file, in place: it needs no second file
 * and no permission of its own. When it does not fit either, the file is empty,
 * which reads as damaged. Throws then, and when the old content is still there.
 */
export function overwriteSecretFile(file: string, textWithoutValues: string): void {
  whileBusy(() => writeToDisk(file, textWithoutValues));
}

/** Removes the file. Throws when it is still there. */
export function deleteSecretFile(file: string): void {
  whileBusy(() => fs.rmSync(file, { force: true }));
}

/** Removes temp files a crash left behind. */
export function sweepSecretTemp(file: string): void {
  try {
    const base = `${path.basename(file)}.`;
    for (const f of fs.readdirSync(path.dirname(file))) {
      if (f.startsWith(base) && f.endsWith('.tmp')) { try { fs.rmSync(path.join(path.dirname(file), f), { force: true }); } catch { /* next start */ } }
    }
  } catch { /* no data dir yet */ }
}
