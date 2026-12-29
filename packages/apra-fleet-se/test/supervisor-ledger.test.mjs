import { test, describe } from 'node:test';
import assert from 'node:assert';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
    createLedger,
    LEDGER_VERSION,
    LEDGER_SCHEMA,
    LEDGER_FILENAME,
    emptyLedgerDocument,
} from '../src/supervisor/ledger.mjs';

// apra-fleet-eft.5.1 -- combined member + issue-scope reservation ledger:
// lockstep both-axis claim/release, atomic disk persistence, exact reload.

async function tmpDir() {
    return fsp.mkdtemp(path.join(os.tmpdir(), 'eft-ledger-'));
}

describe('ledger -- lockstep claim/release + atomic persistence', () => {
    test('claim() writes both axes and persists an atomic file that reloads exactly', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath, now: () => '2026-07-18T00:00:00.000Z' });
        await ledger.start();

        const r = await ledger.claim('sprint-a', {
            members: ['alice', 'bob', 'alice'], // deduped
            issueRoots: ['apra-fleet-x'],
            childPid: 4321,
        });
        assert.deepEqual(r.members, ['alice', 'bob']);
        assert.deepEqual(r.issueRoots, ['apra-fleet-x']);
        assert.equal(r.childPid, 4321);
        assert.equal(r.reservedAt, '2026-07-18T00:00:00.000Z');

        // On-disk document is well-formed and matches the schema shape.
        const onDisk = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
        assert.equal(onDisk.version, LEDGER_VERSION);
        assert.deepEqual(onDisk.reservations['sprint-a'].members, ['alice', 'bob']);
        assert.deepEqual(onDisk.reservations['sprint-a'].issueRoots, ['apra-fleet-x']);

        // A fresh ledger reloads EXACTLY from disk (restart fidelity).
        // apra-fleet-3i3.2: branch/base/goal are now always-present fields
        // (defaulting to null when the claim() call, as here, omits them).
        const reloaded = createLedger({ filePath });
        await reloaded.start();
        assert.deepEqual(reloaded.get('sprint-a'), {
            members: ['alice', 'bob'],
            issueRoots: ['apra-fleet-x'],
            childPid: 4321,
            reservedAt: '2026-07-18T00:00:00.000Z',
            branch: null,
            base: null,
            goal: null,
            tierPolicy: null,
            tierOverrides: null,
            // apra-fleet-k7b.3: null until recordExit() is called.
            exitCode: null,
            signal: null,
            exitedAt: null,
            beads: null,
            // apra-fleet-ou7.1: null unless claim() is given a logPath.
            logPath: null,
        });

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('claim() writes both axes or NEITHER under an injected mid-write failure', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        let failNext = false;
        const fs = {
            mkdir: fsp.mkdir,
            readFile: fsp.readFile,
            rename: fsp.rename,
            async writeFile(p, data, enc) {
                if (failNext) throw new Error('injected mid-write failure');
                return fsp.writeFile(p, data, enc);
            },
        };
        const ledger = createLedger({ filePath, fs });
        await ledger.start();

        failNext = true;
        await assert.rejects(
            () => ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] }),
            /injected mid-write failure/,
        );

        // Neither axis was committed in memory -- not a half-claim.
        assert.equal(ledger.get('sprint-a'), undefined);
        assert.equal(ledger.size, 0);
        // No committed file was produced (the rename never happened).
        await assert.rejects(() => fsp.readFile(filePath, 'utf-8'), /ENOENT/);

        // Recovery: a subsequent successful claim works and persists both axes.
        failNext = false;
        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });
        const reloaded = createLedger({ filePath });
        await reloaded.start();
        assert.deepEqual(reloaded.get('sprint-a').members, ['alice']);
        assert.deepEqual(reloaded.get('sprint-a').issueRoots, ['apra-fleet-x']);

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('release() clears BOTH axes atomically and reloads empty', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();

        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'], childPid: 11 });
        assert.equal(await ledger.release('sprint-a'), true);
        assert.equal(ledger.get('sprint-a'), undefined);
        assert.equal(ledger.size, 0);

        // Idempotent: releasing again is a no-op.
        assert.equal(await ledger.release('sprint-a'), false);

        const reloaded = createLedger({ filePath });
        await reloaded.start();
        assert.equal(reloaded.get('sprint-a'), undefined);
        assert.equal(reloaded.size, 0);

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('atomic write leaves no torn file observable by a concurrent reader', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });

        // Fire many overlapping writes; concurrently read the committed file.
        const writes = [];
        for (let i = 0; i < 25; i++) {
            writes.push(ledger.claim(`sprint-${i}`, { members: [`m${i}`], issueRoots: [`root-${i}`] }));
        }
        const reads = [];
        for (let i = 0; i < 25; i++) {
            reads.push((async () => {
                const raw = await fsp.readFile(filePath, 'utf-8');
                // Every observed file must parse -- never a partial document.
                const doc = JSON.parse(raw);
                assert.equal(doc.version, LEDGER_VERSION);
            })());
        }
        await Promise.all([...writes, ...reads]);
        assert.equal(ledger.size, 26);

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('setChildPid updates only that reservation, both axes preserved', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });
        const updated = await ledger.setChildPid('sprint-a', 9999);
        assert.equal(updated.childPid, 9999);
        assert.deepEqual(updated.members, ['alice']);
        assert.deepEqual(updated.issueRoots, ['apra-fleet-x']);

        const reloaded = createLedger({ filePath });
        await reloaded.start();
        assert.equal(reloaded.get('sprint-a').childPid, 9999);

        await fsp.rm(dir, { recursive: true, force: true });
    });

    // apra-fleet-ou7.1: claim() accepts (and persists) a logPath -- the
    // spawner's per-sprint raw stdout/stderr log file path, recorded at the
    // SAME claim() call that sets childPid.
    test('claim() persists a logPath, and it survives a reload', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await ledger.claim('sprint-a', {
            members: ['alice'], issueRoots: ['apra-fleet-x'], childPid: 4321,
            logPath: '/home/x/.apra-fleet-se/logs/sprint-a.log',
        });
        assert.equal(ledger.get('sprint-a').logPath, '/home/x/.apra-fleet-se/logs/sprint-a.log');

        const reloaded = createLedger({ filePath });
        await reloaded.start();
        assert.equal(reloaded.get('sprint-a').logPath, '/home/x/.apra-fleet-se/logs/sprint-a.log');

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('claim() without a logPath defaults it to null (unchanged prior behavior)', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });
        assert.equal(ledger.get('sprint-a').logPath, null);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    // apra-fleet-k7b.3: recordExit() persists the detached child's own exit
    // code/signal/timestamp onto its still-held reservation (does NOT
    // release it -- that stays reconcile.mjs's/force-release's job).
    test('recordExit annotates the reservation with exitCode/signal/exitedAt, both axes preserved, and persists across reload', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath, now: () => '2026-07-30T21:25:50.000Z' });
        await ledger.start();
        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'], childPid: 4321 });

        const updated = await ledger.recordExit('sprint-a', { exitCode: 1, signal: null });
        assert.equal(updated.exitCode, 1);
        assert.equal(updated.signal, null);
        assert.equal(updated.exitedAt, '2026-07-30T21:25:50.000Z');
        // Both reservation axes (and childPid) are untouched.
        assert.deepEqual(updated.members, ['alice']);
        assert.deepEqual(updated.issueRoots, ['apra-fleet-x']);
        assert.equal(updated.childPid, 4321);

        const reloaded = createLedger({ filePath });
        await reloaded.start();
        const r = reloaded.get('sprint-a');
        assert.equal(r.exitCode, 1);
        assert.equal(r.signal, null);
        assert.equal(r.exitedAt, '2026-07-30T21:25:50.000Z');

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('recordExit accepts an explicit "at" timestamp and a non-null signal (killed by SIGKILL)', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });

        const updated = await ledger.recordExit('sprint-a', { exitCode: null, signal: 'SIGKILL', at: '2026-07-30T21:30:00.000Z' });
        assert.equal(updated.exitCode, null);
        assert.equal(updated.signal, 'SIGKILL');
        assert.equal(updated.exitedAt, '2026-07-30T21:30:00.000Z');

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('recordExit rejects a sprintId with no held reservation', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await assert.rejects(() => ledger.recordExit('no-such-sprint', { exitCode: 0 }), /holds no reservation/);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('double-claim of a live sprint is rejected; list()/get() return clones', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });
        await assert.rejects(() => ledger.claim('sprint-a', { members: ['x'], issueRoots: ['y'] }), /already holds a reservation/);

        // Mutating a returned clone must not corrupt internal state.
        const got = ledger.get('sprint-a');
        got.members.push('mallory');
        assert.deepEqual(ledger.get('sprint-a').members, ['alice']);

        const listed = ledger.list();
        assert.equal(listed.length, 1);
        assert.equal(listed[0].sprintId, 'sprint-a');
        listed[0].issueRoots.push('injected');
        assert.deepEqual(ledger.get('sprint-a').issueRoots, ['apra-fleet-x']);

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('load() rejects a corrupt or wrong-version file', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        await fsp.writeFile(filePath, '{ not json', 'utf-8');
        await assert.rejects(() => createLedger({ filePath }).start(), /not valid JSON/);

        await fsp.writeFile(filePath, JSON.stringify({ version: 99, reservations: {} }), 'utf-8');
        await assert.rejects(() => createLedger({ filePath }).start(), /unexpected shape or version/);

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('missing file starts as an empty ledger', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, 'does-not-exist.json');
        const ledger = createLedger({ filePath });
        await ledger.start();
        assert.equal(ledger.size, 0);
        assert.deepEqual(ledger.toDocument(), emptyLedgerDocument());
        await fsp.rm(dir, { recursive: true, force: true });
    });
});

