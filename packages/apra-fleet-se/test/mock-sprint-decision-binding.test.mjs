// =============================================================================
// Operator decisions end to end (decision-binding.mjs):
//
//   Sprint A -- a one-task trial epic. The doer asks one product question; the
//   operator answers it once. The answer reaches the doer's re-dispatch as a
//   binding block; the reviewer then re-asks the same question and it is
//   returned to it (no second decision, no second pause). The answer changes
//   the acceptance after the work was done and the epic is verify-routed: the
//   next plan is told to plan the rework (the verify-route exclusion is lifted
//   for that bead), plans it without asking the operator how to route it, and
//   the epic is verified only once the rework is closed.
//
//   Sprint B -- two sibling tasks raise the same question; the second one,
//   seeing the first pending in its prompt, returns it with sameAs. It is
//   merged into the pending decision: one decision bead, one pause, and one
//   answer releases both tasks.
// =============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import { activeDecisionWaits, PAUSED_AWAITING_DECISION } from '../fleet-sprint/decision-wait.mjs';
import {
    invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures,
} from '../fleet-sprint/dolt-sync.mjs';

const check = (cond, msg) => assert.ok(cond, msg);
const resetSyncMemo = () => { invalidateSyncRemoteCache(); clearLastSyncedTip(); clearTipProbeFailures(); };
const assignedIds = (opts) => {
    const m = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
};
const verifyIdsOf = (prompt) => {
    const m = prompt.match(/verification-closure:\s*([^.]+)\./);
    return m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const approve = async () => report({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] });
const pass = async () => report({ verdict: 'PASS', notes: 'Final review passed.' });
const listBeads = async (rc, td) => JSON.parse((await rc('bd list --all --json', td)).stdout || '[]');
const notesOf = async (rc, td, id) => {
    const shown = JSON.parse((await rc(`bd show ${id} --json`, td)).stdout || '[]');
    return (Array.isArray(shown) ? shown[0] : shown).notes || '';
};

const QUESTION = 'The acceptance says the export format is undecided and reserved for the operator. Should the export write CSV or JSON?';
const OPTIONS = [
    { id: 'a', text: 'CSV, one row per record.' },
    { id: 'b', text: 'JSON, one object per record.' },
];
const decisionFor = (beadId, extra = {}) => ({
    beadId, question: QUESTION, options: OPTIONS, recommendation: 'a, it matches the existing import.', category: 'product', ...extra,
});

// Answers the first decision pause with `answer` through the dashboard route;
// a second pause stops the run so a regression fails fast instead of hanging.
function answerOnce(seen, answer) {
    return async (workflow) => {
        workflow.on('state', (e) => { if (e.namespace === 'decisions') seen.states.push(e.data); });
        workflow.on('pause:requested', (e) => {
            if (e.source !== 'needs_decision') return;
            seen.pauses += 1;
            if (seen.pauses > 1) { workflow.requestStop('test: a second decision pause'); return; }
            const data = seen.states.filter((d) => d.state === PAUSED_AWAITING_DECISION).pop();
            seen.pendingAtPause = data.pending;
            (async () => {
                await new Promise((r) => setImmediate(r));
                const id = data.pending[0].decisionId;
                const live = activeDecisionWaits().find((w) => w.pending().some((d) => d.decisionId === id));
                await live.recordDecisionAnswer(id, answer);
                seen.answered = true;
            })().catch((err) => { seen.answerError = err; });
        });
    };
}

const TASK = 'Task: write the export';
const REWORK = 'Task: rework the export to match the operator answer';
const ANSWER_A = 'a -- CSV; the delivered JSON export must be redone';

