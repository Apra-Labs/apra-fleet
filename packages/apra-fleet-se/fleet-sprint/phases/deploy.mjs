// =============================================================================
// PHASE MODULE: Deploy (apra-fleet-3swo.6.5).
//
// The SIXTH of runSprintCycle's twelve phase() boundaries -- the per-cycle
// deploy of the branch's work to a TEST environment, so the Integ Test phase
// that follows has something real to test against. Moved verbatim out of
// runner.js: the prompt text, the resume prompt, the role labels, the failure
// log line and the deployFailures record are byte-identical to the inline
// version, so the golden transcript is unchanged. Move-only, no behaviour
// change.
//
// WHERE THIS PHASE STARTS AND STOPS. It is the body of runSprintCycle's
// `if (hasDeploy)` branch, and nothing else. The `probeFileExists('deploy.md')`
// probe that produces `hasDeploy`, its `hasPlaybook` sibling (which gates the
// NEXT phase, not this one), the `let deployedThisCycle = false` declaration
// and the `else` branch's "Skipping Deploy Phase" log all stay in runner.js:
// the probe decides WHETHER this phase runs at all, and the flag it produces
// is read much later by Cycle Evaluation. Same boundary rule as
// ./replan.mjs's `if (eligibleReplan.length > 0)` branch.
//
// EXPLICIT STATE, NOT A CLOSURE. The inline version read its inputs off the
// enclosing runSprintCycle scope; they arrive as one explicit state argument
// now. `deployFailures` is an array this phase PUSHES to -- runner.js never
// reassigns that binding, so passing the array itself is exactly equivalent to
// the closure it replaces and the Cycle Evaluation/Final Review sections read
// every entry back off their own binding. `deployedThisCycle` is genuinely
// REASSIGNED, so it is passed in and returned instead; the caller's
// destructuring assignment restores it.
//
// WHY THE runSprintCycle LOCALS ARE INJECTED. getMemberForRole,
// ensureUnattendedAuto, ensureDeployPermissions and sprintSelfIdLine are all
// runSprintCycle-scoped (the last two are context-overridable seams), so
// there is nothing to import -- they come through the state argument, the same
// way ./develop.mjs takes its runner-owned helpers.
//
// GUARD COVERAGE: registered as 'phases/deploy.mjs' in ../guarded-modules.mjs.
// It carries NO command() call site of its own -- its only repo-side effect is
// the deployer dispatch's own read-side bracket, owned by the 'deployer' row
// of ../role-policies.mjs -- plus the ONE dispatchRole call site for the
// deployer ladder, which is exactly what dispatch-safety-guard and the phase 3
// dispatch census must keep seeing after the slice.
// =============================================================================

import { dispatchRole, secondaryMaxTurns } from '../dispatch-role.mjs';

// =============================================================================
// DEPLOY-FAILURE VERDICT GATE (apra-fleet-b4g.102.1).
//
// A cycle whose deploy FAILED skipped Integration Test, so nothing this cycle
// ever exercised the deployed build. Cycle Evaluation used to exit as
// "satisfied" on 0 open beads + an APPROVED review regardless, and the Final
// Review's LLM verdict was the only thing standing between that and a [PASS]
// PR. The rule is now enforced by the orchestrator, not left to the LLM:
//
//   * Cycle Evaluation never exits as satisfied (goal-priority exit OR the
//     root/target-already-closed exit) while the LATEST cycle's deploy failed.
//     It re-attempts the deploy in another cycle while the cycle budget
//     (maxCycles) and DEPLOY_RETRY_CYCLE_LIMIT both allow.
//   * When that budget is exhausted, the loop ends and the sprint verdict is
//     forced to FAIL (deliberately FAIL, not INCONCLUSIVE: Publish PR's title
//     and the run status are PASS/FAIL only, and an unverified build is a
//     failed gate, not an undecided one). The reason names the cycle and the
//     deployer's notes, and is prepended to the verdict notes so it reaches
//     the PR title ([FAIL]), the PR body and the sprint analysis doc.
//
// A sprint with no deploy.md never records a deploy outcome
// (lastDeployFailure stays null), so none of this changes its behaviour.
// =============================================================================

/**
 * Consecutive cycles that may each end "otherwise satisfied but the deploy
 * failed" before Cycle Evaluation stops re-attempting the deploy and exits to
 * the finish phases with a forced FAIL. Bounded by maxCycles as well.
 */
