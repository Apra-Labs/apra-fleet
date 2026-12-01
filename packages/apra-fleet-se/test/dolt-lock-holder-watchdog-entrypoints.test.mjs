// The lock-holder watchdog through the real D-push and D-pull entry points
// (injected command(), clock, timer and sleep), plus one real-filesystem case
// on POSIX: a child process holding a beads gate lock in a temp clone layout is
// named by the generated Linux/macOS probe.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bdSyncCommandFor, unwrapSyncHeartbeat, syncIdOf, withSyncHeartbeat, bdSyncIdFor } from '../fleet-sprint/bd-sync-command.mjs';
import { spawn, execFileSync } from 'node:child_process';

import { buildLockHolderProbe, parseLockHolderProbe, BEADS_LOCK_FILES } from '../fleet-sprint/beads-lock-probe.mjs';
import {
    doltPullBefore,
    doltPushAfter,
    invalidateSyncRemoteCache,
    clearLastSyncedTip,
    clearTipProbeFailures,
    setMemberTargetResolver,
    DOLT_LOCK_PROBE_AFTER_MS,
} from '../fleet-sprint/dolt-sync.mjs';
import { DoltLockHeldError } from '../fleet-sprint/errors.mjs';

const SYNC_REMOTE = 'git+https://example.com/org/repo.git';
const CONNECTION_RESET = 'Error: fetch from origin/main: connection reset by peer';

function fakeTimer() {
    const timers = [];
    return {
        timers,
        set(fn, ms) { const t = { fn, ms, cleared: false, fired: false }; timers.push(t); return t; },
        clear(t) { t.cleared = true; },
        /** Fire every armed, not-yet-fired, not-cleared watchdog. */
        fireArmed() {
            for (const t of timers) {
                if (!t.cleared && !t.fired) { t.fired = true; t.fn(); }
            }
        },
    };
}

async function flush() {
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
}

/**
 * A scripted member: each `bd dolt <op>` attempt is answered by the next
 * entry of `script` -- 'hang' (held open until releaseAll()), or a result.
 * The landed check sees the remote tip move once a push succeeded.
 */
function scriptedMember({ target, op, script, probeOutput }) {
    const calls = [];
    const pendingReleases = [];
    let attempts = 0;
    let pushed = 0;
    // The probe carries the sync id of the attempt it watches.
    const probes = new Set();
    const command = async (wire) => {
        const id = syncIdOf(wire);
        if (id) probes.add(buildLockHolderProbe(target, { syncId: id }));
        const cmd = unwrapSyncHeartbeat(wire); // the bd command inside the heartbeat wrapper
        calls.push(cmd);
        if (cmd.includes('bd config get sync.remote')) return { ok: true, output: JSON.stringify({ value: SYNC_REMOTE }), error: null };
        if (probes.has(cmd)) return { ok: true, output: probeOutput, error: null };
        if (cmd.includes('ls-remote')) return { ok: true, output: `${(pushed > 0 ? 'b' : 'a').repeat(40)}\trefs/dolt/data\n`, error: null };
        if (cmd.endsWith(`bd dolt ${op}`)) {
            const step = script[Math.min(attempts, script.length - 1)];
            attempts += 1;
            if (step === 'hang') {
                return new Promise((resolve) => pendingReleases.push(() => resolve({ ok: true, output: '', error: null })));
            }
            if (step.ok && op === 'push') pushed += 1;
            return step;
        }
        return { ok: true, output: '', error: null };
    };
    return {
        command,
        probeCalls: () => calls.filter((c) => probes.has(c)).length,
        syncCalls: () => calls.filter((c) => c.endsWith(`bd dolt ${op}`)),
        releaseAll: () => { while (pendingReleases.length) pendingReleases.shift()(); },
    };
}

beforeEach(() => {
    invalidateSyncRemoteCache();
    clearLastSyncedTip();
    clearTipProbeFailures();
    setMemberTargetResolver(null);
});

