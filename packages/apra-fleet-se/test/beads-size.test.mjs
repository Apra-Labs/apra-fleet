import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
    MB,
    probeBeadsSize,
    resolveBeadsSizeConfig,
    resolveDoltStoreDir,
    gitUrlFromSyncRemote,
    readFlatYamlKey,
    sumLsTreeSizes,
    measureRemoteDoltData,
    runGitBounded,
    formatBeadsSizeMessage,
    createBeadsSizeMonitor,
    resolvePlaybookPath,
    toBeadsSizeSummary,
    redactUrl,
    ENV_WARN_MB,
    ENV_CRITICAL_MB,
    ENV_SIZE_REPORTED,
    createFileRemoteCache,
    formatAge,
    beadsSizeLaunchLine,
} from '../src/supervisor/beads-size.mjs';
import { beadsSizeMain } from '../bin/beads-size.mjs';

// src/supervisor/beads-size.mjs: the shared beads database size probe (local
// Dolt store on disk; the git-backed remote's refs/dolt/data tree only when
// the local store is over the threshold) and the message every surface shows.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..');
const NO_ENV = {};

function mkProject({ mode = 'embedded', storeBytes = 0, extra = {} } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beads-size-test-'));
    const beads = path.join(root, '.beads');
    fs.mkdirSync(beads);
    if (mode) fs.writeFileSync(path.join(beads, 'metadata.json'), JSON.stringify({ backend: 'dolt', dolt_mode: mode }));
    const store = path.join(beads, mode === 'embedded' ? 'embeddeddolt' : 'dolt', 'beads', '.dolt');
    fs.mkdirSync(store, { recursive: true });
    if (storeBytes > 0) {
        // Sparse/truncated file: apparent size is what lstat reports.
        const fd = fs.openSync(path.join(store, 'chunk'), 'w');
        fs.ftruncateSync(fd, storeBytes);
        fs.closeSync(fd);
    }
    fs.writeFileSync(path.join(store, 'manifest'), 'x'.repeat(10));
    for (const [rel, content] of Object.entries(extra)) {
        fs.mkdirSync(path.dirname(path.join(beads, rel)), { recursive: true });
        fs.writeFileSync(path.join(beads, rel), content);
    }
    return { root, beads, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

describe('thresholds: env > .beads config > default', () => {
    test('defaults are 100 MB warning and 300 MB critical', () => {
        const c = resolveBeadsSizeConfig({ beadsDir: null, env: NO_ENV });
        assert.equal(c.warnBytes, 100 * MB);
        assert.equal(c.criticalBytes, 300 * MB);
        assert.equal(c.warnSource, 'default');
    });

    test('project config (config.local.yaml over config.yaml) overrides the default', () => {
        const p = mkProject({ extra: { 'config.yaml': 'sync.remote: "git+https://x/y.git"\nbeads-size.warn-mb: 150\nbeads-size.critical-mb: 400 # louder\n', 'config.local.yaml': 'beads-size.warn-mb: "175"\n' } });
        try {
            const c = resolveBeadsSizeConfig({ beadsDir: p.beads, env: NO_ENV });
            assert.equal(c.warnBytes, 175 * MB);
            assert.equal(c.criticalBytes, 400 * MB);
            assert.match(c.warnSource, /config\.local\.yaml/);
        } finally { p.cleanup(); }
    });

    test('env overrides project config; a critical level below warning is lifted to it', () => {
        const p = mkProject({ extra: { 'config.yaml': 'beads-size.warn-mb: 150\n' } });
        try {
            const c = resolveBeadsSizeConfig({ beadsDir: p.beads, env: { [ENV_WARN_MB]: '50', [ENV_CRITICAL_MB]: '20' } });
            assert.equal(c.warnBytes, 50 * MB);
            assert.equal(c.criticalBytes, 50 * MB);
            assert.equal(c.warnSource, `env ${ENV_WARN_MB}`);
        } finally { p.cleanup(); }
    });

    test('readFlatYamlKey reads flat dotted keys, strips quotes and comments', () => {
        assert.equal(readFlatYamlKey('a: 1\nsync.remote: "git+https://h/r.git"\n', 'sync.remote'), 'git+https://h/r.git');
        assert.equal(readFlatYamlKey('beads-size.warn-mb: 5 # c\n', 'beads-size.warn-mb'), '5');
        assert.equal(readFlatYamlKey('x: 1\n', 'beads-size.warn-mb'), null);
    });
});

describe('local measurement', () => {
    test('below threshold -> ok, no message; store chosen from metadata.json, backup/ not counted', async () => {
        const p = mkProject({ storeBytes: 2 * MB, extra: { 'backup/big': 'y'.repeat(1000) } });
        try {
            const r = await probeBeadsSize({ beadsDir: p.beads, env: NO_ENV, measureRemote: () => assert.fail('remote must not be measured under threshold') });
            assert.equal(r.level, 'ok');
            assert.equal(r.message, null);
            assert.equal(r.local.dir, path.join(p.beads, 'embeddeddolt'));
            assert.equal(r.local.bytes, 2 * MB + 10);
            assert.ok(r.beadsTotalBytes >= r.local.bytes + 1000);
        } finally { p.cleanup(); }
    });

    test('server mode measures .beads/dolt', () => {
        const p = mkProject({ mode: 'server' });
        try {
            assert.equal(resolveDoltStoreDir(p.beads), path.join(p.beads, 'dolt'));
        } finally { p.cleanup(); }
    });

    test('no .beads / no store -> level error with the reason, never silent', async () => {
        const r = await probeBeadsSize({ beadsDir: null, env: NO_ENV });
        assert.equal(r.level, 'error');
        assert.match(r.message, /beads database size check failed/);
        assert.match(r.message, /no \.beads directory was found/);
        const p = mkProject();
        fs.rmSync(path.join(p.beads, 'embeddeddolt'), { recursive: true });
        try {
            const r2 = await probeBeadsSize({ beadsDir: p.beads, env: NO_ENV });
            assert.equal(r2.level, 'error');
            assert.match(r2.message, /no Dolt store \(embeddeddolt\/ or dolt\/\) found/);
        } finally { p.cleanup(); }
    });
});

describe('over threshold: remote measured, message names sizes, threshold, playbook, and who runs it', () => {
    test('warning level with a measured remote', async () => {
        const p = mkProject({ storeBytes: 3 * MB, extra: { 'config.yaml': 'sync.remote: "git+https://user:tok@example.invalid/o/r.git"\n' } });
        try {
            let asked;
            const r = await probeBeadsSize({
                beadsDir: p.beads,
                env: { [ENV_WARN_MB]: '1', [ENV_CRITICAL_MB]: '10' },
                playbook: { path: '/inst/docs/beads-maintenance-playbook.md', exists: true },
                remoteCache: null, measureRemote: async (o) => { asked = o; return { bytes: 4 * MB }; },
            });
            assert.equal(asked.url, 'https://user:tok@example.invalid/o/r.git');
            assert.equal(r.level, 'warning');
            assert.equal(r.remote.url, 'https://example.invalid/o/r.git', 'credentials are redacted');
            const m = r.message;
            assert.match(m, /local Dolt store 3\.0 MB/);
            assert.match(m, /remote refs\/dolt\/data 4\.0 MB/);
            assert.match(m, /warning threshold 1\.0 MB, critical 10\.0 MB/);
            assert.match(m, /\/inst\/docs\/beads-maintenance-playbook\.md/);
            assert.match(m, /a person must run it between sprints, after notifying everyone/);
            assert.match(m, /Nothing runs it automatically/);
            assert.ok(!m.includes('tok'));
            assert.ok(/^[\x20-\x7e]*$/.test(m), 'message is ASCII');
        } finally { p.cleanup(); }
    });

    test('a remote over the critical level raises the level to critical', async () => {
        const p = mkProject({ storeBytes: 2 * MB });
        try {
            const r = await probeBeadsSize({ beadsDir: p.beads, syncRemote: 'git+https://h/r.git', env: { [ENV_WARN_MB]: '1', [ENV_CRITICAL_MB]: '5' }, remoteCache: null, measureRemote: async () => ({ bytes: 6 * MB }) });
            assert.equal(r.level, 'critical');
            assert.match(r.message, /CRITICALLY large/);
        } finally { p.cleanup(); }
    });

    test('non-git and unset remotes, and remote failures, are reported in the message', async () => {
        const p = mkProject({ storeBytes: 2 * MB });
        try {
            const env = { [ENV_WARN_MB]: '1' };
            const r1 = await probeBeadsSize({ beadsDir: p.beads, syncRemote: 'aws://bucket/db', env });
            assert.equal(r1.level, 'warning');
            assert.match(r1.message, /remote size not measured: sync\.remote 'aws:\/\/bucket\/db' is not a git-backed remote/);
            const r2 = await probeBeadsSize({ beadsDir: p.beads, syncRemote: '', env });
            assert.match(r2.message, /no sync\.remote is configured/);
            const r3 = await probeBeadsSize({ beadsDir: p.beads, syncRemote: 'git+https://h/r.git', env, remoteCache: null, measureRemote: async () => ({ error: 'measuring refs/dolt/data on https://h/r.git timed out after 1s (git fetch)' }) });
            assert.match(r3.message, /timed out after 1s/);
        } finally { p.cleanup(); }
    });

    test('a playbook missing from the install is said, not printed as a dead path', () => {
        const m = formatBeadsSizeMessage({ level: 'warning', local: { dir: '/d', bytes: MB }, warnBytes: MB, criticalBytes: 3 * MB, errors: [], playbook: { path: '/x/p.md', exists: false } });
        assert.match(m, /not found at \/x\/p\.md -- this install did not ship it/);
    });
});

describe('remote measurement against a real git remote (file://, no network)', () => {
    let tmp, remote;
    before(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beads-size-remote-'));
        const work = path.join(tmp, 'work');
        remote = path.join(tmp, 'remote.git');
        const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
        fs.mkdirSync(work);
        git(work, 'init', '-q');
        fs.writeFileSync(path.join(work, 'a'), 'a'.repeat(1000));
        fs.mkdirSync(path.join(work, 'sub'));
        fs.writeFileSync(path.join(work, 'sub', 'b'), 'b'.repeat(234));
        git(work, 'add', '.');
        git(work, 'commit', '-q', '-m', 'data');
        git(tmp, 'init', '--bare', '-q', remote);
        git(work, 'push', '-q', remote, 'HEAD:refs/dolt/data');
    });
    after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    test('sums the blob sizes of refs/dolt/data and removes its temp repo', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(tmp, 'scratch-'));
        const r = await measureRemoteDoltData({ url: pathToFileURL(remote).href, timeoutMs: 60_000, tmpRoot });
        assert.deepEqual(r, { bytes: 1234 });
        assert.deepEqual(fs.readdirSync(tmpRoot), [], 'temp bare repo removed');
    });

    test('a remote without refs/dolt/data is a reported failure', async () => {
        const empty = path.join(tmp, 'empty.git');
        execFileSync('git', ['init', '--bare', '-q', empty]);
        const r = await measureRemoteDoltData({ url: pathToFileURL(empty).href, timeoutMs: 60_000, tmpRoot: tmp });
        assert.match(r.error, /failed at 'git fetch'/);
    });

    test('a git step past its deadline is killed and reported as a timeout', async () => {
        const r = await measureRemoteDoltData({
            url: 'https://h/r.git', timeoutMs: 5, tmpRoot: tmp,
            runGit: async (args) => (args[0] === 'fetch' ? { code: null, stdout: '', stderr: '', timedOut: true } : { code: 0, stdout: '', stderr: '' }),
        });
        assert.match(r.error, /timed out after 0s \(git fetch\)/);
        const real = await runGitBounded(['--version'], { cwd: tmp, timeoutMs: 30_000 });
        assert.equal(real.code, 0);
    });

    test('sumLsTreeSizes counts blobs only; gitUrlFromSyncRemote / redactUrl', () => {
        const t = '100644 blob 0123abcd     12\ta\n040000 tree 89ab -\tsub\n100644 blob 4567ef 30\tsub/b\n';
        assert.deepEqual(sumLsTreeSizes(t), { bytes: 42, blobs: 2 });
        assert.deepEqual(gitUrlFromSyncRemote('git+ssh://git@h/r.git'), { url: 'ssh://git@h/r.git' });
        assert.equal(redactUrl('https://u:p@h/r'), 'https://h/r');
    });
});

