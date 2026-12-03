import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createSupervisor } from '../src/supervisor/server.mjs';
import { renderIndexPageHtml, renderBeadsSizeBannerHtml } from '../src/supervisor/dashboard.mjs';
import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createSprintController } from '../src/supervisor/api.mjs';
import { createSpawner, resolveSprintLogPath } from '../src/supervisor/spawner.mjs';

// The beads database size warning on every supervisor surface: GET
// /api/health `beadsSize`, the dashboard banner, launch `warnings` (+
// `beadsSizeWarning`) and the run-log preamble. Every surface reads the
// monitor's cached result; none of them measures.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..');

const MSG = 'beads database is large: local Dolt store 150.0 MB (/p/.beads/embeddeddolt) -- warning threshold 100.0 MB, critical 300.0 MB. To shrink it, follow the beads maintenance playbook at /i/docs/beads-maintenance-playbook.md. It is destructive (...): a person must run it between sprints, after notifying everyone who uses this beads database. Nothing runs it automatically.';
const RESULT = {
    level: 'warning', checkedAt: '2026-12-03T00:00:00.000Z',
    local: { dir: '/p/.beads/embeddeddolt', bytes: 150 * 1024 * 1024 }, beadsTotalBytes: 160 * 1024 * 1024,
    remote: null, warnBytes: 100 * 1024 * 1024, criticalBytes: 300 * 1024 * 1024,
    playbook: { path: '/i/docs/beads-maintenance-playbook.md', exists: true },
    errors: ['remote size not measured: no sync.remote is configured (local-only beads database)'], message: MSG,
};
function handle(result) {
    let measured = 0;
    return { get: () => result, getWarning: () => (result && result.message) || null, checkNow: () => { measured++; }, get measured() { return measured; } };
}

function mockReq(method, url) {
    return { method, url, headers: { 'content-type': 'application/json' }, on(e, cb) { if (e === 'end') cb(); return this; } };
}
function mockRes() {
    return { statusCode: undefined, body: undefined, headersSent: false, writeHead(s) { this.statusCode = s; this.headersSent = true; }, end(b) { this.body = b; } };
}

describe('GET /api/health beadsSize', () => {
    test('absent when no monitor is wired; the cached summary when wired (null before the first check)', async () => {
        let res = mockRes();
        await createSupervisor({ port: 0 }).handleRequest(mockReq('GET', '/api/health'), res);
        assert.equal('beadsSize' in JSON.parse(res.body), false);

        res = mockRes();
        await createSupervisor({ port: 0, beadsSize: handle(null) }).handleRequest(mockReq('GET', '/api/health'), res);
        assert.equal(JSON.parse(res.body).beadsSize, null);

        const h = handle(RESULT);
        res = mockRes();
        await createSupervisor({ port: 0, beadsSize: h }).handleRequest(mockReq('GET', '/api/health'), res);
        const b = JSON.parse(res.body);
        assert.equal(b.status, 'ok', 'warn only: liveness is unaffected');
        assert.equal(b.beadsSize.level, 'warning');
        assert.equal(b.beadsSize.localBytes, 150 * 1024 * 1024);
        assert.equal(b.beadsSize.warnBytes, 100 * 1024 * 1024);
        assert.equal(b.beadsSize.playbookPath, '/i/docs/beads-maintenance-playbook.md');
        assert.equal(b.beadsSize.message, MSG);
        assert.equal(b.beadsSize.errors.length, 1);
        assert.equal(h.measured, 0, 'health never measures');
    });
});

describe('dashboard banner', () => {
    test('amber WARNING, red CRITICAL, CHECK FAILED for an error, nothing for ok / no check; HTML-escaped', () => {
        assert.equal(renderBeadsSizeBannerHtml(null), '');
        assert.equal(renderBeadsSizeBannerHtml({ level: 'ok', message: null }), '');
        const w = renderBeadsSizeBannerHtml({ level: 'warning', message: 'big <x>' });
        assert.ok(w.includes('#f59e0b'));
        assert.ok(w.includes('<strong>Beads size: WARNING</strong> -- big &lt;x&gt;'));
        const c = renderBeadsSizeBannerHtml({ level: 'critical', message: 'huge' });
        assert.ok(c.includes('#ef4444') && c.includes('Beads size: CRITICAL'));
        assert.ok(renderBeadsSizeBannerHtml({ level: 'error', message: 'failed' }).includes('Beads size: CHECK FAILED'));
    });

    test('renderIndexPageHtml shows it under the beads header', () => {
        const html = renderIndexPageHtml([], undefined, undefined, { beads: { dir: '/p/.beads', prefix: 'p', syncRemote: '', repoRemote: '' }, beadsSize: RESULT });
        assert.ok(html.indexOf('Beads size: WARNING') > html.indexOf('class="beads-identity"'));
        assert.ok(!renderIndexPageHtml([], undefined, undefined, {}).includes('Beads size'));
    });
});

