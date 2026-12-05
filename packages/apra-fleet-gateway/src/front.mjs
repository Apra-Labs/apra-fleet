// The gateway's request pipeline: the "front" of the supervisor's auth design
// (packages/apra-fleet-se/docs/supervisor-auth.md, "Front contract").
//
//   browser --(session cookie or Bearer)--> transport --> this front --(X-Fleet-Identity, ES256, 60 s)--> supervisor (loopback)
//
// Every forwarded request gets a FRESH assertion; if signing fails the request is refused (503) and
// never forwarded unsigned (an unsigned loopback request is the supervisor's local operator).
//
// Order for one request: in-flight cap -> OPTIONS (answered here) -> /_gateway/* routes (never
// forwarded) -> local-only route block -> authentication (Bearer, else session cookie) -> role
// mapping -> CSRF check (cookie + mutating) -> SSE rule -> body cap -> sign -> strip headers -> forward.
//
// Transports call handle(req, res, target) with
//   req    = { method, headers (lower-cased names), body (Buffer) }
//   res    = an http.ServerResponse-like object (writeHead, write, end, destroy, headersSent,
//            events 'close' and 'drain')
//   target = the request path and query RELATIVE to the published prefix (the transport strips it).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { bearerToken } from './identity/oidc.mjs';
import { mapRoles } from './roles.mjs';
import { signAssertion, signSession, verifySession } from './keys.mjs';

export const RESERVED_PREFIX = '/_gateway';
export const SESSION_COOKIE = 'fleet_gateway_session';
export const LOCAL_ONLY_PREFIXES = Object.freeze(['/api/dolt-push-mutex', '/api/child-id-allocator']);
export const DEFAULT_MAX_BODY = 5 * 1024 * 1024;
export const DEFAULT_WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const PREFIX_RE = /^(\/[A-Za-z0-9._~-]+)+$/;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
// Never forwarded to the supervisor: hop-by-hop, credentials, browser context, anything identity-like.
const DROP = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length',
  'proxy-authorization', 'proxy-connection', 'authorization', 'origin', 'forwarded', 'cookie',
]);
const DROP_PREFIXES = ['x-fleet-', 'x-forwarded-', 'sec-fetch-', 'x-relay-', 'x-gateway-'];
// Response headers never passed back to the browser (the transport re-frames the body).
const RESPONSE_DROP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'content-length', 'proxy-connection']);
// Files of the sign-in page, by the exact name the page asks for. Nothing else under the folder is served.
const LOGIN_FILES = Object.freeze({
  'login.js': 'text/javascript; charset=utf-8',
  'login-lib.js': 'text/javascript; charset=utf-8',
});

/** The published prefix: '' (served at the root) or a path the supervisor accepts as X-Forwarded-Prefix. */
export const isValidPrefix = (p) => p === '' || (typeof p === 'string' && p.length <= 512 && PREFIX_RE.test(p)
  && !p.split('/').some((x) => x === '.' || x === '..'));

export function parseCookies(header) {
  const out = new Map();
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (!out.has(k)) out.set(k, part.slice(i + 1).trim());
  }
  return out;
}

export function isNavigation(headers) {
  return headers['sec-fetch-mode'] === 'navigate' || /text\/html/i.test(String(headers.accept || ''));
}

