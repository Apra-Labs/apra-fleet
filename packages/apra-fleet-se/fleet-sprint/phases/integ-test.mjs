// =============================================================================
// PHASE MODULE: Integ Test (apra-fleet-3swo.6.8).
//
// The SEVENTH of runSprintCycle's twelve phase() boundaries -- the per-cycle
// integration-test pass against the build the Deploy phase just stood up. It
// scopes the run (this cycle's open features plus the verify-set beads whose
// children have ALL closed), dispatches the integ-test-runner ladder, records
// the verdict -- PASSED, FAILED or INCONCLUSIVE, the last being an infra
// dispatch failure that produced no verdict at all -- and returns the gap
// bugs it filed. Moved verbatim out of runner.js: every prompt, log line,
// dispatch option, branch and bd command is byte-identical to the inline
// version, so the golden transcript is unchanged.
//
// The verify-fail bounce cap on those gap bugs lives in this file too
// (applyVerifyGapAccounting, exported below) but is NOT called from the
// phase: runner.js calls it after Cycle Evaluation's backlog D-pull, because
// the integ runner's new bug beads reach the backlog clone only through that
// pull when the integ runner is a different member (see its doc comment).
//
// WHERE THIS PHASE STARTS AND STOPS. It is the body of runSprintCycle's
// `if (hasPlaybook && deployedThisCycle)` branch, and nothing else. The two
// `probeFileExists` runbook probes that produce `hasPlaybook`/`deployedThisCycle`,
// the `let verifySetForIntegTest = []` declaration hoisted ABOVE that `if`
// (apra-fleet-66u.2 -- Cycle Evaluation reads it whether or not this phase
// ran) and both `else` branches' "Skipping Integration Test Phase" log lines
// all stay in runner.js: the probes decide WHETHER this phase runs at all, and
// the flags they produce are read by phases this one does not own. Same
// boundary rule as ./deploy.mjs's `if (hasDeploy)` branch and ./replan.mjs's
// `if (eligibleReplan.length > 0)` one. The trailing `await updateDashboard()`
// IS part of this phase -- unlike Review's, it is the last statement of the
// phase's own branch body rather than the surrounding loop's continue/break
// decision.
//
// EXPLICIT STATE, NOT A CLOSURE -- AND WHY THREE VALUES COME BACK. The inline
// version read its inputs off the enclosing runSprintCycle scope; they arrive
// as one explicit state argument now. What this phase writes is mostly
// MUTATED IN PLACE on objects the caller still holds -- `integFailures` (an
// array it pushes a FAILED/INCONCLUSIVE record onto), `verifyEverIds` (the
// monotone Set feeding the stall-abort's still-open-verify report) --
// which is exactly equivalent to the closure it replaces, because runner.js
// never reassigns those bindings either.
//
// Three values are genuinely REASSIGNED rather than mutated, so they cannot
// travel that way and are returned instead: `verifySetForIntegTest` (reset to
// [] then re-derived from classifyVerifySet every dispatch attempt, and read
// afterwards by Cycle Evaluation's verifyDispatchAttempts/verifyDispatchClosures
// tracking), `integTestRunnerDispatchCount` and `integTestRunnerSpend` (the two
// per-phase cost accumulators buildCostAnalysis() reports at Harvest time).
// All three are also passed IN, so the caller's single destructuring
// assignment restores them and no `if` is needed at the call site.
//
// WHY SOME HELPERS ARE INJECTED RATHER THAN IMPORTED. bdListScoped,
// fetchAllBeadsShared, updateDashboard, getMemberForRole, ensureUnattendedAuto,
// ensureDeployPermissions, budget and (for applyVerifyGapAccounting)
// VERIFY_GAP_LIMIT are all runSprintCycle-scoped (several of them
// context-overridable seams), so there is nothing to import. parseBdJson
// (applyVerifyGapAccounting) is exported BY runner.js; importing it here
// would make phases/integ-test.mjs <-> runner.js a circular pair for the sake
// of one helper, so it comes through the state argument instead -- the same
// rule ./plan.mjs's, ./develop.mjs's and ./review.mjs's headers state. The one
// dependency that lives in a real sibling module -- classifyVerifySet from
// ../beads-scope.mjs -- is imported directly, even though runner.js also
// re-exports it.
//
// GUARD COVERAGE: registered as 'phases/integ-test.mjs' in
// ../guarded-modules.mjs. It took TWO member_name-bearing command() call sites
// out of runner.js -- the bounce cap's `bd show <bugId> --json` parent lookup
// and its `bd update <parentId> --status=deferred --append-notes` deferral --
// plus the ONE dispatchRole call site for the integ-test-runner ladder, which
// is exactly what dispatch-safety-guard and the phase 3 dispatch census must
// keep seeing after the slice. Both command() call sites now live in
// applyVerifyGapAccounting, still in this file.
// =============================================================================

import { dispatchRole, secondaryMaxTurns } from '../dispatch-role.mjs';
import { classifyVerifySet, LIVE_EVIDENCE_LABEL } from '../beads-scope.mjs';
import { markBounceCapDeferral, markReopenGuardCarryOver } from '../verify-carry-over.mjs';
import {
    reopenCommitLogCommand, parseReopenCommitLog, implicatedCommits, reopenRefusalNote, reopenGuardExemption,
} from '../verify-reopen-guard.mjs';
import { stageCommandBodyMemberSide } from '../member-provisioning.mjs';
import { removeStagedBody } from '../decisions.mjs';

