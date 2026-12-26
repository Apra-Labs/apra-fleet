// Sprint orders of the cloud, the supervisor's part: at most one process per
// order whatever happens between the steps, a stop that says `ended` only when
// the process is gone, and nothing at all for local sprints. The sprint
// process is a small sleeper; nothing here runs a sprint.
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSprintController } from '../src/supervisor/api.mjs';
import { CLOUD_ORDERS_FILENAME, createCloudOrders, registerCloudOrderRoutes, requirementsFileProblem } from '../src/supervisor/cloud-orders.mjs';
import { createHistory, HISTORY_EVENTS } from '../src/supervisor/history.mjs';
import { createLedger } from '../src/supervisor/ledger.mjs';
import { findSprintChild } from '../src/supervisor/process-identity.mjs';
import { createReconciler, isPidAlive, killPid } from '../src/supervisor/reconcile.mjs';
import { createSpawner } from '../src/supervisor/spawner.mjs';
import { resolveSprintLogPath } from '../src/supervisor/spawner.mjs';
import { createSupervisor } from '../src/supervisor/server.mjs';
import { getTerminalRunStatePath } from '@apralabs/apra-fleet-workflow/viewer/run-state-paths';
import { defaultHasTerminalState } from '../src/supervisor/watchdog.mjs';
import { createProcessTracker } from './helpers/owned-pids.mjs';

const ORDER = '01KDXR8N0000000000000000A1';
const ORDER2 = '01KDXR8N0000000000000000A2';
const SPRINT = `cloud-${ORDER}`;
const quiet = { log() {}, warn() {}, error() {} };
const procs = createProcessTracker();
const dirs = [];
let dir;
let spawns;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-orders-')); dirs.push(dir); spawns = []; fs.writeFileSync(path.join(dir, 'sleeper.mjs'), 'setInterval(() => {}, 1000);'); });
afterEach(() => { procs.killAll(); });
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

