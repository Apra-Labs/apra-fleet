/**
 * Device state for signed cloud-to-device commands (cloud contract:
 * docs/api-contract.md "Signed commands"), kept in the data dir next to the
 * device credential and never in the secret store:
 *
 *  - cloud-command-keys.json: the command-signing public keys, bound to the
 *    device and workspace of the credential they came with. Pinned from the
 *    join response; replaced by each authenticated bootstrap response that
 *    carries a list (a key no longer advertised is dropped; [] means every
 *    command is refused). A bootstrap reply without the field (an older
 *    cloud) leaves the stored set alone. Kept apart from hub-credentials.json
 *    so a key refresh can never touch the credential file.
 *  - cloud-command-nonces.json: the replay cache, {nonce: keepUntil}. Written
 *    atomically (tmp + rename) before a command is accepted, pruned by expiry.
 *    A cache that exists but cannot be read refuses every command (as replay)
 *    until the longest possible lifetime of a lost nonce has passed, so a
 *    restart or a damaged file never reopens a replay window.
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
import {
  CLOCK_SKEW_MS,
  MAX_LIFETIME_MS,
  createCommandVerifier,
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

/** Atomic owner-only write (tmp + rename). Throws when the file cannot be written. */
function writeAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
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
 * false (nothing written) when device sync is off, or when a bootstrap reply
 * carries no commandKeys field. Throws when the file cannot be written.
 */
export function captureCommandKeys(
  source: 'join' | 'bootstrap',
  advertised: unknown,
  creds: Pick<DeviceCredentials, 'workspaceId' | 'deviceId'>,
  deps: CaptureDeps = {},
): boolean {
  if (!(deps.syncOn ?? cloudDeviceSyncSwitchOn)()) return false;
  // Join pins whatever it got (absent means none); an older cloud's bootstrap without the field changes nothing.
  if (source === 'bootstrap' && advertised === undefined) return false;
  const keys = validCommandKeys(advertised);
  const dropped = Array.isArray(advertised) ? advertised.length - keys.length : 0;
  if (dropped > 0) deps.log?.(`cloud command keys: ${dropped} advertised key(s) ignored (not ES256, or the kid does not match the key)`);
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

/**
 * The durable replay cache. Loaded once; every accepted nonce is written
 * (atomically) before `add` returns. A file that exists but cannot be read
 * quarantines the store: `has` answers true for every nonce until
 * NONCE_QUARANTINE_MS after the load, after which no lost nonce can still be
 * valid and the store starts empty.
 */
export class FileNonceStore implements NonceStore {
  private readonly entries = new Map<string, number>();
  private quarantineUntil = 0;

  constructor(private readonly file: string = commandNoncesPath(), now: number = Date.now(), private readonly log?: (msg: string) => void) {
    let text: string | null = null;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.quarantine(now, (err as NodeJS.ErrnoException).code ?? 'read error');
    }
    if (text !== null) {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        for (const [n, until] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof until === 'number' && Number.isFinite(until) && until >= now) this.entries.set(n, until);
        }
      } catch {
        this.quarantine(now, 'not valid JSON');
      }
    }
  }

  private quarantine(now: number, why: string): void {
    this.quarantineUntil = now + NONCE_QUARANTINE_MS;
    this.log?.(`cloud command replay cache ${this.file} could not be read (${why}); every command is refused for ${NONCE_QUARANTINE_MS / 1000}s`);
  }

  has(nonce: string, now: number): boolean {
    if (now < this.quarantineUntil) return true;
    const until = this.entries.get(nonce);
    return until !== undefined && until >= now;
  }

  add(nonce: string, keepUntil: number, now: number): void {
    if (now < this.quarantineUntil) throw new Error('replay cache quarantined');
    const next = new Map<string, number>();
    for (const [n, until] of this.entries) if (until >= now) next.set(n, until);
    next.set(nonce, keepUntil);
    writeAtomic(this.file, Object.fromEntries(next));
    this.entries.clear();
    for (const [n, until] of next) this.entries.set(n, until);
  }

  /** Entries kept (for tests). */
  get size(): number {
    return this.entries.size;
  }
}

export interface DeviceVerifierDeps {
  syncOn?(): boolean;
  readCredentials?(): DeviceCredentials | null;
  /** projectId -> supervisor generation this device holds (default: none, so every command is unknown_project). */
  supervised?(): Record<string, number>;
  commands?: CommandRegistry;
  now?(): number;
  dir?: string;
  log?(msg: string): void;
}

/**
 * The verifier for this device, from its stored state: null when device sync
 * is off or the device is not joined (nothing is read or created then).
 * Not wired to any transport yet.
 */
export function createDeviceCommandVerifier(deps: DeviceVerifierDeps = {}): CommandVerifier | null {
  if (!(deps.syncOn ?? cloudDeviceSyncSwitchOn)()) return null;
  const creds = (deps.readCredentials ?? readDeviceCredentials)();
  if (!creds) return null;
  const now = deps.now ?? Date.now;
  const keysFile = commandKeysPath(deps.dir);
  return createCommandVerifier({
    keys: () => readCommandKeys(creds, keysFile),
    workspaceId: creds.workspaceId,
    deviceId: creds.deviceId,
    supervised: deps.supervised ?? (() => ({})),
    now,
    nonces: new FileNonceStore(commandNoncesPath(deps.dir), now(), deps.log),
    commands: deps.commands ?? {},
    ...(deps.log ? { log: deps.log } : {}),
  });
}
