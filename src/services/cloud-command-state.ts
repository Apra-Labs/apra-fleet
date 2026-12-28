/**
 * Device state for signed cloud-to-device commands (cloud contract:
 * docs/api-contract.md "Signed commands"), kept in the data dir next to the
 * device credential and never in the secret store:
 *
 *  - cloud-command-keys.json: the command-signing public keys, bound to the
 *    device and workspace of the credential they came with. Pinned from the
 *    join response; replaced by an authenticated bootstrap response only
 *    when its list holds at least one valid key (a stored key that list
 *    omits is dropped). An absent, empty, non-array or all-invalid list
 *    keeps the stored set: the cloud sends [] when it cannot read its key,
 *    and there is no revoke-all. Kept apart from hub-credentials.json so a
 *    key refresh can never touch the credential file.
 *  - cloud-command-nonces.json: the replay cache, {nonce: keepUntil}. One
 *    store per file per process (nonceStoreFor); each write re-reads the file
 *    and merges, then writes atomically (tmp + rename), before a command is
 *    accepted; pruned by expiry. A cache that exists but cannot be read makes
 *    the store unavailable (replay_store_unavailable) until the longest
 *    possible lifetime of a lost nonce has passed, so a restart or a damaged
 *    file never reopens a replay window.
 *
 * Everything here applies only with cloud.deviceSync on: with it off, no key
 * is captured and nothing is stored.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { readDeviceCredentials, type DeviceCredentials } from './cloud-device.js';
import { cloudDeviceSyncSwitchOn } from './user-config.js';
import { logSafe, readJsonCappedResult } from './cloud-http.js';
import {
  CLOCK_SKEW_MS,
  KEY_REFRESH_INTERVAL_MS,
  MAX_LIFETIME_MS,
  createCommandVerifier,
  NonceReplayedError,
  validCommandKeys,
  type CommandKey,
  type CommandRegistry,
  type CommandVerifier,
  type NonceStore,
} from './cloud-command-verify.js';

export const commandKeysPath = (dir: string = FLEET_DIR) => path.join(dir, 'cloud-command-keys.json');
export const commandNoncesPath = (dir: string = FLEET_DIR) => path.join(dir, 'cloud-command-nonces.json');

/**
 * The longest a nonce accepted before a restart can still be kept:
 * issuedAt <= accept + skew, expiresAt <= issuedAt + lifetime, kept until
 * expiresAt + skew.
 */
export const NONCE_QUARANTINE_MS = MAX_LIFETIME_MS + 2 * CLOCK_SKEW_MS;

export interface StoredCommandKeys {
  workspaceId: string;
  deviceId: string;
  source: 'join' | 'bootstrap';
  updatedAt: number;
  keys: CommandKey[];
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

/**
 * Atomic owner-only write (tmp + rename). Throws when the file cannot be
 * written. flush: the bytes are on the disk before the rename, so a power
 * loss leaves the old file or the new one, never an empty one.
 */
export function writeAtomic(file: string, data: unknown, opts: { flush?: boolean } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, ...(opts.flush ? { flush: true } : {}) });
    renameWithRetry(tmp, file);
    enforceOwnerOnly(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface CaptureDeps {
  /** cloud.deviceSync (default: config.json). */
  syncOn?(): boolean;
  now?(): number;
  file?: string;
  log?(msg: string): void;
}

/**
 * Stores the keys of a join or bootstrap reply for this credential. Returns
 * false (nothing written) when device sync is off, or when the reply holds
 * no valid key (absent, not a list, empty, or every entry invalid): the
 * stored set is kept then, logged. A non-empty valid list replaces the
 * stored set. Throws when the file cannot be written.
 */
export function captureCommandKeys(
  source: 'join' | 'bootstrap',
  advertised: unknown,
  creds: Pick<DeviceCredentials, 'workspaceId' | 'deviceId'>,
  deps: CaptureDeps = {},
): boolean {
  if (!(deps.syncOn ?? cloudDeviceSyncSwitchOn)()) return false;
  // An older cloud's reply without the field: nothing to say.
  if (advertised === undefined) return false;
  const keys = validCommandKeys(advertised);
  const dropped = Array.isArray(advertised) ? advertised.length - keys.length : 0;
  if (dropped > 0) deps.log?.(`cloud command keys: ${dropped} advertised key(s) ignored (not ES256 on P-256, or the kid does not match the key)`);
  if (keys.length === 0) {
    deps.log?.(`cloud command keys: the ${source} reply holds no valid key; the stored keys are kept`);
    return false;
  }
  const stored: StoredCommandKeys = {
    workspaceId: creds.workspaceId,
    deviceId: creds.deviceId,
    source,
    updatedAt: (deps.now ?? Date.now)(),
    keys,
  };
  writeAtomic(deps.file ?? commandKeysPath(), stored);
  return true;
}

/** The stored keys for this credential; [] when none, unreadable, or bound to another device or workspace. */
export function readCommandKeys(creds: Pick<DeviceCredentials, 'workspaceId' | 'deviceId'>, file: string = commandKeysPath()): CommandKey[] {
  let parsed: Partial<StoredCommandKeys>;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return [];
  }
  if (!parsed || parsed.workspaceId !== creds.workspaceId || parsed.deviceId !== creds.deviceId) return [];
  return validCommandKeys(parsed.keys);
}