describe('supervisor monitor: cached, periodic, one WARNING line per non-ok check', () => {
    test('start() checks once and schedules an unref timer; readers only read the cache', async () => {
        const lines = [];
        let calls = 0;
        let scheduled;
        const results = [
            { level: 'warning', message: 'beads database is large: X' },
            { level: 'ok', message: null },
        ];
        const m = createBeadsSizeMonitor({
            getBeadsDir: () => '/p/.beads',
            getSyncRemote: () => 'git+https://h/r.git',
            probe: async (o) => { assert.equal(o.beadsDir, '/p/.beads'); assert.equal(o.syncRemote, 'git+https://h/r.git'); return results[calls++]; },
            log: (l) => lines.push(l),
            intervalMs: 1000,
            setInterval: (fn, ms) => { scheduled = { fn, ms }; return { unref() { scheduled.unref = true; } }; },
            clearInterval: () => { scheduled.cleared = true; },
        });
        assert.equal(m.get(), null);
        assert.equal(m.getWarning(), null);
        await m.start();
        assert.equal(calls, 1);
        assert.equal(scheduled.ms, 1000);
        assert.equal(scheduled.unref, true);
        assert.deepEqual(lines, ['[supervisor] WARNING: beads database is large: X']);
        assert.equal(m.getWarning(), 'beads database is large: X');
        m.get(); m.getWarning();
        assert.equal(calls, 1, 'readers never trigger a measurement');
        await scheduled.fn();
        await m.checkNow();
        assert.equal(lines.length, 1, 'an ok check logs nothing');
        assert.equal(m.getWarning(), null);
        m.stop();
        assert.equal(scheduled.cleared, true);
    });

    test('toBeadsSizeSummary is the health shape', () => {
        assert.equal(toBeadsSizeSummary(null), null);
        const s = toBeadsSizeSummary({ level: 'critical', checkedAt: 't', local: { dir: '/d', bytes: 5 }, beadsTotalBytes: 9, remote: { url: 'u', bytes: 7, measuredAt: 'm1' }, warnBytes: 1, criticalBytes: 2, playbook: { path: '/p.md', exists: true }, errors: [], message: 'm' });
        assert.deepEqual(s, { level: 'critical', checkedAt: 't', localBytes: 5, localDir: '/d', beadsTotalBytes: 9, remoteBytes: 7, remoteUrl: 'u', remoteMeasuredAt: 'm1', warnBytes: 1, criticalBytes: 2, playbookPath: '/p.md', errors: [], message: 'm' });
    });
});

