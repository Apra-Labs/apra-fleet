import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StalledSprintError } from '../fleet-sprint/errors.mjs';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';

const check = (cond, msg) => assert.ok(cond, msg);

// =============================================================================
// apra-fleet-66u.3: same-cycle Integ Test closures increment the progress
// score, and the abort message matches the evidence
// =============================================================================
//
// Root cause (see apra-fleet-66u.1's bd comment for the full writeup): a
// sprint's own top-level --issue target is, by construction, a bead WITH
// children (its own tasks). bdListScoped()'s scope-construction used to seed
// a target's own id into scope ONLY when it was childless -- so once all of a
// target's children closed and classifyVerifySet() (a separate, already-
// unconditional implementation of the same BFS) correctly routed the target
// itself to verify, the integ-test-runner closing that target for real was
// structurally invisible to closedCount/openAtGoal: the target's id was never
// in the scope those queries filter against, no matter how fresh the
// underlying bd read was. That is exactly the shape of the real 2026-08-02
// incident (apra-fleet-eft.52/apra-fleet-vak, both targets WITH children,
// closing without ever moving closedCountHistory).
//
// apra-fleet-66u.1's fix widens scope to always include a target's own id.
// apra-fleet-66u.2 additionally fixed the stall-abort message wording, and an
// independent review then found the naive widening alone regressed the exit
// gate (a childful target's own closure became REQUIRED to see
// openAtGoal===0, reintroducing the exact false-stall shape via a different
// path) and a stale-cache read in the new verifyDispatchAttempts/
// verifyDispatchClosures counters. Both are fixed alongside this test: the
// exit-gate queries (openAtGoal/stillOpen/finalOpenAtGoal) now post-filter
// decomposed parents via a shared decomposedParentIds() helper (matching
// readyLeafBeads()'s existing structural exclusion), so closedCount alone
// carries the scope-widening's benefit while exit timing is unchanged from
// before 66u.1 and still backstopped by the pre-existing, scope-independent
// stillOpenVerifyIds/verifyEverIds mechanism (apra-fleet-jfo). All
// verify-closure freshness checks (including the new counters) now read a
// single fresh `bd list --status=closed` snapshot per check instead of the
// separately-cached fetchAllBeadsShared(), which is not refreshed by a
// bdListScoped call and can go stale for a full cycle when no dolt sync
// remote is configured (the integ runner's own `bd close` happens inside an
// agent() dispatch, never through the cache-invalidating command() wrapper).
//
// Scenario (a) reproduces the real incident shape end-to-end: a single-child
// epic whose child closes and makes it verify-eligible, and which is
// deliberately NOT closed by the mocked Integ Test dispatch until its THIRD
// dispatch -- exactly the cycle at which the pre-fix code's staleCycles would
// already have reached the stall limit, since closedCount never saw the
// closure and verifyEverIds (monotone) had already credited its one-time
// high-water bump on the first verify cycle. The two withheld dispatches are
// infra dispatch failures (dispatch and resume both die with no verdict):
// they make no progress, and they neither count toward nor reset the
// needs-external-evidence carry-over (fleet-sprint/verify-carry-over.mjs,
// NEEDS_EXTERNAL_EVIDENCE_CYCLE_LIMIT 2). That keeps the bead dispatched a
// third time, and keeps a pre-fix run (closure invisible, so the closing
// pass reads as inconclusive) from tripping the carry-over, whose progress
// credit would otherwise mask the false stall. Asserts the sprint completes
// cleanly instead of falsely aborting; it fails with StalledSprintError when
// bdListScoped's scope drops a childful target's own id again.
//
// Scenario (b) covers a genuine "the verifier never closes it" shape (routed
// beads dispatched repeatedly, never closed, no gap bug). It used to stall
// with SPRINT_STALLED naming the verifier; it is now the
// needs-external-evidence carry-over: dispatched to verify at most the
// limit, then the run goes on to Final Review with the verdict forced FAIL
// and the bead named, still open. Deliberate policy change.
//
// Scenario (c) covers acceptance criterion 3, previously dropped for being
// too fragile under title-substring prompt matching: a sprint that stalls for
// a genuinely UNRELATED reason (a sibling task permanently blocked on an
// out-of-scope dependency that never closes) AFTER a real, earlier
// verify-closure (a childful sub-target, closed for real by Integ Test in an
// earlier cycle) must NOT blame the verifier. Built entirely on explicit
// bead-id parsing of the runner's own "verification-closure: <ids>." prompt
// clause and a plain dispatch counter -- no title-substring matching, which
// is what made the earlier attempt cross-talk across batched dispatch
// prompts.

function parseAssignedIds(prompt) {
    const match = prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
}

function parseVerifyIds(prompt) {
    const match = prompt.match(/verification-closure:\s*([^.]+)\./);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
}

