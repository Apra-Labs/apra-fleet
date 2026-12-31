// Integration: the gateway (listen transport, published under /fleet) in front of the REAL fleet
// supervisor server from packages/apra-fleet-se in trusted-front mode, on free loopback ports, with
// APRA_FLEET_DATA_DIR and FLEET_SE_DATA_DIR in a temp folder (the user's data and fleet server are
// never touched; no sprint is ever spawned). Users sign in with the dev identity provider.
//
// Skipped, with the reason, when the supervisor code at hand has no trusted-front support. To run it
// against another checkout of the supervisor, set FLEET_GATEWAY_SUPERVISOR_PKG to its
// packages/apra-fleet-se folder.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startDevIdp, DEV_ROLE_MAP, DEV_AUDIENCE } from './helpers/dev-idp.mjs';
import { PKG_ROOT, spawnGateway, runCli, writeConfig, mkTmp, rmTmp, sleep, waitFor, freePort } from './helpers/common.mjs';
import { spawn } from 'node:child_process';

const SE_DIR = path.resolve(process.env.FLEET_GATEWAY_SUPERVISOR_PKG || path.join(PKG_ROOT, '..', 'apra-fleet-se'));

async function missingSupport() {
  const f = path.join(SE_DIR, 'src', 'supervisor', 'auth.mjs');
  if (!fs.existsSync(f)) return `the supervisor at ${SE_DIR} has no trusted-front support yet (src/supervisor/auth.mjs is missing)`;
  try {
    const m = await import(pathToFileURL(f).href);
    if (!Array.isArray(m.AUTH_MODES) || !m.AUTH_MODES.includes('trusted-front') || typeof m.createAuthenticator !== 'function') {
      return `the supervisor at ${SE_DIR} does not offer FLEET_SUPERVISOR_AUTH=trusted-front`;
    }
  } catch (e) {
    return `the supervisor auth module at ${f} could not be loaded: ${e.message}`;
  }
  return null;
}
const skip = await missingSupport();
if (skip) console.log(`# supervisor integration skipped: ${skip}`);