/**
 * The verify clause of the integ-test-runner dispatch prompt: names every
 * verify-routed bead (classifyVerifySet) and says how to close it or report a
 * gap. With no verification-only leaf in the set the text is the historical
 * all-children-closed wording, byte for byte. When the set holds marked
 * childless leaves (LIVE_EVIDENCE_LABEL), the opening no longer claims every
 * bead has closed children, and a closing sentence names the leaves and what
 * a gap bug under one does: it makes the leaf a parent with an open child,
 * which deliberately routes it back to development; once that gap's work
 * closes it returns to verification. The id list always sits between
 * "verification-closure: " and ". For each," (test/helpers/verify-clause.mjs).
 *
 * @param {{ verifyIds: string[], leafVerifyIds?: string[], fallbackParentId: string }} opts
 * @returns {string} '' when there is nothing to verify
 */
export function buildIntegVerifyClause({ verifyIds, leafVerifyIds = [], fallbackParentId }) {
    const ids = Array.isArray(verifyIds) ? verifyIds : [];
    if (ids.length === 0) return '';
    const idSet = new Set(ids);
    const leaves = (Array.isArray(leafVerifyIds) ? leafVerifyIds : []).filter((id) => idSet.has(id));
    const parents = ids.filter((id) => !leaves.includes(id));
    const opening = leaves.length === 0
        ? ` Additionally, these bead(s) have ALL their children closed and await `
        : ` Additionally, these bead(s) await `;
    const body =
        `verification-closure: ${ids.join(', ')}. For each, verify against the ` +
        `deployed build per the playbook. If your pass shows the underlying work holds (the ` +
        `defect no longer reproduces, or the feature behaves as specified), close it (bd close) ` +
        `with a note citing the commands run and the observed output. If it does NOT hold, leave ` +
        `it open and file a bug describing the gap with evidence, parented under THAT bead ` +
        `specifically (--parent <that bead's own id>${fallbackParentId ? `, NOT ${fallbackParentId}` : ''}) -- filing it under ` +
        `the right parent is required so the gap is correctly attributed and that parent is ` +
        `re-routed to development next cycle instead of staying stuck in verify.`;
    if (leaves.length === 0) return opening + body;
    const leafSentence =
        ` Of these, ${leaves.join(', ')} ${leaves.length === 1 ? 'is a childless verification-only bead' : 'are childless verification-only beads'} ` +
        `labelled ${LIVE_EVIDENCE_LABEL}: there is nothing left to implement, only live evidence from ` +
        `this pass to collect` +
        (parents.length > 0 ? `; the others (${parents.join(', ')}) have ALL their children closed` : '') +
        `. A gap bug filed under such a childless bead makes it a parent with an open child, which ` +
        `deliberately routes it back to development; once that gap's work closes it returns to ` +
        `verification. If you can neither confirm nor refute it on this deployment, leave it open ` +
        `with a note saying what evidence is missing and file no bug.`;
    return opening + body + leafSentence;
}

/**
 * Runs the per-cycle Integ Test phase.
 *
 * @param {object} state Explicit phase state; see this file's header.
 * @returns {Promise<{
 *   verifySetForIntegTest: string[],
 *   integTestRunnerDispatchCount: number,
 *   integTestRunnerSpend: number,
 *   integVerifyOutcome: { dispatchedIds: string[], gapParentIds: string[], bugsFiled: string[], namedGaps: Map<string, string>, leftOpenReasons: Map<string, string>, summary: string, inconclusive: boolean },
 * }>} The three REASSIGNED values described in the header, plus this
 *   dispatch's per-verify-bead outcome for the needs-external-evidence count
 *   (its gapParentIds stay empty until the caller runs
 *   applyVerifyGapAccounting() on its bugsFiled after the backlog D-pull).
 *   Every other output of this phase is an in-place mutation of an
 *   array/Set the caller still holds (`integFailures`, `verifyEverIds`).
 */
