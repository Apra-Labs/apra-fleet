// =============================================================================
// No-progress cycle exit (apra-fleet-zrjl.1/.2): a cycle that can neither
// develop nor verify anything ends the cycle loop with a typed 'no-progress'
// carry-over instead of repeating Plan/Review/Integ until maxCycles.
//
//   (a) C1 develops and closes every task; C2's Integration Test files a gap
//       bug under the verify-routed parent and the mock leaves that bug
//       blocked (not dispatchable). C3 changes the open at-goal set (the gap
//       bug appeared), C4 would repeat C3 exactly, so the loop ends at the
//       start of C4: no C4/C5 dispatches, the log, run record and verdict
//       notes carry 'no-progress' and the blocking ids, the verdict is FAIL.
//   (b) control: the same shape, but the gap bug is ready. Develop closes it,
//       the parent verifies, and nothing is called no-progress.
//
// Reverting the isNoProgressCycle gate in runner.js makes (a) fail: the loop
// runs to maxCycles and dispatches planner/reviewer/integ in C4 and C5.
// =============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import { NO_PROGRESS_CARRY_OVER_EXIT, isWaitingByDesign } from '../fleet-sprint/no-progress.mjs';

const assignedIds = (prompt) => {
    const match = prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const verifyIdsOf = (prompt) => {
    const match = prompt.match(/verification-closure:\s*([^.]+)\./);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const approve = async () => report({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] });
const rubberStampPass = async () => report({ verdict: 'PASS', notes: 'Rubber-stamp PASS from the final reviewer.' });
const passingRegression = () => report({ passed: true, suitePassed: true, smokePassed: true, bugsFiled: [], summary: 'Mock regression pass.' });
const closingDoer = async ({ opts, runCmd: rc, tempDir: td }) => {
    const ids = assignedIds(opts.prompt);
    for (const id of ids) await rc(`bd close ${id} --reason "Done"`, td);
    return report({ status: 'VERIFY', closedIds: ids, notes: 'Closed.' });
};
const errText = (run) => (run.error ? `${run.error.constructor.name}: ${run.error.message}` : 'none');
const countAgent = (run, agent) => run.dispatched.filter((d) => d.agent === agent).length;
const cycleMentioned = (run, n) => run.logs.some((l) => new RegExp(`(?:Phase: [^-]* C${n}\\b|Sprint Cycle ${n}\\b|Plan C${n}\\b)`).test(l));

function scenarioOptions({ gapBlocked, closeEpicAfterGap }) {
    const state = { gapId: null, epicVerifyDispatches: 0 };
    return {
        state,
        options: {
            members: ['local'],
            taskSpecs: [{ title: 'Task: closes normally', priority: 'P1' }],
            maxCycles: 5,
            withRunbooks: true,
            withRegressionPlaybook: true,
            doerHandler: closingDoer,
            reviewerHandler: approve,
            finalReviewHandler: rubberStampPass,
            regressionHandler: passingRegression,
            integHandler: async ({ opts, epicBead, runCmd: rc, tempDir: td }) => {
                if (!verifyIdsOf(opts.prompt).includes(epicBead.id)) {
                    return report({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'Nothing to verify.' });
                }
                state.epicVerifyDispatches++;
                if (!state.gapId) {
                    const out = await rc(`bd create -t task "Gap: verification fails" -d "Gap found by integration test." -p P1 --parent ${epicBead.id} --silent`, td);
                    state.gapId = String(out.stdout || '').trim();
                    if (gapBlocked) await rc(`bd update ${state.gapId} --status=blocked`, td);
                    return report({
                        featuresClosed: 0, issuesCreated: 1, passed: false, bugsFiled: [state.gapId],
                        verifySetClosed: [], verifySetLeftOpen: [{ id: epicBead.id, reason: `gap bug ${state.gapId} filed` }],
                        summary: `Verification of ${epicBead.id} failed; filed ${state.gapId}.`,
                    });
                }
                if (closeEpicAfterGap) await rc(`bd close ${epicBead.id} --reason "Verified"`, td);
                return report({
                    featuresClosed: closeEpicAfterGap ? 1 : 0, issuesCreated: 0, passed: true, bugsFiled: [],
                    verifySetClosed: closeEpicAfterGap ? [epicBead.id] : [], verifySetLeftOpen: [],
                    summary: 'Verified.',
                });
            },
        },
    };
}

test('(a) a verify-routed bead held by a non-dispatchable gap bug ends the run at the first no-progress cycle', async () => {
    await withScenarioMarkers('no-progress carry-over', async () => {
        const { state, options } = scenarioOptions({ gapBlocked: true, closeEpicAfterGap: false });
        const run = await runDevelopLoopScenario('noprog-carry', options);
        const epic = run.epicBeadId;

        assert.ok(!run.error, `the run finishes: ${errText(run)}`);
        assert.ok(state.gapId, 'the gap bug was filed');

        // Dispatch counts stop at C3: nothing is dispatched for C4/C5.
        assert.ok(!cycleMentioned(run, 4) && !cycleMentioned(run, 5), `no C4/C5 phases: ${JSON.stringify(run.logs.filter((l) => /C[45]\b|Cycle [45]\b/.test(l)).slice(0, 5))}`);
        assert.equal(countAgent(run, 'planner'), 3, 'planner dispatched in C1-C3 only');
        assert.equal(countAgent(run, 'plan-reviewer'), 3, 'plan-reviewer dispatched in C1-C3 only');

        // The typed reason and the blocking ids are in the log, run record and verdict notes.
        assert.ok(run.logs.some((l) => /no-progress/.test(l) && l.includes(state.gapId)), 'the no-progress exit is logged with the blocking id');
        assert.equal(run.result.exitReason, NO_PROGRESS_CARRY_OVER_EXIT);
        const entryIds = (run.result.carryOver || []).map((e) => e.id);
        assert.ok(entryIds.includes(state.gapId) && entryIds.includes(epic), `carry-over names the gap bug and the parent: ${JSON.stringify(run.result.carryOver)}`);
        assert.ok(run.result.verdict !== 'PASS', `not PASS: ${run.result.verdict}`);
        assert.equal(run.result.verdict, 'FAIL');
        assert.ok(run.result.notes.includes('no-progress') && run.result.notes.includes(state.gapId), run.result.notes);
        assert.ok(run.dispatched.some((d) => d.label === 'Final Review'), 'Final Review still runs');
    });
});

test('(b) control: a gap bug that is ready is developed, so no cycle is no-progress and the parent verifies', async () => {
    await withScenarioMarkers('no-progress control', async () => {
        const { state, options } = scenarioOptions({ gapBlocked: false, closeEpicAfterGap: true });
        const run = await runDevelopLoopScenario('noprog-control', options);

        assert.ok(!run.error, `the run finishes: ${errText(run)}`);
        assert.ok(!run.logs.some((l) => /no-progress/.test(l)), 'no cycle is treated as no-progress');
        assert.equal(run.result.exitReason, undefined);
        assert.equal(run.finalBeadsById.get(state.gapId).status, 'closed', 'the ready gap bug was developed');
        assert.equal(run.finalBeadsById.get(run.epicBeadId).status, 'closed', 'the parent was verified');
        assert.equal(run.result.verdict, 'PASS', JSON.stringify(run.result));
    });
});

test('(c) a cycle waiting on an operator decision -- pending in state, held by the decision channel, or answered and queued -- is never no-progress', () => {
    const channel = (pending, queued) => ({ hasPending: () => pending, hasQueuedAnswers: () => queued });
    assert.equal(isWaitingByDesign({}), false, 'nothing pending: not waiting');
    assert.equal(isWaitingByDesign({ decisionWait: channel(false, false) }), false, 'an idle decision channel: not waiting');
    assert.equal(isWaitingByDesign({ lastDeployFailure: { cycle: 2, notes: 'deploy failed' } }), true, 'a deploy failure being retried');
    assert.equal(isWaitingByDesign({ pendingDecisionCount: 1 }), true, 'a decision recorded in sprint state');
    assert.equal(isWaitingByDesign({ decisionWait: channel(true, false) }), true, 'a decision the channel still holds');
    assert.equal(isWaitingByDesign({ decisionWait: channel(false, true) }), true, 'an answer queued for the next Develop round');
});
