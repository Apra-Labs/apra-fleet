// Plan skip when nothing needs planning (fleet-sprint/plan-skip.mjs), the
// in-cycle deploy retry rule (phases/deploy.mjs shouldRetryDeployInCycle) and
// the per-cycle record of the Final Review (fleet-sprint/cycle-ledger.mjs).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { planSkipDecision, decidePlanSkip } from '../fleet-sprint/plan-skip.mjs';
import { classifyVerifySet } from '../fleet-sprint/beads-scope.mjs';
import { shouldRetryDeployInCycle, repeatedDeployFailureEnd } from '../fleet-sprint/phases/deploy.mjs';
import {
    ledgerOf, recordPlan, recordReview, recordDeploy, recordTeardown, recordInteg, recordCommits,
    renderCycleLedger, parseGitLogLines, newCommits, LEDGER_MAX_COMMITS,
} from '../fleet-sprint/cycle-ledger.mjs';
import { buildFinalVerdictPrompt } from '../fleet-sprint/prompts.mjs';

const epic = { id: 'p-1', status: 'open', issue_type: 'epic' };
const task = (id, status, parent = 'p-1', extra = {}) => ({ id, status, parent, issue_type: 'task', ...extra });

describe('Plan skip', () => {
    test('skips when every open in-scope bead is verify-routed (root verify-routed, all tasks closed)', () => {
        const d = planSkipDecision({ allBeads: [epic, task('p-2', 'closed')], targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2 });
        assert.equal(d.skip, true);
        assert.match(d.reason, /verify-routed/);
    });

    test('skips for a parent whose only open children are verify-routed', () => {
        const feature = { id: 'p-2', status: 'open', parent: 'p-1', issue_type: 'feature' };
        const d = planSkipDecision({ allBeads: [epic, feature, task('p-3', 'closed', 'p-2')], targetIssues: ['p-1'], verifyIds: ['p-2'], cycle: 3 });
        assert.equal(d.skip, true);
    });

    test('does NOT skip when a new [integ] bug (or any plain open bead) is in scope', () => {
        const bug = { id: 'p-9', status: 'open', parent: 'p-1', issue_type: 'bug', title: '[integ] port clash' };
        const d = planSkipDecision({ allBeads: [epic, task('p-2', 'closed'), bug], targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2 });
        assert.equal(d.skip, false);
        assert.deepEqual(d.needsPlanIds.includes('p-9'), true);
    });

    test('does NOT skip with nothing verify-routed, pending rejected newTasks, an answered decision, or cycle 1 with requirements', () => {
        const beads = [epic, task('p-2', 'closed')];
        assert.equal(planSkipDecision({ allBeads: beads, targetIssues: ['p-1'], verifyIds: [], cycle: 2 }).skip, false);
        assert.equal(planSkipDecision({ allBeads: beads, targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2, pendingRejectedNewTasks: [{ title: 'x' }] }).skip, false);
        assert.equal(planSkipDecision({ allBeads: beads, targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2, reworkLiftIds: ['p-1'] }).skip, false);
        assert.equal(planSkipDecision({ allBeads: beads, targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 1, requirementsContent: 'R1: do it' }).skip, false);
        assert.equal(planSkipDecision({ allBeads: beads, targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 1 }).skip, true);
    });

    test('does NOT skip for an open gap bug under a verify-routed parent', () => {
        const bug = { id: 'p-1.1', status: 'open', parent: 'p-1', issue_type: 'bug' };
        const d = planSkipDecision({ allBeads: [epic, task('p-2', 'closed'), bug], targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2 });
        assert.equal(d.skip, false);
    });

    test('does NOT skip when the last Integration Test filed bugs, even if the snapshot predates them', () => {
        const d = planSkipDecision({ allBeads: [epic, task('p-2', 'closed')], targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2, filedLastCycleIds: ['p-1.1'] });
        assert.equal(d.skip, false);
        assert.deepEqual(d.needsPlanIds, ['p-1.1']);
    });

    test('a skip is confirmed on a fresh read: a bead filed after the cached snapshot keeps Plan', async () => {
        const stale = [epic, task('p-2', 'closed')];
        const fresh = [...stale, { id: 'p-1.1', status: 'open', parent: 'p-1', issue_type: 'task' }];
        let reads = 0;
        const d = await decidePlanSkip({ snapshot: stale, refetch: async () => { reads++; return fresh; }, targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2 });
        assert.equal(reads, 1);
        assert.equal(d.skip, false);
        // Fresh read agrees: skip. Keeping Plan needs no read at all.
        assert.equal((await decidePlanSkip({ snapshot: stale, refetch: async () => stale, targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2 })).skip, true);
        reads = 0;
        await decidePlanSkip({ snapshot: fresh, refetch: async () => { reads++; return fresh; }, targetIssues: ['p-1'], verifyIds: ['p-1'], cycle: 2 });
        assert.equal(reads, 0);
    });

    test('a deferred bead of its own neither blocks nor forces planning; a parent with a deferred child keeps Plan', () => {
        const decide = (allBeads, targetIssues) => planSkipDecision({ allBeads, targetIssues, verifyIds: classifyVerifySet(allBeads, targetIssues).verifyIds, cycle: 2 });
        const other = { id: 'q-1', status: 'deferred', issue_type: 'task' };
        assert.equal(decide([epic, task('p-2', 'closed'), other], ['p-1', 'q-1']).skip, true);
        assert.equal(decide([epic, task('p-2', 'closed'), task('p-3', 'deferred')], ['p-1']).skip, false);
        // Also next to a parent that is verify-routed.
        const second = [{ id: 'r-1', status: 'open', issue_type: 'feature' }, { id: 'r-2', status: 'closed', parent: 'r-1', issue_type: 'task' }];
        assert.deepEqual(decide([epic, task('p-2', 'closed'), task('p-3', 'deferred'), ...second], ['p-1', 'r-1']).needsPlanIds, ['p-1']);
    });
});

