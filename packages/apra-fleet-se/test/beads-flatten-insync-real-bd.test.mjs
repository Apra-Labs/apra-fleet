// An IN-SYNC clone after the beads maintenance (bd prune; bd flatten --force;
// bd dolt remote reset-data origin --yes), against the REAL pinned bd.
//
// On the pinned bd, flatten keeps the root commit, so a clone that was in sync
// with the remote before the maintenance pulls with exit 0 and silently keeps
// the closed beads the prune deleted (recorded: test/fixtures/dolt-prune-
// flatten/prune-flatten-conflict.txt). Its next push would republish them.
// The launch beads-health gate (dolt-sync.mjs preflightBeadsHealthGate) must
// recover it (re-bootstrap from the remote) or refuse, before any push.
//
// Scenario 1: clean in-sync clone B -> recovered, B holds the pruned set,
//   and a following `bd dolt push` from B leaves the remote at the pruned
//   set (checked through A, which pulls it).
// Scenario 2: B also holds unpushed local work -> refused loudly, B intact.
//
// Falsifiability: removing the post-pull check in doltPullBefore (the
// flattenConflictRecovery block after the pull bracket) makes scenario 1 fail:
// B keeps the pruned closed bead and its push republishes it -- checked
// locally once by reverting it.
//
// Hermetic: HOME, USERPROFILE and GIT_CONFIG_GLOBAL point into one temp
// sandbox, removed afterwards; no network. Skips when no bd is on PATH. ASCII only.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
    preflightBeadsHealthGate,
    invalidateSyncRemoteCache,
    clearLastSyncedTip,
    clearTipProbeFailures,
    clearDegradedSyncRecords,
} from '../fleet-sprint/dolt-sync.mjs';
import { BeadsFlattenRecoveryRefusedError } from '../fleet-sprint/errors.mjs';
import { FLATTEN_RECOVERY_WARNING_PREFIX } from '../fleet-sprint/beads-flatten-recovery.mjs';
import {
    SKIP,
    createSandbox as createSharedSandbox,
    assertSandboxOwnsEnv,
    initRemote,
    envRef,
    runOrThrow,
    createBead,
    issueIds,
    pause,
    engineFor,
    removeSandboxes,
} from './helpers/flatten-real-bd.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { TEST_CONCURRENCY } from './helpers/test-concurrency.mjs';

const createSandbox = () => createSharedSandbox(['A', 'B'], 'fi-');

/**
 * A creates beads (one closed, then newer open ones) and pushes; B bootstraps
 * (in sync: nothing is pushed afterwards); A prunes, flattens and resets the
 * remote data. `unpushedOnB` makes B create a bead it never pushes.
 */
async function buildScenario({ unpushedOnB = false } = {}) {
    const sb = createSandbox();
    const { A, B } = sb.dirs;
    const url = await initRemote(sb);
    fs.mkdirSync(A);
    await runOrThrow(sb, 'git init -q -b main', A);
    await runOrThrow(sb, `git remote add origin ${envRef('SB_URL')}`, A, { SB_URL: url });
    await runOrThrow(sb, 'git commit -q --allow-empty -m init', A);
    await runOrThrow(sb, 'git push -q origin main', A);
    await runOrThrow(sb, 'bd init --prefix fi', A);
    const ids = {};
    ids.open1 = await createBead(sb, 'open one', A);
    ids.closed = await createBead(sb, 'closed, pruned later', A);
    await runOrThrow(sb, `bd close ${ids.closed}`, A);
    // One-second bd timestamps: a record synced after the close is strictly newer.
    await pause(1100);
    ids.open2 = await createBead(sb, 'open two', A);
    await runOrThrow(sb, 'bd dolt push', A);

    fs.mkdirSync(B);
    await runOrThrow(sb, `git clone -q ${envRef('SB_URL')} .`, B, { SB_URL: url });
    await runOrThrow(sb, 'bd bootstrap --yes', B);
    await runOrThrow(sb, 'bd dolt pull', B);

    // A's maintenance playbook.
    await pause(1100);
    await runOrThrow(sb, 'bd prune --pattern "*" --force', A);
    await runOrThrow(sb, 'bd flatten --force', A);
    await runOrThrow(sb, 'bd dolt remote reset-data origin --yes', A);

    let unpushedId = null;
    if (unpushedOnB) unpushedId = await createBead(sb, 'unpushed on B', B);
    return { sb, ids, unpushedId };
}

describe('pruned + flattened beads remote: an in-sync clone, against real bd', { skip: SKIP, concurrency: false }, () => {
    const budget = scaledTimeout(180_000, { concurrency: TEST_CONCURRENCY });
    const sandboxes = [];
    before(() => {
        invalidateSyncRemoteCache();
        clearLastSyncedTip();
        clearTipProbeFailures();
        clearDegradedSyncRecords();
    });
    after(() => removeSandboxes(sandboxes));

    test('the sandbox owns HOME, USERPROFILE and GIT_CONFIG_GLOBAL', () => {
        const sb = createSandbox();
        sandboxes.push(sb.root);
        assertSandboxOwnsEnv(sb);
    });

    test('an in-sync clone is recovered and a following push keeps the remote at the pruned set', { timeout: budget }, async () => {
        const { sb, ids } = await buildScenario();
        sandboxes.push(sb.root);
        const remoteSet = await issueIds(sb, sb.dirs.A);
        assert.ok(!remoteSet.includes(ids.closed), 'the prune removed the closed bead on A');
        assert.ok((await issueIds(sb, sb.dirs.B)).includes(ids.closed), 'B still holds it');
        clearLastSyncedTip('B');

        const eng = engineFor(sb);
        const res = await preflightBeadsHealthGate('B', eng.gateOpts);
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.recovered, true, eng.logs.join('\n'));
        assert.deepEqual(await issueIds(sb, sb.dirs.B), remoteSet, 'B holds the pruned set');
        const warn = eng.logs.filter((l) => l.startsWith(FLATTEN_RECOVERY_WARNING_PREFIX));
        assert.equal(warn.length, 1, eng.logs.join('\n'));
        assert.match(warn[0], /1 closed bead\(s\) the remote pruned/);

        // The push that used to republish the pruned rows: the remote stays pruned.
        await runOrThrow(sb, 'bd dolt push', sb.dirs.B);
        await runOrThrow(sb, 'bd dolt pull', sb.dirs.A);
        assert.deepEqual(await issueIds(sb, sb.dirs.A), remoteSet, 'the remote still holds the pruned set after B pushed');
    });

    test('an in-sync clone with unpushed work is refused loudly and left intact', { timeout: budget }, async () => {
        const { sb, ids, unpushedId } = await buildScenario({ unpushedOnB: true });
        sandboxes.push(sb.root);
        const idsBefore = await issueIds(sb, sb.dirs.B);
        assert.ok(idsBefore.includes(ids.closed) && idsBefore.includes(unpushedId));
        clearLastSyncedTip('B');

        const eng = engineFor(sb);
        await assert.rejects(() => preflightBeadsHealthGate('B', eng.gateOpts), (err) => {
            assert.ok(err instanceof BeadsFlattenRecoveryRefusedError, `${err && err.name}: ${err && err.message}`);
            assert.ok(err.message.includes(unpushedId), err.message);
            assert.equal(err.details.restored, true);
            return true;
        });
        assert.deepEqual(await issueIds(sb, sb.dirs.B), idsBefore, 'nothing was deleted');
    });
});
