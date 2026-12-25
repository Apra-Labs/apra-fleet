// Stopping a sprint, with the REAL sprint process (bin/cli.mjs) against a fake
// fleet server: it ends its own prompts, then cancels its open calls, then
// releases its members, then exits without the failure grace -- whether the
// stop came to the process itself or through the dashboard's force-release.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startFakeFleetServer } from './helpers/fake-fleet-server.mjs';
import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, isDeterministicTerminalReason, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createReconciler, killPid, isPidAlive } from '../src/supervisor/reconcile.mjs';
import { createChildStopper, stopResultFromState } from '../src/supervisor/stop-child.mjs';
import { createSprintController, proxyChildStop } from '../src/supervisor/api.mjs';
import { defaultHasTerminalState, formatFinishedDetail } from '../src/supervisor/watchdog.mjs';
import { endFleetSprintPrompts } from '../src/supervisor/fleet-members.mjs';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(dirname, '../bin/cli.mjs');
const RUN_ID = 'sprint-stop-test-run';
const silent = { log() {}, warn() {}, error() {} };

let root;
const cleanups = [];
before(async () => { root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sprint-stop-')); });
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
after(async () => { await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const freePort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const portOpen = (port) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
});
async function waitFor(cond, what, ms = 20_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
}
const post = (port, urlPath) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end();
});

