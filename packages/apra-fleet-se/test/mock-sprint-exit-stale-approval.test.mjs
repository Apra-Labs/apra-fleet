import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers, withStagedBodies, mockCmdResult } from './helpers/mock-sprint-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const check = (cond, msg) => assert.ok(cond, msg);

// =============================================================================
// apra-fleet-unw2.6 (N8) regression 1: stale APPROVED verdict must never
// back an exit decision for a LATER cycle it never actually reviewed --
// when the exit check's goal-priority count reaches 0 on a cycle whose
// Develop/Review loop was skipped (no ready beads), a fresh re-review of
// the current state must be dispatched before the sprint is allowed to
// exit.
// =============================================================================
test('mock sprint: a stale APPROVED verdict must not back a later cycle\'s exit without a fresh re-review', async () => {
    await withScenarioMarkers('staleapproval (N8 stale verdict)', async () => {
        console.log('Running mock sprint scenario (stale APPROVED verdict must not back a later cycle\'s exit without a fresh re-review)...');
        let staleDeployCalls = 0;
        const staleApproval = await runDevelopLoopScenario('staleapproval', {
            members: ['local'],
            taskSpecs: [
                { title: 'Task: A closes normally (stale-approval scenario)' },
                { title: 'Task: B stays blocked (stale-approval scenario)' },
            ],
            maxCycles: 2,
            withRunbooks: true,
            // deploy.md cannot be read on the base branch at sprint start: the
            // sprint still passes, with a warning (asserted at the end).
            onCommand: async ({ command }) => (command === 'git rev-parse --verify origin/main' ? mockCmdResult(128, '', 'fatal: Needed a single revision') : undefined),
            // Cycle 1: close A, but deliberately leave B `blocked` (an
            // out-of-scope/deferred condition) rather than closed or left
            // `open` -- `blocked` still counts toward the goal-priority open
            // count (NOT_DONE_STATUSES) but is never re-offered via `--ready`,
            // so cycle 2's Develop/Review loop is skipped entirely (no ready
            // beads) -- exactly the "develop skipped" half of the N8 bug.
            doerHandler: async ({ opts, tempDir: td }) => {
                const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
                const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
                const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                const bTask = listRes.find((b) => b.title === 'Task: B stays blocked (stale-approval scenario)');
                const closedIds = [];
                for (const id of ids) {
                    if (bTask && id === bTask.id) {
                        await runCmd(`bd update ${id} --status=blocked`, td);
                    } else {
                        await runCmd(`bd close ${id}`, td);
                        closedIds.push(id);
                    }
                }
                // Claims B closed too (the read-back disproves it): B keeps the ordinary
                // left-open retry instead of the VERIFY-no-change set-aside.
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Closed A; left B blocked (out-of-scope, deferred).' }) }] };
            },
            // Approves whatever was actually reviewed each round -- this is the
            // verdict cycle 1 ends on ('APPROVED', with B noted as an
            // out-of-scope blocker) AND the verdict a correctly-dispatched
            // fresh re-review in cycle 2 must independently reach.
            reviewerHandler: async () => ({
                content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved what was reviewed; B intentionally deferred as out-of-scope.', reopenIds: [], newTasks: [] }) }]
            }),
            // Cycle 2's Deploy phase (which runs every cycle regardless of
            // whether Develop/Review ran) closes B out-of-band -- simulating
            // the goal-priority open count reaching 0 on a cycle that never
            // itself reviewed that closure. This is the exact condition a
            // stale `lastReviewVerdict` from cycle 1 could otherwise satisfy.
            deployHandler: async ({ tempDir: td }) => {
                staleDeployCalls++;
                if (staleDeployCalls === 2) {
                    const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                    const bTask = listRes.find((b) => b.title === 'Task: B stays blocked (stale-approval scenario)');
                    if (bTask) await runCmd(`bd close ${bTask.id}`, td);
                }
                return { content: [{ text: JSON.stringify({ deployed: true, notes: `Deploy call #${staleDeployCalls}` }) }] };
            },
        });
        check(!staleApproval.error, `Stale-approval scenario should not throw: ${staleApproval.error ? staleApproval.error.message : ''}`);
        check(
            staleApproval.result && staleApproval.result.status === 'success-with-warnings' && staleApproval.result.verdict === 'PASS'
                && staleApproval.result.warnings.length === 1 && /deploy\.md could not be read at origin\/main at sprint start/.test(staleApproval.result.warnings[0]),
            `Expected the stale-approval scenario to eventually succeed (backed by a fresh re-review), got: ${JSON.stringify(staleApproval.result)}`
        );
        const staleReviewCalls = staleApproval.dispatched.filter((d) => d.agent === 'reviewer' && d.label !== 'Final Review');
        // B was dispatched in cycle 1 and closed out-of-band in cycle 2, never
        // inside a review round's scope, so the catch-up review before Final
        // Review covers it -- the third non-final reviewer dispatch.
        check(
            staleReviewCalls.length === 3,
            `Expected exactly 3 non-final reviewer dispatches -- cycle 1's real review, cycle 2's fresh re-review (never relying on cycle 1's stale verdict), and the catch-up review of B -- got ${staleReviewCalls.length}: ${JSON.stringify(staleReviewCalls.map((d) => d.prompt.slice(0, 80)))}`
        );
        const staleTaskBId = staleApproval.tasks.find((t) => t.title === 'Task: B stays blocked (stale-approval scenario)').id;
        const catchUpScope = (staleReviewCalls[2].prompt.match(/Review the work just done for the following bead id\(s\):\s*(.+)\./) || [])[1];
        check(
            catchUpScope && catchUpScope.split(',').map((s) => s.trim()).join(',') === staleTaskBId,
            `Expected the catch-up review to cover exactly B (${staleTaskBId}), got: ${catchUpScope}`
        );
        check(
            staleApproval.logs.some((m) => m.includes('no review ran THIS cycle') && m.includes('fresh re-review')),
            `Expected a logged re-review dispatch before exit, logs: ${JSON.stringify(staleApproval.logs)}`
        );
        const staleTaskA = staleApproval.tasks.find((t) => t.title === 'Task: A closes normally (stale-approval scenario)');
        const staleTaskB = staleApproval.tasks.find((t) => t.title === 'Task: B stays blocked (stale-approval scenario)');
        check(
            staleApproval.finalBeadsById.get(staleTaskA.id) && staleApproval.finalBeadsById.get(staleTaskA.id).status === 'closed',
            `Expected task A to be closed, got: ${JSON.stringify(staleApproval.finalBeadsById.get(staleTaskA.id))}`
        );
        check(
            staleApproval.finalBeadsById.get(staleTaskB.id) && staleApproval.finalBeadsById.get(staleTaskB.id).status === 'closed',
            `Expected task B to be closed (by the cycle-2 deploy side effect), got: ${JSON.stringify(staleApproval.finalBeadsById.get(staleTaskB.id))}`
        );
    });
});

