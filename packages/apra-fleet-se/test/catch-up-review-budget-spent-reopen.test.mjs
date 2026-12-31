import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BudgetExceededError } from '@apralabs/apra-fleet-workflow';
import { runFinalReviewPhase } from '../fleet-sprint/phases/final-review.mjs';
import { runReviewCatchUpPhase } from '../fleet-sprint/phases/review.mjs';

// The catch-up review's budget-spent fallback (runReviewCatchUpPhase): when no
// review can run -- budget.remaining() <= 0, or the review dispatch throws
// BudgetExceededError -- the catch-up beads are REOPENED through
// applyGuardedReopens (never passed to Final Review unreviewed), the reopens
// are D-pushed, and the phase returns ran:true so Final Review re-reads its
// counts. The open-work verdict gate then forces FAIL naming exactly those ids.
//
// This drives the REAL runFinalReviewPhase with the REAL runReviewCatchUpPhase
// as its reviewCatchUp closure. Reverting the reopen fallback (so the beads
// stay closed) makes the open-work gate see nothing and the verdict stay PASS,
// failing the assertions below.

function harness({ verdict = { verdict: 'PASS', notes: 'All good.' }, openAtGoal = [], closed = [], verifyEverIds = new Set() } = {}) {
    const prompts = [];
        const logs = [];
    const noop = async () => ({ ok: true, output: '' });

    const kbWork = {
        promotionCandidates: async () => [],
        demotionCandidates: async () => [],
        apply: async () => ({}),
        commitRound: async () => ({}),
        warnPending: () => {},
        seal: () => {},
    };

    const dispatchCtx = {
        // runSprintCycle's `agent` wrapper resolves to the schema-parsed
        // result object, not a raw MCP envelope -- dispatchRole passes it
        // straight through as outcome.value.
        agent: async (prompt) => {
            prompts.push(prompt);
            return { ...verdict };
        },
        log: (line) => logs.push(String(line)),
        getMemberForRole: () => REVIEWER,
        memberSessionGuard: { killIfAlive: async () => {} },
        onLlmAuthFailure: async () => ({ healed: false }),
        onUsageLimit: async () => {},
        fixedRoleTier: () => undefined,
        budgets: {
            DISPATCH_INACTIVITY_TIMEOUT_S: 60,
            DISPATCH_TIMEOUT_S: 600,
            FINAL_REVIEW_MAX_TURNS: 120,
        },
        schemas: { finalVerdict: { type: 'object' } },
        isNoMutationDispatchFailure: () => false,
        invalidateAllBeadsCache: () => {},
        withGitSync: async (member, pushCode, invoke) => invoke(),
        withDispatchWatchdog: async (inFlight) => inFlight,
        steps: { 'kb-apply': async () => ({}) },
    };

    const state = {
        phase: () => {},
        log: (line) => logs.push(String(line)),
        command: noop,
        dispatchCtx,
        args: {},
        validated: { baseBranch: 'main', branch: 'feat/thing', goal: 'P1' },
        targetIssues: ['BD-1'],
        backlogMember: 'backlog-member',
        finalCycleLabel: 1,
        sprintState: {},
        gitSync: {
            syncBeadsBefore: async () => {},
            pushBeadsAfter: async () => {},
        },
        deployFailures: [],
        integFailures: [],
        rejectedNewTasks: [],
        verifyEverIds,
        bdListScoped: async (q) => (q.includes('--status=closed') ? closed : openAtGoal),
        decomposedParentIds: async () => new Set(),
        goalMax: 2,
        NOT_DONE_STATUSES: 'open,in_progress',
        kbPriming: { knowledgeOf: () => undefined },
        kbInjection: null,
        kbSprintContext: {},
        kbWork,
        getMemberForRole: () => REVIEWER,
        childIdAllocator: null,
        sprintMutexId: 'sprint-1',
        resolveSettleShell: async () => undefined,
        computeChildFloor: async () => 0,
        createChildBeadWithAllocatedId: async () => ({}),
        sanitizePrText: (s) => String(s || ''),
        // The review diff base the engine resolves on the reviewer member.
        reviewMergeBaseFor: async () => 'abcdef0123456789abcdef0123456789abcdef01',
    };

    return { state, prompts, logs };
}



