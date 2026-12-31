import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { runFinalReviewPhase } from '../fleet-sprint/phases/final-review.mjs';
import { validateVerdict, finalVerdict } from '../fleet-sprint/contracts.mjs';

// =============================================================================
// A Final Review finding that does not become a bead (bd refused the create,
// or the finding failed validation) is named in the final verdict notes, so
// the PR body shows it and a PASS does not read as "nothing left". A filed
// finding is not named. ASCII only.
// =============================================================================

const FULL = Object.freeze({
    value: 'v', risk: 'Low.', default_path_changes: 'none', blast_radius: 'b',
    upgrade_impact: 'none', proof: 'p', recommendation: 'merge', reason: 'r',
});

function harness(llm, createChild) {
    const logs = [];
    const commands = [];
    const kbWork = {
        promotionCandidates: async () => [], demotionCandidates: async () => [],
        apply: async () => ({}), commitRound: async () => ({}), warnPending: () => {}, seal: () => {},
    };
    const dispatchCtx = {
        agent: async () => {
            const r = validateVerdict('finalVerdict', llm);
            if (!r.valid) throw new Error(`schema: ${JSON.stringify(r.errors)}`);
            return JSON.parse(JSON.stringify(llm));
        },
        log: (line) => logs.push(String(line)),
        getMemberForRole: () => 'reviewer-member',
        memberSessionGuard: { killIfAlive: async () => {} },
        onLlmAuthFailure: async () => ({ healed: false }),
        onUsageLimit: async () => {},
        fixedRoleTier: () => undefined,
        budgets: { DISPATCH_INACTIVITY_TIMEOUT_S: 60, DISPATCH_TIMEOUT_S: 600, FINAL_REVIEW_MAX_TURNS: 120 },
        schemas: { finalVerdict },
        isNoMutationDispatchFailure: () => false,
        invalidateAllBeadsCache: () => {},
        withGitSync: async (member, pushCode, invoke) => invoke(),
        withDispatchWatchdog: async (inFlight) => inFlight,
        steps: { 'kb-apply': async () => ({}) },
    };
    const state = {
        phase: () => {}, log: (line) => logs.push(String(line)),
        command: async (member, cmd) => { commands.push(String(cmd)); return { ok: true, output: '' }; },
        dispatchCtx, args: {},
        validated: { baseBranch: 'main', branch: 'feat/thing', goal: 'P1' },
        targetIssues: ['BD-1'], backlogMember: 'backlog-member', finalCycleLabel: 3, sprintState: {},
        gitSync: { syncBeadsBefore: async () => {}, pushBeadsAfter: async () => {} },
        deployFailures: [], integFailures: [], rejectedNewTasks: [], verifyEverIds: new Set(),
        redBuildIntegSkip: null,
        bdListScoped: async () => [], decomposedParentIds: async () => new Set(), goalMax: 2,
        NOT_DONE_STATUSES: 'open,in_progress',
        kbPriming: { knowledgeOf: () => undefined }, kbInjection: null, kbSprintContext: {}, kbWork,
        getMemberForRole: () => 'reviewer-member',
        childIdAllocator: null, sprintMutexId: 'sprint-1', resolveSettleShell: async () => undefined,
        computeChildFloor: async () => 0, createChildBeadWithAllocatedId: createChild,
        sanitizePrText: (s) => String(s || ''),
        reviewMergeBaseFor: async () => 'abcdef0123456789abcdef0123456789abcdef01',
    };
    return { state, logs };
}

const task = (title) => ({ title, description: `Details for ${title}.`, priority: 'P2' });

describe('Final Review names unfiled findings in the verdict notes', () => {
    test('a refused create is named; a filed finding is not', async () => {
        const llm = {
            verdict: 'PASS', notes: 'Fine.', reopenIds: [],
            newTasks: [task('Filed finding'), task('Refused finding')],
            merge_assessment: { ...FULL },
        };
        const { state } = harness(llm, async ({ title }) => {
            if (title === 'Refused finding') throw new Error('prefix mismatch');
            return { childId: 'BD-1.1' };
        });
        const { finalVerdictResult } = await runFinalReviewPhase(state);
        const notes = finalVerdictResult.notes;
        assert.ok(notes.startsWith('Fine.'), notes);
        assert.match(notes, /1 of 2 follow-up finding\(s\) could not be filed as beads/);
        assert.ok(notes.includes('"Refused finding"'), notes);
        assert.ok(!notes.includes('"Filed finding"'), notes);
        assert.ok(notes.includes('BD-1'), notes);
    });

    test('every finding filed -> notes unchanged', async () => {
        const llm = {
            verdict: 'PASS', notes: 'Fine.', reopenIds: [],
            newTasks: [task('Filed finding')], merge_assessment: { ...FULL },
        };
        const { state } = harness(llm, async () => ({ childId: 'BD-1.1' }));
        const { finalVerdictResult } = await runFinalReviewPhase(state);
        assert.equal(finalVerdictResult.notes, 'Fine.');
    });
});
