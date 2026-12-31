// =============================================================================
// PHASE MODULE: Replan (apra-fleet-3swo.6.7).
//
// The THIRD of runSprintCycle's twelve phase() boundaries -- the IN-CYCLE
// SCOPED REPLAN. It fires inside the Develop/Review round loop, on the FIRST
// round in which a still-ready bead carries a reviewer `replanIds` flag: the
// bead is reopened, but its ACCEPTANCE CRITERIA are themselves defective, so
// re-development cannot satisfy them. Rather than defer to the next cycle's
// full planner, this phase dispatches a planner pass scoped to exactly those
// beads' subtree plus a scoped plan-review of the result, then hands control
// back to the round loop so an APPROVED amendment is re-dispatched to a doer
// in this same cycle. Moved verbatim out of runner.js: every prompt, log
// line, dispatch option and sync call is byte-identical to the inline
// version, so the golden transcript is unchanged. Move-only, no behaviour
// change.
//
// WHERE THIS PHASE STARTS AND STOPS. It is the body of the round loop's
// `if (eligibleReplan.length > 0)` branch, and nothing else. The eligibility
// filter itself (`replanIds` minus `replannedThisCycle`) and the `continue`
// that restarts the round loop stay in runner.js: the filter decides whether
// this phase runs at all, and `continue` is loop control that cannot be
// expressed from inside a function. The "replan short-circuit" block that
// follows the branch is NOT part of this phase -- it emits no phase() of its
// own, it `break`s the round loop, and it computes `currentReady`, which is
// the Develop phase's input.
//
// WHY devRounds IS PASSED IN ALREADY INCREMENTED. `devRounds` is a round-loop
// local that this phase used to increment before labelling itself. A replan
// pass CONSUMES one develop round -- that is what stops a replan<->develop
// ping-pong outrunning the round cap -- so the increment stays in runner.js
// next to the loop variable it belongs to, and the incremented value arrives
// here purely to build the `Replan C{cycle} R{devRounds}` label. The order of
// the two statements is the only thing that changed and neither reads the
// other.
//
// EXPLICIT STATE, NOT A CLOSURE. The inline version read its inputs off the
// enclosing runSprintCycle/round-loop scope; they arrive as one explicit
// state argument now. Two of them -- `replanIds` and `replannedThisCycle` --
// are Sets this phase MUTATES IN PLACE (mark-before-attempt, then clear on an
// approved amendment). Passing the Set objects themselves is exactly
// equivalent to the closure they replace: neither binding is ever reassigned,
// only added to and deleted from, so runner.js observes every mutation
// without anything being threaded back. That is why this phase, unlike
// phases/plan.mjs, returns nothing.
//
// WHY NOTHING IS INJECTED HERE. Every dependency this phase has lives in a
// real sibling module (dispatchRole, the two prompt builders) or is a seam
// already passed to every phase, so -- unlike phases/plan.mjs -- there are no
// runner.js-exported helpers to route around a circular import.
//
// GUARD COVERAGE: registered as 'phases/replan.mjs' in ../guarded-modules.mjs.
// It carries NO command() call site of its own (its only repo-side effect is
// the shared gitSync bracket below) plus the two dispatchRole call sites for
// the scoped planner and scoped plan-reviewer ladders.
// =============================================================================

import { dispatchRole } from '../dispatch-role.mjs';
import { buildPlannerPrompt, buildPlanReviewerPrompt } from '../prompts.mjs';
import {
    applyPlannerDecision, decisionSetAsideList, namedFindingIds, onlyDecisionSetAsideFindings,
    parsePlannerReport, plannerBlockedDecisionRequest, recordPendingDecision,
} from '../decisions.mjs';
import { decisionReworkLift } from '../decision-binding.mjs';

/**
 * Runs the in-cycle scoped Replan phase for ONE develop round.
 *
 * @param {object} state Explicit phase state; see this file's header.
 * @returns {Promise<{approved: boolean, plannerOk: boolean}>} The round loop
 *   ignores it: its outputs are the in-place mutations of
 *   `replanIds`/`replannedThisCycle` described in the header. The
 *   premium-cap gate reads it only to report the scoped review's verdict.
 */