describe('gateway in front of the real supervisor (trusted-front)', { skip: skip || false }, () => {
  let tmp, idp, sup, gw, gwPort, supPort, origin;
  const supLog = [];
  const sessions = {};
  const url = (p) => `${origin}/fleet${p}`;
  const signIn = async (user) => {
    const r = await fetch(url('/_gateway/session'), { method: 'POST', headers: { authorization: `Bearer ${idp.mint(user).access_token}` } });
    assert.equal(r.status, 200, `${user} signs in`);
    sessions[user] = r.headers.get('set-cookie').split(';')[0];
  };
  const as = (user, extra = {}) => ({ cookie: sessions[user], ...extra });
  const postJson = (user, p, body, extra = {}) => fetch(url(p), {
    method: 'POST', redirect: 'manual', headers: as(user, { origin, 'content-type': 'application/json', ...extra }), body: JSON.stringify(body),
  });

  before(async () => {
    tmp = mkTmp('fleet-gateway-real-sup-');
    const fleetData = path.join(tmp, 'fleet-data');
    const seData = path.join(tmp, 'se-data');
    fs.mkdirSync(fleetData);
    fs.mkdirSync(seData);
    idp = await startDevIdp();
    [gwPort, supPort] = await Promise.all([freePort(), freePort()]);
    origin = `http://127.0.0.1:${gwPort}`;
    const configFile = writeConfig(tmp, {
      supervisor: { url: `http://127.0.0.1:${supPort}` },
      gateway: { keyDir: 'keys', prefix: '/fleet', cookieSecure: false, roleMap: DEV_ROLE_MAP },
      identity: { preset: 'dev', issuer: idp.issuer, audience: DEV_AUDIENCE },
      transport: { type: 'listen', port: gwPort },
    });
    const keys = await runCli(['keys', '--config', configFile]);
    assert.equal(keys.code, 0, keys.out);
    const jwksPath = path.join(tmp, 'keys', 'jwks.json');

    sup = spawn(process.execPath, [path.join(PKG_ROOT, 'test', 'helpers', 'real-supervisor.mjs'), SE_DIR, String(supPort), jwksPath, 'fleet-gateway'], {
      cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, APRA_FLEET_DATA_DIR: fleetData, FLEET_SE_DATA_DIR: seData, FLEET_SUPERVISOR_TOKEN: '' },
    });
    for (const s of [sup.stdout, sup.stderr]) s.on('data', (d) => { supLog.push(String(d)); if (process.env.GATEWAY_TEST_VERBOSE) process.stdout.write(`[supervisor] ${d}`); });
    let supExited = false;
    sup.on('exit', () => { supExited = true; });
    await waitFor(() => supLog.join('').includes('READY'), { timeout: 60_000, what: `real supervisor (log: ${supLog.join('').slice(-500)})`, isAlive: () => !supExited });

    gw = spawnGateway(['run', '--config', configFile], { name: 'gateway' });
    await waitFor(() => gw.text().includes('listening on'), { what: 'gateway', isAlive: () => !gw.exited });
    for (const u of ['alice', 'bob', 'carol']) await signIn(u);
  });

  after(async () => {
    await gw?.stop();
    if (sup && sup.exitCode === null) { sup.kill(); await sleep(300); }
    await idp?.close();
    rmTmp(tmp);
  });

  test('anonymous navigation -> 302 to the sign-in page', async () => {
    const r = await fetch(url('/'), { redirect: 'manual', headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `/fleet/_gateway/login?return=${encodeURIComponent('/fleet/')}`);
  });

  test('viewer: GET the dashboard -> 200 with the signed-in line, links under the prefix', async () => {
    const r = await fetch(url('/'), { headers: as('bob', { accept: 'text/html' }) });
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(html.includes('Signed in as Bob Viewer (viewer)'), 'the supervisor shows who is signed in');
    assert.ok(html.includes('data-fleet-can-operate="0"'));
    assert.ok(/(href|src|action)="\/fleet\//.test(html), 'the supervisor rendered its URLs under X-Forwarded-Prefix');
  });

  test('whoami reflects the asserted identity and the supervisor mode', async () => {
    const who = await (await fetch(url('/api/whoami'), { headers: as('carol') })).json();
    assert.deepEqual(who, { sub: 'oid-carol', name: 'Carol Operator', email: 'carol@example.test', roles: ['operator'], mode: 'trusted-front' });
  });

  test('viewer POST /api/sprints -> 403 requiredRole operator (enforced by the supervisor)', async () => {
    const r = await postJson('bob', '/api/sprints', { issue: 'X-1' });
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { error: 'forbidden', requiredRole: 'operator' });
  });

  test('admin POST /api/sprints reaches the supervisor (400 for an invalid body)', async () => {
    const r = await postJson('alice', '/api/sprints', {});
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.ok(b.field || b.error, JSON.stringify(b));
  });

  test('local-only route -> 403 at the gateway', async () => {
    for (const p of ['/api/dolt-push-mutex', '/api/dolt-push-mutex/s1/acquire', '/api/child-id-allocator/confirm']) {
      const r = await postJson('alice', p, {});
      assert.equal(r.status, 403, p);
      assert.deepEqual(await r.json(), { error: 'forbidden', reason: 'local_only' });
    }
  });

  test('a forged X-Fleet-Identity from the browser is stripped', async () => {
    const forged = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJtYWxsb3J5Iiwicm9sZXMiOlsiYWRtaW4iXX0.AAAA';
    const who = await (await fetch(url('/api/whoami'), { headers: as('bob', { 'x-fleet-identity': forged, 'x-forwarded-prefix': '/evil' }) })).json();
    assert.equal(who.sub, 'oid-bob');
    assert.deepEqual(who.roles, ['viewer']);
    const anon = await fetch(url('/api/whoami'), { headers: { 'x-fleet-identity': forged } });
    assert.equal(anon.status, 401, 'no session: refused at the gateway, never forwarded');
    assert.deepEqual(await anon.json(), { error: 'unauthenticated' });
  });

  test('server-sent events pass through to the browser on the listen transport', async () => {
    const ctl = new AbortController();
    const r = await fetch(url('/events'), { headers: as('bob', { accept: 'text/event-stream' }), signal: ctl.signal });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    ctl.abort();
  });

  test('the supervisor audits the asserted mutating requests; neither log holds a token', async () => {
    await waitFor(() => supLog.join('').includes('[audit] POST "/api/sprints" sub="oid-bob" status=403'), { timeout: 5000, what: 'audit line' });
    const all = supLog.join('');
    assert.ok(all.includes('[audit] POST "/api/sprints" sub="oid-alice" status=400'), all.slice(-2000));
    for (const s of Object.values(sessions)) {
      assert.ok(!all.includes(s.split('=')[1]));
      assert.ok(!gw.text().includes(s.split('=')[1]));
    }
  });
});
