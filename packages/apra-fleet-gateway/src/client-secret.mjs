// The OAuth client secret for identity presets whose token endpoint needs one (Google "Web
// application" clients). It is NEVER part of the config file: it comes from the environment variable
// FLEET_GATEWAY_CLIENT_SECRET or from a secret file (default: "client-secret" next to the config file,
// readable only by the gateway's account). Nothing here ever logs, prints or returns the value in an
// error message: errors name the place to put it, never its content.
import fs from 'node:fs';
import path from 'node:path';

export const CLIENT_SECRET_ENV = 'FLEET_GATEWAY_CLIENT_SECRET';
export const DEFAULT_CLIENT_SECRET_FILE = 'client-secret';
const MAX_SECRET_BYTES = 1024;

export class ClientSecretError extends Error {
  constructor(message) { super(message); this.name = 'ClientSecretError'; }
}

// Printable ASCII without spaces: what an OAuth client secret looks like.
function isSecretShaped(s) {
  if (s.length === 0 || s.length > MAX_SECRET_BYTES) return false;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c <= 32 || c >= 127) return false; }
  return true;
}

/**
 * Where the secret comes from, decided from the environment and the config (never reads the value).
 * @param {{ file?: string, base: string, env: NodeJS.ProcessEnv }} o
 * @returns {{ kind: 'env', name: string } | { kind: 'file', path: string }}
 */
export function clientSecretSource({ file, base, env }) {
  const v = env[CLIENT_SECRET_ENV];
  if (typeof v === 'string' && v.trim() !== '') return { kind: 'env', name: CLIENT_SECRET_ENV };
  return { kind: 'file', path: path.resolve(base, file ?? DEFAULT_CLIENT_SECRET_FILE) };
}

/** A printable description of the source (no value). */
export const describeSource = (src) => (src.kind === 'env' ? `environment variable ${src.name}` : `file ${src.path}`);

/**
 * Reads the secret from its source and checks it. Throws ClientSecretError with an actionable message
 * (where to put it, what is wrong) that never contains the value.
 * @param {{ kind: 'env', name: string } | { kind: 'file', path: string }} src
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string }} [o]
 * @returns {string}
 */
export function readClientSecret(src, { env = process.env, platform = process.platform } = {}) {
  const howTo = (p) => `write the OAuth client secret (Google Cloud Console > APIs & Services > Credentials > your OAuth client) to ${p} `
    + `so that only the gateway's account can read it (for example: ( umask 077; read -rs S; printf '%s' "$S" > '${p}' )), `
    + `or set ${CLIENT_SECRET_ENV} in the gateway's environment. It never goes in the config file.`;
  if (src.kind === 'env') {
    const v = String(env[src.name] ?? '').trim();
    if (!isSecretShaped(v)) throw new ClientSecretError(`${src.name} must hold only the client secret (one line, no spaces, at most ${MAX_SECRET_BYTES} characters)`);
    return v;
  }
  let st;
  try { st = fs.statSync(src.path); } catch (e) {
    if (e.code === 'ENOENT') throw new ClientSecretError(`the identity preset needs an OAuth client secret and there is none: ${howTo(src.path)}`);
    throw new ClientSecretError(`cannot read the client secret file ${src.path}: ${e.code || e.name}`);
  }
  if (!st.isFile()) throw new ClientSecretError(`the client secret file ${src.path} is not a regular file`);
  // POSIX modes: refuse a secret other accounts can read (like ssh does with a private key). Windows
  // has no such modes here; there the folder's ACL decides (docs/security.md).
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new ClientSecretError(`the client secret file ${src.path} can be read by other accounts (mode ${(st.mode & 0o777).toString(8)}): run chmod 600 '${src.path}'`);
  }
  if (st.size > MAX_SECRET_BYTES + 2) throw new ClientSecretError(`the client secret file ${src.path} is too large to be a client secret: it must hold only the secret`);
  let v;
  try { v = fs.readFileSync(src.path, 'utf8').trim(); } catch (e) {
    throw new ClientSecretError(`cannot read the client secret file ${src.path}: ${e.code || e.name}`);
  }
  if (!isSecretShaped(v)) throw new ClientSecretError(`the client secret file ${src.path} must hold only the client secret (one line, no spaces): ${howTo(src.path)}`);
  return v;
}

/** Replaces every occurrence of `secret` in `text` (for messages that might echo a request). */
export function scrubSecret(text, secret) {
  const s = String(text);
  return secret ? s.split(secret).join('[redacted]') : s;
}
