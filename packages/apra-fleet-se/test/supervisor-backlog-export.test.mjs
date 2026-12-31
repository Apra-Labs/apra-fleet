import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBacklogExport, backlogExportName, BACKLOG_EXPORT_KIND, registerBacklogExportRoutes, runBd } from '../src/supervisor/backlog-export.mjs';
import { EventEmitter } from 'node:events';
import { cloudOutboxPaths, createCloudOutbox } from '../src/supervisor/cloud-outbox.mjs';
import { createDoltMutex } from '../src/supervisor/dolt-mutex.mjs';
import { ROUTE_POLICY } from '../src/supervisor/auth.mjs';
import { EXPORT_MAX_MS } from '../src/supervisor/backlog-export.mjs';
import { BEADS_IDENTITY_PROBE_TIMEOUT_S } from '../fleet-sprint/beads-identity-check.mjs';
import { DOLT_BD_CHECK_TIMEOUT_S } from '../fleet-sprint/dolt-sync.mjs';

// The supervisor's backlog export for the cloud device sync: written only
// while the cloud outbox switch exists, after a push (mutex release), at a
// sprint's end and when asked; a skipped round is made up for.

let dataDir;
let repoRoot;
beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-export-'));
    repoRoot = path.join(dataDir, 'repo');
});
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

const switchOn = () => fs.writeFileSync(cloudOutboxPaths(dataDir).switchFile, '');
const exportFile = () => path.join(cloudOutboxPaths(dataDir).kindDir(BACKLOG_EXPORT_KIND), backlogExportName(repoRoot));

function fakeTimers() {
    const pending = [];
    return {
        pending,
        setTimeout: (fn, ms) => { const h = { fn, ms }; pending.push(h); return h; },
        clearTimeout: (h) => { const i = pending.indexOf(h); if (i >= 0) pending.splice(i, 1); },
        /** Fires every pending timer once (in order). */
        async fire() { const now = pending.splice(0); for (const h of now) h.fn(); await new Promise((r) => setImmediate(r)); },
    };
}

function fakeView(rows = [{ id: 'p-1', title: 'one' }]) {
    const v = {
        rows, asOf: 1000, lastSkip: null, lastError: null, refreshing: false, refreshes: 0,
        /** The next refresh's outcome. */
        next: [],
        snapshot() { return { rows: v.rows, asOf: v.asOf, lastSkip: v.lastSkip, lastError: v.lastError, refreshing: v.refreshing }; },
        forced: [],
        /** Rows only a forced re-list sees (an edit in the clone, not pushed). */
        local: null,
        async refresh(opts = {}) {
            v.refreshes += 1;
            v.forced.push(!!opts.forceList);
            if (opts.forceList && v.local) { v.rows = v.local; v.local = null; }
            const n = v.next.shift();
            if (n?.skip) v.lastSkip = { reason: 'lock busy', at: Date.now() + 1 };
            else if (n?.rows) { v.rows = n.rows; v.lastSkip = null; }
            else v.lastSkip = null;
            v.asOf = Date.now();
            return v.snapshot();
        },
    };
    return v;
}

function fakeRunners(over = {}) {
    const calls = [];
    return {
        calls,
        async runExport({ file, headerLine, signal }) {
            calls.push({ file });
            if (over.runExport) return over.runExport({ file, headerLine, signal });
            fs.writeFileSync(file, `${headerLine}\n{"id":"p-1","title":"one"}\n`);
            return { code: 0, stderr: '', timedOut: false };
        },
        async readPrefix() { return 'p'; },
        async readVersion() { return '1.3.4'; },
        async readTip() { return 'abc123'; },
    };
}

function make(view, runners, timers, extra = {}) {
    return createBacklogExport({
        dataDir, repoRoot, beadsView: view, runners, logger: { log() {}, warn() {} },
        setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
        backlogMember: { get: () => ({ member: { name: 'backlog-x' } }) },
        ...extra,
    });
}