describe('in-cycle deploy retry rule', () => {
    const base = { deployedThisCycle: false, nothingLeftToDevelop: true, deploySetAside: null, teardownRunnable: true, stopped: false };
    test('retries a failed deploy with nothing left to develop and a runnable teardown', () => {
        assert.equal(shouldRetryDeployInCycle(base), true);
    });
    test('never without a runnable teardown (a target without one behaves as before)', () => {
        assert.equal(shouldRetryDeployInCycle({ ...base, teardownRunnable: false }), false);
    });
    test('never when the deploy passed, work is left, it is set aside, or the sprint is stopping', () => {
        assert.equal(shouldRetryDeployInCycle({ ...base, deployedThisCycle: true }), false);
        assert.equal(shouldRetryDeployInCycle({ ...base, nothingLeftToDevelop: false }), false);
        assert.equal(shouldRetryDeployInCycle({ ...base, deploySetAside: { reason: 'permissions' } }), false);
        assert.equal(shouldRetryDeployInCycle({ ...base, stopped: true }), false);
    });
});

describe('end rule: a deploy that failed twice in one cycle with nothing left to develop', () => {
    const failure = { cycle: 2, notes: 'port 3001 in use' };
    test('ends the sprint and names the deploy failure', () => {
        const end = repeatedDeployFailureEnd({ deployRetriedThisCycle: true, lastDeployFailure: failure, nothingLeftToDevelop: true });
        assert.match(end.reason, /failed twice in cycle 2/);
        assert.match(end.reason, /Deploy FAILED in the last cycle \(C2\)/);
        assert.match(end.reason, /port 3001 in use/);
    });
    test('does not fire without a retry, when the retry passed, or with work left', () => {
        assert.equal(repeatedDeployFailureEnd({ deployRetriedThisCycle: false, lastDeployFailure: failure, nothingLeftToDevelop: true }), null);
        assert.equal(repeatedDeployFailureEnd({ deployRetriedThisCycle: true, lastDeployFailure: null, nothingLeftToDevelop: true }), null);
        assert.equal(repeatedDeployFailureEnd({ deployRetriedThisCycle: true, lastDeployFailure: failure, nothingLeftToDevelop: false }), null);
        // The ready set was empty, but open work at goal outside the verify set remains.
        assert.equal(repeatedDeployFailureEnd({ deployRetriedThisCycle: true, lastDeployFailure: failure, nothingLeftToDevelop: true, developableOpenIds: ['p-7'] }), null);
        assert.ok(repeatedDeployFailureEnd({ deployRetriedThisCycle: true, lastDeployFailure: failure, nothingLeftToDevelop: true, developableOpenIds: [] }));
        assert.equal(repeatedDeployFailureEnd({ deployRetriedThisCycle: true, lastDeployFailure: failure, nothingLeftToDevelop: true, unreported: true }), null, 'a retry without a report is an outage, not a failed deploy');
    });
});

