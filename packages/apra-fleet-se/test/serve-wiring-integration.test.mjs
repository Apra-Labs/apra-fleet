import { test, describe, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { TEST_CONCURRENCY } from './helpers/test-concurrency.mjs';
import { createBeadsFixture, envWithoutBeadsDir } from './helpers/beads-fixture.mjs';
import { stubFleet } from './helpers/stub-fleet.mjs';
import { createProcessTracker, killOwned } from './helpers/owned-pids.mjs';

// =============================================================================
// apra-fleet-eft.4.8.3 -- verification for eft.4.8: boots the REAL
// `bin/serve.mjs` (not the seams directly) on an ephemeral port and proves
// the dashboard/backlog/launch-form/sprint-api/watchdog seams eft.4.8.1 wired
// in are genuinely live, not the inert server.mjs stubs.
//
// This intentionally does NOT construct the seams in-process the way
// supervisor-dashboard-integration.test.mjs does -- that suite proves the
// seams work together; THIS suite proves bin/serve.mjs itself imports,
// constructs, and registers them. Run against the pre-fix stub serve.mjs
// (no real watchdog/dashboard collaborators, no registerSprintRoutes()/
// registerDashboardRoutes() calls) every assertion below fails: /api/health
// reports "watchdog:stub"/"dashboard:stub", GET / 404s (no dashboard route
// registered), and POST /api/sprints 404s (no sprint routes registered).
// =============================================================================

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVE_BIN = path.join(__dirname, '../bin/serve.mjs');
const SE_PKG_ROOT = path.join(__dirname, '..');

// Killed through owned-pids.mjs: a pid whose process already exited may belong
// to an unrelated process by cleanup time (Windows reuses pids within seconds).
const spawned = createProcessTracker();
/** @type {Set<string>} */
const tmpDirs = new Set();
// Beads fixtures, removed via their own cleanup() (with retries) after the
// processes using them are killed.
const fixtureCleanups = [];

/** Track a ChildProcess (preferred: killed via its handle) or a bare pid. */
function track(procOrPid) {
    return spawned.track(procOrPid);
}

function forceKill(procOrPid) {
    killOwned(procOrPid);
}

after(async () => {
    spawned.killAll();
    for (const cleanup of fixtureCleanups.splice(0)) {
        // eslint-disable-next-line no-await-in-loop
        await cleanup();
    }
    for (const dir of tmpDirs) {
        // eslint-disable-next-line no-await-in-loop
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    tmpDirs.clear();
});

/** Same filesystem location, tolerant of 8.3 names and drive-letter case. */
function samePath(a, b) {
    const norm = (p) => {
        const r = fs.realpathSync.native(path.resolve(p));
        return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    return norm(a) === norm(b);
}

function sleep(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function mkTmp(prefix) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    tmpDirs.add(dir);
    return dir;
}

/** Allocate a currently-free TCP port by binding to 0 and reading it back. */
function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

/**
 * Poll until `pred()` is truthy or the deadline passes; throws on timeout.
 *
 * `isAlive`, when provided, is checked on every iteration BEFORE `pred()`:
 * if it returns false the poll throws immediately instead of burning the
 * rest of `timeoutMs`. This lets a caller pass a generous, contention-safe
 * ceiling (needed so the poll survives real scheduling load -- e.g. running
 * right after a full root `vitest run`, apra-fleet-7dir.18) while still
 * failing FAST -- well under that ceiling -- when the thing being waited on
 * (e.g. the spawned `serve` subprocess) has genuinely died, rather than
 * degrading a real crash into a slow timeout.
 */
async function waitFor(pred, { timeoutMs = scaledTimeout(15000), intervalMs = 100, label = 'condition', isAlive } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (isAlive && !isAlive()) {
            throw new Error(`${label}: process exited before the condition was met`);
        }
        // eslint-disable-next-line no-await-in-loop
        const val = await pred();
        if (val) return val;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(intervalMs);
    }
}

/** GET a path against a given host:port, resolving `{ status, headers, body }`. */
function httpGet(port, urlPath, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port, path: urlPath, method: 'GET', timeout: scaledTimeout(5000) }, (res) => {
            let body = '';
            res.setEncoding('utf-8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('timeout', () => { req.destroy(new Error('request timeout')); });
        req.on('error', reject);
        req.end();
    });
}

/** POST a JSON body against a given host:port, resolving `{ status, json }`. */
function httpPostJson(port, urlPath, payload, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
        const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf-8');
        const req = http.request({
            host, port, path: urlPath, method: 'POST', timeout: scaledTimeout(30000),
            headers: { 'content-type': 'application/json', 'content-length': body.length },
        }, (res) => {
            let raw = '';
            res.setEncoding('utf-8');
            res.on('data', (c) => { raw += c; });
            res.on('end', () => {
                let json = null;
                try { json = raw.length ? JSON.parse(raw) : null; } catch { json = null; }
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('timeout', () => { req.destroy(new Error('request timeout')); });
        req.on('error', reject);
        req.end(body);
    });
}

describe('serve.mjs wiring integration (apra-fleet-eft.4.8.3) -- boot the real supervisor process', () => {
    let serve;
    let port;
    let fleet;
    // apra-fleet-7dir.18: flipped by the spawned `serve` subprocess's own
    // 'exit' event, so the readiness polls below (isAlive) can fail FAST if
    // the process has genuinely died, independent of however generous their
    // timeoutMs ceiling is.
    let serveExited = false;
    // Hermetic beads tracker named via --beads-dir: the supervisor must never
    // resolve this repo's own .beads by walking up from its cwd.
    let beadsFixture;
    let seDir;

    // The suite shares ONE real `fleet-se serve` subprocess across every
    // assertion below (matching supervisor-lifecycle.test.mjs's (a) case):
    // each test below exercises a different route against the same live
    // process, so a single boot proves all the seams together.
    test('boots bin/serve.mjs as a real subprocess on an ephemeral port', async () => {
        const dataDir = await mkTmp('eft483-serve-data-');
        const seDataDir = await mkTmp('eft483-serve-se-');
        seDir = seDataDir;
        fleet = await stubFleet(['toy-doer']);
        fleet.publish(dataDir);
        port = await getFreePort();
        beadsFixture = await createBeadsFixture();
        fixtureCleanups.push(beadsFixture.cleanup);

        serve = spawn(process.execPath, [SERVE_BIN, '--port', String(port), '--beads-dir', beadsFixture.dir], {
            cwd: SE_PKG_ROOT,
            stdio: ['ignore', 'ignore', 'ignore'],
            env: envWithoutBeadsDir({ APRA_FLEET_DATA_DIR: dataDir, FLEET_SE_DATA_DIR: seDataDir }),
            windowsHide: true,
        });
        track(serve);
        serve.on('exit', () => { serveExited = true; });

        // apra-fleet-ryk / apra-fleet-33c.1: same contention-starvation fix
        // already applied to the GET / wait below -- this boot-wait must also
        // pass concurrency explicitly, since plain `npm test` (unlike
        // scripts/run-tests.mjs) invokes `node --test --test-concurrency=${TEST_CONCURRENCY}`
        // without exporting APRA_FLEET_TEST_CONCURRENCY, so scaledTimeout()
        // silently fell back to its unscaled 15s baseMs while genuinely
        // running 8-wide, starving the real-subprocess boot under contention
        // (observed CI failure: timed out at ~15116ms).
        //
        // apra-fleet-7dir.18: the fixed 3x multiplier (45s) still isn't
        // enough when this suite runs immediately after a full root
        // `vitest run` -- the machine is under heavier residual load than a
        // standalone run of this package exercises. Rather than replace the
        // poll with a bigger flat literal, widen its multiplier (still a
        // BOUNDED poll, just a more generous one) and add the isAlive
        // fast-fail above so a genuine crash is still caught promptly
        // instead of silently eating the whole widened ceiling.
        await waitFor(async () => {
            try {
                const res = await httpGet(port, '/api/health');
                return res.status === 200;
            } catch {
                return false;
            }
        }, {
            timeoutMs: scaledTimeout(15000, { concurrency: TEST_CONCURRENCY, multiplier: 6 }),
            label: 'supervisor /api/health to answer',
            isAlive: () => !serveExited,
        });
    });

    after(async () => {
        if (fleet) await fleet.close();
        if (!serve) return;
        try {
            await httpGet(port, '/api/health');
            await httpPostJson(port, '/api/shutdown', {});
        } catch { /* already gone */ }
        forceKill(serve);
    });

    test('GET /api/health reports the watchdog and dashboard seams as real modules, not stubs', async () => {
        const res = await httpGet(port, '/api/health');
        assert.equal(res.status, 200);
        const body = JSON.parse(res.body);
        assert.equal(body.status, 'ok');
        assert.ok(body.seams, 'expected a seams map in the health payload');

        // The eft.4.8.1 fix is specifically that these two collaborators are no
        // longer server.mjs's inert makeSeamStub() default (which self-reports
        // as "<name>:stub").
        assert.equal(body.seams.watchdog, 'watchdog', `watchdog seam must be the real module, got ${body.seams.watchdog}`);
        assert.notEqual(body.seams.watchdog, 'watchdog:stub');
        assert.equal(body.seams.dashboard, 'dashboard', `dashboard seam must be the real module, got ${body.seams.dashboard}`);
        assert.notEqual(body.seams.dashboard, 'dashboard:stub');

        // --beads-dir names the fixture tracker; the identity probe resolves it.
        assert.ok(body.beads, `expected a resolved beads identity, got beadsWarning: ${body.beadsWarning}`);
        assert.equal(body.beadsWarning, undefined);
        assert.ok(samePath(body.beads.dir, beadsFixture.beadsDir), `expected beads dir ${beadsFixture.beadsDir}, got ${body.beads.dir}`);
    });

    test('GET / returns 200 with the Sprint Stack, Backlog, and Launch Sprint markers', async () => {
        // apra-fleet-04g.3.1: unlike /api/health above, the '/' route renders
        // the full dashboard (renderBeadsHtml over real bd), which on first
        // hit under CPU contention (e.g. --test-concurrency=TEST_CONCURRENCY) can exceed the
        // per-request scaledTimeout(5000) in httpGet. Retry via the same
        // waitFor() pattern used for the /api/health boot-check above until
        // the route answers 200, then run the body-marker assertions once
        // against that response -- this tolerates first-render latency
        // without weakening any assertion below.
        //
        // apra-fleet-33c.1: the package's plain `npm test` script (unlike
        // scripts/run-tests.mjs's test:unit/test:integration/test:record
        // modes) invokes `node --test --test-concurrency=${TEST_CONCURRENCY} ...` directly
        // without exporting APRA_FLEET_TEST_CONCURRENCY, so scaledTimeout()
        // silently fell back to its unscaled 15s baseMs even though the
        // suite really was running 8-wide -- starving this real-subprocess
        // boot under contention and making `npm test` non-deterministic.
        // Pass the concurrency explicitly (matching the --test-concurrency
        // value both the plain `test` script and run-tests.mjs use) so this
        // boot-check always gets the full contention-aware budget regardless
        // of which script invoked the suite or whether that env var is set.
        //
        // apra-fleet-7dir.18: the fixed 3x multiplier (45s) still isn't
        // enough when this suite runs immediately after a full root
        // `vitest run` (heavier residual machine load than a standalone run
        // of this package exercises) -- observed timeout at ~50040ms against
        // the 45000ms budget. Widen the multiplier (still a BOUNDED poll,
        // not a flat literal) and pass isAlive so a genuinely crashed
        // `serve` subprocess still fails fast instead of eating the whole
        // widened ceiling.
        //
        // CI-watcher fix (runs 35249061362/35262798890, PRs #488/#489): a 200
        // response does not mean the backlog has finished rendering. `GET /`
        // can return 200 before renderBeadsHtml's async bd read completes, so
        // the FIRST 200 sometimes ships a page still missing
        // `id="backlog-table"`, failing the marker assertion below even
        // though the server is healthy. Poll on the actual rendered marker,
        // not just the status code, so a slow first render is retried
        // instead of asserted against.
        const res = await waitFor(async () => {
            try {
                const attempt = await httpGet(port, '/');
                return attempt.status === 200 && attempt.body.includes('id="backlog-table"') ? attempt : false;
            } catch {
                return false;
            }
        }, {
            timeoutMs: scaledTimeout(15000, { concurrency: TEST_CONCURRENCY, multiplier: 6 }),
            label: 'GET / to render the dashboard with the backlog table',
            isAlive: () => !serveExited,
        });
        assert.equal(res.status, 200, res.body);
        assert.ok(res.headers['content-type'].includes('text/html'), res.headers['content-type']);
        // supervisor-viewer-parity: section labels are now `.panel-header`
        // text inside a Sprints/Backlog tab layout (matching apra-fleet-
        // workflow's per-sprint viewer chrome -- see dashboard.mjs's
        // DASHBOARD_CSS), not standalone <h1> tags; the page's one <h1> is
        // the page title.
        assert.ok(res.body.includes('class="panel-header">Sprint Stack</div>'), 'expected the Sprint Stack section');
        assert.ok(res.body.includes('class="panel-header">Backlog</div>'), 'expected the Backlog section');
        assert.ok(res.body.includes('id="backlog"'), 'expected the Backlog seam-rendered container');
        assert.ok(res.body.includes('id="backlog-table"'), 'expected the rich beads-tree table container (renderBeadsHtml)');
        // The launch controls: the selection tray's call to action and the
        // launch wizard dialog it opens.
        assert.ok(res.body.includes('id="launch-open-wizard"'), 'expected the Launch sprint call to action');
        assert.ok(res.body.includes('id="launch-wizard"'), 'expected the launch wizard');
        assert.ok(res.body.includes('id="tab-sprints"') && res.body.includes('id="tab-backlog"'), 'expected the Sprints/Backlog tabs');

        // supervisor-viewer-parity (quick-tasks follow-up): Launch Sprint now
        // lives in the Backlog tab, below the backlog table -- launching
        // starts from picking rows out of the Backlog, so the two share a
        // tab. Sprint Stack (its own tab) still renders first in raw
        // document order, then Backlog, then Launch Sprint within it.
        const stackIdx = res.body.indexOf('id="sprint-stack"');
        const backlogIdx = res.body.indexOf('id="backlog"');
        const launchIdx = res.body.indexOf('id="launch-form"');
        assert.ok(stackIdx < backlogIdx, 'expected Sprint Stack before the Backlog tab');
        assert.ok(backlogIdx < launchIdx, 'expected Launch Sprint after the Backlog table, within the Backlog tab');
    });

    test('POST /api/sprints reaches the real sprint controller (validation error, not 404)', async () => {
        // An intentionally-invalid body (no issue/branch/base/members): the
        // pre-fix stub serve.mjs never called registerSprintRoutes(), so this
        // route did not exist at all and every request 404'd. Once wired, the
        // request reaches createSprintController()'s validateLaunchRequest()
        // and fails with a real 400 naming the missing field -- proving the
        // controller (and its ledger/spawner/history collaborators) is live
        // without needing to actually spawn a sprint child.
        const res = await httpPostJson(port, '/api/sprints', {});
        assert.notEqual(res.status, 404, JSON.stringify(res.json));
        assert.equal(res.status, 400, JSON.stringify(res.json));
        assert.ok(res.json && typeof res.json.error === 'string' && res.json.error.length > 0);
        assert.equal(res.json.field, 'issue');
    });

    test('POST /api/sprints/check probes the members through the fleet server and launches nothing', async () => {
        const res = await httpPostJson(port, '/api/sprints/check', { issue: 'toy-1', branch: 'feat/a', base: 'main', members: ['toy-doer', 'ghost'] });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json.ok, false);
        const codes = res.json.findings.map((f) => `${f.code} ${f.member ?? ''}`.trim());
        assert.ok(codes.includes('member_not_registered ghost'), codes.join(', '));
        assert.ok(fleet.calls.some((c) => c.name === 'member_detail' && c.args.member_name === 'toy-doer'));
        assert.ok(fleet.calls.some((c) => c.name === 'execute_command' && c.args.command === 'git remote get-url origin' && c.args.member_name === 'toy-doer'));
        const sprints = JSON.parse((await httpGet(port, '/api/sprints')).body);
        assert.equal((sprints.sprints ?? sprints).length, 0);
    });

    test('the backlog export is wired: its routes answer, and a dolt push mutex release owes an export only while the cloud outbox switch exists', async () => {
        const getJson = async (p) => JSON.parse((await httpGet(port, p)).body);
        const cycleMutex = async (sprintId) => {
            const got = await httpPostJson(port, `/api/dolt-push-mutex/${sprintId}/acquire`, { pid: process.pid });
            assert.equal(got.json && got.json.status, 'acquired', JSON.stringify(got.json));
            const rel = await httpPostJson(port, `/api/dolt-push-mutex/${sprintId}/release`, { token: got.json.token });
            assert.equal(rel.json && rel.json.released, true);
        };
        // No switch: routes registered, nothing owed, a release changes nothing.
        let st = await getJson('/api/cloud-backlog-export/status');
        assert.equal(st.switchOn, false);
        assert.equal(st.owed, false);
        const off = await httpPostJson(port, '/api/cloud-backlog-export/refresh', {});
        assert.equal(off.status, 200);
        assert.equal(off.json.reason, 'off');
        await cycleMutex('wiring-a');
        assert.equal((await getJson('/api/cloud-backlog-export/status')).owed, false);
        // Switch on (as the fleet server writes it): the release owes an export.
        fs.writeFileSync(path.join(seDir, 'cloud-outbox.on'), '');
        await cycleMutex('wiring-b');
        st = await getJson('/api/cloud-backlog-export/status');
        assert.equal(st.switchOn, true);
        assert.equal(st.owed, true, JSON.stringify(st));
        fs.rmSync(path.join(seDir, 'cloud-outbox.on'), { force: true });
    });

    test('serve.mjs ends a sprint into the backlog export from both sprint-end paths (spawned child, re-adopted sprint)', () => {
        const src = fs.readFileSync(SERVE_BIN, 'utf-8');
        assert.match(src, /createDoltMutex\(\{[^}]*onRelease:\s*\(\)\s*=>\s*backlogExport\.kick\(\)/);
        assert.match(src, /onChildExit: async[^\n]*\n[^\n]*\n\s*backlogExport\.sprintEnded\(runId\);/);
        assert.match(src, /recordFinished:\s*\(info\)\s*=>\s*\{\s*defaultRecordFinished\(info\);\s*backlogExport\.sprintEnded\(info\.sprintId\);/);
        assert.match(src, /recordTerminalError:\s*\(info\)\s*=>\s*\{\s*defaultRecordTerminalError\(info\);\s*backlogExport\.sprintEnded\(info\.sprintId\);/);
        assert.match(src, /registerBacklogExportRoutes\(supervisor, backlogExport/);
        assert.match(src, /backlogExport\.stop\(\)/);
        assert.match(src, /checkBeadsPushed: createBeadsPushedProbe\(\{ cwd: repoRoot \}\),\n(\s+\/\/[^\n]*\n)?\s+beforeMemberChecks: \(\) => backlogExport\.exportIdle\(\),/);
        assert.match(src, /createLaunchScopeGuard\(\{ ledger, beadsView, launchFetchOpts: \{ before: \(\) => backlogExport\.exportIdle\(\) \} \}\)/);
    });
});