// =============================================================================
// apra-fleet-rp7a.1 SUPERSEDES apra-fleet-unw2.18 (N18) fix (a) for the
// 'deferred' status specifically.
//
// N18's original rule was "every NOT_DONE_STATUSES bead at goal priority
// blocks exit success", and this scenario pinned the deferred half of it. That
// rule was wrong for 'deferred' alone, and wrong in a way that could not
// resolve itself: the Develop loop dispatches from `bd --ready`, which NEVER
// offers a deferred bead, so no cycle could advance it, the closed-bead
// high-water mark could never move, and a sprint whose real scope was finished
// aborted as SPRINT_STALLED after STALL_CYCLE_LIMIT cycles.
//
// The rule now is: a DEFERRED bead at goal priority is treated as OUT OF SCOPE
// (excluded from the open-at-goal count and from the stall detector's blocker
// set) and is NAMED in the exit/summary text so the skip is visible. What N18
// established for every OTHER not-done status is UNCHANGED and still pinned
// elsewhere in this file -- 'blocked' and orphaned 'in_progress' beads still
// block exit success, which is the whole reason the exit check does not use
// `bd --ready`. An out-of-goal (P3) bead is still legitimately never counted
// regardless of status (see the "goalpriority" scenario below).
//
// `bd list --priority-max=<goalMax>` only includes P3 and worse. Get a
// bead at goal priority DEFERRED (not closed) so it lands in
// NOT_DONE_STATUSES's `--priority-max` window.
// =============================================================================
test('mock sprint: a deferred goal-priority bead is treated as out of scope, does not block exit success, and is named in the exit text', async () => {
    await withScenarioMarkers('deferredgoalpriority', async () => {
        console.log('Running mock sprint scenario (deferred goal-priority bead must not allow exit success)...');
        const deferredGoalPriority = await runDevelopLoopScenario('deferredgoalpriority', {
            members: ['local'],
            taskSpecs: [
                { title: 'Task: A closes normally (deferred-goal-priority scenario)' },
                { title: 'Task: B deferred, never closed (deferred-goal-priority scenario)' },
            ],
            maxCycles: 2,
            // Close A normally; defer B (both are default/goal priority, i.e.
            // in-scope for the P1/P2 goal) -- simulating the harvester deferring
            // a goal-priority issue mid-sprint per its contract.
            doerHandler: async ({ opts, tempDir: td }) => {
                const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
                const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
                const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                const bTask = listRes.find((b) => b.title === 'Task: B deferred, never closed (deferred-goal-priority scenario)');
                const closedIds = [];
                for (const id of ids) {
                    if (bTask && id === bTask.id) {
                        await runCmd(`bd update ${id} --status=deferred`, td);
                    } else {
                        await runCmd(`bd close ${id}`, td);
                        closedIds.push(id);
                    }
                }
                // Claims B closed too (the read-back disproves it): B keeps the ordinary
                // left-open retry instead of the VERIFY-no-change set-aside.
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Closed A; deferred B (goal-priority, never closed).' }) }] };
            },
            reviewerHandler: async () => ({
                content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'A approved; B deferred (still counts as goal-priority open).', reopenIds: [], newTasks: [] }) }]
            }),
        });
        // Never a stall-abort: the whole point of apra-fleet-rp7a.1 is that a
        // deferred-only remainder can no longer wedge the sprint.
        check(!deferredGoalPriority.error, `Deferred goal-priority scenario should not throw: ${deferredGoalPriority.error ? deferredGoalPriority.error.message : ''}`);
        check(
            deferredGoalPriority.result && deferredGoalPriority.result.status === 'success',
            `Expected the sprint to exit as success once the only remaining goal-priority bead is DEFERRED (never dispatchable), got: ${JSON.stringify(deferredGoalPriority.result)}`
        );
        const deferredTaskA = deferredGoalPriority.tasks.find((t) => t.title === 'Task: A closes normally (deferred-goal-priority scenario)');
        const deferredTaskB = deferredGoalPriority.tasks.find((t) => t.title === 'Task: B deferred, never closed (deferred-goal-priority scenario)');
        check(
            deferredGoalPriority.finalBeadsById.get(deferredTaskA.id) && deferredGoalPriority.finalBeadsById.get(deferredTaskA.id).status === 'closed',
            `Expected task A to be closed, got: ${JSON.stringify(deferredGoalPriority.finalBeadsById.get(deferredTaskA.id))}`
        );
        check(
            deferredGoalPriority.finalBeadsById.get(deferredTaskB.id) && deferredGoalPriority.finalBeadsById.get(deferredTaskB.id).status === 'deferred',
            `Expected task B to remain deferred (never closed), got: ${JSON.stringify(deferredGoalPriority.finalBeadsById.get(deferredTaskB.id))}`
        );
        // The skip must be VISIBLE, not silent: exiting "satisfied" while a
        // goal-priority bead was quietly dropped from the count is exactly the
        // failure an operator cannot debug. The exit line must name the id.
        const exitLines = deferredGoalPriority.logs.filter((l) => /Exiting cycle loop/.test(l));
        check(
            exitLines.some((l) => l.includes(deferredTaskB.id) && /DEFERRED/.test(l)),
            `Expected the goal-priority exit log line to name the deferred bead ${deferredTaskB.id} as out of scope, got: ${JSON.stringify(exitLines)}`
        );
    });

    // apra-fleet-unw2.18 (N18) fix (b): reviewer prompt's embedded bd show
    // --json must be wrapped with wrapUntrustedBlock for A7 fencing
    // compliance -- covered by the run1ReviewerDispatches assertions in
    // mock-sprint-happy-path.test.mjs (apra-fleet-fih.2; formerly a
    // dedicated 'reviewerpromptfence' scenario here).
    const runnerSource = await fs.readFile(path.join(__dirname, '../fleet-sprint/runner.js'), 'utf-8');
    check(
        !/return\s*\{\s*status:\s*'success'/.test(runnerSource),
        'runner.js source must not contain an unconditional return { status: \'success\', ... } -- the return value must be verdict-driven (A6)'
    );
    check(
        /status:\s*finalVerdictResult\.verdict\s*===\s*'PASS'\s*\?\s*'success'\s*:\s*'failed'/.test(runnerSource),
        'runner.js source must derive the returned status from the final verdict (A6)'
    );
});