async function closingDoerHandler({ opts, tempDir }) {
    const ids = parseAssignedIds(opts.prompt);
    for (const id of ids) {
        await runCmd(`bd close ${id} --reason "Done"`, tempDir);
    }
    return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Closed for real.' }) }] };
}

const approvingReviewerHandler = async () => ({
    content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }]
});

test('mock sprint: a same-cycle Integ Test closure of a childful verify-routed target (the sprint epic itself) is credited to that cycle\'s progress score, avoiding a false stall', async () => {
    await withScenarioMarkers('66u.3 (a): verify-close credited, no false stall', async () => {
        let epicVerifyDispatchCount = 0;
        let infraFailedDispatches = 0;
        const stalled = await runDevelopLoopScenario('66u3a', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: closes normally' }],
            maxCycles: 5,
            withRunbooks: true,
            doerHandler: closingDoerHandler,
            reviewerHandler: approvingReviewerHandler,
            integHandler: async ({ opts, tempDir, epicBead }) => {
                const verifyIds = parseVerifyIds(opts.prompt);
                if (verifyIds.includes(epicBead.id)) {
                    // A resume restates the scope; count each cycle's
                    // dispatch once.
                    const isResume = opts.prompt.startsWith('Continue the integration test run');
                    if (!isResume) epicVerifyDispatchCount++;
                    // Deliberately withhold the real closure for the first
                    // two dispatches -- both lost to an infra fault -- then
                    // close on the third, the exact cycle the pre-fix code's
                    // stall net would already have tripped on (see header
                    // comment).
                    if (epicVerifyDispatchCount <= 2) {
                        infraFailedDispatches++;
                        return {
                            content: [{ text: 'command killed after inactivity timeout (no output)' }],
                            structuredContent: { isError: true, reason: 'dispatch_failed' },
                        };
                    }
                    await runCmd(`bd close ${epicBead.id} --reason "Verified"`, tempDir);
                    return {
                        content: [{
                            text: JSON.stringify({
                                featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [],
                                summary: `Verified and closed ${epicBead.id} on dispatch ${epicVerifyDispatchCount}.`,
                            })
                        }]
                    };
                }
                return {
                    content: [{
                        text: JSON.stringify({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'Nothing to verify this cycle.' })
                    }]
                };
            },
        });

        check(
            !stalled.error,
            `Expected the sprint to complete cleanly (the epic's own verify-closure, even withheld across two prior dispatches, must be credited so staleCycles never reaches the limit), got: ${stalled.error ? stalled.error.constructor.name + ': ' + stalled.error.message : 'none'}`
        );
        check(epicVerifyDispatchCount >= 3, `Expected the epic to have been dispatched to verify at least 3 times (scenario setup check), got ${epicVerifyDispatchCount}`);
        check(infraFailedDispatches >= 2, `Expected the first two verify dispatches to fail on infra (scenario setup check), got ${infraFailedDispatches}`);
        check(
            stalled.logs.some((m) => m.includes('Integration tests INCONCLUSIVE this cycle')),
            'Expected the infra-failed verify dispatches to be recorded INCONCLUSIVE (scenario setup check)'
        );
        const epic = stalled.finalBeadsById.get(stalled.epicBeadId);
        check(epic && epic.status === 'closed', `Expected the epic (childful verify-routed target) to be closed in final bd state, got status=${epic ? epic.status : 'MISSING'}`);
    });
});

test('mock sprint: verify-routed beads dispatched repeatedly with zero closures and no gap bug are carried over as needs-external-evidence (FAIL), not stalled', async () => {
    await withScenarioMarkers('66u.3 (b): genuine verifier failure -> needs-external-evidence carry-over', async () => {
        let epicVerifyDispatchCount = 0;
        const stalled = await runDevelopLoopScenario('66u3b', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: closes normally' }],
            maxCycles: 5,
            withRunbooks: true,
            doerHandler: closingDoerHandler,
            reviewerHandler: approvingReviewerHandler,
            // The verifier NEVER closes the routed target, every cycle it is
            // named -- a genuine "verifier is failing" shape, not a
            // bookkeeping gap.
            integHandler: async ({ opts, epicBead }) => {
                if (parseVerifyIds(opts.prompt).includes(epicBead.id)) epicVerifyDispatchCount++;
                return {
                    content: [{
                        text: JSON.stringify({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'Verified but did not close anything (simulated verifier failure).' })
                    }]
                };
            },
        });

        check(!(stalled.error instanceof StalledSprintError), `Expected no StalledSprintError, got: ${stalled.error ? stalled.error.constructor.name + ': ' + stalled.error.message : 'no error'}`);
        check(!stalled.error, `Expected the run to finish, got: ${stalled.error ? stalled.error.constructor.name + ': ' + stalled.error.message : 'none'}`);
        check(epicVerifyDispatchCount === 2, `Expected the epic dispatched to verify exactly the carry-over limit (2) times, got ${epicVerifyDispatchCount}`);
        check(stalled.result && stalled.result.verdict === 'FAIL', `Expected verdict FAIL, got ${stalled.result && stalled.result.verdict}`);
        const carried = (stalled.result && stalled.result.verifyCarryOver) || [];
        check(
            carried.some((e) => e.id === stalled.epicBeadId && e.kind === 'needs-external-evidence'),
            `Expected the epic carried over as needs-external-evidence, got ${JSON.stringify(carried)}`
        );
        const epic = stalled.finalBeadsById.get(stalled.epicBeadId);
        check(epic && epic.status !== 'closed', 'Expected the carried-over epic to stay open');
    });
});