// True for the supervisor's local-only callbacks, whatever the case, encoding or duplicate slashes.
export function isLocalOnly(pathname) {
  let p = String(pathname);
  for (let i = 0; i < 3; i++) { // undo double encoding too
    let d;
    try { d = decodeURIComponent(p); } catch { return true; } // undecodable: refuse
    if (d === p) break;
    p = d;
  }
  p = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
  // Plain prefix match (also blocks look-alikes such as /api/dolt-push-mutexes): erring towards refusal.
  return LOCAL_ONLY_PREFIXES.some((x) => p.startsWith(x));
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const looksLikeJson = (buf) => { try { JSON.parse(buf.toString('utf8')); return true; } catch { return false; } };
const errCode = (e) => (e && (e.code || e.name)) || 'error';
// Shapes accepted by the code exchange route (bounded; anything else is a bad request).
const isCode = (v) => typeof v === 'string' && v.length > 0 && v.length <= 2048 && /^[!-~]+$/.test(v);
const isVerifier = (v) => typeof v === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(v); // RFC 7636
const isNonce = (v) => typeof v === 'string' && /^[A-Za-z0-9._~-]{16,128}$/.test(v);

/**
 * @param {{
 *   keys: { privateKey: any, publicKey: any, kid: string },
 *   verifyToken: (token: string) => Promise<{ user: { id: string, name: string, email: string, roles: string[] }, exp?: number }>,
 *   loginConfig: () => Promise<object>,   // provider-dependent part of /_gateway/login/config.json
 *   issuer: string, audience: string, roleMap: Map<string, string>,
 *   upstreamUrl: string, prefix: string, publicOrigin: string,
 *   cookieSecure?: boolean, sse?: 'pass' | 'refuse204', webDir?: string,
 *   maxBodyBytes?: number, maxInflight?: number, log?: (m: string) => void,
 *   rolesFor?: (user: object, claims: object) => string[],   // default: provider roles through roleMap
 *   codeExchange?: { exchange: (p: { code: string, codeVerifier: string, nonce: string, redirectUri: string }) => Promise<{ user: object, claims: object, exp?: number }> },
 * }} o
 *
 * rolesFor and codeExchange are per-preset capabilities (Google: roles from explicit assignments,
 * server-side code exchange). Without them the front behaves exactly as before: roles through
 * roleMap, and no <prefix>/_gateway/exchange route (404).
 */
export function createFront({
  keys, verifyToken, loginConfig, issuer, audience, roleMap, upstreamUrl, prefix, publicOrigin,
  cookieSecure = true, sse = 'pass', webDir = DEFAULT_WEB_DIR, maxBodyBytes = DEFAULT_MAX_BODY, maxInflight = 64, log = () => {},
  upstreamGuard = null, rolesFor = null, codeExchange = null,
}) {
  if (!isValidPrefix(prefix)) throw new Error(`the published prefix "${prefix}" is not accepted by the supervisor as X-Forwarded-Prefix (^(/[A-Za-z0-9._~-]+)+$, no . or .. segment), and is not empty`);
  if (sse !== 'pass' && sse !== 'refuse204') throw new Error('sse must be pass or refuse204');
  const up = new URL(upstreamUrl);
  if (up.protocol !== 'http:') throw new Error('the supervisor URL must be http://<loopback>:<port>');
  const upHost = up.hostname.replace(/^\[|\]$/g, '');
  const upPort = Number(up.port || 80);
  const upHostHeader = up.host;
  const origin = new URL(publicOrigin).origin;
  const loginPath = `${prefix}${RESERVED_PREFIX}/login`;
  const sessionPath = `${prefix}${RESERVED_PREFIX}/session`;
  const logoutPath = `${prefix}${RESERVED_PREFIX}/logout`;
  const exchangePath = `${prefix}${RESERVED_PREFIX}/exchange`;
  const fleetRoles = rolesFor || ((user) => mapRoles(user.roles, roleMap));
  const cookieAttrs = `Path=${prefix}/; HttpOnly; SameSite=Lax${cookieSecure ? '; Secure' : ''}`;
  const webRoot = path.resolve(webDir);
  let inflight = 0;

  const json = (res, status, obj, extra = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
    res.end(JSON.stringify(obj));
  };
  const html = (res, status, body, extra = {}) => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...extra,
    });
    res.end(body);
  };

  function supervisorRefusedPage() {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Supervisor not ready</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style></head>
<body><h1>Supervisor not ready</h1><p>The fleet supervisor behind this gateway is not running in trusted-front mode, so it would
not check who you are. The gateway refuses to forward requests to it. Ask the operator to restart the supervisor with the
command the gateway setup printed (see the gateway log), then reload this page.</p></body></html>`;
  }

  function noAccessPage(user) {
    const who = user.email || user.name || user.id;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>No access</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;line-height:1.5}button{font:inherit;padding:.4rem .9rem}</style></head>
<body><h1>No access</h1><p>You are signed in as <strong>${escapeHtml(who)}</strong>, but this account has no access to the fleet supervisor.
Ask an administrator to assign you one of the fleet roles (viewer, operator or admin).</p>
<form method="post" action="${escapeHtml(logoutPath)}"><button type="submit">Sign out</button></form></body></html>`;
  }

  // -> { user, roles, via, tokenExp? } | null. A presented Authorization header is authoritative
  // (no fallback to the cookie, even when it is invalid).
  async function authenticate(headers) {
    if (headers.authorization !== undefined) {
      const token = bearerToken(headers.authorization);
      if (!token) return null;
      try {
        const { user, exp, claims } = await verifyToken(token);
        return { user: { id: user.id, name: user.name, email: user.email }, roles: fleetRoles(user, claims || {}), via: 'bearer', tokenExp: exp };
      } catch {
        return null;
      }
    }
    const raw = parseCookies(headers.cookie).get(SESSION_COOKIE);
    if (!raw) return null;
    try {
      const s = await verifySession(keys, raw, { issuer });
      return { user: s.user, roles: s.roles, via: 'cookie' };
    } catch {
      return null;
    }
  }

  // Cookie-authenticated mutating requests must come from the gateway's own origin.
  function sameOrigin(headers) {
    if (headers.origin !== undefined) return headers.origin === origin;
    return headers['sec-fetch-site'] === 'same-origin';
  }

  function rewriteLocation(loc) {
    if (!prefix || typeof loc !== 'string' || !loc.startsWith('/') || loc.startsWith('//')) return loc;
    if (loc === prefix || loc.startsWith(`${prefix}/`) || loc.startsWith(`${prefix}?`)) return loc; // already prefixed upstream
    return prefix + loc;
  }

  // ------------------------------------------------------------ entry point
  async function handle(req, res, target) {
    if (inflight >= maxInflight) return json(res, 503, { error: 'overloaded' }, { 'retry-after': '1' });
    inflight++;
    let released = false;
    const release = () => { if (!released) { released = true; inflight--; } };
    res.once('finish', release);
    res.once('close', release);
    try {
      // A target starting with "//" must stay a path (not become a host) so the local-only check
      // sees what the supervisor will route.
      const t = String(target || '/');
      let url;
      try { url = new URL(t.startsWith('//') ? `http://x${t}` : t, 'http://x'); } catch { return json(res, 400, { error: 'bad_request' }); }
      const pathname = url.pathname;
      if (req.method === 'OPTIONS') { // no cross-origin use is supported: answered here, never forwarded
        res.writeHead(204, { 'cache-control': 'no-store' });
        return res.end();
      }
      if (pathname === RESERVED_PREFIX || pathname.startsWith(`${RESERVED_PREFIX}/`)) {
        return await handleReserved(req, res, pathname.slice(RESERVED_PREFIX.length));
      }
      return await forward(req, res, pathname, url.search);
    } catch (e) {
      log(`request failed: ${errCode(e)}`);
      if (!res.headersSent) return json(res, 500, { error: 'gateway_error' });
      res.destroy();
    }
  }

  // ------------------------------------------------------------ forwarded traffic
  async function forward(req, res, pathname, search) {
    if (isLocalOnly(pathname)) return json(res, 403, { error: 'forbidden', reason: 'local_only' });

    const nav = isNavigation(req.headers);
    const auth = await authenticate(req.headers);
    if (!auth) {
      if (nav && (req.method === 'GET' || req.method === 'HEAD')) {
        const ret = `${prefix}${pathname}${search}`;
        res.writeHead(302, { location: `${loginPath}?return=${encodeURIComponent(ret)}`, 'cache-control': 'no-store' });
        return res.end();
      }
      return json(res, 401, { error: 'unauthenticated' });
    }
    if (auth.roles.length === 0) {
      if (nav) return html(res, 403, noAccessPage(auth.user));
      return json(res, 403, { error: 'no_access' });
    }
    if (auth.via === 'cookie' && !SAFE.has(req.method) && !sameOrigin(req.headers)) {
      return json(res, 403, { error: 'forbidden', reason: 'cross_origin' });
    }
    // A transport that buffers responses (a relay) would hang an SSE stream: answer 204 at once.
    // Per the EventSource spec a 204 stops reconnection, and the supervisor's pages fall back to
    // polling. The supervisor is not contacted.
    if (sse === 'refuse204' && /text\/event-stream/i.test(String(req.headers.accept || ''))) {
      res.writeHead(204, { 'cache-control': 'no-store', 'x-gateway-note': 'sse-not-relayed' });
      return res.end();
    }
    const body = req.body || Buffer.alloc(0);
    if (body.length > maxBodyBytes) return json(res, 413, { error: 'payload_too_large', limit: maxBodyBytes });

    // Refuse to forward to a supervisor that would not enforce roles (see gateway.mjs).
    if (upstreamGuard) {
      let refusal;
      try { refusal = await upstreamGuard(); } catch { refusal = { status: 503, body: { error: 'gateway_unavailable' } }; }
      if (refusal) {
        if (nav) return html(res, refusal.status, supervisorRefusedPage(), { 'retry-after': '30' });
        return json(res, refusal.status, refusal.body, { 'retry-after': '30' });
      }
    }

    let assertion;
    try {
      assertion = signAssertion(keys, { issuer, audience, user: auth.user, roles: auth.roles });
    } catch (e) {
      log(`could not sign the identity assertion (${errCode(e)}); request refused`);
      return json(res, 503, { error: 'gateway_unavailable' }, { 'retry-after': '5' });
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (DROP.has(k) || DROP_PREFIXES.some((p) => k.startsWith(p))) continue;
      headers[k] = v;
    }
    const otherCookies = String(req.headers.cookie || '').split(';').map((s) => s.trim())
      .filter((s) => s && !s.startsWith(`${SESSION_COOKIE}=`));
    if (otherCookies.length) headers.cookie = otherCookies.join('; ');
    headers.host = upHostHeader;
    headers['x-fleet-identity'] = assertion;
    if (prefix) headers['x-forwarded-prefix'] = prefix;
    if (MUTATING.has(req.method)) {
      // The supervisor's mutating-request guard requires application/json. Add it for empty bodies
      // and for untyped bodies that are JSON; real forms and other typed bodies pass unchanged.
      if (body.length === 0) headers['content-type'] = 'application/json';
      else if (!headers['content-type'] && looksLikeJson(body)) headers['content-type'] = 'application/json';
    }
    if (body.length || MUTATING.has(req.method)) headers['content-length'] = String(body.length);

    let upstream;
    try {
      upstream = http.request({ host: upHost, port: upPort, method: req.method, path: pathname + search, headers });
    } catch {
      return json(res, 400, { error: 'bad_request' });
    }
    const abort = () => upstream.destroy();
    res.once('close', abort);
    res.once('timeout', abort);
    upstream.on('response', (r) => {
      const h = {};
      for (const [k, v] of Object.entries(r.headers)) {
        if (RESPONSE_DROP.has(k) || k.startsWith('access-control-')) continue;
        h[k] = v;
      }
      if (h.location) h.location = rewriteLocation(h.location);
      if (h['set-cookie']) {
        const keep = [].concat(h['set-cookie']).filter((c) => !String(c).trim().startsWith(`${SESSION_COOKIE}=`));
        if (keep.length) h['set-cookie'] = keep; else delete h['set-cookie'];
      }
      res.writeHead(r.statusCode, h);
      r.on('data', (chunk) => {
        if (res.write(chunk) === false) { r.pause(); res.once('drain', () => r.resume()); }
      });
      r.on('end', () => res.end());
      r.on('error', () => res.destroy());
    });
    upstream.on('error', () => {
      if (res.headersSent) return res.destroy();
      json(res, 503, { error: 'supervisor_unreachable' });
    });
    upstream.end(body);
  }

  // ------------------------------------------------------------ /_gateway/* routes
  async function handleReserved(req, res, route) {
    if (route === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
      return json(res, 200, { ok: true });
    }
    // With the server-side code exchange, sessions come only from /exchange (nonce-bound ID tokens).
    if (route === '/session' && !codeExchange) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return createSession(req, res);
    }
    if (route === '/exchange' && codeExchange) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return exchangeCode(req, res);
    }
    if (route === '/logout') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return logout(req, res);
    }
    if (route === '/login' || route.startsWith('/login/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
      return serveLogin(req, res, route === '/login' ? '' : route.slice('/login/'.length));
    }
    return json(res, 404, { error: 'not_found' });
  }

  async function createSession(req, res) {
    if (!req.headers.authorization) return json(res, 401, { error: 'unauthenticated' });
    const auth = await authenticate({ authorization: req.headers.authorization });
    if (!auth) return json(res, 401, { error: 'unauthenticated' });
    if (auth.roles.length === 0) {
      log(`sign-in refused (no mapped fleet role): sub=${JSON.stringify(auth.user.id)}`);
      return json(res, 403, { error: 'no_access', user: { name: auth.user.name, email: auth.user.email } });
    }
    issueSession(res, auth);
  }

  // Signs the session for an authenticated user with at least one fleet role and sets the cookie.
  function issueSession(res, auth) {
    let s;
    try {
      s = signSession(keys, { issuer, user: auth.user, roles: auth.roles, userTokenExp: auth.tokenExp });
    } catch (e) {
      log(`could not sign a session (${errCode(e)})`);
      return json(res, 503, { error: 'gateway_unavailable' });
    }
    log(`sign-in: sub=${JSON.stringify(auth.user.id)} roles=${auth.roles.join(',')}`);
    const maxAge = Math.max(0, s.exp - Math.floor(Date.now() / 1000));
    json(res, 200, { ok: true, user: auth.user, roles: auth.roles, expiresAt: s.exp }, {
      'set-cookie': `${SESSION_COOKIE}=${s.token}; ${cookieAttrs}; Max-Age=${maxAge}`,
    });
  }

  // POST <prefix>/_gateway/exchange {"code","codeVerifier","nonce"} (server-side code exchange).
  // Same-origin JSON only (a cross-site form cannot post here); the gateway redeems the code with the
  // client secret at the configured provider's token endpoint and verifies the ID token. Error
  // bodies carry a short code only, never provider responses, tokens or the secret.
  async function exchangeCode(req, res) {
    if (!sameOrigin(req.headers)) return json(res, 403, { error: 'forbidden', reason: 'cross_origin' });
    if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') return json(res, 415, { error: 'unsupported_media_type' });
    const body = req.body || Buffer.alloc(0);
    if (body.length > 8192) return json(res, 413, { error: 'payload_too_large', limit: 8192 });
    let p;
    try { p = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { error: 'bad_request' }); }
    if (!p || typeof p !== 'object' || !isCode(p.code) || !isVerifier(p.codeVerifier) || !isNonce(p.nonce)) {
      return json(res, 400, { error: 'bad_request' });
    }
    let v;
    try {
      v = await codeExchange.exchange({ code: p.code, codeVerifier: p.codeVerifier, nonce: p.nonce, redirectUri: `${origin}${loginPath}` });
    } catch (e) {
      const code = typeof e?.code === 'string' && /^[a-z_]{1,40}$/.test(e.code) ? e.code : 'exchange_failed';
      if (e?.name === 'TokenPolicyError') {
        log(`sign-in refused (${code})`);
        return json(res, 403, { error: code });
      }
      log(`sign-in failed: code exchange (${code}): ${e?.name === 'ExchangeError' ? e.message : errCode(e)}`);
      const status = code === 'provider_unavailable' ? 503 : 401;
      return json(res, status, { error: 'exchange_failed', reason: code });
    }
    const user = { id: v.user.id, name: v.user.name, email: v.user.email };
    const roles = fleetRoles(v.user, v.claims || {});
    if (roles.length === 0) {
      log(`sign-in refused (no fleet role assigned): sub=${JSON.stringify(user.id)}`);
      return json(res, 403, { error: 'no_access', user: { name: user.name, email: user.email } });
    }
    issueSession(res, { user, roles, via: 'exchange', tokenExp: v.exp });
  }

  function logout(req, res) {
    // Refuse cross-site logouts too (harmless, but no reason to allow them).
    if (!sameOrigin(req.headers)) return json(res, 403, { error: 'forbidden', reason: 'cross_origin' });
    const clear = `${SESSION_COOKIE}=; ${cookieAttrs}; Max-Age=0`;
    if (isNavigation(req.headers)) {
      res.writeHead(303, { location: `${loginPath}?return=${encodeURIComponent(`${prefix}/`)}`, 'set-cookie': clear, 'cache-control': 'no-store' });
      return res.end();
    }
    json(res, 200, { ok: true }, { 'set-cookie': clear });
  }

  async function serveLogin(req, res, rel) {
    const head = req.method === 'HEAD';
    if (rel === 'config.json') {
      let provider;
      try { provider = await loginConfig(); } catch {
        return json(res, 503, { error: 'provider_unavailable' }, { 'retry-after': '30' });
      }
      const body = JSON.stringify({
        ...provider, prefix, loginPath, sessionPath, defaultReturn: `${prefix}/`, redirectUri: `${origin}${loginPath}`,
        ...(codeExchange ? { exchangePath } : {}),
      });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      return res.end(head ? undefined : body);
    }
    if (rel === '' || rel === 'index.html') {
      let page;
      try { page = fs.readFileSync(path.join(webRoot, 'login.html'), 'utf8'); } catch {
        return html(res, 503, '<!doctype html><p>The sign-in page files are missing from this installation.</p>');
      }
      let connect = "'self'";
      try {
        const p = await loginConfig();
        for (const u of [p.tokenEndpoint, p.idpUrl]) if (typeof u === 'string' && /^https?:\/\//.test(u)) connect += ` ${new URL(u).origin}`;
      } catch { /* provider unavailable: the page reports it when config.json fails */ }
      // Relative URLs resolve under <prefix>/_gateway/login/ whatever the page URL looks like.
      const base = `<base href="${escapeHtml(`${loginPath}/`)}">`;
      page = /<head[^>]*>/i.test(page) ? page.replace(/<head[^>]*>/i, (m) => `${m}${base}`) : base + page;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'none'; script-src 'self'; connect-src ${connect}; style-src 'unsafe-inline'; img-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`,
      });
      return res.end(head ? undefined : page);
    }
    // Static files: an exact allow-list of names, no decoding, no sub-folders.
    const type = Object.prototype.hasOwnProperty.call(LOGIN_FILES, rel) ? LOGIN_FILES[rel] : null;
    if (!type) return json(res, 404, { error: 'not_found' });
    let data;
    try { data = fs.readFileSync(path.join(webRoot, rel)); } catch { return json(res, 404, { error: 'not_found' }); }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    res.end(head ? undefined : data);
  }

  return { handle, forward, handleReserved, authenticate, rewriteLocation, get inflight() { return inflight; } };
}
