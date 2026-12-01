import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers, withStagedBodies } from './helpers/mock-sprint-harness.mjs';

// =============================================================================
// A Re-Review CHANGES_NEEDED reopen must leave a per-bead trace: the bead's own
// (sanitized) reason appended to its notes, a WARN run-log line carrying the
// first sentence of that reason, and a "Reopened by review" PR-body entry.
//
// Scenario shape is the Re-Review trigger from
// mock-sprint-re-review-goal-scope-guard.test.mjs: cycle 1 closes A and leaves
// B blocked, cycle 2's Deploy closes B out of band, so the exit check sees 0
// open at goal with no review this cycle -> Re-Review runs.
//
// The ABORTED run's PR body is covered in mock-sprint-abort-pr.test.mjs (finalizeAbort
// with the same reopen log shape).
//
// REVERT CHECK: putting phases/re-review.mjs back to a bare
// `bd update <id> --status=open` makes assertion 1 fail (no --append-notes).
// =============================================================================

const TITLE_A = 'Task: A closes normally (reopen reason scenario)';
const TITLE_B = 'Task: B stays blocked (reopen reason scenario)';
const REASON_FIRST = 'First sentence names the defect.';
const REASON_SECOND = 'More detail follows here.';
const BLANKET_NOTES = 'Blanket verdict notes for the bare entry.';

function scenarioFor(tag, reopenEntryFor) {
    let deployCalls = 0;
    let reviewCalls = 0;
    return runDevelopLoopScenario(tag, {
        members: ['local'],
        taskSpecs: [{ title: TITLE_A }, { title: TITLE_B }],
        goal: 'P1/P2',
        maxCycles: 2,
        withRunbooks: true,
        doerHandler: async ({ opts, tempDir: td }) => {
            const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
            const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
            const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
            const bTask = listRes.find((b) => b.title === TITLE_B);
            for (const id of ids) {
                if (bTask && id === bTask.id) await runCmd(`bd update ${id} --status=blocked`, td);
                else await runCmd(`bd close ${id}`, td);
            }
            return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Closed A; left B blocked.' }) }] };
        },
        reviewerHandler: async ({ tempDir: td }) => {
            reviewCalls++;
            if (reviewCalls === 1) {
                return { content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }] };
            }
            const listRes = JSON.parse((await runCmd('bd list --all --json', td)).stdout || '[]');
            const aTask = listRes.find((b) => b.title === TITLE_A);
            return {
                content: [{
                    text: JSON.stringify({
                        verdict: 'CHANGES_NEEDED',
                        notes: BLANKET_NOTES,
                        reopenIds: [reopenEntryFor(aTask.id)],
                        newTasks: [],
                    }),
                }],
            };
        },
        deployHandler: async ({ tempDir: td }) => {
            deployCalls++;
            if (deployCalls === 2) {
                const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                const bTask = listRes.find((b) => b.title === TITLE_B);
                if (bTask) await runCmd(`bd close ${bTask.id}`, td);
            }
            return { content: [{ text: JSON.stringify({ deployed: true, notes: `Deploy call #${deployCalls}` }) }] };
        },
        finalReviewHandler: async () => ({
            content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'Final review pass.', reopenIds: [], newTasks: [] }) }],
        }),
    });
}

const aIdOf = (scenario) => [...scenario.finalBeadsById.values()].find((b) => b.title === TITLE_A).id;

test('mock sprint: a Re-Review reopen records the per-bead reason in bd notes, the run log and the PR body', async () => {
    await withScenarioMarkers('rereviewreason (object reopen entry)', async () => {
        const scenario = await scenarioFor('rereviewreason', (id) => ({ id, reason: `${REASON_FIRST} ${REASON_SECOND}` }));
        assert.ok(!scenario.error, `Scenario should not throw: ${scenario.error ? scenario.error.message : ''}`);
        assert.ok(
            scenario.logs.some((m) => m.includes('no review ran THIS cycle') && m.includes('fresh re-review')),
            'the Re-Review branch must have fired',
        );
        const id = aIdOf(scenario);

        // (1) one bd update carrying --status=open and --append-notes with the reason, never --notes.
        const reopenCmds = scenario.commandLog.filter((c) => c.startsWith(`bd update ${id} --status=open`) && c.includes('[Re-Review C'));
        assert.equal(reopenCmds.length, 1, `exactly one reopen command for ${id}: ${JSON.stringify(reopenCmds)}`);
        assert.ok(reopenCmds[0].includes('--append-notes'), `reopen must append notes: ${reopenCmds[0]}`);
        assert.ok(reopenCmds[0].includes(REASON_FIRST), `reopen note must carry the reason: ${reopenCmds[0]}`);
        assert.ok(!/ --notes[ =]/.test(reopenCmds[0]), `must never use --notes (it replaces the field): ${reopenCmds[0]}`);

        // (2) WARN log line with exactly the first sentence.
        const warn = scenario.logs.find((m) => m.includes('WARN') && m.includes(`Re-review reopened ${id}`));
        assert.ok(warn, `a WARN line naming the bead: ${JSON.stringify(scenario.logs.filter((m) => m.includes('reopened')))}`);
        assert.ok(warn.includes(REASON_FIRST), warn);
        assert.ok(!warn.includes(REASON_SECOND), `only the first sentence belongs in the log line: ${warn}`);

        // (3) the normal PR body lists the reopened bead with its reason.
        const pr = withStagedBodies(scenario.commandLog).find((c) => c.startsWith('curl -sS -X POST') && c.includes('/pulls'));
        assert.ok(pr, 'the sprint publishes its PR');
        assert.ok(pr.includes('Reopened by review'), 'PR body has the Reopened by review section');
        assert.ok(pr.includes(id) && pr.includes(REASON_FIRST), 'PR body lists the bead and its reason');
    });
});

test('mock sprint: a bare-string Re-Review reopenIds entry still reopens the bead and records the verdict notes as its reason', async () => {
    await withScenarioMarkers('rereviewreason (bare string entry)', async () => {
        const scenario = await scenarioFor('rereviewbare', (id) => id);
        assert.ok(!scenario.error, `Scenario should not throw: ${scenario.error ? scenario.error.message : ''}`);
        const id = aIdOf(scenario);
        const reopenCmds = scenario.commandLog.filter((c) => c.startsWith(`bd update ${id} --status=open`) && c.includes('[Re-Review C'));
        assert.equal(reopenCmds.length, 1, JSON.stringify(reopenCmds));
        assert.ok(reopenCmds[0].includes('--append-notes') && reopenCmds[0].includes('Blanket verdict notes'), reopenCmds[0]);
        assert.ok(scenario.logs.some((m) => m.includes(`Re-review reopened ${id}`) && m.includes('Blanket verdict notes')));
    });
});