describe('watchdog through the entry points', () => {
    test('D-pull: one probe per silent attempt across a retried step, each logged', async () => {
        const target = { os: 'linux', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const logs = [];
        // Attempt 1 hangs then fails transiently; attempt 2 hangs then succeeds.
        let hangRelease = [];
        const calls = [];
        const probes = new Set();
        let attempts = 0;
        const command = async (wire) => {
            const id = syncIdOf(wire);
            if (id) probes.add(buildLockHolderProbe(target, { syncId: id }));
            const cmd = unwrapSyncHeartbeat(wire);
            calls.push(cmd);
            if (cmd.includes('bd config get sync.remote')) return { ok: true, output: JSON.stringify({ value: SYNC_REMOTE }), error: null };
            if (probes.has(cmd)) return { ok: true, output: `HOLDER\t${4000 + attempts}\t00:59\t.beads/embeddeddolt.gate.lock\tbd dolt pull\n`, error: null };
            if (cmd.endsWith('bd dolt pull')) {
                attempts += 1;
                const result = attempts === 1 ? { ok: false, output: '', error: CONNECTION_RESET } : { ok: true, output: '', error: null };
                return new Promise((resolve) => hangRelease.push(() => resolve(result)));
            }
            return { ok: true, output: '', error: null };
        };
        const pull = doltPullBefore('m1', { command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, sleep: async () => {}, lockProbeTimer: timer, log: (l) => logs.push(l) });
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            await flush();
            clock += 61_000;
            timer.fireArmed();
            await flush();
            assert.strictEqual(calls.filter((c) => probes.has(c)).length, attempt, `exactly one probe after attempt ${attempt} went silent`);
            hangRelease.shift()();
        }
        assert.strictEqual((await pull).ok, true);
        assert.strictEqual(timer.timers.length, 2, 'one watchdog per attempt');
        const probeLogs = logs.filter((l) => /Beads lock holders: pid \d+/.test(l));
        assert.strictEqual(probeLogs.length, 2, logs.join('\n'));
        assert.match(probeLogs[0], /pid 4001 \(age 59s\) on \.beads\/embeddeddolt\.gate\.lock: bd dolt pull/);
    });

    test('D-push held by a foreign process: typed error with holder pid and command line before 600s; the push mutex is kept until the abandoned push ends', async () => {
        const target = { os: 'windows', shell: 'gitbash' };
        let clock = 0;
        const timer = fakeTimer();
        const m = scriptedMember({ target, op: 'push', script: ['hang'], probeOutput: 'HOLDER\t9001\t3600\t.beads/dolt.gate.lock\tbd.exe dolt push --stale\n' });
        const events = [];
        const mutex = {
            acquire: async () => { events.push('acquire'); return { token: 't1' }; },
            release: async () => { events.push('release'); },
        };
        const push = doltPushAfter('win', { command: m.command, memberTarget: target, mutex, now: () => clock, lockProbeTimer: timer }).then(() => null, (e) => e);
        await flush();
        clock = 61_000;
        timer.fireArmed();
        await flush();
        clock = 71_000;
        timer.fireArmed(); // the one re-probe still names the same holder
        const err = await push;
        assert.ok(err instanceof DoltLockHeldError, `got ${err && err.name}: ${err && err.message}`);
        assert.strictEqual(err.code, 'DOLT_BEADS_LOCK_HELD');
        assert.match(err.message, /^\[Dolt\] D-push for member 'win' failed: a beads lock/);
        assert.match(err.message, /pid 9001/);
        assert.match(err.message, /bd\.exe dolt push --stale/);
        assert.ok(clock < 600_000);
        assert.deepStrictEqual(m.syncCalls(), [bdSyncCommandFor('bd dolt push', target)], 'not retried');

        await flush();
        assert.deepStrictEqual(events, ['acquire'], 'mutex NOT released while the abandoned push still runs');
        m.releaseAll();
        await flush();
        assert.deepStrictEqual(events, ['acquire', 'release'], 'released once the abandoned push ended');
    });

    test('D-push held by a foreign process: an abandoned push that never ends does not hold the mutex past the bound', async () => {
        // The heartbeat keeps the abandoned (lock-blocked) command alive up to
        // the total limit, so the mutex hold is bounded separately.
        const target = { os: 'linux', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const logs = [];
        const m = scriptedMember({ target, op: 'push', script: ['hang'], probeOutput: 'HOLDER\t9001\t3600\t.beads/dolt.gate.lock\tbd dolt push --stale\n' });
        const events = [];
        const mutex = {
            acquire: async () => { events.push('acquire'); return { token: 't1' }; },
            release: async () => { events.push('release'); },
        };
        const push = doltPushAfter('lin', { command: m.command, memberTarget: target, mutex, now: () => clock, lockProbeTimer: timer, abandonedHoldMs: 40, log: (l) => logs.push(l) }).then(() => null, (e) => e);
        await flush();
        clock = 61_000;
        timer.fireArmed();
        await flush();
        clock = 71_000;
        timer.fireArmed(); // the one re-probe still names the same holder
        const err = await push;
        assert.ok(err instanceof DoltLockHeldError, `got ${err && err.name}`);
        assert.deepStrictEqual(events, ['acquire'], 'held while within the bound');
        await new Promise((r) => setTimeout(r, 150));
        await flush();
        assert.deepStrictEqual(events, ['acquire', 'release'], 'released at the bound although the abandoned push never ended');
        assert.ok(logs.some((l) => /STILL running on the member after .* releasing the push mutex/.test(l)), logs.join('\n'));
        m.releaseAll();
        await flush();
        assert.deepStrictEqual(events, ['acquire', 'release'], 'never released twice');
    });

    test('the default bound is the silence limit plus grace, not the total limit', async () => {
        const target = { os: 'linux', shell: '' };
        const timer = fakeTimer();
        const logs = [];
        const m = scriptedMember({ target, op: 'push', script: ['hang'], probeOutput: 'HOLDER\t9001\t3600\t.beads/dolt.gate.lock\tbd dolt push --stale\n' });
        const mutex = { acquire: async () => ({ token: 't1' }), release: async () => {} };
        let clock = 0;
        const push = doltPushAfter('lin', { command: m.command, memberTarget: target, mutex, now: () => clock, lockProbeTimer: timer, log: (l) => logs.push(l) }).then(() => null, (e) => e);
        await flush();
        clock = 61_000;
        timer.fireArmed();
        await flush();
        timer.fireArmed(); // the re-probe
        await push;
        assert.ok(logs.some((l) => /keeping the push mutex until that command ends \(at most 660s\)/.test(l)), logs.join('\n'));
        m.releaseAll();
        await flush();
    });

    test('fast D-push and D-pull: no probe, watchdog disarmed', async () => {
        const target = { os: 'darwin', shell: '' };
        for (const op of ['pull', 'push']) {
            const timer = fakeTimer();
            const m = scriptedMember({ target, op, script: [{ ok: true, output: '', error: null }], probeOutput: '' });
            const result = op === 'pull'
                ? await doltPullBefore('m1', { command: m.command, remoteTipFingerprint: false, memberTarget: target, lockProbeTimer: timer })
                : await doltPushAfter('m1', { command: m.command, memberTarget: target, lockProbeTimer: timer });
            assert.strictEqual(result.ok, true, op);
            assert.strictEqual(m.probeCalls(), 0, `${op}: no probe`);
            assert.ok(timer.timers.length >= 1 && timer.timers.every((t) => t.cleared), `${op}: every watchdog disarmed`);
            assert.strictEqual(timer.timers[0].ms, DOLT_LOCK_PROBE_AFTER_MS);
        }
    });
});

// ---------------------------------------------------------------------------
// Real filesystem, POSIX only
// ---------------------------------------------------------------------------

const POSIX_SKIP = process.platform === 'win32'
    ? 'the generated probe is the Linux/macOS one; this host is Windows, where the probe lists candidates instead of holders'
    : false;

test('POSIX: the generated probe names the child process holding a beads gate lock', { skip: POSIX_SKIP }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beads-lock-probe-'));
    const lockRel = BEADS_LOCK_FILES[0];
    const lockAbs = path.join(root, lockRel);
    fs.mkdirSync(path.dirname(lockAbs), { recursive: true });
    fs.writeFileSync(lockAbs, '');
    // The child opens the lock file and keeps the descriptor until killed.
    const child = spawn(process.execPath, ['-e', `require('fs').openSync(${JSON.stringify(lockAbs)}, 'r+'); process.stdout.write('held\\n'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
        await new Promise((resolve, reject) => {
            child.stdout.once('data', resolve);
            child.once('error', reject);
            child.once('exit', (code) => reject(new Error(`holder exited early (${code})`)));
        });
        const target = { os: process.platform === 'darwin' ? 'darwin' : 'linux', shell: '' };
        const output = execFileSync('/bin/sh', ['-c', buildLockHolderProbe(target)], { cwd: root, encoding: 'utf8' });
        const parsed = parseLockHolderProbe(output);
        assert.strictEqual(parsed.noLookup, null, `holders must be listable here: ${output}`);
        const holder = parsed.holders.find((h) => h.pid === child.pid);
        assert.ok(holder, `probe output must name pid ${child.pid}: ${output}`);
        assert.strictEqual(holder.lock, lockRel);
        assert.match(holder.commandLine, /node|-e/);
        assert.ok(holder.ageS !== null && holder.ageS >= 0);
    } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve)));
        fs.rmSync(root, { recursive: true, force: true });
    }
    assert.strictEqual(fs.existsSync(root), false, 'temp clone removed');
    let alive = true;
    try { process.kill(child.pid, 0); } catch { alive = false; }
    assert.strictEqual(alive, false, 'holder process is gone');
});

test('POSIX: the probe marks the bd started by the real wrapped sync command as own, and a plain holder as not', { skip: POSIX_SKIP }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beads-lock-own-'));
    const work = path.join(root, 'work');
    const bin = path.join(root, 'bin');
    const lockRel = BEADS_LOCK_FILES[0];
    const release = path.join(root, 'release');
    fs.mkdirSync(path.dirname(path.join(work, lockRel)), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(work, lockRel), '');
    // Both holders open the lock and exit on their own once `release` exists
    // (bounded at 30s), so nothing is left behind even if an assertion fails.
    const holdJs = `const fs=require('fs');fs.openSync(${JSON.stringify(lockRel)},'r+');process.stdout.write('held\\n');`
        + `const t0=Date.now();setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})||Date.now()-t0>30000)process.exit(0);},100);`;
    // A fake `bd` on PATH: the wrapped command runs `bd dolt pull` as-is.
    fs.writeFileSync(path.join(bin, 'bd'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(holdJs)}\n`, { mode: 0o755 });
    const target = { os: process.platform === 'darwin' ? 'darwin' : 'linux', shell: '' };
    const syncId = bdSyncIdFor('m1', "D-pull for 'm1'", 'bd dolt pull');
    const wrapped = withSyncHeartbeat('bd dolt pull', target, { intervalS: 1, capS: 60, syncId });
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const own = spawn('/bin/sh', ['-c', wrapped], { cwd: work, env, stdio: ['ignore', 'pipe', 'inherit'] });
    const foreign = spawn(process.execPath, ['-e', holdJs], { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = (child) => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve)));
    try {
        for (const child of [own, foreign]) {
            await new Promise((resolve, reject) => {
                child.stdout.on('data', (d) => { if (String(d).includes('held')) resolve(); });
                child.once('error', reject);
                child.once('exit', (code) => reject(new Error(`holder exited early (${code})`)));
            });
        }
        const output = execFileSync('/bin/sh', ['-c', buildLockHolderProbe(target, { syncId })], { cwd: work, encoding: 'utf8' });
        const parsed = parseLockHolderProbe(output);
        assert.strictEqual(parsed.noLookup, null, output);
        const foreignHolder = parsed.holders.find((h) => h.pid === foreign.pid);
        assert.ok(foreignHolder, `the plain holder pid ${foreign.pid} is listed: ${output}`);
        assert.strictEqual(foreignHolder.own, undefined, `the plain holder is not own: ${output}`);
        const ownHolders = parsed.holders.filter((h) => h.own);
        assert.strictEqual(ownHolders.length, 1, `exactly the wrapped sync's bd is own: ${output}`);
        assert.notStrictEqual(ownHolders[0].pid, foreign.pid);
        assert.match(ownHolders[0].commandLine, /node|-e/);
    } finally {
        fs.writeFileSync(release, '');
        await Promise.all([exited(own), exited(foreign)]);
        fs.rmSync(root, { recursive: true, force: true });
    }
    assert.strictEqual(fs.existsSync(root), false, 'temp dir removed');
    for (const pid of [own.pid, foreign.pid]) {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        assert.strictEqual(alive, false, `pid ${pid} is gone`);
    }
});
