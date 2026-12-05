// FAKE OpenID Connect providers for the gateway tests, entirely offline:
//
//   * mode "google": Google-shaped. Discovery at https://accounts.google.com/.well-known/openid-configuration,
//     authorization endpoint https://accounts.google.com/o/oauth2/v2/auth, token endpoint
//     https://oauth2.googleapis.com/token that REQUIRES client_id + client_secret (a "Web application"
//     client) AND checks the PKCE code_verifier, JWKS at https://www.googleapis.com/oauth2/v3/certs.
//     Mints RS256 ID tokens (iss, aud = client id, sub, email, email_verified, name, hd, nonce) and an
//     opaque access token (not a JWT), as Google does.
//   * mode "entra": Entra-shaped public client (no secret; CORS on the token endpoint), v2 access tokens
//     with aud = the API app id, oid and roles. Used to pin the existing Entra flow.
//
// The provider listens on 127.0.0.1; `fetch` is a fetch() that sends requests for the provider's
// public hosts to it (everything else goes to the real fetch, e.g. the fake supervisor), so the
// gateway runs with its real, unmodified presets and https issuers. Every id, address and secret is
// a test placeholder generated or written here.
import http from 'node:http';
import crypto from 'node:crypto';

// Node's own fetch, captured at load: a test may replace globalThis.fetch (login-browser.mjs).
const realFetch = globalThis.fetch;

