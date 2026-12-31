// Launch-time recovery of a clone left conflicted by prune + flatten, against
// the REAL pinned bd.
//
// The field failure: the beads maintenance playbook (bd prune, bd flatten
// --force, bd dolt remote reset-data origin --yes) runs on clone A; clone B,
// which is behind the remote, then fails `bd dolt pull` with "merge conflicts
// in child_counters, issues require operator resolution; merge aborted" -- not
// "no common ancestor" (flatten keeps the root commit, so the merge base
// becomes that root; see test/fixtures/dolt-prune-flatten/).
//
// Real pieces: a bare git remote (beads syncs through refs/dolt/data on it),
// clone A (the source) and clone B (bootstrapped from the remote), the REAL
// launch beads-health gate (dolt-sync.mjs preflightBeadsHealthGate with
// flattenRecovery) with the real recovery (beads-flatten-recovery.mjs) and the
// real SE command primitives for this host's shell. Every member command runs
// for real in clone B.
//
// The scenario: A creates a parent with children and closes some beads; B
// bootstraps (so it holds the closed beads A will prune); A then adds a child
// and renames a bead and pushes (B is now behind); A runs the maintenance.
//   1. B holds no local-only work: the gate re-bootstraps B (recovered:true),
//      keeps the .beads.flatten-backup-* directory, and B's next pull succeeds
//      with A's issue set.
//   2. B created a bead before the flatten and never pushed it: the gate
//      refuses with BeadsFlattenRecoveryRefusedError naming it, and B's
//      original .beads is back in place (the bead is read back with bd).
//
// Falsifiability: removing the merge-conflict routing from doltPullBefore (the
// flattenConflictRecovery block) makes scenario 1 fail -- the gate throws
// DoltDivergedError -- checked locally once by reverting it.
//
// Hermetic: HOME, USERPROFILE and GIT_CONFIG_GLOBAL point into one temp
// sandbox per scenario (asserted), removed afterwards; no network. Skips when
// no bd binary is on PATH. ASCII only.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
    preflightBeadsHealthGate,
    invalidateSyncRemoteCache,
    clearLastSyncedTip,
    clearTipProbeFailures,
    clearDegradedSyncRecords,
} from '../fleet-sprint/dolt-sync.mjs';
import { BeadsFlattenRecoveryRefusedError } from '../fleet-sprint/errors.mjs';
import {
    FLATTEN_BACKUP_PREFIX,
    FLATTEN_PENDING_PREFIX,
    FLATTEN_DISCARD_PREFIX,
    FLATTEN_RECOVERY_WARNING_PREFIX,
} from '../fleet-sprint/beads-flatten-recovery.mjs';
import {
    SKIP,
    createSandbox,
    assertSandboxOwnsEnv,
    initRemote,
    run,
    envRef,
    runOrThrow,
    createBead,
    issueIds,
    pause,
    topLevel,
    engineFor,
    removeSandboxes,
} from './helpers/flatten-real-bd.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { TEST_CONCURRENCY } from './helpers/test-concurrency.mjs';

/** Build the field scenario; `unpushedOnB` creates a bead on B (never pushed)
 *  before A runs the maintenance. */
async function buildScenario({ unpushedOnB = false } = {}) {
    const sb = createSandbox(['A', 'B'], 'fc-');
    const { A, B } = sb.dirs;
    const url = await initRemote(sb);
    fs.mkdirSync(A);
    await runOrThrow(sb, 'git init -q -b main', A);
    await runOrThrow(sb, `git remote add origin ${envRef('SB_URL')}`, A, { SB_URL: url });
    await runOrThrow(sb, 'git commit -q --allow-empty -m init', A);
    await runOrThrow(sb, 'git push -q origin main', A);
    await runOrThrow(sb, 'bd init --prefix fc', A);
    const ids = {};
    ids.parent = await createBead(sb, 'parent', A);
    ids.c1 = await createBead(sb, 'child one', A, `--parent ${ids.parent}`);
    ids.c2 = await createBead(sb, 'child two', A, `--parent ${ids.parent}`);
    ids.open = await createBead(sb, 'open one', A);
    ids.done = await createBead(sb, 'done one', A);
    await runOrThrow(sb, `bd close ${ids.done}`, A);
    await runOrThrow(sb, `bd close ${ids.c1}`, A);
    // bd timestamps have one-second resolution: a bead B syncs after the
    // closes is strictly newer than them, so B's sync boundary shows the
    // closed beads as synced state the remote later pruned.
    await pause(1100);
    ids.later = await createBead(sb, 'synced after the closes', A);
    await runOrThrow(sb, 'bd dolt push', A);

    fs.mkdirSync(B);
    await runOrThrow(sb, `git clone -q ${envRef('SB_URL')} .`, B, { SB_URL: url });
    await runOrThrow(sb, 'bd bootstrap --yes', B);
    let unpushedId = null;
    if (unpushedOnB) unpushedId = await createBead(sb, 'unpushed on B', B);

    // A moves on after B's last sync (B is now behind), then the maintenance.
    ids.c3 = await createBead(sb, 'child three', A, `--parent ${ids.parent}`);
    await runOrThrow(sb, `bd update ${ids.open} --title "open one, renamed on A"`, A);
    await runOrThrow(sb, 'bd dolt push', A);
    const before = await issueIds(sb, A);
    await runOrThrow(sb, 'bd prune --pattern "*" --force', A);
    const after = await issueIds(sb, A);
    ids.pruned = before.filter((id) => !after.includes(id));
    await runOrThrow(sb, 'bd flatten --force', A);
    await runOrThrow(sb, 'bd dolt remote reset-data origin --yes', A);
    return { sb, ids, unpushedId };
}

