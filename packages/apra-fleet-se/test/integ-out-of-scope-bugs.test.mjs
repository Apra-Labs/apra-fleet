import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIntegTestPhase, applyVerifyGapAccounting } from '../fleet-sprint/phases/integ-test.mjs';
import { createRecordingCtx } from './helpers/dispatch-role-harness.mjs';

// An out-of-scope bug the integration runner comes across is filed and
// reported, but neither fails the run nor counts as a failed verification of a
// verify-set bead. A real gap always counts, however the runner lists it: the
// bead graph (or the runner's own verifySetLeftOpen reason) decides.

const EPIC = { id: 'x-1', status: 'open', issue_type: 'epic', dependencies: [] };
const CHILD = { id: 'x-1.1', status: 'closed', issue_type: 'task', parent: 'x-1', dependencies: [{ depends_on_id: 'x-1', type: 'parent-child' }] };
const observed = (beadId) => ({ test: 'other.test', cause: 'unrelated', beadId });

async function runPhase(report, { parents = {}, targetIssues = ['x-1'], features = [] } = {}) {
    const { ctx, rec } = createRecordingCtx({ responses: [{ featuresClosed: 0, issuesCreated: 0, summary: 's', bugsFiled: [], ...report }] });
    const logs = [];
    const integFailures = [];
    const out = await runIntegTestPhase({
        phase: () => {}, log: (m) => logs.push(m), dispatchCtx: ctx, cycle: 1, targetIssues,
        sprintSelfIdLine: 'Sprint id: s', budget: null, integFailures, verifyEverIds: new Set(),
        verifySetForIntegTest: [], integTestRunnerDispatchCount: 0, integTestRunnerSpend: 0,
        getMemberForRole: () => 'm', ensureUnattendedAuto: async () => {}, ensureDeployPermissions: async () => {},
        bdListScoped: async () => features, fetchAllBeadsShared: async () => [EPIC, CHILD, ...features], updateDashboard: async () => {},
    });
    const { gapParentIds } = await applyVerifyGapAccounting({
        log: () => {}, command: async (cmd) => JSON.stringify([{ parent: parents[cmd.split(' ')[2]] }]), cycle: 1, backlogMember: 'm',
        bugsFiled: out.integVerifyOutcome.bugsFiled, namedGaps: out.integVerifyOutcome.namedGaps, verifySetIds: out.integVerifyOutcome.dispatchedIds,
        verifyGapCounts: new Map(), integFailures, parseBdJson: JSON.parse, VERIFY_GAP_LIMIT: 2,
    });
    return { out, logs, integFailures, gapParentIds, prompt: rec.dispatches[0].prompt };
}

test('an out-of-scope bug leaves the run passed and does not bounce a verify-set bead, even when listed in bugsFiled', async () => {
    const { out, logs, integFailures, gapParentIds } = await runPhase(
        { passed: true, bugsFiled: ['x-9'], observedFailures: [observed('x-9')] },
        { parents: { 'x-9': 'other-1' } },
    );
    assert.deepEqual(out.integVerifyOutcome.dispatchedIds, ['x-1'], 'sanity: x-1 is verify-routed');
    assert.deepEqual(gapParentIds, []);
    assert.deepEqual(integFailures, []);
    assert.ok(logs.some((l) => l.includes('out-of-scope failure(s) observed') && l.includes('x-9')), 'the bug is still reported');
});

test('a gap bug under the verify-set bead counts even when it is also listed in observedFailures', async () => {
    const { gapParentIds } = await runPhase(
        { passed: false, bugsFiled: ['x-8'], observedFailures: [observed('x-8')] },
        { parents: { 'x-8': 'x-1' } },
    );
    assert.deepEqual(gapParentIds, ['x-1']);
});

test('a gap bug the runner filed and names in verifySetLeftOpen counts for that bead, wherever it was parented', async () => {
    const leftOpen = [{ id: 'x-1', reason: 'gap bug x-8.2 filed.' }];
    const listed = await runPhase({ passed: false, bugsFiled: ['x-8.2'], verifySetLeftOpen: leftOpen }, { parents: { 'x-8.2': 'other-1' } });
    assert.deepEqual(listed.gapParentIds, ['x-1']);
    const longerId = await runPhase({ passed: false, bugsFiled: ['x-8'], verifySetLeftOpen: leftOpen }, { parents: { 'x-8': 'other-1' } });
    assert.deepEqual(longerId.gapParentIds, [], 'x-8 is not x-8.2');
});

test('an out-of-scope bug only mentioned in observedFailures never counts as a gap, even when the left-open reason names it', async () => {
    const leftOpen = [{ id: 'x-1', reason: 'inconclusive: could not test, x-43 breaks the environment' }];
    const { out, gapParentIds } = await runPhase(
        { passed: true, observedFailures: [observed('x-43')], verifySetLeftOpen: leftOpen },
        { parents: { 'x-43': 'other-1' } },
    );
    assert.deepEqual(gapParentIds, [], 'the verify bead is neither bounced nor deferred');
    assert.deepEqual(out.integVerifyOutcome.bugsFiled, [], 'nothing is counted as a gap bug');
});

test('the prompt never tells the runner to file ordinary bugs under a verify-set bead', async () => {
    const feature = { id: 'y-1.1', status: 'open', issue_type: 'feature', parent: 'y-1', dependencies: [{ depends_on_id: 'y-1', type: 'parent-child' }] };
    const other = { id: 'y-1', status: 'open', issue_type: 'epic', dependencies: [] };

    const allVerified = (await runPhase({ passed: true })).prompt;
    assert.ok(!allVerified.includes('--parent x-1.'), allVerified);
    assert.ok(!allVerified.includes('NOT x-1'), 'the gap clause must not forbid the one right parent');
    assert.match(allVerified, /without a parent/);

    const second = (await runPhase({ passed: true }, { targetIssues: ['x-1', 'y-1'], features: [feature, other] })).prompt;
    assert.match(second, /filed under --parent y-1/);
    assert.ok(!second.includes('--parent x-1.'), second);
});