// =============================================================================
// apra-fleet-unw.17 (A6) acceptance criterion 4: a final verdict of FAIL
// propagates to the workflow's returned status, and no unconditional
// {status:'success'} exists in runner.js's source
// =============================================================================
// apra-fleet-fih.2: also folds in the former dedicated 'prverdictfail'
// scenario (apra-fleet-unw2.9 (N11) acceptance criterion 2, FAIL side) --
// identical 1-task/maxCycles-1/FAIL shape, disjoint assertions on result
// fields (this scenario) vs the `gh pr create` title/body (below).
test('mock sprint: an explicit final FAIL verdict propagates to status:failed and still publishes the PR', async () => {
    await withScenarioMarkers('explicitfail (+prverdictfail)', async () => {
        console.log('Running mock sprint scenario (explicit final verdict FAIL propagates; PR still published with FAIL verdict)...');
        const explicitFail = await runDevelopLoopScenario('explicitfail', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: Fully closed but explicitly failed by final review' }],
            maxCycles: 1,
            finalReviewHandler: async () => ({
                content: [{ text: JSON.stringify({ verdict: 'FAIL', notes: 'Explicit test-injected FAIL despite all beads closing.' }) }]
            }),
        });
        check(!explicitFail.error, `Explicit-FAIL scenario should not throw: ${explicitFail.error ? explicitFail.error.message : ''}`);
        check(
            explicitFail.result && explicitFail.result.status === 'failed',
            `Expected a FAIL final verdict to produce status:'failed', got: ${JSON.stringify(explicitFail.result)}`
        );
        check(
            explicitFail.result && explicitFail.result.verdict === 'FAIL' && explicitFail.result.notes === 'Explicit test-injected FAIL despite all beads closing.',
            `Expected the final verdict/notes to be surfaced on the result, got: ${JSON.stringify(explicitFail.result)}`
        );
        // apra-fleet-unw2.9 (N11) acceptance criterion 2 (FAIL side): per
        // plan.md's already-decided rule, a FAIL verdict still publishes the PR --
        // the verdict is stated plainly in the title/body, not suppressed.
        // apra-fleet-tfx.8.4: the reverted gh-based path is gone -- the PR is
        // now raised via VCSModule's `curl ... /pulls` create-pull-request
        // command, with title/body carried as JSON fields in the -d payload.
        const explicitFailPrCmd = withStagedBodies(explicitFail.commandLog).find((c) => c.startsWith('curl -sS -X POST') && c.includes('/pulls'));
        check(
            !!explicitFailPrCmd,
            `A FAIL verdict must still publish the PR (plan.md's already-made decision) -- expected a VCSModule create-pull-request command, commandLog: ${JSON.stringify(explicitFail.commandLog)}`
        );
        check(
            !!explicitFailPrCmd && /"title":"[^"]*FAIL[^"]*"/.test(explicitFailPrCmd) && /## Sprint verdict: FAIL/.test(explicitFailPrCmd),
            `Expected the PR title AND body to include the FAIL verdict, got: ${explicitFailPrCmd}`
        );
        // apra-fleet-eft.1.3 regression (folded in from the former
        // mock-sprint-abort-pr.test.mjs 'abortprfail' scenario): an ordinary
        // FAIL-verdict PR is NOT an abort -- it must never carry the abort
        // path's [ABORTED] prefix.
        check(
            !!explicitFailPrCmd && !explicitFailPrCmd.includes('[ABORTED]'),
            `An ordinary FAIL-verdict PR must NOT carry the [ABORTED] prefix, got: ${explicitFailPrCmd}`
        );
    });
});

