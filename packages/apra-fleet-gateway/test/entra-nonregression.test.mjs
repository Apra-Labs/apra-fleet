// Non-regression of Microsoft Entra ID sign-in after the Google work: the entra preset must resolve to
// exactly the same identity settings, serve exactly the same sign-in config (byte for byte), keep the
// browser-side public-client flow (the page redeems the code itself, without any secret, then posts the
// access token to <prefix>/_gateway/session), map roles through gateway.roleMap, and have no
// server-side exchange route. The REAL page script runs against a FAKE Entra (helpers/fake-oidc.mjs)
// with the gateway in-process; nothing is contacted.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveConfig } from '../src/config.mjs';
import { createGateway } from '../src/gateway.mjs';
import { startFakeSupervisor } from './helpers/fake-supervisor.mjs';
import { startFakeOidc, ENTRA } from './helpers/fake-oidc.mjs';
import { createBrowser } from './helpers/login-browser.mjs';
import { mkTmp, rmTmp, freePort, sleep } from './helpers/common.mjs';

const ISSUER = `https://login.microsoftonline.com/${ENTRA.tenantId}/v2.0`;
const AUTHORIZE = `https://login.microsoftonline.com/${ENTRA.tenantId}/oauth2/v2.0/authorize`;
const TOKEN = `https://login.microsoftonline.com/${ENTRA.tenantId}/oauth2/v2.0/token`;
const SCOPES = `openid profile api://${ENTRA.apiAppId}/access_as_user`;
const RAW_IDENTITY = { preset: 'entra', tenantId: ENTRA.tenantId, apiAppId: ENTRA.apiAppId, clientId: ENTRA.clientId };

test('entra: the resolved identity settings are exactly what they were (no new keys)', () => {
  const cfg = resolveConfig({ identity: RAW_IDENTITY, transport: { type: 'listen' } }, { base: process.cwd(), env: {} });
  assert.deepEqual(cfg.identity, {
    issuer: ISSUER, audience: ENTRA.apiAppId, audienceClaim: 'aud', userIdClaim: ['oid'], rolesClaim: 'roles', nameClaim: ['name'],
    emailClaim: ['preferred_username', 'email'], algorithms: ['RS256'], clientId: ENTRA.clientId, scopes: SCOPES, loginToken: 'access',
    prompt: 'select_account', preset: 'entra', loginMode: 'oidc',
  });
  assert.deepEqual([...cfg.gateway.roleMap], [['fleet.admin', 'admin'], ['fleet.operator', 'operator'], ['fleet.viewer', 'viewer']]);
});

describe('entra: served sign-in config and browser flow (offline: fake Entra, fake supervisor)', () => {
  let tmp, fake, sup, gw, origin, logs;
  const loginPath = '/_gateway/login';

  before(async () => {
    tmp = mkTmp('fleet-gateway-entra-nonreg-');
    fake = await startFakeOidc({ mode: 'entra' });
    sup = await startFakeSupervisor({ jwksPath: path.join(tmp, 'keys', 'jwks.json'), issuer: 'fleet-gateway' });
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    fake.registerRedirectUri(`${origin}${loginPath}`);
    const config = resolveConfig({
      supervisor: { url: sup.url },
      gateway: { keyDir: 'keys', cookieSecure: false, roleMap: { 'fleet.admin': 'admin', 'fleet.operator': 'operator', 'fleet.viewer': 'viewer' } },
      identity: RAW_IDENTITY,
      transport: { type: 'listen', port },
    }, { base: tmp, env: {} });
    logs = [];
    gw = createGateway(config, { fetchImpl: fake.fetch, log: (m) => logs.push(m), env: {} });
    await gw.start();
  });
  after(async () => { await gw?.stop(); await sup?.close(); await fake?.close(); await sleep(100); rmTmp(tmp); });

  test('config.json is byte for byte the Entra config served before (no exchange, no exchangePath)', async () => {
    const text = await (await fetch(`${origin}${loginPath}/config.json`)).text();
    assert.equal(text, JSON.stringify({
      mode: 'oidc', clientId: ENTRA.clientId, scopes: SCOPES, loginToken: 'access', authorizationEndpoint: AUTHORIZE, tokenEndpoint: TOKEN,
      prompt: 'select_account', prefix: '', loginPath, sessionPath: '/_gateway/session', defaultReturn: '/', redirectUri: `${origin}${loginPath}`,
    }));
    const page = await fetch(`${origin}${loginPath}`);
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self' https:\/\/login\.microsoftonline\.com;/);
  });

  test('the browser redeems the code itself (public client, no secret) and posts the access token to /_gateway/session', async () => {
    const b = createBrowser({ origin, loginPath, providerFetch: fake.fetch });
    fake.signInAs('admin');
    const first = await b.load(`${loginPath}?return=${encodeURIComponent('/sprints/1')}`);
    assert.equal(first.how, 'assign');
    const az = new URL(first.navigatedTo);
    assert.equal(`${az.origin}${az.pathname}`, AUTHORIZE);
    assert.deepEqual(Object.fromEntries([...az.searchParams].filter(([k]) => !['state', 'nonce', 'code_challenge'].includes(k))), {
      client_id: ENTRA.clientId, response_type: 'code', redirect_uri: `${origin}${loginPath}`, scope: SCOPES,
      code_challenge_method: 'S256', response_mode: 'query', prompt: 'select_account',
    });
    const second = await b.load(await b.authorize(first.navigatedTo));
    assert.equal(second.how, 'replace', second.status);
    assert.equal(second.navigatedTo, `${origin}/sprints/1`);
    // Exactly: config.json (same origin), the token endpoint (cross-origin, from the browser), the session.
    assert.deepEqual(b.requests.map((r) => [r.method, r.url.split('?')[0]]), [
      ['GET', `${origin}${loginPath}/config.json`],
      ['GET', `${origin}${loginPath}/config.json`],
      ['POST', TOKEN],
      ['POST', `${origin}/_gateway/session`],
    ]);
    const tokenReq = b.requests[2];
    assert.deepEqual(Object.keys(Object.fromEntries(new URLSearchParams(tokenReq.body))).sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri']);
    assert.equal(new URLSearchParams(tokenReq.body).get('client_secret'), null);
    assert.match(b.requests[3].headers.authorization, /^Bearer ey/);
    // No request went to the token endpoint from the gateway.
    assert.ok(fake.log.filter((x) => x.path.endsWith('/token')).every((x) => x.headers.origin === origin), 'token requests came from the page');
    const w = await b.get('/api/whoami');
    assert.equal(w.status, 200);
    const claims = (await w.json()).claims;
    assert.equal(claims.sub, 'oid-admin');
    assert.deepEqual(claims.roles, ['admin'], 'roles through gateway.roleMap');
  });

  test('a user without a mapped role gets the same No access answer as before', async () => {
    const b = createBrowser({ origin, loginPath, providerFetch: fake.fetch });
    fake.signInAs('nobody');
    const first = await b.load(loginPath);
    const second = await b.load(await b.authorize(first.navigatedTo));
    assert.equal(second.navigatedTo, null);
    assert.match(second.status, /nora@example\.com has no access to the fleet supervisor/);
    assert.deepEqual(second.buttons, ['Use another account']);
  });

  test('there is no server-side exchange route with entra (404, as before)', async () => {
    const r = await fetch(`${origin}/_gateway/exchange`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: '{}' });
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), { error: 'not_found' });
    assert.ok(!logs.some((l) => /client secret|roleAssignments/.test(l)), 'no Google start lines');
  });
});