export const DEPLOY_RETRY_CYCLE_LIMIT = 3;

/**
 * The latest cycle's deploy outcome, as the gate reads it.
 *
 * @param {{ hasDeploy: boolean, deployedThisCycle: boolean, cycle: number,
 *   deployFailures: Array<{cycle: number, notes: string}> }} opts
 * @returns {{cycle: number, notes: string} | null} The failure record when a
 *   deploy.md exists and this cycle's deploy failed; null when it succeeded or
 *   no deploy was attempted (no deploy.md).
 */
export function latestDeployFailure({ hasDeploy, deployedThisCycle, cycle, deployFailures, deploySetAside = null }) {
    if (!hasDeploy || deployedThisCycle) return null;
    const rec = [...deployFailures].reverse().find((f) => f && f.cycle === cycle);
    if (rec) return { cycle, notes: rec.notes != null ? String(rec.notes) : '(deployer returned no notes)' };
    // No deployer ran this cycle because deploy is set aside for the run (see
    // DEPLOY SET-ASIDE below): the failure is still the set-aside one.
    if (deploySetAside) return { cycle, notes: formatDeploySetAsideNotes(deploySetAside) };
    return { cycle, notes: '(deployer returned no notes)' };
}

// =============================================================================
// DEPLOY SET-ASIDE.
//
// A deploy that fails at the deploy.md Permissions check (deployer Step 0a: no
// deploy command ran) fails identically every cycle until an operator grants
// the missing permission, so re-dispatching the deployer only burns a turn.
// The deployer marks that stop with the structured `failedStep: 'permissions'`
// field (never inferred from its notes); runDeployPhase then records
// `sprintState.deploySetAside` = { reason, notes, cycle } (cycle = first seen)
// and the cycle loop does not dispatch the deployer again this run. The
// failure itself still goes onto deployFailures, so the verdict gate above
// keeps working; later cycles report it through latestDeployFailure's
// `deploySetAside` fallback. Any other failure (field absent, or a deploy
// command ran) keeps the normal per-cycle retry.
// =============================================================================

/** The structured deployer failedStep value that sets deploy aside for the run. */
export const DEPLOY_PERMISSIONS_FAILED_STEP = 'permissions';

/**
 * Notes for a cycle whose deploy was not dispatched because it is set aside.
 *
 * @param {{ reason: string, cycle: number }} setAside
 * @returns {string}
 */
export function formatDeploySetAsideNotes(setAside) {
    return `deploy not dispatched -- set aside for this run since C${setAside.cycle}: ${setAside.reason}`;
}

/**
 * One-line reason naming the deploy failure; used in the cycle-loop log, the
 * forced verdict notes and therefore the PR body.
 *
 * @param {{cycle: number, notes: string}} failure
 * @returns {string}
 */
export function formatDeployFailureReason(failure) {
    return `Deploy FAILED in the last cycle (C${failure.cycle}), so Integration Test never ran against the ` +
        `deployed build and this sprint cannot PASS. Deployer notes: ${failure.notes}`;
}

/**
 * Applies the gate to the Final Review verdict. Returns a NEW verdict object
 * (never mutates the dispatch result). With no failure, returns the input
 * unchanged. With a failure, the verdict is FAIL and the notes start with the
 * reason; an LLM PASS is overridden, an LLM FAIL keeps its own notes after it.
 *
 * @param {object} verdictResult Final Review verdict ({verdict, notes, ...}).
 * @param {{cycle: number, notes: string} | null} failure
 * @returns {object}
 */
export function applyDeployFailureVerdictGate(verdictResult, failure) {
    if (!failure) return verdictResult;
    const reason = formatDeployFailureReason(failure);
    const prior = verdictResult && typeof verdictResult.notes === 'string' ? verdictResult.notes : '';
    const overridden = !verdictResult || verdictResult.verdict === 'PASS';
    return {
        ...(verdictResult || {}),
        verdict: 'FAIL',
        notes: `${reason}` +
            (overridden ? ' (Final Review returned PASS; the orchestrator overrode it to FAIL.)' : '') +
            (prior ? `\n\n${prior}` : ''),
    };
}

// =============================================================================
// IN-CYCLE DEPLOY RETRY.
//
// A deploy that failed when nothing is left to develop used to cost a whole
// new cycle (Route, Plan, an empty Develop, Deploy) just to try the deploy
// again. Now the deploy runs once more in the same cycle -- but only after
// deploy.md's Teardown ran and passed, since a half-started instance would
// make the retry fail the same way (a held port, a stale pid file). A deploy
// set aside for the run (Permissions pre-step) is never retried, and a target
// without a runnable Teardown keeps the old per-cycle behaviour.
// =============================================================================

