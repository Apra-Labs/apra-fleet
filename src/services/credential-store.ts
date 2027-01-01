import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { storedValueReader, encryptPassword, decryptPassword } from '../utils/crypto.js';
import { secretStored } from '../utils/secret-stored.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { FLEET_DIR } from '../paths.js';
import { findExecutableOnPath } from '../utils/find-on-path.js';
import { knownTokenFormat } from '../utils/redact-known-secrets.js';
import {
  DEFAULT_PATHEXT,
  defaultIsFile,
  envValue,
  findOnAbsoluteWindowsPath,
} from '../os/windows-executable.js';
import { appendLogRecord, logLine } from '../utils/log-helpers.js';
import { findSecretTokens, formatSecretToken, hasSecretToken, legacyTokenWarning } from './secret-token.js';
import {
  buildProgramInvocation,
  envVarForSecret,
  placeholdersInLiteralText,
  LiveLauncherError,
  type LiveLauncherReason,
  type LiveSecretBinding,
} from './live-secret-runner.js';
import { activeCloudSecretStore, cloudDetachOnLocalDelete, cloudSecretsBlocked, cloudSecretsBlockedWhy, manifestPolicy } from './cloud-secret-gate.js';
import { cloudDeviceSyncEnabled, deviceCredentialsUnusable } from './cloud-joined.js';
import type { CloudSecretEntry, CloudSecretStore, MissingWhy } from './cloud-secret-store.js';

// ---------------------------------------------------------------------------
// Session-tier encryption (AES-256-GCM, key lives only in this process)
// ---------------------------------------------------------------------------
const SESSION_KEY = crypto.randomBytes(32);
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;

function sessionEncrypt(plaintext: string): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, SESSION_KEY, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

