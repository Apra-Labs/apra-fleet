// A `bd dolt pull`/`bd dolt push` that stays silent past the watchdog gets
// exactly one beads lock-holder probe on the same member; its result is
// logged; a lock held by a process older than the sync fails fast with a typed
// error naming the holder instead of waiting for the 600s inactivity kill. The
// probe command is built per member OS/shell. Fake timer + clock throughout.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';

import {
    buildLockHolderProbe,
    parseLockHolderProbe,
    parseProbeAgeSeconds,
    BEADS_LOCK_FILES,
} from '../fleet-sprint/beads-lock-probe.mjs';
import {
    doltPullBefore,
    invalidateSyncRemoteCache,
    clearLastSyncedTip,
    clearTipProbeFailures,
    setMemberTargetResolver,
    DOLT_LOCK_PROBE_AFTER_MS,
    DOLT_LOCK_REPROBE_AFTER_MS,
    DOLT_LOCK_HELD_FAIL_BOUND_MS,
} from '../fleet-sprint/dolt-sync.mjs';
import { DoltLockHeldError, DoltSyncError, DOLT_BEADS_LOCK_HELD_CODE } from '../fleet-sprint/errors.mjs';
import { bdSyncCommandFor, unwrapSyncHeartbeat, syncIdOf, bdSyncIdFor, withSyncHeartbeat, BD_SYNC_ID_ENV } from '../fleet-sprint/bd-sync-command.mjs';

// ---------------------------------------------------------------------------
// Probe command strings per member OS/shell
// ---------------------------------------------------------------------------

const LOCKS = '.beads/embeddeddolt.gate.lock .beads/dolt.gate.lock .beads/embeddeddolt/*/.dolt/noms/LOCK';

const LINUX_PROBE = 'if [ -d /proc/self/fd ]; then'
    + ` for f in ${LOCKS}; do [ -e "$f" ] || continue; a=$(readlink -f "$f");`
    + '  for d in /proc/[0-9]*/fd/*; do [ "$(readlink "$d" 2>/dev/null)" = "$a" ] || continue; p=$(echo "$d" | cut -d/ -f3);'
    + '   printf \'HOLDER\\t%s\\t%s\\t%s\\t%s\\n\' "$p" "$(ps -o etime= -p "$p" | tr -d \' \')" "$f" "$(tr \'\\0\' \' \' < /proc/$p/cmdline 2>/dev/null)";'
    + '  done; done | sort -u;'
    + 'elif command -v lsof >/dev/null 2>&1; then'
    + ` for f in ${LOCKS}; do [ -e "$f" ] || continue;`
    + '  for p in $(lsof -t -- "$f" 2>/dev/null | sort -u); do printf \'HOLDER\\t%s\\t%s\\t%s\\t%s\\n\' "$p" "$(ps -o etime= -p "$p" | tr -d \' \')" "$f" "$(ps -o args= -p "$p")"; done;'
    + ' done;'
    + 'else printf \'NOLOOKUP\\tneither /proc nor lsof is available on this member\\n\'; fi';

const MACOS_PROBE = 'if command -v lsof >/dev/null 2>&1; then'
    + ` for f in ${LOCKS}; do [ -e "$f" ] || continue;`
    + '  for p in $(lsof -t -- "$f" 2>/dev/null | sort -u); do printf \'HOLDER\\t%s\\t%s\\t%s\\t%s\\n\' "$p" "$(ps -o etime= -p "$p" | tr -d \' \')" "$f" "$(ps -o command= -p "$p")"; done;'
    + ' done;'
    + 'else printf \'NOLOOKUP\\tlsof is not available on this member\\n\'; fi';

const WINDOWS_PROBE_SCRIPT = "$ProgressPreference = 'SilentlyContinue';"
    + " Write-Output (@('NOLOOKUP', 'Windows has no built-in lookup of the process holding a file lock; listing running bd/dolt processes as candidates') -join [char]9);"
    + " Get-CimInstance Win32_Process -Filter \"Name='bd.exe' OR Name='dolt.exe'\" | ForEach-Object { Write-Output (@('CANDIDATE', $_.ProcessId, [int]((Get-Date) - $_.CreationDate).TotalSeconds, '-', $_.CommandLine) -join [char]9) }";