export async function runIntegTestPhase({
    // Presentation + dispatch seams.
    phase,
    log,
    dispatchCtx,
    // Sprint identity/config.
    cycle,
    targetIssues,
    sprintSelfIdLine,
    // The per-sprint budget meter -- read for this phase's own spend delta.
    budget,
    // Mutated in place; never reassigned by this phase (see header).
    integFailures,
    verifyEverIds,
    // Verify-routed ids carried over as needs-external-evidence
    // (../verify-carry-over.mjs): never dispatched to verify again this run.
    excludedVerifyIds = null,
    // True when the engine runs deploy.md's Teardown itself after this phase
    // (../teardown.mjs): the runner is then not asked to tear the instance down.
    engineTeardown = false,
    // Reassigned, so passed in and returned (see header).
    verifySetForIntegTest,
    integTestRunnerDispatchCount,
    integTestRunnerSpend,
    // runSprintCycle-scoped locals and runner.js-exported helpers, injected
    // rather than imported (see header).
    getMemberForRole,
    ensureUnattendedAuto,
    ensureDeployPermissions,
    bdListScoped,
    fetchAllBeadsShared,
    updateDashboard,
}) {
    phase(`Integ Test C${cycle}`);
    await ensureUnattendedAuto(getMemberForRole('integ-test-runner'));
    await ensureDeployPermissions(getMemberForRole('integ-test-runner'));
    // apra-fleet-nwh.1: snapshot the running total BEFORE this
    // cycle's Integ Test dispatch(es) so the delta after (below) is
    // this phase's own spend, not the whole run's. budget.spent()
    // may be absent on an injected test double; that degrades to
    // "not tracked" exactly like buildCostAnalysis()'s own total
    // spend line already does, never a thrown error.
    const integSpendBefore = typeof budget?.spent === 'function' ? budget.spent() : null;
    integTestRunnerDispatchCount += 1;
    let integResult;
    // Set when the integ dispatch failed for an INFRASTRUCTURE reason
    // (empty_response / inactivity timeout / orphan-recovery timeout)
    // rather than producing a real pass/fail verdict -- recorded as
    // INCONCLUSIVE below instead of a false passed:false FAIL. Carries
    // {reason, message} for the note.
    let integInfraInconclusive = null;
    // apra-fleet-jfo: verifySetForIntegTest is now declared at the
    // outer per-cycle scope (apra-fleet-66u.2, just above this `if`
    // block) rather than here, so the bounce-cap logic after the
    // try/catch AND Cycle Evaluation's dispatch-outcome tracking can
    // both still see it even when the try block throws early or
    // never runs at all. Reset to empty at the top of every dispatch
    // attempt regardless -- an early-thrown dispatch simply skips the
    // bounce-cap block below (its `verifySetForIntegTest.length > 0`
    // guard short-circuits).
    verifySetForIntegTest = [];
    let verifySetIdSet = new Set();
    // apra-fleet-3swo.5.7: the try/catch that used to wrap this whole
    // block was the integ ladder's degrade, which is now the
    // 'integ-test-runner' policy row executed by dispatchRole. Nothing
    // else it covered was ever caught by it: the bd scope reads below
    // throw CommandError, which the old catch's final `else` rethrew
    // anyway, so removing the wrapper changes no failure path.
    // integ-test-runner.md's contract requires "an explicit list of
    // feature ids ... already scoped for you by the orchestrator" as
    // a required input, and forbids the agent from deriving that list
    // itself via a bare, unscoped `bd list --type=feature`. Fetch the
    // scope's open features here and name them explicitly -- always
    // dispatch, even with zero open features this cycle: deploy
    // succeeded and a playbook exists, so this phase runs regardless,
    // per the fixed per-cycle phase sequence every other
    // cycle-evaluation check in this file assumes.
    const openFeatures = await bdListScoped('--type=feature --status=open --json');
    // apra-fleet-jfo: replaces the old bug-only pendingClosureBugs
    // derivation. Any issue_type qualifies (bug, feature, task-parent,
    // epic); classified against the FULL unfiltered project bead list
    // (fetchAllBeadsShared, not a scope-filtered subset) so an
    // out-of-scope open child still blocks eligibility. These beads
    // have no other closure owner: doers refuse non-task beads,
    // reviewers may not close, and the plain feature prompt below only
    // names features -- without this they would linger open at goal
    // priority forever. The integ runner has bead-closing authority
    // and pushBeads: true, so it owns verify-set closure.
    let verifyLeafIdsForIntegTest;
    ({ verifyIds: verifySetForIntegTest, leafVerifyIds: verifyLeafIdsForIntegTest } = classifyVerifySet(await fetchAllBeadsShared(), targetIssues));
    // A verify-routed bead carried over as needs-external-evidence is not
    // re-dispatched: two consecutive passes could neither confirm nor refute
    // it on these members, so another pass only burns a cycle.
    if (excludedVerifyIds && excludedVerifyIds.size > 0) {
        const skipped = verifySetForIntegTest.filter((id) => excludedVerifyIds.has(id));
        if (skipped.length > 0) {
            verifySetForIntegTest = verifySetForIntegTest.filter((id) => !excludedVerifyIds.has(id));
            log(`Integ Test C${cycle}: not re-dispatching ${skipped.length} verify-routed bead(s) carried over as needs-external-evidence: ${skipped.join(', ')}`);
        }
    }
    // apra-fleet-66u.2: a bead can become verify-eligible AFTER
    // this cycle's Route step already ran (e.g. its last child
    // closes during THIS cycle's own Develop/Review, before
    // Deploy/IntegTest) -- this classifyVerifySet call, not the
    // Route step's, is what first discovers it. Feed it into
    // verifyEverIds here too so the exit-gate's
    // stillOpenVerifyIds safety net (further down) never has a
    // same-cycle blind spot for a bead that was genuinely just
    // dispatched to verify but not yet closed.
    for (const id of verifySetForIntegTest) verifyEverIds.add(id);
    verifySetIdSet = new Set(verifySetForIntegTest);
    // Dedupe: a feature already in the verify set gets the stronger
    // verify clause below (real evidence, gap filed under itself), not
    // also the generic "run tests for this feature" line.
    const openFeaturesNotInVerifySet = openFeatures.filter((f) => !verifySetIdSet.has(f.id));
    // Ordinary bugs go under a sprint target, but never under one that is itself
    // awaiting verification: an open child would send it back to development.
    const bugParentId = targetIssues.find((id) => !verifySetIdSet.has(id)) ?? null;
    const verifyClause = buildIntegVerifyClause({
        verifyIds: verifySetForIntegTest,
        leafVerifyIds: verifyLeafIdsForIntegTest,
        fallbackParentId: bugParentId,
    });
    const bugClause = bugParentId
        ? `Add bug beads if needed, filed under --parent ${bugParentId}.`
        : 'Add bug beads if needed, filed without a parent unless it is a gap in a bead named below.';
    // The per-cycle Integ Test phase is FEATURE CLOSURE ONLY:
    // whole-product regression checks belong to the target's
    // regression-test-playbook.md, dispatched once per sprint in
    // Finalization below.
    const featurePrompt = (openFeaturesNotInVerifySet.length > 0
        ? `Run tests using integ-test-playbook.md, for these open feature id(s) only: ` +
          `${openFeaturesNotInVerifySet.map((f) => f.id).join(', ')}. ${bugClause}`
        : `Run tests using integ-test-playbook.md. No open type=feature beads are in scope ` +
          `this cycle -- report nothing to test. ${bugClause}`) + verifyClause +
        // Generic hand-off to a target that deploys an isolated test
        // instance per sprint (see sprintSelfIdLine above): the
        // playbook, not this engine, says how to locate it from the
        // id. When deploy.md's Teardown is runnable the engine tears the
        // instance down after this phase, so the runner must leave it up.
        `\n${sprintSelfIdLine}\n` +
        (engineTeardown
            ? `If this cycle's deploy stood up an isolated test instance for this sprint, the playbook ` +
              `says how to locate it from that id. Leave it running when you return: after this test the ` +
              `sprint engine itself runs deploy.md's Teardown.`
            : `If this cycle's deploy stood up an isolated test instance for this sprint, the playbook ` +
              `says how to locate it from that id; tear it down before you return, pass or fail.`) +
        `\n"This run" in your rules means this sprint (the sprintId above).`;
    // integ-test-runner does NOT touch code (pushCode: false, no git
    // push) but it DOES mutate beads -- it closes passing features
    // and files bug beads -- so it must D-push those mutations
    // (pushBeads: true), a D-push with no git push. G-pull before,
    // no-op G-push after.
    // apra-fleet-3swo.5.7: the integ ladder -- its dispatch, its
    // pushBeads git-sync bracket, its max_turns-exhaustion resume
    // at doubled turns, its ONE bounded infra-failure recovery
    // resume, its auth self-heal and its degrade -- is now the
    // 'integ-test-runner' row of fleet-sprint/role-policies.mjs.
    //
    // WHY THE INCONCLUSIVE PATH IS POLICY DATA. An INFRA dispatch
    // failure (empty_response / inactivity timeout / orphan-recovery
    // timeout) is NOT a test verdict: the runner's CLI died mid-turn
    // or lost its result envelope without ever reporting pass or
    // fail. Recording it as passed:false is a false negative that
    // blocks the sprint's confidence check on an infra fault. The
    // row says this as data: degrade.classifiesInfraFailures makes
    // 'infra' a class of its own, retry.infraResumeAttempts spends
    // ONE session resume trying to recover it (the run may have made
    // real progress and merely lost its envelope, and the resume
    // prompt already restates the full scope), and 'infra' is
    // deliberately absent from degrade.classes so the engine
    // fabricates no report for it -- it returns an `inconclusive`
    // record instead, which is what this call site turns into an
    // INCONCLUSIVE cycle entry below.
    //
    // The max_total_s ceiling is a HARD kill regardless of activity
    // and surfaces as a plain AgentDispatchError, so it gets real
    // headroom (INTEG_MAX_TOTAL_S) while the shorter INACTIVITY
    // timer still kills a genuinely hung runner. Both budgets are
    // named symbolically by the row.
    const integOutcome = await dispatchRole(dispatchCtx, 'integ-test-runner', {
        prompt: featurePrompt,
        // A resumed dispatch DELIVERS A NEW PROMPT ARTIFACT to the
        // member (replacing the original one, e.g. .fleet-task.md),
        // so a bare "continue" resume erases the dispatch's scope
        // from the artifact a contract may treat as its scope source
        // of truth. Every resume prompt that carries per-dispatch
        // scope must restate it.
        resumePrompt:
            'Continue the integration test run exactly where you left off in this same session -- do not restart the playbook or rebuild the sandbox if it is already up. Finish the remaining suites, close passing features / file bugs per your contract, and return your final report now. ' +
            'Your original scope, restated so a resumed dispatch never loses it: ' + featurePrompt,
        roleLabel: 'Integ Test Runner',
        resumeLabel: `Integ Test (resume, max_turns=${secondaryMaxTurns('integ-test-runner')})`,
    });
    integResult = integOutcome.value;
    integInfraInconclusive = integOutcome.inconclusive;
    if (integInfraInconclusive) {
        // integResult is stubbed only so downstream references stay
        // defined; the integInfraInconclusive branch below owns what
        // actually gets recorded.
        integResult = {
            featuresClosed: 0,
            issuesCreated: 0,
            passed: false,
            bugsFiled: [],
            summary: integInfraInconclusive.class === 'schema'
                ? `Integ test runner returned no schema-valid report (${integInfraInconclusive.reason}): ${integInfraInconclusive.message}`
                : `Integ test runner infra dispatch failure (${integInfraInconclusive.reason}): ${integInfraInconclusive.message}`,
        };
    }
    // No duplicate log() dump -- see dispatchReview() for why.
    //
    // Feature closure is judged against the features' own `[test]` tasks
    // in the branch working tree, which is inherently current, so no
    // SHA-freshness gate is needed here.
    //
    // An infra dispatch failure (empty_response / inactivity timeout /
    // orphan-recovery timeout) produced no test verdict at all, and must
    // be recorded INCONCLUSIVE -- tagged and worded distinctly -- so the
    // final reviewer/harvester can tell an infra fault apart from real
    // test evidence, and it is never counted as a genuine pass or fail.
    // Checked BEFORE `passed` because the stubbed integResult carries no
    // meaningful verdict.
    if (integInfraInconclusive) {
        const isSchema = integInfraInconclusive.class === 'schema';
        const inconclusiveNote = isSchema
            ? `INCONCLUSIVE (no verdict was parsed -- the runner never returned a schema-valid report after repair attempts; ${integInfraInconclusive.reason}): ${integInfraInconclusive.message}`
            : `INCONCLUSIVE (infra dispatch failure -- ${integInfraInconclusive.reason}; the member CLI produced no test verdict): ${integInfraInconclusive.message}`;
        integFailures.push({
            cycle, notes: inconclusiveNote, bugsFiled: [], inconclusive: true,
            ...(integInfraInconclusive.candidate !== undefined ? { rawCandidate: integInfraInconclusive.candidate } : {}),
        });
        log(`Integration tests INCONCLUSIVE this cycle (C${cycle}): ${isSchema ? 'schema-repair exhaustion' : 'infra dispatch failure'} (${integInfraInconclusive.reason}) -- not accepted as pass or fail evidence.`);
        if (integInfraInconclusive.candidate !== undefined) {
            log(`Integ test runner raw non-compliant candidate (C${cycle}, for diagnosis): ${integInfraInconclusive.candidate}`);
        }
    } else if (integResult.passed !== true) {
        // Never swallow a failure just because the agent chose to (or
        // didn't) file bugs -- `passed` is the source of truth, checked
        // explicitly and propagated below regardless of
        // `bugsFiled.length`.
        integFailures.push({ cycle, notes: integResult.summary, bugsFiled: integResult.bugsFiled });
        log(`Integration tests FAILED this cycle (C${cycle}, bugsFiled: ${integResult.bugsFiled.join(', ') || 'none'}): ${integResult.summary}`);
    } else {
        // apra-fleet-4bg: a successful/no-op cycle previously produced NO
        // log line at all, making it indistinguishable from a silent
        // contract violation (an agent that never touched its scope but
        // still reported passed:true). Log every outcome, not just
        // failures.
        log(`Integration tests PASSED this cycle (C${cycle}): ${integResult.featuresClosed} feature(s) closed, ${integResult.issuesCreated} bug(s) filed. ${integResult.summary}`);
    }
    // apra-fleet: Step 1c in integ-test-runner.md requires out-of-scope
    // failures observed during verification to be cross-linked or filed,
    // not silently dropped just because the cycle otherwise passed.
    if (Array.isArray(integResult.observedFailures) && integResult.observedFailures.length > 0) {
        log(`Integration tests C${cycle}: ${integResult.observedFailures.length} out-of-scope failure(s) observed and tracked -- ` +
            integResult.observedFailures.map((f) => `${f.test} (${f.cause}) -> ${f.beadId}`).join(' | '));
    }
    // The verify-fail bounce cap (which verify-set parent each filed gap bug
    // belongs to) is NOT applied here: the integ runner D-pushed its new bug
    // beads from its own member, and the backlog clone only D-pulls them at
    // Cycle Evaluation. runner.js calls applyVerifyGapAccounting() (below)
    // right after that pull, with the bugsFiled this phase returns.
    // apra-fleet-nwh.1: fold this cycle's Integ Test spend (dispatch
    // plus any resume/retry inside the try/catch above) into the
    // running total buildCostAnalysis() reports at Harvest time. A
    // negative/NaN delta (a test double whose spent() does not
    // monotonically increase) is clamped to 0 rather than corrupting
    // the accumulator.
    if (integSpendBefore !== null && typeof budget?.spent === 'function') {
        const delta = budget.spent() - integSpendBefore;
        if (Number.isFinite(delta) && delta > 0) integTestRunnerSpend += delta;
    }
    await updateDashboard();

    // What this dispatch said about each verify-set bead it was handed, for
    // Cycle Evaluation's engine-derived needs-external-evidence count
    // (../verify-carry-over.mjs). The count itself is the engine's: whether
    // the bead is still open is read from live state there, and a gap bug
    // from the bounce-cap lookup above. The runner's own verifySetLeftOpen
    // reason is carried only as the human-readable reason. An infra dispatch
    // failure produced no verdict, so it is flagged and neither counts nor
    // resets.
    const leftOpenReasons = new Map();
    if (Array.isArray(integResult.verifySetLeftOpen)) {
        for (const e of integResult.verifySetLeftOpen) {
            if (e && typeof e.id === 'string' && typeof e.reason === 'string') leftOpenReasons.set(e.id, e.reason);
        }
    }
    // Gap bugs the runner filed for this dispatch (bugsFiled) AND names in a
    // verifySetLeftOpen reason, bug id -> bead: stated as that bead's gap, they
    // count for it wherever they were parented. Any other bug counts only by
    // its parent (applyVerifyGapAccounting). A bead only mentioned in
    // observedFailures never counts, so an out-of-scope bug named as the reason
    // a bead could not be tested never bounces or defers it.
    const bugsFiled = Array.isArray(integResult.bugsFiled) ? integResult.bugsFiled.filter((id) => typeof id === 'string' && id) : [];
    const reportedBugs = new Set(bugsFiled);
    const namedGaps = new Map();
    for (const [beadId, reason] of leftOpenReasons) {
        for (const token of reason.match(/[A-Za-z0-9][A-Za-z0-9._-]*/g) || []) {
            const id = token.replace(/[._-]+$/, '');
            if (reportedBugs.has(id)) namedGaps.set(id, beadId);
        }
    }
    const integVerifyOutcome = {
        dispatchedIds: [...verifySetForIntegTest],
        // Filled in by runner.js from applyVerifyGapAccounting() after Cycle
        // Evaluation's backlog D-pull; empty until then.
        gapParentIds: [],
        bugsFiled: [...new Set([...bugsFiled, ...namedGaps.keys()])],
        namedGaps,
        leftOpenReasons,
        summary: typeof integResult.summary === 'string' ? integResult.summary : '',
        inconclusive: Boolean(integInfraInconclusive),
    };

    return { verifySetForIntegTest, integTestRunnerDispatchCount, integTestRunnerSpend, integVerifyOutcome };
}

