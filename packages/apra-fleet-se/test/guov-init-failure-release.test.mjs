// An init failure (thrown before the first sprint phase) must not linger for
// the failure grace window: the CLI exits at once so the supervisor's watchdog
// sees the child gone and releases its ledger reservation. A failure after the
// sprint started work keeps the grace window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { finishFailedSprint } from '../bin/cli.mjs';
import { main as runnerMain, markInitFailure } from '../fleet-sprint/runner.js';
import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createSpawner } from '../src/supervisor/spawner.mjs';
import { createWatchdog } from '../src/supervisor/watchdog.mjs';
import { createSprintController, ApiError } from '../src/supervisor/api.mjs';

const BIG_GRACE_MS = 10 * 60 * 1000;

function harness() {
    const calls = [];
    const proc = Object.assign(new EventEmitter(), { exitCode: undefined });
    const out = { logs: [], errors: [], log: (...a) => out.logs.push(a.join(' ')), error: (...a) => out.errors.push(a.join(' ')) };
    const server = { close: () => calls.push('server.close') };
    return {
        calls, proc, out,
        args: {
            server, proc, out, viewerPort: 1234,
            closeTransport: async () => { calls.push('closeTransport'); },
            exit: (code) => { calls.push(`exit:${code}`); },
        },
    };
}

test('an init failure exits non-zero at once, without waiting the grace window', async () => {
    const h = harness();
    const err = markInitFailure(new Error('BeadsIdentityError: mismatch'));
    const started = Date.now();
    await finishFailedSprint({ ...h.args, err, graceMs: BIG_GRACE_MS });
    assert.ok(Date.now() - started < 2000, 'must not wait the grace window');
    assert.deepEqual(h.calls, ['server.close', 'closeTransport', 'exit:1']);
    assert.ok(h.out.logs.some((l) => /skipping the failure grace window/.test(l)));
    assert.equal(h.proc.listenerCount('SIGINT'), 0);
});

test('a failure after work started keeps the grace window (ends on SIGINT here)', async () => {
    const h = harness();
    const done = finishFailedSprint({ ...h.args, err: new Error('planner retries exhausted'), graceMs: BIG_GRACE_MS });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.calls, [], 'still lingering: nothing closed yet');
    assert.ok(h.out.logs.some((l) => /Dashboard remains live/.test(l)));
    h.proc.emit('SIGINT');
    await done;
    assert.deepEqual(h.calls, ['server.close', 'closeTransport', 'exit:1']);
});

test('runner main() marks a failure thrown during argument validation as an init failure', async () => {
    await assert.rejects(
        () => runnerMain({ args: {}, command: async () => ({}), log: () => {}, phase: () => ({}) }),
        (err) => err.sprintInitFailure === true,
    );
});

test('markInitFailure tolerates non-objects and frozen errors', () => {
    assert.equal(markInitFailure('x'), 'x');
    assert.doesNotThrow(() => markInitFailure(Object.freeze(new Error('frozen'))));
});

test('after an init-failed child exits, the watchdog frees the ledger and a relaunch with the same members is accepted', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'guov-'));
    let ledger;
    let history;
    try {
        ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
        await ledger.start();
        history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME) });
        await history.start();
        let nextPid = 7000;
        const alive = new Set();
        const spawner = createSpawner({
            basePort: 9300, isPortAvailable: async () => true, dataDir: 'fake-data-dir',
            fs: { mkdirSync() {}, openSync: () => 1, closeSync() {} },
            spawn: () => { const pid = nextPid++; alive.add(pid); return { pid, once() { return this; }, unref() {} }; },
        });
        const controller = createSprintController({ ledger, history, spawner, listMembers: () => ({}), getBacklog: () => ({}) });
        const watchdog = createWatchdog({
            ledger, history, logger: { log() {}, error() {} },
            isChildAlive: async (pid) => alive.has(pid),
            hasTerminalState: () => null,
            recordTerminalError: () => {},
        });
        const req = { issue: 'PROJ-1', members: ['alice'], branch: 'feat/x', base: 'main' };
        const first = await controller.launch(req);
        await assert.rejects(() => controller.launch({ ...req, branch: 'feat/y' }), (e) => e instanceof ApiError && e.status === 409);
        // The init-failed child exits immediately (no grace linger).
        alive.delete(ledger.get(first.sprintId).childPid);
        await watchdog.classifyAll();
        assert.equal(ledger.get(first.sprintId), undefined, 'reservation released');
        const second = await controller.launch({ ...req, branch: 'feat/y' });
        assert.notEqual(second.sprintId, first.sprintId);
    } finally {
        // The watchdog records history events without awaiting them, so a
        // history.json write can still be in flight here; drain both stores
        // (their stop() awaits the write chain) before deleting the dir.
        await Promise.all([ledger?.stop(), history?.stop()]);
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('watchdog hands back with a history write in flight; history.stop() drains it before the dir is removed', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'guov-'));
    try {
        // Deterministic stand-in for a slow disk: the history temp-file write
        // parks on a gate we release by hand.
        let release;
        const gate = new Promise((r) => { release = r; });
        let writeStarted;
        const started = new Promise((r) => { writeStarted = r; });
        let inFlight = 0;
        const gatedFs = {
            ...fsp,
            writeFile: async (...a) => {
                inFlight++; writeStarted();
                try { await gate; return await fsp.writeFile(...a); } finally { inFlight--; }
            },
        };
        const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
        await ledger.start();
        const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME), fs: gatedFs });
        await history.start();
        await ledger.claim('s1', { members: ['alice'], issueRoots: ['PROJ-1'] });
        await ledger.setChildPid('s1', 7001);
        const watchdog = createWatchdog({
            ledger, history, logger: { log() {}, error() {} },
            isChildAlive: async () => false,
            hasTerminalState: () => null,
            recordTerminalError: () => {},
        });
        await watchdog.classifyAll();
        await started;
        assert.equal(ledger.get('s1'), undefined, 'reservation released');
        assert.equal(inFlight, 1, 'classifyAll returned while the history write is still outstanding');
        let drained = false;
        const stopping = history.stop().then(() => { drained = true; });
        await new Promise((r) => setImmediate(r));
        assert.equal(drained, false, 'stop() must wait for the outstanding write');
        release();
        await stopping;
        assert.equal(inFlight, 0);
        await ledger.stop();
        // Nothing is writing any more: a plain (non-retrying) rm succeeds and the event landed.
        const saved = JSON.parse(await fsp.readFile(path.join(dir, HISTORY_FILENAME), 'utf-8'));
        assert.ok(JSON.stringify(saved).includes('s1'));
        await fsp.rm(dir, { recursive: true });
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});
