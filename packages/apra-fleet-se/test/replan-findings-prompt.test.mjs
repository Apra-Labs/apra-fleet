import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { runReplanPhase } from '../fleet-sprint/phases/replan.mjs';
import { REPLAN_FINDINGS_MAX_LENGTH } from '../fleet-sprint/prompts.mjs';
import { createRecordingCtx } from './helpers/dispatch-role-harness.mjs';
import { createDecisionWait } from '../fleet-sprint/decision-wait.mjs';
import { recordPendingDecision } from '../fleet-sprint/decisions.mjs';
import { evaluateSetAsideStall, formatSetAsideStallMessage } from '../fleet-sprint/set-aside.mjs';

// apra-fleet-i4ku.2 -- verification for apra-fleet-i4ku.1's fix: the scoped
// in-cycle replan dispatch told the planner to "read the reviewer feedback
// below" while actually threading `feedback: null` into buildPlannerPrompt
// (fleet-sprint/phases/replan.mjs line 132, pre-fix). This test drives the
// REAL code path -- runReplanPhase, with a real dispatchRole engine wired to
// a recording ctx (dispatch-role-harness.mjs), NOT buildPlannerPrompt called
// directly with hand-made arguments -- so it exercises the actual threading
// from runner state (perBeadFeedback) through phases/replan.mjs into the
// composed planner prompt.
//
// Fixture note (see the [impl] task's verified invariant, restated on this
// task): every id in eligibleReplan is guaranteed to already have a
// perBeadFeedback entry, because foldReplanIds (beads-transitions.mjs) only
// admits a replanIds id that was ALSO actually reopened, and review.mjs sets
// perBeadFeedback for every id it reopens. The "no findings" fixture below is
// therefore the genuinely-blank-notes case (an empty verdict.notes string),
// not a missing map entry.

const FLAGGED_ID = 'apra-fleet-test1';

/** Builds the state object runReplanPhase expects, with per-test overrides. */
function buildState({ perBeadFeedback, dispatchCtx, replanIds, replannedThisCycle, eligibleReplan }) {
    return {
        phase: () => {},
        log: () => {},
        dispatchCtx,
        cycle: 1,
        validated: { goal: 'ship the fix', requirementsFile: undefined },
        targetIssues: ['epic-1'],
        requirementsContent: null,
        backlogMember: 'member:orchestrator',
        gitSync: { syncBeadsAfter: async () => {} },
        updateDashboard: async () => {},
        verifySetThisCycle: [],
        pendingRejectedNewTasks: [],
        devRounds: 1,
        eligibleReplan: eligibleReplan ?? [{ id: FLAGGED_ID, title: 'Task: flagged bead' }],
        replanIds: replanIds ?? new Set([FLAGGED_ID]),
        replannedThisCycle: replannedThisCycle ?? new Set(),
        perBeadFeedback,
    };
}

/** Standard responses: the scoped planner (schema: null) then an APPROVED scoped review. */
function approvingResponses() {
    return ['scoped plan dispatched ok', { verdict: 'APPROVED', notes: 'ok', taskAssignments: [] }];
}

