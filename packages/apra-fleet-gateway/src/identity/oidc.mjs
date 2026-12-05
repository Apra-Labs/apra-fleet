// Generic OpenID Connect token verifier: checks a provider-issued access or ID token
// (signature against the provider's JWKS, issuer, audience, token use, expiry) and extracts the
// user (id, name, email) and the provider roles or groups.
//
// Provider differences are configuration, not code: see ./presets/*.mjs and
// docs/identity-providers.md. Uses node:crypto and the global fetch only. Tokens are never logged.
import { verifyJws, checkTimes, publicKeyFromJwk, SUPPORTED_ALGS } from '../jwt.mjs';

export const DEFAULTS = Object.freeze({
  audienceClaim: 'aud',
  userIdClaim: ['oid', 'sub'],
  rolesClaim: 'roles',
  nameClaim: ['name'],
  emailClaim: ['preferred_username', 'email'],
  algorithms: ['RS256'],
  clockSkewSeconds: 30,
});

const JWKS_COOLDOWN_MS = 30_000; // at most one refetch per 30 s when an unknown kid shows up
const JWKS_MAX_AGE_MS = 60 * 60_000; // refetch the key set at least hourly
const DISCOVERY_RETRY_MS = 30_000; // after a failed discovery fetch, wait before trying again
const FETCH_TIMEOUT_MS = 10_000;

const asList = (v, name) => {
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || !list.every((x) => typeof x === 'string' && x !== '')) throw new Error(`identity.${name} must be a claim name or a list of claim names`);
  return list;
};

/** Validates and normalises the identity settings (after a preset was applied). */
/** s without trailing slashes (a loop: no regular expression runs on configuration input). */
export function trimTrailingSlashes(s) {
  const str = String(s);
  let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(0, end);
}