describe('buildLockHolderProbe: exact probe per member OS/shell', () => {
    test('linux walks /proc fds (lsof fallback, explicit NOLOOKUP otherwise)', () => {
        assert.strictEqual(buildLockHolderProbe({ os: 'linux', shell: '' }), LINUX_PROBE);
    });
    test('macOS uses lsof (explicit NOLOOKUP without it)', () => {
        assert.strictEqual(buildLockHolderProbe({ os: 'darwin', shell: '' }), MACOS_PROBE);
    });
    test('Windows PowerShell members run the PowerShell script as-is', () => {
        for (const shell of ['', 'powershell5', 'pwsh7']) {
            assert.strictEqual(buildLockHolderProbe({ os: 'windows', shell }), WINDOWS_PROBE_SCRIPT, `shell '${shell}'`);
        }
    });
    test('Windows Git Bash members run the same PowerShell script through -EncodedCommand', () => {
        const cmd = buildLockHolderProbe({ os: 'windows', shell: 'gitbash' });
        const m = /^powershell -NoProfile -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(cmd);
        assert.ok(m, cmd);
        assert.strictEqual(Buffer.from(m[1], 'base64').toString('utf16le'), WINDOWS_PROBE_SCRIPT);
    });
    test('an unresolved member gets the linux probe; no probe reads an environment variable', () => {
        assert.strictEqual(buildLockHolderProbe(null), LINUX_PROBE);
        for (const probe of [LINUX_PROBE, MACOS_PROBE, WINDOWS_PROBE_SCRIPT]) {
            assert.doesNotMatch(probe, /\$HOME|\$env:|\$\{|~\/|%[A-Za-z_]+%/);
        }
        // The lock names live in one constant.
        assert.deepStrictEqual([...BEADS_LOCK_FILES], LOCKS.split(' '));
    });
});

describe('parseLockHolderProbe', () => {
    test('holders, candidates, NOLOOKUP, etime ages, dedupe, glued stderr noise', () => {
        const out = [
            'HOLDER\t4242\t15:02\t.beads/embeddeddolt.gate.lock\tbd dolt push --x',
            'HOLDER\t4242\t15:02\t.beads/embeddeddolt.gate.lock\tbd dolt push --x',
            'HOLDER\t7\t1-02:00:05\t.beads/dolt.gate.lock\t/usr/bin/bd serve',
            '#< CLIXML<Objs/>NOLOOKUP\tno lookup here',
            'CANDIDATE\t99\t30\t-\tC:\\bd.exe dolt pull',
            'garbage line',
        ].join('\n');
        const r = parseLockHolderProbe(out);
        assert.deepStrictEqual(r.holders, [
            { pid: 4242, ageS: 902, lock: '.beads/embeddeddolt.gate.lock', commandLine: 'bd dolt push --x' },
            { pid: 7, ageS: 93605, lock: '.beads/dolt.gate.lock', commandLine: '/usr/bin/bd serve' },
        ]);
        assert.deepStrictEqual(r.candidates, [{ pid: 99, ageS: 30, lock: '-', commandLine: 'C:\\bd.exe dolt pull' }]);
        assert.strictEqual(r.noLookup, 'no lookup here');
        assert.strictEqual(parseProbeAgeSeconds('05:07'), 307);
        assert.strictEqual(parseProbeAgeSeconds('nonsense'), null);
        assert.deepStrictEqual(parseLockHolderProbe(''), { holders: [], candidates: [], noLookup: null });
    });
});

// ---------------------------------------------------------------------------
// The watchdog, through the real D-pull entry point
// ---------------------------------------------------------------------------

const SYNC_REMOTE = 'git+https://example.com/org/repo.git';

function fakeTimer() {
    const timers = [];
    return {
        timers,
        set(fn, ms) { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
        clear(t) { t.cleared = true; },
    };
}

/** Let pending promise chains run. */
async function flush() {
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
}

/**
 * A member whose `bd dolt pull` is held open by the test until release() and
 * whose lock-holder probe answers `probeOutput`.
 */
function silentMember({ target, probeOutput }) {
    const calls = [];
    let release = null;
    // The probe carries the sync id of the attempt it watches.
    const probes = new Set();
    let probeIndex = 0;
    const command = async (wire, opts) => {
        const id = syncIdOf(wire);
        if (id) probes.add(buildLockHolderProbe(target, { syncId: id }));
        const cmd = unwrapSyncHeartbeat(wire); // the bd command inside the heartbeat wrapper
        calls.push(cmd);
        if (cmd.includes('bd config get sync.remote')) return { ok: true, output: JSON.stringify({ value: SYNC_REMOTE }), error: null };
        if (probes.has(cmd)) {
            // An array answers successive probes in turn (the last one repeats).
            const out = Array.isArray(probeOutput) ? probeOutput[Math.min(probeIndex, probeOutput.length - 1)] : probeOutput;
            probeIndex += 1;
            return { ok: true, output: out, error: null };
        }
        if (/bd dolt pull$/.test(cmd)) return new Promise((resolve) => { release = () => resolve({ ok: true, output: '', error: null }); });
        return { ok: true, output: '', error: null };
    };
    return {
        command,
        calls,
        isProbe: (c) => probes.has(c),
        probeCalls: () => calls.filter((c) => probes.has(c)).length,
        syncCalls: () => calls.filter((c) => /bd dolt pull$/.test(c)),
        release: () => release(),
    };
}

beforeEach(() => {
    invalidateSyncRemoteCache();
    clearLastSyncedTip();
    clearTipProbeFailures();
    setMemberTargetResolver(null);
});

describe('lock-holder watchdog on a silent D-pull', () => {
    test('silent past 60s: exactly one probe for the attempt, logged with pid/age/command line, still waiting (own holder)', async () => {
        const target = { os: 'linux', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const logs = [];
        // The holder is younger than the attempt: this sync's own bd.
        const m = silentMember({ target, probeOutput: 'HOLDER\t5150\t00:58\t.beads/embeddeddolt.gate.lock\tbd dolt pull\n' });
        const pull = doltPullBefore('m1', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, lockProbeTimer: timer, log: (l) => logs.push(l) });
        await flush();
        assert.strictEqual(timer.timers.length, 1, 'one watchdog armed for the attempt');
        assert.strictEqual(timer.timers[0].ms, DOLT_LOCK_PROBE_AFTER_MS);
        assert.strictEqual(DOLT_LOCK_PROBE_AFTER_MS, 60000);

        clock = 61_000;
        timer.timers[0].fn();
        await flush();
        assert.strictEqual(m.probeCalls(), 1, 'exactly one probe');
        const line = logs.find((l) => /lock holders: pid 5150/i.test(l));
        assert.ok(line, `probe result logged; logs: ${logs.join('\n')}`);
        assert.match(line, /age 58s/);
        assert.match(line, /bd dolt pull/);
        assert.match(line, /still waiting/);

        m.release();
        const result = await pull;
        assert.strictEqual(result.ok, true);
        assert.strictEqual(m.probeCalls(), 1, 'still exactly one probe');
    });

    test('a foreign holder fails the sync fast with a typed error naming it (not after 600s)', async () => {
        const target = { os: 'darwin', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const m = silentMember({ target, probeOutput: 'HOLDER\t777\t25:00\t.beads/embeddeddolt.gate.lock\tclaude --resume abc\n' });
        const pull = doltPullBefore('mac', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, lockProbeTimer: timer }).then(() => null, (e) => e);
        await flush();
        clock = 61_000;
        timer.timers[0].fn();
        await flush();
        assert.strictEqual(timer.timers.length, 2, 'one re-probe armed for the foreign holder');
        clock = 71_000;
        timer.timers[1].fn();
        const err = await pull;
        assert.ok(err instanceof DoltLockHeldError, `expected DoltLockHeldError, got ${err && err.name}: ${err && err.message}`);
        assert.ok(err instanceof DoltSyncError);
        assert.strictEqual(err.code, DOLT_BEADS_LOCK_HELD_CODE);
        assert.strictEqual(err.code, 'DOLT_BEADS_LOCK_HELD');
        assert.match(err.message, /pid 777/);
        assert.match(err.message, /age 1500s/);
        assert.match(err.message, /claude --resume abc/);
        assert.deepStrictEqual(err.details.holders, [{ pid: 777, ageS: 1500, lock: '.beads/embeddeddolt.gate.lock', commandLine: 'claude --resume abc' }]);
        assert.ok(clock < 600_000, 'failed within the bound, long before the inactivity timeout');
        assert.strictEqual(m.syncCalls().length, 1, 'a lock-held failure is not retried');
        m.release(); // let the abandoned command end
    });

    // The probe takes time on the member; the fake clock advances while it runs
    // (7s, as in the incident). The elapsed time must be read AFTER the probe.
    function slowProbeMember(target, probeOutput, clockRef) {
        const m = silentMember({ target, probeOutput });
        const inner = m.command;
        return { ...m, command: async (cmd, opts) => { if (m.isProbe(cmd)) clockRef.advance(7_000); return inner(cmd, opts); } };
    }

    test('own pull whose age runs ahead of the pre-probe clock by the probe latency keeps waiting', async () => {
        const target = { os: 'linux', shell: '' };
        const c = { t: 0, advance(ms) { this.t += ms; } };
        const timer = fakeTimer();
        const m = slowProbeMember(target, 'HOLDER\t2404425\t01:09\t.beads/embeddeddolt.gate.lock\tbd dolt pull\n', c);
        const pull = doltPullBefore('m1', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => c.t, lockProbeTimer: timer, log: () => {} }).then((r) => r, (e) => e);
        await flush();
        c.t = 61_000;
        timer.timers[0].fn();
        await flush();
        m.release();
        const result = await pull;
        assert.ok(!(result instanceof Error), 'own pull must not fail: ' + (result && result.message));
        assert.strictEqual(m.syncCalls().length, 1);
    });

    test('a foreign pull older than attempt + 5s (measured after the probe) still fails loudly', async () => {
        const target = { os: 'linux', shell: '' };
        const c = { t: 0, advance(ms) { this.t += ms; } };
        const timer = fakeTimer();
        // attempt is 68s after the probe; holder is 80s old. At the re-probe
        // (85s after the probe) the same holder is 97s old.
        const m = slowProbeMember(target, [
            'HOLDER\t31337\t01:20\t.beads/embeddeddolt.gate.lock\tbd dolt pull\n',
            'HOLDER\t31337\t01:37\t.beads/embeddeddolt.gate.lock\tbd dolt pull\n',
        ], c);
        const pull = doltPullBefore('m1', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => c.t, lockProbeTimer: timer }).then(() => null, (e) => e);
        await flush();
        c.t = 61_000;
        timer.timers[0].fn();
        await flush();
        c.t = 78_000;
        timer.timers[1].fn(); // the re-probe names the same holder
        const err = await pull;
        assert.ok(err instanceof DoltLockHeldError, 'got ' + (err && err.name));
        assert.match(err.message, /pid 31337/);
        m.release();
    });

    test('a member where holders cannot be listed says so explicitly and keeps waiting', async () => {
        const target = { os: 'windows', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const logs = [];
        const m = silentMember({ target, probeOutput: 'NOLOOKUP\tWindows has no built-in lookup\nCANDIDATE\t31\t3000\t-\tC:\\bd.exe dolt push\n' });
        const pull = doltPullBefore('win', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, lockProbeTimer: timer, log: (l) => logs.push(l) });
        await flush();
        clock = 61_000;
        timer.timers[0].fn();
        await flush();
        const line = logs.find((l) => /cannot be listed on this member/.test(l));
        assert.ok(line, logs.join('\n'));
        assert.match(line, /candidates\): pid 31 \(age 3000s\): C:\\bd\.exe dolt push/);
        assert.match(line, /still waiting/);
        m.release();
        assert.strictEqual((await pull).ok, true);
    });

    test('a fast sync issues no probe and its command string is just the sync command', async () => {
        const target = { os: 'linux', shell: '' };
        const timer = fakeTimer();
        const calls = [];
        const command = async (wire) => {
            const cmd = unwrapSyncHeartbeat(wire);
            calls.push(cmd);
            if (cmd.includes('bd config get sync.remote')) return { ok: true, output: JSON.stringify({ value: SYNC_REMOTE }), error: null };
            return { ok: true, output: '', error: null };
        };
        const result = await doltPullBefore('m1', { command, remoteTipFingerprint: false, memberTarget: target, lockProbeTimer: timer });
        assert.strictEqual(result.ok, true);
        assert.strictEqual(timer.timers.length, 1);
        assert.strictEqual(timer.timers[0].cleared, true, 'the watchdog is disarmed when the sync finishes');
        assert.ok(!calls.some((c) => c.includes('HOLDER')), 'no probe');
        assert.deepStrictEqual(calls.filter((c) => /bd dolt/.test(c)), [bdSyncCommandFor('bd dolt pull', target)]);
    });
});

