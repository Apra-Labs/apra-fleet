// The gateway's own signing key and the two kinds of token it signs with it:
//   * the per-request identity assertion the supervisor verifies (X-Fleet-Identity),
//   * the browser session JWT kept in the gateway's cookie.
// The private key lives in <keyDir>/gateway-private.pem; the public half is published as
// <keyDir>/jwks.json for the supervisor (FLEET_SUPERVISOR_FRONT_JWKS). The private key is never
// logged, returned in a response, or written anywhere else.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { signEs256, verifyJws, checkTimes, ecThumbprint } from './jwt.mjs';
import { FLEET_ROLES } from './roles.mjs';

export const ASSERTION_LIFETIME_S = 60;
export const SESSION_AUDIENCE = 'fleet-gateway-session';
export const SESSION_MAX_S = 8 * 3600;
export const PRIVATE_KEY_FILE = 'gateway-private.pem';
export const JWKS_FILE = 'jwks.json';
const SESSION_SKEW_S = 5;

function writeAtomic(file, text, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

/**
 * Loads the key pair from `dir`, creating it on first use (unless create is false). The private
 * key file is created with mode 0600 where the OS supports POSIX modes (on Windows it inherits the
 * folder's ACL). jwks.json (public key only, kid = RFC 7638 thumbprint) is rewritten whenever it
 * does not list the current key.
 * @returns {{ privateKey: crypto.KeyObject, publicKey: crypto.KeyObject, kid: string, jwks: object, jwksPath: string, keyPath: string, created: boolean }}
 */
export function loadOrCreateKeys(dir, { create = true } = {}) {
  const keyPath = path.join(dir, PRIVATE_KEY_FILE);
  const jwksPath = path.join(dir, JWKS_FILE);
  let pem;
  let created = false;
  try {
    pem = fs.readFileSync(keyPath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`cannot read the gateway private key file ${keyPath}: ${e.code || e.message}`);
    if (!create) throw new Error(`no gateway key in ${dir}: run "fleet-gateway keys" first`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
    try {
      fs.writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' });
      created = true;
    } catch (e2) {
      if (e2.code !== 'EEXIST') throw new Error(`cannot write the gateway private key file ${keyPath}: ${e2.code || e2.message}`);
      pem = fs.readFileSync(keyPath, 'utf8'); // another process created it first
    }
  }
  try { fs.chmodSync(keyPath, 0o600); } catch { /* not supported on this file system */ }
  let privateKey;
  try { privateKey = crypto.createPrivateKey(pem); } catch { throw new Error(`the gateway private key file ${keyPath} is not a valid PEM private key`); }
  pem = null;
  if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error(`the gateway private key in ${keyPath} must be an EC P-256 key (ES256)`);
  }
  const publicKey = crypto.createPublicKey(privateKey);
  const jwk = publicKey.export({ format: 'jwk' });
  const kid = ecThumbprint(jwk);
  const pub = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, kid, alg: 'ES256', use: 'sig' };
  let jwks = null;
  try { jwks = JSON.parse(fs.readFileSync(jwksPath, 'utf8')); } catch { /* missing or unreadable: rewrite */ }
  const listed = Array.isArray(jwks?.keys) && jwks.keys.some((k) => k && k.kid === kid && k.x === pub.x && k.y === pub.y);
  if (!listed) {
    jwks = { keys: [pub] };
    writeAtomic(jwksPath, `${JSON.stringify(jwks, null, 2)}\n`, 0o644);
  }
  return { privateKey, publicKey, kid, jwks, jwksPath, keyPath, created };
}

const nowS = () => Math.floor(Date.now() / 1000);

/**
 * The identity assertion for ONE forwarded request (supervisor-auth.md, "Identity assertion").
 * @param {{ privateKey: crypto.KeyObject, kid: string }} keys
 * @param {{ issuer: string, audience: string, user: { id: string, name?: string, email?: string }, roles: string[], now?: number }} opts
 */
export function signAssertion(keys, { issuer, audience, user, roles, now = nowS() }) {
  if (typeof user?.id !== 'string' || user.id === '') throw new Error('assertion needs a user id');
  const claims = { iss: issuer, aud: audience, sub: user.id, roles: [...roles], iat: now, exp: now + ASSERTION_LIFETIME_S, jti: crypto.randomUUID() };
  if (user.name) claims.name = user.name;
  if (user.email) claims.email = user.email;
  return signEs256(keys.privateKey, { kid: keys.kid, typ: 'JWT' }, claims);
}

/**
 * Browser session JWT. exp = min(provider token exp, now + 8 h). Never contains the provider token.
 */
export function signSession(keys, { issuer, user, roles, userTokenExp, now = nowS(), maxS = SESSION_MAX_S }) {
  let exp = now + maxS;
  if (Number.isFinite(userTokenExp)) exp = Math.min(exp, userTokenExp);
  if (exp <= now) throw new Error('user token already expired');
  const token = signEs256(keys.privateKey, { kid: keys.kid, typ: 'JWT' }, {
    iss: issuer, aud: SESSION_AUDIENCE, sub: user.id, name: user.name || '', email: user.email || '', roles: [...roles], iat: now, exp,
  });
  return { token, exp };
}

/**
 * Verifies a session cookie value. Returns { user: { id, name, email }, roles, exp } or throws
 * (signature, key id, issuer, audience, expiry, shape).
 */
export async function verifySession(keys, token, { issuer, now = nowS() }) {
  const { header, payload } = await verifyJws(token, {
    algorithms: ['ES256'],
    resolveKey: (h) => (h.kid === keys.kid ? keys.publicKey : null),
  });
  void header;
  if (payload.iss !== issuer) throw new Error('session issuer');
  if (payload.aud !== SESSION_AUDIENCE) throw new Error('session audience');
  checkTimes(payload, { nowSeconds: now, skewSeconds: SESSION_SKEW_S });
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('session has no sub');
  if (!Array.isArray(payload.roles) || !payload.roles.every((r) => FLEET_ROLES.includes(r))) throw new Error('session roles invalid');
  return {
    user: { id: payload.sub, name: typeof payload.name === 'string' ? payload.name : '', email: typeof payload.email === 'string' ? payload.email : '' },
    roles: FLEET_ROLES.filter((r) => payload.roles.includes(r)),
    exp: payload.exp,
  };
}