describe('launch', () => {
    async function make(beadsSize) {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bdsize-launch-'));
        const now = () => '2026-12-03T00:00:00.000Z';
        const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME), now });
        await ledger.start();
        const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME), now });
        await history.start();
        const spawned = [];
        const spawner = { spawnSprint: async (o) => { spawned.push(o); return { pid: 4242, port: 9999, logPath: 'x.log' }; } };
        const controller = createSprintController({ ledger, history, spawner, listMembers: () => ({ members: [] }), getBacklog: () => ({ tasks: [] }), beadsSize });
        return { controller, spawned, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
    }
    const LAUNCH = { issue: 'PROJ-1', members: ['alice'], branch: 'feat/x', base: 'main' };

    test('over threshold: the message is in warnings, beadsSizeWarning, and the run-log preamble; the launch proceeds', async () => {
        const h = handle(RESULT);
        const t = await make(h);
        try {
            const res = await t.controller.launch({ ...LAUNCH });
            assert.equal(res.sprintId !== undefined, true);
            assert.ok(res.warnings.includes(MSG));
            assert.equal(res.beadsSizeWarning, MSG);
            assert.deepEqual(t.spawned[0].logPreamble, [`WARNING: ${MSG}`]);
            assert.equal(h.measured, 0, 'launch never measures');
        } finally { await t.cleanup(); }
    });

    test('ok (or not wired): no size warning and no preamble', async () => {
        for (const h of [handle({ level: 'ok', message: null }), undefined]) {
            const t = await make(h);
            try {
                const res = await t.controller.launch({ ...LAUNCH });
                assert.equal(res.beadsSizeWarning, undefined);
                assert.deepEqual(res.warnings, []);
                assert.equal('logPreamble' in t.spawned[0], false);
            } finally { await t.cleanup(); }
        }
    });
});

describe('spawner run-log preamble', () => {
    test('written to the run log before the child starts, and never passed as a CLI flag', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdsize-spawn-'));
        try {
            const calls = [];
            const spawn = (command, args, opts) => {
                // The preamble is already on disk when the child is spawned.
                calls.push({ args, opts, logAtSpawn: fs.readFileSync(resolveSprintLogPath(dataDir, args.includes('r2') ? 'r2' : 'r1'), 'utf8') });
                const child = new EventEmitter();
                child.pid = 777;
                child.unref = () => {};
                return child;
            };
            const spawner = createSpawner({ spawn, command: 'node', cliPath: 'cli.mjs', basePort: 9100, isPortAvailable: async () => true, dataDir });
            const r = await spawner.spawnSprint({ issue: 'i', members: 'm', branch: 'b', base: 'main', runId: 'r1', logPreamble: ['WARNING: big'] });
            assert.equal(r.logPath, resolveSprintLogPath(dataDir, 'r1'));
            assert.equal(calls[0].logAtSpawn, '[supervisor] WARNING: big\n');
            assert.ok(!calls[0].args.some((a) => /preamble|WARNING/i.test(String(a))));
            // The child is told the warning is already in its log, so the
            // CLI's own launch line does not repeat it.
            assert.equal(calls[0].opts.env.FLEET_SPRINT_BEADS_SIZE_REPORTED, '1');
            // No preamble -> no marker (the child CLI then reports for itself).
            await spawner.spawnSprint({ issue: 'i', members: 'm', branch: 'b', base: 'main', runId: 'r2' });
            assert.equal(calls[1].logAtSpawn, '');
            assert.equal(calls[1].opts.env, undefined);
        } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
    });
});

test('serve.mjs wires the monitor into health, dashboard, launch, start and shutdown', () => {
    const src = fs.readFileSync(path.join(PKG, 'bin', 'serve.mjs'), 'utf8');
    assert.match(src, /createBeadsSizeMonitor\)\(\{/);
    assert.match(src, /ledger, watchdog, beadsIdentity, beadsView, beadsSize,/);
    assert.match(src, /backlogMember, beadsSize,\n/);
    assert.match(src, /beadsIdentity,\n\s+beadsSize,\n\s+backlogMember,\n\s+checkBeadsPushed:/);
    assert.match(src, /beadsSize\.start\(\);/);
    assert.match(src, /await beadsSize\.stop\(\);/);
});
