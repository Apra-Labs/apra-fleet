// Google sign-in end to end, entirely offline: the gateway runs in-process with the REAL google preset
// (issuer https://accounts.google.com) against a FAKE Google (helpers/fake-oidc.mjs: its token endpoint
// requires the client secret and checks the PKCE verifier), in front of the FAKE supervisor, over the
// listen transport and over the FAKE Azure Relay. The REAL sign-in page script (web/login.js) runs in
// helpers/login-browser.mjs, so the browser side of the flow is the shipped code.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { createGateway } from '../src/gateway.mjs';
import { startFakeSupervisor } from './helpers/fake-supervisor.mjs';
import { startFakeRelay } from './helpers/fake-azure-relay.mjs';
import { startFakeOidc, TEST_GOOGLE_CLIENT_ID, TEST_GOOGLE_CLIENT_SECRET, GOOGLE, GOOGLE_USERS } from './helpers/fake-oidc.mjs';
import { createBrowser } from './helpers/login-browser.mjs';
import { mkTmp, rmTmp, freePort, sleep } from './helpers/common.mjs';

const SECRET = TEST_GOOGLE_CLIENT_SECRET;
const COOKIE = 'fleet_gateway_session';
const decode = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

const ROLE_ASSIGNMENTS = {
  admin: ['ada.admin@example.com'],
  operator: ['otto.operator@example.com'], // the provider sends Otto.Operator@Example.com
  viewer: ['VERA.Viewer@example.org'],
};

function writeSecret(dir, value = SECRET, mode = 0o600) {
  const f = path.join(dir, 'client-secret');
  fs.writeFileSync(f, `${value}\n`, { mode });
  fs.chmodSync(f, mode);
  return f;
}

/** Starts an in-process gateway with the google preset; returns helpers for the tests. */
async function startGoogleGateway({ tmp, transport, identity = {}, publicOrigin, prefix = '' }) {
  const fake = await startFakeOidc({ mode: 'google' });
  const sup = await startFakeSupervisor({ jwksPath: path.join(tmp, 'keys', 'jwks.json'), issuer: 'fleet-gateway' });
  let relay = null;
  let t;
  let origin = publicOrigin;
  if (transport === 'listen') {
    const port = await freePort();
    t = { type: 'listen', port };
    origin = `http://127.0.0.1:${port}`;
  } else {
    relay = await startFakeRelay({ hyco: 'hc1' });
    origin = `http://127.0.0.1:${relay.port}`;
    t = { type: 'azure-relay', hybridConnection: 'hc1', urlOverride: relay.listenUrl, tokenMode: 'none' };
    prefix = '/hc1';
  }
  writeSecret(tmp);
  const raw = {
    supervisor: { url: sup.url },
    gateway: { keyDir: 'keys', cookieSecure: false, ...(transport === 'listen' ? (prefix ? { prefix } : {}) : { publicOrigin: origin }) },
    identity: { preset: 'google', clientId: TEST_GOOGLE_CLIENT_ID, roleAssignments: ROLE_ASSIGNMENTS, domainRoles: { 'example.com': 'viewer' }, ...identity },
    transport: t,
  };
  const config = resolveConfig(raw, { base: tmp, env: {} });
  const logs = [];
  const gw = createGateway(config, { fetchImpl: fake.fetch, log: (m) => logs.push(m), env: {} });
  await gw.start();
  if (relay) await relay.waitListener(15_000);
  const loginPath = `${prefix}/_gateway/login`;
  fake.registerRedirectUri(`${origin}${loginPath}`);
  const bodies = []; // every response body the tests saw, for the secret scan
  return {
    fake, sup, relay, gw, config, logs, origin, prefix, loginPath, bodies,
    browser: () => createBrowser({ origin, loginPath, providerFetch: fake.fetch }),
    async close() { await this.gw.stop(); await relay?.close(); await sup.close(); await fake.close(); },
  };
}

