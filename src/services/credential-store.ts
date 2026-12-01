import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encryptPassword, decryptPassword } from '../utils/crypto.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { FLEET_DIR } from '../paths.js';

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
export interface CredentialMeta {
  name: string;
  scope: 'session' | 'persistent';
  network_policy: 'allow' | 'confirm' | 'deny';
  created_at: string;
  allowedMembers: string[] | '*';
  expiresAt?: string;
}

interface SessionEntry extends CredentialMeta {
  scope: 'session';
  encryptedValue: string;
}

interface PersistentRecord {
  name: string;
  network_policy: 'allow' | 'confirm' | 'deny';
  created_at: string;
  encryptedValue: string;
  allowedMembers: string[] | '*';
  expiresAt?: string;
}

interface CredentialFile {
  version: string;
  credentials: Record<string, PersistentRecord>;
}

// ---------------------------------------------------------------------------
// Session store (in-memory)
// ---------------------------------------------------------------------------
const sessionStore = new Map<string, SessionEntry>();

// ---------------------------------------------------------------------------
// Persistent store (credentials.json)
// ---------------------------------------------------------------------------
function getCredentialsPath(): string {
  const dataDir = process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR;
  return path.join(dataDir, 'credentials.json');
}

function loadCredentialFile(): CredentialFile {
  const credentialsPath = getCredentialsPath();
  const dataDir = path.dirname(credentialsPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  if (!fs.existsSync(credentialsPath)) {
    return { version: '1.0', credentials: {} };
  }
  return JSON.parse(fs.readFileSync(credentialsPath, 'utf-8')) as CredentialFile;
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
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(file, null, 2), { mode: 0o600 });
    enforceOwnerOnly(tmpPath);
    renameWithRetry(tmpPath, credentialsPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* temp may not exist */ }
    throw err;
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
  network_policy: 'allow' | 'confirm' | 'deny',
  allowedMembers: string[] | '*' = '*',
  ttl_seconds?: number,
  absoluteExpiresAt?: string,
): CredentialMeta {
  const created_at = new Date().toISOString();
  const expiresAt = absoluteExpiresAt !== undefined
    ? absoluteExpiresAt
    : ttl_seconds !== undefined
      ? new Date(Date.now() + ttl_seconds * 1000).toISOString()
      : undefined;

  if (persist) {
    const file = loadCredentialFile();
    file.credentials[name] = { name, network_policy, created_at, encryptedValue: encryptPassword(plaintext), allowedMembers, expiresAt };
    saveCredentialFile(file);
    // Persistent supersedes session
    sessionStore.delete(name);
    return { name, scope: 'persistent', network_policy, created_at, allowedMembers, expiresAt };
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
  return { name, scope: 'session', network_policy, created_at, allowedMembers, expiresAt };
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
    return {
      name: record.name,
      scope: 'persistent',
      network_policy: record.network_policy,
      created_at: record.created_at,
      allowedMembers: record.allowedMembers ?? '*',
      expiresAt: record.expiresAt,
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
    `(credential_store_set with persist=true, or apra-fleet secret --set ${name} --persist), which keeps its policy and members, ` +
    `or delete it first (credential_store_delete or apra-fleet secret --delete ${name}) and then set it again.`;
}

/** Fields a caller set explicitly on a (re-)set; undefined means "not passed". */
export interface CredentialSetOverrides {
  network_policy?: 'allow' | 'confirm' | 'deny';
  allowedMembers?: string[] | '*';
  ttl_seconds?: number;
}

/** Values used for omitted fields when the name is new in that tier. */
export interface CredentialSetDefaults {
  network_policy: 'allow' | 'confirm' | 'deny';
  allowedMembers: string[] | '*';
}

export interface CredentialSetKeepingResult {
  meta: CredentialMeta;
  /** True when an existing record in the tier supplied at least one omitted field. */
  kept: boolean;
  /** The existing record's expiry, when it had already passed and was not carried over. */
  droppedExpiredAt?: string;
}

/**
 * The one re-set rule shared by `apra-fleet secret --set` and
 * credential_store_set: store `plaintext` under `name` in the tier chosen by
 * `persist`. For every field the caller did not pass explicitly, an existing
 * record in that tier keeps its network policy, allowed members and
 * still-future expiry; an expiry that has already passed is dropped and
 * reported in droppedExpiredAt. With no existing record, `defaults` apply
 * (and no expiry unless ttl_seconds is passed).
 *
 * `existing` lets a caller pass a snapshot taken earlier (null = the snapshot
 * found no record); when omitted the tier is looked up now.
 *
 * Throws (nothing written) on a session-tier set while the persistent tier
 * holds an expired record for the name; see sessionSetBlockedByExpiredPersistent.
 */
export function credentialSetKeepingRestrictions(
  name: string,
  plaintext: string,
  persist: boolean,
  overrides: CredentialSetOverrides,
  defaults: CredentialSetDefaults,
  existing?: CredentialMeta | null,
): CredentialSetKeepingResult {
  const blocked = sessionSetBlockedByExpiredPersistent(name, persist);
  if (blocked) throw new Error(blocked);
  const prior = existing === undefined ? findCredentialInTier(name, persist) : (existing ?? undefined);
  let kept = false;
  let droppedExpiredAt: string | undefined;

  let network_policy = overrides.network_policy;
  if (network_policy === undefined) {
    if (prior) { network_policy = prior.network_policy; kept = true; } else network_policy = defaults.network_policy;
  }
  let allowedMembers = overrides.allowedMembers;
  if (allowedMembers === undefined) {
    if (prior) { allowedMembers = prior.allowedMembers; kept = true; } else allowedMembers = defaults.allowedMembers;
  }
  let absoluteExpiresAt: string | undefined;
  if (overrides.ttl_seconds === undefined && prior?.expiresAt) {
    if (isExpired(prior.expiresAt)) {
      droppedExpiredAt = prior.expiresAt;
    } else {
      absoluteExpiresAt = prior.expiresAt;
      kept = true;
    }
  }

  const meta = credentialSet(name, plaintext, persist, network_policy, allowedMembers, overrides.ttl_seconds, absoluteExpiresAt);
  return droppedExpiredAt !== undefined ? { meta, kept, droppedExpiredAt } : { meta, kept };
}

export function credentialList(): CredentialMeta[] {
  const results: CredentialMeta[] = [];

  for (const entry of sessionStore.values()) {
    results.push({ name: entry.name, scope: entry.scope, network_policy: entry.network_policy, created_at: entry.created_at, allowedMembers: entry.allowedMembers, expiresAt: entry.expiresAt });
  }

  const file = loadCredentialFile();
  for (const record of Object.values(file.credentials)) {
    const existing = results.findIndex(r => r.name === record.name);
    const meta: CredentialMeta = {
      name: record.name,
      scope: 'persistent',
      network_policy: record.network_policy,
      created_at: record.created_at,
      allowedMembers: record.allowedMembers ?? '*',
      expiresAt: record.expiresAt,
    };
    if (existing !== -1) {
      results[existing] = meta;
    } else {
      results.push(meta);
    }
  }

  return results;
}

export function credentialDelete(name: string): boolean {
  // Remove from both tiers unconditionally (M1)
  let found = false;
  if (sessionStore.has(name)) {
    sessionStore.delete(name);
    found = true;
  }
  const file = loadCredentialFile();
  if (name in file.credentials) {
    delete file.credentials[name];
    saveCredentialFile(file);
    found = true;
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
}
const taskCredentials = new Map<string, TaskCredential[]>();

function fingerprintSecret(plaintext: string): string {
  return crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export function registerTaskCredentials(taskId: string, credentials: { name: string; plaintext: string }[]): void {
  if (credentials.length > 0) {
    const launchedAt = new Date().toISOString();
    taskCredentials.set(taskId, credentials.map(c => ({
      name: c.name,
      plaintext: c.plaintext,
      fingerprint: fingerprintSecret(c.plaintext),
      launchedAt,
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
  if (found.status === 'missing') return { status: 'missing' };
  if (found.status === 'expired') return { status: 'expired' };
  return { status: 'ok', fingerprint: fingerprintSecret(found.value) };
}

/**
 * Compare each secret bound to a long_running task at launch with its
 * current value. Returns only the secrets that are no longer the launch
 * value (rotated), gone (deleted) or past their TTL (expired); an empty
 * array when nothing changed or the task has no bound secrets.
 */
export function getTaskSecretChanges(taskId: string): TaskSecretChange[] {
  const changes: TaskSecretChange[] = [];
  for (const cred of getTaskCredentials(taskId)) {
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
 *   - { denied } if callingMember is not in allowedMembers
 *   - { expired } if the credential has passed its TTL (the entry is kept, with its policy and members)
 *   - null if the credential does not exist
 */
export function credentialResolve(
  name: string,
  callingMember?: string,
): { plaintext: string; meta: CredentialMeta } | { denied: string } | { expired: string } | null {
  // Persistent wins
  const file = loadCredentialFile();
  const persistent = file.credentials[name];
  if (persistent) {
    const allowedMembers = persistent.allowedMembers ?? '*';

    // TTL check
    if (persistent.expiresAt && Date.now() > new Date(persistent.expiresAt).getTime()) {
      return { expired: `Credential '${name}' (persistent) has expired. Re-set it in the persistent tier (credential_store_set with persist=true, or apra-fleet secret --set ${name} --persist), extend it (credential_store_update ttl_seconds, or apra-fleet secret --update ${name} --ttl N), or delete it (apra-fleet secret --delete ${name}) and set it again.` };
    }

    // Scoping check ('*' as callingMember is a fleet-operator bypass)
    if (callingMember !== undefined && callingMember !== '*' && allowedMembers !== '*' && !allowedMembers.includes(callingMember)) {
      return { denied: `Credential '${name}' is not accessible to member '${callingMember}'. Allowed: ${allowedMembers.join(', ')}` };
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
      },
    };
  }

  const session = sessionStore.get(name);
  if (session) {
    const allowedMembers = session.allowedMembers;

    // TTL check
    if (session.expiresAt && Date.now() > new Date(session.expiresAt).getTime()) {
      return { expired: `Credential '${name}' (session) has expired. Re-set it with credential_store_set, or extend it with credential_store_update ttl_seconds.` };
    }

    // Scoping check ('*' as callingMember is a fleet-operator bypass)
    if (callingMember !== undefined && callingMember !== '*' && allowedMembers !== '*' && !allowedMembers.includes(callingMember)) {
      return { denied: `Credential '${name}' is not accessible to member '${callingMember}'. Allowed: ${allowedMembers.join(', ')}` };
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

export type ServerSecretMeta = Pick<CredentialMeta, 'name' | 'scope' | 'created_at' | 'expiresAt'>;

export type ServerSecretLookup =
  | { status: 'ok'; value: string; meta: ServerSecretMeta }
  | { status: 'missing' }
  | { status: 'expired'; expiresAt: string; meta: ServerSecretMeta };

export type ServerSecretStatus =
  | { status: 'ok'; meta: ServerSecretMeta }
  | { status: 'missing' }
  | { status: 'expired'; expiresAt: string; meta: ServerSecretMeta };

function isExpired(expiresAt: string | undefined): expiresAt is string {
  return !!expiresAt && Date.now() > new Date(expiresAt).getTime();
}

/**
 * Metadata-only server-side lookup (no decryption), for status reporting.
 * Persistent wins over session. allowedMembers is not checked and nothing is
 * deleted, so an expired record stays visible as expired.
 */
export function lookupServerSecretMeta(name: string): ServerSecretStatus {
  const persistent = loadCredentialFile().credentials[name];
  const rec = persistent ?? sessionStore.get(name);
  if (!rec) return { status: 'missing' };
  const meta: ServerSecretMeta = {
    name: rec.name,
    scope: persistent ? 'persistent' : 'session',
    created_at: rec.created_at,
    expiresAt: rec.expiresAt,
  };
  if (isExpired(rec.expiresAt)) return { status: 'expired', expiresAt: rec.expiresAt, meta };
  return { status: 'ok', meta };
}

/**
 * Server-side named-secret lookup for fleet-server callers (not a member
 * command): ignores allowedMembers, never deletes a record, never logs the value.
 */
export function lookupServerSecret(name: string): ServerSecretLookup {
  const found = lookupServerSecretMeta(name);
  if (found.status !== 'ok') return found;
  const persistent = loadCredentialFile().credentials[name];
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
  network_policy?: 'allow' | 'confirm' | 'deny';
}

export interface CredentialUpdateResult {
  members: string;
  network_policy: 'allow' | 'confirm' | 'deny';
  expiresAt?: number;
}

function membersToAllowed(members: string): string[] | '*' {
  return members === '*' ? '*' : members.split(',').map(m => m.trim()).filter(Boolean);
}

function allowedToMembers(allowed: string[] | '*'): string {
  return allowed === '*' ? '*' : allowed.join(',');
}

export function credentialUpdate(name: string, patch: CredentialUpdatePatch): CredentialUpdateResult | null {
  const file = loadCredentialFile();
  const persistent = file.credentials[name];
  if (persistent) {
    if (patch.members !== undefined) {
      persistent.allowedMembers = membersToAllowed(patch.members);
    }
    if (patch.network_policy !== undefined) {
      persistent.network_policy = patch.network_policy;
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
