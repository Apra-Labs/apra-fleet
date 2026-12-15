import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createSpawner, buildSprintArgv } from '../src/supervisor/spawner.mjs';
import { createSupervisor } from '../src/supervisor/server.mjs';
import { createSprintController, registerSprintRoutes } from '../src/supervisor/api.mjs';
import { buildSprintSummary } from '../src/supervisor/sprint-summary.mjs';
import { validateArgs, validateDispatchTimeoutS } from '../fleet-sprint/sprint-args.mjs';
import { buildRunnerArgs } from '../bin/cli.mjs';

// POST /api/sprints `dispatchTimeoutS`: the per-dispatch time budget a
// supervisor-launched sprint can set, validated by the same function as the
// CLI's --dispatch-timeout-s and the runner arg contract, forwarded to the
// child as --dispatch-timeout-s, recorded on the ledger and reported by GET.

async function stores(dir) {
    const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME), now: () => '2026-12-14T00:00:00.000Z' });
    await ledger.start();
    const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME), now: () => '2026-12-14T00:00:00.000Z' });
    await history.start();
    return { ledger, history };
}

function recordingSpawner(captured) {
    let nextPid = 5000;
    let nextFd = 100;
    return createSpawner({
        basePort: 9100,
        isPortAvailable: async () => true,
        dataDir: 'fake-data-dir',
        fs: { mkdirSync() {}, openSync() { return nextFd++; }, closeSync() {} },
        spawn: (command, args) => {
            const pid = nextPid++;
            captured.push({ command, args, pid });
            return { pid, once() { return this; }, unref() {} };
        },
    });
}

function mockReq(method, url, body) {
    const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body))] : [];
    return {
        method,
        url,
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
        statusCode: undefined,
        body: undefined,
        headersSent: false,
        writeHead(status) { this.statusCode = status; this.headersSent = true; },
        end(body) { this.body = body; },
    };
}
const payloadOf = (res) => JSON.parse(res.body);

async function launch(extra, fn) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dts-'));
    try {
        const { ledger, history } = await stores(dir);
        const captured = [];
        const supervisor = createSupervisor({ port: 0 });
        registerSprintRoutes(supervisor, createSprintController({
            ledger, history, spawner: recordingSpawner(captured),
            listMembers: () => ({ members: [] }), getBacklog: () => ({}),
            // A terminal run state, so GET /api/sprints/:id answers from the
            // reservation without a live child.
            resolvePort: () => null, hasTerminalState: () => ({ result: { status: 'success' } }),
        }));
        const res = mockRes();
        await supervisor.handleRequest(
            mockReq('POST', '/api/sprints', { issue: 'PROJ-1', members: ['a'], branch: 'feat/x', base: 'main', ...extra }),
            res,
        );
        const get = async (url) => {
            const r = mockRes();
            await supervisor.handleRequest(mockReq('GET', url), r);
            return r;
        };
        return await fn({ res, captured, ledger, get });
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
}

const argValue = (args, flag) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
};

