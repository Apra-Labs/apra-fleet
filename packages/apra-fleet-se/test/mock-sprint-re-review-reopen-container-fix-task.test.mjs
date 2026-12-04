import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';

// =============================================================================
// Re-Review reopens a CONTAINER whose children are all closed.
//
// A bare status flip leaves such a parent with no open child, so the next
// Route would classify it verify-only, skip Plan/Develop and re-close it on
// unchanged code. The engine now files exactly one child fix task under it
// carrying the reviewer's reason (fileReopenFixTasks, called from
// phases/re-review.mjs), and the open child holds the parent out of verify.
//
// Scenario (same trigger as mock-sprint-re-review-goal-scope-guard): cycle 1
// closes A and leaves B blocked; cycle 2's Deploy closes B out of band, so the
// exit check reads 0 open and Re-Review runs. It reopens the sprint ROOT
// (children A and B all closed) plus a childless control. Assertions are on
// real bd state and the doer dispatch record, not a log string alone.
//
// How "reverting the fix fails" was checked: with the fileReopenFixTasks call
// removed from phases/re-review.mjs, the container has no new child, no doer
// is dispatched for a fix task, and assertion (1) fails.
// =============================================================================
const REASON = 'Container rework: the integration seam is still unhandled.';

test('mock sprint: a Re-Review reopen of an all-closed container files one fix task and routes it to Develop', async () => {
    await withScenarioMarkers('rereviewcontainer (reopen of an all-closed container)', async () => {
        let deployCalls = 0;
        let reviewCalls = 0;
        const doerPromptsByCall = [];

        const scenario = await runDevelopLoopScenario('rereviewcontainer', {
            members: ['local'],
            taskSpecs: [
                { title: 'Task: A closes normally (re-review container scenario)' },
                { title: 'Task: B stays blocked (re-review container scenario)' },
            ],
            goal: 'P1/P2',
            maxCycles: 3,
            withRunbooks: true,
            doerHandler: async ({ opts, tempDir: td }) => {
                const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
                const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
                doerPromptsByCall.push({ ids, prompt: opts.prompt });
                const listRes = JSON.parse((await runCmd('bd list --all --json', td)).stdout || '[]');
                const bTask = listRes.find((b) => b.title === 'Task: B stays blocked (re-review container scenario)');
                for (const id of ids) {
                    if (bTask && id === bTask.id) await runCmd(`bd update ${id} --status=blocked`, td);
                    else await runCmd(`bd close ${id}`, td);
                }
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'done' }) }] };
            },
            reviewerHandler: async ({ epicBead }) => {
                reviewCalls++;
                if (reviewCalls === 1) {
                    return { content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'ok', reopenIds: [], newTasks: [] }) }] };
                }
                if (reviewCalls === 2) {
                    return { content: [{ text: JSON.stringify({
                        verdict: 'CHANGES_NEEDED', notes: REASON,
                        reopenIds: [epicBead.id], newTasks: [],
                    }) }] };
                }
                return { content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'ok', reopenIds: [], newTasks: [] }) }] };
            },
            deployHandler: async ({ tempDir: td }) => {
                deployCalls++;
                if (deployCalls === 2) {
                    const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                    const bTask = listRes.find((b) => b.title === 'Task: B stays blocked (re-review container scenario)');
                    if (bTask) await runCmd(`bd close ${bTask.id}`, td);
                }
                return { content: [{ text: JSON.stringify({ deployed: true, notes: `Deploy call #${deployCalls}` }) }] };
            },
            finalReviewHandler: async () => ({
                content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'Final review pass.', reopenIds: [], newTasks: [] }) }]
            }),
        });

        assert.ok(!scenario.error, `Scenario should not throw: ${scenario.error ? scenario.error.message : ''}`);
        assert.ok(
            scenario.logs.some((m) => m.includes('no review ran THIS cycle') && m.includes('fresh re-review')),
            'the Re-Review branch must have fired'
        );

        const all = [...scenario.finalBeadsById.values()];
        const rootId = scenario.epicBeadId;
        const rootKids = all.filter((b) => b.parent === rootId);
        const fixTasks = rootKids.filter((b) => typeof b.description === 'string' && b.description.includes(REASON) && /reopened/i.test(b.title));
        // (1) exactly one new child carrying the reviewer's reason, under the container.
        assert.equal(fixTasks.length, 1, `expected exactly one fix task carrying the reason; root kids: ${JSON.stringify(rootKids.map((b) => [b.id, b.title]))}`);
        // (3) the fix task was dispatched to a doer (dispatch record, not a log).
        const fixId = fixTasks[0].id;
        assert.ok(
            doerPromptsByCall.some((c) => c.ids.includes(fixId)),
            `a doer must be dispatched for the fix task ${fixId}; dispatches: ${JSON.stringify(doerPromptsByCall.map((c) => c.ids))}`
        );
    });
});
