// The viewer runs inside the workflow's own process: a request it cannot
// decode must end that request, never the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { FleetWorkflow } from '../src/workflow/index.mjs';
import { createDashboardViewer } from '../src/viewer/index.mjs';

function get(port, urlPath) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: urlPath, agent: false, timeout: 5000 }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('timeout', () => req.destroy(new Error('no answer')));
        req.on('error', reject);
    });
}

test('a malformed %-escape answers 400, a throwing hook 500, and the viewer keeps serving', async (t) => {
    const cwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-bad-address-'));
    process.chdir(dir);
    t.after(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
    const wf = new FleetWorkflow({ async executePrompt() { return { content: [{ text: 'ok' }] }; } });
    const server = createDashboardViewer(wf, {
        port: 0,
        name: 'Bad Address Test',
        dashboardExtensions: [{ id: 'x', detailLookup() { throw new Error('internal detail'); } }],
    });
    if (!server.listening) await once(server, 'listening');
    try {
        const { port } = server.address();
        assert.equal((await get(port, '/activities/%zz/output')).status, 400);
        assert.equal((await get(port, '/extensions/%zz/detail/1')).status, 400);
        const broken = await get(port, '/extensions/x/detail/1');
        assert.equal(broken.status, 500);
        assert.doesNotMatch(broken.text, /internal detail/);
        assert.equal((await get(port, '/state')).status, 200);
    } finally {
        await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
    }
});

function post(port, urlPath, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', agent: false, timeout: 5000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
            res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('no answer')));
        req.on('error', reject);
        req.end(body);
    });
}

test('a URIError thrown by a hook is a logged 500, and an action body that cannot be serialised answers 500', async (t) => {
    const cwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-bad-address-'));
    process.chdir(dir);
    const logged = [];
    const realError = console.error;
    console.error = (...args) => { logged.push(args.join(' ')); };
    t.after(() => { console.error = realError; process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
    const wf = new FleetWorkflow({ async executePrompt() { return { content: [{ text: 'ok' }] }; } });
    const server = createDashboardViewer(wf, {
        port: 0,
        name: 'Bad Address Test',
        dashboardExtensions: [{
            id: 'x',
            detailLookup() { decodeURIComponent('%zz'); },
            actions: {
                big: async () => ({ body: { n: 1n } }),
                ok: async () => ({ body: { done: true } }),
            },
        }],
    });
    if (!server.listening) await once(server, 'listening');
    try {
        const { port } = server.address();
        const hook = await get(port, '/extensions/x/detail/1');
        assert.equal(hook.status, 500);
        assert.ok(logged.some((l) => l.includes('[Viewer] request failed')), 'a hook URIError is logged');

        const big = await post(port, '/extensions/x/actions/big', '{}');
        assert.equal(big.status, 500);
        assert.deepEqual(JSON.parse(big.text), { error: 'action failed' });
        assert.equal((await post(port, '/extensions/x/actions/ok', '{}')).status, 200);
    } finally {
        await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
    }
});
