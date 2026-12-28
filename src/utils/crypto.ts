import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { logWarn } from './log-helpers.js';

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;
const IV_LENGTH = 16;
const SALT_PATH = path.join(FLEET_DIR, 'salt');
const CREDENTIALS_PATH = path.join(FLEET_DIR, 'credentials.json');

const KEY_READ_RETRIES = 20;
const KEY_READ_RETRY_MS = 25;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Get or create a per-installation random AES-256-GCM key.
 * The key is stored in ~/.apra-fleet/data/salt (32 random bytes, hex-encoded, mode 0o600).
 * A new key is made only when the salt file does not exist. Any other read
 * failure (on Windows a scanner or another process holding the file gives
 * EBUSY/EPERM/EACCES) is retried and then thrown: making a new key there would
 * leave every stored secret undecryptable.
 */
function getOrCreateKey(): Buffer {
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    try {
      const hex = fs.readFileSync(SALT_PATH, 'utf-8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, 'hex');
      // Empty or partial: another process is writing it right now.
      failure = new Error(`${SALT_PATH} does not hold a ${KEY_LENGTH}-byte hex key`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        failure = err;
      } else {
        const created = createKey();
        if (created) return created;
        continue; // another process created it first: read theirs
      }
    }
    if (attempt >= KEY_READ_RETRIES) {
      throw new Error(`Cannot read the encryption key ${SALT_PATH}: ${(failure as Error).message}. Stored secrets need this file; do not delete it.`);
    }
    sleepSync(KEY_READ_RETRY_MS);
  }
}

/** Create the key file, or return null when another process created it first. */
function createKey(): Buffer | null {
  if (!fs.existsSync(FLEET_DIR)) {
    fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
  }
  const key = crypto.randomBytes(KEY_LENGTH);
  try {
    fs.writeFileSync(SALT_PATH, key.toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw err;
  }

  // Migration: if credentials.json already exists, it was encrypted with the
  // old deriveKey() scheme and cannot be decrypted with the new random key.
  // Back it up so the user's data isn't silently lost.
  if (fs.existsSync(CREDENTIALS_PATH)) {
    fs.renameSync(CREDENTIALS_PATH, CREDENTIALS_PATH + '.bak');
    logWarn(
      'crypto',
      '[apra-fleet] Encryption key upgraded to random persistent key. ' +
      'Existing stored credentials could not be migrated and have been backed up to credentials.json.bak. ' +
      'Please re-enter any stored API keys via credential_store_set.',
    );
  }

  return key;
}

/** SHA-256 of a text, in hex: to compare a value without showing it. */
export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

export function encryptPassword(plaintext: string): string {
  const key = getOrCreateKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

export function decryptPassword(ciphertext: string): string {
  return decryptWith(getOrCreateKey, ciphertext);
}

/**
 * Decrypts stored values with the key read once, now. Throws at once when the
 * key file is missing or cannot be read, and never makes one: a caller that
 * must not miss a value can tell that from a single damaged value.
 */
export function storedValueReader(): (ciphertext: string) => string {
  const hex = fs.readFileSync(SALT_PATH, 'utf-8').trim();
  if (!KEY_RE.test(hex)) throw keyUnusable();
  const key = Buffer.from(hex, 'hex');
  return (ciphertext) => decryptWith(() => key, ciphertext);
}

/**
 * A one-way fingerprint of texts, 128 bits, to tell later whether they are the
 * same: HMAC-SHA256 with a key derived from the encryption key for `label`, so
 * nobody without that key can try values. Null when there is no key yet; throws
 * when it cannot be read. For local state only, never for an upload or a log.
 */
export function fingerprinter(label: string): ((...texts: string[]) => string) | null {
  let hex: string;
  try { hex = fs.readFileSync(SALT_PATH, 'utf-8').trim(); } catch (err: any) { if (err?.code === 'ENOENT') return null; throw err; }
  if (!KEY_RE.test(hex)) throw keyUnusable();
  const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(hex, 'hex'), '', `apra-fleet fingerprint: ${label}`, 32));
  return (...texts) => crypto.createHmac('sha256', key).update(JSON.stringify(texts)).digest('hex').slice(0, 32);
}

const KEY_RE = /^[0-9a-f]{64}$/i;
const keyUnusable = (): Error => Object.assign(new Error('the encryption key file cannot be used'), { code: 'key_unreadable' });

function decryptWith(keyOf: () => Buffer, ciphertext: string): string {
  const [ivHex, authTagHex, encrypted] = ciphertext.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');

  const key = keyOf();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}