/**
 * The verify-fail bounce cap, applied to the gap bugs one Integ Test dispatch
 * filed (apra-fleet-jfo D6). A gap bug filed under a verify-set parent makes
 * that parent structurally ineligible again at next classification (its child
 * count now includes an open bug) -- no sticky "bounced" flag is needed for
 * the round-trip itself. This only tracks HOW MANY TIMES a given parent has
 * bounced, so a parent that keeps failing verification is deferred rather
 * than looping forever.
 *
 * WHEN IT RUNS. The integ-test-runner files its gap bugs on its OWN member
 * and D-pushes them; the backlog clone sees them only after it D-pulls, which
 * happens at Cycle Evaluation. runner.js therefore calls this right after
 * Cycle Evaluation's fatal backlog D-pull and before the exit-gate math --
 * never from inside runIntegTestPhase, where the lookup would read a clone
 * that has not yet pulled the integ member's push whenever the integ runner
 * is a different member. No extra D-pull is issued here.
 *
 * A LOOKUP MISS IS LOUD. A `bd show <bug>` that still fails after that pull
 * means the bounce cap and the needs-external-evidence reset cannot see this
 * gap: it is logged as a WARN naming the bug and pushed onto integFailures
 * (Final Review and the sprint report read it), never skipped silently.
 *
 * @param {object} state
 * @returns {Promise<{ gapParentIds: string[], lookupMisses: string[] }>}
 *   gapParentIds: verify-set parents a gap bug was filed under (read by the
 *   needs-external-evidence count -- a gap bug is a real verdict, so it resets
 *   that bead's inconclusive count). lookupMisses: the bug ids whose lookup
 *   failed.
 */