test('mock sprint A: one decision answered once is binding, a reviewer re-ask is returned, and the rework on the verify-routed epic is planned without a routing decision', { timeout: 300_000 }, async () => {
    resetSyncMemo();
    await withScenarioMarkers('decision binding sprint A', async () => {
        const seen = {
            states: [], pauses: 0, answered: false, reasked: false, reaskPrompt: null,
            doerAfterAnswer: null, plannerPrompts: [], integOnEpic: [],
        };
        const scenario = await runDevelopLoopScenario('dbind-a', {
            members: ['local'],
            taskSpecs: [{ title: TASK, priority: 'P1' }],
            withRunbooks: true,
            maxCycles: 3,
            onWorkflow: answerOnce(seen, ANSWER_A),
            plannerHandler: async ({ opts, runCmd: rc, tempDir: td, epicBead }) => {
                seen.plannerPrompts.push(opts.prompt);
                const list = await listBeads(rc, td);
                const taskIds = list.filter((b) => b.title === TASK || b.title === REWORK).map((b) => b.id);
                if (opts.prompt.includes('OPERATOR DECISION REWORK') && !list.some((b) => b.title === REWORK)) {
                    const out = await rc(`bd create -t task "${REWORK}" -d "Redo the export as CSV per the operator answer." -p P1 --parent ${epicBead.id} --metadata "{\\"model\\": \\"standard-tier\\"}" --silent`, td);
                    taskIds.push(String(out.stdout || '').trim());
                }
                return { content: [{ text: `Plan.\n\n\`\`\`json\n${JSON.stringify({ status: 'OK', notes: 'Plan ready.', featureIds: [], taskIds }, null, 2)}\n\`\`\`\n` }] };
            },
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                const list = await listBeads(rc, td);
                const task = list.find((b) => b.title === TASK);
                if (task && ids.includes(task.id)) {
                    if (!(await notesOf(rc, td, task.id)).includes('OPERATOR DECISION')) {
                        return report({ status: 'NEEDS-DECISION', closedIds: [], notes: 'The export format is reserved for the operator.', decision: decisionFor(task.id) });
                    }
                    seen.doerAfterAnswer = opts.prompt;
                }
                for (const x of ids) await rc(`bd close ${x}`, td);
                return report({ status: 'VERIFY', closedIds: ids, notes: 'Done.' });
            },
            reviewerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const task = (await listBeads(rc, td)).find((b) => b.title === TASK);
                if (seen.answered && !seen.reasked && task && opts.prompt.includes(task.id)) {
                    // The bead text still says the format is undecided: the
                    // reviewer asks again, with nothing new.
                    seen.reasked = true;
                    seen.reaskPrompt = opts.prompt;
                    return report({ verdict: 'NEEDS-DECISION', notes: 'The format is still marked undecided.', reopenIds: [], newTasks: [], decision: decisionFor(task.id) });
                }
                return approve();
            },
            integHandler: async ({ opts, epicBead, runCmd: rc, tempDir: td }) => {
                if (!verifyIdsOf(opts.prompt).includes(epicBead.id)) {
                    return report({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'Nothing to verify.' });
                }
                const rework = (await listBeads(rc, td)).find((b) => b.title === REWORK);
                seen.integOnEpic.push(rework ? rework.status : 'none');
                if (rework && rework.status === 'closed') {
                    await rc(`bd close ${epicBead.id} --reason "Verified"`, td);
                    return report({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], verifySetClosed: [epicBead.id], verifySetLeftOpen: [], summary: 'Verified.' });
                }
                return report({
                    featuresClosed: 0, issuesCreated: 0, passed: false, bugsFiled: [],
                    verifySetClosed: [], verifySetLeftOpen: [{ id: epicBead.id, reason: 'the export does not match the operator answer' }],
                    summary: 'Not verified: the export does not match the operator answer.',
                });
            },
            finalReviewHandler: pass,
        });
        const task = scenario.tasks.find((t) => t.title === TASK).id;
        const epic = scenario.epicBeadId;
        check(!seen.answerError, `answering failed: ${seen.answerError && seen.answerError.message}`);

        // One decision, answered once.
        assert.equal(seen.pauses, 1, 'the run paused for the operator exactly once');
        const decisionBeads = [...scenario.finalBeadsById.values()].filter((b) => (b.labels || []).includes('human'));
        assert.equal(decisionBeads.length, 1, `exactly one decision bead: ${JSON.stringify(decisionBeads.map((b) => b.title))}`);

        // The answer is binding on the doer's re-dispatch.
        check(seen.doerAfterAnswer && seen.doerAfterAnswer.includes('OPERATOR DECISIONS (binding)'), 'the doer re-dispatch carries the binding block');
        check(seen.doerAfterAnswer.includes(ANSWER_A), 'with the answer');

        // The reviewer saw the answer and its re-ask was returned, not filed.
        check(seen.reasked, 'the reviewer re-asked');
        check(seen.reaskPrompt.includes('OPERATOR DECISIONS (binding)') && seen.reaskPrompt.includes(ANSWER_A), 'the reviewer prompt carries the binding block');
        check(scenario.logs.some((l) => l.includes(`NEEDS-DECISION on '${task}' from reviewer`) && l.includes('NOT filed')), 'the re-ask is logged as returned');
        check((scenario.finalBeadsById.get(task).notes || '').includes('was not sent to the operator'), 'the returned feedback is on the bead');
        check(scenario.logs.some((l) => l.includes("does not count as the cycle's review")), 'the returned round is not the cycle review, so a Re-Review runs this cycle');

        // The rework: the first plan after the answer is told to plan it, the
        // epic is not excluded, nobody asks how to route it.
        const reworkPlan = seen.plannerPrompts.find((p) => p.includes('OPERATOR DECISION REWORK'));
        check(reworkPlan && reworkPlan.includes(epic), `a later plan gets the rework clause for the epic: ${seen.plannerPrompts.length} plan(s)`);
        check(reworkPlan.includes(ANSWER_A), 'quoting the answer');
        const rework = [...scenario.finalBeadsById.values()].find((b) => b.title === REWORK);
        check(rework && rework.status === 'closed', 'the rework was planned and done');
        assert.equal(scenario.finalBeadsById.get(epic).status, 'closed', 'the epic is verified after the rework');
        // No integ run on the epic while the planned rework was still open.
        check(!seen.integOnEpic.includes('open') && !seen.integOnEpic.includes('in_progress'), `integ runs on the epic: ${JSON.stringify(seen.integOnEpic)}`);
        check(!scenario.logs.some((l) => /NEEDS-DECISION .*engine-routing|planner .*NEEDS-DECISION/i.test(l)), 'no routing decision was asked');
        assert.equal(scenario.error, null, `the run completes: ${scenario.error && scenario.error.message}`);
    });
});