export async function runReplanPhase({
    // Presentation + dispatch seams.
    phase,
    log,
    dispatchCtx,
    // Sprint identity/config.
    cycle,
    validated,
    targetIssues,
    requirementsContent,
    backlogMember,
    // The git/beads sync bracket the post-replan D-push goes through, plus the
    // dashboard refresh that follows it.
    gitSync,
    updateDashboard,
    // Per-cycle inputs.
    verifySetThisCycle,
    pendingRejectedNewTasks,
    // Per-round inputs. `devRounds` arrives already incremented (see header);
    // `replanIds` and `replannedThisCycle` are mutated in place. `perBeadFeedback`
    // (declared in runner.js runSprintCycle, a Map of beadId -> reviewer verdict.notes, populated in
    // phases/review.mjs's applyGuardedReopens onReopened hook) is READ ONLY
    // here -- this phase never mutates it -- to source the findings that
    // triggered this scoped replan for the planner prompt below.
    devRounds,
    eligibleReplan,
    replanIds,
    replannedThisCycle,
    perBeadFeedback,
    // Decision routing (same seams phases/plan.mjs takes): a planner decision
    // is checked against the scoped bead listing and recorded on sprintState.
    // All optional so a caller without them behaves as before (a decision is
    // then ignored and logged by applyPlannerDecision).
    command = null,
    sprintState = null,
    bdListScoped = null,
    extractContestedBeadIds = () => [],
    // The run's held tier policy (tier-policy.mjs): its premiumCapPct goes
    // into both scoped prompts. Null adds no cap text.
    tierPolicy = null,
    // PREMIUM-CAP REPLAN (tier-cap.mjs runPremiumCapGate): when set, this pass
    // is the gate's scoped re-plan of the over-cap premium beads, not a
    // reviewer-flagged criteria defect: { premiumIds, mustMove, capPct,
    // allowed, total, attempt, maxReplans }. The same two scoped dispatches
    // run with the premium-cap clauses instead of the defective-criteria
    // ones; eligibleReplan/replanIds/replannedThisCycle/perBeadFeedback are
    // then unused, and the phase label is `Replan C{cycle} premium-cap {n}`.
    premiumCap = null,
}) {
    const premiumCapPct = tierPolicy ? tierPolicy.premiumCapPct : null;
    const capReplan = premiumCap && Array.isArray(premiumCap.premiumIds) && premiumCap.premiumIds.length > 0 ? premiumCap : null;
    const replanScopeIds = capReplan ? [...capReplan.premiumIds] : eligibleReplan.map((b) => b.id);
    phase(`Replan C${cycle} ${capReplan ? `premium-cap ${capReplan.attempt}` : `R${devRounds}`}`);
    if (capReplan) {
        log(
            `[fleet-sprint] premium-cap scoped replan ${capReplan.attempt} of ${capReplan.maxReplans}: the plan marks ` +
            `${replanScopeIds.length} premium bead(s) (${replanScopeIds.join(', ')}) against a cap of ${capReplan.allowed} of ` +
            `${capReplan.total} (${capReplan.capPct}%) -- dispatching a SCOPED planner + plan-review pass asking to move at ` +
            `least ${capReplan.mustMove} to a lower tier.`
        );
    } else log(
        `[fleet-sprint] in-cycle scoped replan: reviewer flagged bead(s) ${replanScopeIds.join(', ')} as ` +
        `having defective acceptance criteria -- dispatching a SCOPED planner + plan-review pass for their ` +
        `subtree THIS cycle (replan round R${devRounds}) instead of deferring to the next cycle, then ` +
        `resuming develop rounds.`
    );
    // Guard: mark up front so a SECOND replan flag for the same bead
    // this cycle is refused (see the reviewer fold-in below), whatever
    // the outcome of this pass.
    if (!capReplan) for (const id of replanScopeIds) replannedThisCycle.add(id);

    // The code-reviewer findings that TRIGGERED this scoped replan, sourced
    // from perBeadFeedback, one section per DISTINCT notes text. review.mjs
    // stores the same verdict.notes under every id one verdict reopens, so
    // identical text is emitted once under a header listing every bead id it
    // applies to (first-seen order) instead of being repeated per bead and
    // burning the REPLAN_FINDINGS_MAX_LENGTH budget. Every id in
    // replanScopeIds is guaranteed to have a perBeadFeedback entry --
    // foldReplanIds (beads-transitions.mjs) only admits a replanIds id that
    // was ALSO actually reopened, and review.mjs sets perBeadFeedback for
    // every id it reopens -- so a missing map entry is not a case to guard
    // against here; the only "no findings" case is a genuinely blank
    // verdict.notes string, filtered out below. buildPlannerPrompt renders
    // this only when non-null/non-blank, and bounds it deterministically at
    // REPLAN_FINDINGS_MAX_LENGTH.
    /** @type {Map<string, string[]>} trimmed notes text -> bead ids it applies to */
    const idsByNotes = new Map();
    for (const id of (capReplan ? [] : replanScopeIds)) {
        const notes = perBeadFeedback.get(id);
        if (typeof notes !== 'string' || notes.trim().length === 0) continue;
        const key = notes.trim();
        const ids = idsByNotes.get(key);
        if (ids) ids.push(id);
        else idsByNotes.set(key, [id]);
    }
    const findingsParts = [...idsByNotes].map(([notes, ids]) => `${ids.join(', ')}:\n${notes}`);
    const replanFindings = findingsParts.length > 0 ? findingsParts.join('\n\n') : null;

    // --- Scoped planner pass ---
    // apra-fleet-3swo.5.3: the 'scoped-replan-planner' row of
    // role-policies.mjs, executed by dispatchRole. That row owns
    // the turn budget, the read-side pushBeads:true bracket (this
    // dispatch re-scopes the flagged subtree, so its beads writes
    // must be D-pushed), the client-side watchdog, the SINGLE
    // bounded attempt (no retry ladder of its own), the one auth
    // self-heal -- so the next cycle's planner, which this bead is
    // deferred to below, does not hit the identical wall -- and the
    // defer-to-next-cycle degrade, which never aborts the sprint.
    //
    // apra-fleet-zmqm: the policy's 'invalidate-beads-cache'
    // postResult step is the same reasoning as the main Planning
    // Loop's -- a successful dispatch mutated beads on its own
    // clone, and everything after it in this same "Replan
    // C{cycle} R{devRounds}" phase (the scoped plan-reviewer, the
    // resumed develop round) must see those mutations, not the
    // pre-replan snapshot taken when this phase() started. The
    // engine runs it only on success, exactly as this ladder did.
    // The same operator-decision rework lift as this cycle's Plan phase
    // (idempotent within a cycle), so a scoped replan does not tell the
    // planner a lifted bead is excluded.
    const decisionRework = decisionReworkLift(sprintState, verifySetThisCycle, cycle);
    const reworkLiftIds = new Set(decisionRework.liftIds);
    const verifyExcludedForReplan = (verifySetThisCycle || []).filter((id) => !reworkLiftIds.has(id));
    const scopedPlannerOutcome = await dispatchRole(dispatchCtx, 'scoped-replan-planner', {
        prompt: buildPlannerPrompt({
            isDeltaCycle: true,
            targetIssues,
            goal: validated.goal,
            requirementsFile: validated.requirementsFile,
            requirementsContent,
            baseBranch: validated.baseBranch,
            feedback: null,
            replanScope: replanScopeIds,
            replanFindings,
            // The scoped replan is a real planner dispatch like the
            // main Plan phase, so a pending rejected newTask must
            // resurface here too.
            rejectedNewTasksToResubmit: pendingRejectedNewTasks,
            verifyExcluded: verifyExcludedForReplan,
            decisionRework: decisionRework.entries,
            premiumCapPct,
            premiumCapReplan: capReplan,
        }),
        label: 'Scoped Replan Plan (interactive)',
        roleLabel: 'Scoped Replan Plan',
    });
    const scopedPlannerOk = scopedPlannerOutcome.ok;
    let blockedOnOperator = false;
    if (scopedPlannerOk) {
        const { value } = scopedPlannerOutcome;
        log(`Scoped Replan Planner: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
        // A planner finding only an operator can settle is routed exactly as
        // in phases/plan.mjs: a separate decision bead, the work bead set
        // aside (never labelled human). No decision: no bd call runs here.
        if (scopedPlannerOutcome.value !== undefined && sprintState) {
            let returned = false;
            const recorded = await gitSync.withOpenSyncBracket(() => applyPlannerDecision({
                value: scopedPlannerOutcome.value, sprintState, command, member: backlogMember, bdListScoped,
                cycle, round: devRounds, site: `Replan C${cycle} R${devRounds}`, log,
                onRejected: () => { returned = true; },
            }));
            // BLOCKED: there is no plan to review. Without a decision of its
            // own (filed, or returned to it as already answered) its notes are
            // the question, as in phases/plan.mjs; the first flagged bead is
            // set aside and the sprint goes on. Not for a premium-cap re-plan:
            // that gate raises its own operator decision.
            const report = parsePlannerReport(value);
            blockedOnOperator = !capReplan && Boolean(report) && report.status === 'BLOCKED';
            const request = blockedOnOperator && !recorded && !returned
                ? plannerBlockedDecisionRequest(report, replanScopeIds) : null;
            let blockedRecord = null;
            if (request && request.ok) {
                log(`[fleet-sprint] in-cycle scoped replan: planner reported BLOCKED on an operator -- filing its question on ${request.decision.beadId}; no plan-review.`);
                const scopeBeads = typeof bdListScoped === 'function' ? await bdListScoped('') : [];
                blockedRecord = await gitSync.withOpenSyncBracket(() => recordPendingDecision({
                    sprintState, decision: request.decision, raisedBy: `planner (Replan C${cycle} R${devRounds})`,
                    cycle, round: devRounds, command, member: backlogMember, scopeBeads, log,
                    // Bounded: the run never waits on this question; the
                    // bead stays set aside and the end text names it.
                    holdsRun: false,
                }));
            }
            if (recorded || blockedRecord) await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
        }
    } else {
        log(`[fleet-sprint] in-cycle scoped replan: planner dispatch failed (${scopedPlannerOutcome.error.message}) -- leaving bead(s) ${replanScopeIds.join(', ')} flagged for the next cycle's planner.`);
    }
    // --- Scoped plan-review pass ---
    let scopedReplanApproved = false;
    if (scopedPlannerOk && !blockedOnOperator) {
        // The 'scoped-replan-plan-reviewer' row of
        // role-policies.mjs, executed by dispatchRole. That row
        // owns the turn budget, the read-side bracket, the single
        // bounded attempt, the auth self-heal (same rationale as
        // the scoped planner above: heal before deferring to the
        // next cycle's planner/plan-reviewer pass) and the
        // non-approval degrade -- a schema-repair-exhausted or
        // failed dispatch is a FAILED scoped review, never an
        // approval, and never an abort, the same discipline as the
        // main plan loop.
        const scopedReviewOutcome = await dispatchRole(dispatchCtx, 'scoped-replan-plan-reviewer', {
            prompt: buildPlanReviewerPrompt({ targetIssues, goal: validated.goal, replanScope: replanScopeIds, verifyExcluded: verifyExcludedForReplan, decisionSetAside: decisionSetAsideList(sprintState), premiumCapPct, premiumCapReplan: capReplan, decisionRework: decisionRework.entries, baseBranch: validated.baseBranch, requirementsFile: validated.requirementsFile, requirementsContent }),
            label: 'Scoped Replan Review',
            roleLabel: 'Scoped Replan Review',
        });
        if (scopedReviewOutcome.ok) {
            log(`Scoped Replan Reviewer: ${JSON.stringify(scopedReviewOutcome.value)}`);
            // ONLY an explicit APPROVED approves.
            scopedReplanApproved = scopedReviewOutcome.value.verdict === 'APPROVED';
            if (!scopedReplanApproved && onlyDecisionSetAsideFindings(scopedReviewOutcome.value, sprintState, extractContestedBeadIds)) {
                // Every finding names a bead set aside for a pending operator
                // decision: non-blocking, same rule as the main plan loop.
                log(`[fleet-sprint] in-cycle scoped replan: CHANGES_NEEDED names only bead(s) set aside for a pending operator decision ` +
                    `[${namedFindingIds(scopedReviewOutcome.value, extractContestedBeadIds).join(', ')}] -- treated as non-blocking.`);
                scopedReplanApproved = true;
            }
        } else {
            log(`[fleet-sprint] in-cycle scoped replan: plan-review dispatch failed (${scopedReviewOutcome.error.message}) -- treating the scoped replan as NOT approved; bead(s) ${replanScopeIds.join(', ')} handed to the next cycle's planner.`);
        }
    }

    if (capReplan) {
        // The gate recounts the beads itself; approval is only reported.
        log(`[fleet-sprint] premium-cap scoped replan ${capReplan.attempt}: plan-review ${scopedReplanApproved ? 'APPROVED' : 'did NOT approve'} ` +
            `the re-plan of ${replanScopeIds.join(', ')}; the premium-cap gate recounts the premium beads next.`);
    } else if (scopedReplanApproved) {
        // The planner re-scoped the flagged bead(s) and the
        // plan-reviewer approved the amendment -- clear them from
        // replanIds so the NEXT loop iteration re-dispatches them to a
        // doer IN THIS SAME cycle.
        for (const id of replanScopeIds) replanIds.delete(id);
        log(`[fleet-sprint] in-cycle scoped replan: plan-review APPROVED the amendment for ${replanScopeIds.join(', ')} -- resuming develop rounds; the re-scoped bead(s) are re-dispatchable to a doer this cycle.`);
    } else {
        // Not approved (or the planner/reviewer dispatch failed): the
        // bead(s) stay in replanIds AND are now marked
        // replannedThisCycle, so the next iteration's exclude/break
        // short-circuit defers them to the next cycle's planner.
        log(`[fleet-sprint] in-cycle scoped replan: the scoped replan of ${replanScopeIds.join(', ')} was not approved -- they stay excluded from this cycle's develop rounds (deferred to the next cycle's planner).`);
    }

    // The scoped planner just MUTATED beads in this clone -- D-push
    // and refresh the dashboard before re-evaluating the loop top.
    // Routed through the single dolt-sync module's AFTER bracket
    // (apra-fleet-417.2.1); behavior is identical.
    await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
    await updateDashboard();
    return { approved: scopedReplanApproved, plannerOk: scopedPlannerOk };
}