export async function applyVerifyGapAccounting({
    log,
    command,
    cycle,
    backlogMember,
    // The gap bugs the integ dispatch reported (integVerifyOutcome.bugsFiled).
    bugsFiled,
    // Bug id -> verify-set bead, for the gaps the runner named in a
    // verifySetLeftOpen reason (integVerifyOutcome.namedGaps).
    namedGaps = new Map(),
    // The verify-set ids that dispatch was handed (integVerifyOutcome.dispatchedIds).
    verifySetIds,
    // Mutated in place.
    verifyGapCounts,
    integFailures,
    // Verify-routed ids the bounce cap deferred this run, id -> reason
    // (../verify-carry-over.mjs): added to in place when a parent is
    // deferred, so the exit gate drops it and names it as a deferred
    // carry-over. Optional.
    deferredVerifyIds = null,
    parseBdJson,
    VERIFY_GAP_LIMIT,
}) {
    const gapParentIds = new Set();
    const lookupMisses = [];
    const verifySetIdSet = new Set(verifySetIds || []);
    if (!Array.isArray(bugsFiled) || bugsFiled.length === 0 || verifySetIdSet.size === 0) {
        return { gapParentIds: [], lookupMisses };
    }
    for (const bugId of bugsFiled) {
        let parentId;
        try {
            const bugShowRaw = await command(`bd show ${bugId} --json`, { member_name: backlogMember, silent: true });
            const bugBeads = parseBdJson(bugShowRaw, `bd show ${bugId} --json`);
            parentId = Array.isArray(bugBeads) ? bugBeads[0]?.parent : bugBeads?.parent;
        } catch (bugLookupErr) {
            const detail = bugLookupErr && bugLookupErr.message ? bugLookupErr.message : String(bugLookupErr);
            const note = `Verify-route gap-bug lookup MISSED for ${bugId} after the backlog D-pull: verify bounce-cap tracking and the needs-external-evidence reset were skipped for this bug, so its parent's gap count is not recorded. ${detail}`;
            log(`WARN: ${note}`);
            integFailures.push({ cycle, notes: note, bugsFiled: [bugId], gapLookupMiss: true });
            lookupMisses.push(bugId);
            continue;
        }
        if (!verifySetIdSet.has(parentId)) parentId = namedGaps.get(bugId);
        // One dispatch can file several gaps, but its parent only bounced once.
        if (!parentId || !verifySetIdSet.has(parentId) || gapParentIds.has(parentId)) continue;
        gapParentIds.add(parentId);
        const gapCount = (verifyGapCounts.get(parentId) ?? 0) + 1;
        verifyGapCounts.set(parentId, gapCount);
        if (gapCount > VERIFY_GAP_LIMIT) {
            log(`Verify-route bounce cap: ${parentId} has failed verification ${gapCount} time(s) this sprint (limit ${VERIFY_GAP_LIMIT}) -- deferring rather than bouncing again.`);
            try {
                await command(
                    `bd update ${parentId} --status=deferred --append-notes "Deferred by the verify-route bounce cap: failed integration-test verification ${gapCount} times this sprint (limit ${VERIFY_GAP_LIMIT}). Latest gap: ${bugId}."`,
                    { member_name: backlogMember, silent: true }
                );
            } catch (deferErr) {
                const detail = deferErr && deferErr.message ? deferErr.message : String(deferErr);
                const note = `Verify-route bounce cap could not defer ${parentId} (latest gap ${bugId}): the deferral write failed, so it is not carried over as deferred. ${detail}`;
                log(`WARN: ${note}`);
                integFailures.push({ cycle, notes: note, bugsFiled: [bugId] });
                continue;
            }
            if (deferredVerifyIds) {
                markBounceCapDeferral(deferredVerifyIds, parentId, `deferred by the verify-route bounce cap after failing verification ${gapCount} times (latest gap: ${bugId})`);
            }
        } else {
            log(`Verify-route bounce: ${parentId} failed verification (gap bug ${bugId} filed), attempt ${gapCount}/${VERIFY_GAP_LIMIT} -- will re-route to plan/develop once ${bugId} closes.`);
        }
    }
    return { gapParentIds: [...gapParentIds], lookupMisses };
}

