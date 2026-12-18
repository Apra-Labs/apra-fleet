import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';

import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createSpawner } from '../src/supervisor/spawner.mjs';
import { createSupervisor } from '../src/supervisor/server.mjs';
import { createSprintController, registerSprintRoutes } from '../src/supervisor/api.mjs';
import { createReconciler, registerReservationRoutes } from '../src/supervisor/reconcile.mjs';
import { SPRINT_RESTART_SCRIPT } from '../src/supervisor/dashboard.mjs';

// The dashboard Restart (force-release, then POST /api/sprints rebuilt from
// the force-release response) relaunches with the original launch's
// maxCycles, dispatchTimeoutS, tierPolicy and tierOverrides, not the engine
// defaults. Runs the real
// embedded SPRINT_RESTART_SCRIPT against the real routes.

function mockReq(method, url, body) {
    const chunks = body !== undefined ? [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))] : [];
    return {
        method, url,
        headers: { 'content-type': 'application/json' },
        on(event, cb) {
            if (event === 'data') { for (const c of chunks) cb(c); }
            if (event === 'end') { cb(); }
            return this;
        },
    };
}
function mockRes() {
    return {
        statusCode: undefined, body: undefined, headersSent: false,
        writeHead(status) { this.statusCode = status; this.headersSent = true; },
        end(body) { this.body = body; },
    };
}

async function harness(dir) {
    const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME), now: () => '2026-12-14T00:00:00.000Z' });
    await ledger.start();
    const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME), now: () => '2026-12-14T00:00:00.000Z' });
    await history.start();
    const captured = [];
    let nextPid = 7000;
    let nextFd = 100;
    const spawner = createSpawner({
        basePort: 9300,
        isPortAvailable: async () => true,
        dataDir: 'fake-data-dir',
        fs: { mkdirSync() {}, openSync() { return nextFd++; }, closeSync() {} },
        spawn: (command, args) => {
            const pid = nextPid++;
            captured.push({ args, pid });
            return { pid, once() { return this; }, unref() {} };
        },
    });
    const supervisor = createSupervisor({ port: 0 });
    registerSprintRoutes(supervisor, createSprintController({
        ledger, history, spawner, listMembers: () => ({ members: [] }), getBacklog: () => ({}),
    }));
    registerReservationRoutes(supervisor, createReconciler({
        ledger, history, killPid: async () => ({ killed: true }), isPidAlive: () => false,
        logger: { log() {}, warn() {}, error() {} },
    }));
    return { ledger, supervisor, captured };
}

async function call(supervisor, method, url, body) {
    const res = mockRes();
    await supervisor.handleRequest(mockReq(method, url, body), res);
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : {} };
}

// Runs SPRINT_RESTART_SCRIPT in a sandbox whose fetch() routes to the
// supervisor, clicks Restart for sprintId, and resolves once the relaunch
// POST has answered.
async function clickRestart(supervisor, sprintId) {
    const posts = [];
    let clickHandler = null;
    let done;
    const finished = new Promise((resolve) => { done = resolve; });
    const resultEl = { style: {}, textContent: '', appendChild() {} };
    const btn = {
        disabled: false,
        getAttribute: () => sprintId,
        closest: (sel) => (sel === '.btn-restart-sprint' ? btn : null),
    };
    const sandbox = {
        confirm: () => true,
        window: { prompt: () => '' },
        document: {
            addEventListener: (ev, fn) => { if (ev === 'click') clickHandler = fn; },
            querySelector: () => resultEl,
            createElement: () => ({}),
        },
        encodeURIComponent,
        JSON,
        Array,
        Number,
        fetch: async (url, init) => {
            const body = init && init.body ? JSON.parse(init.body) : undefined;
            const r = await call(supervisor, init.method, url, body);
            if (url === '/api/sprints') { posts.push({ body, r }); setImmediate(done); }
            return { status: r.status, json: async () => r.json };
        },
    };
    vm.runInNewContext(SPRINT_RESTART_SCRIPT, sandbox);
    assert.ok(clickHandler, 'restart script registered a click handler');
    clickHandler({ target: btn });
    await finished;
    return posts;
}

describe('dashboard Restart keeps the launch budgets', () => {
    test('a sprint launched with maxCycles, dispatchTimeoutS, tierPolicy and tierOverrides restarts with all four', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rst-'));
        try {
            const { ledger, supervisor, captured } = await harness(dir);
            const launched = await call(supervisor, 'POST', '/api/sprints', {
                issue: 'PROJ-1', members: ['a'], branch: 'feat/x', base: 'main', goal: 'P1', maxCycles: 3, dispatchTimeoutS: 14400,
                tierPolicy: 'economy', tierOverrides: { doerCeiling: 'standard' },
            });
            assert.equal(launched.status, 201, JSON.stringify(launched.json));

            const posts = await clickRestart(supervisor, launched.json.sprintId);
            assert.equal(posts.length, 1);
            assert.equal(posts[0].r.status, 201, JSON.stringify(posts[0].r.json));
            assert.equal(posts[0].body.maxCycles, 3);
            assert.equal(posts[0].body.dispatchTimeoutS, 14400);
            assert.equal(posts[0].body.tierPolicy, 'economy');
            assert.deepEqual(posts[0].body.tierOverrides, { doerCeiling: 'standard' });

            const args = captured[1].args;
            assert.equal(args[args.indexOf('--max-cycles') + 1], '3');
            assert.equal(args[args.indexOf('--dispatch-timeout-s') + 1], '14400');
            assert.equal(args[args.indexOf('--tier-policy') + 1], 'economy');
            assert.deepEqual(JSON.parse(args[args.indexOf('--tier-overrides') + 1]), { doerCeiling: 'standard' });
            const relaunched = ledger.get(posts[0].r.json.sprintId);
            assert.equal(relaunched.maxCycles, 3);
            assert.equal(relaunched.dispatchTimeoutS, 14400);
            assert.equal(relaunched.tierPolicy, 'economy');
            assert.deepEqual(relaunched.tierOverrides, { doerCeiling: 'standard' });
        } finally {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });

    test('a sprint launched without them restarts without them (engine defaults)', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rst-'));
        try {
            const { supervisor, captured } = await harness(dir);
            const launched = await call(supervisor, 'POST', '/api/sprints', {
                issue: 'PROJ-1', members: ['a'], branch: 'feat/x', base: 'main', goal: 'P1',
            });
            assert.equal(launched.status, 201, JSON.stringify(launched.json));
            const posts = await clickRestart(supervisor, launched.json.sprintId);
            assert.equal(posts[0].r.status, 201, JSON.stringify(posts[0].r.json));
            assert.equal('maxCycles' in posts[0].body, false);
            assert.equal('dispatchTimeoutS' in posts[0].body, false);
            assert.equal(captured[1].args.includes('--max-cycles'), false);
            assert.equal(captured[1].args.includes('--dispatch-timeout-s'), false);
            assert.equal('tierOverrides' in posts[0].body, false);
            assert.equal(captured[1].args.includes('--tier-overrides'), false);
            // The default policy is resolved at launch, so the restart keeps the same one.
            assert.equal(captured[1].args[captured[1].args.indexOf('--tier-policy') + 1], captured[0].args[captured[0].args.indexOf('--tier-policy') + 1]);
        } finally {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });
});