/** A real sprint process, running, with one call open at the fake fleet server. */
async function runningSprint(name, { members = ['alice'], roleMap, stopPrompt, sprintIdSupported } = {}) {
    const dir = path.join(root, name);
    const dataDir = path.join(dir, 'data');
    await fsp.mkdir(dataDir, { recursive: true });
    // The beads size check walks up from the working directory: keep it here.
    await fsp.mkdir(path.join(dir, '.beads'));
    const viewerPort = await freePort();
    const fleet = await startFakeFleetServer({
        dataDir, stopPrompt, sprintIdSupported,
        members: [...members, ...Object.values(roleMap ?? {}).flat()],
        // Once the run itself has begun, its first command stays open.
        hold: async (tool) => tool === 'execute_command' && portOpen(viewerPort),
    });
    cleanups.push(() => fleet.close());
    const env = {
        ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, APRA_FLEET_DATA_DIR: dataDir,
        FLEET_SPRINT_FAILURE_GRACE_MS: '600000',
    };
    for (const k of ['NODE_TEST_CONTEXT', 'APRA_FLEET_TRANSPORT', 'APRA_FLEET_SERVER_CMD', 'APRA_FLEET_SERVER_BIN']) delete env[k];
    const child = spawn(process.execPath, [CLI, '--issue', 'PROJ-1', '--members', members.join(','), '--branch', 'feat/stop-me', '--base', 'main',
        '--viewer-port', String(viewerPort), '--run-id', RUN_ID, ...(roleMap ? ['--role-map', JSON.stringify(roleMap)] : [])],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    cleanups.push(async () => { if (child.exitCode === null) { child.kill('SIGKILL'); await exited; } });
    await waitFor(() => { if (child.exitCode !== null) throw new Error(`the sprint ended early:\n${output}`); return fleet.heldCalls.size > 0; }, 'the run to have an open call')
        .catch((e) => { throw new Error(`${e.message}\n${output}`); });
    const entry = { sprintId: RUN_ID, childPid: child.pid, members, branch: 'feat/stop-me', base: 'main', goal: 'P1', issueRoots: ['PROJ-1'] };
    const readState = (e) => defaultHasTerminalState(e.sprintId, e.branch, env, undefined);
    return { dir, fleet, child, exited, viewerPort, entry, readState, output: () => output };
}

/** The supervisor's force-release (dashboard Stop and Restart), wired as in bin/serve.mjs. */
async function supervisorFor(s, over = {}) {
    const ledger = createLedger({ filePath: path.join(s.dir, LEDGER_FILENAME) });
    await ledger.start();
    const history = createHistory({ filePath: path.join(s.dir, HISTORY_FILENAME) });
    await history.start();
    cleanups.push(async () => { await ledger.stop(); await history.stop(); });
    await ledger.claim(RUN_ID, s.entry);
    const reconciler = createReconciler({
        ledger, history, killPid, logger: silent,
        stopChild: createChildStopper({ resolvePort: (id) => (id === RUN_ID ? s.viewerPort : undefined), proxyStop: proxyChildStop, readTerminalState: s.readState, isPidAlive }),
        endPrompts: (o) => endFleetSprintPrompts({ ...o, resolveConnection: async () => ({ mode: 'http', url: s.fleet.url }) }),
        ...over,
    });
    return { ledger, history, reconciler };
}

/** Positions of the steps of the stop in what the fleet server saw. */
function stopOrder(fleet) {
    const at = (pred) => fleet.log.findIndex(pred);
    return {
        stop: at((e) => e.tool === 'stop_prompt' && e.type === 'call'),
        cancel: at((e) => e.type === 'cancel'),
        release: at((e) => e.type === 'call' && e.tool === 'member_reservation' && e.args.action === 'release'),
        end: at((e) => e.type === 'delete'),
    };
}

test('a stopped sprint ends its prompts, cancels its open call, releases its members and exits without the grace, in that order', { timeout: 90_000 }, async () => {
    let freed = false;
    const s = await runningSprint('cooperative', {
        roleMap: { reviewer: ['carol'] },
        stopPrompt: async () => { await new Promise((r) => setTimeout(r, 300)); freed = true; return { outcome: 'stopped', pid: 7 }; },
    });
    assert.equal(await post(s.viewerPort, '/stop'), 200);
    assert.equal(await post(s.viewerPort, '/stop'), 200, 'a second stop is harmless');
    assert.equal(await s.exited, 1, s.output());

    assert.equal(freed, true);
    const order = stopOrder(s.fleet);
    assert.ok(order.stop >= 0 && order.stop < order.cancel && order.cancel < order.release && order.release < order.end, JSON.stringify(order));
    assert.equal(s.fleet.log[order.cancel].tool, 'execute_command', 'the open command is cancelled');
    assert.deepEqual(s.fleet.calls('stop_prompt').map((c) => c.args).sort((a, b) => a.member_name.localeCompare(b.member_name)),
        [{ member_name: 'alice', sprint_id: RUN_ID }, { member_name: 'carol', sprint_id: RUN_ID }],
        'one call per member, the one named only in the role map too, each for this sprint only');
    const state = s.readState(s.entry);
    // This early a stop surfaces as a failed pre-flight check, not as 'cancelled'.
    // Either way the relaunch gate must not take it for a failure that would recur.
    assert.equal(isDeterministicTerminalReason({ event: 'finished', terminalReason: state.terminalReason }), false);
    assert.deepEqual(stopResultFromState(state).notEnded, []);
    assert.match(s.output(), /exiting without the failure grace window/);
});

test('a member whose prompt cannot be shown to have ended is named in the log and in the state, and the stop still finishes', { timeout: 90_000 }, async () => {
    const s = await runningSprint('unreachable', {
        members: ['alice', 'bob'],
        stopPrompt: (a) => (a.member_name === 'bob' ? { outcome: 'not_confirmed', detail: 'no answer from the member' } : { outcome: 'not_running' }),
    });
    await post(s.viewerPort, '/stop');
    assert.equal(await s.exited, 1);
    assert.match(s.output(), /WARNING: .*bob \(no answer from the member\)/);
    const state = s.readState(s.entry);
    assert.deepEqual(stopResultFromState(state).notEnded, ['bob']);
    assert.match(formatFinishedDetail(state), /WARNING: .*bob/);
    const api = createSprintController({
        ledger: { get: () => undefined, list: () => [], claim() {} }, spawner: { spawnSprint() {} }, history: { latestFor: () => ({ sprintId: RUN_ID, event: 'FINISHED' }), forSprint: () => [] },
        listMembers: () => ({ members: [] }), hasTerminalState: () => state,
    });
    assert.deepEqual((await api.getSprint(RUN_ID)).stop.notEnded, ['bob']);
    assert.ok(stopOrder(s.fleet).release > 0, 'no new hold: the reservations are released');
});

test('an older fleet server, which would stop any prompt, is not asked to', { timeout: 90_000 }, async () => {
    const s = await runningSprint('older-server', { sprintIdSupported: false });
    await post(s.viewerPort, '/stop');
    assert.equal(await s.exited, 1);
    assert.equal(s.fleet.calls('stop_prompt').length, 0);
    assert.match(s.output(), /WARNING: .*alice \(the running fleet server is too old/);
    assert.equal(stopResultFromState(s.readState(s.entry)).members[0].outcome, 'unknown');
});

test('dashboard Stop: the sprint process stops itself; a second click joins the first', { timeout: 90_000 }, async () => {
    const s = await runningSprint('dashboard', { stopPrompt: () => ({ outcome: 'not_confirmed', detail: 'no answer' }) });
    const { ledger, reconciler, history } = await supervisorFor(s, { killPid: async () => assert.fail('must not be killed') });
    const [first, second] = await Promise.all([
        reconciler.forceRelease(RUN_ID, { reason: 'stop' }),
        reconciler.forceRelease(RUN_ID, { reason: 'stop again' }),
    ]);
    assert.equal(await s.exited, 1);
    assert.deepEqual(second, first);
    assert.equal(first.killed, true);
    assert.deepEqual(first.stop.notEnded, ['alice']);
    assert.equal(s.fleet.calls('stop_prompt').length, 1);
    assert.equal(ledger.get(RUN_ID), undefined);
    assert.equal(history.forSprint(RUN_ID).length, 1);
    assert.deepEqual(history.latestFor(RUN_ID).stop.notEnded, ['alice'], 'kept in the history');
    assert.equal(history.latestFor(RUN_ID).launch.branch, 'feat/stop-me', 'with what a Restart needs');
    const order = stopOrder(s.fleet);
    assert.ok(order.stop < order.release, JSON.stringify(order));
});

test('dashboard Stop on a process that does not answer: it is killed first, then its prompts are ended', { timeout: 90_000 }, async () => {
    let aliveAtStop = null;
    let pid = null;
    const s = await runningSprint('fallback', { stopPrompt: () => { aliveAtStop = isPidAlive(pid); return { outcome: 'stopped' }; } });
    pid = s.child.pid;
    const { ledger, reconciler } = await supervisorFor(s, {
        // The identity check has its own tests; the kill itself is real.
        killPid: async (p) => { process.kill(p, 'SIGKILL'); await s.exited; return { killed: true }; },
        stopChild: async () => { throw new Error('no answer'); },
    });
    const audit = await reconciler.forceRelease(RUN_ID, {});
    assert.equal(aliveAtStop, false, 'the process can start no other prompt when its prompts are ended');
    assert.equal(audit.killed, true);
    assert.deepEqual(audit.stop.members, [{ member: 'alice', outcome: 'stopped', detail: null }]);
    assert.deepEqual(s.fleet.calls('stop_prompt').map((c) => c.args), [{ member_name: 'alice', sprint_id: RUN_ID }]);
    assert.equal(ledger.get(RUN_ID), undefined);
});