// =============================================================================
// apra-fleet-unw.17 (A5) acceptance criterion 3: goal-priority exit --
// a P3 open bead does not block P1/P2 goal completion
// =============================================================================
test('mock sprint: an out-of-goal P3 bead does not block P1/P2 goal completion', async () => {
    await withScenarioMarkers('goalpriority (P3 left open)', async () => {
        console.log('Running mock sprint scenario (goal-priority exit: P3 bead left open)...');
        const goalPriority = await runDevelopLoopScenario('goalpriority', {
            members: ['local'],
            taskSpecs: [
                { title: 'Task: In-goal P2 work' },
                { title: 'Task: Out-of-goal P3 work', priority: 'P3' },
            ],
            maxCycles: 1,
            // Close only the in-goal (P2, default-priority) task; deliberately
            // leave the P3 task open every round -- it must never be dispatched
            // as "blocking" the P1/P2 goal from completing.
            doerHandler: async ({ opts, tempDir: td }) => {
                const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
                const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
                const listRes = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                const p3Task = listRes.find((b) => b.title === 'Task: Out-of-goal P3 work');
                for (const id of ids) {
                    if (p3Task && id === p3Task.id) continue; // never close the out-of-goal task
                    await runCmd(`bd close ${id}`, td);
                }
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids.filter((id) => !p3Task || id !== p3Task.id), notes: 'Closed in-goal work only.' }) }] };
            },
            reviewerHandler: async () => ({
                content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'In-goal work approved.', reopenIds: [], newTasks: [] }) }]
            }),
        });
        check(!goalPriority.error, `Goal-priority scenario should not throw: ${goalPriority.error ? goalPriority.error.message : ''}`);
        check(
            goalPriority.result && goalPriority.result.status === 'success',
            `Expected goal-priority completion (P1/P2) despite an open P3 bead, got: ${JSON.stringify(goalPriority.result)}`
        );
        const inGoalId = goalPriority.tasks.find((t) => t.title === 'Task: In-goal P2 work').id;
        const outOfGoalId = goalPriority.tasks.find((t) => t.title === 'Task: Out-of-goal P3 work').id;
        check(
            goalPriority.finalBeadsById.get(inGoalId) && goalPriority.finalBeadsById.get(inGoalId).status === 'closed',
            `Expected the in-goal (P2) bead to be closed, got: ${JSON.stringify(goalPriority.finalBeadsById.get(inGoalId))}`
        );
        check(
            goalPriority.finalBeadsById.get(outOfGoalId) && goalPriority.finalBeadsById.get(outOfGoalId).status !== 'closed',
            `Expected the out-of-goal (P3) bead to remain open (never blocking completion), got: ${JSON.stringify(goalPriority.finalBeadsById.get(outOfGoalId))}`
        );
    });
});