describe('per-cycle record for the Final Review', () => {
    test('renders verdicts, deploy, teardown, integ and commits per cycle, role notes as claims', () => {
        const s = {};
        recordTeardown(s, 0, { when: 'sprint start', member: 'lin1', status: 'verified', foreignSprintId: 'sprint-old', message: 'Teardown passed on lin1.' });
        recordPlan(s, 1, 'plan review APPROVED after 1 round(s)');
        recordReview(s, 1, 'Review', { verdict: 'APPROVED' });
        recordDeploy(s, 1, { ok: false, notes: 'EADDRINUSE on port 3001, not started by this run' });
        recordTeardown(s, 1, { when: 'after the failed deploy', member: 'lin1', status: 'verified', message: 'Teardown passed on lin1.' });
        recordDeploy(s, 1, { ok: true });
        recordInteg(s, 1, { ran: true, ok: true });
        recordTeardown(s, 1, { when: 'after integration test', member: 'lin1', status: 'failed', message: 'Teardown FAILED on lin1: check printed running.' });
        recordCommits(s, 1, [{ sha: 'abc1234', subject: 'fix: the port' }]);
        recordPlan(s, 2, 'skipped (nothing to plan)');
        recordCommits(s, 2, null);
        const text = renderCycleLedger(ledgerOf(s));
        assert.match(text, /Checked by the sprint engine itself: teardown results/);
        assert.match(text, /not checked by the engine: plan and review verdicts, deploy and integration test results/);
        assert.match(text, /integration test: passed/);
        assert.match(text, /an instance recorded by sprint sprint-old was found on lin1: teardown passed/);
        assert.match(text, /C1: plan: plan review APPROVED/);
        assert.match(text, /reviews: Review APPROVED/);
        assert.match(text, /deploy: #1 FAILED \(role claim: EADDRINUSE/);
        assert.match(text, /#2 ok/);
        assert.match(text, /teardown after integration test on lin1: failed/);
        assert.match(text, /commits \(author subjects\): abc1234 "fix: the port/);
        assert.match(text, /Commit subjects are author text/);
        assert.match(text, /C2: plan: skipped \(nothing to plan\) \| deploy: not run \| commits: not read/);
    });

    test('a failed deploy names an instance an earlier sprint left, found at sprint start', () => {
        const s = {};
        recordTeardown(s, 0, { when: 'sprint start', member: 'lin1', status: 'failed', foreignSprintId: 'sprint-old', message: 'Teardown FAILED on lin1.' });
        recordDeploy(s, 1, { ok: false, notes: 'EADDRINUSE on port 3001' });
        recordDeploy(s, 2, { ok: true });
        const text = renderCycleLedger(ledgerOf(s));
        assert.match(text, /C1: deploy: FAILED \(role claim: EADDRINUSE on port 3001\) \| while this deploy failed, an instance recorded by sprint sprint-old had been found on lin1 \(sprint start\): teardown failed/);
        assert.doesNotMatch(text.split('\n').find((l) => l.startsWith('- C2')), /instance recorded/);
    });

    test('a deploy without a report, or never started, is not called failed next to an earlier instance', () => {
        const s = {};
        recordTeardown(s, 0, { when: 'sprint start', member: 'lin1', status: 'verified', foreignSprintId: 'sprint-old', message: 'x' });
        recordDeploy(s, 1, { ok: false, unreported: true, notes: 'timeout' });
        recordDeploy(s, 2, { ok: false, blocked: true, notes: 'teardown before it' });
        assert.doesNotMatch(renderCycleLedger(ledgerOf(s)), /while this deploy failed/);
    });

    test('a review or deploy the role never answered is no verdict and no failed deploy', () => {
        const s = {};
        recordReview(s, 1, 'Review', { verdict: 'CHANGES_NEEDED', dispatchFailed: true });
        recordDeploy(s, 1, { ok: false, unreported: true, notes: 'timeout' });
        const text = renderCycleLedger(ledgerOf(s));
        assert.match(text, /reviews: Review did not run/);
        assert.match(text, /deploy: no result \(the deployer gave no report: timeout\)/);
        assert.doesNotMatch(text, /CHANGES_NEEDED|FAILED/);
    });

    test('a teardown is shown by its public message, never with command output', () => {
        const s = {};
        recordTeardown(s, 1, { when: 'before deploy', member: 'm', status: 'failed', message: 'printed: 10.1.2.3', publicMessage: 'check failed' });
        assert.match(renderCycleLedger(ledgerOf(s)), /check failed/);
        assert.doesNotMatch(renderCycleLedger(ledgerOf(s)), /10\.1\.2\.3/);
    });

    test('is bounded: commits per cycle are capped', () => {
        const s = {};
        recordCommits(s, 1, Array.from({ length: LEDGER_MAX_COMMITS + 5 }, (_, i) => ({ sha: `abcdef${i}`, subject: `c${i}` })));
        assert.match(renderCycleLedger(ledgerOf(s)), /\+5 more/);
    });

    test('git log lines are parsed and attributed to the first cycle that saw them', () => {
        const seen = new Set();
        const c1 = newCommits(parseGitLogLines('aaaaaaa\tone\nnot a commit line\n'), seen);
        const c2 = newCommits(parseGitLogLines('bbbbbbb\ttwo\naaaaaaa\tone\n'), seen);
        assert.deepEqual(c1.map((c) => c.sha), ['aaaaaaa']);
        assert.deepEqual(c2.map((c) => c.subject), ['two']);
    });

    test('the final verdict prompt carries the record; without one it is unchanged', () => {
        const args = {
            targetIssues: ['p-1'], branch: 'feat/x', baseBranch: 'main', mergeBaseSha: 'a'.repeat(40), goal: 'P1',
            cyclesRun: 1, closedCount: 1, openAtGoalCount: 0, deployFailures: [], integFailures: [],
        };
        const without = buildFinalVerdictPrompt(args);
        assert.equal(buildFinalVerdictPrompt({ ...args, cycleLedger: '' }), without);
        const withLedger = buildFinalVerdictPrompt({ ...args, cycleLedger: 'Per-cycle record (engine facts...):\n- C1: deploy: ok' });
        assert.ok(withLedger.includes('- C1: deploy: ok'));
    });
});

test('final review: a cycle whose deploy retry also failed counts as one failed cycle, two attempts', () => {
    const text = buildFinalVerdictPrompt({
        targetIssues: ['x-1'], branch: 'b', baseBranch: 'main', mergeBaseSha: 'a'.repeat(40), goal: 'P1', cyclesRun: 1, closedCount: 1, openAtGoalCount: 0,
        deployFailures: [{ cycle: 1, notes: 'first' }, { cycle: 1, notes: 'retry' }], integFailures: [],
    });
    assert.match(text, /Deploy phase FAILED in 1 cycle\(s\) \(2 attempt\(s\)\)/);
});

test('per-cycle record: a skipped or inconclusive integration test and a deploy that was not dispatched are named, not shown as "not run"/FAILED', () => {
    const state = {};
    recordDeploy(state, 1, { ok: false, blocked: true, notes: 'set aside for the run: permissions' });
    recordInteg(state, 1, { ran: false, notes: 'skipped: no successful deploy this cycle' });
    recordDeploy(state, 2, { ok: true });
    recordInteg(state, 2, { ran: true, ok: false, inconclusive: true, notes: 'runner dispatch failed' });
    const text = renderCycleLedger(ledgerOf(state));
    assert.match(text, /C1: .*deploy: not started \(set aside for the run: permissions\)/);
    assert.match(text, /C1: .*integration test: not run \(skipped: no successful deploy this cycle\)/);
    assert.match(text, /C2: .*integration test: INCONCLUSIVE \(no verdict: runner dispatch failed\)/);
    assert.doesNotMatch(text, /C2: .*FAILED/);
});
