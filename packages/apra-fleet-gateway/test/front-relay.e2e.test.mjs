// End-to-end tests of the gateway's front, entirely offline: a real gateway child process
// (`fleet-gateway run`, azure-relay transport) listens on the FAKE relay in helpers/fake-azure-relay.mjs
// and forwards to a FAKE supervisor (helpers/fake-supervisor.mjs) that verifies every
// X-Fleet-Identity assertion against the gateway's jwks.json. Users sign in with the dev identity
// provider (helpers/dev-idp.mjs). Keys are generated at run time in a temp folder.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { startFakeRelay } from './helpers/fake-azure-relay.mjs';
import { startFakeSupervisor } from './helpers/fake-supervisor.mjs';
import { startDevIdp, DEV_ROLE_MAP, DEV_AUDIENCE } from './helpers/dev-idp.mjs';
import { spawnGateway, writeConfig, mkTmp, rmTmp, sleep, waitFor, rawRequest } from './helpers/common.mjs';

const HYCO = 'hc1';
const PREFIX = `/${HYCO}`;
const ISSUER = 'fleet-gateway';
const AUDIENCE = 'fleet-supervisor';
const SESSION_AUDIENCE = 'fleet-gateway-session';
const COOKIE = 'fleet_gateway_session';
const EVIL = 'https://evil.example.test';

