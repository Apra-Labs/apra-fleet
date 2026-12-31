import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import {
    invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures,
} from '../fleet-sprint/dolt-sync.mjs';

// =============================================================================
// A bead reviewed in round 1 (CHANGES_NEEDED) and reopened is in the
// review-scope ledger from that round. When a later doer streak fails to see
// its close (the close lands late, after attribution), the catch-up review
// must still review that NEW close exactly once -- it used to be skipped
// because the id was "ever reviewed". The fix: recordReopen (runner.js) drops
// the id from sprintState.reviewedScopeIds.
//
// Scenario: round 1 reviewer reopens X and files a follow-up task Z. Round 2
// the doer closes Z and leaves X open (X's streak outcome is FAILED); round
// 2's review (scope: Z) closes X behind the engine's back. The catch-up
// review before Final Review must cover exactly X.
//
// Checked that reverting the recordReopen ledger delete in runner.js makes
// this fail: the catch-up dispatch for X never happens (X is covered once).
// =============================================================================
const reviewScopeIds = (d) => {
    const m = d.prompt.match(/Review the work just done for the following bead id\(s\):\s*(.+)\./);
    return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const assignedIds = (opts) => {
    const m = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const X = 'Task: reopen then late reclose X';
const Z = 'Follow up task from reviewer for reopen late reclose';

test('mock sprint: a reopened bead whose re-close lands late is catch-up reviewed exactly once', async () => {
    invalidateSyncRemoteCache(); clearLastSyncedTip(); clearTipProbeFailures();
    await withScenarioMarkers('review scope reopen late reclose', async () => {
        let reviewCalls = 0;
        const scenario = await runDevelopLoopScenario('rs-reopen-late', {
            members: ['local'],
            taskSpecs: [{ title: X }],
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                const list = JSON.parse((await rc('bd list --all --json', td)).stdout || '[]');
                const x = list.find((b) => b.title === X);
                const isReopened = list.some((b) => b.title === Z);
                for (const id of ids) {
                    // X is closed on the first dispatch; on the redo the doer leaves it open.
                    if (x && id === x.id && isReopened) continue;
                    await rc(`bd close ${id}`, td);
                }
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Done.' }) }] };
            },
            reviewerHandler: async ({ runCmd: rc, tempDir: td }) => {
                reviewCalls++;
                const list = JSON.parse((await rc('bd list --all --json', td)).stdout || '[]');
                const x = list.find((b) => b.title === X);
                if (reviewCalls === 1) {
                    return { content: [{ text: JSON.stringify({
                        verdict: 'CHANGES_NEEDED', notes: 'Rework X and handle the follow up.', reopenIds: [x.id],
                        newTasks: [{ title: Z, description: 'Follow up work the reviewer wants.', priority: 'P1' }],
                    }) }] };
                }
                if (reviewCalls === 2 && x.status !== 'closed') await rc(`bd close ${x.id}`, td);
                return { content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }] };
            },
        });
        assert.ok(!scenario.error, `Scenario should not abort: ${scenario.error ? scenario.error.message : ''}`);
        const x = [...scenario.finalBeadsById.values()].find((b) => b.title === X);
        const finalIdx = scenario.dispatched.findIndex((d) => d.agent === 'reviewer' && d.label === 'Final Review');
        assert.ok(finalIdx >= 0, 'Final Review must be dispatched');
        const roundReviews = scenario.dispatched.map((d, i) => ({ d, i }))
            .filter(({ d }) => d.agent === 'reviewer' && d.label !== 'Final Review');
        const covering = roundReviews.filter(({ d }) => reviewScopeIds(d).includes(x.id));
        // Round 1 + exactly one catch-up (never zero, never two for the same close).
        assert.equal(covering.length, 2, `X must be reviewed in round 1 and by one catch-up: ${JSON.stringify(roundReviews.map(({ d }) => reviewScopeIds(d)))}`);
        const catchUp = covering[1];
        assert.ok(catchUp.i < finalIdx, 'the catch-up review precedes Final Review');
        assert.deepEqual(reviewScopeIds(catchUp.d), [x.id], 'the catch-up covers exactly the re-closed bead');
    });
});