function sessionDecrypt(ciphertext: string): string {
  const [ivHex, authTagHex, encrypted] = ciphertext.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGORITHM, SESSION_KEY, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type NetworkPolicy = 'allow' | 'deny';

export interface CredentialMeta {
  name: string;
  scope: 'session' | 'persistent';
  network_policy: NetworkPolicy;
  created_at: string;
  allowedMembers: string[] | '*';
  expiresAt?: string;
  /** Present on a live secret: its value is minted on demand, so scope and expiresAt do not describe a stored value. */
  kind?: 'live';
  /** On a live secret's mint: the time from which a caller that saved the token should replace it. */
  refreshAt?: string;
  /**
   * The record was stored with the removed network policy confirm and now
   * reads as allow. Kept on the record across saves until the network policy
   * is set explicitly (secret --update --allow/--deny, credential_store_update
   * network_policy, or a set that names the policy).
   */
  migratedFrom?: 'confirm';
  /** The value came from the cloud device sync, not from the local secrets. */
  source?: 'cloud';
  /** With a cloud value: which secret it is, for what is made from it (names and ids only). */
  cloud?: { id: string; name: string; valueVersion: number; expiresAt: number | null; workspaceId: string; deviceId: string };
}

interface SessionEntry extends CredentialMeta {
  scope: 'session';
  encryptedValue: string;
}

interface PersistentRecord {
  name: string;
  network_policy: NetworkPolicy;
  created_at: string;
  encryptedValue: string;
  allowedMembers: string[] | '*';
  expiresAt?: string;
  /** See CredentialMeta.migratedFrom. */
  migratedFrom?: 'confirm';
  /**
   * Stored by an orchestrator push (provision_kb_auth: secret --set --provisioned).
   * A later push replaces such a record; any other record of the same name is
   * the user's own and is refused unless the push says --overwrite. A set
   * without --provisioned drops the marker: the user now owns the value.
   */
  provisioned?: true;
}

/**
 * A live secret: a script the orchestrator runs to mint a token on demand.
 * Registered from the CLI only; it shares the name space with static secrets (a
 * name is one or the other), and carries the same policy fields. The record
 * holds no value: inline script text keeps its {{secret.R}} placeholders, and
 * `bindings` names the bound secrets only.
 */
export interface LiveSecretRecord {
  kind: 'live';
  name: string;
  /** An inline script, with {{secret.R}} placeholders. Otherwise program + args. */
  inline?: string;
  program?: string;
  args?: string[];
  bindings: LiveSecretBinding[];
  network_policy: NetworkPolicy;
  allowedMembers: string[] | '*';
  created_at: string;
  /** See CredentialMeta.migratedFrom. */
  migratedFrom?: 'confirm';
}

type StoredRecord = PersistentRecord | LiveSecretRecord;

function isLiveRecord(rec: StoredRecord | undefined): rec is LiveSecretRecord {
  return !!rec && (rec as LiveSecretRecord).kind === 'live';
}

interface CredentialFile {
  version: string;
  credentials: Record<string, StoredRecord>;
}

// ---------------------------------------------------------------------------
// Session store (in-memory)
// ---------------------------------------------------------------------------
const sessionStore = new Map<string, SessionEntry>();

// ---------------------------------------------------------------------------
// Persistent store (credentials.json)
// ---------------------------------------------------------------------------
/** The folder that holds credentials.json. */
export function credentialDataDir(): string {
  return process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR;
}

function getCredentialsPath(): string {
  return path.join(credentialDataDir(), 'credentials.json');
}

function loadCredentialFile(): CredentialFile {
  const credentialsPath = getCredentialsPath();
  const dataDir = path.dirname(credentialsPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(credentialsPath)) {
    return { version: BASE_FILE_VERSION, credentials: {} };
  }
  const file = JSON.parse(fs.readFileSync(credentialsPath, 'utf-8')) as CredentialFile;
  checkFileVersion(file.version, credentialsPath);
  return readRemovedConfirmAsAllow(file);
}

/** The credentials.json version every release reads: static secrets only. */
export const BASE_FILE_VERSION = '1.0';
/**
 * The version written while the file holds a live secret. A release that
 * predates live secrets (0.4.6 and earlier) cannot read such a record (it
 * fails with a raw TypeError), so the version says the file needs a reader
 * that knows them. Deleting every live secret writes BASE_FILE_VERSION again,
 * which an older release reads as before.
 */
export const LIVE_FILE_VERSION = '2.0';
const HIGHEST_KNOWN_MAJOR = 2;

/** The version to write for `file`: 2.0 while it holds a live secret, else 1.0. */
export function credentialFileVersion(file: { credentials: Record<string, unknown> }): string {
  return Object.values(file.credentials ?? {}).some((rec) => isLiveRecord(rec as StoredRecord)) ? LIVE_FILE_VERSION : BASE_FILE_VERSION;
}

/** Refuse, loudly, a file written by a newer release whose records this one may not understand. */
function checkFileVersion(version: unknown, filePath: string): void {
  const major = typeof version === 'string' ? Number.parseInt(version.split('.')[0], 10) : NaN;
  if (Number.isFinite(major) && major > HIGHEST_KNOWN_MAJOR) {
    throw new Error(`${filePath} has version ${version}, written by a newer apra-fleet than this one (reads up to ${HIGHEST_KNOWN_MAJOR}.x). Upgrade apra-fleet; do not edit the file.`);
  }
}

const loggedConfirmRecords = new Set<string>();

/**
 * The `confirm` network policy no longer exists. A record that still holds it
 * reads as `allow` with migratedFrom 'confirm', every reader comes through
 * here, and the file is not rewritten for it. A later save (of any secret)
 * stores allow plus the migratedFrom marker, so the evidence that the operator
 * once asked for confirmation is never silently lost: the marker stays until
 * the policy is set explicitly.
 */
function readRemovedConfirmAsAllow(file: CredentialFile): CredentialFile {
  for (const [name, rec] of Object.entries(file.credentials ?? {})) {
    if ((rec?.network_policy as string) !== 'confirm') continue;
    rec.network_policy = 'allow';
    rec.migratedFrom = 'confirm';
    if (!loggedConfirmRecords.has(name)) {
      loggedConfirmRecords.add(name);
      logLine('credential_store', `secret '${name}' has network_policy confirm; a stored confirm reads as allow. Use apra-fleet secret --update ${name} --deny to block network commands.`);
    }
  }
  return file;
}

function saveCredentialFile(file: CredentialFile): void {
  const credentialsPath = getCredentialsPath();
  const dataDir = path.dirname(credentialsPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  // Write a temp file next to credentials.json, then rename it over: a
  // concurrent reader in another process sees either the old or the new
  // file, never a truncated one.
  const tmpPath = `${credentialsPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  file.version = credentialFileVersion(file);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(file, null, 2), { mode: 0o600 });
    enforceOwnerOnly(tmpPath);
    renameWithRetry(tmpPath, credentialsPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* temp may not exist */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Cross-process lock around a read-modify-write of credentials.json. The
// server and a `secret` CLI process both write the file; the atomic rename
// alone keeps a reader from seeing a torn file, but two writers that both
// load, change different records and save would lose one change. A lock
// file (exclusive create) serializes them. Re-entrant within this process.
// ---------------------------------------------------------------------------
export const CREDENTIAL_LOCK_WAIT_MS = 10_000;
/** A lock older than this, or whose process is gone, is taken over. */
const CREDENTIAL_LOCK_STALE_MS = 30_000;
const CREDENTIAL_LOCK_POLL_MS = 25;
let credentialLockDepth = 0;

function credentialLockPath(): string {
  return `${getCredentialsPath()}.lock`;
}

/** True when the lock's holder is gone (or the lock is older than any write could take). */
function credentialLockIsStale(lockPath: string): boolean {
  try {
    const st = fs.statSync(lockPath);
    if (Date.now() - st.mtimeMs > CREDENTIAL_LOCK_STALE_MS) return true;
    const pid = Number.parseInt(fs.readFileSync(lockPath, 'utf-8'), 10);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch {
    return false; // gone already, or unreadable mid-write: retry
  }
}

/** Run `fn` holding the credentials.json lock. Throws, naming the lock file, after CREDENTIAL_LOCK_WAIT_MS. */
export function withCredentialFileLock<T>(fn: () => T, waitMs: number = CREDENTIAL_LOCK_WAIT_MS): T {
  if (credentialLockDepth > 0) {
    credentialLockDepth++;
    try { return fn(); } finally { credentialLockDepth--; }
  }
  const lockPath = credentialLockPath();
  const dataDir = path.dirname(lockPath);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  let fd: number;
  for (;;) {
    let busy: string;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        if (credentialLockIsStale(lockPath)) {
          try { fs.unlinkSync(lockPath); } catch { /* another process took it over */ }
          continue;
        }
        busy = 'held by another apra-fleet process';
      } else if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        // Windows: the lock file another process just released is still being
        // deleted, or a scanner holds it open. Transient, like EEXIST.
        busy = `${code} creating it`;
      } else {
        throw err;
      }
      if (Date.now() >= deadline) {
        throw new Error(`credentials.json is locked by another apra-fleet process (${lockPath}: ${busy}). Retry; if no apra-fleet process is running, delete that lock file.`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CREDENTIAL_LOCK_POLL_MS);
    }
  }
  credentialLockDepth = 1;
  try {
    return fn();
  } finally {
    credentialLockDepth = 0;
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

const RENAME_RETRIES = 10;
const RENAME_RETRY_DELAY_MS = 20;

// On Windows, renaming over a file another process has open can fail
// transiently (EPERM / EACCES / EBUSY).
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!transient || attempt >= RENAME_RETRIES) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_DELAY_MS);
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function credentialSet(
  name: string,
  plaintext: string,
  persist: boolean,
  network_policy: NetworkPolicy,
  allowedMembers: string[] | '*' = '*',
  ttl_seconds?: number,
  absoluteExpiresAt?: string,
): CredentialMeta {
  return writeCredential(name, plaintext, persist, network_policy, allowedMembers, absoluteExpiresAt ?? expiryFromTtl(ttl_seconds));
}

function expiryFromTtl(ttl_seconds: number | undefined): string | undefined {
  return ttl_seconds !== undefined
    ? new Date(Date.now() + ttl_seconds * 1000).toISOString()
    : undefined;
}

/** What a caller of credentialSetValue named. Anything left out is decided there. */
export interface CredentialSetFields {
  persist?: boolean;
  network_policy?: NetworkPolicy;
  allowedMembers?: string[] | '*';
  ttl_seconds?: number;
  /** An absolute expiry (ISO 8601), or null for none. Replaces the stored one; wins over ttl_seconds. */
  expiresAt?: string | null;
  /** Persistent only: mark the record as stored by an orchestrator push (PersistentRecord.provisioned). */
  provisioned?: boolean;
}

/** credentialSetValue's result: the stored metadata, plus what an existing record supplied. */
export interface CredentialSetResult extends CredentialMeta {
  /** True when the name already had a record. */
  existed: boolean;
  /** True when an existing record supplied at least one field the caller left out. */
  kept: boolean;
  /** The existing record's expiry, when it had already passed and was not carried over. */
  droppedExpiredAt?: string;
}

/**
 * Set a secret's value, as credential_store_set and `secret --set` do.
 * On a name that exists, only the value and the fields named in `given` change; a
 * new name gets persistent, allow, all members. A stored expiry stays unless it has
 * passed, because a kept past expiry would make the new value resolve as expired;
 * a dropped one is reported in droppedExpiredAt.
 *
 * A session value is refused (nothing written) while the name has a persistent
 * record: resolution reads the persistent tier first, so it would never be used.
 *
 * Only this process's session values are visible: a CLI process sees the file alone.
 */
export function credentialSetValue(name: string, plaintext: string, given: CredentialSetFields = {}): CredentialSetResult {
  return withCredentialFileLock(() => credentialSetValueLocked(name, plaintext, given));
}

function credentialSetValueLocked(name: string, plaintext: string, given: CredentialSetFields): CredentialSetResult {
  const stored = loadCredentialFile().credentials[name];
  const session = sessionStore.get(name);
  const existing = stored ?? session;
  const persist = given.persist ?? (stored !== undefined || session === undefined);
  if (!persist && stored !== undefined) {
    throw new Error(
      sessionSetBlockedByExpiredPersistent(name, false)
        ?? sessionValueOverPersistentRefusal(name),
    );
  }
  const keptExpiry = existing && !isLiveRecord(existing) ? existing.expiresAt : undefined;
  const dropsExpiry = given.expiresAt === undefined && given.ttl_seconds === undefined && isExpired(keptExpiry);
  const kept = existing !== undefined && (
    given.network_policy === undefined
    || given.allowedMembers === undefined
    || (given.expiresAt === undefined && given.ttl_seconds === undefined && keptExpiry !== undefined && !dropsExpiry)
  );

  const meta = writeCredential(
    name,
    plaintext,
    persist,
    given.network_policy ?? existing?.network_policy ?? 'allow',
    given.allowedMembers ?? existing?.allowedMembers ?? '*',
    given.expiresAt !== undefined
      ? given.expiresAt ?? undefined
      : given.ttl_seconds !== undefined || isExpired(keptExpiry) ? expiryFromTtl(given.ttl_seconds) : keptExpiry,
    // A kept policy keeps its migration marker; a policy the caller names clears it.
    given.network_policy === undefined && persist && stored && !isLiveRecord(stored) ? stored.migratedFrom : undefined,
    persist && given.provisioned === true,
  );
  const existed = existing !== undefined;
  return dropsExpiry ? { ...meta, existed, kept, droppedExpiredAt: keptExpiry } : { ...meta, existed, kept };
}

/**
 * Who owns the persistent record `name`, for an orchestrator push: absent (no
 * record), provisioned (an earlier push stored it) or user (anything else,
 * including a live secret).
 */
export function persistentRecordOwner(name: string): 'absent' | 'provisioned' | 'user' {
  const rec = loadCredentialFile().credentials[name];
  if (!rec) return 'absent';
  return !isLiveRecord(rec) && rec.provisioned === true ? 'provisioned' : 'user';
}

/**
 * Refusal text for a session value under a name with an unexpired persistent
 * record. It names both fixes: re-set it persistently, or delete the record first.
 */
export function sessionValueOverPersistentRefusal(name: string): string {
  return `Secret '${name}' was NOT stored: it is persistent, so a session value would be hidden by the persistent record. ` +
    `Either re-set it with persist: true (or omit persist; CLI: apra-fleet secret --set ${name}), which keeps its policy and members, ` +
    `or delete the persistent record first (credential_store_delete or apra-fleet secret --delete ${name}) and then set it again.`;
}

/** True when `name` has a record in the file, which a session value would not replace. */
export function hasPersistentRecord(name: string): boolean {
  return loadCredentialFile().credentials[name] !== undefined;
}

/**
 * Metadata of the record stored under `name` in one tier (persistent when
 * `persist`, otherwise session), or undefined. Expired records are returned
 * as-is: nothing is deleted.
 */
export function findCredentialInTier(name: string, persist: boolean): CredentialMeta | undefined {
  if (persist) {
    const record = loadCredentialFile().credentials[name];
    if (!record) return undefined;
    if (isLiveRecord(record)) {
      return { name: record.name, scope: 'persistent', kind: 'live', network_policy: record.network_policy, created_at: record.created_at, allowedMembers: record.allowedMembers ?? '*' };
    }
    return {
      name: record.name,
      scope: 'persistent',
      network_policy: record.network_policy,
      created_at: record.created_at,
      allowedMembers: record.allowedMembers ?? '*',
      expiresAt: record.expiresAt,
      ...(record.migratedFrom ? { migratedFrom: record.migratedFrom } : {}),
    };
  }
  const entry = sessionStore.get(name);
  if (!entry) return undefined;
  return {
    name: entry.name,
    scope: 'session',
    network_policy: entry.network_policy,
    created_at: entry.created_at,
    allowedMembers: entry.allowedMembers,
    expiresAt: entry.expiresAt,
  };
}

/**
 * Refusal text for a session-tier set of `name` while the persistent tier
 * holds an EXPIRED record for it, else null. Resolution checks the persistent
 * tier first, so such a session value could never be used. The write is
 * refused rather than redirected: redirecting would put the value on disk
 * against the caller's storage choice, and letting resolve fall through to
 * the session entry would drop the expired record's policy and members.
 */
export function sessionSetBlockedByExpiredPersistent(name: string, persist: boolean): string | null {
  if (persist) return null;
  const rec = findCredentialInTier(name, true);
  if (!rec?.expiresAt || !isExpired(rec.expiresAt)) return null;
  return `Secret '${name}' was NOT stored: the persistent tier holds an expired record for this name ` +
    `(expired ${rec.expiresAt}), and it would hide a session-tier value. Either re-set it in the persistent tier ` +
    `(apra-fleet secret --set ${name}), which keeps its policy and members, ` +
    `or delete it first (credential_store_delete or apra-fleet secret --delete ${name}) and then set it again.`;
}

function writeCredential(
  name: string,
  plaintext: string,
  persist: boolean,
  network_policy: NetworkPolicy,
  allowedMembers: string[] | '*',
  expiresAt: string | undefined,
  migratedFrom?: 'confirm',
  provisioned = false,
): CredentialMeta {
  const created_at = new Date().toISOString();

  if (persist) {
    withCredentialFileLock(() => {
      const file = loadCredentialFile();
      file.credentials[name] = { name, network_policy, created_at, encryptedValue: encryptPassword(plaintext), allowedMembers, expiresAt, ...(migratedFrom ? { migratedFrom } : {}), ...(provisioned ? { provisioned: true as const } : {}) };
      saveCredentialFile(file);
    });
    // Persistent supersedes session
    sessionStore.delete(name);
    secretStored();
    return { name, scope: 'persistent', network_policy, created_at, allowedMembers, expiresAt, ...(migratedFrom ? { migratedFrom } : {}) };
  }

  // A live secret reads only the persistent record, so a session value under a
  // bound name would serve members a different value from the one it mints with.
  const consumers = secretBoundBy(name);
  if (consumers.length > 0) {
    throw new BoundSecretError(`secret '${name}' is in use by: ${consumers.join(', ')}, so it cannot have a session value. Store it with: apra-fleet secret --set ${name}`);
  }

  sessionStore.set(name, {
    name,
    scope: 'session',
    network_policy,
    created_at,
    encryptedValue: sessionEncrypt(plaintext),
    allowedMembers,
    expiresAt,
  });
  secretStored();
  return { name, scope: 'session', network_policy, created_at, allowedMembers, expiresAt };
}

/** True when `name` is a registered live secret (not a static secret). */
export function isLiveSecret(name: string): boolean {
  return isLiveRecord(loadCredentialFile().credentials[name]);
}

/**
 * The strictest of a live secret's own policy and its bound secrets': deny if
 * any of them is deny, and only the members every one of them is shared with.
 * A live secret mints with its bound secrets, so its token must not reach a
 * member, or leave by the network, where they could not. A bound secret that
 * no longer exists adds nothing (the mint fails on it anyway).
 */
export function strictestLivePolicy(
  own: Pick<LiveSecretRecord, 'network_policy' | 'allowedMembers'>,
  bindings: LiveSecretBinding[],
  file: CredentialFile,
): { network_policy: NetworkPolicy; allowedMembers: string[] | '*' } {
  let network_policy = own.network_policy;
  let allowedMembers = own.allowedMembers;
  for (const { secret } of bindings) {
    const bound = file.credentials[secret];
    if (!bound) continue;
    if (bound.network_policy === 'deny') network_policy = 'deny';
    const theirs = bound.allowedMembers ?? '*';
    if (theirs === '*') continue;
    allowedMembers = allowedMembers === '*' ? [...theirs] : allowedMembers.filter((m) => theirs.includes(m));
  }
  return { network_policy, allowedMembers };
}

/** "A" / "A", "B" for a refusal text, with the given quote. */
function quoteNames(names: string[], q: string): string {
  return names.map((n) => `${q}${n}${q}`).join(', ');
}

/** "A" / "A and B" / "A, B and C". */
function andNames(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The bound secrets of live secret `name` that `pick` selects, in binding order, or null when `name` is not a live secret. */
function boundCauses(name: string, pick: (bound: StoredRecord) => boolean): { own: LiveSecretRecord; causes: string[] } | null {
  const file = loadCredentialFile();
  const own = file.credentials[name];
  if (!isLiveRecord(own)) return null;
  const causes: string[] = [];
  for (const { secret } of own.bindings) {
    const bound = file.credentials[secret];
    if (bound && pick(bound) && !causes.includes(secret)) causes.push(secret);
  }
  return { own, causes };
}

/**
 * The refusal text when a deny policy stops live secret `name` going out in a
 * network command because a bound secret is deny (strictestLivePolicy): it
 * names that secret as the one to change. Null when no bound secret is deny
 * (the live secret's own policy is the cause) or `name` is not a live secret.
 */
export function liveDenyByBoundText(name: string): string | null {
  const found = boundCauses(name, (bound) => bound.network_policy === 'deny');
  if (!found || found.causes.length === 0) return null;
  const { own, causes } = found;
  const which = causes.length === 1 ? `its bound secret ${quoteNames(causes, '"')} is deny` : `its bound secrets ${quoteNames(causes, '"')} are deny`;
  const change = own.network_policy === 'deny'
    ? `, and so is its own policy; change ${andNames([...causes, name])}`
    : `; change ${andNames(causes)}, not ${name}`;
  return `Blocked: credential "${name}" has network_policy=deny because ${which}${change}. The command or restart_command contains a network tool.`;
}

/**
 * The refusal text when live secret `name` is not shared with `member` because
 * a bound secret is not (strictestLivePolicy): it names that secret as the one
 * to change. Null when every bound secret is shared with the member (the live
 * secret's own members list is the cause) or `name` is not a live secret.
 */
export function liveMemberExcludedByBoundText(name: string, member: string, allowed: string[]): string | null {
  const found = boundCauses(name, (bound) => {
    const theirs = bound.allowedMembers ?? '*';
    return theirs !== '*' && !theirs.includes(member);
  });
  if (!found || found.causes.length === 0) return null;
  const { own, causes } = found;
  const which = causes.length === 1 ? `its bound secret ${quoteNames(causes, "'")} is not shared with it` : `its bound secrets ${quoteNames(causes, "'")} are not shared with it`;
  const ownExcludes = own.allowedMembers !== '*' && !own.allowedMembers.includes(member);
  const change = ownExcludes
    ? `, and neither is '${name}' itself; change ${andNames([...causes, name])}`
    : `; change ${andNames(causes)}, not ${name}`;
  return `Credential '${name}' is not accessible to member '${member}' because ${which}${change}. Allowed: ${allowed.join(', ')}`;
}

/**
 * The live secret registered under `name`, or null (static secrets and unknown
 * names give null). Its network_policy and allowedMembers are the effective
 * ones (strictestLivePolicy): every resolve reads them here, so a bound secret
 * made stricter after registration restricts the live secret at once.
 */
export function lookupLiveSecret(name: string): LiveSecretRecord | null {
  const file = loadCredentialFile();
  const rec = file.credentials[name];
  if (!isLiveRecord(rec)) return null;
  return { ...rec, ...strictestLivePolicy(rec, rec.bindings, file) };
}

/** Every registered live secret, sorted by name. */
export function listLiveSecrets(): LiveSecretRecord[] {
  return Object.values(loadCredentialFile().credentials)
    .filter(isLiveRecord)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The live secrets bound to `name`, from an already loaded file. */
function consumersOf(file: CredentialFile, name: string): string[] {
  return Object.values(file.credentials)
    .filter(isLiveRecord)
    .filter((rec) => rec.bindings.some((b) => b.secret === name))
    .map((rec) => rec.name)
    .sort();
}

/** The live secrets bound to `name`, read from the store. */
export function secretBoundBy(name: string): string[] {
  return consumersOf(loadCredentialFile(), name);
}

/** An operation that a binding forbids. The message names the secret and the remedy, never a value. */
export class BoundSecretError extends Error {
  readonly code = 'E-SECRET-BOUND';
  constructor(message: string) {
    super(message);
    this.name = 'BoundSecretError';
  }
}

/** The named secret is bound to a live secret: it stays until the consuming live secret is deleted. */
export class SecretInUseError extends Error {
  readonly code = 'E-SECRET-IN-USE';
  constructor(readonly secret: string, readonly consumers: string[]) {
    super(`secret '${secret}' is in use by: ${consumers.join(', ')}`);
    this.name = 'SecretInUseError';
  }
}

export type LiveRegistrationReason =
  | 'name-in-use'
  | 'program-not-found'
  | 'placeholder-in-args'
  | 'placeholder-not-expanded'
  | 'cleartext-token'
  | 'bad-env'
  | 'binding-collision'
  | 'binding-self'
  | 'binding-missing'
  | 'binding-unreadable'
  | 'binding-session'
  | 'binding-live'
  | LiveLauncherReason;

/** A live secret cannot be registered as given. The message carries names only, never script text or a value. */
export class LiveRegistrationError extends Error {
  constructor(readonly reasonCode: LiveRegistrationReason, message: string) {
    super(message);
    this.name = 'LiveRegistrationError';
  }
}

export type LiveSecretSpec =
  | { inline: string }
  | { program: string; args: string[]; env: Array<{ env: string; value: string }> };

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV = 'FLEET_CREDENTIAL';

function rejectCleartext(text: string): void {
  const format = knownTokenFormat(text);
  if (format) {
    throw new LiveRegistrationError(
      'cleartext-token',
      `the script looks like it holds a ${format} in cleartext. Store it (apra-fleet secret --set NAME) and reference it as a secret placeholder.`,
    );
  }
}

/** Bound env var names, refused when two differ only by case or by the - to _ mapping. */
function checkBindings(name: string, bindings: LiveSecretBinding[], file: CredentialFile): void {
  const seen = new Map<string, string>();
  for (const { env, secret } of bindings) {
    const folded = env.toUpperCase();
    const other = seen.get(folded);
    if (other !== undefined) {
      throw new LiveRegistrationError('binding-collision', `bound secrets "${other}" and "${secret}" map to the same env var ${env}: rename one`);
    }
    seen.set(folded, secret);
  }
  const persist = `store it with: apra-fleet secret --set`;
  for (const { secret } of bindings) {
    if (secret === name) {
      throw new LiveRegistrationError('binding-self', `live secret "${name}" cannot be bound to itself`);
    }
    const rec = file.credentials[secret];
    if (isLiveRecord(rec)) {
      throw new LiveRegistrationError('binding-live', `bound secret "${secret}" is a live secret: live secrets cannot be bound to another live secret`);
    }
    if (sessionStore.has(secret)) {
      throw new LiveRegistrationError('binding-session', `bound secret "${secret}" has a session value, which a bound secret cannot have: ${persist} ${secret}`);
    }
    if (!rec) {
      throw new LiveRegistrationError('binding-missing', `bound secret "${secret}" does not exist as a persistent secret: ${persist} ${secret}`);
    }
    try {
      decryptPassword(rec.encryptedValue);
    } catch {
      throw new LiveRegistrationError('binding-unreadable', `bound secret "${secret}" could not be read: ${persist} ${secret}`);
    }
  }
}

function checkNameFree(name: string, file: CredentialFile): void {
  const consumers = consumersOf(file, name);
  if (consumers.length > 0) throw new LiveRegistrationError('name-in-use', new SecretInUseError(name, consumers).message);
}

/**
 * Validate a live secret and build its record, without writing anything. Secrets
 * enter only by reference, and every bound secret must be persistent and static.
 * A name already in use keeps its policy fields; a new one gets the defaults of
 * `secret --set`.
 */
export function prepareLiveSecret(name: string, spec: LiveSecretSpec): LiveSecretRecord {
  const file = loadCredentialFile();
  checkNameFree(name, file);
  const references = 'inline' in spec ? [spec.inline] : spec.env.map((e) => e.value);
  const legacyNames = findSecretTokens(references.join('\n')).filter((t) => t.legacy).map((t) => t.name);
  if (legacyNames.length > 0) {
    // The log only: the CLI prints nothing but the registration result.
    appendLogRecord('warn', { tag: 'live-secret', msg: legacyTokenWarning(legacyNames) });
  }
  const fields: Pick<LiveSecretRecord, 'inline' | 'program' | 'args' | 'bindings'> = 'inline' in spec
    ? inlineFields(spec.inline)
    : programFields(spec);
  checkBindings(name, fields.bindings, file);
  const previous = file.credentials[name];
  // Stored no looser than the secrets it binds (see strictestLivePolicy).
  const policy = strictestLivePolicy(
    { network_policy: previous?.network_policy ?? 'allow', allowedMembers: previous?.allowedMembers ?? '*' },
    fields.bindings,
    file,
  );
  return {
    kind: 'live',
    name,
    ...fields,
    ...policy,
    created_at: new Date().toISOString(),
  };
}

function inlineFields(script: string): Pick<LiveSecretRecord, 'inline' | 'bindings'> {
  rejectCleartext(script);
  // A placeholder becomes an env var reference, which single quotes (or a
  // quoted heredoc / here-string) keep literal: the helper would get the
  // reference text, not the value, and mint with it.
  const literal = placeholdersInLiteralText(script, process.platform);
  if (literal.length > 0) {
    throw new LiveRegistrationError(
      'placeholder-not-expanded',
      `the placeholder for ${literal.map((s) => `"${s}"`).join(', ')} is inside single quotes (or a quoted heredoc or here-string), where the shell does not expand it: move it into double quotes or unquoted text`,
    );
  }
  // The legacy spelling is stored canonically, so a later rewrite has one form to match.
  let inline = script;
  const names = new Set<string>();
  for (const token of findSecretTokens(script)) {
    inline = inline.replaceAll(token.raw, formatSecretToken(token.name));
    names.add(token.name);
  }
  return { inline, bindings: [...names].map((secret) => ({ env: envVarForSecret(secret), secret })) };
}

function programFields(spec: Extract<LiveSecretSpec, { program: string }>): Pick<LiveSecretRecord, 'program' | 'args' | 'bindings'> {
  for (const text of [spec.program, ...spec.args]) {
    if (hasSecretToken(text)) {
      throw new LiveRegistrationError('placeholder-in-args', 'a secret placeholder is not allowed in the script path or its args: pass it with --env "VAR={{secret.NAME}}"');
    }
    rejectCleartext(text);
  }
  const bindings = spec.env.map(({ env, value }): LiveSecretBinding => {
    if (!ENV_NAME_RE.test(env)) {
      throw new LiveRegistrationError('bad-env', 'an --env name must match [A-Za-z_][A-Za-z0-9_]*');
    }
    if (env.toUpperCase() === RESERVED_ENV) {
      throw new LiveRegistrationError('bad-env', `--env ${env} is reserved: fleet sets it to the live secret's name`);
    }
    const tokens = findSecretTokens(value);
    if (tokens.length !== 1 || tokens[0].raw !== value) {
      throw new LiveRegistrationError('bad-env', `--env ${env} must be exactly one secret placeholder: secrets enter only by reference`);
    }
    return { env, secret: tokens[0].name };
  });
  const program = resolveLiveProgram(spec.program);
  if (!program) {
    throw new LiveRegistrationError('program-not-found', `script '${spec.program}' could not be resolved as a file or on an absolute PATH entry`);
  }
  try {
    buildProgramInvocation(program, spec.args, process.platform);
  } catch (err) {
    // Other launch errors surface from the registration run, as start-failed.
    if (err instanceof LiveLauncherError) throw new LiveRegistrationError(err.reasonCode, err.message);
  }
  return { program, args: [...spec.args], bindings };
}