/** Longest bootstrap reply read for the keys. */
const MAX_BOOTSTRAP_BYTES = 4 * 1024 * 1024;
const BOOTSTRAP_TIMEOUT_MS = 30 * 1000;

export interface KeyRefreshDeps {
  creds: DeviceCredentials;
  fetch?: typeof fetch;
  syncOn?(): boolean;
  now?(): number;
  file?: string;
  log?(msg: string): void;
}

/**
 * Re-reads the command keys from GET /v1/ws/{id}/bootstrap with the device
 * credential (no redirects followed, size-capped), independent of the member
 * upload, and stores them (captureCommandKeys rules). True when the read
 * succeeded and the reply carried a valid list. Never throws.
 */
export async function refreshCommandKeysFromBootstrap(deps: KeyRefreshDeps): Promise<boolean> {
  const { creds } = deps;
  const log = deps.log ?? (() => {});
  let res: Response;
  try {
    res = await (deps.fetch ?? globalThis.fetch)(`${creds.server.replace(/\/+$/, '')}/v1/ws/${encodeURIComponent(creds.workspaceId)}/bootstrap`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${creds.credential}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(BOOTSTRAP_TIMEOUT_MS),
    });
  } catch {
    log('cloud command keys: the bootstrap re-read failed (network)');
    return false;
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    log(`cloud command keys: the bootstrap re-read failed (HTTP ${res.status})`);
    return false;
  }
  const read = await readJsonCappedResult(res, MAX_BOOTSTRAP_BYTES);
  if (!read.ok || !read.value || typeof read.value !== 'object' || Array.isArray(read.value)) {
    log(`cloud command keys: the bootstrap re-read failed (${read.ok ? 'not an object' : logSafe(read.why)})`);
    return false;
  }
  try {
    return captureCommandKeys('bootstrap', (read.value as Record<string, unknown>).commandKeys, creds, {
      ...(deps.syncOn ? { syncOn: deps.syncOn } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.file ? { file: deps.file } : {}),
      log,
    });
  } catch (err: any) {
    log(`cloud command keys: the re-read keys could not be stored (${err?.code ?? 'error'})`);
    return false;
  }
}

type FileState = { ok: true; entries: Map<string, number> } | { ok: false; why: string };

/**
 * The durable replay cache. Every accepted nonce is written (atomically)
 * before `add` returns; each write first re-reads the file and merges it, so
 * two stores on one file never drop each other's nonces. Use nonceStoreFor
 * for the one store per file of this process. A file that exists but cannot
 * be read makes the store unavailable until NONCE_QUARANTINE_MS after it was
 * found so, after which no lost nonce can still be valid: the store then
 * starts again from what it holds in memory and overwrites the file.
 */
export class FileNonceStore implements NonceStore {
  private readonly entries = new Map<string, number>();
  private quarantineUntil = 0;

  constructor(private readonly file: string = commandNoncesPath(), now: number = Date.now(), private readonly log?: (msg: string) => void) {
    const st = this.readFile(now);
    if (st.ok) for (const [n, u] of st.entries) this.entries.set(n, u);
    else this.quarantine(now, st.why);
  }