export function normalizeOidcConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('identity settings missing');
  const issuer = cfg.issuer;
  if (typeof issuer !== 'string' || !/^https?:\/\/[^\s]+$/.test(issuer)) throw new Error('identity.issuer must be an http(s) URL');
  if (issuer.startsWith('http://') && !cfg.allowInsecureIssuer) throw new Error('identity.issuer must use https (http is allowed only with allowInsecureIssuer, for tests)');
  const audience = cfg.audience;
  if (typeof audience !== 'string' || audience === '') throw new Error('identity.audience is required (the value the provider puts in the audience claim)');
  const algorithms = cfg.algorithms ?? DEFAULTS.algorithms;
  if (!Array.isArray(algorithms) || algorithms.length === 0 || !algorithms.every((a) => SUPPORTED_ALGS.includes(a))) {
    throw new Error(`identity.algorithms must be a non-empty list from ${SUPPORTED_ALGS.join(', ')}`);
  }
  if (cfg.tokenUse !== undefined && cfg.tokenUse !== null && (typeof cfg.tokenUse !== 'string' || cfg.tokenUse === '')) throw new Error('identity.tokenUse must be a string');
  const skew = cfg.clockSkewSeconds ?? DEFAULTS.clockSkewSeconds;
  if (!Number.isFinite(skew) || skew < 0 || skew > 300) throw new Error('identity.clockSkewSeconds must be between 0 and 300');
  for (const k of ['jwksUrl', 'discoveryUrl']) {
    if (cfg[k] !== undefined && (typeof cfg[k] !== 'string' || !/^https?:\/\//.test(cfg[k]))) throw new Error(`identity.${k} must be an http(s) URL`);
  }
  return {
    issuer,
    audience,
    audienceClaim: asList(cfg.audienceClaim ?? DEFAULTS.audienceClaim, 'audienceClaim')[0],
    tokenUse: cfg.tokenUse || null,
    userIdClaim: asList(cfg.userIdClaim ?? DEFAULTS.userIdClaim, 'userIdClaim'),
    rolesClaim: asList(cfg.rolesClaim ?? DEFAULTS.rolesClaim, 'rolesClaim')[0],
    nameClaim: asList(cfg.nameClaim ?? DEFAULTS.nameClaim, 'nameClaim'),
    emailClaim: asList(cfg.emailClaim ?? DEFAULTS.emailClaim, 'emailClaim'),
    algorithms: [...algorithms],
    clockSkewSeconds: skew,
    discoveryUrl: cfg.discoveryUrl || `${trimTrailingSlashes(issuer)}/.well-known/openid-configuration`,
    jwksUrl: cfg.jwksUrl || null,
  };
}

const firstString = (claims, names) => {
  for (const n of names) if (typeof claims[n] === 'string' && claims[n] !== '') return claims[n];
  return '';
};

/** The user as the gateway sees it, from verified claims. */
export function userFromClaims(claims, cfg) {
  const raw = claims[cfg.rolesClaim];
  const roles = Array.isArray(raw) ? raw.filter((r) => typeof r === 'string') : typeof raw === 'string' && raw ? [raw] : [];
  return {
    id: firstString(claims, cfg.userIdClaim),
    name: firstString(claims, cfg.nameClaim),
    email: firstString(claims, cfg.emailClaim),
    roles,
  };
}

async function fetchJson(fetchImpl, url) {
  const r = await fetchImpl(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status}`);
  return r.json();
}

/**
 * @param {object} rawCfg identity settings (see normalizeOidcConfig)
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, log?: (m: string) => void }} [deps]
 */
export function createOidcVerifier(rawCfg, { fetchImpl = fetch, now = Date.now, log = () => {} } = {}) {
  const cfg = normalizeOidcConfig(rawCfg);
  let meta = null;
  let metaPromise = null;
  let metaFailedAt = 0;
  let keys = new Map(); // kid (or '') -> KeyObject
  let keysFetchedAt = 0;
  let keysPromise = null;

  async function metadata() {
    if (meta) return meta;
    if (metaPromise) return metaPromise;
    if (metaFailedAt && now() - metaFailedAt < DISCOVERY_RETRY_MS) throw new Error('provider discovery document unavailable (retrying shortly)');
    metaPromise = (async () => {
      const m = await fetchJson(fetchImpl, cfg.discoveryUrl);
      if (!m || typeof m !== 'object') throw new Error('discovery document is not a JSON object');
      if (m.issuer !== cfg.issuer) throw new Error(`discovery document issuer "${m.issuer}" does not equal identity.issuer "${cfg.issuer}"`);
      for (const k of ['authorization_endpoint', 'token_endpoint']) {
        if (typeof m[k] !== 'string' || !/^https?:\/\//.test(m[k])) throw new Error(`discovery document has no usable ${k}`);
      }
      if (!cfg.jwksUrl && (typeof m.jwks_uri !== 'string' || !/^https?:\/\//.test(m.jwks_uri))) throw new Error('discovery document has no jwks_uri');
      meta = {
        issuer: m.issuer,
        authorizationEndpoint: m.authorization_endpoint,
        tokenEndpoint: m.token_endpoint,
        endSessionEndpoint: typeof m.end_session_endpoint === 'string' ? m.end_session_endpoint : null,
        jwksUri: cfg.jwksUrl || m.jwks_uri,
      };
      return meta;
    })();
    try {
      return await metaPromise;
    } catch (e) {
      metaFailedAt = now();
      log(`identity provider discovery failed: ${e.message}`);
      throw e;
    } finally {
      metaPromise = null;
    }
  }

  async function jwksUrl() {
    return cfg.jwksUrl || (await metadata()).jwksUri;
  }

  async function refreshKeys() {
    keysPromise ??= (async () => {
      const doc = await fetchJson(fetchImpl, await jwksUrl());
      if (!doc || !Array.isArray(doc.keys)) throw new Error('JWKS has no keys array');
      const next = new Map();
      for (const jwk of doc.keys) {
        if (!jwk || typeof jwk !== 'object') continue;
        if (jwk.use !== undefined && jwk.use !== 'sig') continue;
        try {
          next.set(typeof jwk.kid === 'string' ? jwk.kid : '', publicKeyFromJwk(jwk));
        } catch { /* unsupported key type: skip */ }
      }
      keys = next;
      keysFetchedAt = now();
    })().finally(() => { keysPromise = null; });
    return keysPromise;
  }

  async function resolveKey(header) {
    const kid = typeof header.kid === 'string' ? header.kid : '';
    const stale = now() - keysFetchedAt > JWKS_MAX_AGE_MS;
    const pick = () => (kid ? keys.get(kid) : keys.size === 1 ? keys.values().next().value : null) || null;
    if (stale || (!pick() && now() - keysFetchedAt > JWKS_COOLDOWN_MS)) {
      try { await refreshKeys(); } catch (e) { log(`could not fetch the provider signing keys: ${e.message}`); }
    }
    return pick();
  }

  /**
   * Verifies a provider token. Returns { claims, user, exp } or throws. The error message never
   * contains the token.
   */
  async function verify(token) {
    if (typeof token !== 'string' || !token) throw new Error('no token');
    const { payload } = await verifyJws(token, { algorithms: cfg.algorithms, resolveKey });
    if (payload.iss !== cfg.issuer) throw new Error('issuer mismatch');
    const aud = payload[cfg.audienceClaim];
    if (!(aud === cfg.audience || (Array.isArray(aud) && aud.includes(cfg.audience)))) throw new Error('audience mismatch');
    if (cfg.tokenUse && payload.token_use !== cfg.tokenUse) throw new Error('token_use mismatch');
    checkTimes(payload, { nowSeconds: Math.floor(now() / 1000), skewSeconds: cfg.clockSkewSeconds });
    const user = userFromClaims(payload, cfg);
    if (!user.id) throw new Error('token has no user id claim');
    return { claims: payload, user, exp: payload.exp };
  }

  return { config: cfg, metadata, verify };
}

export function bearerToken(header) {
  const m = /^Bearer\s+(\S+)$/i.exec(header || '');
  return m ? m[1] : null;
}