describe('pruned + flattened beads remote: sprint-launch recovery of a conflicted clone against real bd', { skip: SKIP, concurrency: false }, () => {
    const budget = scaledTimeout(240_000, { concurrency: TEST_CONCURRENCY });
    const sandboxes = [];
    before(() => {
        invalidateSyncRemoteCache();
        clearLastSyncedTip();
        clearTipProbeFailures();
        clearDegradedSyncRecords();
    });
    after(() => removeSandboxes(sandboxes));

    test('the sandbox owns HOME, USERPROFILE and GIT_CONFIG_GLOBAL', () => {
        const sb = createSandbox(['A', 'B'], 'fc-');
        sandboxes.push(sb.root);
        assertSandboxOwnsEnv(sb);
    });

    test('a clone with no local-only work is re-bootstrapped and pulls cleanly afterwards', { timeout: budget }, async () => {
        const { sb, ids } = await buildScenario();
        sandboxes.push(sb.root);
        assert.deepEqual(ids.pruned.sort(), [ids.c1, ids.done].sort(), 'the prune removed the closed beads');
        // The precondition is real: B's own pull stops on merge conflicts.
        const probe = await run('bd dolt pull', sb.dirs.B, sb.env);
        assert.equal(probe.ok, false, 'the flattened remote must not merge into B');
        assert.match(`${probe.stdout}${probe.stderr}`, /merge conflicts in .+ require operator resolution/);
        clearLastSyncedTip('B');

        const eng = engineFor(sb);
        const res = await preflightBeadsHealthGate('B', eng.gateOpts);
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.recovered, true, eng.logs.join('\n'));
        assert.ok(res.backup.startsWith(FLATTEN_BACKUP_PREFIX), res.backup);
        assert.ok(fs.statSync(path.join(sb.dirs.B, res.backup)).isDirectory(), 'the backup directory exists');
        const warn = eng.logs.filter((l) => l.startsWith(FLATTEN_RECOVERY_WARNING_PREFIX));
        assert.equal(warn.length, 1, eng.logs.join('\n'));
        assert.match(warn[0], /2 closed bead\(s\) the remote pruned/);

        // B is in sync again: a plain pull succeeds and B holds the remote's issues.
        await runOrThrow(sb, 'bd dolt pull', sb.dirs.B);
        const onB = await issueIds(sb, sb.dirs.B);
        assert.deepEqual(onB, await issueIds(sb, sb.dirs.A), 'B holds the same issues as the remote source');
        assert.ok(!onB.includes(ids.done) && onB.includes(ids.c3), onB.join(','));
    });

    test('a clone holding a bead it never pushed is refused and its original .beads is back', { timeout: budget }, async () => {
        const { sb, ids, unpushedId } = await buildScenario({ unpushedOnB: true });
        sandboxes.push(sb.root);
        const beforeTop = topLevel(sb.dirs.B).sort();
        const idsBefore = await issueIds(sb, sb.dirs.B);
        assert.ok(idsBefore.includes(unpushedId));
        clearLastSyncedTip('B');

        const eng = engineFor(sb);
        await assert.rejects(() => preflightBeadsHealthGate('B', eng.gateOpts), (err) => {
            assert.ok(err instanceof BeadsFlattenRecoveryRefusedError, `${err && err.name}: ${err && err.message}`);
            assert.deepEqual(err.details.localOnly.map((w) => w.id), [unpushedId], err.message);
            assert.deepEqual([...err.details.pruned].sort(), ids.pruned.sort());
            assert.equal(err.details.restored, true);
            return true;
        });

        // The unpushed bead is still on B, read back with bd; nothing was deleted.
        const shown = await runOrThrow(sb, `bd show ${unpushedId} --json`, sb.dirs.B);
        assert.ok(shown.includes(unpushedId), shown);
        assert.deepEqual(await issueIds(sb, sb.dirs.B), idsBefore, 'the issue set is unchanged');
        assert.deepEqual(topLevel(sb.dirs.B).sort(), beforeTop, 'no backup, pending or discarded clone left');
        assert.ok(!topLevel(sb.dirs.B).some((n) => n.startsWith(FLATTEN_PENDING_PREFIX) || n.startsWith(FLATTEN_BACKUP_PREFIX) || n.startsWith(FLATTEN_DISCARD_PREFIX)));
        assert.equal(eng.logs.filter((l) => l.startsWith(FLATTEN_RECOVERY_WARNING_PREFIX)).length, 0);
    });
});