const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
function signRs256(privateKey, header, claims) {
  const h = b64u({ alg: 'RS256', typ: 'JWT', ...header });
  const p = b64u(claims);
  return `${h}.${p}.${crypto.sign('sha256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
}

export const GOOGLE = Object.freeze({
  issuer: 'https://accounts.google.com',
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  jwks: 'https://www.googleapis.com/oauth2/v3/certs',
});
export const TEST_GOOGLE_CLIENT_ID = '123456789012-testclientabc.apps.googleusercontent.com';
export const TEST_GOOGLE_CLIENT_SECRET = 'TEST-only-fake-client-secret-0123456789';

export const GOOGLE_USERS = Object.freeze({
  admin: { sub: '100000000000000000001', email: 'ada.admin@example.com', email_verified: true, name: 'Ada Admin', hd: 'example.com' },
  operator: { sub: '100000000000000000002', email: 'Otto.Operator@Example.com', email_verified: true, name: 'Otto Operator', hd: 'example.com' },
  viewer: { sub: '100000000000000000003', email: 'vera.viewer@example.org', email_verified: true, name: 'Vera Viewer' },
  domainOnly: { sub: '100000000000000000004', email: 'dana.domain@example.com', email_verified: true, name: 'Dana Domain', hd: 'example.com' },
  nobody: { sub: '100000000000000000005', email: 'nora.nobody@example.net', email_verified: true, name: 'Nora Nobody' },
  unverified: { sub: '100000000000000000006', email: 'ada.admin@example.com', email_verified: false, name: 'Not Verified', hd: 'example.com' },
  otherDomain: { sub: '100000000000000000007', email: 'ada.admin@example.org', email_verified: true, name: 'Other Domain', hd: 'example.org' },
  // The addresses used in docs/setup-azure.md (Google section).
  docsAdmin: { sub: '100000000000000000008', email: 'you@example.com', email_verified: true, name: 'You', hd: 'example.com' },
  docsDomain: { sub: '100000000000000000009', email: 'colleague@example.com', email_verified: true, name: 'Colleague', hd: 'example.com' },
});

export const ENTRA = Object.freeze({
  tenantId: '00000000-0000-0000-0000-00000000000a',
  apiAppId: '00000000-0000-0000-0000-00000000000b',
  clientId: '00000000-0000-0000-0000-00000000000c',
});
const entraIssuer = `https://login.microsoftonline.com/${ENTRA.tenantId}/v2.0`;
export const ENTRA_USERS = Object.freeze({
  admin: { oid: 'oid-admin', sub: 'pairwise-admin', name: 'Ada Admin', preferred_username: 'ada.admin@example.com', roles: ['fleet.admin'] },
  nobody: { oid: 'oid-nobody', sub: 'pairwise-nobody', name: 'Nora Nobody', preferred_username: 'nora@example.com', roles: [] },
});

/**
 * @param {{ mode?: 'google' | 'entra', clientId?: string, clientSecret?: string, redirectUris?: string[], issClaim?: string }} [o]
 */
export async function startFakeOidc({ mode = 'google', clientId, clientSecret = TEST_GOOGLE_CLIENT_SECRET, redirectUris = [], issClaim } = {}) {
  const google = mode === 'google';
  const cid = clientId || (google ? TEST_GOOGLE_CLIENT_ID : ENTRA.clientId);
  const issuer = google ? GOOGLE.issuer : entraIssuer;
  const hosts = google
    ? { 'accounts.google.com': true, 'oauth2.googleapis.com': true, 'www.googleapis.com': true }
    : { 'login.microsoftonline.com': true };
  const endpoints = google
    ? { authorize: GOOGLE.authorize, token: GOOGLE.token, jwks: GOOGLE.jwks }
    : { authorize: `https://login.microsoftonline.com/${ENTRA.tenantId}/oauth2/v2.0/authorize`, token: `https://login.microsoftonline.com/${ENTRA.tenantId}/oauth2/v2.0/token`, jwks: `https://login.microsoftonline.com/${ENTRA.tenantId}/discovery/v2.0/keys` };
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = `fake-${mode}-key-1`;
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] };
  const registered = new Set(redirectUris);
  const codes = new Map(); // code -> { user, challenge, redirectUri, nonce, clientId, used }
  let nextUser = google ? 'admin' : 'admin';
  let claimOverrides = {};
  const log = []; // every request: { host, method, path, query, body (parsed form), headers }
  const cors = google ? {} : { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS' };
  const send = (res, status, obj, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...cors, ...extra }); res.end(JSON.stringify(obj)); };
  const sha256b64u = (s) => crypto.createHash('sha256').update(s).digest('base64url');

  function mintFor(rec) {
    const now = Math.floor(Date.now() / 1000);
    const u = (google ? GOOGLE_USERS : ENTRA_USERS)[rec.user];
    if (google) {
      const claims = { iss: issClaim || issuer, azp: rec.clientId, aud: rec.clientId, iat: now, exp: now + 3600, at_hash: 'x', ...u, ...claimOverrides };
      if (rec.nonce) claims.nonce = rec.nonce;
      for (const [k, v] of Object.entries(claims)) if (v === undefined) delete claims[k];
      return { access_token: `ya29.fake-opaque-${crypto.randomBytes(8).toString('hex')}`, expires_in: 3599, token_type: 'Bearer', scope: 'openid email profile', id_token: signRs256(privateKey, { kid }, claims) };
    }
    const base = { iss: issuer, iat: now, nbf: now, exp: now + 3600, tid: ENTRA.tenantId, ver: '2.0', ...u, ...claimOverrides };
    return {
      access_token: signRs256(privateKey, { kid }, { aud: ENTRA.apiAppId, scp: 'access_as_user', ...base }),
      id_token: signRs256(privateKey, { kid }, { aud: rec.clientId, nonce: rec.nonce, ...base }),
      token_type: 'Bearer', expires_in: 3600,
    };
  }

  const server = http.createServer(async (req, res) => {
    const host = String(req.headers['x-fake-host'] || '');
    const url = new URL(req.url, 'http://x');
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 16384) return send(res, 413, { error: 'too_large' }); }
    const form = Object.fromEntries(new URLSearchParams(raw));
    log.push({ host, method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: form, headers: req.headers });
    const at = `https://${host}${url.pathname}`;
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method === 'GET' && at === `${issuer}/.well-known/openid-configuration`) {
      return send(res, 200, {
        issuer, authorization_endpoint: endpoints.authorize, token_endpoint: endpoints.token, jwks_uri: endpoints.jwks,
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256', 'plain'], id_token_signing_alg_values_supported: ['RS256'],
      });
    }
    if (req.method === 'GET' && at === endpoints.jwks) return send(res, 200, jwks);
    if (req.method === 'GET' && at === endpoints.authorize) {
      const q = url.searchParams;
      const fail = (status, error) => send(res, status, { error });
      if (q.get('client_id') !== cid) return fail(401, 'invalid_client');
      if (!registered.has(q.get('redirect_uri'))) return fail(400, 'redirect_uri_mismatch');
      if (q.get('response_type') !== 'code') return fail(400, 'unsupported_response_type');
      if (!String(q.get('scope') || '').split(' ').includes('openid')) return fail(400, 'invalid_scope');
      if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return fail(400, 'invalid_request');
      const code = `4/fake-code-${crypto.randomBytes(12).toString('base64url')}`;
      codes.set(code, { user: nextUser, challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri'), nonce: q.get('nonce'), clientId: cid, used: false });
      const back = new URL(q.get('redirect_uri'));
      back.searchParams.set('code', code);
      if (q.has('state')) back.searchParams.set('state', q.get('state'));
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (req.method === 'POST' && at === endpoints.token) {
      if (form.grant_type !== 'authorization_code') return send(res, 400, { error: 'unsupported_grant_type' });
      if (form.client_id !== cid) return send(res, 401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
      if (google && !form.client_secret) return send(res, 400, { error: 'invalid_request', error_description: 'client_secret is missing.' });
      if (google && form.client_secret !== clientSecret) return send(res, 401, { error: 'invalid_client', error_description: 'Unauthorized' });
      const rec = codes.get(form.code);
      if (!rec || rec.used) return send(res, 400, { error: 'invalid_grant', error_description: 'Malformed auth code.' });
      rec.used = true;
      if (form.redirect_uri !== rec.redirectUri) return send(res, 400, { error: 'redirect_uri_mismatch', error_description: 'Bad Request' });
      if (!form.code_verifier || sha256b64u(form.code_verifier) !== rec.challenge) return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid code verifier.' });
      return send(res, 200, mintFor(rec));
    }
    send(res, 404, { error: 'not_found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  /** fetch() that routes the provider's public hosts to this fake server. */
  const fakeFetch = async (input, init = {}) => {
    const u = new URL(typeof input === 'string' ? input : input.url);
    if (!hosts[u.hostname]) return realFetch(input, init);
    if (u.protocol !== 'https:') throw new TypeError(`fake provider: ${u.protocol} to ${u.hostname} (only https is served)`);
    const headers = { ...(init.headers || {}), 'x-fake-host': u.hostname };
    return realFetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, { ...init, headers, redirect: init.redirect === 'error' ? 'manual' : init.redirect });
  };

  return {
    mode, issuer, clientId: cid, clientSecret, endpoints, port, log, privateKey, kid,
    fetch: fakeFetch,
    isProviderUrl: (s) => { try { return !!hosts[new URL(s).hostname]; } catch { return false; } },
    registerRedirectUri: (u) => registered.add(u),
    /** The user the next authorization request signs in as (a key of GOOGLE_USERS / ENTRA_USERS). */
    signInAs: (user) => { nextUser = user; },
    /** Claims to override in tokens minted from now on (e.g. { exp } or { email_verified: undefined }). */
    overrideClaims: (o) => { claimOverrides = { ...o }; },
    /** An ID token minted directly (for Bearer tests). */
    mintIdToken: (user, extra = {}) => {
      const saved = claimOverrides; claimOverrides = { ...saved, ...extra };
      try { return mintFor({ user, clientId: cid, nonce: extra.nonce }).id_token; } finally { claimOverrides = saved; }
    },
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
  };
}