test('mock sprint: a genuine stall for an unrelated reason, after a real earlier verify-closure, does not blame the verifier', async () => {
    await withScenarioMarkers('66u.3 (c): unrelated stall after real verify-closure -> no verifier blame', async () => {
        let subTargetId = null;
        let subTargetChildId = null;
        let blockerBeadId = null;

        const stalled = await runDevelopLoopScenario('66u3c', {
            members: ['local'],
            // tasks[0] = closes normally (leaf). tasks[1] = permanently
            // blocked (leaf, unmet dependency on an out-of-scope bead that
            // is never touched by this sprint). tasks[2] = childful
            // sub-target -- gets its own child below, becomes verify-eligible
            // once that child closes, and IS genuinely closed by Integ Test.
            taskSpecs: [
                { title: 'Task: closes normally' },
                { title: 'Task: permanently blocked' },
                { title: 'Task: childful sub-target, closes via verify' },
            ],
            maxCycles: 6,
            withRunbooks: true,
            beforeSprint: async ({ tempDir, runCmd: run, tasks }) => {
                subTargetId = tasks[2].id;
                const blockedTaskId = tasks[1].id;

                // An out-of-scope bead (no --parent under the epic) that this
                // sprint never touches -- gives tasks[1] a real, permanent,
                // unmet `blocks` dependency without needing any special-case
                // deadlock-detector behavior.
                const blockerRes = await run('bd create "Out-of-scope blocker, never closes" -d "Deliberately never touched by this sprint." --silent', tempDir);
                blockerBeadId = blockerRes.stdout.trim();
                await run(`bd dep add ${blockedTaskId} ${blockerBeadId}`, tempDir);

                // A genuine child of tasks[2], making it a childful sub-target
                // exactly like the sprint epic itself in scenario (a).
                const childRes = await run(`bd create "Sub-target child, closes normally" -d "Scenario task." --silent`, tempDir);
                subTargetChildId = childRes.stdout.trim();
                await run(`bd update ${subTargetChildId} --parent ${subTargetId}`, tempDir);
            },
            doerHandler: closingDoerHandler,
            reviewerHandler: approvingReviewerHandler,
            integHandler: async ({ opts, tempDir }) => {
                const verifyIds = parseVerifyIds(opts.prompt);
                if (verifyIds.includes(subTargetId)) {
                    await runCmd(`bd close ${subTargetId} --reason "Verified"`, tempDir);
                    return {
                        content: [{
                            text: JSON.stringify({
                                featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [],
                                summary: `Verified and closed ${subTargetId}.`,
                            })
                        }]
                    };
                }
                return {
                    content: [{
                        text: JSON.stringify({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'Nothing to verify this cycle.' })
                    }]
                };
            },
        });

        // The permanently-blocked sibling can never move and nothing else can
        // progress: the run ends at the first no-progress cycle with a typed
        // carry-over (apra-fleet-zrjl.1) naming it, instead of burning cycles
        // until the stall abort. Either way the cause is the sibling, and the
        // verifier (which genuinely closed the sub-target) is never blamed.
        check(!stalled.error, `Expected the run to finish with a no-progress carry-over, got: ${stalled.error ? stalled.error.constructor.name + ': ' + stalled.error.message : 'none'}`);
        check(stalled.result && stalled.result.exitReason === 'no-progress', `Expected exitReason no-progress, got ${JSON.stringify(stalled.result && stalled.result.exitReason)}`);
        const blockedTaskId = stalled.tasks.find((t) => t.title === 'Task: permanently blocked').id;
        check(
            (stalled.result.carryOver || []).some((e) => e.id === blockedTaskId),
            `Expected the permanently-blocked sibling ${blockedTaskId} named in the carry-over, got ${JSON.stringify(stalled.result.carryOver)}`
        );
        check(stalled.result.verdict === 'FAIL', `Expected verdict FAIL, got ${stalled.result.verdict}`);
        check(
            !/the verifier may be failing/.test(stalled.result.notes || ''),
            `Expected the verdict notes to NOT blame the verifier -- got: ${stalled.result.notes}`
        );
        const subTarget = stalled.finalBeadsById.get(subTargetId);
        check(subTarget && subTarget.status === 'closed', `Expected the verify-routed sub-target to be closed in final bd state (proving the earlier real verify-closure genuinely happened), got status=${subTarget ? subTarget.status : 'MISSING'}`);
    });
});