/**
 * The reopen guard (../verify-reopen-guard.mjs, whose header states the
 * implicated-path rule): a verify-routed bead a reviewer reopened, and that
 * this Integration Test dispatch closed again, keeps that close only when a
 * commit after the reopen sha touches a non-metadata path.
 *
 * Runs where applyVerifyGapAccounting runs -- after Cycle Evaluation's backlog
 * D-pull, so the integ runner's closes are visible on the backlog clone -- and
 * issues no command at all unless a dispatched bead has a reopen record.
 *
 * For each such bead now closed:
 *   - its reopen sha unknown, or the commit log on the integ runner's checkout
 *     unreadable: the close stands, with a WARN plus an integFailures entry
 *     (the check could not run; it is never skipped silently);
 *   - an implicated commit after the sha: the close stands and the reopen
 *     record is cleared;
 *   - otherwise: the bead is reopened with a note naming the reopen sha and
 *     the reviewer finding, and its verify gap count increments. At
 *     VERIFY_GAP_LIMIT it escalates: `raiseDecision` (the decisions channel)
 *     files a NEEDS-DECISION when the run has one; when it has none, or the
 *     decision could not be recorded, the bead stays open and becomes a
 *     reopened-unchanged carry-over: named in the verdict notes as unfinished,
 *     with what to do, but it does not force FAIL by itself.
 *
 * @param {object} state
 * @returns {Promise<{ refusedIds: string[], acceptedIds: string[], escalated: { id: string, via: 'decision'|'carry-over' }[] }>}
 */