/**
 * Whether a failed deploy is retried once in the same cycle (the caller still
 * requires the teardown after the failed attempt to pass).
 *
 * @param {{ deployedThisCycle: boolean, nothingLeftToDevelop: boolean,
 *   deploySetAside: object|null, teardownRunnable: boolean, stopped: boolean, unreported?: boolean }} opts
 *   unreported: the deployer gave no report (an outage, a timeout). That is no
 *   failed deploy; a later cycle tries again, as it does without a Teardown.
 * @returns {boolean}
 */
export function shouldRetryDeployInCycle({ deployedThisCycle, nothingLeftToDevelop, deploySetAside, teardownRunnable, stopped, unreported = false }) {
    return !deployedThisCycle && !unreported && !!nothingLeftToDevelop && !deploySetAside && !!teardownRunnable && !stopped;
}

/**
 * END RULE: the deploy failed twice in one cycle -- the attempt and its
 * in-cycle retry (shouldRetryDeployInCycle) -- with nothing left to develop
 * (no ready bead before the deploy, and no open bead at goal outside the
 * verify set after it).
 * A retry the deployer gave no report for does not count: an outage passes.
 * Otherwise no later cycle can change that, so the sprint ends now as not passed,
 * naming the deploy failure; the work stays on its branch (nothing is
 * reverted). The caller exits the cycle loop to the finish phases, where
 * the deploy-failure verdict gate forces FAIL. Kept in this one function
 * and its one call site so it can be changed on its own.
 *
 * @returns {{ reason: string }|null}
 */
export function repeatedDeployFailureEnd({ deployRetriedThisCycle, lastDeployFailure, nothingLeftToDevelop, developableOpenIds = [], unreported = false }) {
    if (!deployRetriedThisCycle || unreported || !lastDeployFailure || !nothingLeftToDevelop) return null;
    // Open work at goal outside the verify set (a blocked bead, a bug that
    // needs planning) can still move: the existing bounded paths handle it.
    if (Array.isArray(developableOpenIds) && developableOpenIds.length > 0) return null;
    return {
        reason: `the deploy failed twice in cycle ${lastDeployFailure.cycle} (the attempt and its retry after a teardown that passed) ` +
            `with nothing left to develop. ${formatDeployFailureReason(lastDeployFailure)}`,
    };
}

/**
 * Runs the per-cycle Deploy phase.
 *
 * @param {object} state Explicit phase state; see this file's header.
 * @returns {Promise<{ deployedThisCycle: boolean }>} Whether the deploy
 *   reported success this cycle -- the gate the Integ Test phase and Cycle
 *   Evaluation both read. A failure is ALSO pushed onto the caller's
 *   `deployFailures` array in place (see header).
 */
