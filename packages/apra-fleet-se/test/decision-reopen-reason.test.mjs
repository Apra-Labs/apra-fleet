import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import { invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures } from '../fleet-sprint/dolt-sync.mjs';
import { reviewerReopenEntries, reviewerReopenReason } from '../fleet-sprint/decisions.mjs';
import { buildReasonedReopenCommand, recordReopenApplied } from '../fleet-sprint/beads-transitions.mjs';
import { buildReopenedSection, buildSprintPrBody } from '../fleet-sprint/pr-body.mjs';

// =============================================================================
// A reviewer NEEDS-DECISION reopens the named bead without a reopenReasons
// entry. The reopen must still carry a reason: "Needs operator decision:
// <question>" -- in the bead note, the WARN log line and the PR body's
// "Reopened by review" section -- never the generic "no usable reason" text.
// =============================================================================

const QUESTION = 'Should the cache layer be shared across tenants or isolated per tenant?';
const decisionFor = (beadId) => ({
    beadId,
    question: QUESTION,
    options: [{ id: 'a', text: 'Shared.' }, { id: 'b', text: 'Isolated.' }],
    recommendation: 'b, because it avoids cross-tenant leaks.',
});
const baseOpts = { verdict: 'PASS', goal: 'P1', branch: 'fleet-sprint/x', baseBranch: 'main', runId: 'r1', now: new Date(0), notes: 'n' };

test('reviewerReopenReason: explicit reason wins; NEEDS-DECISION bead gets the question; other ids get nothing', () => {
    const v = { verdict: 'NEEDS-DECISION', notes: 'n', reopenIds: ['x-2'], reopenReasons: { 'x-2': 'Explicit defect.' }, decision: decisionFor('x-1') };
    assert.equal(reviewerReopenReason(v, 'x-2'), 'Explicit defect.');
    assert.equal(reviewerReopenReason(v, 'x-1'), `Needs operator decision: ${QUESTION}`);
    assert.equal(reviewerReopenReason(v, 'x-3'), '');
    assert.equal(reviewerReopenReason({ ...v, decision: { beadId: 'x-1' } }, 'x-1'), '', 'unusable decision');
    assert.equal(reviewerReopenReason({ verdict: 'CHANGES_NEEDED', reopenIds: ['x-1'], decision: decisionFor('x-1') }, 'x-1'), '');
    assert.deepEqual(reviewerReopenEntries(v, ['x-1', 'x-2']), ['x-2', 'x-1']);
});

test('decision reason flows to the reopen note, the WARN line and the PR-body section', () => {
    const v = { verdict: 'NEEDS-DECISION', notes: 'n', reopenIds: [], decision: decisionFor('x-1') };
    const reason = reviewerReopenReason(v, 'x-1');
    const c = buildReasonedReopenCommand({ id: 'x-1', reason }, { noteLabel: 'Review C1 R1', label: 'per reviewer verdict' });
    assert.ok(c.cmd.includes('Needs operator decision: Should the cache layer'), c.cmd);
    assert.ok(!c.cmd.includes('no usable reason'));
    const state = {}; const logs = [];
    recordReopenApplied(state, { id: 'x-1', reason }, { site: 'Review C1 R1', cycle: 1, logPrefix: 'Reviewer reopened', log: (m) => logs.push(m) });
    assert.ok(logs[0].includes('Needs operator decision') && !logs[0].includes('no reason recorded'), logs[0]);
    const out = buildSprintPrBody({ ...baseOpts, sections: [buildReopenedSection(state.reopenLog)] });
    const body = typeof out === 'string' ? out : out.body;
    assert.ok(body.includes('Reopened by review') && body.includes('x-1') && body.includes('Needs operator decision: Should the cache layer'), body);
});

// --- Re-Review mock sprint (shape of mock-sprint-re-review-reopen-reason) ----

const TITLE_A = 'Task: A closes normally (decision reopen scenario)';
const TITLE_B = 'Task: B stays blocked (decision reopen scenario)';

test('mock sprint: a Re-Review NEEDS-DECISION reopens the bead with the decision question as its reason', async () => {
    invalidateSyncRemoteCache(); clearLastSyncedTip(); clearTipProbeFailures();
    await withScenarioMarkers('rereview needs-decision reopen reason', async () => {
        let deployCalls = 0;
        let reviewCalls = 0;
        let stopped = false;
        let epicId = null;
        const scenario = await runDevelopLoopScenario('rereviewdecision', {
            onWorkflow: async (workflow) => {
                workflow.on('pause:requested', (e) => {
                    if (e.source !== 'needs_decision' || stopped) return;
                    stopped = true;
                    workflow.requestStop('test: stop at the decision pause');
                });
            },
            members: ['local'],
            taskSpecs: [{ title: TITLE_A }, { title: TITLE_B }],
            goal: 'P1/P2',
            maxCycles: 2,
            withRunbooks: true,
            beforeSprint: async ({ epicBead }) => { epicId = epicBead.id; },
            doerHandler: async ({ opts, tempDir: td }) => {
                const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
                const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
                const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                const bTask = listRes.find((b) => b.title === TITLE_B);
                for (const id of ids) {
                    if (bTask && id === bTask.id) await runCmd(`bd update ${id} --status=blocked`, td);
                    else await runCmd(`bd close ${id}`, td);
                }
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Closed A; left B blocked.' }) }] };
            },
            reviewerHandler: async () => {
                reviewCalls++;
                if (reviewCalls === 1) {
                    return { content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }] };
                }
                return { content: [{ text: JSON.stringify({
                    verdict: 'NEEDS-DECISION', notes: 'An operator must pick.', reopenIds: [], newTasks: [], decision: decisionFor(epicId),
                }) }] };
            },
            deployHandler: async ({ tempDir: td }) => {
                deployCalls++;
                if (deployCalls === 2) {
                    const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                    const bTask = listRes.find((b) => b.title === TITLE_B);
                    if (bTask) await runCmd(`bd close ${bTask.id}`, td);
                }
                return { content: [{ text: JSON.stringify({ deployed: true, notes: `Deploy call #${deployCalls}` }) }] };
            },
            finalReviewHandler: async () => ({
                content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'Final review pass.', reopenIds: [], newTasks: [] }) }],
            }),
        });
        assert.ok(!scenario.error, `Scenario should not throw: ${scenario.error ? scenario.error.message : ''}`);
        assert.ok(scenario.logs.some((m) => m.includes('fresh re-review')), 'the Re-Review branch must have fired');
        const id = epicId;
        const cmds = scenario.commandLog.filter((c) => c.startsWith(`bd update ${id} --status=open`) && c.includes('[Re-Review C'));
        assert.equal(cmds.length, 1, JSON.stringify(cmds));
        assert.ok(cmds[0].includes('Needs operator decision: Should the cache layer'), cmds[0]);
        assert.ok(!cmds[0].includes('no usable reason'), cmds[0]);
        assert.ok(!scenario.logs.some((m) => m.includes('no reason recorded')), 'no missing-reason WARN');
        assert.ok(scenario.logs.some((m) => m.includes('WARN') && m.includes(`Re-review reopened ${id}`) && m.includes('Needs operator decision')));
    });
});