  private readFile(now: number): FileState {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf-8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT' ? { ok: true, entries: new Map() } : { ok: false, why: code ?? 'read error' };
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, why: 'not a JSON object' };
      const entries = new Map<string, number>();
      for (const [n, until] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof until === 'number' && Number.isFinite(until) && until >= now) entries.set(n, until);
      }
      return { ok: true, entries };
    } catch {
      return { ok: false, why: 'not valid JSON' };
    }
  }

  private quarantine(now: number, why: string): void {
    this.quarantineUntil = now + NONCE_QUARANTINE_MS;
    this.log?.(`cloud command replay cache ${this.file} could not be read (${why}); every command is refused for ${NONCE_QUARANTINE_MS / 1000}s`);
  }

  available(now: number): boolean {
    return now >= this.quarantineUntil;
  }

  has(nonce: string, now: number): boolean {
    const until = this.entries.get(nonce);
    return until !== undefined && until >= now;
  }

  add(nonce: string, keepUntil: number, now: number): void {
    if (!this.available(now)) throw new Error('replay cache unavailable');
    const st = this.readFile(now);
    if (!st.ok) {
      // A damage found now starts a quarantine; one that outlived its quarantine is overwritten.
      if (this.quarantineUntil === 0) {
        this.quarantine(now, st.why);
        throw new Error('replay cache unavailable');
      }
    }
    const next = new Map<string, number>();
    for (const [n, until] of this.entries) if (until >= now) next.set(n, until);
    if (st.ok) for (const [n, until] of st.entries) next.set(n, Math.max(until, next.get(n) ?? 0));
    if (st.ok && next.has(nonce)) throw new NonceReplayedError();
    next.set(nonce, keepUntil);
    writeAtomic(this.file, Object.fromEntries(next));
    this.quarantineUntil = 0;
    this.entries.clear();
    for (const [n, until] of next) this.entries.set(n, until);
  }

  /** Entries kept (for tests). */
  get size(): number {
    return this.entries.size;
  }
}

const nonceStores = new Map<string, FileNonceStore>();

/** The single store of this process for a nonce file (the one writer). */
export function nonceStoreFor(file: string = commandNoncesPath(), now: number = Date.now(), log?: (msg: string) => void): FileNonceStore {
  const key = path.resolve(file);
  let s = nonceStores.get(key);
  if (!s) {
    s = new FileNonceStore(key, now, log);
    nonceStores.set(key, s);
  }
  return s;
}

/** Last key refresh per keys file, process-wide (see createDeviceCommandVerifier). */
const lastKeyRefresh = new Map<string, number>();

export interface DeviceVerifierDeps {
  syncOn?(): boolean;
  readCredentials?(): DeviceCredentials | null;
  /** projectId -> supervisor generation this device holds (default: none, so every command is unknown_project). */
  supervised?(): Record<string, number>;
  commands?: CommandRegistry;
  now?(): number;
  dir?: string;
  fetch?: typeof fetch;
  log?(msg: string): void;
}

/**
 * The verifier for this device, from its stored state: null when device sync
 * is off or the device is not joined (nothing is read or created then).
 * Not wired to any transport yet.
 *
 * Key refresh on unknown_kid: one authenticated bootstrap re-read at most
 * every KEY_REFRESH_INTERVAL_MS per keys file for the whole process (on top
 * of the verifier's own limit). Kept in memory, not on disk: a restart costs
 * the attacker far more than the one bootstrap read it could buy, and a
 * persisted timestamp would be one more file whose loss or damage must be
 * handled.
 */
export function createDeviceCommandVerifier(deps: DeviceVerifierDeps = {}): CommandVerifier | null {
  const syncOn = deps.syncOn ?? cloudDeviceSyncSwitchOn;
  if (!syncOn()) return null;
  const creds = (deps.readCredentials ?? readDeviceCredentials)();
  if (!creds) return null;
  const now = deps.now ?? Date.now;
  const keysFile = path.resolve(commandKeysPath(deps.dir));
  return createCommandVerifier({
    keys: () => readCommandKeys(creds, keysFile),
    workspaceId: creds.workspaceId,
    deviceId: creds.deviceId,
    supervised: deps.supervised ?? (() => ({})),
    now,
    nonces: nonceStoreFor(commandNoncesPath(deps.dir), now(), deps.log),
    commands: deps.commands ?? {},
    refreshKeys: async () => {
      const t = now();
      const last = lastKeyRefresh.get(keysFile);
      if (last !== undefined && t - last < KEY_REFRESH_INTERVAL_MS && t >= last) return false;
      lastKeyRefresh.set(keysFile, t);
      return refreshCommandKeysFromBootstrap({ creds, syncOn, now, file: keysFile, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.log ? { log: deps.log } : {}) });
    },
    ...(deps.log ? { log: deps.log } : {}),
  });
}
