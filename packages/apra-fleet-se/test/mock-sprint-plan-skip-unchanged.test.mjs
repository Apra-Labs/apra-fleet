// =============================================================================
// Plan skip when the in-scope open work is unchanged (apra-fleet-lqdz.1/.2).
//
// The Plan phase fingerprints its planning input at each approved plan
// (fleet-sprint/plan-fingerprint.mjs). A later cycle starting with the
// identical fingerprint reuses the approved plan and dispatches neither the
// planner nor the plan-reviewer; any change re-plans.
//
//   (a) C1 plans and approves; every Develop round of C1 fails, leaving the
//       only task open and untouched. C2 starts with the identical open
//       in-scope set: zero planner and zero plan-reviewer dispatches in C2,
//       the skip is logged with its reason, and Develop still runs (the doer
//       closes the task there).
//   (b) the same, but the failed C1 doer also appends notes to the task (what
//       a reviewer's feedback does): C2 re-plans.
//
// Reverting the skip in phases/plan.mjs makes (a) fail: the planner and
// plan-reviewer are dispatched again in C2.
// =============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';

const assignedIds = (prompt) => {
    const match = prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const approve = async () => report({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] });
const errText = (run) => (run.error ? `${run.error.constructor.name}: ${run.error.message}` : 'none');
const countAgent = (run, agent) => run.dispatched.filter((d) => d.agent === agent).length;

// C1 runs up to three Develop rounds of three dispatch attempts each; every one
// of those nine doer dispatches fails, every later one closes the task.
const FAILING_DOER_CALLS = 9;

function scenario({ appendNotes }) {
    let doerCalls = 0;
    return {
        members: ['local'],
        taskSpecs: [{ title: 'Task: redo after a failed streak', priority: 'P1' }],
        maxCycles: 3,
        doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
            doerCalls++;
            const ids = assignedIds(opts.prompt);
            if (doerCalls <= FAILING_DOER_CALLS) {
                if (appendNotes && doerCalls === 1) {
                    for (const id of ids) await rc(`bd update ${id} --append-notes "Reviewer feedback: redo it"`, td);
                }
                throw new Error(`mock doer failure for bead(s) ${ids.join(', ')}`);
            }
            for (const id of ids) await rc(`bd close ${id} --reason "Done"`, td);
            return report({ status: 'VERIFY', closedIds: ids, notes: 'Closed.' });
        },
        reviewerHandler: approve,
        finalReviewHandler: async () => report({ verdict: 'PASS', notes: 'ok' }),
    };
}

test('(a) an unchanged in-scope open set skips planner and plan-reviewer in the next cycle; Develop still runs', async () => {
    await withScenarioMarkers('plan skip unchanged', async () => {
        const run = await runDevelopLoopScenario('planskip-same', scenario({ appendNotes: false }));
        const taskId = run.tasks[0].id;

        assert.ok(!run.error, `the run finishes: ${errText(run)}`);
        assert.equal(countAgent(run, 'planner'), 1, 'planner dispatched in C1 only');
        assert.equal(countAgent(run, 'plan-reviewer'), 1, 'plan-reviewer dispatched in C1 only');
        assert.ok(run.logs.some((l) => /Plan C2 skipped: the in-scope open work is unchanged since the plan approved in cycle 1/.test(l)), 'the skip is logged with its reason');
        assert.ok(countAgent(run, 'doer') > FAILING_DOER_CALLS, 'Develop ran in C2');
        assert.equal(run.finalBeadsById.get(taskId).status, 'closed', 'the task closed in C2');
    });
});

test('(b) an edited bead between cycles re-plans', async () => {
    await withScenarioMarkers('plan skip changed notes', async () => {
        const run = await runDevelopLoopScenario('planskip-notes', scenario({ appendNotes: true }));

        assert.ok(!run.error, `the run finishes: ${errText(run)}`);
        assert.equal(countAgent(run, 'planner'), 2, 'planner dispatched again in C2');
        assert.equal(countAgent(run, 'plan-reviewer'), 2, 'plan-reviewer dispatched again in C2');
        assert.ok(!run.logs.some((l) => /Plan C2 skipped: the in-scope open work is unchanged/.test(l)), 'no skip is logged');
    });
});