describe('ledger -- apra-fleet-3i3.2 launch metadata (branch/base/goal)', () => {
    test('claim() persists branch/base/goal and a fresh ledger reloads them exactly', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath, now: () => '2026-07-30T00:00:00.000Z' });
        await ledger.start();

        const r = await ledger.claim('sprint-meta', {
            members: ['alice'],
            issueRoots: ['apra-fleet-y'],
            childPid: 555,
            branch: 'feat/my-topic',
            base: 'main',
            goal: 'P1/P2',
        });
        assert.equal(r.branch, 'feat/my-topic');
        assert.equal(r.base, 'main');
        assert.equal(r.goal, 'P1/P2');

        const onDisk = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
        assert.equal(onDisk.reservations['sprint-meta'].branch, 'feat/my-topic');
        assert.equal(onDisk.reservations['sprint-meta'].base, 'main');
        assert.equal(onDisk.reservations['sprint-meta'].goal, 'P1/P2');

        const reloaded = createLedger({ filePath });
        await reloaded.start();
        const got = reloaded.get('sprint-meta');
        assert.equal(got.branch, 'feat/my-topic');
        assert.equal(got.base, 'main');
        assert.equal(got.goal, 'P1/P2');

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('claim() omitting branch/base/goal defaults them to null (goal is optional at launch)', async () => {
        const dir = await tmpDir();
        const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
        await ledger.start();
        const r = await ledger.claim('sprint-nogoal', { members: ['a'], issueRoots: ['r'], childPid: 1 });
        assert.equal(r.branch, null);
        assert.equal(r.base, null);
        assert.equal(r.goal, null);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('a pre-existing on-disk entry written before branch/base/goal existed still loads, defaulting them to null', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        // Simulate a legacy document from before apra-fleet-3i3.2: no
        // branch/base/goal keys on the reservation at all.
        const legacyDoc = {
            version: LEDGER_VERSION,
            reservations: {
                'legacy-sprint': {
                    members: ['carol'],
                    issueRoots: ['r-legacy'],
                    childPid: 42,
                    reservedAt: '2026-01-01T00:00:00.000Z',
                },
            },
            scopeFreshness: { lastSyncedAt: null },
        };
        await fsp.writeFile(filePath, JSON.stringify(legacyDoc), 'utf-8');

        const ledger = createLedger({ filePath });
        await assert.doesNotReject(() => ledger.start());
        const got = ledger.get('legacy-sprint');
        assert.deepEqual(got.members, ['carol']);
        assert.equal(got.branch, null);
        assert.equal(got.base, null);
        assert.equal(got.goal, null);

        await fsp.rm(dir, { recursive: true, force: true });
    });
});