describe('scoped in-cycle replan prompt: threads the reviewer findings that triggered it', () => {
    test('with known findings: the captured planner prompt contains them verbatim, attributed to the code reviewer', async () => {
        const findingsText = `${FLAGGED_ID}'s acceptance criteria are ambiguous and cannot be satisfied as written -- needs replanning.`;
        const perBeadFeedback = new Map([[FLAGGED_ID, findingsText]]);
        const { ctx, rec } = createRecordingCtx({ responses: approvingResponses() });

        await runReplanPhase(buildState({ perBeadFeedback, dispatchCtx: ctx }));

        assert.strictEqual(rec.dispatches.length, 2, `expected exactly 2 dispatches (scoped planner + scoped review), got ${rec.dispatches.length}`);
        const plannerPrompt = rec.dispatches[0].prompt;

        // The findings text itself appears verbatim.
        assert.ok(
            plannerPrompt.includes(findingsText),
            `expected the scoped planner prompt to contain the reviewer findings verbatim, got: ${plannerPrompt}`
        );

        // Attributed to the CODE reviewer, not to plan-reviewer.notes / "the
        // previous plan-review round" (that heading/label is reserved for the
        // unrelated `feedback` re-planning-loop block).
        assert.ok(
            /code reviewer/i.test(plannerPrompt),
            `expected the findings block to be attributed to the code reviewer, got: ${plannerPrompt}`
        );
        assert.ok(
            !plannerPrompt.includes('plan-reviewer.notes'),
            "the scoped-replan findings block must not reuse the 'plan-reviewer.notes' source label"
        );
        assert.ok(
            !plannerPrompt.includes('the previous plan-review round'),
            "the scoped-replan findings block must not reuse the 'previous plan-review round' heading"
        );

        // The "read the findings below" instruction is present, since
        // findings ARE present this time.
        assert.ok(
            /findings below/i.test(plannerPrompt) || /findings from the code reviewer/i.test(plannerPrompt),
            `expected an explicit instruction to read the findings, got: ${plannerPrompt}`
        );
    });

    test('with no findings (blank verdict.notes): no read-feedback instruction, no heading, no empty fenced block', async () => {
        // The genuinely-findings-free case per the verified invariant: a
        // perBeadFeedback entry exists for the flagged id, but its notes are
        // blank (not a missing map entry).
        const perBeadFeedback = new Map([[FLAGGED_ID, '   ']]);
        const { ctx, rec } = createRecordingCtx({ responses: approvingResponses() });

        await runReplanPhase(buildState({ perBeadFeedback, dispatchCtx: ctx }));

        const plannerPrompt = rec.dispatches[0].prompt;

        assert.ok(
            !/reviewer feedback below/i.test(plannerPrompt),
            `did not expect a 'reviewer feedback below' instruction with no findings, got: ${plannerPrompt}`
        );
        assert.ok(
            !/findings below/i.test(plannerPrompt) && !/findings from the code reviewer/i.test(plannerPrompt),
            `did not expect a findings heading with no findings, got: ${plannerPrompt}`
        );
        // No empty fenced block: wrapUntrustedBlock always renders an
        // "UNTRUSTED CONTENT" preamble, so its total absence proves no block
        // (empty or otherwise) was rendered for the findings.
        assert.ok(
            !plannerPrompt.includes('code-reviewer.findings'),
            `did not expect a code-reviewer.findings source block with no findings, got: ${plannerPrompt}`
        );
    });

    test('findings longer than the cap are truncated to REPLAN_FINDINGS_MAX_LENGTH, and the prompt carries a truncation marker naming the original length and the cap', async () => {
        const longFindings = 'x'.repeat(REPLAN_FINDINGS_MAX_LENGTH + 777);
        const perBeadFeedback = new Map([[FLAGGED_ID, longFindings]]);
        const { ctx, rec } = createRecordingCtx({ responses: approvingResponses() });

        await runReplanPhase(buildState({ perBeadFeedback, dispatchCtx: ctx }));

        const plannerPrompt = rec.dispatches[0].prompt;

        // replan.mjs prefixes each bead's findings with its id (`${id}:\n...`)
        // before handing the combined text to buildPlannerPrompt, so the
        // ORIGINAL length the cap is measured against is that combined
        // string's length, not the raw fixture text's length alone.
        const combinedFindings = `${FLAGGED_ID}:\n${longFindings}`;
        const originalLength = combinedFindings.length;

        // The full untruncated text must NOT appear (only the truncated
        // prefix followed by the marker does).
        assert.ok(
            !plannerPrompt.includes(combinedFindings),
            'expected the full over-cap findings text to be truncated, not carried verbatim'
        );
        // The prompt carries exactly the first REPLAN_FINDINGS_MAX_LENGTH
        // characters of the combined findings text.
        assert.ok(
            plannerPrompt.includes(combinedFindings.slice(0, REPLAN_FINDINGS_MAX_LENGTH)),
            'expected the prompt to carry exactly the first REPLAN_FINDINGS_MAX_LENGTH characters of the findings'
        );
        assert.ok(
            plannerPrompt.includes('TRUNCATED') && plannerPrompt.includes(String(originalLength)) && plannerPrompt.includes(String(REPLAN_FINDINGS_MAX_LENGTH)),
            `expected a visible truncation marker naming the original length (${originalLength}) and the cap (${REPLAN_FINDINGS_MAX_LENGTH}), got: ${plannerPrompt}`
        );
    });

    // review.mjs stores ONE verdict's notes under every id it reopens, so
    // several flagged beads routinely carry the identical text. It must be
    // emitted once, under a header naming every bead it applies to, rather
    // than repeated per bead (which would burn the cap on duplicates).
    const IDS = ['bead-a', 'bead-b', 'bead-c'];
    const eligible = IDS.map((id) => ({ id, title: `Task: ${id}` }));

    test('identical notes across flagged beads are emitted once, listing every bead id they apply to', async () => {
        const shared = 'Criterion 2 is unsatisfiable as written: it requires X and not-X.';
        const distinct = 'Criterion 1 names a file that does not exist.';
        // bead-b's copy differs only by surrounding whitespace -- still the same finding.
        const perBeadFeedback = new Map([['bead-a', shared], ['bead-b', `  ${shared}\n`], ['bead-c', distinct]]);
        const { ctx, rec } = createRecordingCtx({ responses: approvingResponses() });

        await runReplanPhase(buildState({ perBeadFeedback, dispatchCtx: ctx, eligibleReplan: eligible, replanIds: new Set(IDS) }));

        const plannerPrompt = rec.dispatches[0].prompt;
        assert.equal(plannerPrompt.split(shared).length - 1, 1, `shared notes must appear exactly once, got: ${plannerPrompt}`);
        assert.ok(plannerPrompt.includes(`bead-a, bead-b:\n${shared}`), `expected one section headed by both bead ids, got: ${plannerPrompt}`);
        assert.ok(plannerPrompt.includes(`bead-c:\n${distinct}`), `expected bead-c's distinct notes in their own section, got: ${plannerPrompt}`);
    });

    test('de-duplication keeps repeated notes under the cap; truncation still applies to what remains', async () => {
        // 3 x 2000 chars would exceed the 4000-char cap if repeated per bead;
        // emitted once it fits, so no truncation marker.
        const shared = 'y'.repeat(2000);
        const perBeadFeedback = new Map(IDS.map((id) => [id, shared]));
        const { ctx, rec } = createRecordingCtx({ responses: approvingResponses() });

        await runReplanPhase(buildState({ perBeadFeedback, dispatchCtx: ctx, eligibleReplan: eligible, replanIds: new Set(IDS) }));

        const plannerPrompt = rec.dispatches[0].prompt;
        assert.ok(plannerPrompt.includes(`bead-a, bead-b, bead-c:\n${shared}`));
        assert.ok(!plannerPrompt.includes('TRUNCATED'), 'de-duplicated findings under the cap must not be truncated');

        // Distinct over-cap notes still get the visible marker.
        const big = new Map(IDS.map((id, i) => [id, String(i).repeat(2000)]));
        const second = createRecordingCtx({ responses: approvingResponses() });
        await runReplanPhase(buildState({ perBeadFeedback: big, dispatchCtx: second.ctx, eligibleReplan: eligible, replanIds: new Set(IDS) }));
        const truncatedPrompt = second.rec.dispatches[0].prompt;
        assert.ok(truncatedPrompt.includes('TRUNCATED') && truncatedPrompt.includes(String(REPLAN_FINDINGS_MAX_LENGTH)));
    });
});

