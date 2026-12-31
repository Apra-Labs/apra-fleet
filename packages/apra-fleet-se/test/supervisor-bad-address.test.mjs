// A request the supervisor cannot parse must end that request, not the process.
// `GET //` reaches URL parsing before authentication.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createSupervisor, SERVER_KEEP_ALIVE_TIMEOUT_MS } from '../src/supervisor/server.mjs';

function get(port, path) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path, agent: false, timeout: 5000 }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('timeout', () => req.destroy(new Error('no answer')));
        req.on('error', reject);
    });
}

async function withSupervisor(deps, fn) {
    const sup = createSupervisor({ port: 0, host: '127.0.0.1', logger: { log() {}, error() {} }, ...deps });
    await sup.start();
    try { await fn(sup); } finally { await sup.stop('test'); }
}

test('GET // answers 400 and the supervisor keeps serving', async () => {
    await withSupervisor({}, async (sup) => {
        const bad = await get(sup.port, '//');
        assert.equal(bad.status, 400);
        assert.deepEqual(JSON.parse(bad.text), { error: 'bad request address' });
        assert.equal((await get(sup.port, '/api/health')).status, 200);
    });
});

test('a malformed %-escape in a pattern route segment answers 400, not 500', async () => {
    await withSupervisor({}, async (sup) => {
        sup.route('GET', '/api/things/:id', async (req, res) => { res.end('found'); });
        const bad = await get(sup.port, '/api/things/%zz');
        assert.equal(bad.status, 400);
        assert.deepEqual(JSON.parse(bad.text), { error: 'bad request address' });
        assert.equal((await get(sup.port, '/api/things/a%20b')).text, 'found');
    });
});

test('idle connections are held well past a stalled event loop', async () => {
    await withSupervisor({}, async (sup) => {
        assert.equal(sup.server.keepAliveTimeout, SERVER_KEEP_ALIVE_TIMEOUT_MS);
        assert.ok(sup.server.headersTimeout > SERVER_KEEP_ALIVE_TIMEOUT_MS);
        assert.ok(SERVER_KEEP_ALIVE_TIMEOUT_MS > 60_000);
    });
});

test('a failure inside the error answer itself closes that request only', async () => {
    let fail = true;
    // The catch-all logs before it answers; a throwing logger escapes it.
    const error = () => { if (fail) { fail = false; throw new Error('log failed'); } };
    await withSupervisor({ logger: { log() {}, error } }, async (sup) => {
        sup.route('GET', '/api/boom', async () => { throw new Error('boom'); });
        await assert.rejects(get(sup.port, '/api/boom'));
        assert.equal((await get(sup.port, '/api/health')).status, 200);
    });
});