describe('ledger -- apra-fleet-eft.5.5 scope-freshness indicator', () => {
    test('never-synced ledger reports lastSyncedAt=null and the literal never-synced marker (never silently absent)', async () => {
        const dir = await tmpDir();
        const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
        await ledger.start();
        assert.deepEqual(ledger.getScopeFreshness(), { lastSyncedAt: null, ageSeconds: 'never-synced' });
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('setScopeFreshness records lastSyncedAt and getScopeFreshness derives ageSeconds from it', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();

        const result = await ledger.setScopeFreshness('2026-07-19T00:00:00.000Z');
        assert.deepEqual(result, { lastSyncedAt: '2026-07-19T00:00:00.000Z', ageSeconds: 0 });

        // 90s after the recorded sync -> ageSeconds reflects elapsed time.
        const laterMs = new Date('2026-07-19T00:01:30.000Z').getTime();
        assert.deepEqual(
            ledger.getScopeFreshness(() => laterMs),
            { lastSyncedAt: '2026-07-19T00:00:00.000Z', ageSeconds: 90 },
        );
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('setScopeFreshness defaults to now() when no timestamp is given, and updates on each successful sync', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        let clock = '2026-07-19T00:00:00.000Z';
        const ledger = createLedger({ filePath, now: () => clock });
        await ledger.start();

        await ledger.setScopeFreshness();
        assert.deepEqual(ledger.getScopeFreshness(() => new Date(clock).getTime()), { lastSyncedAt: clock, ageSeconds: 0 });

        // A second sync moves lastSyncedAt forward -- the value UPDATES after a sync.
        clock = '2026-07-19T00:05:00.000Z';
        await ledger.setScopeFreshness();
        assert.deepEqual(ledger.getScopeFreshness(() => new Date(clock).getTime()), { lastSyncedAt: clock, ageSeconds: 0 });
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('scopeFreshness.lastSyncedAt persists across a reload (survives restart)', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();
        await ledger.setScopeFreshness('2026-07-19T00:00:00.000Z');

        const reloaded = createLedger({ filePath });
        await reloaded.start();
        assert.deepEqual(reloaded.getScopeFreshness(() => new Date('2026-07-19T00:00:00.000Z').getTime()), {
            lastSyncedAt: '2026-07-19T00:00:00.000Z',
            ageSeconds: 0,
        });
        await fsp.rm(dir, { recursive: true, force: true });
    });
});

describe('ledger -- exported schema/contract', () => {
    test('LEDGER_SCHEMA and version are stable and frozen', () => {
        assert.equal(LEDGER_VERSION, 1);
        assert.equal(LEDGER_SCHEMA.properties.version.const, LEDGER_VERSION);
        assert.equal(Object.isFrozen(LEDGER_SCHEMA), true);
        assert.deepEqual(emptyLedgerDocument(), { version: 1, reservations: {}, scopeFreshness: { lastSyncedAt: null } });
    });

    test('createLedger seam exposes start/stop lifecycle hooks and a name', () => {
        const ledger = createLedger({ filePath: path.join(os.tmpdir(), 'never-written.json') });
        assert.equal(ledger.name, 'ledger');
        assert.equal(typeof ledger.start, 'function');
        assert.equal(typeof ledger.stop, 'function');
    });
});

describe('ledger -- server reservation client (apra-fleet-eft.10.3)', () => {
    test('claim() reserves every member on the server for the sprint after the local commit', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const calls = [];
        const reservationClient = {
            async reserve(memberId, sprintId) { calls.push(['reserve', memberId, sprintId]); },
            async release(memberId, sprintId) { calls.push(['release', memberId, sprintId]); },
        };
        const ledger = createLedger({ filePath, reservationClient });
        await ledger.start();

        await ledger.claim('sprint-a', { members: ['alice', 'bob'], issueRoots: ['apra-fleet-x'] });

        assert.deepEqual(calls, [
            ['reserve', 'alice', 'sprint-a'],
            ['reserve', 'bob', 'sprint-a'],
        ]);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('release() releases every held member on the server on a terminal event', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const calls = [];
        const reservationClient = {
            async reserve(memberId, sprintId) { calls.push(['reserve', memberId, sprintId]); },
            async release(memberId, sprintId) { calls.push(['release', memberId, sprintId]); },
        };
        const ledger = createLedger({ filePath, reservationClient });
        await ledger.start();

        await ledger.claim('sprint-a', { members: ['alice', 'bob'], issueRoots: ['apra-fleet-x'] });
        calls.length = 0;
        const removed = await ledger.release('sprint-a');

        assert.equal(removed, true);
        assert.deepEqual(calls, [
            ['release', 'alice', 'sprint-a'],
            ['release', 'bob', 'sprint-a'],
        ]);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('release() of an unheld sprint drives no server release', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const calls = [];
        const reservationClient = {
            async reserve(memberId, sprintId) { calls.push(['reserve', memberId, sprintId]); },
            async release(memberId, sprintId) { calls.push(['release', memberId, sprintId]); },
        };
        const ledger = createLedger({ filePath, reservationClient });
        await ledger.start();

        const removed = await ledger.release('ghost-sprint');

        assert.equal(removed, false);
        assert.deepEqual(calls, []);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('a server reservation failure is swallowed and does NOT roll back the local commit', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const errors = [];
        const reservationClient = {
            async reserve() { throw new Error('server unreachable'); },
            async release() { throw new Error('server unreachable'); },
        };
        const ledger = createLedger({ filePath, reservationClient, logger: { error: (...a) => errors.push(a) } });
        await ledger.start();

        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });

        // Local ledger committed despite the server op throwing.
        assert.deepEqual(ledger.get('sprint-a').members, ['alice']);
        assert.equal(errors.length, 1);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('no reservationClient injected -> claim/release behave exactly as pure storage', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const ledger = createLedger({ filePath });
        await ledger.start();

        await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });
        assert.deepEqual(ledger.get('sprint-a').members, ['alice']);
        assert.equal(await ledger.release('sprint-a'), true);
        assert.equal(ledger.get('sprint-a'), undefined);
        await fsp.rm(dir, { recursive: true, force: true });
    });
});

// apra-fleet-ed4.1: persist()'s tmp-write-then-rename step now routes through
// the shared renameWithRetry() helper (rename-with-retry.mjs), injectable via
// deps.renameRetry -- same fake-fs/fake-sleep pattern as
// supervisor-id-allocator.test.mjs's apra-fleet-cvb.5 coverage, proving THIS
// call site (not just the helper in isolation) is wired up.
//
// apra-fleet-j918.7.5: reduced from a three-test EPERM/EBUSY ladder RE-PROOF
// (exact attempt counts, exact backoff-sleep counts for both error codes) to
// a WIRING proof. The backoff-ladder algorithm itself -- attempt/backoff
// arithmetic, EPERM vs EBUSY classification, exhaustion behaviour -- is owned
// exclusively by test/supervisor-rename-with-retry.test.mjs, which already
// covers both codes with the exact "fails then succeeds" shapes this file
// used to re-derive. What's left here is call-site-specific: does persist()
// actually delegate to the REAL shared renameWithRetry() (not a local
// reimplementation), and does a rejection from it surface correctly through
// claim()?
describe('ledger -- persist() rename retries transient EPERM/EBUSY (apra-fleet-ed4.1)', () => {
    /** A fake fs.rename() that fails N times with `code`, then delegates to the real rename. */
    function flakyRenameFs(realFs, code, failCount) {
        let calls = 0;
        return {
            mkdir: realFs.mkdir.bind(realFs),
            readFile: realFs.readFile.bind(realFs),
            writeFile: realFs.writeFile.bind(realFs),
            async rename(src, dst) {
                calls += 1;
                if (calls <= failCount) {
                    const err = new Error(`simulated ${code}`);
                    err.code = code;
                    throw err;
                }
                return realFs.rename(src, dst);
            },
            get renameCalls() { return calls; },
        };
    }

    test('wiring: a transient EPERM on rename() is retried through the shared helper, and the reservation still commits durably', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const fakeFs = flakyRenameFs(fsp, 'EPERM', 1);
        let sleepCalls = 0;
        const ledger = createLedger({
            filePath, fs: fakeFs, renameRetry: { sleep: async () => { sleepCalls += 1; } },
        });
        await ledger.start();

        const r = await ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] });
        assert.deepEqual(r.members, ['alice']);
        // WIRING ONLY: the exact attempt/backoff arithmetic is
        // supervisor-rename-with-retry.test.mjs's property, proved once
        // there. Here we only need to know persist() actually retries AT ALL
        // through the shared helper's injected sleep, rather than surfacing
        // the first transient failure immediately (which would mean it isn't
        // delegating to renameWithRetry, or is bypassing it).
        assert.ok(fakeFs.renameCalls > 1, 'a transient rename failure must be retried, not surfaced immediately');
        assert.ok(sleepCalls > 0, 'the shared helper\'s injected sleep must fire during the retry -- proves persist() delegates to renameWithRetry rather than a local retry loop');

        // The reservation is actually durable on disk, not just in memory.
        const onDisk = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
        assert.deepEqual(onDisk.reservations['sprint-a'].members, ['alice']);

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('wiring: a custom renameRetry.maxAttempts is honored by the REAL shared helper, not a local reimplementation', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const fakeFs = flakyRenameFs(fsp, 'EPERM', 99); // always fails
        const ledger = createLedger({
            filePath, fs: fakeFs, renameRetry: { maxAttempts: 2, sleep: async () => {} },
        });
        await ledger.start();

        // FALSIFIABILITY: a call site that reimplemented its own retry loop
        // instead of calling the real, shared renameWithRetry() would have
        // no reason to honor this call-site-supplied maxAttempts the same
        // way -- confirmed by hand (apra-fleet-j918.7.5), against a /tmp
        // copy of this package so the mutation never touched the tracked
        // tree: temporarily replacing this call site's `renameWithRetry(fs,
        // tmpPath, filePath, renameRetryOpts)` with a hardcoded 5-attempt
        // local loop that ignores renameRetryOpts.maxAttempts (and never
        // calls the injected sleep) made BOTH wiring tests in this describe
        // block fail -- this one (fakeFs.renameCalls was 5, not 2) and the
        // one above (sleepCalls stayed 0, since the local loop never called
        // the injected sleep either).
        await assert.rejects(
            () => ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] }),
            (err) => err.code === 'EPERM',
        );
        assert.equal(fakeFs.renameCalls, 2, 'the custom maxAttempts option must be forwarded to and honored by the real shared helper');
        assert.equal(ledger.get('sprint-a'), undefined, 'no half-claim on exhausted retry');

        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('non-retryable passthrough: a non-EPERM/EBUSY rename error rejects claim() immediately without retry', async () => {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const fakeFs = flakyRenameFs(fsp, 'ENOSPC', 5);
        const ledger = createLedger({
            filePath, fs: fakeFs,
            renameRetry: { sleep: async () => { throw new Error('must not sleep/retry for a non-transient error'); } },
        });
        await ledger.start();

        await assert.rejects(
            () => ledger.claim('sprint-a', { members: ['alice'], issueRoots: ['apra-fleet-x'] }),
            (err) => err.code === 'ENOSPC',
        );
        assert.equal(fakeFs.renameCalls, 1, 'a non-transient error must not be retried');
        // No half-claim -- the reservation never committed to memory either.
        assert.equal(ledger.get('sprint-a'), undefined);

        await fsp.rm(dir, { recursive: true, force: true });
    });
});

