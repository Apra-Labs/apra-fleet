// End-to-end: a REAL spawned sprint child that fails during init exits at
// once (far inside a huge failure grace window), the watchdog frees its ledger
// reservation, and a relaunch with the same members is accepted without any
// force-release. A genuinely live sprint on the same members still gets 409
// naming the supervisor force-release route.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createSpawner } from '../src/supervisor/spawner.mjs';
import { createWatchdog } from '../src/supervisor/watchdog.mjs';
import { isPidAlive } from '../src/supervisor/reconcile.mjs';
import { createSprintController, ApiError } from '../src/supervisor/api.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures/guov/init-fail-cli.mjs');
const BIG_GRACE_MS = '600000';
const EXIT_BOUND_MS = 15000;

const dirs = [];
const stores = [];
after(async () => {
    // The watchdog records history without awaiting; drain before deleting.
    await Promise.all(stores.map((s) => s.stop()));
    for (const d of dirs) await fsp.rm(d, { recursive: true, force: true });
});

async function waitUntil(cond, bound = EXIT_BOUND_MS) {
    const end = Date.now() + bound;
    while (Date.now() < end) {
        if (await cond()) return true;
        await new Promise((r) => setTimeout(r, 100));
    }
    return false;
}

test('init-failed child exits fast, reservation is released, relaunch accepted; live holder still 409s with the route', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'guov-e2e-'));
    dirs.push(dir);
    const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
    await ledger.start();
    const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME) });
    await history.start();
    stores.push(ledger, history);
    const mkSpawner = (env, basePort) => createSpawner({
        basePort, cliPath: FIXTURE, dataDir: path.join(dir, 'data'),
        env: { ...process.env, ...env },
    });
    const initSpawner = mkSpawner({ GUOV_MODE: 'init-fail', FLEET_SPRINT_FAILURE_GRACE_MS: BIG_GRACE_MS }, 9400);
    const lingerSpawner = mkSpawner({ GUOV_MODE: 'linger', GUOV_LINGER_MS: '4000' }, 9500);
    const ctl = (spawner) => createSprintController({ ledger, history, spawner, listMembers: () => ({}), getBacklog: () => ({}) });
    const watchdog = createWatchdog({
        ledger, history, logger: { log() {}, error() {} },
        hasTerminalState: () => null, recordTerminalError: () => {},
    });
    const req = (branch, members) => ({ issue: 'PROJ-1', members, branch, base: 'main' });

    const first = await ctl(initSpawner).launch(req('feat/a', ['alice']));
    const pid1 = ledger.get(first.sprintId).childPid;
    assert.ok(Number.isInteger(pid1));
    // 1. exits well inside the (10 minute) grace window.
    assert.ok(await waitUntil(async () => !(await isPidAlive(pid1))), 'init-failed child must exit promptly');
    // 2. watchdog releases; relaunch with the same members, no force-release.
    await watchdog.classifyAll();
    assert.equal(ledger.get(first.sprintId), undefined);
    const second = await ctl(initSpawner).launch(req('feat/b', ['alice']));
    assert.notEqual(second.sprintId, first.sprintId);
    const pid2 = ledger.get(second.sprintId).childPid;

    // 3. a live sprint on other members keeps the 409, naming the route.
    const live = await ctl(lingerSpawner).launch(req('feat/c', ['bob']));
    const livePid = ledger.get(live.sprintId).childPid;
    await assert.rejects(
        () => ctl(initSpawner).launch(req('feat/d', ['bob'])),
        (e) => e instanceof ApiError && e.status === 409
            && e.message.includes(`/api/reservations/${encodeURIComponent(live.sprintId)}/force-release`),
    );

    // 5. no leftover processes: every child exits by itself within the bound.
    for (const pid of [pid2, livePid]) {
        assert.ok(await waitUntil(async () => !(await isPidAlive(pid))), `child ${pid} must exit`);
    }
});