export async function runDeployPhase({
    // Presentation + dispatch seams.
    phase,
    log,
    dispatchCtx,
    // Sprint identity/config.
    cycle,
    sprintSelfIdLine,
    // runSprintCycle-scoped locals, injected rather than imported (see header).
    getMemberForRole,
    ensureUnattendedAuto,
    ensureDeployPermissions,
    // Per-sprint state; `deploySetAside` is recorded on it (see DEPLOY
    // SET-ASIDE above).
    sprintState,
    // Mutated in place; reassigned and returned, respectively (see header).
    deployFailures,
    deployedThisCycle,
    // True when the engine runs deploy.md's Teardown itself this sprint
    // (../teardown.mjs): the deployer is then told not to tear down.
    engineTeardown = false,
}) {
    phase(`Deploy C${cycle}`);
    await ensureUnattendedAuto(getMemberForRole('deployer'));
    await ensureDeployPermissions(getMemberForRole('deployer'));
    let deployResult;
    // Turn budget for the deployer, with the same-session
    // turn-exhaustion resume below: a source-build fallback deploy runs
    // npm ci plus two builds, comfortably beyond a small default budget.
    // A sprint-dispatched deploy is ALWAYS for integration/regression
    // testing, never a production rollout. Saying only "deploy to test
    // env" left the mode to inference: a target whose deploy.md offers
    // a production path that restarts a shared, OS-supervised singleton
    // had that path picked by default, and every deploy in the sprint
    // failed. So the prompt states the PURPOSE and asks the deployer to
    // use a sandbox/isolated mode IF the target's own deploy.md defines
    // one. This engine is generic (fleet-e2e-toy, Docker, k8s targets
    // all run through here): it never names a section, env var, file
    // or tool a target's deploy.md must contain -- those mechanics
    // belong to the target repo's runbook.
    //
    // The instance must SURVIVE this phase: Integration Test runs after
    // Deploy and is the phase that tests against it, so the deployer
    // leaves it running. When deploy.md's Teardown is runnable the engine
    // itself runs it after the integration test (../teardown.mjs), also
    // after a failed deploy, and the deployer tears nothing down; otherwise
    // the deployer tears down what it started only if the deploy fails.
    //
    // sprintSelfIdLine is not decoration: deploy.md's active-sprints
    // gate stops for any foreign reservation, so a prompt that omits
    // the sprint's OWN id makes the deploy self-block. That is why the
    // 'deployer' policy row records a 'sprint-self-id-in-prompt'
    // preDispatch step -- the engine VERIFIES the id is really in the
    // prompt before dispatching, rather than trusting this string to
    // stay assembled correctly.
    const deployerPrompt =
        'Deploy to test env using deploy.md.\n' +
        `${sprintSelfIdLine}\n` +
        "Use it for deploy.md's active-sprints gate: a reservation whose sprintId is EXACTLY " +
        'this string is your own sprint, not a foreign one, so the deploy proceeds. Stop only ' +
        'for a reservation with a different sprintId.\n' +
        'This deploy is for INTEGRATION/REGRESSION TESTING, not a production rollout. If deploy.md ' +
        'distinguishes a sandbox/isolated deploy mode for testing from its production deploy, use ' +
        'that mode; otherwise follow deploy.md as written.\n' +
        (engineTeardown
            ? 'Leave what you deployed RUNNING when you return, also when the deploy fails: the integration test ' +
              "that follows locates it from the sprintId above (per the repo's own runbook), and after the test the " +
              "sprint engine itself runs deploy.md's Teardown. Do not tear it down yourself."
            : 'If you stood up an isolated test instance, leave it RUNNING when you return: the test phase ' +
              "that follows locates it from the sprintId above (per the repo's own runbook) and owns its " +
              'teardown. Tear down what you started only if the deploy itself fails.') +
        '\n"This run" in your rules means this sprint (the sprintId above): an instance an earlier deploy of the ' +
        "same sprintId started is this run's own.";
    // apra-fleet-3swo.5.7: the deployer ladder -- its dispatch, its
    // read-side git-sync bracket, its max_turns-exhaustion resume at
    // doubled turns, its one bounded LLM-auth self-heal (so the NEXT
    // cycle's deploy is not walled off identically) and its
    // deployed:false degrade -- is now the 'deployer' row of
    // fleet-sprint/role-policies.mjs, executed by dispatchRole.
    const deployOutcome = await dispatchRole(dispatchCtx, 'deployer', {
        prompt: deployerPrompt,
        resumePrompt: 'Continue the deploy exactly where you left off in this same session -- do not restart deploy.md from the top if steps already completed. Finish the remaining steps and the smoke test, and return your final report now.',
        roleLabel: 'Deployer',
        resumeLabel: `Deploy (resume, max_turns=${secondaryMaxTurns('deployer')})`,
    });
    deployResult = deployOutcome.value;
    // No duplicate log() dump -- see dispatchReview() for why.
    deployedThisCycle = deployResult.deployed === true;
    if (!deployedThisCycle) {
        deployFailures.push({ cycle, notes: deployResult.notes });
        log(`Deploy FAILED this cycle (C${cycle}): ${deployResult.notes}. Skipping Integration Test phase.`);
        if (deployResult.failedStep === DEPLOY_PERMISSIONS_FAILED_STEP && sprintState && !sprintState.deploySetAside) {
            sprintState.deploySetAside = {
                reason: 'deployer stopped at the deploy.md Permissions check before running any deploy command',
                notes: deployResult.notes,
                cycle,
            };
            log(
                `Deploy SET ASIDE for the rest of this run (first seen C${cycle}): ${sprintState.deploySetAside.reason}. ` +
                'Not dispatching the deployer again this run -- grant the missing permission(s) and re-trigger the sprint.'
            );
        }
    }

    return { deployedThisCycle, unreported: deployOutcome.degraded === true };
}
