// An answer recorded while the run is RUNNING (other beads still being worked,
// so the run never parks) is applied at the start of the next Develop round of
// the SAME cycle, not only at the next cycle: the released bead is dispatched
// and closed in the cycle that raised the decision, with no extra cycle.
//
// maxCycles is 1. A chain OTHER -> OTHER2 -> OTHER3 keeps exactly one other
// bead ready in every round, so nothing parks the run and the answer can only
// reach the bead through a mid-cycle apply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import { allPendingDecisions, answerPendingDecision } from '../fleet-sprint/decision-wait.mjs';
import {
    invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures,
} from '../fleet-sprint/dolt-sync.mjs';

const resetSyncMemo = () => { invalidateSyncRemoteCache(); clearLastSyncedTip(); clearTipProbeFailures(); };
const assignedIds = (opts) => {
    const m = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
};
const approve = async () => ({ content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'ok', reopenIds: [], newTasks: [] }) }] });
const DECIDE = 'Task: decide the cookie handling';
const OTHER = 'Task: step one';
const OTHER2 = 'Task: step two';
const OTHER3 = 'Task: step three';

test('mock sprint: an answer recorded while other beads run is applied at the next develop round of the same cycle', async () => {
    resetSyncMemo();
    await withScenarioMarkers('decision answer applied at next develop round', async () => {
        let recorded = false;
        let answerError = null;
        const scenario = await runDevelopLoopScenario('dnextround', {
            members: ['local'],
            taskSpecs: [DECIDE, OTHER, OTHER2, OTHER3].map((title) => ({ title })),
            maxCycles: 1,
            beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
                const id = (title) => tasks.find((x) => x.title === title).id;
                await rc(`bd update ${id(DECIDE)} --set-metadata streak=lane-d --set-metadata streakOrder=1`, td);
                await rc(`bd update ${id(OTHER)} --set-metadata streak=lane-o --set-metadata streakOrder=1`, td);
                await rc(`bd update ${id(OTHER2)} --set-metadata streak=lane-p --set-metadata streakOrder=1`, td);
                await rc(`bd update ${id(OTHER3)} --set-metadata streak=lane-q --set-metadata streakOrder=1`, td);
                await rc(`bd dep add ${id(OTHER2)} ${id(OTHER)}`, td);
                await rc(`bd dep add ${id(OTHER3)} ${id(OTHER2)}`, td);
            },
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                const list = JSON.parse((await rc('bd list --json', td)).stdout || '[]');
                const decide = list.find((b) => b.title === DECIDE);
                if (decide && ids.includes(decide.id)) {
                    const shown = JSON.parse((await rc(`bd show ${decide.id} --json`, td)).stdout || '[]');
                    const notes = (Array.isArray(shown) ? shown[0] : shown).notes || '';
                    if (!notes.includes('OPERATOR DECISION')) {
                        return { content: [{ text: JSON.stringify({ status: 'NEEDS-DECISION', closedIds: [], notes: 'choose', decision: {
                            beadId: decide.id, question: 'Q?', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], recommendation: 'a' } }) }] };
                    }
                } else if (!recorded) {
                    // Another bead is running and the run is not parked: answer now.
                    const pending = allPendingDecisions();
                    if (pending.length > 0) {
                        recorded = true;
                        try { await answerPendingDecision(pending[0].decisionId, 'a: go'); } catch (err) { answerError = err; }
                    }
                }
                for (const x of ids) await rc(`bd close ${x}`, td);
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Done.' }) }] };
            },
            reviewerHandler: approve,
        });
        assert.equal(answerError, null, `answering failed: ${answerError && answerError.message}`);
        assert.ok(recorded, 'the answer was recorded while the run was running');
        const x = scenario.tasks.find((t) => t.title === DECIDE).id;
        const doerOnDecide = scenario.dispatched.filter((d) => d.agent === 'doer' && assignedIds(d).includes(x));
        assert.equal(doerOnDecide.length, 2, 'the released bead was dispatched again after the answer');
        assert.equal(scenario.finalBeadsById.get(x).status, 'closed', 'the released bead was worked and closed');
        assert.equal(scenario.logs.filter((l) => l.includes('granting one extra cycle')).length, 0,
            'applied within the cycle that raised the decision, not through an extra cycle');
        assert.ok(!scenario.logs.some((l) => /too late/.test(l)), 'nothing reported as too late');
        // Each 'Develop C<c> R<r> streak outcomes' line ends that round: the
        // answer must be applied after round 1 ends and before round 2 ends,
        // and round 2 must work the released bead -- all in cycle 1.
        const logDump = () => JSON.stringify(scenario.logs.slice(-30));
        const applied = scenario.logs.findIndex((l) => l.includes('answered via recordDecisionAnswer'));
        const r1End = scenario.logs.findIndex((l) => l.startsWith('Develop C1 R1 streak outcomes'));
        const r2End = scenario.logs.findIndex((l) => l.startsWith('Develop C1 R2 streak outcomes'));
        assert.ok(applied >= 0, 'the recorded answer was applied');
        assert.ok(r1End >= 0 && r2End >= 0, `cycle 1 ran at least two develop rounds: ${logDump()}`);
        assert.ok(r1End < applied && applied < r2End, `applied at the start of develop round 2 of cycle 1: ${logDump()}`);
        assert.ok(scenario.logs[r2End].includes(`["${x}"],"outcome":"success"`), `round 2 of cycle 1 worked the released bead: ${scenario.logs[r2End]}`);
        assert.ok(!scenario.logs.some((l) => /Develop C2 /.test(l)), `no second cycle ran: ${logDump()}`);
    });
});