/** A supervisor on the files of `dir`: a second call is a restart. */
async function boot({ ledger: overLedger = {}, orders: over = {}, controller: overController = {}, spawnFails = false, terminal = {} } = {}) {
    const ledger = createLedger({ dataDir: dir, logger: quiet });
    await ledger.start();
    const history = createHistory({ dataDir: dir });
    await history.start();
    Object.assign(ledger, overLedger(ledger));
    const spawner = createSpawner({
        basePort: 19781, // not the default: other test files probe it at the same time
        command: process.execPath, cliPath: path.join(dir, 'sleeper.mjs'), dataDir: dir, logger: quiet,
        spawn: (cmd, args, opts) => { spawns.push(args); if (spawnFails) throw new Error('no process'); const child = spawn(cmd, args, opts); procs.track(child); return child; },
    });
    const reconciler = createReconciler({ ledger, history, killPid, logger: quiet, endPrompts: async ({ members }) => ({ endedAt: 't', members: members.map((member) => ({ member, outcome: 'not_running' })), notEnded: [] }) });
    let orders;
    const controller = createSprintController({ ledger, spawner, history, listMembers: () => ({ members: [{ name: 'doer1' }, { name: 'rev1' }] }), isOrderSprint: (id) => orders.isOrderSprint(id), hasTerminalState: () => null, ...overController });
    orders = createCloudOrders({ controller, ledger, history, reconciler, dataDir: dir, repoRoot: dir, logger: quiet, backlogMember: { get: () => ({ status: 'ready', member: { name: 'sup' } }) }, readTerminalState: (id) => terminal[id] ?? null, checkRequirementsFile: async () => null, ...over });
    await orders.start();
    return { ledger, history, controller, reconciler, orders };
}
const noChange = () => ({});
const up = (over = {}) => boot({ ledger: noChange, ...over });
const request = (over = {}) => ({ runId: 'run-1', supervisor: 'sup', launch: { issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' }, ...over });
async function start(s, orderId = ORDER, over = {}) {
    const { storeId } = await s.orders.check(orderId, request(over));
    return s.orders.startSprint(orderId, { ...request(over), storeId });
}
const code = (c) => (err) => { assert.equal(err.code, c); return true; };
const storeFile = () => path.join(dir, CLOUD_ORDERS_FILENAME);

describe('a start', () => {
    test('one process, under the id of the order, with a normal reservation; the same request again starts nothing', async () => {
        const s = await up();
        assert.deepEqual(await start(s), { phase: 'running', sprintId: SPRINT });
        assert.equal(spawns.length, 1);
        assert.equal(spawns[0][spawns[0].indexOf('--run-id') + 1], SPRINT);
        assert.equal(spawns[0].includes('--budget'), false);
        const entry = s.ledger.get(SPRINT);
        assert.deepEqual([entry.members, entry.issueRoots, isPidAlive(entry.childPid)], [['doer1'], ['p-1'], true]);
        assert.deepEqual(await start(s), { phase: 'running', sprintId: SPRINT });
        assert.equal((await (await up()).orders.state(ORDER)).phase, 'running');
        assert.equal(spawns.length, 1);
    });

    test('ten requests at the same time: one process, one answer', async () => {
        const s = await up();
        const { storeId } = await s.orders.check(ORDER, request());
        const answers = await Promise.all(Array.from({ length: 10 }, () => s.orders.startSprint(ORDER, { ...request(), storeId })));
        assert.equal(spawns.length, 1);
        assert.ok(answers.every((a) => a.sprintId === SPRINT && a.phase === 'running'));
    });

    test('two orders of one run at the same time: one process', async () => {
        const s = await up();
        const { storeId } = await s.orders.check(ORDER, request());
        const second = { ...request(), launch: { ...request().launch, members: ['rev1'], issue: 'p-2', branch: 'feat/y' }, storeId };
        const r = await Promise.allSettled([s.orders.startSprint(ORDER, { ...request(), storeId }), s.orders.startSprint(ORDER2, second)]);
        assert.equal(spawns.length, 1);
        assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
        assert.equal(r.find((x) => x.status === 'rejected').reason.code, 'already_started');
    });

    test('the process could not be created: not started, for good', async () => {
        const s = await up({ spawnFails: true });
        await assert.rejects(start(s));
        assert.equal((await s.orders.state(ORDER)).phase, 'not_started');
        const again = await up();
        assert.equal((await start(again)).phase, 'not_started');
        assert.equal(spawns.length, 1);
    });

    test('the order cannot be written down: nothing is started', async () => {
        const s = await up();
        const { storeId } = await s.orders.check(ORDER, request());
        const fsp = await import('node:fs/promises');
        const s2 = await up({ orders: { fs: { ...fsp.default, writeFile: async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } } } });
        await assert.rejects(s2.orders.startSprint(ORDER, { ...request(), storeId }), /full/);
        assert.equal(spawns.length, 0);
        assert.equal((await s2.orders.state(ORDER)).phase, 'none');
    });

    test('a field outside the list, another supervisor, a wrong id: refused', async () => {
        const s = await up();
        for (const extra of ['overrideRelaunchGate', 'allowMissingMembers', 'tierOverrides', 'decisionNotify', 'kb']) {
            await assert.rejects(s.orders.check(ORDER, request({ launch: { ...request().launch, [extra]: true } })), code('request_invalid'));
        }
        await assert.rejects(s.orders.check(ORDER, request({ supervisor: 'another' })), code('supervisor_other'));
        await assert.rejects(s.orders.check('../../x', request()), code('request_invalid'));
        await assert.rejects(s.orders.check(ORDER, request({ retryFailed: 'yes' })), code('request_invalid'));
        assert.equal(fs.existsSync(storeFile()), false);
    });

    test('a member another sprint uses: the finding of the normal launch, nothing started', async () => {
        const s = await up();
        await s.ledger.claim('local-1', { members: ['doer1'], issueRoots: ['p-9'], childPid: process.pid });
        const { ok, findings } = await s.orders.check(ORDER, request());
        assert.equal(ok, false);
        assert.ok(findings.some((f) => f.code === 'member_in_use' && f.level === 'error'));
        await assert.rejects(start(s), (err) => err.findings.some((f) => f.code === 'member_in_use'));
        assert.equal(spawns.length, 0);
        assert.equal((await s.orders.state(ORDER)).phase, 'none');
    });
});

test('a local start takes the member while the order is written down: the local one stays, the order starts nothing and can be asked again', async () => {
    const fsp = (await import('node:fs/promises')).default;
    let writes = 0;
    let s;
    const writeFile = async (...a) => {
        if (++writes === 2) await s.ledger.claim('local-1', { members: ['Doer1'], issueRoots: ['p-9'], childPid: process.pid });
        return fsp.writeFile(...a);
    };
    s = await up({ orders: { fs: { ...fsp, writeFile } } });
    await assert.rejects(start(s), (err) => err.code === 'member_in_use' && err.findings[0].code === 'member_in_use');
    assert.deepEqual([spawns.length, (await s.orders.state(ORDER)).phase, s.ledger.list().map((r) => r.sprintId)], [0, 'none', ['local-1']]);
    await s.ledger.release('local-1');
    assert.equal((await start(s)).phase, 'running');
});

describe('a supervisor that is killed', () => {
    const never = () => new Promise(() => {});
    /** Starts, and lets everything after the point hang for ever: what is on disk then is all there is. */
    async function killedAt(point) {
        let reached;
        const at = new Promise((r) => { reached = r; });
        const hang = async () => { reached(); return never(); };
        const fsp = (await import('node:fs/promises')).default;
        let writes = 0;
        const s = await boot({
            ledger: point === 'before the reservation' ? () => ({ claim: hang }) : noChange,
            orders: point === 'before the pid is written' ? { fs: { ...fsp, writeFile: (...a) => (++writes === 3 ? hang() : fsp.writeFile(...a)) } } : {},
            controller: point === 'before the spawn' ? { spawner: { spawnSprint: hang } } : {},
        });
        const { storeId } = await s.orders.check(ORDER, request());
        void s.orders.startSprint(ORDER, { ...request(), storeId }).catch(() => {});
        await at;
        return storeId;
    }

    test('after the note, before the spawn: not started, and never started later', async () => {
        const storeId = await killedAt('before the spawn');
        const s = await up();
        assert.equal((await s.orders.state(ORDER)).phase, 'not_started');
        assert.equal((await s.orders.startSprint(ORDER, { ...request(), storeId })).phase, 'not_started');
        assert.equal(spawns.length, 0);
    });

    for (const point of ['before the pid is written', 'before the reservation']) {
        test(`after the spawn, ${point}: the process is found by its --run-id and gets its reservation`, async () => {
            const storeId = await killedAt(point);
            assert.equal(spawns.length, 1);
            const s = await up();
            assert.ok(s.ledger.get(SPRINT), 'reserved before anybody asks');
            assert.equal((await s.orders.startSprint(ORDER, { ...request(), storeId })).phase, 'running');
            assert.equal(spawns.length, 1);
            const entry = s.ledger.get(SPRINT);
            assert.deepEqual([entry.members, isPidAlive(entry.childPid)], [['doer1'], true]);
            const r = await s.orders.stopRun('run-1');
            assert.equal(r.ended, true);
            assert.equal(isPidAlive(entry.childPid), false);
        });
    }

    test('the processes cannot be listed: unknown, not started again, and a stop does not say ended', async () => {
        const storeId = await killedAt('before the reservation');
        const s = await up({ orders: { findChild: async () => ({ ok: false }) } });
        assert.equal((await s.orders.startSprint(ORDER, { ...request(), storeId })).phase, 'unknown');
        assert.equal((await s.orders.stopRun('run-1')).ended, false);
        assert.equal(spawns.length, 1);
    });

    test('a damaged file is never replaced: every order waits, a local start works as before', async () => {
        fs.writeFileSync(storeFile(), '{"version":1,');
        const said = [];
        const s = await up({ orders: { logger: { ...quiet, error: (m) => said.push(m) } } });
        await assert.rejects(s.orders.check(ORDER, request()), code('orders_damaged'));
        await assert.rejects(s.orders.stopRun('run-1'), code('orders_damaged'));
        const seen = s.orders.overview();
        assert.deepEqual([seen.damaged, seen.supervisor], [storeFile(), 'sup']);
        assert.match(said.join(), /cloud-orders\.json cannot be used.*delete the file, and restart the supervisor/);
        assert.equal(fs.readFileSync(storeFile(), 'utf8'), '{"version":1,');
        const local = await s.controller.launch({ issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' });
        assert.ok(s.ledger.get(local.sprintId));
    });
    test('a record that is no record does not keep the supervisor from starting', async () => {
        fs.writeFileSync(storeFile(), JSON.stringify({ version: 1, storeId: 's', orders: { [ORDER]: null }, stoppedRuns: {} }));
        const s = await up();
        assert.ok((await s.controller.launch({ issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' })).sprintId);
    });
    test('a start of the supervisor looks for the process of a cut-off start only, and once', async () => {
        const storeId = await killedAt('before the reservation');
        fs.rmSync(path.join(dir, 'sleeper.mjs'));
        procs.killAll();
        const pid = spawns.length;
        assert.equal(pid, 1);
        const doc = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
        doc.orders[ORDER2] = { orderId: ORDER2, runId: 'old', sprintId: `cloud-${ORDER2}`, phase: 'started', at: 't', claim: { members: ['x'] } };
        // Both have a run log and nothing else.
        fs.writeFileSync(resolveSprintLogPath(dir, `cloud-${ORDER2}`), '');
        fs.writeFileSync(storeFile(), JSON.stringify(doc));
        const looked = [];
        const over = { orders: { findChild: async (id) => { looked.push(id); return { ok: true, pid: null }; } } };
        const s = await up(over);
        assert.deepEqual(looked, [SPRINT]);
        await up(over);
        assert.deepEqual(looked, [SPRINT]);
        assert.deepEqual(await (await up(over)).orders.startSprint(ORDER, { ...request(), storeId }), { phase: 'ended', sprintId: SPRINT, end: null });
        assert.ok(s);
    });
    test('the supervisor gives a cut-off start its reservation back before it adopts the running sprints', () => {
        const text = fs.readFileSync(new URL('../bin/serve.mjs', import.meta.url), 'utf8');
        const at = ['await history.start();', 'await cloudOrders.start();', 'await readopter.readopt();'].map((x) => text.indexOf(x));
        assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], String(at));
    });
    test('looking for a process fails with an error: the supervisor starts all the same', async () => {
        await killedAt('before the reservation');
        const s = await up({ orders: { findChild: async () => { throw new Error('x'); } } });
        assert.equal(s.orders.overview().supervisor, 'sup');
    });
    test('no member: a supervisor without a backlog is told apart from one that is not ready yet', async () => {
        for (const [state, expected] of [[{ noBacklog: true }, true], [{}, undefined]]) {
            const s = await up({ orders: { backlogMember: { get: () => ({ status: 'degraded', member: null, reason: 'x', ...state }) } } });
            assert.deepEqual([s.orders.overview().supervisor, s.orders.overview().noBacklog], [null, expected]);
        }
    });
    test('another file than the one of the check: nothing is started', async () => {
        const storeId = await killedAt('before the spawn');
        fs.rmSync(storeFile());
        const s = await up();
        await assert.rejects(s.orders.startSprint(ORDER, { ...request(), storeId }), code('orders_unavailable'));
        assert.equal(spawns.length, 0);
    });
});

describe('a stop', () => {
    test('ends the process, frees the members, and refuses a start of the run that comes later; again: the same answer', async () => {
        const s = await up();
        await start(s);
        const { childPid } = s.ledger.get(SPRINT);
        for (let i = 0; i < 2; i++) {
            const r = await s.orders.stopRun('run-1');
            assert.equal(r.ended, true);
            assert.deepEqual(r.sprints.map((x) => [x.sprintId, x.stop.notEnded]), [[SPRINT, []]]);
        }
        assert.equal(isPidAlive(childPid), false);
        assert.equal(s.ledger.get(SPRINT), undefined);
        const st = await s.orders.state(ORDER);
        assert.deepEqual([st.phase, st.end.terminalReason], ['ended', 'stopped']);
        const later = await up();
        await assert.rejects(start(later, ORDER2), code('stopped'));
    });

    test('a run nobody started here: ended, and a later start is refused, also after a restart', async () => {
        await (await up()).orders.stopRun('run-1');
        const s = await up();
        await assert.rejects(start(s), code('stopped'));
        assert.equal(spawns.length, 0);
    });

    test('while the start is still in its checks: no process appears', async () => {
        let go;
        const gate = new Promise((r) => { go = r; });
        const s = await up({ controller: { beforeLaunch: () => gate } });
        const { storeId } = await s.orders.check(ORDER, request());
        const started = s.orders.startSprint(ORDER, { ...request(), storeId });
        await new Promise((r) => setTimeout(r, 50));
        const stopped = s.orders.stopRun('run-1');
        await new Promise((r) => setTimeout(r, 50));
        go();
        await assert.rejects(started, code('stopped'));
        assert.equal((await stopped).ended, true);
        assert.equal(spawns.length, 0);
    });

    test('a process that cannot be verified is not killed, and the stop does not say ended, also the second time', async () => {
        const s = await up({ orders: { verifyChild: async () => ({ status: 'unverifiable' }) } });
        await start(s);
        for (let i = 0; i < 2; i++) assert.equal((await s.orders.stopRun('run-1')).ended, false);
    });

    test('a pid that belongs to another process now is left alone', async () => {
        const s = await up();
        await start(s);
        const own = s.ledger.get(SPRINT).childPid;
        const other = procs.track(spawn(process.execPath, [path.join(dir, 'sleeper.mjs'), '--run-id', 'someone-else'], { stdio: 'ignore', windowsHide: true }));
        await killPid(own, { sprintId: SPRINT });
        while (isPidAlive(own)) await new Promise((r) => setTimeout(r, 20));
        const doc = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
        doc.orders[ORDER].pid = other;
        fs.writeFileSync(storeFile(), JSON.stringify(doc));
        await s.ledger.release(SPRINT);
        const again = await up();
        assert.equal((await again.orders.stopRun('run-1')).ended, true);
        assert.equal(isPidAlive(other), true);
    });

    test('the file was lost while the sprint ran: not started again, and stopped by the order id the caller knows', async () => {
        const s = await up();
        const { storeId } = await s.orders.check(ORDER, request());
        await s.orders.startSprint(ORDER, { ...request(), storeId });
        const { childPid } = s.ledger.get(SPRINT);
        for (const reserved of [true, false]) {
            fs.rmSync(storeFile(), { force: true });
            if (!reserved) { await s.ledger.release(SPRINT); fs.mkdirSync(path.dirname(resolveSprintLogPath(dir, SPRINT)), { recursive: true }); fs.closeSync(fs.openSync(resolveSprintLogPath(dir, SPRINT), 'a')); }
            const again = await up();
            assert.equal((await again.orders.state(ORDER)).phase, 'running');
            await assert.rejects(start(again), code('already_started'));
            if (reserved) { assert.deepEqual(again.orders.overview().strays, [SPRINT]); continue; }
            assert.equal((await again.orders.stopRun('run-1', [ORDER])).ended, true);
            assert.equal(isPidAlive(childPid), false);
        }
        assert.equal(spawns.length, 1);
    });

    for (const [what, found, ended] of [['runs', null, true], ['cannot be looked for', { ok: false }, false]]) {
        test(`the data folder was lost and the sprint ${what}: ${ended ? 'found by its --run-id and ended' : 'not said to have ended'}`, async () => {
            const s = await up();
            await start(s);
            const { childPid } = s.ledger.get(SPRINT);
            // A new, empty folder in its place (the old one still has the open log).
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-orders-'));
            dirs.push(dir);
            const again = await up(found ? { orders: { findChild: async () => found } } : {});
            const r = await again.orders.stopRun('run-1', [ORDER]);
            assert.deepEqual([r.ended, r.sprints.map((x) => x.sprintId), isPidAlive(childPid)], [ended, ended ? [SPRINT] : [], !ended]);
        });
    }

    for (const [what, state, found, ended] of [
        ['with a result, and no such sprint among the processes', true, { ok: true, pid: null }, true],
        ['with a result, but the processes cannot be listed', true, { ok: false }, false],
        ['without a result', false, { ok: true, pid: null }, false],
    ]) {
        test(`its pid belongs to a process that cannot be read, ${what}: ended ${ended}`, async () => {
            const s = await up({ orders: { verifyChild: async () => ({ status: 'unverifiable' }), findChild: async () => found, readTerminalState: () => (state ? { status: 'success' } : null) } });
            await start(s);
            assert.equal((await s.orders.stopRun('run-1')).ended, ended);
        });
    }
    test('its process survives the kill: not said to have ended', async () => {
        const s = await up({ orders: { verifyChild: async () => ({ status: 'match' }), kill: async () => {}, killWaitMs: 50 } });
        await start(s);
        assert.equal((await s.orders.stopRun('run-1')).ended, false);
    });

    test('stopped with the dashboard: the saved run state says cancelled, with its sentence as the reason', async () => {
        const env = { FLEET_WORKFLOW_DATA_DIR: dir, APRA_FLEET_DATA_DIR: dir };
        const file = getTerminalRunStatePath(SPRINT, env);
        assert.ok(path.resolve(file).startsWith(path.resolve(dir)), file);
        const s = await up({ orders: { readTerminalState: (id) => defaultHasTerminalState(id, undefined, env) } });
        await start(s);
        // The file as the viewer saves it when the sprint process ends.
        const why = 'Stop requested via dashboard /stop endpoint';
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ status: 'cancelled', terminalReason: why, startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:10:00.000Z', result: undefined, extensions: { terminal: null }, stats: { calls: 3 } }));
        const { phase, end } = await s.orders.state(ORDER);
        assert.deepEqual([phase, end], ['ended', { status: 'cancelled', verdict: null, terminalReason: why, prUrl: null, endedAt: '2026-01-01T00:10:00.000Z' }]);
    });

    test('ends the sprints of its own run only', async () => {
        const s = await up();
        await start(s);
        await start(s, ORDER2, { runId: 'run-2', launch: { ...request().launch, issue: 'p-2', members: ['rev1'], branch: 'feat/y' } });
        assert.deepEqual((await s.orders.stopRun('run-1')).sprints.map((x) => x.sprintId), [SPRINT]);
        assert.ok(isPidAlive(s.ledger.get(`cloud-${ORDER2}`).childPid));
    });

    test('while the process of the start is being created: it waits for that, then ends it', async () => {
        let go;
        const gate = new Promise((r) => { go = r; });
        const s = await up({ ledger: (l) => { const claim = l.claim.bind(l); return { claim: async (...a) => { await gate; return claim(...a); } }; } });
        const started = start(s);
        while (spawns.length === 0) await new Promise((r) => setTimeout(r, 10));
        let done = false;
        const stopped = s.orders.stopRun('run-1').then((r) => { done = true; return r; });
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(done, false);
        go();
        assert.equal((await started).phase, 'running');
        const r = await stopped;
        assert.deepEqual([r.ended, r.sprints.length, s.ledger.get(SPRINT)], [true, 1, undefined]);
    });

    test('never touches a local sprint', async () => {
        const s = await up();
        const local = await s.controller.launch({ issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' });
        await s.orders.stopRun('run-1');
        await s.orders.stopRun(local.sprintId);
        assert.ok(isPidAlive(s.ledger.get(local.sprintId).childPid));
    });
});

describe('the last start of an item failed', () => {
    const fail = (s, sprintId, root = 'p-1') => s.history.record({ sprintId, event: HISTORY_EVENTS.LAUNCH_FAILED, issueRoots: [root], members: ['doer1'] });
    const body = { issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' };

    test('an order is refused with the items; with retryFailed that order starts, the next one asks again', async () => {
        const s = await up();
        await fail(s, 'local-1');
        await assert.rejects(start(s), (err) => { assert.deepEqual([err.code, err.failedItems], ['last_start_failed', ['p-1']]); return true; });
        assert.equal((await start(s, ORDER, { retryFailed: true })).phase, 'running');
        assert.equal(spawns.length, 1);
        await s.orders.stopRun('run-1');
        await fail(s, 'local-2');
        await assert.rejects(start(s, ORDER2, { runId: 'run-2' }), code('last_start_failed'));
    });

    for (const how of ['its process could not be created', 'the supervisor was killed before the spawn']) {
        test(`${how}: the next order asks, a confirmed one starts, a local start never asks`, async () => {
            if (how.startsWith('its')) await assert.rejects(start(await up({ spawnFails: true })));
            else { await assert.rejects(start(await up({ spawnFails: true }))); const doc = JSON.parse(fs.readFileSync(storeFile(), 'utf8')); doc.orders[ORDER].phase = 'starting'; delete doc.orders[ORDER].failed; fs.rmSync(resolveSprintLogPath(dir, SPRINT), { force: true }); fs.writeFileSync(storeFile(), JSON.stringify(doc)); }
            const s = await up();
            await assert.rejects(start(s, ORDER2, { runId: 'run-2' }), (err) => { assert.deepEqual([err.code, err.failedItems], ['last_start_failed', ['p-1']]); return true; });
            const local = await s.controller.launch(body);
            await s.reconciler.forceRelease(local.sprintId, { by: 't', reason: 't' });
            // That one was the last start since then, and it did not fail.
            await start(s, ORDER2, { runId: 'run-2' });
            await s.orders.stopRun('run-2');
        });
    }
    test('its process could not be created: a confirmed order starts', async () => {
        await assert.rejects(start(await up({ spawnFails: true })));
        assert.equal((await start(await up(), ORDER2, { runId: 'run-2', retryFailed: true })).phase, 'running');
    });
    test('a start that a stop held back did not fail', async () => {
        const s = await up({ controller: { spawner: { spawnSprint: async () => { throw new Error('never'); } } }, orders: {} });
        const { storeId } = await s.orders.check(ORDER, request());
        const p = s.orders.startSprint(ORDER, { ...request(), storeId });
        const stopped = s.orders.stopRun('run-1');
        await assert.rejects(p);
        await stopped;
        await start(await up(), ORDER2, { runId: 'run-2' });
    });

    test('a failed start by an order never makes a local start ask; it does ask for the next order', async () => {
        const s = await up();
        await start(s);
        await s.orders.stopRun('run-1');
        await fail(s, SPRINT);
        await assert.rejects(start(s, ORDER2, { runId: 'run-2' }), code('last_start_failed'));
        // The launch itself judges an order the same way.
        const gate = async (opts) => (await s.controller.checkSetup(body, opts)).findings.some((f) => f.code === 'relaunch_gate');
        assert.deepEqual([await gate({ order: true }), await gate()], [true, false]);
        const local = await s.controller.launch(body);
        assert.ok(local.sprintId && !local.sprintId.startsWith('cloud-'));
    });

    test('a local failure before it still gates a local start, with the words it always had', async () => {
        const s = await up();
        await fail(s, 'local-1');
        await start(s, ORDER, { retryFailed: true });
        await s.orders.stopRun('run-1');
        await fail(s, SPRINT);
        await assert.rejects(s.controller.launch(body), (err) => {
            assert.equal(err.status, 409);
            assert.match(err.message, /relaunch of 'p-1' refused: its prior incarnation \('local-1'\).*overrideRelaunchGate: true/);
            return true;
        });
    });
});

describe('the requirements file', () => {
    test('tracked, ordinary, inside, not too large; else refused', async () => {
        const repo = path.join(dir, 'repo');
        fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
        const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore', windowsHide: true });
        git('init');
        fs.writeFileSync(path.join(repo, 'docs/req.md'), 'x');
        fs.writeFileSync(path.join(repo, 'big.md'), 'x'.repeat(300 * 1024));
        git('add', '.');
        fs.writeFileSync(path.join(repo, 'secret.txt'), 'x');
        assert.equal(await requirementsFileProblem(repo, 'docs/req.md'), null);
        for (const f of ['secret.txt', 'big.md', 'docs', '../x', '/etc/passwd', '-x', '*.md', 'C:/x', 'docs/../secret.txt', '.git/config', 'none.md']) assert.equal(typeof await requirementsFileProblem(repo, f), 'string', f);
    });
});

describe('the process search', () => {
    test('finds the exact run id only', async () => {
        const id = `cloud-search-${process.pid}`;
        const child = procs.track(spawn(process.execPath, [path.join(dir, 'sleeper.mjs'), '--run-id', id], { stdio: 'ignore', windowsHide: true }));
        assert.deepEqual(await findSprintChild(id), { ok: true, pid: child });
        assert.deepEqual(await findSprintChild(`${id}x`), { ok: true, pid: null });
        assert.deepEqual(await findSprintChild(id, 'linux', { execFile: async () => { throw new Error('no ps'); } }), { ok: false });
    });
});

describe('without an order', () => {
    test('no file, and a start of the supervisor writes nothing', async () => {
        const s = await up();
        s.orders.overview();
        await s.controller.checkSetup({ issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' });
        const local = await s.controller.launch({ issue: 'p-1', members: ['doer1'], branch: 'feat/x', base: 'main' });
        assert.equal(fs.existsSync(storeFile()), false);
        assert.equal(s.orders.isOrderSprint(local.sprintId), false);
    });

    test('over HTTP: the routes answer with a code, and not before the supervisor has read its files', async () => {
        const s = await up();
        const notYet = createCloudOrders({ controller: s.controller, ledger: s.ledger, history: s.history, reconciler: s.reconciler, dataDir: dir, logger: quiet });
        for (const [orders, status, want] of [[notYet, 503, 'supervisor_starting'], [s.orders, 200, undefined]]) {
            const sup = createSupervisor({ port: 0, ledger: s.ledger, logger: quiet });
            registerCloudOrderRoutes(sup, orders);
            await sup.start();
            const base = `http://127.0.0.1:${sup.server.address().port}`;
            const r = await fetch(`${base}/api/cloud-orders`);
            assert.deepEqual([r.status, (await r.json()).code], [status, want]);
            if (status === 200) {
                const bad = await fetch(`${base}/api/cloud-orders/${ORDER}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request({ supervisor: 'x' })) });
                assert.deepEqual([bad.status, (await bad.json()).code], [503, 'supervisor_other']);
            }
            await sup.stop('test');
        }
    });
});