/**
 * Store a prepared live secret, replacing any unbound record of that name. The
 * checks run again on the current file, because the registration test ran in
 * between.
 */
export function saveLiveSecret(record: LiveSecretRecord): void {
  // A live secret holds no ciphertext, so the store may have no key yet. Create
  // it now: the first key creation renames an existing credentials.json aside
  // (crypto.ts), which later on would take this record with it.
  encryptPassword('');
  withCredentialFileLock(() => {
    const file = loadCredentialFile();
    checkNameFree(record.name, file);
    checkBindings(record.name, record.bindings, file);
    file.credentials[record.name] = record;
    saveCredentialFile(file);
  });
  sessionStore.delete(record.name);
}

/**
 * The absolute path of a script file. A name with a path separator is taken as
 * a file; a bare name is looked up on absolute PATH entries only, so neither the
 * cwd nor a relative PATH entry can supply it.
 */
function resolveLiveProgram(program: string): string | null {
  if (program.includes('/') || program.includes('\\')) {
    const abs = path.resolve(program);
    try { return fs.statSync(abs).isFile() ? abs : null; } catch { return null; }
  }
  if (process.platform === 'win32') {
    const pathExts = (envValue(process.env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').map((e) => e.trim().toLowerCase()).filter(Boolean);
    const lower = program.toLowerCase();
    const exts = lower.endsWith('.ps1') || lower.endsWith('.sh') || pathExts.some((ext) => lower.endsWith(ext)) ? [''] : pathExts;
    return findOnAbsoluteWindowsPath(program, exts, { pathValue: envValue(process.env, 'PATH'), isFile: defaultIsFile });
  }
  const absoluteEntries = (process.env.PATH ?? '').split(':').filter((d) => path.isAbsolute(d)).join(':');
  return findExecutableOnPath(program, { envPath: absoluteEntries });
}

export type BoundSecretRead =
  | { status: 'ok'; value: string; expiresAt?: string }
  | { status: 'missing' };

/**
 * A bound secret's value for a live secret run. Ignores allowedMembers, never
 * deletes, and still returns the value of an expired record: the binding is to
 * the name, and the caller warns. Only a persistent static record qualifies.
 */
export function readBoundSecret(name: string): BoundSecretRead {
  const rec = loadCredentialFile().credentials[name];
  if (!rec || isLiveRecord(rec)) return { status: 'missing' };
  return { status: 'ok', value: decryptPassword(rec.encryptedValue), expiresAt: rec.expiresAt };
}

/**
 * The plaintext of every static secret this device holds (session and
 * persistent, expired ones included; live records hold no value). In memory
 * only, for the best-effort redaction of text that leaves the device (the
 * cloud beads snapshot); never logged or stored. A record that cannot be decrypted is
 * skipped.
 */
export function localSecretValuesForRedaction(): string[] {
  const out: string[] = [];
  const take = (enc: string, decrypt: (e: string) => string) => { try { out.push(decrypt(enc)); } catch { /* unreadable: skipped */ } };
  for (const entry of sessionStore.values()) take(entry.encryptedValue, sessionDecrypt);
  for (const rec of Object.values(loadCredentialFile().credentials)) if (!isLiveRecord(rec)) take(rec.encryptedValue, decryptPassword);
  return out;
}

/** A secret value to look for in a text, and a mark that names this value without saying anything about it. */
export interface RedactionSecret { value: string; mark: string }

/** The mark of an encrypted value: the random number it was encrypted with, which is stored in front of it. */
export function redactionMark(encrypted: string): string {
  return encrypted.split(':', 1)[0];
}

/**
 * As localSecretValuesForRedaction, with a mark for each value, for a caller
 * that must not miss one: throws when credentials.json or the encryption key
 * cannot be read. Only a single damaged record is skipped.
 */
export function localSecretsForRedaction(): RedactionSecret[] {
  const out: RedactionSecret[] = [];
  const take = (enc: string, decrypt: (e: string) => string) => { try { out.push({ value: decrypt(enc), mark: redactionMark(enc) }); } catch { /* damaged: skipped */ } };
  for (const entry of sessionStore.values()) take(entry.encryptedValue, sessionDecrypt);
  const stored = Object.values(loadCredentialFile().credentials).flatMap((rec) => (isLiveRecord(rec) ? [] : [rec.encryptedValue]));
  if (stored.length) { const read = storedValueReader(); for (const enc of stored) take(enc, read); }
  return out;
}

export function credentialList(): CredentialMeta[] {
  const results: CredentialMeta[] = [];

  for (const entry of sessionStore.values()) {
    results.push({ name: entry.name, scope: entry.scope, network_policy: entry.network_policy, created_at: entry.created_at, allowedMembers: entry.allowedMembers, expiresAt: entry.expiresAt });
  }

  const file = loadCredentialFile();
  for (const record of Object.values(file.credentials)) {
    const existing = results.findIndex(r => r.name === record.name);
    const meta: CredentialMeta = isLiveRecord(record) ? {
      name: record.name,
      scope: 'persistent',
      kind: 'live',
      network_policy: record.network_policy,
      created_at: record.created_at,
      allowedMembers: record.allowedMembers,
    } : {
      name: record.name,
      scope: 'persistent',
      network_policy: record.network_policy,
      created_at: record.created_at,
      allowedMembers: record.allowedMembers ?? '*',
      expiresAt: record.expiresAt,
    };
    if (record.migratedFrom) meta.migratedFrom = record.migratedFrom;
    if (existing !== -1) {
      results[existing] = meta;
    } else {
      results.push(meta);
    }
  }

  return results;
}

/**
 * Delete a credential from both tiers. Throws SecretInUseError, deleting
 * nothing, while a live secret is bound to it.
 */
export function credentialDelete(name: string): boolean {
  const found = withCredentialFileLock(() => credentialDeleteLocked(name));
  // A local delete of a cloud secret detaches it on this device; the cloud copy stays.
  // A no-op unless cloud device sync applies (see cloud-secret-gate.ts).
  const detached = cloudDetachOnLocalDelete(name, found);
  return found || detached;
}

// ---------------------------------------------------------------------------
// Git-backing secret names (git-secret-names.json, names only, never values).
// A secret named here backs, or once backed, a git credential: a
// provision_vcs_auth {{secret.NAME}} token or a setup_git_app private key.
// The cloud device upload keeps these local (provisioning refuses a cloud
// secret, and GitHub App keys stay on the device). Revoking a label or
// removing a member keeps the name; only an explicit delete of the secret
// (credentialDelete: credential_store_delete or the secret CLI) clears it.
// ---------------------------------------------------------------------------
function gitSecretNamesPath(): string {
  return path.join(credentialDataDir(), 'git-secret-names.json');
}

/** The recorded names; [] when the file is missing. Throws when it is unreadable or malformed. */
export function readGitSecretNames(): string[] {
  const p = gitSecretNamesPath();
  let raw: string;
  try { raw = fs.readFileSync(p, 'utf-8'); } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw) as { names?: unknown };
  if (!parsed || !Array.isArray(parsed.names) || parsed.names.some((n) => typeof n !== 'string')) {
    throw new Error(`${p} is not a list of secret names`);
  }
  return parsed.names as string[];
}

function writeGitSecretNames(names: string[]): void {
  const p = gitSecretNamesPath();
  if (!fs.existsSync(path.dirname(p))) fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmpPath = `${p}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify({ names }, null, 2), { mode: 0o600 });
    enforceOwnerOnly(tmpPath);
    renameWithRetry(tmpPath, p);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* temp may not exist */ }
    throw err;
  }
}

/** Adds names to the git-backing set (written only when it changes). Throws when the file is unreadable: it is never overwritten then. */
export function rememberGitSecretNames(names: string[]): void {
  if (names.length === 0) return;
  withCredentialFileLock(() => {
    const current = new Set(readGitSecretNames());
    const size = current.size;
    for (const n of names) current.add(n);
    if (current.size !== size) writeGitSecretNames([...current].sort());
  });
}

/**
 * rememberGitSecretNames for the tools that set up git auth: never throws.
 * The names are recorded on every device (names only), so a device that later
 * joins a cloud workspace already keeps these secrets local. A failure to
 * record them matters only while cloud device sync runs here (joined and
 * cloud.deviceSync on): then `warn` gets one line. Anywhere else it is silent.
 */
export function tryRememberGitSecretNames(
  names: string[],
  warn: (msg: string) => void,
  syncEnabled: () => boolean = () => cloudDeviceSyncEnabled(),
): void {
  try {
    rememberGitSecretNames(names);
  } catch (err: any) {
    let on = false;
    try { on = syncEnabled(); } catch { /* an unreadable sync state reads as off */ }
    if (on) warn(`could not record the git-backing secret names (${err?.code ?? err?.name ?? 'error'}); cloud upload keeps all secrets local until it is readable`);
  }
}

function forgetGitSecretName(name: string): void {
  const current = readGitSecretNames();
  if (current.includes(name)) writeGitSecretNames(current.filter((n) => n !== name));
}

function credentialDeleteLocked(name: string): boolean {
  const file = loadCredentialFile();
  const consumers = consumersOf(file, name);
  if (consumers.length > 0) throw new SecretInUseError(name, consumers);
  let found = false;
  if (sessionStore.has(name)) {
    sessionStore.delete(name);
    found = true;
  }
  if (name in file.credentials) {
    delete file.credentials[name];
    saveCredentialFile(file);
    found = true;
    // An explicit delete of the persistent secret: it no longer backs git.
    try { forgetGitSecretName(name); } catch { /* unreadable file: the name stays kept local */ }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Task-scoped credential registry for long-running task output redaction (H2)
// and launch-time fingerprints for secret-rotation detection.
//
// A long_running task resolves each {{secret.NAME}} once, at launch, and
// bakes the value into its wrapper: a later rotation never reaches it. The
// launch fingerprint (sha256 of the plaintext) lets monitor_task and
// credential_store_set/delete tell the caller the task still holds the old
// value. The fingerprint is compared only; it never leaves this module.
// The registry is in-memory: after a server restart no warning is possible.
// ---------------------------------------------------------------------------
interface TaskCredential {
  name: string;
  plaintext: string;
  fingerprint: string;
  launchedAt: string;
  /** A live secret's token: the expires_at it was minted with. */
  liveExpiresAt?: string;
}
const taskCredentials = new Map<string, TaskCredential[]>();

function fingerprintSecret(plaintext: string): string {
  return crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export function registerTaskCredentials(taskId: string, credentials: { name: string; plaintext: string; liveExpiresAt?: string }[]): void {
  if (credentials.length > 0) {
    const launchedAt = new Date().toISOString();
    taskCredentials.set(taskId, credentials.map(c => ({
      name: c.name,
      plaintext: c.plaintext,
      fingerprint: fingerprintSecret(c.plaintext),
      launchedAt,
      ...(c.liveExpiresAt ? { liveExpiresAt: c.liveExpiresAt } : {}),
    })));
  }
}

export function getTaskCredentials(taskId: string): TaskCredential[] {
  return taskCredentials.get(taskId) ?? [];
}

export type TaskSecretChangeKind = 'rotated' | 'deleted' | 'expired';

export interface TaskSecretChange {
  name: string;
  change: TaskSecretChangeKind;
  /** A live secret: a relaunch mints a fresh token, nothing needs setting. */
  live?: true;
}

/**
 * Current fingerprint of a named secret, read without side effects:
 * persistent wins over session (same precedence as credentialResolve),
 * allowedMembers is not applied, and an expired record is reported as
 * expired, never deleted. Reads the persisted file on every call, so a
 * rotation written by another process (the CLI) is seen.
 */
function currentSecretState(name: string): { status: 'ok'; fingerprint: string } | { status: 'missing' } | { status: 'expired' } {
  const found = lookupServerSecret(name);
  // The value of a cloud secret that is only not here now: no claim (callers catch it).
  if (found.status === 'missing' && found.why !== undefined) throw new Error('the value cannot be read now');
  if (found.status === 'missing') return { status: 'missing' };
  if (found.status === 'expired') return { status: 'expired' };
  return { status: 'ok', fingerprint: fingerprintSecret(found.value) };
}

/** True when `name` is a live record now; an unreadable store answers false. */
function stillLive(name: string): boolean {
  try {
    return isLiveSecret(name);
  } catch {
    return false;
  }
}

/**
 * Compare each secret bound to a long_running task at launch with its
 * current value. Returns only the secrets that are no longer the launch
 * value (rotated), gone (deleted) or past their TTL (expired); an empty
 * array when nothing changed or the task has no bound secrets.
 */
export function getTaskSecretChanges(taskId: string): TaskSecretChange[] {
  const changes: TaskSecretChange[] = [];
  const liveSeen = new Set<string>();
  const creds = getTaskCredentials(taskId);
  for (const cred of creds) {
    // Still a live secret: the cache refreshing its token is not a rotation of
    // the task's copy, which stays valid until the expiry it was minted with.
    // command and restart_command can hold two tokens of one name.
    if (cred.liveExpiresAt !== undefined && stillLive(cred.name)) {
      if (liveSeen.has(cred.name)) continue;
      liveSeen.add(cred.name);
      if (creds.some(c => c.name === cred.name && isExpired(c.liveExpiresAt))) {
        changes.push({ name: cred.name, change: 'expired', live: true });
      }
      continue;
    }
    let state: ReturnType<typeof currentSecretState>;
    try {
      state = currentSecretState(cred.name);
    } catch {
      // Unreadable store or undecryptable record: no claim either way.
      continue;
    }
    if (state.status === 'missing') changes.push({ name: cred.name, change: 'deleted' });
    else if (state.status === 'expired') changes.push({ name: cred.name, change: 'expired' });
    else if (state.fingerprint !== cred.fingerprint) changes.push({ name: cred.name, change: 'rotated' });
  }
  return changes;
}

/**
 * Task ids of long_running tasks launched with a value of `name` that is no
 * longer its current effective value (call after a set or delete). Read
 * without side effects, like getTaskSecretChanges.
 */
export function getTasksHoldingStaleSecret(name: string): string[] {
  let current: ReturnType<typeof currentSecretState>;
  try {
    current = currentSecretState(name);
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const [taskId, creds] of taskCredentials) {
    const cred = creds.find(c => c.name === name);
    if (!cred) continue;
    // A live token the task holds is not made stale by a set or delete elsewhere.
    if (cred.liveExpiresAt !== undefined && stillLive(name)) continue;
    if (current.status !== 'ok' || current.fingerprint !== cred.fingerprint) ids.push(taskId);
  }
  return ids;
}

/**
 * The line credential_store_set/delete append when long_running tasks were
 * launched with the previous value of `name`. Empty string when none.
 */
export function staleTaskNotice(name: string, taskIds: string[]): string {
  if (taskIds.length === 0) return '';
  return `\nWARNING: long_running task(s) ${taskIds.join(', ')} launched with the previous value of ${name} ` +
    'and may still be running. A long_running task resolves {{secret.' + name + '}} once at launch and keeps that old value. ' +
    'Check each with monitor_task (it shows how to stop the task on its member), then relaunch it with execute_command long_running.';
}

/**
 * Resolve a credential name to its plaintext value.
 * Persistent store takes precedence over session store.
 *
 * Returns:
 *   - { plaintext, meta } on success
 *   - { denied } if callingMember is not in allowedMembers, or the name is a
 *     live secret (only execute_command and the KB provider consume those:
 *     every other caller would keep the value in a file or use it where a
 *     short-lived token cannot work), or a cloud secret that cannot be used
 *     now; the last one, and secrets that are refused altogether, also have
 *     `unavailable: true`: the text says why, and members are not the reason
 *   - { expired } if the credential has passed its TTL (the entry is kept, with
 *     its policy and members; a bound one names the live secrets using it)
 *   - null if the credential does not exist
 */
export function credentialResolve(
  name: string,
  callingMember?: string,
): CredentialResolution | null {
  // A cloud secret that wins over the local one is used like it, everywhere.
  return cloudSecretResolution(name, callingMember) ?? credentialResolveLocal(name, callingMember);
}

export type CredentialResolution =
  | { plaintext: string; meta: CredentialMeta }
  | { denied: string; unavailable?: true }
  | { expired: string };

// ---------------------------------------------------------------------------
// Cloud device sync overlay. Every function here returns undefined at once
// when no cloud store is active (device not joined, cloud.deviceSync off, or
// the sync not started), so callers then run their local path unchanged. The
// exception: the sync applies here but could not load or start, or the file of
// the stored cloud secrets is damaged. Then every secret is refused
// (cloudSecretsBlocked), because a stricter cloud policy for the name cannot
// be ruled out.
// ---------------------------------------------------------------------------

/** The local record of `name` (persistent static or live, else session) a cloud value is compared with. */
function localRecordForCloud(name: string): { createdAtMs: number; live: boolean; network_policy: NetworkPolicy; allowedMembers: string[] | '*'; migratedFrom?: 'confirm' } | null {
  const rec: StoredRecord | SessionEntry | undefined = loadCredentialFile().credentials[name] ?? sessionStore.get(name);
  if (!rec) return null;
  const t = new Date(rec.created_at).getTime();
  return { createdAtMs: Number.isFinite(t) ? t : 0, live: 'kind' in rec && rec.kind === 'live', network_policy: rec.network_policy, allowedMembers: rec.allowedMembers ?? '*', ...(rec.migratedFrom ? { migratedFrom: rec.migratedFrom } : {}) };
}

export type PolicyRank = 'allow' | 'confirm' | 'deny';
const POLICY_RANK: Record<PolicyRank, number> = { allow: 0, confirm: 1, deny: 2 };

function asPolicyRank(p: unknown): PolicyRank | undefined {
  return p === 'allow' || p === 'confirm' || p === 'deny' ? p : undefined;
}

/**
 * The effective policy of a winning cloud secret: the stricter of the local
 * record's and the cloud's (deny > confirm > allow); an absent side sets no
 * limit. The device runs allow or deny only: an effective confirm runs as
 * allow and carries migratedFrom 'confirm', the treatment a local record
 * stored with the removed confirm policy gets (a one-time warning per use).
 */
export function stricterNetworkPolicy(
  local: { network_policy: NetworkPolicy; migratedFrom?: 'confirm' } | null,
  cloud: unknown,
): { network_policy: NetworkPolicy; migratedFrom?: 'confirm' } {
  const sides: PolicyRank[] = [];
  if (local) sides.push(local.network_policy === 'allow' && local.migratedFrom === 'confirm' ? 'confirm' : local.network_policy);
  const c = asPolicyRank(cloud);
  if (c) sides.push(c);
  const eff = sides.reduce<PolicyRank>((a, b) => (POLICY_RANK[b] > POLICY_RANK[a] ? b : a), 'allow');
  if (eff === 'deny') return { network_policy: 'deny' };
  if (eff === 'confirm') return { network_policy: 'allow', migratedFrom: 'confirm' };
  return { network_policy: 'allow' };
}

/** Member scope of a winning cloud secret: the intersection of local and cloud ('*' is every member). */
export function intersectMembers(a: string[] | '*', b: string[] | '*'): string[] | '*' {
  if (a === '*') return b === '*' ? '*' : [...b];
  if (b === '*') return [...a];
  return a.filter((m) => b.includes(m));
}

/**
 * What the cloud side gives one manifest entry, before any local limit: the
 * stricter of the manifest's policy and the policy this device uploaded the
 * secret with (deny > confirm > allow), and the manifest's member scope
 * intersected with the uploaded members. The one place this is combined:
 * resolve (cloudWinner) enforces it and the sync logs it.
 */
export function cloudSidePolicy(store: CloudSecretStore, entry: CloudSecretEntry): { policy: PolicyRank; members: string[] | '*' } {
  const uploaded = store.uploadedPolicy(entry.id);
  const fromManifest = manifestPolicy(entry);
  const fromUpload = asPolicyRank(uploaded?.networkPolicy) ?? 'allow';
  return {
    policy: POLICY_RANK[fromUpload] > POLICY_RANK[fromManifest] ? fromUpload : fromManifest,
    members: intersectMembers(store.manifestScope(entry), uploaded?.members ?? '*'),
  };
}

type CloudWinner =
  | { kind: 'value'; plaintext: string; meta: CredentialMeta }
  | { kind: 'expired'; meta: CredentialMeta; expiresAt: string }
  | { kind: 'missing'; meta: CredentialMeta; why: MissingWhy; local: 'none' | 'static' | 'live' }
  | { kind: 'ambiguous' };

/**
 * The cloud secret of `name` when it wins over the local one: newer wins
 * (cloud updatedAt against the local record's created_at, which every set
 * refreshes; a tie keeps the local one). A winning cloud value never loosens
 * a limit: its network policy is the stricter of the local record's and the
 * cloud's, and its members are the intersection of both. The cloud side is
 * the manifest entry's networkPolicy (absent or unknown: deny) and
 * scope (deviceLinked: every member; otherwise the listed members, none when
 * empty), tightened by the policy and members this device uploaded it with.
 * With no local record the cloud side alone applies.
 * A cloud secret whose value cannot be used now is `missing`: with a local
 * record of the name that value is used, within the same tightened limits;
 * without one the use is refused with the reason. A pooled or live cloud
 * secret, which this device cannot use at all, leaves a local record as it is.
 */
function cloudWinner(name: string): CloudWinner | undefined {
  const store = activeCloudSecretStore();
  if (!store) return undefined;
  const hit = store.lookup(name);
  if (hit.status === 'none') return undefined;
  const local = localRecordForCloud(name);
  if (hit.status === 'ambiguous') {
    if (local && local.createdAtMs >= hit.updatedAt) return undefined;
    return { kind: 'ambiguous' };
  }
  const { entry, value } = hit;
  if (hit.missing === 'kind' && local) return undefined;
  if (local && local.createdAtMs >= entry.updatedAt) return undefined;
  // The cloud side: the manifest's policy and scope (absent or unknown -> deny,
  // absent scope -> nobody), tightened further by what this device uploaded it with.
  const cloud = cloudSidePolicy(store, entry);
  const policy = stricterNetworkPolicy(local, cloud.policy);
  const cloudScope = cloud.members;
  const meta: CredentialMeta = {
    name,
    scope: 'session',
    network_policy: policy.network_policy,
    created_at: new Date(entry.updatedAt).toISOString(),
    allowedMembers: intersectMembers(local?.allowedMembers ?? '*', cloudScope),
    ...(entry.expiresAt !== null ? { expiresAt: new Date(entry.expiresAt).toISOString() } : {}),
    ...(policy.migratedFrom ? { migratedFrom: policy.migratedFrom } : {}),
    source: 'cloud',
  };
  if (hit.missing === 'kind') return { kind: 'missing', meta, why: 'kind', local: 'none' };
  if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
    return { kind: 'expired', meta, expiresAt: new Date(entry.expiresAt).toISOString() };
  }
  if (value === undefined) return { kind: 'missing', meta, why: hit.missing ?? 'not-fetched', local: !local ? 'none' : local.live ? 'live' : 'static' };
  const join = store.joinIds();
  meta.cloud = {
    id: entry.id, name, valueVersion: hit.valueVersion ?? entry.valueVersion, expiresAt: entry.expiresAt,
    workspaceId: join?.workspaceId ?? '', deviceId: join?.deviceId ?? '',
  };
  return { kind: 'value', plaintext: value, meta };
}

function cloudAmbiguousText(name: string): string {
  return `Credential '${name}' is ambiguous: two cloud secrets of that name are attached to this device. Detach one of them in the cloud console.`;
}

function cloudUnusableText(name: string, why: MissingWhy): string {
  return `Credential '${name}' cannot be used now: ${cloudMissingText(why, activeCloudSecretStore()?.manifestNamed(name)[0]?.entry.kind ?? '')}.`;
}

/** Why a listed cloud secret cannot be used now, and what fixes it. */
function cloudMissingText(why: MissingWhy, kind: string): string {
  switch (why) {
    case 'kind': return `a ${/^[a-z]{1,20}$/.test(kind) ? kind : 'special'} cloud secret is not usable on this computer yet; use a plain secret`;
    case 'state': return 'its limits on this computer could not be read; the server log names the file to repair';
    case 'expired': return 'it has expired; give it a new date or a new value in the cloud console';
    case 'refused': return 'the cloud refused the credential of this computer; it is asked again within some minutes. If it stays refused, add this computer to the workspace again (apra-fleet join with a new key)';
    case 'temporary': return 'it is a temporary secret, kept in memory only, and it was not fetched since the server started. It is fetched again as soon as this computer reaches the cloud: check the connection';
    case 'not-stored': return 'its value could not be stored on this computer before the last start (the disk was full, another program held the file, or the folder takes no file permissions). It is fetched again as soon as this computer reaches the cloud: check the connection, and fix the cause so that it lasts';
    default: return 'its value has not been fetched yet. It is fetched again as soon as this computer reaches the cloud: check the connection, and the server log if it stays so';
  }
}

/** A cloud secret attached to this device, for a listing. Has no value. */
export interface CloudSecretListing {
  meta: CredentialMeta;
  /** Only when a local secret has the same name: which of the two a placeholder uses. */
  wins?: 'cloud' | 'local';
  /** Why the cloud secret cannot be used here now. */
  unavailable?: string;
  /** Its value is kept in memory only. */
  temporary?: true;
  /** It is newer than the local secret of its name, which is used only while its value is missing. */
  newer?: true;
}

/** The cloud secrets attached to this device, by the rules of a resolve; [] when no cloud store is active. */
export function cloudSecretList(): CloudSecretListing[] {
  const store = activeCloudSecretStore();
  if (!store) return [];
  return [...new Set(store.manifestEntries().map((e) => e.name))].flatMap((name) => {
    const win = cloudWinner(name);
    // While the value of the cloud secret is missing, a placeholder uses the local one.
    const wins = localRecordForCloud(name) ? { wins: win && win.kind !== 'missing' ? 'cloud' as const : 'local' as const } : {};
    return store.manifestNamed(name).filter((h) => !h.detached).map(({ entry }): CloudSecretListing => {
      const side = cloudSidePolicy(store, entry);
      const hit = store.lookup(name);
      const unavailable = hit.status === 'ambiguous' ? 'two cloud secrets have this name; detach one of them in the cloud console'
        : hit.status === 'found' && hit.missing ? cloudMissingText(hit.missing, entry.kind) : undefined;
      const meta: CredentialMeta = win && win.kind !== 'ambiguous' ? win.meta : {
        name, scope: 'session', source: 'cloud', ...stricterNetworkPolicy(null, side.policy), created_at: new Date(entry.updatedAt).toISOString(), allowedMembers: side.members,
        ...(entry.expiresAt !== null ? { expiresAt: new Date(entry.expiresAt).toISOString() } : {}),
      };
      return { meta, ...wins, ...(win?.kind === 'missing' && win.local !== 'none' ? { newer: true as const } : {}), ...(unavailable !== undefined ? { unavailable } : {}), ...(entry.transient !== undefined && entry.transient !== null && entry.transient !== false ? { temporary: true as const } : {}) };
    });
  });
}

function secretsBlockedText(name: string): string {
  if (cloudSecretsBlockedWhy() === 'damaged') {
    return `Credential '${name}' is not available: the file with the stored cloud secrets of this computer cannot be read (it is damaged, or the disk was full when it was written), so the limits the cloud sets for this name are unknown. The list is fetched again as soon as this computer reaches the cloud: check the connection. Without one, you can turn cloud.deviceSync off in config.json and restart the server to use the local secrets; that also removes the git sign-ins made from cloud secrets from the members, and they must be set up again later.`;
  }
  if (deviceCredentialsUnusable()) {
    return `Credential '${name}' is not available: this device takes secrets from its cloud workspace (cloud.deviceSync is on), but hub-credentials.json, the cloud credential of this computer, cannot be read, so the policy the cloud sets for this name is unknown. If it stays so, run apra-fleet join with a new key; no restart is needed. Or turn cloud.deviceSync off in config.json and restart to use the local secrets; that also removes the git sign-ins made from cloud secrets from the members.`;
  }
  return `Credential '${name}' is not available: this device takes secrets from its cloud workspace (cloud.deviceSync is on), but the cloud secret sync could not start, so the policy the cloud sets for this name is unknown. The server log has the reason. Restart the server once it is fixed (reinstall apra-fleet if a module failed to load), or turn cloud.deviceSync off in config.json and restart to use the local secrets; that also removes the git sign-ins made from cloud secrets from the members.`;
}

/**
 * credentialResolve's answer for a winning cloud secret, or undefined (the
 * local path decides). Same member check and refusal text as a local record.
 */
export function cloudSecretResolution(
  name: string,
  callingMember?: string,
): CredentialResolution | undefined {
  if (cloudSecretsBlocked()) return { denied: secretsBlockedText(name), unavailable: true };
  const win = cloudWinner(name);
  if (!win) return undefined;
  if (win.kind === 'ambiguous') {
    return { denied: cloudAmbiguousText(name), unavailable: true };
  }
  const allowedMembers = win.meta.allowedMembers;
  if (callingMember !== undefined && callingMember !== '*' && allowedMembers !== '*' && !allowedMembers.includes(callingMember)) {
    return { denied: `Credential '${name}' is not accessible to member '${callingMember}'. Allowed: ${allowedMembers.join(', ') || 'none'}` };
  }
  if (win.kind === 'missing') {
    // A live local secret goes on in its own path, unless the cloud denies the name.
    if (win.local === 'live') return win.meta.network_policy === 'deny' ? { denied: `Credential '${name}' has network_policy=deny in the cloud.`, unavailable: true } : undefined;
    if (win.local === 'none') return { denied: cloudUnusableText(name, win.why), unavailable: true };
    const found = credentialResolveLocal(name);
    if (!found || !('plaintext' in found)) return found ?? undefined;
    return { plaintext: found.plaintext, meta: { ...found.meta, allowedMembers, network_policy: win.meta.network_policy, ...(win.meta.migratedFrom ? { migratedFrom: win.meta.migratedFrom } : {}) } };
  }
  if (win.kind === 'expired') {
    return { expired: `Credential '${name}' (cloud) has expired. Give it a new value or expiry in the cloud console.` };
  }
  return { plaintext: win.plaintext, meta: win.meta };
}

/** lookupServerSecret's answer for a winning cloud secret, or undefined (the local path decides). */
function cloudServerLookup(name: string): ServerSecretLookup | undefined {
  if (cloudSecretsBlocked()) return undefined; // lookupServerSecretMeta denies it
  const win = cloudWinner(name);
  if (!win) return undefined;
  if (win.kind === 'ambiguous') return { status: 'missing', why: cloudAmbiguousText(name) };
  const m = win.meta;
  if (win.kind === 'missing') {
    if (win.local === 'live') return undefined;
    const found = win.local === 'static' ? credentialResolveLocal(name) : null;
    if (!found || 'denied' in found) return { status: 'missing', why: cloudUnusableText(name, win.why) };
    if ('expired' in found) return undefined;
    const { scope, created_at, expiresAt } = found.meta;
    return { status: 'ok', value: found.plaintext, meta: { name, scope, created_at, expiresAt, network_policy: m.network_policy, allowedMembers: m.allowedMembers } };
  }
  const meta: ServerSecretMeta = { name: m.name, scope: m.scope, created_at: m.created_at, expiresAt: m.expiresAt, network_policy: m.network_policy, allowedMembers: m.allowedMembers };
  if (win.kind === 'expired') return { status: 'expired', expiresAt: win.expiresAt, meta };
  return { status: 'ok', value: win.plaintext, meta };
}

// ---------------------------------------------------------------------------
// Cloud device upload (src/services/cloud-device-upload.ts). Called only by
// the running device sync (joined AND cloud.deviceSync on).
// ---------------------------------------------------------------------------

/** A persistent static secret that may upload. The value stays in memory. */
export interface LocalUploadCandidate {
  name: string;
  plaintext: string;
  network_policy: NetworkPolicy;
  migratedFrom?: 'confirm';
  allowedMembers: string[] | '*';
  expiresAt?: string;
  created_at: string;
}

/**
 * The local secrets the upload considers, and the ones that stay local with
 * a reason. Session secrets (persist=false) and live secrets are never
 * listed: they never upload. A secret bound to a live secret stays (the live
 * secret reads it from this store only), and so does one an orchestrator
 * push stored (provisioned: the next push owns it).
 */
export function localSecretsForCloudUpload(now: number = Date.now()): { candidates: LocalUploadCandidate[]; skipped: { name: string; reason: string }[] } {
  const file = loadCredentialFile();
  const candidates: LocalUploadCandidate[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const rec of Object.values(file.credentials)) {
    if (isLiveRecord(rec)) continue;
    if (consumersOf(file, rec.name).length > 0) { skipped.push({ name: rec.name, reason: 'a live secret uses it' }); continue; }
    if (rec.provisioned) { skipped.push({ name: rec.name, reason: 'an orchestrator push stored it' }); continue; }
    if (rec.expiresAt && new Date(rec.expiresAt).getTime() <= now) { skipped.push({ name: rec.name, reason: 'it has expired' }); continue; }
    let plaintext: string;
    try { plaintext = decryptPassword(rec.encryptedValue); } catch { skipped.push({ name: rec.name, reason: 'its value could not be read' }); continue; }
    candidates.push({
      name: rec.name,
      plaintext,
      network_policy: rec.network_policy,
      ...(rec.migratedFrom ? { migratedFrom: rec.migratedFrom } : {}),
      allowedMembers: rec.allowedMembers ?? '*',
      ...(rec.expiresAt ? { expiresAt: rec.expiresAt } : {}),
      created_at: rec.created_at,
    });
  }
  return { candidates, skipped };
}

/** The local record's created_at, or null when `name` has no persistent static record. */
export function localSecretCreatedAt(name: string): string | null {
  const rec = loadCredentialFile().credentials[name];
  return rec && !isLiveRecord(rec) ? rec.created_at : null;
}

function sameSecretValue(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Removes the local copy after the cloud's read-back matched, and only if
 * the stored record is still the one that was uploaded (same created_at,
 * value, policy, members and expiry) and no live secret uses it: a change
 * during the upload keeps the record. Unlike credentialDelete it never detaches the cloud
 * secret of that name (that is the copy just uploaded) and leaves session
 * values alone.
 */
export function deleteLocalAfterCloudReceipt(uploaded: LocalUploadCandidate): 'deleted' | 'changed' | 'gone' | 'bound' {
  const name = uploaded.name;
  return withCredentialFileLock(() => {
    const file = loadCredentialFile();
    const rec = file.credentials[name];
    if (!rec || isLiveRecord(rec)) return 'gone';
    if (consumersOf(file, name).length > 0) return 'bound';
    let current: string;
    try { current = decryptPassword(rec.encryptedValue); } catch { return 'changed'; }
    // Any change since the upload (a set, or credential_store_update of the
    // policy, members or expiry, which keeps created_at) keeps the record.
    const same = rec.created_at === uploaded.created_at
      && rec.network_policy === uploaded.network_policy
      && (rec.migratedFrom ?? null) === (uploaded.migratedFrom ?? null)
      && JSON.stringify(rec.allowedMembers ?? '*') === JSON.stringify(uploaded.allowedMembers)
      && (rec.expiresAt ?? null) === (uploaded.expiresAt ?? null)
      && !rec.provisioned;
    if (!same || !sameSecretValue(current, uploaded.plaintext)) return 'changed';
    delete file.credentials[name];
    saveCredentialFile(file);
    return 'deleted';
  });
}

/** The local-store resolution (persistent, then session): credentialResolve without the cloud overlay. */
function credentialResolveLocal(
  name: string,
  callingMember?: string,
): { plaintext: string; meta: CredentialMeta } | { denied: string } | { expired: string } | null {
  // Persistent wins
  const file = loadCredentialFile();
  const stored = file.credentials[name];
  if (isLiveRecord(stored)) {
    return { denied: `Credential '${name}' is a live secret, and this field does not take one: the value would be kept where a short-lived token expires with no way to renew it. Use a static secret here, or see docs/secret-variables.md for the fields that take a live secret.` };
  }
  const persistent = stored;
  if (persistent) {
    const allowedMembers = persistent.allowedMembers ?? '*';

    // Scoping before the TTL: a member it is not shared with is told so, expired or not
    // ('*' as callingMember is a fleet-operator bypass)
    if (callingMember !== undefined && callingMember !== '*' && allowedMembers !== '*' && !allowedMembers.includes(callingMember)) {
      return { denied: `Credential '${name}' is not accessible to member '${callingMember}'. Allowed: ${allowedMembers.join(', ')}` };
    }

    // TTL check
    if (persistent.expiresAt && Date.now() > new Date(persistent.expiresAt).getTime()) {
      const consumers = consumersOf(file, name);
      if (consumers.length > 0) {
        return { expired: `Credential '${name}' has expired and is in use by: ${consumers.join(', ')}. Update its value: apra-fleet secret --set ${name}` };
      }
      return { expired: `Credential '${name}' (persistent) has expired. Re-set it in the persistent tier (apra-fleet secret --set ${name}), extend it (credential_store_update ttl_seconds, or apra-fleet secret --update ${name} --ttl N), or delete it (apra-fleet secret --delete ${name}) and set it again.` };
    }

    return {
      plaintext: decryptPassword(persistent.encryptedValue),
      meta: {
        name: persistent.name,
        scope: 'persistent',
        network_policy: persistent.network_policy,
        created_at: persistent.created_at,
        allowedMembers,
        expiresAt: persistent.expiresAt,
        ...(persistent.migratedFrom ? { migratedFrom: persistent.migratedFrom } : {}),
      },
    };
  }

  const session = sessionStore.get(name);
  if (session) {
    const allowedMembers = session.allowedMembers;

    // Scoping before the TTL, as for a persistent record
    if (callingMember !== undefined && callingMember !== '*' && allowedMembers !== '*' && !allowedMembers.includes(callingMember)) {
      return { denied: `Credential '${name}' is not accessible to member '${callingMember}'. Allowed: ${allowedMembers.join(', ')}` };
    }

    // TTL check
    if (session.expiresAt && Date.now() > new Date(session.expiresAt).getTime()) {
      return { expired: `Credential '${name}' (session) has expired. Re-set it with apra-fleet secret --set ${name} --persist:false, or extend it with credential_store_update ttl_seconds.` };
    }

    return {
      plaintext: sessionDecrypt(session.encryptedValue),
      meta: {
        name: session.name,
        scope: 'session',
        network_policy: session.network_policy,
        created_at: session.created_at,
        allowedMembers: session.allowedMembers,
        expiresAt: session.expiresAt,
      },
    };
  }

  return null;
}

export type ServerSecretMeta = Pick<CredentialMeta, 'name' | 'scope' | 'created_at' | 'expiresAt' | 'network_policy' | 'allowedMembers'>;

export type ServerSecretLookup =
  | { status: 'ok'; value: string; meta: ServerSecretMeta }
  /** why: set for a cloud secret that is listed but cannot be used now, as a sentence. */
  | { status: 'missing'; why?: string }
  | { status: 'expired'; expiresAt: string; meta: ServerSecretMeta };

export type ServerSecretStatus =
  | { status: 'ok'; meta: ServerSecretMeta }
  | { status: 'missing'; why?: string }
  | { status: 'expired'; expiresAt: string; meta: ServerSecretMeta };

function isExpired(expiresAt: string | undefined): expiresAt is string {
  return !!expiresAt && Date.now() > new Date(expiresAt).getTime();
}

/**
 * Metadata-only server-side lookup (no decryption), for status reporting.
 * Persistent wins over session. allowedMembers is not checked and nothing is
 * deleted, so an expired record stays visible as expired. The policy fields are
 * returned for a caller that applies them, as the KB provider does.
 */
export function lookupServerSecretMeta(name: string): ServerSecretStatus {
  const cloud = cloudServerLookup(name);
  if (cloud) return cloud.status === 'ok' ? { status: 'ok', meta: cloud.meta } : cloud;
  const stored = loadCredentialFile().credentials[name];
  // Live secrets are not static secrets; lookupLiveSecret reads them.
  if (isLiveRecord(stored)) return { status: 'missing' };
  const persistent = stored;
  const rec = persistent ?? sessionStore.get(name);
  if (!rec) return { status: 'missing' };
  const meta: ServerSecretMeta = {
    name: rec.name,
    scope: persistent ? 'persistent' : 'session',
    created_at: rec.created_at,
    expiresAt: rec.expiresAt,
    network_policy: rec.network_policy,
    allowedMembers: rec.allowedMembers ?? '*',
    // The caller applies the policy from here, so a blocked secret reads as deny.
    ...(cloudSecretsBlocked() ? { network_policy: 'deny' as const, allowedMembers: [] } : {}),
  };
  if (isExpired(rec.expiresAt)) return { status: 'expired', expiresAt: rec.expiresAt, meta };
  return { status: 'ok', meta };
}

/**
 * Server-side named-secret lookup for fleet-server callers (not a member
 * command): ignores allowedMembers and network policy, which the caller applies
 * from meta. Never deletes a record, never logs the value.
 */
export function lookupServerSecret(name: string): ServerSecretLookup {
  const cloud = cloudServerLookup(name);
  if (cloud) return cloud;
  const found = lookupServerSecretMeta(name);
  if (found.status !== 'ok') return found;
  const stored = loadCredentialFile().credentials[name];
  const persistent = isLiveRecord(stored) ? undefined : stored;
  let value: string;
  if (persistent) {
    value = decryptPassword(persistent.encryptedValue);
  } else {
    const session = sessionStore.get(name);
    if (!session) return { status: 'missing' };
    value = sessionDecrypt(session.encryptedValue);
  }
  return { status: 'ok', value, meta: found.meta };
}

export interface CredentialUpdatePatch {
  members?: string;
  expiresAt?: number | null;
  network_policy?: NetworkPolicy;
}

export interface CredentialUpdateResult {
  members: string;
  network_policy: NetworkPolicy;
  expiresAt?: number;
}

function membersToAllowed(members: string): string[] | '*' {
  return members === '*' ? '*' : members.split(',').map(m => m.trim()).filter(Boolean);
}

function allowedToMembers(allowed: string[] | '*'): string {
  return allowed === '*' ? '*' : allowed.join(',');
}

export function credentialUpdate(name: string, patch: CredentialUpdatePatch): CredentialUpdateResult | null {
  return withCredentialFileLock(() => credentialUpdateLocked(name, patch));
}

function credentialUpdateLocked(name: string, patch: CredentialUpdatePatch): CredentialUpdateResult | null {
  const file = loadCredentialFile();
  const stored = file.credentials[name];
  if (isLiveRecord(stored)) {
    // A live secret's expiry comes from its token, so patch.expiresAt does not apply.
    if (patch.members !== undefined) stored.allowedMembers = membersToAllowed(patch.members);
    if (patch.network_policy !== undefined) {
      stored.network_policy = patch.network_policy;
      delete stored.migratedFrom; // the policy is now an explicit choice
    }
    saveCredentialFile(file);
    return { members: allowedToMembers(stored.allowedMembers), network_policy: stored.network_policy };
  }
  const persistent = stored;
  if (persistent) {
    // Here, not in a caller: the CLI and the tool both come through, and a new
    // ttl on an expired bound record would bring its old value back.
    if (isExpired(persistent.expiresAt)) {
      const consumers = consumersOf(file, name);
      if (consumers.length > 0) {
        throw new BoundSecretError(`secret '${name}' has expired and is in use by: ${consumers.join(', ')}, so it cannot be updated. Give it a new value: apra-fleet secret --set ${name}`);
      }
    }
    if (patch.members !== undefined) {
      persistent.allowedMembers = membersToAllowed(patch.members);
    }
    if (patch.network_policy !== undefined) {
      persistent.network_policy = patch.network_policy;
      delete persistent.migratedFrom; // the policy is now an explicit choice
    }
    if (patch.expiresAt !== undefined) {
      persistent.expiresAt = patch.expiresAt === null ? undefined : new Date(patch.expiresAt).toISOString();
    }
    file.credentials[name] = persistent;
    saveCredentialFile(file);
    return {
      members: allowedToMembers(persistent.allowedMembers),
      network_policy: persistent.network_policy,
      expiresAt: persistent.expiresAt ? new Date(persistent.expiresAt).getTime() : undefined,
    };
  }

  const session = sessionStore.get(name);
  if (session) {
    if (patch.members !== undefined) {
      session.allowedMembers = membersToAllowed(patch.members);
    }
    if (patch.network_policy !== undefined) {
      session.network_policy = patch.network_policy;
    }
    if (patch.expiresAt !== undefined) {
      session.expiresAt = patch.expiresAt === null ? undefined : new Date(patch.expiresAt).toISOString();
    }
    sessionStore.set(name, session);
    return {
      members: allowedToMembers(session.allowedMembers),
      network_policy: session.network_policy,
      expiresAt: session.expiresAt ? new Date(session.expiresAt).getTime() : undefined,
    };
  }

  return null;
}