describe('ledger -- a write before start() keeps what is on disk', () => {
    async function seeded() {
        const dir = await tmpDir();
        const filePath = path.join(dir, LEDGER_FILENAME);
        const first = createLedger({ filePath });
        await first.start();
        await first.claim('sprint-a', { members: ['m1'], issueRoots: ['root-1'] });
        return { dir, filePath };
    }
    const onDisk = async (filePath) => Object.keys(JSON.parse(await fsp.readFile(filePath, 'utf-8')).reservations).sort();

    test('setScopeFreshness before start() keeps the held reservation', async () => {
        const { dir, filePath } = await seeded();
        const ledger = createLedger({ filePath });
        await ledger.setScopeFreshness('2026-08-01T00:00:00.000Z');
        assert.deepEqual(await onDisk(filePath), ['sprint-a']);
        await ledger.start();
        assert.equal(ledger.getScopeFreshness().lastSyncedAt, '2026-08-01T00:00:00.000Z');
        assert.deepEqual(ledger.get('sprint-a').members, ['m1']);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('a claim racing start() keeps both reservations, in memory and on disk', async () => {
        const { dir, filePath } = await seeded();
        const ledger = createLedger({ filePath });
        await Promise.all([ledger.claim('sprint-b', { members: ['m2'], issueRoots: ['root-2'] }), ledger.start()]);
        assert.deepEqual(await onDisk(filePath), ['sprint-a', 'sprint-b']);
        assert.deepEqual(ledger.list().map((r) => r.sprintId).sort(), ['sprint-a', 'sprint-b']);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('release() before start() frees the members held on disk on the server too', async () => {
        const { dir, filePath } = await seeded();
        const released = [];
        const ledger = createLedger({ filePath, reservationClient: { reserve: async () => {}, release: async (m) => { released.push(m); } } });
        assert.equal(await ledger.release('sprint-a'), true);
        assert.deepEqual(released, ['m1']);
        await fsp.rm(dir, { recursive: true, force: true });
    });

    test('a damaged file refuses the write and is left byte for byte; it works once repaired', async () => {
        const { dir, filePath } = await seeded();
        const good = await fsp.readFile(filePath, 'utf-8');
        await fsp.writeFile(filePath, '{ not json', 'utf-8');
        const ledger = createLedger({ filePath });
        await assert.rejects(() => ledger.setScopeFreshness(), /not valid JSON.*Repair it, or, only if no sprint is running, move it away/s);
        await assert.rejects(() => ledger.claim('sprint-b', { members: ['m2'], issueRoots: ['r'] }), /not valid JSON/);
        assert.equal(await fsp.readFile(filePath, 'utf-8'), '{ not json');
        await fsp.writeFile(filePath, good, 'utf-8');
        await ledger.claim('sprint-b', { members: ['m2'], issueRoots: ['r'] });
        assert.deepEqual(await onDisk(filePath), ['sprint-a', 'sprint-b']);
        await fsp.rm(dir, { recursive: true, force: true });
    });
});