const REVIEWER = 'reviewer-member';
const CATCH_IDS = ['CU-1', 'CU-2'];

async function runScenario({ budgetSpent }) {
    const { state, logs } = harness({ closed: CATCH_IDS.map((id) => ({ id, title: id, priority: 1, status: 'closed' })) });
    const status = new Map(CATCH_IDS.map((id) => [id, 'closed']));
    const commands = [];
    const pushes = [];
    const reopened = [];
    state.command = async (cmd) => {
        commands.push(cmd);
        const m = cmd.match(/^bd update (\S+) --status=open/);
        if (m) { status.set(m[1], 'open'); reopened.push(m[1]); }
        return JSON.stringify([]);
    };
    const bead = (id) => ({ id, title: id, priority: 1, status: status.get(id) });
    state.bdListScoped = async (q) => {
        if (q.includes('--status=closed')) return CATCH_IDS.filter((id) => status.get(id) === 'closed').map(bead);
        if (q.includes('--status=')) return CATCH_IDS.filter((id) => status.get(id) !== 'closed').map(bead);
        return CATCH_IDS.map(bead);
    };
    state.gitSync = {
        syncBeadsBefore: async () => {},
        pushBeadsAfter: async () => {},
        syncBeadsAfter: async (member, opts) => { pushes.push(opts); },
    };
    const recorded = [];
    state.reviewCatchUp = (o) => runReviewCatchUpPhase({
        phase: () => {}, log: state.log, command: state.command,
        cycle: 1, validated: state.validated, targetIssues: state.targetIssues, backlogMember: state.backlogMember,
        gitSync: state.gitSync, sprintState: { reviewedScopeIds: new Set() },
        closedIds: o.closedIds, titleById: o.titleById,
        rejectedNewTasks: [], lastReviewVerdict: undefined, pendingRejectedNewTasks: [], lastBuildFailing: false,
        budget: budgetSpent ? { total: 10, remaining: () => 0 } : { total: 10, remaining: () => 5 },
        dispatchReview: async () => { throw new BudgetExceededError('budget exhausted'); },
        bdListScoped: state.bdListScoped, goalMax: 2, workedOnIds: new Set(CATCH_IDS),
        recordReopen: (id) => recorded.push(id),
        computeChildFloor: async () => 0, createChildBeadWithAllocatedId: async () => ({}),
        trackRejectedNewTaskForResurfacing: (p) => p, clearResubmittedNewTask: (p) => p,
    });
    const out = await runFinalReviewPhase(state);
    return { out, reopened, pushes, recorded, logs, commands };
}

for (const [name, budgetSpent] of [
    ['budget.remaining() <= 0', true],
    ['the review dispatch throws BudgetExceededError', false],
]) {
    test(`catch-up fallback when ${name}: beads reopened, D-pushed, Final Review forced to FAIL naming them`, async () => {
        const { out, reopened, pushes, recorded, logs } = await runScenario({ budgetSpent });
        assert.deepEqual(reopened.sort(), CATCH_IDS, 'both catch-up beads are reopened through the guarded reopen');
        assert.deepEqual(recorded.sort(), CATCH_IDS, 'each reopen is recorded (thrash counters)');
        assert.ok(pushes.some((p) => p && p.pushBeads === true), 'a D-push of the reopens is attempted');
        assert.ok(logs.some((m) => m.includes('no review can run')), 'the fallback decision is logged');
        if (!budgetSpent) assert.ok(logs.some((m) => m.includes('the review could not run')), 'the dispatch really threw BudgetExceededError');
        assert.equal(out.finalVerdictResult.verdict, 'FAIL');
        for (const id of CATCH_IDS) assert.match(out.finalVerdictResult.notes, new RegExp(id), `notes name ${id}`);
        assert.equal(out.finalOpenAtGoalCount, CATCH_IDS.length, 'Final Review re-read its counts (ran:true)');
    });
}