describe('scoped replan: a BLOCKED planner', () => {
    const NOTES = 'The export format must be chosen by an operator before this bead can be planned.';
    async function runBlocked(extra = {}, planner = {}) {
        const { ctx, rec } = createRecordingCtx({ responses: [{ status: 'BLOCKED', notes: NOTES, ...planner }, { verdict: 'APPROVED', notes: 'ok', taskAssignments: [] }] });
        const commands = [];
        const sprintState = {};
        const replanIds = new Set([FLAGGED_ID]);
        const outcome = await runReplanPhase({
            ...buildState({ perBeadFeedback: new Map([[FLAGGED_ID, 'criteria are ambiguous']]), dispatchCtx: ctx, replanIds }),
            gitSync: { syncBeadsAfter: async () => {}, withOpenSyncBracket: async (fn) => fn() },
            sprintState,
            command: async (cmd) => { commands.push(cmd); return cmd.startsWith('bd create') ? 'x-dec' : cmd.startsWith('bd list') ? '[]' : '/tmp/f'; },
            bdListScoped: async () => [{ id: FLAGGED_ID, status: 'open', dependencies: [] }, { id: 'dep', status: 'open', dependencies: [{ depends_on_id: FLAGGED_ID, type: 'blocks' }] }],
            ...extra,
        });
        return { rec, commands, sprintState, replanIds, outcome };
    }

    test('files its notes as an operator decision, sets the bead and its dependents aside, and reviews nothing', async () => {
        const { rec, commands, sprintState, replanIds, outcome } = await runBlocked();
        assert.equal(rec.dispatches.length, 1, 'there is no plan to review');
        assert.ok(commands.some((c) => c.startsWith('bd create') && / -l human /.test(c)), commands.join('\n'));
        assert.deepEqual([...sprintState.doctorBlockedIds.keys()], [FLAGGED_ID, 'dep']);
        assert.equal([...sprintState.pendingDecisions.values()][0].question, NOTES);
        assert.equal(outcome.approved, false);
        assert.ok(replanIds.has(FLAGGED_ID), 'the bead was not re-planned');
    });

    test('its question never holds the run: decision-wait has nothing to wait for, and the set-aside stall ends the run naming the question', async () => {
        const { sprintState } = await runBlocked();
        const waitFor = (state) => createDecisionWait({
            sprintState: state, requestPause: () => { throw new Error('must not pause'); }, requestResume: async () => {},
            command: async () => '', member: 'm',
        });
        assert.equal(sprintState.pendingDecisions.size, 1, 'the question is still filed');
        assert.equal(waitFor(sprintState).hasPending(), false, 'nothing the run would park on');
        const stall = evaluateSetAsideStall({
            openIds: [FLAGGED_ID, 'dep'], integBoundIds: new Set(), verifyBlockedIds: new Set(),
            doctorBlockedIds: sprintState.doctorBlockedIds, deploySetAside: null, stuckIds: new Map(), permissionBlockedIds: new Map(),
        });
        assert.ok(stall, 'with nothing else open the run stops at the set-aside stall');
        assert.ok(formatSetAsideStallMessage(stall, { where: 'C1', scope: 'x' }).includes(NOTES), 'the end text names the question');

        // Control: any other operator decision still holds the run, as on main.
        const other = {};
        await recordPendingDecision({
            sprintState: other, raisedBy: 'doer', cycle: 1, round: 1, member: 'm',
            command: async (cmd) => (cmd.startsWith('bd create') ? 'x-dec2' : cmd.startsWith('bd list') ? '[]' : '/tmp/f'),
            decision: { beadId: 'x-9', question: 'CSV or JSON for the export?', options: [{ id: 'a', text: 'CSV.' }, { id: 'b', text: 'JSON.' }], recommendation: 'a' },
            scopeBeads: [{ id: 'x-9', status: 'open', dependencies: [] }],
        });
        assert.equal(waitFor(other).hasPending(), true);
    });

    test('a later decision on the same bead holds the run exactly as on main', async () => {
        const { sprintState } = await runBlocked();
        const record = await recordPendingDecision({
            sprintState, raisedBy: 'planner (Plan C2)', cycle: 2, round: null, member: 'm',
            command: async (cmd) => (cmd.startsWith('bd create') ? 'x-dec2' : cmd.startsWith('bd list') ? '[]' : '/tmp/f'),
            decision: { beadId: FLAGGED_ID, question: NOTES, options: [{ id: 'a', text: 'CSV.' }, { id: 'b', text: 'JSON.' }], recommendation: 'a' },
            scopeBeads: [{ id: FLAGGED_ID, status: 'open', dependencies: [] }],
        });
        assert.equal(record, null, 'still one pending decision per bead, as on main');
        const wait = createDecisionWait({
            sprintState, requestPause: () => {}, requestResume: async () => {}, command: async () => '', member: 'm',
        });
        assert.equal(wait.hasPending(), true, 'the pending decision now holds the run');
    });

    test('its own decision, returned because the operator already answered it, is not asked again as notes', async () => {
        const answered = { decisionId: 'd1', beadId: FLAGGED_ID, question: 'CSV or JSON?', answer: 'CSV' };
        const decision = {
            beadId: FLAGGED_ID, question: 'Which export format should the report use, CSV or JSON?',
            options: [{ id: 'a', text: 'Use CSV for the export.' }, { id: 'b', text: 'Use JSON for the export.' }], recommendation: 'a, because it is simpler.',
        };
        const { rec, commands, sprintState } = await runBlocked({ sprintState: { answeredDecisions: new Map([['d1', answered]]) } }, { decision });
        assert.ok(!commands.some((c) => c.startsWith('bd create')), commands.join('\n'));
        assert.equal(commands.filter((c) => c.startsWith(`bd note ${FLAGGED_ID} `)).length, 1, 'the planner gets the answer back in the bead notes, once');
        assert.equal(rec.dispatches.length, 1);
        assert.deepEqual(sprintState, {});
    });

    test('in a premium-cap re-plan it files nothing: the cap gate asks the operator itself', async () => {
        const { commands } = await runBlocked({
            premiumCap: { premiumIds: [FLAGGED_ID], mustMove: 1, capPct: 10, allowed: 0, total: 1, attempt: 1, maxReplans: 2 },
        });
        assert.ok(!commands.some((c) => c.startsWith('bd create')), commands.join('\n'));
    });
});
