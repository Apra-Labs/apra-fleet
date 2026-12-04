import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    MB,
    probeBeadsSize,
    createBeadsSizeMonitor,
    createFileRemoteCache,
    toBeadsSizeSummary,
    redactUrl,
    gitUrlFromSyncRemote,
    ENV_WARN_MB,
} from '../src/supervisor/beads-size.mjs';

// A supervisor restart must keep the remote size an earlier process cached:
// the health beadsSize summary shows the cached bytes + measuredAt and no new
// measurement runs, even when the startup sync.remote read failed (empty).

const REMOTE = 'git+https://u:tok@example.invalid/o/r.git';

function mkEnv({ configRemote = null, storeBytes = 3 * MB } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beads-size-restart-'));
    const beads = path.join(root, '.beads');
    const store = path.join(beads, 'embeddeddolt', 'beads', '.dolt');
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(beads, 'metadata.json'), JSON.stringify({ backend: 'dolt', dolt_mode: 'embedded' }));
    const fd = fs.openSync(path.join(store, 'chunk'), 'w');
    fs.ftruncateSync(fd, storeBytes);
    fs.closeSync(fd);
    if (configRemote) fs.writeFileSync(path.join(beads, 'config.yaml'), `sync.remote: "${configRemote}"\n`);
    const cacheFile = path.join(root, 'cache', 'beads-size-remote.json');
    // Entry written by an "earlier process".
    const measuredAt = Date.now() - 5 * 60 * 1000;
    createFileRemoteCache({ filePath: cacheFile }).write(redactUrl(gitUrlFromSyncRemote(REMOTE).url), { bytes: 7 * MB, measuredAt });
    return { root, beads, cacheFile, measuredAt, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function healthSummary(e, getSyncRemote) {
    let measured = 0;
    const m = createBeadsSizeMonitor({
        getBeadsDir: () => e.beads,
        getSyncRemote,
        probe: (o) => probeBeadsSize({
            ...o,
            env: { [ENV_WARN_MB]: '1' },
            remoteCache: createFileRemoteCache({ filePath: e.cacheFile }),
            measureRemote: async () => { measured++; return { bytes: 1 }; },
        }),
        log: () => {},
        intervalMs: 0,
    });
    await m.checkNow();
    return { summary: toBeadsSizeSummary(m.get()), measured };
}

describe('api/health beadsSize keeps the cached remote size across a supervisor restart', () => {
    test('startup sync.remote known: cached bytes and time, no measurement (regression pin)', async () => {
        const e = mkEnv();
        try {
            const { summary, measured } = await healthSummary(e, () => REMOTE);
            assert.notEqual(summary.level, 'ok');
            assert.equal(summary.remoteBytes, 7 * MB);
            assert.equal(summary.remoteMeasuredAt, new Date(e.measuredAt).toISOString());
            assert.equal(measured, 0);
        } finally { e.cleanup(); }
    });

    test('startup sync.remote read failed (empty): falls back to the .beads config file', async () => {
        const e = mkEnv({ configRemote: REMOTE });
        try {
            const { summary, measured } = await healthSummary(e, () => '');
            assert.equal(summary.remoteBytes, 7 * MB);
            assert.equal(summary.remoteMeasuredAt, new Date(e.measuredAt).toISOString());
            assert.equal(measured, 0);
        } finally { e.cleanup(); }
    });

    test('no sync.remote anywhere: not-measured reason, remoteBytes null, no crash', async () => {
        const e = mkEnv();
        try {
            const { summary, measured } = await healthSummary(e, () => '');
            assert.equal(summary.remoteBytes, null);
            assert.ok(summary.errors.some((x) => /remote size not measured/.test(x)));
            assert.equal(measured, 0);
        } finally { e.cleanup(); }
    });

    test('local store below the warning level: remoteBytes stays null, cache never read', async () => {
        const e = mkEnv({ storeBytes: 1000 });
        try {
            let read = 0;
            const r = await probeBeadsSize({
                beadsDir: e.beads, syncRemote: REMOTE, env: { [ENV_WARN_MB]: '1' },
                remoteCache: { read: () => { read++; return null; }, write: () => null },
                measureRemote: () => assert.fail('no remote measurement'),
            });
            assert.equal(r.level, 'ok');
            assert.equal(toBeadsSizeSummary(r).remoteBytes, null);
            assert.equal(read, 0);
        } finally { e.cleanup(); }
    });
});
