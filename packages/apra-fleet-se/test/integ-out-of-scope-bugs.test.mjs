import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIntegTestPhase, applyVerifyGapAccounting } from '../fleet-sprint/phases/integ-test.mjs';
import { createRecordingCtx } from './helpers/dispatch-role-harness.mjs';

// An out-of-scope bug the integration runner comes across is filed and
// reported, but it neither fails the run nor counts as a failed verification
// of a verify-set bead -- even when the runner lists it in bugsFiled and filed
// it under that bead.

const EPIC = { id: 'x-1', status: 'open', issue_type: 'epic', dependencies: [] };
const CHILD = { id: 'x-1.1', status: 'closed', issue_type: 'task', parent: 'x-1', dependencies: [{ depends_on_id: 'x-1', type: 'parent-child' }] };

async function runPhase(report) {
    const { ctx } = createRecordingCtx({ responses: [{ featuresClosed: 0, issuesCreated: 0, summary: 's', ...report }] });
    const logs = [];
    const integFailures = [];
    const out = await runIntegTestPhase({
        phase: () => {}, log: (m) => logs.push(m), dispatchCtx: ctx, cycle: 1, targetIssues: ['x-1'],
        sprintSelfIdLine: 'Sprint id: s', budget: null, integFailures, verifyEverIds: new Set(),
        verifySetForIntegTest: [], integTestRunnerDispatchCount: 0, integTestRunnerSpend: 0,
        getMemberForRole: () => 'm', ensureUnattendedAuto: async () => {}, ensureDeployPermissions: async () => {},
        bdListScoped: async () => [], fetchAllBeadsShared: async () => [EPIC, CHILD], updateDashboard: async () => {},
    });
    const { gapParentIds } = await applyVerifyGapAccounting({
        log: () => {}, command: async () => JSON.stringify([{ parent: 'x-1' }]), cycle: 1, backlogMember: 'm',
        bugsFiled: out.integVerifyOutcome.bugsFiled, verifySetIds: out.integVerifyOutcome.dispatchedIds,
        verifyGapCounts: new Map(), integFailures, parseBdJson: JSON.parse, VERIFY_GAP_LIMIT: 2,
    });
    return { out, logs, integFailures, gapParentIds };
}

test('an out-of-scope bug leaves the run passed and does not bounce a verify-set bead', async () => {
    const { out, logs, integFailures, gapParentIds } = await runPhase({
        passed: true, bugsFiled: ['x-9'],
        observedFailures: [{ test: 'other.test', cause: 'unrelated', beadId: 'x-9' }],
    });
    assert.deepEqual(out.integVerifyOutcome.dispatchedIds, ['x-1'], 'sanity: x-1 is verify-routed');
    assert.deepEqual(gapParentIds, []);
    assert.deepEqual(integFailures, []);
    assert.ok(logs.some((l) => l.includes('out-of-scope failure(s) observed') && l.includes('x-9')), 'the bug is still reported');
});

test('control: a gap bug on the verify-set bead still bounces it, next to an out-of-scope one', async () => {
    const { integFailures, gapParentIds, out } = await runPhase({
        passed: false, bugsFiled: ['x-8', 'x-9'],
        observedFailures: [{ test: 'other.test', cause: 'unrelated', beadId: 'x-9' }],
    });
    assert.deepEqual(out.integVerifyOutcome.bugsFiled, ['x-8']);
    assert.deepEqual(gapParentIds, ['x-1']);
    assert.equal(integFailures.length, 1);
});