describe('POST /api/sprints dispatchTimeoutS', () => {
    test('invalid values -> 400 field=dispatchTimeoutS, nothing spawned, no ledger claim', async () => {
        for (const dispatchTimeoutS of [59, 1.5, 'x', '600', null]) {
            await launch({ dispatchTimeoutS }, async ({ res, captured, ledger }) => {
                assert.equal(res.statusCode, 400, `dispatchTimeoutS=${JSON.stringify(dispatchTimeoutS)}: ${res.body}`);
                assert.equal(payloadOf(res).field, 'dispatchTimeoutS');
                assert.match(payloadOf(res).error, /dispatch_timeout_s/);
                assert.equal(captured.length, 0);
                assert.equal(ledger.list().length, 0);
            });
        }
    });

    test('a valid value is forwarded as --dispatch-timeout-s, recorded on the ledger and reported by GET', async () => {
        await launch({ dispatchTimeoutS: 14400 }, async ({ res, captured, ledger, get }) => {
            assert.equal(res.statusCode, 201, res.body);
            assert.equal(captured.length, 1);
            assert.equal(argValue(captured[0].args, '--dispatch-timeout-s'), '14400');
            const { sprintId } = payloadOf(res);
            assert.equal(ledger.get(sprintId).dispatchTimeoutS, 14400);

            const list = await get('/api/sprints');
            assert.equal(list.statusCode, 200, list.body);
            const row = payloadOf(list).sprints.find((s) => s.sprintId === sprintId);
            assert.equal(row.dispatchTimeoutS, 14400);

            const one = await get(`/api/sprints/${sprintId}`);
            assert.equal(one.statusCode, 200, one.body);
            assert.equal(payloadOf(one).dispatchTimeoutS, 14400);
        });
    });

    test('the floor value 60 is accepted', async () => {
        await launch({ dispatchTimeoutS: 60 }, async ({ res, captured }) => {
            assert.equal(res.statusCode, 201, res.body);
            assert.equal(argValue(captured[0].args, '--dispatch-timeout-s'), '60');
        });
    });

    test('omitted: no --dispatch-timeout-s, nothing on the ledger, GET reports null', async () => {
        await launch({}, async ({ res, captured, ledger, get }) => {
            assert.equal(res.statusCode, 201, res.body);
            assert.equal(captured[0].args.includes('--dispatch-timeout-s'), false);
            const { sprintId } = payloadOf(res);
            assert.equal('dispatchTimeoutS' in ledger.get(sprintId), false);
            const row = payloadOf(await get('/api/sprints')).sprints.find((s) => s.sprintId === sprintId);
            assert.equal(row.dispatchTimeoutS, null);
        });
    });
});

describe('dispatchTimeoutS plumbing below the API', () => {
    const base = { issue: 'PROJ-1', members: 'a', branch: 'feat/x', base: 'main', viewerPort: 9100 };

    test('buildSprintArgv forwards dispatchTimeoutS and omits the flag when absent', () => {
        assert.equal(argValue(buildSprintArgv({ ...base, dispatchTimeoutS: 7200 }), '--dispatch-timeout-s'), '7200');
        assert.equal(buildSprintArgv(base).includes('--dispatch-timeout-s'), false);
    });

    test('omitted, the CLI leaves dispatch_timeout_s unset and the runner default (9000) applies', () => {
        const args = buildRunnerArgs({ targetIssues: ['x-1'], members: ['m'], branch: 'feat/x', baseBranch: 'main', maxCycles: 5 });
        assert.equal('dispatch_timeout_s' in args, false);
        const runnerArgs = { target_issues: ['x-1'], members: ['m'], branch: 'feat/x', base_branch: 'main' };
        assert.equal(validateArgs(runnerArgs).dispatchTimeoutS, 9000);
    });

    test('the ledger rejects a recorded value below the floor', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dts-l-'));
        try {
            const { ledger } = await stores(dir);
            await assert.rejects(
                ledger.claim('s1', { members: ['a'], issueRoots: ['PROJ-1'], childPid: 1, dispatchTimeoutS: 59 }),
                /dispatchTimeoutS/,
            );
        } finally {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });

    test('buildSprintSummary reports the ledger value, null when unset', () => {
        assert.equal(buildSprintSummary({ sprintId: 's', live: false, reservation: { dispatchTimeoutS: 600 } }).dispatchTimeoutS, 600);
        assert.equal(buildSprintSummary({ sprintId: 's', live: false, reservation: {} }).dispatchTimeoutS, null);
    });

    test('one shared validator: the API, the CLI and the runner arg contract give the same message', () => {
        let direct;
        assert.throws(() => validateDispatchTimeoutS(59), (e) => { direct = e.message; return true; });
        assert.match(direct, /\[Arg Contract\] Invalid dispatch_timeout_s "59": must be an integer >= 60/);
        const runnerArgs = { target_issues: ['x-1'], members: ['m'], branch: 'feat/x', base_branch: 'main', dispatch_timeout_s: 59 };
        assert.throws(() => validateArgs(runnerArgs), (e) => e.message === direct);
        assert.equal(validateDispatchTimeoutS(60), 60);
    });
});