const T1 = 'Task: export for the first consumer';
const T2 = 'Task: export for the second consumer';
const STEP = 'Task: prepare the shared fixture';
const ANSWER_B = 'b -- JSON for both consumers';

test('mock sprint B: a duplicate question raised with sameAs is merged into the pending decision and one answer releases both beads', { timeout: 300_000 }, async () => {
    resetSyncMemo();
    await withScenarioMarkers('decision binding sprint B', async () => {
        const seen = { states: [], pauses: 0, answered: false, sameAsSent: null, notesAfter: {} };
        const scenario = await runDevelopLoopScenario('dbind-b', {
            members: ['local'],
            taskSpecs: [T1, T2, STEP].map((title) => ({ title })),
            maxCycles: 2,
            beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
                const id = (title) => tasks.find((x) => x.title === title).id;
                // T2 waits for STEP, so it is dispatched after T1's decision is pending.
                await rc(`bd dep add ${id(T2)} ${id(STEP)}`, td);
                await rc(`bd update ${id(T1)} --set-metadata streak=lane-a --set-metadata streakOrder=1`, td);
                await rc(`bd update ${id(STEP)} --set-metadata streak=lane-b --set-metadata streakOrder=1`, td);
                await rc(`bd update ${id(T2)} --set-metadata streak=lane-b --set-metadata streakOrder=2`, td);
            },
            onWorkflow: answerOnce(seen, ANSWER_B),
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                const list = await listBeads(rc, td);
                const idOf = (title) => (list.find((b) => b.title === title) || {}).id;
                const toClose = [];
                for (const x of ids) {
                    if (x !== idOf(T1) && x !== idOf(T2)) { toClose.push(x); continue; }
                    const notes = await notesOf(rc, td, x);
                    if (notes.includes('OPERATOR DECISION')) { seen.notesAfter[x] = notes; toClose.push(x); continue; }
                    if (x === idOf(T1)) {
                        return report({ status: 'NEEDS-DECISION', closedIds: [], notes: 'Format reserved for the operator.', decision: decisionFor(x) });
                    }
                    const m = opts.prompt.match(/OPERATOR DECISIONS PENDING[\s\S]*?- decision (\S+)/);
                    seen.sameAsSent = m ? m[1] : null;
                    return report({
                        status: 'NEEDS-DECISION', closedIds: [], notes: 'Same question as the pending one.',
                        decision: decisionFor(x, m ? { sameAs: m[1] } : {}),
                    });
                }
                for (const x of toClose) await rc(`bd close ${x}`, td);
                return report({ status: 'VERIFY', closedIds: toClose, notes: 'Done.' });
            },
            reviewerHandler: approve,
        });
        const t1 = scenario.tasks.find((t) => t.title === T1).id;
        const t2 = scenario.tasks.find((t) => t.title === T2).id;
        check(!seen.answerError, `answering failed: ${seen.answerError && seen.answerError.message}`);
        check(seen.sameAsSent, 'the second doer saw the pending decision in its prompt and sent sameAs');
        check(scenario.logs.some((l) => l.includes(`NEEDS-DECISION on '${t2}'`) && l.includes('merged into pending decision')), 'merged');
        const decisionBeads = [...scenario.finalBeadsById.values()].filter((b) => (b.labels || []).includes('human'));
        assert.equal(decisionBeads.length, 1, `one decision bead for both: ${JSON.stringify(decisionBeads.map((b) => b.title))}`);
        assert.equal(seen.pauses, 1, 'one pause');
        check(seen.pendingAtPause.length === 1 && (seen.pendingAtPause[0].attached || []).some((a) => a.beadId === t2), 'the pending decision lists the merged bead');
        for (const x of [t1, t2]) {
            assert.equal(scenario.finalBeadsById.get(x).status, 'closed', `${x} closed after the one answer`);
            check((seen.notesAfter[x] || '').includes(ANSWER_B), `${x} got the answer in its notes`);
        }
        assert.equal(scenario.error, null, `the run completes: ${scenario.error && scenario.error.message}`);
    });
});