export async function applyReopenedVerifyCloseGuard({
    log,
    command,
    cycle,
    backlogMember,
    // The member whose checkout holds the build Integration Test just verified.
    integMember,
    // The verify-set ids that dispatch was handed (integVerifyOutcome.dispatchedIds).
    dispatchedIds,
    // id -> { sha, reason, site } (../verify-reopen-guard.mjs recordReviewerReopen); mutated.
    reopenRecords,
    // Mutated in place.
    verifyGapCounts,
    integFailures,
    deferredVerifyIds,
    parseBdJson,
    VERIFY_GAP_LIMIT,
    // async ({ id, record, gapCount }) => truthy when a NEEDS-DECISION was
    // recorded; absent when the run has no decision channel.
    raiseDecision = null,
    // Bead ids whose guard decision an operator already answered.
    answeredIds = null,
    // async (id) => true when the bead or a descendant was worked on by a doer
    // this run (verify-reopen-guard.mjs hasAttributedCode). Absent: assume so.
    hasCode = null,
    // async (id) => true when a reopen fix task under it is verification-only
    // (verify-reopen-guard.mjs hasNoCodeFixTask). Absent: assume not.
    noCodeFixTask = null,
}) {
    const out = { refusedIds: [], acceptedIds: [], escalated: [] };
    const candidates = [...new Set(dispatchedIds || [])].filter((id) => reopenRecords && reopenRecords.has(id));
    if (candidates.length === 0) return out;
    const logBySha = new Map();
    for (const id of candidates) {
        let status;
        let bead;
        try {
            const raw = await command(`bd show ${id} --json`, { member_name: backlogMember, silent: true });
            const parsed = parseBdJson(raw, `bd show ${id} --json`);
            bead = Array.isArray(parsed) ? parsed[0] : parsed;
            status = bead?.status;
        } catch (err) {
            const note = `Reopen guard could not read ${id} after Integration Test C${cycle}, so whether it was closed on unchanged code is unchecked: ${err && err.message ? err.message : String(err)}`;
            log(`WARN: ${note}`);
            integFailures.push({ cycle, notes: note, bugsFiled: [] });
            continue;
        }
        if (status !== 'closed') continue;
        const record = reopenRecords.get(id);
        // Cheap checks first; the scope reads only when they do not decide.
        let exempt = reopenGuardExemption({ bead, record, liveEvidenceLabel: LIVE_EVIDENCE_LABEL });
        if (!exempt) {
            let noCodeFix = false;
            let attributed = true;
            if (typeof noCodeFixTask === 'function') {
                try { noCodeFix = Boolean(await noCodeFixTask(id)); } catch (err) {
                    noCodeFix = false;
                    log(`Reopen guard: reading the fix tasks of ${id} failed (${err && err.message}) -- treated as none verification-only.`);
                }
            }
            if (!noCodeFix && typeof hasCode === 'function') {
                try { attributed = Boolean(await hasCode(id)); } catch (err) {
                    attributed = true;
                    log(`Reopen guard: reading the code attribution of ${id} failed (${err && err.message}) -- treated as code work.`);
                }
            }
            exempt = reopenGuardExemption({ bead, record, hasCode: attributed, noCodeFixTask: noCodeFix, liveEvidenceLabel: LIVE_EVIDENCE_LABEL });
        }
        if (exempt) {
            log(`Reopen guard: ${id} closed by Integration Test C${cycle} after the reviewer reopen${record.sha ? ` at ${record.sha}` : ''} -- close accepted: ${exempt}.`);
            reopenRecords.delete(id);
            out.acceptedIds.push(id);
            continue;
        }
        if (!record.sha) {
            const note = `Reopen guard: ${id} was closed by Integration Test C${cycle} after a reviewer reopen, but the reopen commit was never read, so the close could not be checked for new work and stands.`;
            log(`WARN: ${note}`);
            integFailures.push({ cycle, notes: note, bugsFiled: [] });
            reopenRecords.delete(id);
            out.acceptedIds.push(id);
            continue;
        }
        if (!logBySha.has(record.sha)) {
            let parsed;
            try {
                const res = await command(reopenCommitLogCommand(record.sha), {
                    member_name: integMember, silent: true, failSoft: true,
                    label: `list commits after the reviewer reopen of ${id}`,
                });
                parsed = res && res.ok
                    ? parseReopenCommitLog(res.output)
                    : { ok: false, reason: (res && (res.error || res.output)) || 'the command failed' };
            } catch (err) {
                parsed = { ok: false, reason: err && err.message ? err.message : String(err) };
            }
            logBySha.set(record.sha, parsed);
        }
        const history = logBySha.get(record.sha);
        if (!history.ok) {
            const note = `Reopen guard: the commits after ${record.sha} (reviewer reopen of ${id}) could not be read on '${integMember}' (${history.reason}), so the Integration Test C${cycle} close could not be checked for new work and stands.`;
            log(`WARN: ${note}`);
            integFailures.push({ cycle, notes: note, bugsFiled: [] });
            reopenRecords.delete(id);
            out.acceptedIds.push(id);
            continue;
        }
        const work = implicatedCommits(history.commits);
        if (work.length > 0) {
            log(`Reopen guard: ${id} closed by Integration Test C${cycle} after the reviewer reopen at ${record.sha}; ${work.length} later commit(s) touch non-metadata paths (${work.map((c) => c.sha.slice(0, 12)).join(', ')}) -- close accepted.`);
            reopenRecords.delete(id);
            out.acceptedIds.push(id);
            continue;
        }
        const gapCount = (verifyGapCounts.get(id) ?? 0) + 1;
        verifyGapCounts.set(id, gapCount);
        const note = reopenRefusalNote({ record, cycle, gapCount, limit: VERIFY_GAP_LIMIT });
        try {
            await command(`bd update ${id} --status=open`, {
                member_name: backlogMember, silent: true, label: `Reopen ${id}: closed on unchanged code since the reviewer reopen`,
            });
        } catch (err) {
            const fail = `Reopen guard could not reopen ${id} (closed by Integration Test C${cycle} with no commit on a non-metadata path since the reviewer reopen at ${record.sha}): ${err && err.message ? err.message : String(err)}`;
            log(`WARN: ${fail}`);
            integFailures.push({ cycle, notes: fail, bugsFiled: [] });
            continue;
        }
        // The note carries the reviewer's own text, so it travels as a staged
        // file (no shell quoting of free text), never inline on the command.
        let noteFile = null;
        try {
            noteFile = await stageCommandBodyMemberSide({ command, member: backlogMember, content: note, label: `Stage reopen-guard note for ${id}` });
            await command(`bd note ${id} --file "${noteFile}"`, { member_name: backlogMember, silent: true, label: `Append reopen-guard note to ${id}` });
        } catch (err) {
            log(`WARN: Reopen guard reopened ${id} but could not append its note (non-fatal): ${err && err.message ? err.message : String(err)}`);
        }
        await removeStagedBody({ command, member: backlogMember, file: noteFile, log });
        out.refusedIds.push(id);
        log(`Reopen guard: REFUSED the Integration Test C${cycle} close of ${id} -- ${history.commits.length} commit(s) since the reviewer reopen at ${record.sha}, none on a non-metadata path; reopened, verify gap ${gapCount}/${VERIFY_GAP_LIMIT}.${record.reason ? ` Reviewer finding: ${record.reason}` : ''}`);
        integFailures.push({ cycle, notes: note, bugsFiled: [], reopenGuardRefused: id });
        if (gapCount < VERIFY_GAP_LIMIT) continue;
        let decided = false;
        // An operator already answered this bead's guard decision: binding,
        // never asked again -- the refusal goes to the carry-over below.
        const answered = Boolean(answeredIds && answeredIds.has(id));
        if (!answered && typeof raiseDecision === 'function') {
            try {
                decided = Boolean(await raiseDecision({ id, record, gapCount }));
            } catch (err) {
                log(`WARN: Reopen guard could not file a NEEDS-DECISION for ${id}: ${err && err.message ? err.message : String(err)}`);
            }
        }
        if (decided) {
            out.escalated.push({ id, via: 'decision' });
            log(`Reopen guard cap: ${id} reached the verify-gap limit (${VERIFY_GAP_LIMIT}) on unchanged code -- filed as NEEDS-DECISION for an operator.`);
            continue;
        }
        const reason = `Integration Test closed it ${gapCount} time(s) with no commit on a non-metadata path since the reviewer reopen at ${record.sha}` +
            (answered ? ', after an operator already answered its decision' : '') +
            (record.reason ? `; reviewer finding: ${record.reason}` : '');
        if (deferredVerifyIds) markReopenGuardCarryOver(deferredVerifyIds, id, reason);
        out.escalated.push({ id, via: 'carry-over' });
        log(`Reopen guard cap: ${id} reached the verify-gap limit (${VERIFY_GAP_LIMIT}) on unchanged code and ${answered ? 'its decision was already answered' : 'the run has no decision channel'} -- left open and carried over as reopened-unchanged (reported unfinished; the verdict is left to the other gates).`);
    }
    return out;
}