describe('playbook and CLI', () => {
    test('resolvePlaybookPath points at this package\'s docs/ and the file exists in the repo', () => {
        const p = resolvePlaybookPath();
        assert.equal(p.path, path.join(PKG, 'docs', 'beads-maintenance-playbook.md'));
        assert.equal(p.exists, true);
    });

    test('bin/beads-size.mjs walks up to .beads and prints one tagged line; exit 0 even when large', async () => {
        const p = mkProject({ storeBytes: 2 * MB });
        try {
            const sub = path.join(p.root, 'a', 'b');
            fs.mkdirSync(sub, { recursive: true });
            const out = [];
            let seen;
            const code = await beadsSizeMain(['--cwd', sub], {
                out: (s) => out.push(s),
                probe: async (o) => { seen = o.beadsDir; return probeBeadsSize({ ...o, syncRemote: '', env: { [ENV_WARN_MB]: '1' } }); },
            });
            assert.equal(code, 0);
            assert.equal(seen, p.beads);
            assert.match(out[0], /^WARNING: beads database is large: local Dolt store 2\.0 MB/);
            const ok = [];
            await beadsSizeMain(['--cwd', sub], { out: (s) => ok.push(s), probe: (o) => probeBeadsSize({ ...o, env: NO_ENV }) });
            assert.match(ok[0], /^OK: beads database local Dolt store 2\.0 MB .* under the warning threshold 100\.0 MB\./);
            assert.equal(await beadsSizeMain(['--bogus'], { err: () => {} }), 2);
        } finally { p.cleanup(); }
    });
});

