// The codes the engine records in the run state for readers of a run: the
// final verdict it ended with (and which of its gates failed a sprint the
// reviewer passed), and why the publish step opened no pull request. Both are
// records only: the phases return what they returned without them.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDispatchError } from '@apralabs/apra-fleet-workflow';
import { runFinalReviewPhase } from '../fleet-sprint/phases/final-review.mjs';
import { runPublishPrPhase } from '../fleet-sprint/phases/publish-pr.mjs';

function finalReview({ reviewer = { verdict: 'PASS', notes: 'Reviewer notes.' }, openAtGoal = [], fail = false, lastDeployFailure = null } = {}) {
    const records = [];
    const noop = async () => ({ ok: true, output: '' });
    const state = {
        phase: () => {}, log: () => {}, command: noop, args: {},
        publishState: (ns, data) => records.push([ns, data]),
        dispatchCtx: {
            agent: async () => { if (fail) { throw new AgentDispatchError('no answer'); } return { ...reviewer }; },
            log: () => {}, getMemberForRole: () => 'rev', memberSessionGuard: { killIfAlive: async () => {} },
            onLlmAuthFailure: async () => ({ healed: false }), onUsageLimit: async () => {}, fixedRoleTier: () => undefined,
            budgets: { DISPATCH_INACTIVITY_TIMEOUT_S: 60, DISPATCH_TIMEOUT_S: 600, FINAL_REVIEW_MAX_TURNS: 120 },
            schemas: { finalVerdict: { type: 'object' } }, isNoMutationDispatchFailure: () => false, invalidateAllBeadsCache: () => {},
            withGitSync: async (m, p, invoke) => invoke(), withDispatchWatchdog: async (p) => p, steps: { 'kb-apply': async () => ({}) },
        },
        validated: { baseBranch: 'main', branch: 'feat/thing', goal: 'P1' }, targetIssues: ['BD-1'], backlogMember: 'backlog',
        finalCycleLabel: 1, sprintState: {}, gitSync: { syncBeadsBefore: async () => {}, pushBeadsAfter: async () => {} },
        deployFailures: [], lastDeployFailure, integFailures: [], rejectedNewTasks: [], verifyEverIds: new Set(),
        bdListScoped: async (q) => (q.includes('--status=closed') ? [] : openAtGoal), decomposedParentIds: async () => new Set(),
        goalMax: 2, NOT_DONE_STATUSES: 'open,in_progress', kbPriming: { knowledgeOf: () => undefined }, kbInjection: null, kbSprintContext: {},
        kbWork: { promotionCandidates: async () => [], demotionCandidates: async () => [], commitRound: async () => ({}), warnPending: () => {}, seal: () => {} },
        getMemberForRole: () => 'rev', childIdAllocator: null, sprintMutexId: 's1', resolveSettleShell: async () => undefined,
        computeChildFloor: async () => 0, createChildBeadWithAllocatedId: async () => ({}), sanitizePrText: (s) => String(s || ''),
        reviewMergeBaseFor: async () => 'abcdef0123456789abcdef0123456789abcdef01',
    };
    return { state, records };
}

const only = (records) => {
    assert.equal(records.length, 1);
    const [ns, { at, ...data }] = records[0];
    assert.equal(ns, 'finalReview');
    assert.ok(Number.isFinite(Date.parse(at)));
    return data;
};

describe('final verdict record', () => {
    test('the reviewer passes and no gate objects', async () => {
        const { state, records } = finalReview();
        await runFinalReviewPhase(state);
        assert.deepEqual(only(records), { verdict: 'PASS' });
    });
    test('a gate fails a sprint the reviewer passed: its code, no text', async () => {
        const { state, records } = finalReview({ openAtGoal: [{ id: 'OPEN-1' }] });
        await runFinalReviewPhase(state);
        assert.deepEqual(only(records), { verdict: 'FAIL', forcedBy: 'open-work' });
    });
    test('a failed last deployment fails a sprint the reviewer passed: its code', async () => {
        const { state, records } = finalReview({ lastDeployFailure: { cycle: 1, notes: 'x' } });
        await runFinalReviewPhase(state);
        assert.deepEqual(only(records), { verdict: 'FAIL', forcedBy: 'deploy' });
    });
    test('a reviewer FAIL is not called forced', async () => {
        const { state, records } = finalReview({ reviewer: { verdict: 'FAIL', notes: 'n' }, openAtGoal: [{ id: 'OPEN-1' }] });
        await runFinalReviewPhase(state);
        assert.deepEqual(only(records), { verdict: 'FAIL' });
    });
    test('no answer of the reviewer: made by the engine', async () => {
        const { state, records } = finalReview({ fail: true });
        await runFinalReviewPhase(state);
        assert.deepEqual(only(records), { verdict: 'FAIL', made: 'engine' });
    });
    test('a record that can not be written changes nothing', async () => {
        const { state } = finalReview();
        state.publishState = () => { throw new Error('disk full'); };
        const out = await runFinalReviewPhase(state);
        assert.equal(out.finalVerdictResult.verdict, 'PASS');
    });
});

function publish({ originUrl = 'https://github.com/o/r.git', pushFails = false, publishState } = {}) {
    const records = [];
    const state = {
        phase: () => {}, log: () => {},
        command: async (c) => (c === 'git remote get-url origin' ? { ok: originUrl !== null, output: originUrl ?? '', error: 'x' } : { ok: true, output: '' }),
        publishState: publishState ?? ((ns, data) => records.push([ns, data])),
        args: {}, validated: { branch: 'feat/thing', baseBranch: 'main', goal: 'P1' }, targetIssues: ['BD-1'], backlogMember: 'backlog',
        finalCycleLabel: 1, getMemberForRole: () => 'm',
        gitSync: { pushGitAfter: async () => { if (pushFails) throw new Error('rejected'); }, syncBeadsAfter: async () => {} },
        finalVerdictResult: { verdict: 'PASS', notes: 'n' }, flushBeadsSync: () => ({ published: true, degradations: [] }),
    };
    return { state, records };
}

describe('skipped pull request record', () => {
    for (const [name, opts, code, pushed] of [
        ['a host without pull requests', { originUrl: 'file:///srv/repo.git' }, 'host', true],
        ['a remote that can not be read', { originUrl: null }, 'remote', true],
        ['a branch that could not be pushed', { pushFails: true }, 'push', false],
        ['no service to open one', {}, 'no-service', true],
    ]) {
        test(name, async () => {
            const { state, records } = publish(opts);
            const out = await runPublishPrPhase(state);
            assert.deepEqual(records, [['publishPr', { skipped: code }]]);
            assert.deepEqual(out, { pushed });
        });
    }
    test('a record that can not be written changes nothing', async () => {
        const { state } = publish({ publishState: () => { throw new Error('disk full'); } });
        assert.deepEqual(await runPublishPrPhase(state), { pushed: true });
    });
});
