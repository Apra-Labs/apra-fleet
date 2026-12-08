// The listen transport: real gateway child processes on loopback in front of the FAKE supervisor.
// Covers serving at the root (no X-Forwarded-Prefix), serving under a prefix, server-sent events
// passed through unbuffered, the body cap, TLS with a certificate generated at run time, and the
// refusal to bind a network address without --public.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import path from 'node:path';
import { startFakeSupervisor } from './helpers/fake-supervisor.mjs';
import { startDevIdp, DEV_ROLE_MAP, DEV_AUDIENCE } from './helpers/dev-idp.mjs';
import { createTestCert } from './helpers/test-cert.mjs';
import { spawnGateway, runCli, writeConfig, mkTmp, rmTmp, sleep, waitFor, freePort, rawRequest } from './helpers/common.mjs';

const COOKIE = 'fleet_gateway_session';

describe('listen transport (loopback, offline)', () => {
  let tmp, idp, sup, gwRoot, gwPrefixed, portRoot, portPrefixed, cert, token;
  const base = () => `http://127.0.0.1:${portRoot}`;

  before(async () => {
    tmp = mkTmp('fleet-gateway-listen-');
    idp = await startDevIdp();
    token = idp.mint('alice').access_token;
    sup = await startFakeSupervisor({ jwksPath: path.join(tmp, 'keys', 'jwks.json'), issuer: 'fleet-gateway' });
    [portRoot, portPrefixed] = await Promise.all([freePort(), freePort()]);
    const common = {
      supervisor: { url: sup.url },
      identity: { preset: 'dev', issuer: idp.issuer, audience: DEV_AUDIENCE },
    };
    const rootCfg = writeConfig(tmp, {
      ...common,
      gateway: { cookieSecure: false, roleMap: DEV_ROLE_MAP },
      transport: { type: 'listen', port: portRoot },
    }, 'root.json');
    gwRoot = spawnGateway(['run', '--config', rootCfg], { name: 'gw-root' });
    try { cert = createTestCert(); } catch (e) { cert = null; console.log(`# TLS test skipped: ${e.message}`); }
    if (cert) {
      const prefixedCfg = writeConfig(tmp, {
        ...common,
        gateway: { prefix: '/fleet', roleMap: DEV_ROLE_MAP },
        transport: { type: 'listen', port: portPrefixed, tls: { cert: cert.certPath, key: cert.keyPath } },
      }, 'prefixed.json');
      gwPrefixed = spawnGateway(['run', '--config', prefixedCfg], { name: 'gw-prefixed' });
    }
    await waitFor(() => gwRoot.text().includes('listening on'), { what: 'root gateway', isAlive: () => !gwRoot.exited });
    if (gwPrefixed) await waitFor(() => gwPrefixed.text().includes('listening on'), { what: 'prefixed gateway', isAlive: () => !gwPrefixed.exited });
  });

  after(async () => {
    await gwRoot?.stop();
    await gwPrefixed?.stop();
    await sup?.close();
    await idp?.close();
    cert?.cleanup();
    await sleep(200);
    rmTmp(tmp);
  });

  test('served at the root: sign-in redirect, session cookie on Path=/, no X-Forwarded-Prefix upstream', async () => {
    const nav = await fetch(`${base()}/sprints/1/live`, { redirect: 'manual', headers: { accept: 'text/html' } });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.get('location'), `/_gateway/login?return=${encodeURIComponent('/sprints/1/live')}`);
    const s = await fetch(`${base()}/_gateway/session`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    assert.equal(s.status, 200);
    const cookie = s.headers.get('set-cookie').split(';')[0];
    assert.match(s.headers.get('set-cookie'), /Path=\/;/);
    const r = await fetch(`${base()}/api/whoami`, { headers: { cookie } });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.claims.sub, 'oid-alice');
    assert.equal(b.headers['x-forwarded-prefix'], undefined, 'no prefix published, so none is sent');
    const red = await fetch(`${base()}/redirect`, { redirect: 'manual', headers: { cookie } });
    assert.equal(red.headers.get('location'), '/sprints/1/live', 'Location is not rewritten without a prefix');
    const cfg = await (await fetch(`${base()}/_gateway/login/config.json`)).json();
    assert.equal(cfg.redirectUri, `${base()}/_gateway/login`);
    assert.equal(cfg.defaultReturn, '/');
  });

  test('server-sent events pass through unbuffered (sse: pass)', async () => {
    const t0 = Date.now();
    const r = await fetch(`${base()}/events`, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const times = [];
    let text = '';
    const dec = new TextDecoder();
    for await (const chunk of r.body) { text += dec.decode(chunk, { stream: true }); times.push(Date.now() - t0); }
    assert.deepEqual(text.split('\n\n').filter(Boolean).map((e) => JSON.parse(e.slice(6)).n), [0, 1, 2]);
    assert.ok(times.length >= 3, 'one chunk per event');
    assert.ok(times.at(-1) - times[0] >= 400, `events arrived as they were sent (first ${times[0]} ms, last ${times.at(-1)} ms)`);
  });

  test('bodies over the cap get 413 and never reach the supervisor', async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 'a');
    const { r, hits } = await sup.hits(() => fetch(`${base()}/api/echo`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: big }));
    assert.equal(r.status, 413);
    assert.equal(hits, 0);
    // Declared length over the cap: refused before the body is read.
    const raw = await rawRequest(portRoot, '/api/echo', { method: 'POST', headers: { 'content-length': String(6 * 1024 * 1024), authorization: `Bearer ${token}` }, body: 'x' }).catch((e) => ({ status: e.code }));
    assert.ok(raw.status === 413 || raw.status === 'ECONNRESET' || raw.status === 'EPIPE', String(raw.status));
    assert.equal((await fetch(`${base()}/_gateway/healthz`)).status, 200);
  });

  test('under a prefix with TLS: only the prefix is served, X-Forwarded-Prefix is sent, cookies are Secure', { skip: false }, async (t) => {
    if (!gwPrefixed) return t.skip('openssl not available to create a test certificate');
    const get = (p, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port: portPrefixed, path: p, method, headers, ca: cert.cert }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal((await get('/fleet/_gateway/healthz')).status, 200);
    assert.equal((await get('/_gateway/healthz')).status, 404, 'outside the prefix');
    assert.equal((await get('/fleetx/api/whoami')).status, 404, 'a longer first segment is not the prefix');
    const nav = await get('/fleet', { accept: 'text/html' });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.location, `/fleet/_gateway/login?return=${encodeURIComponent('/fleet/')}`);
    const s = await get('/fleet/_gateway/session', { authorization: `Bearer ${token}` }, 'POST');
    assert.equal(s.status, 200);
    const sc = s.headers['set-cookie'][0];
    assert.match(sc, /; Secure/);
    assert.match(sc, /Path=\/fleet\//);
    const r = await get('/fleet/api/whoami?y=2', { cookie: sc.split(';')[0] });
    assert.equal(r.status, 200);
    const b = JSON.parse(r.body);
    assert.equal(b.url, '/api/whoami?y=2', 'the prefix is stripped before forwarding');
    assert.equal(b.headers['x-forwarded-prefix'], '/fleet');
    const red = await get('/fleet/redirect', { cookie: sc.split(';')[0] });
    assert.equal(red.headers.location, '/fleet/sprints/1/live');
    const cfg = JSON.parse((await get('/fleet/_gateway/login/config.json')).body);
    assert.equal(cfg.redirectUri, `https://127.0.0.1:${portPrefixed}/fleet/_gateway/login`);
  });

  test('a network address is refused without --public, and needs an explicit public origin with it', async () => {
    const cfg = writeConfig(tmp, {
      supervisor: { url: sup.url },
      identity: { preset: 'dev', issuer: idp.issuer, audience: DEV_AUDIENCE },
      transport: { type: 'listen', host: '0.0.0.0', port: 1 },
    }, 'public.json');
    const a = await runCli(['check', '--config', cfg]);
    assert.equal(a.code, 1);
    assert.match(a.out, /not a loopback address: set transport.public to true \(CLI: --public\)/);
    const b = await runCli(['check', '--config', cfg, '--public']);
    assert.equal(b.code, 1);
    assert.match(b.out, /gateway.publicOrigin is required/);
    const cfg2 = writeConfig(tmp, {
      supervisor: { url: sup.url },
      gateway: { publicOrigin: 'https://fleet.example.test' },
      identity: { preset: 'dev', issuer: idp.issuer, audience: DEV_AUDIENCE },
      transport: { type: 'listen', host: '0.0.0.0', port: 1 },
    }, 'public2.json');
    const c = await runCli(['check', '--config', cfg2, '--public']);
    assert.equal(c.code, 0, c.out);
    assert.match(c.out, /\[ OK \] supervisor answers/);
  });

  test('the log has no tokens or cookies', () => {
    const log = gwRoot.text() + (gwPrefixed ? gwPrefixed.text() : '');
    assert.ok(!log.includes(token));
    assert.ok(!log.includes(`${COOKIE}=ey`));
  });
});