/** Runs the whole browser flow for one fake Google user. */
async function signIn(env, user, { ret = `${env.prefix}/sprints/1` } = {}) {
  const b = env.browser();
  env.fake.signInAs(user);
  const first = await b.load(`${env.loginPath}?return=${encodeURIComponent(ret)}`);
  assert.equal(first.how, 'assign', `the page redirects to Google (${first.status})`);
  const callback = await b.authorize(first.navigatedTo);
  const second = await b.load(callback);
  return { b, first, second, authorizeUrl: new URL(first.navigatedTo) };
}

async function whoami(env, b) {
  const r = await b.get(`${env.prefix}/api/whoami`);
  const text = await r.text();
  env.bodies.push(text);
  return { status: r.status, body: r.status === 200 ? JSON.parse(text) : text };
}

for (const transport of ['listen', 'azure-relay']) {
  describe(`google sign-in over the ${transport} transport (offline: fake Google, fake supervisor${transport === 'listen' ? '' : ', fake relay'})`, () => {
    let tmp, env;
    before(async () => {
      tmp = mkTmp('fleet-gateway-google-');
      env = await startGoogleGateway({ tmp, transport });
    });
    after(async () => { await env?.close(); await sleep(100); rmTmp(tmp); });

    test('the served sign-in config asks for a server-side exchange and holds no secret and no token endpoint', async () => {
      const r = await fetch(`${env.origin}${env.loginPath}/config.json`);
      const text = await r.text();
      env.bodies.push(text);
      const cfg = JSON.parse(text);
      assert.deepEqual(cfg, {
        mode: 'oidc', exchange: 'server', clientId: TEST_GOOGLE_CLIENT_ID, scopes: 'openid email profile', loginToken: 'id',
        authorizationEndpoint: GOOGLE.authorize, prefix: env.prefix, loginPath: env.loginPath, sessionPath: `${env.prefix}/_gateway/session`,
        defaultReturn: `${env.prefix}/`, redirectUri: `${env.origin}${env.loginPath}`, exchangePath: `${env.prefix}/_gateway/exchange`,
      });
      const page = await fetch(`${env.origin}${env.loginPath}`);
      const html = await page.text();
      env.bodies.push(html);
      assert.match(page.headers.get('content-security-policy'), /connect-src 'self';/, 'the page may talk to the gateway only');
    });

    test('admin: the browser never sees a token; the gateway redeems the code with the secret and PKCE verifier', async () => {
      const before = env.fake.log.length;
      const { b, second, authorizeUrl } = await signIn(env, 'admin');
      assert.equal(second.how, 'replace', second.status);
      assert.equal(second.navigatedTo, `${env.origin}${env.prefix}/sprints/1`);
      // Authorization request: code + PKCE S256 + state + nonce, the registered redirect URI, no secret.
      const q = Object.fromEntries(authorizeUrl.searchParams);
      assert.equal(`${authorizeUrl.origin}${authorizeUrl.pathname}`, GOOGLE.authorize);
      assert.deepEqual(Object.keys(q).sort(), ['client_id', 'code_challenge', 'code_challenge_method', 'nonce', 'redirect_uri', 'response_mode', 'response_type', 'scope', 'state']);
      assert.equal(q.code_challenge_method, 'S256');
      assert.equal(q.redirect_uri, `${env.origin}${env.loginPath}`);
      // The page talked only to the gateway (config.json, then the exchange); never to Google's token endpoint.
      assert.ok(b.requests.every((x) => x.sameOrigin), JSON.stringify(b.requests.map((x) => x.url)));
      const ex = b.requests.find((x) => x.url.endsWith('/_gateway/exchange'));
      assert.equal(ex.method, 'POST');
      assert.deepEqual(Object.keys(JSON.parse(ex.body)).sort(), ['code', 'codeVerifier', 'nonce']);
      assert.ok(!b.requests.some((x) => (x.body || '').includes(SECRET)));
      // The token request reached Google from the gateway, with the secret and the verifier.
      const tokenReqs = env.fake.log.slice(before).filter((x) => x.host === 'oauth2.googleapis.com');
      assert.equal(tokenReqs.length, 1);
      assert.equal(tokenReqs[0].body.client_secret, SECRET);
      assert.equal(tokenReqs[0].body.code_verifier, JSON.parse(ex.body).codeVerifier);
      assert.equal(tokenReqs[0].body.redirect_uri, `${env.origin}${env.loginPath}`);
      // Session cookie set; the supervisor sees the Google user with admin (and the example.com domain role).
      assert.ok(b.cookies.has(COOKIE));
      const w = await whoami(env, b);
      assert.equal(w.status, 200);
      assert.equal(w.body.claims.sub, GOOGLE_USERS.admin.sub);
      assert.equal(w.body.claims.email, 'ada.admin@example.com');
      assert.deepEqual(w.body.claims.roles, ['viewer', 'admin']);
      const session = decode(b.cookies.get(COOKIE));
      assert.ok(!JSON.stringify(session).includes(SECRET));
      assert.ok(session.exp - Math.floor(Date.now() / 1000) <= 3600, 'the session ends with the Google ID token');
    });

    test('role assignment: case-insensitive email, domain default role, no match -> no access', async () => {
      const op = await signIn(env, 'operator');
      assert.equal(op.second.how, 'replace', op.second.status);
      assert.deepEqual((await whoami(env, op.b)).body.claims.roles, ['viewer', 'operator'], 'Otto.Operator@Example.com matches otto.operator@example.com');
      const vw = await signIn(env, 'viewer');
      assert.deepEqual((await whoami(env, vw.b)).body.claims.roles, ['viewer'], 'VERA.Viewer@example.org, no hosted domain');
      const dom = await signIn(env, 'domainOnly');
      assert.deepEqual((await whoami(env, dom.b)).body.claims.roles, ['viewer'], 'not listed, but hd example.com has the domain role');
      const no = await signIn(env, 'nobody');
      assert.equal(no.second.navigatedTo, null);
      assert.equal(no.second.error, true);
      assert.match(no.second.status, /nora\.nobody@example\.net has no access to the fleet supervisor/);
      assert.deepEqual(no.second.buttons, ['Use another account']);
      assert.ok(!no.b.cookies.has(COOKIE), 'no session for a user without a role');
      assert.equal((await whoami(env, no.b)).status, 401);
    });

    test('email_verified false is refused, loudly, with no session', async () => {
      const r = await signIn(env, 'unverified');
      assert.equal(r.second.navigatedTo, null);
      assert.match(r.second.status, /no verified email address/);
      assert.ok(!r.b.cookies.has(COOKIE));
      assert.ok(env.logs.some((l) => l.includes('sign-in refused (email_not_verified)')));
    });

    test('the bare issuer spelling accounts.google.com is accepted; any other issuer is refused', async () => {
      env.fake.overrideClaims({ iss: 'accounts.google.com' });
      try {
        const ok = await signIn(env, 'admin');
        assert.equal(ok.second.how, 'replace', ok.second.status);
      } finally { env.fake.overrideClaims({}); }
      env.fake.overrideClaims({ iss: 'https://evil.example.test' });
      try {
        const bad = await signIn(env, 'admin');
        assert.equal(bad.second.navigatedTo, null);
        assert.match(bad.second.status, /invalid_id_token/);
      } finally { env.fake.overrideClaims({}); }
    });

    test('the exchange route: same-origin JSON only, bounded shapes, single-use codes, PKCE and nonce enforced', async () => {
      const url = `${env.origin}${env.prefix}/_gateway/exchange`;
      const good = { code: '4/x', codeVerifier: 'v'.repeat(43), nonce: 'n'.repeat(22) };
      const post = async (body, headers = {}) => {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', origin: env.origin, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
        const text = await r.text();
        env.bodies.push(text);
        return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
      };
      assert.equal((await fetch(url)).status, 405);
      // Sessions come only from the exchange: the token-posting route of the browser-side flow is not there.
      const session = await fetch(`${env.origin}${env.prefix}/_gateway/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: env.origin }, body: '{}' });
      assert.equal(session.status, 404);
      assert.equal((await post(good, { origin: 'https://evil.example.test' })).status, 403);
      assert.equal((await post(good, { 'content-type': 'text/plain' })).status, 415);
      for (const bad of [{}, { ...good, code: '' }, { ...good, codeVerifier: 'short' }, { ...good, nonce: 'bad nonce with spaces' }, 'not json']) {
        assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
      }
      // A real code: once with a wrong verifier (refused by Google: invalid_grant), and it is spent.
      const b = env.browser();
      env.fake.signInAs('admin');
      const first = await b.load(`${env.loginPath}`);
      const cb = new URL(await b.authorize(first.navigatedTo));
      const pending = JSON.parse(b.storage.get('fleet-gateway-sign-in'));
      const wrong = await post({ code: cb.searchParams.get('code'), codeVerifier: 'w'.repeat(43), nonce: pending.nonce });
      assert.deepEqual([wrong.status, wrong.body], [401, { error: 'exchange_failed', reason: 'invalid_grant' }]);
      const replay = await post({ code: cb.searchParams.get('code'), codeVerifier: pending.verifier, nonce: pending.nonce });
      assert.deepEqual([replay.status, replay.body.reason], [401, 'invalid_grant'], 'a code is single-use');
      // Another code, the right verifier, but a nonce from another sign-in: the ID token is refused.
      const first2 = await b.load(`${env.loginPath}`);
      const cb2 = new URL(await b.authorize(first2.navigatedTo));
      const p2 = JSON.parse(b.storage.get('fleet-gateway-sign-in'));
      const nonce = await post({ code: cb2.searchParams.get('code'), codeVerifier: p2.verifier, nonce: 'm'.repeat(22) });
      assert.deepEqual([nonce.status, nonce.body], [401, { error: 'exchange_failed', reason: 'invalid_id_token' }]);
      for (const r of [wrong, replay, nonce]) assert.equal(r.headers.get('set-cookie'), null);
    });

    test('a state mismatch is caught by the page before anything is posted', async () => {
      const b = env.browser();
      const first = await b.load(`${env.loginPath}`);
      const cb = new URL(await b.authorize(first.navigatedTo));
      cb.searchParams.set('state', 'forged-state');
      const n = b.requests.length;
      const r = await b.load(cb.href);
      assert.match(r.status, /state mismatch/);
      assert.ok(!b.requests.slice(n).some((x) => x.url.endsWith('/_gateway/exchange')));
    });

    test('Bearer: a Google ID token works for API calls with the assigned roles; an unverified one does not', async () => {
      const tok = env.fake.mintIdToken('viewer');
      const r = await fetch(`${env.origin}${env.prefix}/api/whoami`, { headers: { authorization: `Bearer ${tok}` } });
      assert.equal(r.status, 200);
      assert.deepEqual((await r.json()).claims.roles, ['viewer']);
      const bad = await fetch(`${env.origin}${env.prefix}/api/whoami`, { headers: { authorization: `Bearer ${env.fake.mintIdToken('unverified')}` } });
      assert.equal(bad.status, 401);
      const none = await fetch(`${env.origin}${env.prefix}/api/whoami`, { headers: { authorization: `Bearer ${env.fake.mintIdToken('nobody')}` } });
      assert.equal(none.status, 403);
    });

    test('the client secret never appears in the log, served files, cookies or any response body', async () => {
      for (const p of ['login', 'login/login.js', 'login/login-lib.js', 'login/config.json', 'healthz']) {
        env.bodies.push(await (await fetch(`${env.origin}${env.prefix}/_gateway/${p}`)).text());
      }
      const all = [...env.logs, ...env.bodies].join('\n');
      assert.ok(all.length > 1000);
      assert.ok(!all.includes(SECRET), 'secret found');
      assert.ok(env.logs.some((l) => l.includes('client secret from the file') && l.includes('(value not shown)')));
      assert.ok(!all.includes('ya29.'), 'Google access tokens are never passed on or logged');
      assert.equal(JSON.stringify(env.config).includes(SECRET), false, 'the resolved config holds only where the secret is');
      assert.equal(fs.readFileSync(path.join(tmp, 'keys', 'jwks.json'), 'utf8').includes(SECRET), false);
    });
  });
}

describe('google sign-in with a hosted-domain restriction', () => {
  let tmp, env;
  before(async () => {
    tmp = mkTmp('fleet-gateway-google-hd-');
    env = await startGoogleGateway({
      tmp, transport: 'listen', identity: { hostedDomain: 'example.com', roleAssignments: { admin: ['ada.admin@example.com', 'ada.admin@example.org'] }, domainRoles: undefined },
    });
  });
  after(async () => { await env?.close(); await sleep(100); rmTmp(tmp); });

  test('accounts of the domain sign in; others are refused even when their address has a role', async () => {
    const ok = await signIn(env, 'admin');
    assert.equal(ok.second.how, 'replace', ok.second.status);
    assert.deepEqual((await whoami(env, ok.b)).body.claims.roles, ['admin']);
    const other = await signIn(env, 'otherDomain'); // ada.admin@example.org, hd example.org: listed as admin
    assert.equal(other.second.navigatedTo, null);
    assert.match(other.second.status, /not in the organisation this fleet supervisor admits/);
    const consumer = await signIn(env, 'viewer'); // no hd claim at all
    assert.equal(consumer.second.navigatedTo, null);
    assert.ok(env.logs.filter((l) => l.includes('sign-in refused (hosted_domain_mismatch)')).length >= 2);
    const bearer = await fetch(`${env.origin}/api/whoami`, { headers: { authorization: `Bearer ${env.fake.mintIdToken('otherDomain')}` } });
    assert.equal(bearer.status, 401);
  });

  test('the start log says which domain is admitted', () => {
    assert.ok(env.logs.some((l) => l.includes('only accounts of example.com')));
  });
});

describe('google sign-in: a wrong client secret', () => {
  let tmp, env;
  before(async () => {
    tmp = mkTmp('fleet-gateway-google-badsecret-');
    env = await startGoogleGateway({ tmp, transport: 'listen' });
  });
  after(async () => { await env?.close(); await sleep(100); rmTmp(tmp); });

  test('Google answers invalid_client; the page says so, the log has the reason, nobody sees the secret', async () => {
    // Restart the exchange with another secret: a new gateway on the same config dir.
    await env.gw.stop();
    writeSecret(tmp, 'TEST-wrong-secret-value-0000');
    const logs = [];
    const config = resolveConfig({
      supervisor: { url: env.sup.url }, gateway: { keyDir: 'keys', cookieSecure: false },
      identity: { preset: 'google', clientId: TEST_GOOGLE_CLIENT_ID, roleAssignments: ROLE_ASSIGNMENTS },
      transport: { type: 'listen', port: Number(new URL(env.origin).port) },
    }, { base: tmp, env: {} });
    env.gw = createGateway(config, { fetchImpl: env.fake.fetch, log: (m) => logs.push(m), env: {} });
    await env.gw.start();
    const r = await signIn(env, 'admin');
    assert.equal(r.second.navigatedTo, null);
    assert.match(r.second.status, /HTTP 401: invalid_client/);
    assert.ok(logs.some((l) => l.includes('code exchange refused by the provider: HTTP 401 invalid_client')));
    assert.ok(!logs.join('\n').includes('TEST-wrong-secret-value-0000'));
  });
});
