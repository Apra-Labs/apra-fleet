// The azure-relay transport, entirely offline: the listener against the FAKE relay service
// (helpers/fake-azure-relay.mjs), both directly and inside a real gateway child process.
// Nothing here contacts Azure, and `az` is never run (its runner is stubbed).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startFakeRelay } from './helpers/fake-azure-relay.mjs';
import { startFakeSupervisor } from './helpers/fake-supervisor.mjs';
import { startDevIdp, DEV_ROLE_MAP, DEV_AUDIENCE } from './helpers/dev-idp.mjs';
import { spawnGateway, writeConfig, mkTmp, rmTmp, sleep, waitFor } from './helpers/common.mjs';
import {
  createAzureRelayListener, parseAzOutput, azCliTokenProvider, buildAzCommand, createTokenProvider, stripHybridConnection, relayListenUrl, relayAddressCheck, relayDialUrlFor,
} from '../src/transports/azure-relay.mjs';

const MB5 = 5 * 1024 * 1024;

describe('azure-relay transport inside the gateway (offline)', () => {
  let tmp, idp, fake, sup, gw, token;
  const call = (p, init = {}) => fetch(`${fake.httpBase}${p}`, { redirect: 'manual', ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } });

  before(async () => {
    tmp = mkTmp('fleet-gateway-relay-');
    idp = await startDevIdp();
    token = idp.mint('alice').access_token;
    sup = await startFakeSupervisor({ jwksPath: path.join(tmp, 'keys', 'jwks.json'), issuer: 'fleet-gateway' });
    fake = await startFakeRelay({ hyco: 'hc1' });
    const configFile = writeConfig(tmp, {
      supervisor: { url: sup.url },
      gateway: { publicOrigin: `http://127.0.0.1:${fake.port}`, cookieSecure: false, roleMap: DEV_ROLE_MAP },
      identity: { preset: 'dev', issuer: idp.issuer, audience: DEV_AUDIENCE },
      transport: { type: 'azure-relay', hybridConnection: 'hc1', urlOverride: fake.listenUrl, tokenMode: 'none' },
    });
    gw = spawnGateway(['run', '--config', configFile], { name: 'gateway' });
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

  test('a small response is answered on the control channel', async () => {
    const before = fake.stats.inlineResponses;
    assert.equal((await call('/api/whoami')).status, 200);
    assert.ok(fake.stats.inlineResponses > before);
  });

  test('200 kB request body (rendezvous request delivery) and 200 kB response (rendezvous response)', async () => {
    const rvBefore = fake.stats.rendezvousRequests;
    const big = JSON.stringify({ blob: 'a'.repeat(200 * 1000) });
    const r = await call('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).body.length, big.length);
    assert.equal(fake.stats.rendezvousRequests, rvBefore + 1, 'the large request used address-only + rendezvous delivery');

    const rsBefore = fake.stats.rendezvousResponses;
    const resp = await call('/big?bytes=200000');
    assert.equal(resp.status, 200);
    assert.equal((await resp.text()).length, 200000);
    assert.ok(fake.stats.rendezvousResponses > rsBefore, 'the large response was sent over a rendezvous socket');
  });

  test('body over 5 MB gets 413 without touching the supervisor; 4 MB still works', async () => {
    const { r, hits } = await sup.hits(() => call('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.alloc(MB5 + 1, 'a') }), 200);
    assert.equal(r.status, 413);
    assert.equal(hits, 0);
    const ok = await call('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ blob: 'a'.repeat(4 * 1024 * 1024) }) });
    assert.equal(ok.status, 200);
    assert.equal((await call('/api/whoami')).status, 200);
  });

  test('control channel drop: the listener reconnects and requests work again', async () => {
    const conns = fake.stats.controlConnections;
    // Hold reconnects off while the no-listener state is observed (the first reconnect is immediate).
    fake.refuseListeners(true);
    fake.dropListener();
    assert.equal(fake.hasListener(), false);
    const r = await call('/api/whoami');
    assert.equal(r.status, 404, 'while no listener is connected the service answers 404');
    fake.refuseListeners(false);
    await fake.waitListener(15_000);
    assert.ok(fake.stats.controlConnections > conns);
    assert.equal((await call('/api/whoami')).status, 200);
  });

  test('no relay protocol violations were recorded; the log has no tokens', () => {
    assert.deepEqual(fake.stats.violations, []);
    assert.ok(!gw.text().includes(token));
    assert.match(gw.text(), /\[azure-relay\] control channel connected/);
  });
});

describe('azure-relay listener (offline, direct)', () => {
  const readTimed = async (r) => {
    const t0 = Date.now();
    const times = [];
    let text = '';
    const dec = new TextDecoder();
    for await (const chunk of r.body) {
      text += dec.decode(chunk, { stream: true });
      times.push(Date.now() - t0);
    }
    return { text, times };
  };

  for (const framing of ['fragments', 'messages']) {
    test(`a streamed response arrives incrementally with framing=${framing}`, async () => {
      const fake = await startFakeRelay({ hyco: `hs-${framing}` });
      const listener = createAzureRelayListener({
        url: fake.listenUrl,
        framing,
        onRequest: (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          let n = 0;
          const t = setInterval(() => {
            res.write(`data: ${n}\n\n`);
            if (++n === 10) { clearInterval(t); res.end(); }
          }, 250);
        },
        onAccept: () => ({ reject: { status: 404, description: 'not found' } }),
      });
      try {
        listener.start();
        await fake.waitListener();
        const framesBefore = fake.stats.rendezvousFrames.length;
        const r = await fetch(`${fake.httpBase}/x`);
        assert.equal(r.status, 200);
        const { text, times } = await readTimed(r);
        assert.deepEqual(text.split('\n\n').filter(Boolean).map((e) => Number(e.slice(6))), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert.ok(times.at(-1) - times[0] >= 1500, `first=${times[0]}ms last=${times.at(-1)}ms`);
        const frames = fake.stats.rendezvousFrames.slice(framesBefore).filter((f) => f.len > 0 || f.op !== 1);
        if (framing === 'messages') {
          assert.ok(frames.filter((f) => f.op === 2 && f.fin).length >= 10, 'each chunk is a complete binary message');
          assert.ok(!frames.some((f) => f.op === 0 || !f.fin), 'no fragments in messages mode');
        } else {
          assert.equal(frames.filter((f) => f.op === 2 && !f.fin).length, 1, 'first chunk opens a fragmented binary message');
          assert.ok(frames.filter((f) => f.op === 0 && !f.fin).length >= 9, 'later chunks are continuation fragments');
          assert.ok(frames.at(-1).fin && frames.at(-1).len === 0, 'message closed with an empty FIN fragment');
        }
        assert.deepEqual(fake.stats.violations, []);
      } finally { listener.stop(); await sleep(100); await fake.close(); }
    });
  }

  test('never sends 502/504 and respects the header limit', async () => {
    const fake = await startFakeRelay({ hyco: 'hc3' });
    const listener = createAzureRelayListener({
      url: fake.listenUrl,
      onRequest: (req, res) => {
        if (req.target === '/a') { res.writeHead(502, { 'content-type': 'text/plain' }); return res.end('x'); }
        if (req.target === '/b') { res.writeHead(504, {}); return res.end(); }
        res.writeHead(200, { 'x-big': 'y'.repeat(40 * 1024), connection: 'close', 'content-length': '999', 'transfer-encoding': 'chunked' });
        res.end('ok');
      },
      onAccept: () => ({ reject: { status: 401, description: 'unauthorized' } }),
    });
    try {
      listener.start();
      await fake.waitListener();
      const a = await fetch(`${fake.httpBase}/a`);
      assert.equal(a.status, 503);
      assert.equal(a.headers.get('x-relay-error'), 'upstream_502');
      const b = await fetch(`${fake.httpBase}/b`);
      assert.equal(b.status, 500);
      assert.equal(b.headers.get('x-relay-error'), 'upstream_504');
      const c = await fetch(`${fake.httpBase}/c`);
      assert.equal(c.status, 500, 'header metadata over 32 kB is replaced by a 500');
      assert.equal(c.headers.get('x-relay-error'), 'headers_too_large');
      assert.deepEqual(fake.stats.violations, []);
    } finally { listener.stop(); await sleep(100); await fake.close(); }
  });

  test('with no listener connected the fake answers 404 (sanity of the fake)', async () => {
    const fake = await startFakeRelay({ hyco: 'hc4' });
    try {
      assert.equal((await fetch(`${fake.httpBase}/x`)).status, 404);
      assert.equal(fake.stats.noListener, 1);
    } finally { await fake.close(); }
  });

  test('token renewal: renewToken is sent before the provider token expires', async () => {
    const fake = await startFakeRelay({ hyco: 'hc5' });
    let n = 0;
    const provider = { async getToken() { n++; return { token: `fake-token-${n}`, expiresAtMs: Date.now() + 3000 }; } };
    const listener = createAzureRelayListener({ url: fake.listenUrl, tokenProvider: provider, refreshBeforeMs: 1500, onRequest: (_q, res) => res.end('x'), onAccept: () => ({ reject: {} }) });
    try {
      listener.start();
      await fake.waitListener();
      assert.equal(fake.stats.listenerTokens[0], 'fake-token-1', 'raw token, no prefix, in ServiceBusAuthorization');
      await waitFor(() => fake.stats.renewals.length >= 1, { timeout: 6000, what: 'renewToken' });
      assert.equal(fake.stats.renewals[0], 'fake-token-2');
      await waitFor(() => fake.stats.renewals.length >= 2, { timeout: 6000, what: 'second renewToken' });
      assert.equal(fake.stats.renewals[1], 'fake-token-3');
      assert.ok(fake.hasListener());
    } finally { listener.stop(); await sleep(100); await fake.close(); }
  });

  test('a rejected token closes the control channel and the listener keeps retrying with backoff', async () => {
    const fake = await startFakeRelay({ hyco: 'hc6', validateToken: (t) => t === 'good' });
    const logs = [];
    let next = 'bad';
    const provider = { async getToken() { return { token: next, expiresAtMs: Date.now() + 3600_000 }; } };
    const listener = createAzureRelayListener({ url: fake.listenUrl, tokenProvider: provider, backoffMs: [0, 100], onRequest: (_q, res) => res.end('x'), onAccept: () => ({ reject: {} }), log: (m) => logs.push(m) });
    try {
      listener.start();
      await waitFor(() => logs.some((l) => l.includes('1008')), { timeout: 5000, what: '1008 close' });
      next = 'good';
      await fake.waitListener(5000);
      assert.ok(fake.stats.controlConnections >= 2);
      assert.ok(!logs.join('\n').includes('good') && !logs.join('\n').includes('bad '), 'tokens are not logged');
    } finally { listener.stop(); await sleep(100); await fake.close(); }
  });

  test('az CLI token parsing and caching (the command is stubbed; az is never run)', async () => {
    const epoch = Math.floor(Date.now() / 1000) + 3600;
    assert.deepEqual(parseAzOutput(JSON.stringify({ accessToken: 't1', expires_on: epoch })), { token: 't1', expiresAtMs: epoch * 1000 });
    assert.deepEqual(parseAzOutput(JSON.stringify({ accessToken: 't1', expires_on: String(epoch) })), { token: 't1', expiresAtMs: epoch * 1000 });
    const local = parseAzOutput(JSON.stringify({ accessToken: 't2', expiresOn: '2030-01-02 03:04:05.123456' }));
    assert.equal(local.expiresAtMs, new Date(2030, 0, 2, 3, 4, 5, 123).getTime());
    assert.throws(() => parseAzOutput(JSON.stringify({ expires_on: epoch })));
    assert.throws(() => parseAzOutput(JSON.stringify({ accessToken: 'x' })));
    let runs = 0;
    const p = azCliTokenProvider({ run: async () => { runs++; return JSON.stringify({ accessToken: 't' + runs, expires_on: epoch }); } });
    assert.equal((await p.getToken()).token, 't1');
    assert.equal((await p.getToken()).token, 't1', 'cached while far from expiry');
    assert.equal((await p.getToken({ force: true })).token, 't2');
    const near = azCliTokenProvider({ run: async () => { runs++; return JSON.stringify({ accessToken: 'n' + runs, expires_on: Math.floor(Date.now() / 1000) + 60 }); } });
    const a = (await near.getToken()).token;
    assert.notEqual((await near.getToken()).token, a, 'refreshes when within 5 minutes of expiry');
  });

  test('transport.tenant is validated as a GUID and appended as --tenant; unknown token modes are refused', () => {
    const base = 'az account get-access-token --resource https://relay.azure.net --output json';
    const guid = '11111111-2222-3333-4444-555555555555';
    assert.equal(buildAzCommand(undefined), base);
    assert.equal(buildAzCommand(''), base);
    assert.equal(buildAzCommand(guid), `${base} --tenant ${guid}`);
    for (const bad of ['tenant.example.com', `${guid}; echo x`, `${guid} `, '1234', '$(whoami)']) {
      assert.throws(() => buildAzCommand(bad), /GUID/, bad);
      assert.throws(() => createTokenProvider('azcli', { tenant: bad }), /GUID/);
    }
    assert.ok(createTokenProvider('azcli', { tenant: guid }).getToken);
    assert.throws(() => createTokenProvider('sas'), /tokenMode/);
    assert.throws(() => createTokenProvider(undefined), /tokenMode/);
  });

  test('hybrid connection path stripping and listener URL', () => {
    assert.equal(stripHybridConnection('/hc1/api/x', 'hc1'), '/api/x');
    assert.equal(stripHybridConnection('/hc1', 'hc1'), '/');
    assert.equal(stripHybridConnection('/hc1/', 'hc1'), '/');
    assert.equal(stripHybridConnection('/$hc/hc1/_gateway/x', 'hc1'), '/_gateway/x');
    assert.equal(stripHybridConnection('/hc10/x', 'hc1'), '/hc10/x', 'a longer name is not a match');
    assert.equal(stripHybridConnection('/api/x', 'hc1'), '/api/x', 'targets without the name pass unchanged');
    assert.equal(relayListenUrl('ns.servicebus.windows.net', 'hc1'), 'wss://ns.servicebus.windows.net/$hc/hc1');
  });

  test('the gateway only dials back to the relay: rendezvous and accept addresses are checked', () => {
    const azure = relayAddressCheck('wss://ns.servicebus.windows.net/$hc/hc1');
    assert.equal(azure('wss://ns.servicebus.windows.net/$hc/hc1?sb-hc-action=request&sb-hc-id=1'), true);
    assert.equal(azure('wss://g1-prod-node.servicebus.windows.net/$hc/hc1?sb-hc-action=accept'), true);
    for (const bad of ['ws://ns.servicebus.windows.net/$hc/hc1', 'wss://evil.example.test/$hc/hc1', 'wss://servicebus.windows.net.evil.example.test/x',
      'wss://ns.servicebus.windows.net:8443/x', 'wss://u:p@ns.servicebus.windows.net/x', 'http://ns.servicebus.windows.net/x', 'not a url', undefined]) {
      assert.equal(azure(bad), false, String(bad));
    }
    assert.equal(azure('wss://a.b.servicebus.windows.net/x'), false, 'a node is one DNS label');
    assert.equal(azure('wss://-bad.servicebus.windows.net/x'), false);
    const dial = relayDialUrlFor('wss://NS.servicebus.windows.net/$hc/hc1');
    assert.equal(dial('wss://ns.servicebus.windows.net:443/$hc/hc1?sb-hc-id=1#frag'), 'wss://ns.servicebus.windows.net/$hc/hc1?sb-hc-id=1',
      'the dialled URL is rebuilt from the configured origin plus path and query');
    assert.equal(dial('wss://G1-prod-node.servicebus.windows.net/$hc/hc1?sb-hc-action=accept'), 'wss://g1-prod-node.servicebus.windows.net/$hc/hc1?sb-hc-action=accept');
    assert.equal(dial('wss://evil.example.test/$hc/hc1'), null);
    const local = relayAddressCheck('ws://127.0.0.1:4000/$hc/hc1');
    assert.equal(local('ws://127.0.0.1:4000/$rv/1'), true);
    assert.equal(local('ws://127.0.0.1:4001/$rv/1'), false);
    assert.equal(local('ws://127.0.0.2:4000/$rv/1'), false);
  });
});