test('no code path in this feature runs the destructive maintenance (prune / flatten / reset-data)', () => {
    for (const rel of ['src/supervisor/beads-size.mjs', 'bin/beads-size.mjs']) {
        const src = fs.readFileSync(path.join(PKG, rel), 'utf8');
        assert.ok(!/\b(bd|dolt)\b[^\n'"`]*\b(prune|flatten|compact|reset-data|reset --data)\b/.test(src), `${rel} must not invoke maintenance`);
        assert.ok(!/['"`](prune|flatten|compact|reset-data)['"`]/.test(src), `${rel} must not pass a maintenance subcommand`);
    }
});

describe('remote measured at most once per remote interval (default 24h), age shown', () => {
    const H = 60 * 60 * 1000;
    function memCache() {
        const m = new Map();
        return { read: (u) => m.get(u) ?? null, write: (u, e) => { m.set(u, e); }, m };
    }

    test('a fresh cached result is reused with its age; a stale one is re-measured', async () => {
        const p = mkProject({ storeBytes: 2 * MB });
        try {
            const cache = memCache();
            let measured = 0;
            let t = Date.UTC(2026, 11, 3, 0, 0, 0);
            const run = () => probeBeadsSize({
                beadsDir: p.beads, syncRemote: 'git+https://u:p@h/r.git', env: { [ENV_WARN_MB]: '1' },
                remoteCache: cache, now: () => t,
                measureRemote: async () => { measured++; return { bytes: (3 + measured) * MB }; },
            });
            const r1 = await run();
            assert.equal(measured, 1);
            assert.match(r1.message, /remote refs\/dolt\/data 4\.0 MB \(https:\/\/h\/r\.git, measured just now\)/);
            assert.deepEqual([...cache.m.keys()], ['https://h/r.git'], 'keyed by the redacted URL');

            t += 3 * H;
            const r2 = await run();
            assert.equal(measured, 1, 'not re-measured within 24h');
            assert.match(r2.message, /remote refs\/dolt\/data 4\.0 MB \(https:\/\/h\/r\.git, measured 3h ago\)/);
            assert.equal(r2.remote.measuredAt, new Date(t - 3 * H).toISOString());

            t += 22 * H; // 25h after the measurement
            const r3 = await run();
            assert.equal(measured, 2, 're-measured once the cached result is 24h old');
            assert.match(r3.message, /5\.0 MB \(https:\/\/h\/r\.git, measured just now\)/);
        } finally { p.cleanup(); }
    });

    test('FLEET_BEADS_SIZE_REMOTE_INTERVAL_MS overrides the interval; failures are cached too, with their age', async () => {
        const p = mkProject({ storeBytes: 2 * MB });
        try {
            const cache = memCache();
            let measured = 0;
            let t = 1_000_000_000_000;
            const run = (env) => probeBeadsSize({
                beadsDir: p.beads, syncRemote: 'git+https://h/r.git', env: { [ENV_WARN_MB]: '1', ...env },
                remoteCache: cache, now: () => t,
                measureRemote: async () => { measured++; return { error: 'fetch failed' }; },
            });
            await run({});
            t += 2 * H;
            const r = await run({});
            assert.equal(measured, 1, 'a failed measurement is not retried within the interval');
            assert.match(r.message, /remote size not measured \(2h ago\): fetch failed/);
            await run({ FLEET_BEADS_SIZE_REMOTE_INTERVAL_MS: String(H) });
            assert.equal(measured, 2, 'a 1h interval re-measures a 2h-old result');
        } finally { p.cleanup(); }
    });

    test('the default file cache in the supervisor data dir is shared across probes', async () => {
        const p = mkProject({ storeBytes: 2 * MB });
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beads-size-cache-'));
        const prev = process.env.FLEET_SE_DATA_DIR;
        process.env.FLEET_SE_DATA_DIR = dataDir;
        try {
            let measured = 0;
            const run = () => probeBeadsSize({ beadsDir: p.beads, syncRemote: 'git+https://h/shared.git', env: { [ENV_WARN_MB]: '1' }, measureRemote: async () => { measured++; return { bytes: MB }; } });
            await run();
            await run();
            assert.equal(measured, 1);
            const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'beads-size-remote.json'), 'utf8'));
            assert.equal(onDisk['https://h/shared.git'].bytes, MB);
            assert.equal(createFileRemoteCache({ filePath: path.join(dataDir, 'beads-size-remote.json') }).read('https://h/shared.git').bytes, MB);
        } finally {
            if (prev === undefined) delete process.env.FLEET_SE_DATA_DIR; else process.env.FLEET_SE_DATA_DIR = prev;
            fs.rmSync(dataDir, { recursive: true, force: true });
            p.cleanup();
        }
    });

    test('formatAge', () => {
        assert.equal(formatAge(30_000), 'just now');
        assert.equal(formatAge(25 * 60_000), '25m ago');
        assert.equal(formatAge(47 * H), '47h ago');
        assert.equal(formatAge(72 * H), '3d ago');
    });
});

describe('direct sprint CLI launch: one local-only line at the top of the run log', () => {
    test('over threshold -> one tagged line, local only (no remote fetch), found by walking up from cwd', async () => {
        const p = mkProject({ storeBytes: 2 * MB, extra: { 'config.yaml': 'sync.remote: "git+https://h/r.git"\nbeads-size.warn-mb: 1\n' } });
        try {
            const sub = path.join(p.root, 'x');
            fs.mkdirSync(sub);
            let opts;
            const line = await beadsSizeLaunchLine({
                cwd: sub, env: {},
                probe: (o) => { opts = o; return probeBeadsSize({ ...o, remoteCache: null, measureRemote: () => assert.fail('no remote fetch on a launch') }); },
            });
            assert.equal(opts.skipRemote, true);
            assert.equal(opts.beadsDir, p.beads);
            assert.match(line, /^\[beads-size\] WARNING: beads database is large: local Dolt store 2\.0 MB/);
            assert.ok(!/remote/.test(line), 'local only: no remote size and no remote note');
            assert.match(line, /a person must run it between sprints/);
        } finally { p.cleanup(); }
    });

    test('nothing to say: under threshold, no local .beads, or the supervisor already wrote it', async () => {
        const p = mkProject({ storeBytes: 2 * MB });
        try {
            assert.equal(await beadsSizeLaunchLine({ cwd: p.root, env: {} }), null);
            assert.equal(await beadsSizeLaunchLine({ cwd: p.root, env: { [ENV_WARN_MB]: '1', [ENV_SIZE_REPORTED]: '1' } }), null);
            assert.equal(await beadsSizeLaunchLine({ cwd: p.root, env: {}, discover: () => null }), null);
            assert.match(await beadsSizeLaunchLine({ cwd: p.root, env: {}, probe: async () => { throw new Error('boom'); } }), /^\[beads-size\] ERROR: .*boom/);
        } finally { p.cleanup(); }
    });

    test('bin/cli.mjs prints it right after argument validation, before any launch output', () => {
        const src = fs.readFileSync(path.join(PKG, 'bin', 'cli.mjs'), 'utf8');
        const at = src.indexOf('await beadsSizeLaunchLine({ cwd: process.cwd() })');
        assert.ok(at > src.indexOf('Missing required flags'), 'after the required-flag check');
        assert.ok(at < src.indexOf("console.log('Starting fleet-sprint')"), 'before the launch banner');
    });
});
