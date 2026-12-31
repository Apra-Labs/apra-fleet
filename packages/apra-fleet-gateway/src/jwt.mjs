// Compact JWS (JWT) signing and verification on node:crypto only.
//
// Used for the gateway's own tokens (the per-request identity assertion and the
// browser session, both ES256 with the gateway key) and, through verifyJws(), for
// identity-provider tokens (RS256 and friends, keys from the provider's JWKS).
// No token, key or signature is ever logged by this module.
import crypto from 'node:crypto';

const B64URL = /^[A-Za-z0-9_-]*$/;
export const MAX_TOKEN_LENGTH = 16 * 1024;

export const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

// alg -> how node:crypto verifies it. Only asymmetric algorithms; "none" and HS* are never accepted.
const ALGS = {
  RS256: { hash: 'sha256', kty: 'RSA' },
  RS384: { hash: 'sha384', kty: 'RSA' },
  RS512: { hash: 'sha512', kty: 'RSA' },
  PS256: { hash: 'sha256', kty: 'RSA', pss: true },
  PS384: { hash: 'sha384', kty: 'RSA', pss: true },
  ES256: { hash: 'sha256', kty: 'EC', crv: 'P-256', sigLen: 64 },
  ES384: { hash: 'sha384', kty: 'EC', crv: 'P-384', sigLen: 96 },
};
export const SUPPORTED_ALGS = Object.freeze(Object.keys(ALGS));

function decodeSegment(seg) {
  const value = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('segment is not a JSON object');
  return value;
}

// Signs claims as an ES256 compact JWS with a P-256 private KeyObject.
export function signEs256(privateKey, header, claims) {
  if (!privateKey || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ec'
    || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw Object.assign(new Error('ES256 needs an EC P-256 private key'), { code: 'ERR_GATEWAY_KEY' });
  }
  const h = b64url({ ...header, alg: 'ES256' });
  const p = b64url(claims);
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`, 'ascii'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${sig.toString('base64url')}`;
}

// Splits and decodes a compact JWS without verifying it. Throws on a malformed token.
export function decodeJws(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) throw new Error('bad token');
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((x) => x.length > 0 && B64URL.test(x))) throw new Error('bad token');
  return { header: decodeSegment(parts[0]), payload: decodeSegment(parts[1]), signingInput: `${parts[0]}.${parts[1]}`, signature: parts[2] };
}

/**
 * Verifies the signature of a compact JWS.
 * @param {string} token
 * @param {{ algorithms: string[], resolveKey: (header: object) => (crypto.KeyObject | null | Promise<crypto.KeyObject | null>) }} opts
 * @returns {Promise<{ header: object, payload: object }>} throws on any failure
 */
export async function verifyJws(token, { algorithms, resolveKey }) {
  const { header, payload, signingInput, signature } = decodeJws(token);
  if (typeof header.alg !== 'string' || !algorithms.includes(header.alg) || !ALGS[header.alg]) throw new Error('algorithm not allowed');
  if (header.crit !== undefined) throw new Error('crit not supported');
  const spec = ALGS[header.alg];
  const key = await resolveKey(header);
  if (!key) throw new Error('no key');
  if (key.asymmetricKeyType !== (spec.kty === 'EC' ? 'ec' : 'rsa') && !(spec.pss && key.asymmetricKeyType === 'rsa-pss')) throw new Error('key type mismatch');
  const sig = Buffer.from(signature, 'base64url');
  if (spec.sigLen && sig.length !== spec.sigLen) throw new Error('bad signature length');
  const keyArg = spec.kty === 'EC'
    ? { key, dsaEncoding: 'ieee-p1363' }
    : spec.pss ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST } : key;
  const ok = crypto.verify(spec.hash, Buffer.from(signingInput, 'ascii'), keyArg, sig);
  if (!ok) throw new Error('bad signature');
  return { header, payload };
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Checks the time claims. exp is required; nbf and iat are checked when present.
 * @param {object} payload
 * @param {{ nowSeconds: number, skewSeconds: number }} opts
 */
export function checkTimes(payload, { nowSeconds, skewSeconds }) {
  if (!isNum(payload.exp)) throw new Error('no exp');
  if (nowSeconds >= payload.exp + skewSeconds) throw new Error('expired');
  if (payload.nbf !== undefined && (!isNum(payload.nbf) || payload.nbf > nowSeconds + skewSeconds)) throw new Error('not yet valid');
  if (payload.iat !== undefined && (!isNum(payload.iat) || payload.iat > nowSeconds + skewSeconds)) throw new Error('issued in the future');
}

// Imports a public JWK (EC or RSA) as a KeyObject, using only the public members.
export function publicKeyFromJwk(jwk) {
  if (!jwk || typeof jwk !== 'object') throw new Error('not a JWK');
  if (jwk.kty === 'EC') {
    if (typeof jwk.crv !== 'string' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') throw new Error('EC JWK needs crv, x, y');
    return crypto.createPublicKey({ key: { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y }, format: 'jwk' });
  }
  if (jwk.kty === 'RSA') {
    if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') throw new Error('RSA JWK needs n, e');
    return crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
  }
  throw new Error(`unsupported kty ${jwk.kty}`);
}

// RFC 7638 JWK thumbprint (SHA-256, base64url) of an EC P-256 public key.
export function ecThumbprint({ crv, kty, x, y }) {
  return crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
}