const decode = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
const decodeHeader = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[0], 'base64url').toString());
const b64u = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
function signEs256(privateKey, header, claims) {
  const h = b64u({ alg: 'ES256', typ: 'JWT', ...header });
  const p = b64u(claims);
  const s = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${h}.${p}.${s}`;
}

describe('gateway front e2e over the azure-relay transport (offline: fake relay, fake supervisor, dev provider)', () => {
  let tmp, keyDir, idp, fake, sup, gw, configFile, publicOrigin;
  const tokens = {};
  const sessions = {}; // user -> "fleet_gateway_session=<jwt>"

  const call = (p, init = {}) => fetch(`${fake.httpBase}${p}`, { redirect: 'manual', ...init });
  const withCookie = (user, extra = {}) => ({ cookie: sessions[user], ...extra });
  const jwksNow = () => JSON.parse(fs.readFileSync(path.join(keyDir, 'jwks.json'), 'utf8'));
  const startGateway = (name) => spawnGateway(['run', '--config', configFile], { name });

  before(async () => {
    tmp = mkTmp('fleet-gateway-front-e2e-');
    keyDir = path.join(tmp, 'keys');
    idp = await startDevIdp();
    for (const u of ['alice', 'bob', 'carol', 'eve']) tokens[u] = idp.mint(u).access_token;
    sup = await startFakeSupervisor({ jwksPath: path.join(keyDir, 'jwks.json'), issuer: ISSUER });
    fake = await startFakeRelay({ hyco: HYCO });
    publicOrigin = `http://127.0.0.1:${fake.port}`;
    configFile = writeConfig(tmp, {
      supervisor: { url: sup.url },
      gateway: { keyDir: 'keys', publicOrigin, cookieSecure: false, roleMap: DEV_ROLE_MAP },
      identity: { preset: 'dev', issuer: idp.issuer, audience: DEV_AUDIENCE },
      transport: { type: 'azure-relay', hybridConnection: HYCO, urlOverride: fake.listenUrl, tokenMode: 'none' },
    });
    gw = startGateway('gateway');
    await fake.waitListener(15_000);
  });

  after(async () => {
    await gw?.stop();
    await fake?.close();
    await sup?.close();
    await idp?.close();
    await sleep(200);
    rmTmp(tmp);
  });

  test('1. key pair: private key on disk (0600 where supported), public jwks.json with kid, path logged, key never logged', async () => {
    await waitFor(() => gw.text().includes('jwks.json'), { what: 'startup log' });
    const jwks = jwksNow();
    assert.equal(jwks.keys.length, 1);
    const k = jwks.keys[0];
    assert.deepEqual([k.kty, k.crv, k.alg, k.use], ['EC', 'P-256', 'ES256', 'sig']);
    assert.ok(k.kid && k.x && k.y);
    assert.equal(k.d, undefined, 'jwks.json must not contain the private part');
    // kid is the RFC 7638 thumbprint
    assert.equal(k.kid, crypto.createHash('sha256').update(JSON.stringify({ crv: k.crv, kty: k.kty, x: k.x, y: k.y })).digest('base64url'));
    const pemPath = path.join(keyDir, 'gateway-private.pem');
    assert.ok(fs.existsSync(pemPath));
    if (process.platform !== 'win32') assert.equal(fs.statSync(pemPath).mode & 0o777, 0o600);
    const log = gw.text();
    assert.ok(log.includes(path.join(keyDir, 'jwks.json')), 'the jwks.json path is logged');
    assert.ok(log.includes('FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS='), 'the supervisor command line is logged');
    assert.ok(!/PRIVATE KEY/.test(log), 'no PEM in the log');
    const pemBody = fs.readFileSync(pemPath, 'utf8').split('\n').filter((l) => l && !l.startsWith('-----')).join('');
    assert.ok(!log.includes(pemBody.slice(0, 40)), 'no private key material in the log');
  });

  test('2. unauthenticated page navigation -> 302 to the sign-in page with the original path as return', async () => {
    const { r, hits } = await sup.hits(() => call('/sprints/7/live?tab=x', { headers: { accept: 'text/html,application/xhtml+xml', 'sec-fetch-mode': 'navigate' } }));
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `${PREFIX}/_gateway/login?return=${encodeURIComponent(`${PREFIX}/sprints/7/live?tab=x`)}`);
    assert.equal(hits, 0);
    const root = await call('/', { headers: { accept: 'text/html' } });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), `${PREFIX}/_gateway/login?return=${encodeURIComponent(`${PREFIX}/`)}`);
  });

  test('3. unauthenticated XHR -> 401 JSON; garbage or non-Bearer Authorization -> 401; the supervisor is not contacted', async () => {
    const { r, hits } = await sup.hits(() => call('/state', { headers: { accept: 'application/json' } }));
    assert.equal(r.status, 401);
    assert.deepEqual(await r.json(), { error: 'unauthenticated' });
    assert.equal(hits, 0);
    for (const authorization of ['Bearer garbage.not.ajwt', `Basic ${tokens.alice}`]) {
      const g = await sup.hits(() => call('/state', { headers: { authorization } }));
      assert.equal(g.r.status, 401);
      assert.equal(g.hits, 0);
    }
  });

  test('4. POST /_gateway/session with a valid token sets the session cookie (HttpOnly, SameSite=Lax, Path), without the token', async () => {
    const noAuth = await call('/_gateway/session', { method: 'POST' });
    assert.equal(noAuth.status, 401);
    const bad = await call('/_gateway/session', { method: 'POST', headers: { authorization: 'Bearer nope' } });
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get('set-cookie'), null);
    assert.equal((await call('/_gateway/session')).status, 405);

    for (const user of ['alice', 'bob', 'carol']) {
      const r = await call('/_gateway/session', { method: 'POST', headers: { authorization: `Bearer ${tokens[user]}` } });
      assert.equal(r.status, 200);
      const sc = r.headers.get('set-cookie');
      assert.ok(sc, 'Set-Cookie present');
      const parts = sc.split(';').map((s) => s.trim());
      assert.match(parts[0], new RegExp(`^${COOKIE}=[\\w-]+\\.[\\w-]+\\.[\\w-]+$`));
      assert.ok(parts.includes('HttpOnly'));
      assert.ok(parts.includes('SameSite=Lax'));
      assert.ok(parts.includes(`Path=${PREFIX}/`));
      assert.ok(!parts.includes('Secure'), 'Secure is off only because cookieSecure=false in this test');
      assert.ok(!sc.includes(tokens[user]), 'the cookie must not contain the provider token');
      const jwt = parts[0].slice(COOKIE.length + 1);
      const c = decode(jwt);
      assert.equal(c.aud, SESSION_AUDIENCE);
      assert.equal(c.iss, ISSUER);
      assert.equal(c.sub, `oid-${user}`);
      assert.ok(c.exp <= decode(tokens[user]).exp, 'session ends no later than the provider token');
      assert.ok(c.exp <= Math.floor(Date.now() / 1000) + 8 * 3600 + 5);
      assert.equal(decodeHeader(jwt).alg, 'ES256');
      const body = await r.json();
      assert.equal(body.ok, true);
      assert.ok(!JSON.stringify(body).includes(tokens[user]));
      sessions[user] = parts[0];
    }
    assert.deepEqual(decode(sessions.alice.slice(COOKIE.length + 1)).roles, ['viewer', 'admin']);
    assert.deepEqual(decode(sessions.carol.slice(COOKIE.length + 1)).roles, ['operator']);
    assert.match(gw.text(), /sign-in: sub="oid-alice" roles=viewer,admin/);
  });

  test('5. cookie-authenticated GET reaches the supervisor with a valid assertion and X-Forwarded-Prefix', async () => {
    const r = await call('/api/whoami?x=1', { headers: withCookie('alice') });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), null, 'upstream CORS headers are dropped');
    const b = await r.json();
    const rec = sup.requests.at(-1);
    assert.equal(rec.error, null);
    assert.equal(b.url, '/api/whoami?x=1', 'the hybrid connection name is stripped from the path');
    assert.equal(b.claims.iss, ISSUER);
    assert.equal(b.claims.aud, AUDIENCE);
    assert.equal(b.claims.sub, 'oid-alice');
    assert.equal(b.claims.name, 'Alice Admin');
    assert.equal(b.claims.email, 'alice@example.test');
    assert.deepEqual(b.claims.roles, ['viewer', 'admin']);
    assert.equal(b.claims.exp - b.claims.iat, 60);
    assert.ok(typeof b.claims.jti === 'string' && b.claims.jti.length >= 16);
    assert.equal(b.header.alg, 'ES256');
    assert.equal(b.header.kid, jwksNow().keys[0].kid);
    assert.equal(b.headers['x-forwarded-prefix'], PREFIX);
    assert.equal(b.headers.host, `127.0.0.1:${sup.port}`);
    assert.equal(b.headers.cookie, undefined, 'the gateway session cookie is not forwarded');

    await call('/api/whoami', { headers: withCookie('alice') });
    assert.notEqual(sup.requests.at(-1).claims.jti, rec.claims.jti, 'a fresh assertion per request');

    const bob = await (await call('/api/whoami', { headers: withCookie('bob') })).json();
    assert.deepEqual(bob.claims.roles, ['viewer']);
  });

  test('6. spoofed X-Fleet-*, X-Forwarded-*, Authorization, Origin and Sec-Fetch-* never reach the supervisor', async () => {
    const spoof = {
      'x-fleet-identity': 'forged.assertion.value', 'X-Fleet-User': 'mallory', 'x-fleet-roles': 'admin',
      'x-forwarded-prefix': '/evil', 'x-forwarded-for': '203.0.113.9', forwarded: 'for=203.0.113.9', 'x-relay-user-id': 'mallory',
      'sec-fetch-site': 'same-origin', origin: publicOrigin,
    };
    for (const auth of [{ cookie: `${sessions.bob}; theme=dark` }, { authorization: `Bearer ${tokens.bob}` }]) {
      const b = await (await call('/api/whoami', { headers: { ...spoof, ...auth } })).json();
      assert.equal(b.claims.sub, 'oid-bob');
      assert.deepEqual(b.claims.roles, ['viewer']);
      assert.notEqual(b.headers['x-fleet-identity'], 'forged.assertion.value');
      for (const h of ['x-fleet-user', 'x-fleet-roles', 'x-forwarded-for', 'forwarded', 'x-relay-user-id', 'authorization', 'origin', 'sec-fetch-site', 'sec-fetch-mode']) {
        assert.equal(b.headers[h], undefined, `${h} must not reach the supervisor`);
      }
      assert.equal(b.headers['x-forwarded-prefix'], PREFIX);
      assert.ok(!JSON.stringify(b.headers).includes(tokens.bob), 'no provider token upstream');
      if (auth.cookie) assert.equal(b.headers.cookie, 'theme=dark', 'other cookies pass, the session cookie does not');
    }
    // An Authorization header is authoritative: an invalid one does not fall back to a valid cookie.
    const { r, hits } = await sup.hits(() => call('/api/whoami', { headers: { authorization: 'Bearer junk', cookie: sessions.alice } }));
    assert.equal(r.status, 401);
    assert.equal(hits, 0);
  });

  test('7. a user with no mapped role gets 403 (session and requests) and the supervisor is not contacted', async () => {
    const s = await call('/_gateway/session', { method: 'POST', headers: { authorization: `Bearer ${tokens.eve}` } });
    assert.equal(s.status, 403);
    assert.equal(s.headers.get('set-cookie'), null);
    assert.equal((await s.json()).error, 'no_access');
    const x = await sup.hits(() => call('/api/whoami', { headers: { authorization: `Bearer ${tokens.eve}` } }));
    assert.equal(x.r.status, 403);
    assert.equal(x.hits, 0);
    const nav = await sup.hits(() => call('/', { headers: { authorization: `Bearer ${tokens.eve}`, accept: 'text/html' } }));
    assert.equal(nav.r.status, 403);
    assert.match(nav.r.headers.get('content-type'), /text\/html/);
    const page = await nav.r.text();
    assert.match(page, /no access/i);
    assert.ok(page.includes(`action="${PREFIX}/_gateway/logout"`));
    assert.equal(nav.hits, 0);
  });

  test('8. local-only routes are refused with 403 before forwarding (any case, encoding or slashes)', async () => {
    for (const p of ['/api/dolt-push-mutex/x', '/api/child-id-allocator', '/API/Child-Id-Allocator/next', '/api/dolt%2Dpush-mutex/x',
      '//api//dolt-push-mutex/x', '/api/dolt%252Dpush-mutex/x', '/api/child-id-allocator/p1/allocate']) {
      const { r, hits } = await sup.hits(() => call(p, { method: 'POST', headers: withCookie('alice', { origin: publicOrigin, 'content-type': 'application/json' }), body: '{}' }));
      assert.equal(r.status, 403, p);
      assert.deepEqual(await r.json(), { error: 'forbidden', reason: 'local_only' });
      assert.equal(hits, 0, `${p} must not reach the supervisor`);
    }
    // Even unauthenticated: refused before anything else.
    assert.equal((await call('/api/dolt-push-mutex')).status, 403);
  });

  test('9. Accept: text/event-stream -> 204 at once over the relay (sse: refuse204); the supervisor is not contacted', async () => {
    const { r, hits } = await sup.hits(() => call('/events', { headers: withCookie('alice', { accept: 'text/event-stream' }) }));
    assert.equal(r.status, 204);
    assert.equal(hits, 0);
    const anon = await call('/events', { headers: { accept: 'text/event-stream' } });
    assert.equal(anon.status, 401, 'still authenticated first');
  });

  test('10. cookie-authenticated mutating requests: foreign or missing Origin -> 403; same origin -> forwarded with application/json', async () => {
    for (const h of [{ origin: EVIL }, { origin: 'null' }, {}, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }]) {
      const { r, hits } = await sup.hits(() => call('/api/sprints', { method: 'POST', headers: withCookie('alice', { 'content-type': 'application/json', ...h }), body: '{"a":1}' }));
      assert.equal(r.status, 403, JSON.stringify(h));
      assert.equal(hits, 0);
    }
    const del = await sup.hits(() => call('/api/sprints/1', { method: 'DELETE', headers: withCookie('alice', { origin: EVIL }) }));
    assert.equal(del.r.status, 403);
    assert.equal(del.hits, 0);

    let b = await (await call('/api/sprints', { method: 'POST', headers: withCookie('alice', { origin: publicOrigin, 'content-type': 'application/json' }), body: '{"a":1}' })).json();
    assert.equal(b.method, 'POST');
    assert.equal(b.headers['content-type'], 'application/json');
    assert.equal(b.body, '{"a":1}');
    b = await (await call('/api/sprints/1/stop', { method: 'POST', headers: withCookie('alice', { 'sec-fetch-site': 'same-origin' }) })).json();
    assert.equal(b.headers['content-type'], 'application/json', 'empty body: application/json added');
    assert.equal(b.headers['content-length'], '0');
    b = await (await call('/api/sprints', { method: 'PUT', headers: withCookie('alice', { origin: publicOrigin }), body: new TextEncoder().encode('{"b":2}') })).json();
    assert.equal(b.headers['content-type'], 'application/json', 'untyped JSON body: application/json added');
    assert.equal(b.body, '{"b":2}');
    b = await (await call('/api/form', { method: 'POST', headers: withCookie('alice', { origin: publicOrigin, 'content-type': 'application/x-www-form-urlencoded' }), body: 'a=1&b=2' })).json();
    assert.equal(b.headers['content-type'], 'application/x-www-form-urlencoded', 'a real form body passes unchanged');
    assert.equal(b.body, 'a=1&b=2');
  });

  test('11. Bearer-authenticated POST works without Origin (the CSRF check applies to cookies only)', async () => {
    const r = await call('/api/sprints', { method: 'POST', headers: { authorization: `Bearer ${tokens.alice}`, 'content-type': 'application/json' }, body: '{"c":3}' });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.claims.sub, 'oid-alice');
    assert.equal(b.headers.authorization, undefined);
    assert.equal(b.body, '{"c":3}');
  });

  test('12. expired, tampered, foreign-key, wrong-audience and wrong-kid session cookies are treated as unauthenticated', async () => {
    const pk = crypto.createPrivateKey(fs.readFileSync(path.join(keyDir, 'gateway-private.pem'), 'utf8'));
    const kid = jwksNow().keys[0].kid;
    const now = Math.floor(Date.now() / 1000);
    const base = { iss: ISSUER, aud: SESSION_AUDIENCE, sub: 'oid-alice', name: 'Alice Admin', email: 'alice@example.test', roles: ['admin'] };
    const expired = signEs256(pk, { kid }, { ...base, iat: now - 7200, exp: now - 60 });
    const [h, p, s] = sessions.bob.slice(COOKIE.length + 1).split('.');
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...claims, roles: ['admin'] })).toString('base64url')}.${s}`;
    const flipped = `${h}.${p}.${s.slice(0, -2)}${s.at(-2) === 'A' ? 'B' : 'A'}${s.at(-1)}`;
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    const foreign = signEs256(other, { kid }, { ...base, iat: now, exp: now + 3600 });
    const wrongAud = signEs256(pk, { kid }, { ...base, aud: AUDIENCE, iat: now, exp: now + 3600 });
    const wrongKid = signEs256(pk, { kid: 'other' }, { ...base, iat: now, exp: now + 3600 });
    const noneAlg = `${b64u({ alg: 'none', kid })}.${b64u({ ...base, iat: now, exp: now + 3600 })}.`;
    for (const [label, jwt] of Object.entries({ expired, tampered, flipped, foreign, wrongAud, wrongKid, noneAlg })) {
      const { r, hits } = await sup.hits(() => call('/api/whoami', { headers: { cookie: `${COOKIE}=${jwt}` } }));
      assert.equal(r.status, 401, label);
      assert.equal(hits, 0, label);
      const nav = await call('/api/whoami', { headers: { cookie: `${COOKIE}=${jwt}`, accept: 'text/html' } });
      assert.equal(nav.status, 302, label);
    }
    // An assertion-shaped token (audience fleet-supervisor) is never accepted as a session either.
    const assertionLike = signEs256(pk, { kid }, { ...base, aud: AUDIENCE, iat: now, exp: now + 60 });
    assert.equal((await call('/api/whoami', { headers: { cookie: `${COOKIE}=${assertionLike}` } })).status, 401);
  });

  test('13. expired, foreign-signed and wrong-audience provider tokens are refused', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = idp.mint('alice', { iat: now - 7200, nbf: now - 7200, exp: now - 120 }).access_token;
    const wrongAud = idp.mint('alice', { aud: 'someone-else' }).access_token;
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const [h, p] = tokens.alice.split('.');
    const forged = `${h}.${p}.${crypto.sign('sha256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
    for (const [label, t] of Object.entries({ expired, wrongAud, forged })) {
      const s = await call('/_gateway/session', { method: 'POST', headers: { authorization: `Bearer ${t}` } });
      assert.equal(s.status, 401, label);
      const { r, hits } = await sup.hits(() => call('/api/whoami', { headers: { authorization: `Bearer ${t}` } }));
      assert.equal(r.status, 401, label);
      assert.equal(hits, 0, label);
    }
  });

  test('14. Location headers are prefixed unless the supervisor already did; the session cookie cannot be overwritten upstream', async () => {
    let r = await call('/redirect', { headers: withCookie('alice') });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `${PREFIX}/sprints/1/live`);
    r = await call('/redirect-prefixed', { headers: withCookie('alice') });
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), `${PREFIX}/already`);
    r = await call('/redirect-abs', { headers: withCookie('alice') });
    assert.equal(r.headers.get('location'), 'https://elsewhere.example.test/x');
    const page = await call('/page', { headers: withCookie('alice', { accept: 'text/html' }) });
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes(`href="${PREFIX}/sprints/1/live"`));
    const sc = await call('/set-cookie', { headers: withCookie('alice') });
    const cookies = sc.headers.getSetCookie();
    assert.ok(!cookies.some((c) => c.startsWith(`${COOKIE}=`)), 'the supervisor cannot set the gateway session cookie');
    assert.ok(cookies.some((c) => c.startsWith('theme=')), 'other cookies pass');
  });

  test('15. sign-in page, config and scripts: content types, headers, and no path traversal', async () => {
    const page = await call('/_gateway/login?return=%2Fhc1%2Fsprints');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/);
    assert.ok(csp.includes(`connect-src 'self' ${idp.issuer}`), csp);
    const html = await page.text();
    assert.ok(html.includes(`<base href="${PREFIX}/_gateway/login/">`));
    assert.ok(html.includes('src="./login.js"'));
    assert.equal((await call('/_gateway/login/')).status, 200);
    for (const f of ['login.js', 'login-lib.js']) {
      const js = await call(`/_gateway/login/${f}`);
      assert.equal(js.status, 200, f);
      assert.match(js.headers.get('content-type'), /^text\/javascript/);
      assert.equal(js.headers.get('x-content-type-options'), 'nosniff');
      assert.ok((await js.text()).length > 100);
    }
    const cfgR = await call('/_gateway/login/config.json');
    assert.match(cfgR.headers.get('content-type'), /^application\/json/);
    const cfg = await cfgR.json();
    assert.equal(cfg.mode, 'dev');
    assert.equal(cfg.prefix, PREFIX);
    assert.equal(cfg.sessionPath, `${PREFIX}/_gateway/session`);
    assert.equal(cfg.redirectUri, `${publicOrigin}${PREFIX}/_gateway/login`);
    assert.equal(cfg.idpUrl, idp.issuer);
    assert.deepEqual(cfg.devUsers, ['alice', 'bob', 'carol', 'eve']);

    const before = sup.requests.length;
    for (const p of [
      `${PREFIX}/_gateway/login/../../package.json`,
      `${PREFIX}/_gateway/login/..%2f..%2f..%2fpackage.json`,
      `${PREFIX}/_gateway/login/%2e%2e/%2e%2e/%2e%2e/package.json`,
      `${PREFIX}/_gateway/login/..%5c..%5c..%5cpackage.json`,
      `${PREFIX}/_gateway/login/login.js/../../../../package.json`,
      `${PREFIX}/_gateway/login/login.html`,
      `${PREFIX}/_gateway/login/sub/login.js`,
      `${PREFIX}/_gateway/login/LOGIN.JS`,
      `${PREFIX}/_gateway/login/login.js%00.png`,
      `${PREFIX}/_gateway/login/nope.js`,
      `${PREFIX}/_gateway/nope`,
      `${PREFIX}/_gateway`,
    ]) {
      const r = await rawRequest(fake.port, p);
      assert.ok(!r.body.includes('"dependencies"'), `${p} must not serve package.json`);
      assert.notEqual(r.status, 200, p);
    }
    assert.equal(sup.requests.length, before, 'traversal attempts never reach the supervisor');
    assert.equal((await call('/_gateway/login', { method: 'POST' })).status, 405);
  });

  test('16. OPTIONS is answered by the gateway with no CORS grant and never forwarded', async () => {
    const { r, hits } = await sup.hits(() => call('/api/sprints', { method: 'OPTIONS', headers: { origin: EVIL, 'access-control-request-method': 'POST' } }));
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    assert.equal(hits, 0);
  });

  test('17. logout clears the cookie; health answers anonymously; sender sockets are refused and a reset of the refused socket does not crash the gateway', async () => {
    const cross = await call('/_gateway/logout', { method: 'POST', headers: withCookie('alice', { origin: EVIL }) });
    assert.equal(cross.status, 403);
    const r = await call('/_gateway/logout', { method: 'POST', headers: withCookie('alice', { origin: publicOrigin }) });
    assert.equal(r.status, 200);
    const sc = r.headers.get('set-cookie');
    assert.match(sc, new RegExp(`^${COOKIE}=;`));
    assert.match(sc, /Max-Age=0/);
    assert.match(sc, new RegExp(`Path=${PREFIX}/`));
    const nav = await call('/_gateway/logout', { method: 'POST', headers: withCookie('alice', { origin: publicOrigin, accept: 'text/html' }) });
    assert.equal(nav.status, 303);
    assert.match(nav.headers.get('location'), new RegExp(`^${PREFIX}/_gateway/login`));

    const h = await call('/_gateway/healthz');
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true });

    for (const p of ['/_gateway/stream', '/_gateway/events', '/api/sprints']) {
      const status = await new Promise((resolve) => {
        const ws = new WebSocket(`${fake.wsBase}${p}?access_token=${tokens.alice}&sb-hc-action=connect`);
        ws.on('open', () => { ws.close(); resolve('open'); });
        ws.on('unexpected-response', (_q, res) => { res.resume(); resolve(res.statusCode); });
        ws.on('error', () => resolve('error'));
      });
      assert.equal(status, 404, p);
    }
    // Regression (crash seen live): the service resets the rejected connection a while later.
    await sleep(1200);
    assert.equal(gw.exited, false, 'the gateway must survive a reset of a rejected socket');
    assert.equal((await call('/api/whoami', { headers: withCookie('bob') })).status, 200);
  });

  test('18. the key pair persists across a restart (same kid) and existing sessions keep working', async () => {
    const kid = jwksNow().keys[0].kid;
    const pem = fs.readFileSync(path.join(keyDir, 'gateway-private.pem'));
    const firstLog = gw.text();
    await gw.stop();
    await waitFor(() => !fake.hasListener(), { what: 'listener gone' });
    gw = startGateway('gateway2');
    gw.log.unshift(firstLog);
    await fake.waitListener(15_000);
    await waitFor(() => gw.text().includes('loaded the signing key'), { what: 'restart log' });
    assert.equal(jwksNow().keys[0].kid, kid);
    assert.deepEqual(fs.readFileSync(path.join(keyDir, 'gateway-private.pem')), pem);
    assert.match(gw.text(), new RegExp(`loaded the signing key \\(kid ${kid}\\)`));
    const r = await waitFor(async () => { const x = await call('/api/whoami', { headers: withCookie('bob') }); return x.status === 200 && x; }, { what: 'request after restart' });
    assert.equal((await r.json()).header.kid, kid);
  });

  test('19. the gateway log contains no tokens, cookies or assertions', async () => {
    const log = gw.text();
    for (const t of Object.values(tokens)) assert.ok(!log.includes(t));
    for (const s of Object.values(sessions)) assert.ok(!log.includes(s.slice(COOKIE.length + 1)));
    for (const rec of sup.requests) if (rec.headers['x-fleet-identity']) assert.ok(!log.includes(rec.headers['x-fleet-identity']));
    assert.ok(!/access_token=/.test(log));
  });
});