// ---------------------------------------------------------------------------
// Own-process identification and the one re-probe of a foreign holder
// ---------------------------------------------------------------------------

describe('own bd sync vs foreign lock holder', () => {
    const PULL_LABEL = "D-pull for 'm1'";
    const PULL_ID = bdSyncIdFor('m1', PULL_LABEL, 'bd dolt pull');

    // Incident replay. The holder is the engine's own `bd dolt pull`, but its
    // age (90s) is LARGER than the attempt's elapsed time (61s) + slack: an
    // age test alone calls it foreign. The probe identifies it as own (OWN
    // line, from the sync id on its parent's command line).
    // Reverting the impl (classifying holders by age alone, i.e. dropping the
    // `!h.own` filter in probeLockHolders) makes THIS test fail: the pull then
    // rejects with DoltLockHeldError naming pid 2404425.
    test('incident replay: an own pull older than the attempt keeps waiting, then the D-pull succeeds', async () => {
        const target = { os: 'linux', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const logs = [];
        const m = silentMember({ target, probeOutput: `HOLDER\t2404425\t01:30\t.beads/embeddeddolt.gate.lock\tbd dolt pull\nOWN\t2404425\n` });
        const pull = doltPullBefore('m1', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, lockProbeTimer: timer, log: (l) => logs.push(l) }).then((r) => r, (e) => e);
        await flush();
        clock = 61_000;
        timer.timers[0].fn();
        await flush();
        // Whatever else got armed (a re-probe, if any) fires too, so a
        // regression fails on its assertion instead of hanging.
        for (const t of timer.timers.slice(1)) { if (!t.cleared) { clock += 10_000; t.fn(); await flush(); } }
        m.release();
        const result = await pull;
        assert.ok(!(result instanceof Error), `own pull must not fail: ${result && result.message}`);
        assert.strictEqual(result.ok, true);
        assert.strictEqual(m.syncCalls().length, 1, 'not retried, not abandoned');
        assert.strictEqual(m.probeCalls(), 1, 'an own holder needs no re-probe');
        const line = logs.find((l) => /Beads lock holders: pid 2404425/.test(l));
        assert.ok(line, logs.join('\n'));
        assert.match(line, /age 90s/);
        assert.match(line, /\[this sync's own process\]/);
        assert.match(line, new RegExp(`Held by this sync's own bd process \\(pid 2404425, identified by its sync id ${PULL_ID}\\)`));
        assert.match(line, /still waiting/);
        assert.ok(!logs.some((l) => /FAILED \(lock-held\)/.test(l)), logs.join('\n'));
    });

    test('a foreign holder gone at the re-probe does not fail the sync; the attempt keeps waiting', async () => {
        const target = { os: 'linux', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const logs = [];
        const m = silentMember({ target, probeOutput: [
            'HOLDER\t777\t25:00\t.beads/embeddeddolt.gate.lock\tclaude --resume abc\n',
            '', // gone: no holder at the re-probe
        ] });
        const pull = doltPullBefore('m1', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, lockProbeTimer: timer, log: (l) => logs.push(l) }).then((r) => r, (e) => e);
        await flush();
        clock = 61_000;
        timer.timers[0].fn();
        await flush();
        assert.strictEqual(timer.timers.length, 2, 'one re-probe armed');
        assert.strictEqual(timer.timers[1].ms, DOLT_LOCK_REPROBE_AFTER_MS);
        assert.ok(logs.some((l) => /pid 777 .*re-probing once in 10s before failing/.test(l)), logs.join('\n'));
        clock = 71_000;
        timer.timers[1].fn();
        await flush();
        assert.strictEqual(m.probeCalls(), 2);
        assert.ok(logs.some((l) => /pid 777\) no longer holds the lock at the re-probe -- not failing; still waiting/.test(l)), logs.join('\n'));
        m.release();
        const result = await pull;
        assert.ok(!(result instanceof Error), `must not fail: ${result && result.message}`);
        assert.strictEqual(result.ok, true);
        assert.strictEqual(m.syncCalls().length, 1);
    });

    test('a foreign holder at both probes fails with DoltLockHeldError naming it, within the documented bound', async () => {
        const target = { os: 'linux', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const logs = [];
        const m = silentMember({ target, probeOutput: [
            'HOLDER\t777\t25:00\t.beads/embeddeddolt.gate.lock\tclaude --resume abc\n',
            'HOLDER\t777\t25:10\t.beads/embeddeddolt.gate.lock\tclaude --resume abc\n',
        ] });
        const pull = doltPullBefore('m1', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, lockProbeTimer: timer, log: (l) => logs.push(l) }).then(() => null, (e) => e);
        await flush();
        // Worst case: each probe takes its full timeout.
        clock = DOLT_LOCK_PROBE_AFTER_MS + 30_000;
        timer.timers[0].fn();
        await flush();
        clock += DOLT_LOCK_REPROBE_AFTER_MS + 30_000;
        timer.timers[1].fn();
        const err = await pull;
        assert.ok(err instanceof DoltLockHeldError, `got ${err && err.name}: ${err && err.message}`);
        assert.strictEqual(err.code, DOLT_BEADS_LOCK_HELD_CODE);
        assert.match(err.message, /pid 777/);
        assert.match(err.message, /claude --resume abc/);
        assert.deepStrictEqual(err.details.holders.map((h) => h.pid), [777]);
        assert.ok(logs.some((l) => /FAILED \(lock-held\)/.test(l)), logs.join('\n'));
        assert.strictEqual(DOLT_LOCK_HELD_FAIL_BOUND_MS, 130_000, 'documented bound: 60s + 30s + 10s + 30s');
        assert.ok(clock <= DOLT_LOCK_HELD_FAIL_BOUND_MS, `failed at ${clock}ms, within the bound`);
        assert.strictEqual(m.probeCalls(), 2);
        assert.strictEqual(m.syncCalls().length, 1, 'a lock-held failure is not retried');
        m.release();
    });

    test('a different foreign pid at the re-probe does not fail (only the SAME pid persisting does)', async () => {
        const target = { os: 'darwin', shell: '' };
        let clock = 0;
        const timer = fakeTimer();
        const m = silentMember({ target, probeOutput: [
            'HOLDER\t777\t25:00\t.beads/dolt.gate.lock\tbd serve\n',
            'HOLDER\t888\t25:00\t.beads/dolt.gate.lock\tbd serve\n',
        ] });
        const pull = doltPullBefore('mac', { command: m.command, remoteTipFingerprint: false, memberTarget: target, now: () => clock, lockProbeTimer: timer, log: () => {} }).then((r) => r, (e) => e);
        await flush();
        clock = 61_000;
        timer.timers[0].fn();
        await flush();
        clock = 71_000;
        timer.timers[1].fn();
        await flush();
        m.release();
        const result = await pull;
        assert.ok(!(result instanceof Error), `must not fail: ${result && result.message}`);
    });

    test('the sync id: a literal in the issued sync command and in the probe, per OS/shell', async () => {
        const cases = [
            { target: { os: 'linux', shell: '' }, posix: true },
            { target: { os: 'darwin', shell: '' }, posix: true },
            { target: { os: 'windows', shell: 'gitbash' }, posix: true },
            { target: { os: 'windows', shell: '' }, posix: false },
            { target: { os: 'windows', shell: 'pwsh7' }, posix: false },
        ];
        for (const { target, posix } of cases) {
            const issued = [];
            const command = async (wire) => {
                issued.push(wire);
                const cmd = unwrapSyncHeartbeat(wire);
                if (cmd.includes('bd config get sync.remote')) return { ok: true, output: JSON.stringify({ value: SYNC_REMOTE }), error: null };
                return { ok: true, output: '', error: null };
            };
            const result = await doltPullBefore('m1', { command, remoteTipFingerprint: false, memberTarget: target, lockProbeTimer: fakeTimer() });
            assert.strictEqual(result.ok, true);
            const sync = issued.find((w) => unwrapSyncHeartbeat(w).endsWith('bd dolt pull'));
            assert.ok(sync, JSON.stringify(target));
            // A literal assignment built in JS: nothing for any shell to expand.
            const literal = posix ? `{ ${BD_SYNC_ID_ENV}=${PULL_ID} ` : `$env:${BD_SYNC_ID_ENV}='${PULL_ID}'; `;
            assert.ok(sync.startsWith(literal), `${JSON.stringify(target)}: ${sync.slice(0, 120)}`);
            assert.strictEqual(syncIdOf(sync), PULL_ID);
            assert.strictEqual(sync, withSyncHeartbeat('bd dolt pull', target, { intervalS: 30, capS: 2700, syncId: PULL_ID }));
            // The unwrapped form (what every classifier sees) is unchanged.
            assert.strictEqual(unwrapSyncHeartbeat(sync), bdSyncCommandFor('bd dolt pull', target));
        }
        // Deterministic per step (stable journal replay keys), distinct per step.
        assert.strictEqual(bdSyncIdFor('m1', PULL_LABEL, 'bd dolt pull'), PULL_ID);
        assert.notStrictEqual(bdSyncIdFor('m2', "D-pull for 'm2'", 'bd dolt pull'), PULL_ID);
        assert.notStrictEqual(bdSyncIdFor('m1', "D-push for 'm1'", 'bd dolt push'), PULL_ID);
    });

    test('the probe carries what own identification needs on linux, macOS and Windows', () => {
        const id = PULL_ID;
        const linux = buildLockHolderProbe({ os: 'linux', shell: '' }, { syncId: id });
        // /proc: parent chain from PPid, command line and environment matched.
        assert.match(linux, /sed -n 's\/\^PPid:\[\[:space:\]\]\*\/\/p' \/proc\/\$o\/status/);
        assert.ok(linux.includes(`< /proc/$o/cmdline 2>/dev/null | grep -qF '${id}'`), linux);
        assert.ok(linux.includes(`< /proc/$o/environ 2>/dev/null | grep -qxF '${BD_SYNC_ID_ENV}=${id}'`), linux);
        // lsof fallback: ps parent chain.
        assert.ok(linux.includes(`c=$(ps -ww -o args= -p "$o" 2>/dev/null)`), linux);
        assert.ok(linux.includes(`case "$c" in *${id}*) printf 'OWN\\t%s\\n' "$p"; break;; esac;`), linux);
        assert.ok(linux.includes('o=$(ps -o ppid= -p "$o" 2>/dev/null'), linux);

        const mac = buildLockHolderProbe({ os: 'darwin', shell: '' }, { syncId: id });
        assert.ok(mac.includes(`c=$(ps -ww -o command= -p "$o" 2>/dev/null)`), mac);
        assert.ok(mac.includes(`case "$c" in *${id}*) printf 'OWN\\t%s\\n' "$p"; break;; esac;`), mac);
        assert.ok(mac.includes('o=$(ps -o ppid= -p "$o" 2>/dev/null'), mac);

        const win = buildLockHolderProbe({ os: 'windows', shell: '' }, { syncId: id });
        assert.ok(win.includes('$bdProcs = @{}; Get-CimInstance Win32_Process'), win);
        assert.ok(win.includes(`if ([string]$o.CommandLine -like '*${id}*') { Write-Output (@('OWN', $_.ProcessId) -join [char]9); break }`), win);
        assert.ok(win.includes('$o = $bdProcs[[int]$o.ParentProcessId]'), win);
        assert.doesNotMatch(win, /`[tnr]/, 'no PowerShell backtick escapes');

        const gitbash = buildLockHolderProbe({ os: 'windows', shell: 'gitbash' }, { syncId: id });
        const m = /^powershell -NoProfile -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(gitbash);
        assert.ok(m, gitbash);
        assert.strictEqual(Buffer.from(m[1], 'base64').toString('utf16le'), win);

        // Nothing is read from the member's environment; the id is a literal.
        for (const probe of [linux, mac, win]) {
            assert.doesNotMatch(probe, /\$HOME|\$env:|\$\{|~\/|%[A-Za-z_]+%/);
            assert.ok(probe.includes(id));
        }
        // Without (or with a malformed) id the probe is the plain one.
        assert.strictEqual(buildLockHolderProbe({ os: 'linux' }, { syncId: 'x; rm -rf /' }), buildLockHolderProbe({ os: 'linux' }));
    });

    test('parseLockHolderProbe marks the holders and candidates an OWN line names, in any order', () => {
        const r = parseLockHolderProbe([
            'OWN\t5',
            'HOLDER\t5\t01:09\t.beads/dolt.gate.lock\tbd dolt pull',
            'HOLDER\t6\t3\t.beads/dolt.gate.lock\tbd serve',
            'CANDIDATE\t7\t30\t-\tC:\\bd.exe dolt pull',
            'OWN\t7',
        ].join('\n'));
        assert.deepStrictEqual(r.holders, [
            { pid: 5, ageS: 69, lock: '.beads/dolt.gate.lock', commandLine: 'bd dolt pull', own: true },
            { pid: 6, ageS: 3, lock: '.beads/dolt.gate.lock', commandLine: 'bd serve' },
        ]);
        assert.deepStrictEqual(r.candidates, [{ pid: 7, ageS: 30, lock: '-', commandLine: 'C:\\bd.exe dolt pull', own: true }]);
    });
});