describe('backlog export', () => {
    test('without the switch nothing runs and no file or folder is made', async () => {
        const view = fakeView();
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        assert.equal(be.kick(), false);
        assert.equal(be.sprintEnded(), false);
        assert.equal(timers.pending.length, 0);
        const out = await be.refreshNow();
        assert.equal(out.reason, 'off');
        assert.equal(view.refreshes, 0);
        assert.equal(runners.calls.length, 0);
        assert.equal(fs.existsSync(cloudOutboxPaths(dataDir).dir), false);
    });

    test('a dolt push mutex release triggers a refresh and writes the export (temp name, then rename)', async () => {
        switchOn();
        const view = fakeView();
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        const mutex = createDoltMutex({ onRelease: () => be.kick(), logger: {} });
        const g = await mutex.acquire('s1');
        assert.equal(timers.pending.length, 0);
        mutex.release(g.token);
        assert.equal(timers.pending.length, 1);
        await timers.fire();
        await be.idle();
        const file = exportFile();
        assert.ok(fs.existsSync(file));
        // Written to a temporary name in the same folder, then renamed.
        assert.notEqual(runners.calls[0].file, file);
        assert.equal(path.dirname(runners.calls[0].file), path.dirname(file));
        assert.match(path.basename(runners.calls[0].file), /^\..*\.tmp$/);
        assert.equal(fs.existsSync(runners.calls[0].file), false);
        const [head, row] = fs.readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
        assert.equal(head._type, 'fleet-backlog-export');
        assert.equal(head.workFolder, repoRoot);
        assert.equal(head.member, 'backlog-x');
        assert.equal(head.remoteTip, 'abc123');
        assert.equal(head.bdVersion, '1.3.4');
        assert.equal(head.issuePrefix, 'p');
        assert.equal(row.id, 'p-1');
    });

    test('a reclaimed (crashed) holder is a release too', async () => {
        let t = 0;
        let told = 0;
        const mutex = createDoltMutex({ now: () => t, leaseMs: 10, onRelease: () => { told += 1; }, logger: {} });
        await mutex.acquire('s1');
        t = 100;
        mutex.reclaimExpired();
        assert.equal(told, 1);
    });

    test('a release listener that throws never breaks the release', async () => {
        const mutex = createDoltMutex({ onRelease: () => { throw new Error('boom'); }, logger: {} });
        const g = await mutex.acquire('s1');
        assert.equal(mutex.release(g.token), true);
        assert.equal(mutex.status().held, false);
    });

    test('a skipped round (lock busy) is made up for with backoff until written', async () => {
        switchOn();
        const view = fakeView();
        view.next.push({ skip: true }, { skip: true });
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(view, runners, timers, { retryFirstMs: 5000, retryMaxMs: 20000 });
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(fs.existsSync(exportFile()), false);
        assert.equal(be.status().owed, true);
        assert.equal(timers.pending.length, 1);
        assert.equal(timers.pending[0].ms, 5000);
        await timers.fire();
        await be.idle();
        assert.equal(timers.pending[0].ms, 10000, 'the backoff doubles');
        await timers.fire();
        await be.idle();
        assert.ok(fs.existsSync(exportFile()), 'written at the make-up round');
        assert.equal(be.status().owed, false);
        assert.equal(timers.pending.length, 0);
    });

    test('a failed bd export leaves the export owed and retries', async () => {
        switchOn();
        let fail = true;
        const runners = fakeRunners({ runExport: ({ file, headerLine }) => { if (fail) return { code: 1, stderr: 'database is locked', timedOut: false }; fs.writeFileSync(file, `${headerLine}\n`); return { code: 0 }; } });
        const timers = fakeTimers();
        const be = make(fakeView(), runners, timers);
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(fs.existsSync(exportFile()), false);
        assert.equal(timers.pending.length, 1);
        fail = false;
        await timers.fire();
        await be.idle();
        assert.ok(fs.existsSync(exportFile()));
    });

    test('an export stopped at its time limit leaves no file and pauses for a doubling time', async () => {
        switchOn();
        const runners = fakeRunners({ runExport: ({ file, headerLine }) => { fs.writeFileSync(file, `${headerLine}\n{"id":"p-1"`); return { code: null, timedOut: true }; } });
        const timers = fakeTimers();
        const be = make(fakeView(), runners, timers, { pauseFirstMs: 300000 });
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(fs.existsSync(exportFile()), false);
        assert.deepEqual(fs.readdirSync(path.dirname(exportFile())), [], 'no temporary file left');
        assert.equal(timers.pending[0].ms, 300000);
    });

    test('unchanged rows after a push write nothing; a sprint end writes once more anyway', async () => {
        switchOn();
        const view = fakeView();
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 1);
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 1, 'same rows: no new export');
        // A refresh asked by the fleet server says when the unchanged backlog was confirmed.
        view.asOf = 0;
        const out = await be.refreshNow();
        assert.equal(out.reason, 'unchanged');
        assert.equal(out.workFolder, repoRoot);
        assert.ok(Date.parse(out.checkedAt) >= Date.now() - 5000, out.checkedAt);
        assert.equal(runners.calls.length, 1);
        be.sprintEnded();
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 2, 'the end of a sprint writes the file once more');
    });

    test('temporary files a stopped or crashed write left behind are removed at start and at each round', async () => {
        switchOn();
        const kindDir = cloudOutboxPaths(dataDir).kindDir(BACKLOG_EXPORT_KIND);
        fs.mkdirSync(kindDir, { recursive: true });
        const left = path.join(kindDir, '.old.jsonl.999999.tmp');
        fs.writeFileSync(left, 'partial');
        const keep = path.join(kindDir, 'other.jsonl');
        fs.writeFileSync(keep, '{}');
        const view = fakeView();
        const timers = fakeTimers();
        const be = make(view, fakeRunners(), timers);
        assert.equal(fs.existsSync(left), false, 'removed at start');
        fs.writeFileSync(left, 'partial');
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(fs.existsSync(left), false, 'removed at a round');
        assert.equal(fs.existsSync(keep), true, 'a finished file stays');
        assert.deepEqual(fs.readdirSync(kindDir).filter((f) => f.endsWith('.tmp')), []);
    });

    test('an edit in the clone not yet pushed: a push trigger does not re-list, the fleet server\'s round and a sprint end do, and export it', async () => {
        switchOn();
        const view = fakeView();
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 1);
        assert.deepEqual(view.forced, [false]);
        view.local = [{ id: 'p-1', title: 'one' }, { id: 'p-2', title: 'local only' }];
        const out = await be.refreshNow();
        assert.equal(out.written, true, JSON.stringify(out));
        assert.equal(view.forced.at(-1), true);
        assert.equal(runners.calls.length, 2);
        be.sprintEnded();
        await timers.fire();
        await be.idle();
        assert.equal(view.forced.at(-1), true);
    });

    test('exportIdle() resolves at once without an export, and only after a running export ends', async () => {
        switchOn();
        const view = fakeView();
        let finish;
        let started;
        const startedP = new Promise((r) => { started = r; });
        const runners = fakeRunners({
            runExport: ({ file, headerLine }) => new Promise((resolve) => {
                started();
                finish = () => { fs.writeFileSync(file, `${headerLine}\n`); resolve({ code: 0, stderr: '', timedOut: false }); };
            }),
        });
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        await be.exportIdle();
        be.kick();
        await timers.fire();
        await startedP;
        let idle = false;
        const p = be.exportIdle().then(() => { idle = true; });
        await new Promise((r) => setImmediate(r));
        assert.equal(idle, false, 'waits for the running export');
        finish();
        await p;
        assert.equal(idle, true);
        await be.idle();
    });

    test('one sprint end seen twice (child exit, then the watchdog) exports once', async () => {
        switchOn();
        const view = fakeView();
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        assert.equal(be.sprintEnded('s-1'), true);
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 1);
        assert.equal(be.sprintEnded('s-1'), false, 'the second sighting is not counted');
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 1);
        assert.equal(be.sprintEnded('s-2'), true, 'another sprint counts');
    });

    test('every refresh answer names the clone, a busy round too (real refreshNow through the route)', async () => {
        switchOn();
        const view = fakeView();
        view.next.push({ skip: true });
        const be = make(view, fakeRunners(), fakeTimers());
        const routes = {};
        registerBacklogExportRoutes({ route: (m, p, h) => { routes[`${m} ${p}`] = h; } }, be, { sendJson: (res, code, body) => { res.code = code; res.body = body; } });
        const res = {};
        await routes['POST /api/cloud-backlog-export/refresh']({}, res);
        assert.equal(res.code, 200);
        assert.match(res.body.reason, /skipped/);
        assert.equal(res.body.workFolder, repoRoot);
        await be.stop();
    });

    test('a new bd version rewrites the export at the next requested round, although the backlog did not change', async () => {
        switchOn();
        const view = fakeView();
        let version = '1.3.4';
        const runners = fakeRunners();
        runners.readVersion = async () => version;
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 1);
        assert.equal((await be.refreshNow()).reason, 'unchanged');
        version = '1.3.5';
        const out = await be.refreshNow();
        assert.equal(out.written, true, JSON.stringify(out));
        const file = path.join(cloudOutboxPaths(dataDir).kindDir(BACKLOG_EXPORT_KIND), backlogExportName(repoRoot));
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8').split('\n')[0]).bdVersion, '1.3.5');
        // A write that fails leaves the new version owed, also when nothing else asks for a write.
        version = '1.3.6';
        const runExport = runners.runExport;
        runners.runExport = async () => ({ code: 1, stderr: 'disk full', timedOut: false });
        assert.equal((await be.refreshNow()).written, false);
        runners.runExport = runExport;
        assert.equal((await be.refreshNow()).written, true, 'the new version is still written');
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8').split('\n')[0]).bdVersion, '1.3.6');
        await be.stop();
    });

    test('runBd gives up on a process that outlives the kill (no close event), so a timeout or stop always ends', async () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stdout.destroy = () => {};
        child.stderr = new EventEmitter(); child.stderr.destroy = () => {};
        let killed = 0;
        const started = Date.now();
        // runBd's timers do not hold the process open (the server does); this test must.
        const keep = setInterval(() => {}, 1000);
        const r = await runBd(['export'], { cwd: dataDir, maxMs: 20, spawnFn: () => child, killFn: () => { killed += 1; }, giveUpMs: 50 }).finally(() => clearInterval(keep));
        assert.equal(killed, 1);
        assert.equal(r.timedOut, true);
        assert.equal(r.code, null);
        assert.match(r.stderr, /given up/);
        assert.ok(Date.now() - started < 5000);
    });

    test('exportIdle() never waits longer than the export limit plus the give-up and a margin', async () => {
        switchOn();
        const view = fakeView();
        let started;
        const startedP = new Promise((r) => { started = r; });
        const runners = fakeRunners({ runExport: () => { started(); return new Promise(() => {}); } });
        const timers = fakeTimers();
        const be = make(view, runners, timers, { exportMaxMs: 20, killGiveUpMs: 20, idleMarginMs: 20 });
        be.kick();
        await timers.fire();
        await startedP;
        const t0 = Date.now();
        const keep = setInterval(() => {}, 1000);
        await be.exportIdle().finally(() => clearInterval(keep));
        assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
    });

    test('a stop during an export kills it (its signal aborts) and leaves no temporary file and no export', async () => {
        switchOn();
        const view = fakeView();
        let started;
        const startedP = new Promise((r) => { started = r; });
        let abortedSeen = false;
        const runners = fakeRunners({
            runExport: ({ file, headerLine, signal }) => new Promise((resolve) => {
                fs.writeFileSync(file, `${headerLine}\n`);
                started();
                signal.addEventListener('abort', () => { abortedSeen = true; resolve({ code: null, stderr: 'killed', timedOut: false }); }, { once: true });
            }),
        });
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        be.kick();
        await timers.fire();
        await startedP;
        await be.stop();
        assert.equal(abortedSeen, true, 'the running export was told to stop');
        const kindDir = cloudOutboxPaths(dataDir).kindDir(BACKLOG_EXPORT_KIND);
        assert.deepEqual(fs.readdirSync(kindDir), [], 'no temporary file and no export');
        assert.equal(be.kick(), false, 'stopped');
    });

    test('a sprint end during a write is not lost: the next round writes again although nothing changed', async () => {
        switchOn();
        const view = fakeView();
        let release;
        let first = true;
        const runners = fakeRunners({
            runExport: async ({ file, headerLine }) => {
                if (first) { first = false; await new Promise((r) => { release = r; }); }
                fs.writeFileSync(file, `${headerLine}\n{"id":"p-1"}\n`);
                return { code: 0, stderr: '', timedOut: false };
            },
        });
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        be.kick();
        await timers.fire();
        for (let i = 0; i < 50 && !release; i++) await new Promise((r) => setImmediate(r));
        assert.ok(release, 'the first export is running');
        be.sprintEnded();
        release();
        await be.idle();
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 2, 'the forced export after the sprint end ran');
    });

    test('a change another refresh already picked up (the dashboard) is still exported', async () => {
        switchOn();
        const view = fakeView();
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        be.kick();
        await timers.fire();
        await be.idle();
        // The dashboard's refresh re-listed the pushed change before the release round ran.
        view.rows = [{ id: 'p-1', title: 'one' }, { id: 'p-2', title: 'two' }];
        be.kick();
        await timers.fire();
        await be.idle();
        assert.equal(runners.calls.length, 2);
    });

    test('a trigger while a round runs gets one more round', async () => {
        switchOn();
        const view = fakeView();
        let release;
        const gate = new Promise((r) => { release = r; });
        let n = 0;
        const runners = fakeRunners({ runExport: async ({ file, headerLine }) => { n += 1; if (n === 1) await gate; fs.writeFileSync(file, `${headerLine}\n`); return { code: 0 }; } });
        const timers = fakeTimers();
        const be = make(view, runners, timers);
        be.kick();
        await timers.fire();
        view.next.push({ rows: [{ id: 'p-9' }] });
        be.kick();
        release();
        await be.idle();
        await timers.fire();
        await be.idle();
        assert.equal(n, 2);
        assert.equal(be.status().owed, false);
    });

    test('the switch removed during the export leaves no file', async () => {
        switchOn();
        const runners = fakeRunners({ runExport: ({ file, headerLine }) => { fs.writeFileSync(file, `${headerLine}\n`); fs.rmSync(cloudOutboxPaths(dataDir).switchFile); return { code: 0 }; } });
        const timers = fakeTimers();
        const be = make(fakeView(), runners, timers);
        await be.refreshNow();
        assert.equal(fs.existsSync(exportFile()), false);
        assert.deepEqual(fs.readdirSync(path.dirname(exportFile())), []);
    });

    test('switch present and no file: the export is owed even without a change', async () => {
        switchOn();
        const runners = fakeRunners();
        const timers = fakeTimers();
        const be = make(fakeView(), runners, timers);
        const out = await be.refreshNow();
        assert.equal(out.written, true);
        fs.rmSync(exportFile());
        const again = await be.refreshNow();
        assert.equal(again.written, true, 'a missing file is written again');
    });

    test('the switch gone: a left export file is removed', async () => {
        switchOn();
        const timers = fakeTimers();
        const be = make(fakeView(), fakeRunners(), timers);
        await be.refreshNow();
        assert.ok(fs.existsSync(exportFile()));
        fs.rmSync(cloudOutboxPaths(dataDir).switchFile);
        await be.refreshNow();
        assert.equal(fs.existsSync(exportFile()), false);
    });

    test('the refresh route is local-only and answers after the round', async () => {
        assert.ok(ROUTE_POLICY.some((r) => r.method === 'POST' && r.path === '/api/cloud-backlog-export/refresh' && r.min === 'local-only'));
        const routes = {};
        registerBacklogExportRoutes({ route: (m, p, h) => { routes[`${m} ${p}`] = h; } }, { refreshNow: async () => ({ written: true }), status: () => ({}) }, { sendJson: (res, code, body) => { res.code = code; res.body = body; } });
        const res = {};
        await routes['POST /api/cloud-backlog-export/refresh']({}, res);
        assert.equal(res.code, 200);
        assert.equal(res.body.written, true);
    });

    test('the outbox refuses names outside its convention', async () => {
        switchOn();
        const ob = createCloudOutbox({ dataDir });
        await assert.rejects(ob.write('backlog', '../x', async () => ({ ok: true })), TypeError);
    });
});

describe('a sprint command outlasts a running export', () => {
    // bd waits on the beads lock while the export holds it, up to the export's
    // limit; a sprint probe that gave up before that would fail a launch.
    test('the beads identity probes wait longer than the export limit plus their own run', () => {
        assert.ok(BEADS_IDENTITY_PROBE_TIMEOUT_S * 1000 >= EXPORT_MAX_MS * 2, `${BEADS_IDENTITY_PROBE_TIMEOUT_S} s vs export limit ${EXPORT_MAX_MS} ms`);
    });
    test('the bd reads of the push-landed and prune+flatten checks wait longer than the export limit plus their own run', () => {
        assert.ok(DOLT_BD_CHECK_TIMEOUT_S * 1000 >= EXPORT_MAX_MS * 2, `${DOLT_BD_CHECK_TIMEOUT_S} s vs export limit ${EXPORT_MAX_MS} ms`);
    });
});
