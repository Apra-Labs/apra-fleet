// =============================================================================
// PHASE MODULE: Review (apra-fleet-3swo.6.5).
//
// The FIFTH of runSprintCycle's twelve phase() boundaries -- the per-round
// REVIEW of the work the Develop phase just produced: gather the round's
// acceptance criteria, dispatch the reviewer, and then have the ORCHESTRATOR
// (never the LLM) apply every structured transition the verdict asks for --
// guarded reopens, the in-cycle replan fold-in, and validated newTask
// creation -- before D-pushing the beads it just mutated. Moved verbatim out
// of runner.js: every prompt, log line, dispatch option, validation branch and
// sync call is byte-identical to the inline version, so the golden transcript
// is unchanged. Move-only, no behaviour change.
//
// WHERE THIS PHASE STARTS AND STOPS. It starts at its own phase() call and
// ends at the post-mutation `gitSync.syncBeadsAfter(...)` that closes the
// `assignedBeadIds.length > 0` branch. The `await updateDashboard()` and the
// `readyLeafBeads()` still-open check that follow it in runner.js are NOT part
// of this phase: they are the round loop's own continue/break decision (the
// second one `break`s, which cannot be expressed from inside a function), and
// they run identically whether or not a review was dispatched this round.
//
// WHY devRounds IS PASSED IN ALREADY INCREMENTED. Same reason as
// ./replan.mjs and ./develop.mjs: `devRounds` is the round loop's own counter,
// so the increment stays next to the loop and the incremented value arrives
// here only to build the `Review C{cycle} R{devRounds}` label.
//
// EXPLICIT STATE, NOT A CLOSURE -- AND WHY THREE VALUES COME BACK. The inline
// version read its inputs off the enclosing runSprintCycle/round-loop scope.
// They arrive as one explicit state argument now. Most of what this phase
// writes is MUTATED IN PLACE on objects the caller still holds -- `replanIds`
// and `replannedThisCycle` (Sets), `perBeadFeedback` (a Map, written through
// applyGuardedReopens' onReopened hook) and `rejectedNewTasks` (an array) --
// which is exactly equivalent to the closure it replaces, because runner.js
// never reassigns those bindings either.
//
// Three values are genuinely REASSIGNED rather than mutated, so they cannot
// travel that way and are returned instead: `lastReviewVerdict` and
// `reviewedThisCycle`, which the Cycle Evaluation section reads to decide
// whether a real review happened this cycle and what it concluded, and
// `pendingRejectedNewTasks`, which trackRejectedNewTaskForResurfacing()/
// clearResubmittedNewTask() return a NEW list from every time. They are also
// passed IN, so the round where the empty-guard skips the review dispatch
// returns them unchanged and the caller's single destructuring assignment is
// a no-op -- which is what keeps the call site free of an `if`.
//
// WHY SOME HELPERS ARE INJECTED RATHER THAN IMPORTED. dispatchReview,
// bdListScoped, goalMax, recordReopen, childIdAllocator and sprintMutexId are
// runSprintCycle-scoped locals, so there is nothing to import. computeChildFloor,
// createChildBeadWithAllocatedId, trackRejectedNewTaskForResurfacing and
// clearResubmittedNewTask are exported BY runner.js; importing them here would
// make phases/review.mjs <-> runner.js a circular pair for the sake of four
// helpers, so they come through the state argument instead -- the same rule
// phases/plan.mjs's and phases/develop.mjs's headers state. The dependencies
// that live in real sibling modules (applyGuardedReopens/foldReplanIds from
// ../beads-transitions.mjs, validateNewTask/appendRejectedFindingToParentNotes/
// persistNewTaskBestEffort from ../abort.mjs) are imported directly.
//
// GUARD COVERAGE: registered as 'phases/review.mjs' in ../guarded-modules.mjs.
// It took ONE member_name-bearing command() call site out of runner.js (the
// `bd show <ids> --json` acceptance-criteria read); the reopen and newTask
// writes reach bd through injected helpers that issue their own command()
// calls in the modules that already own them, and its only push is the shared
// gitSync bracket at the end. It carries NO dispatchRole() call site of its
// own: the reviewer ladder runs through runner.js's dispatchReview() helper,
// which stays there because the Re-Review and Final Review phases call it too.
// =============================================================================

import { applyGuardedReopens, buildReasonedReopenCommand, recordReopenApplied, foldReplanIds, ensureRedBranchFixTask, isInGoalPriority, belowGoalOnlyReopenIds } from '../beads-transitions.mjs';
import { recordReview } from '../cycle-ledger.mjs';
import {
    validateNewTask, appendRejectedFindingToParentNotes, persistNewTaskBestEffort,
} from '../abort.mjs';
import { applyReviewerDecision, reviewerReopenEntries, reviewerReopenReason } from '../decisions.mjs';
import { nextLastBuildFailing } from '../red-build-integ-gate.mjs';
import { roleTier, reproducesPrePolicyTiers } from '../tier-policy.mjs';
import { applyEscalations, roundHasPremiumOrEscalated, ESCALATION_REASONS } from '../tier-escalation.mjs';

// The round's `bd show --json` text as bead objects. Tolerant: an unreadable
// read gives no beads (the round then reviews at its non-premium tier and
// escalates nothing) rather than failing the review it only prices.
function parseBeadList(raw) {
    try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}
import { BudgetExceededError } from '@apralabs/apra-fleet-workflow';

/**
 * The bead ids a round's Review covers: the union of every streak outcome's
 * `closedIds` (the ENGINE's read-back of the shared beads DB -- the
 * verify-streak-closed step on success, verifyDoerStreakClosed on the error
 * path; never the doer's own claim), de-duplicated, minus outcomes whose
 * closes were not published (`publishBlocked` for a permission-scope G-push
 * refusal, `postDispatchSyncFailed` for any other post-dispatch sync failure:
 * a failed G-push skips the D-push, so those closes never reached the shared
 * DB). A failed or BLOCKED streak therefore still contributes the beads it
 * verifiably closed; one that closed nothing contributes nothing.
 *
 * @param {object[]} streakOutcomes
 * @returns {string[]} de-duplicated bead ids, in first-seen order
 */
export function reviewScopeBeadIds(streakOutcomes) {
    const seen = new Set();
    for (const o of streakOutcomes || []) {
        if (!o || o.publishBlocked || o.postDispatchSyncFailed) continue;
        for (const id of Array.isArray(o.closedIds) ? o.closedIds : []) seen.add(id);
    }
    return [...seen];
}

/**
 * The still-open beads of failed streaks whose commits moved the branch tip
 * (outcome tipMoved) and were published: a round that closed nothing but pushed
 * work still has something to review. Outcomes whose push was blocked or failed
 * are skipped, like reviewScopeBeadIds does.
 *
 * @param {object[]} streakOutcomes
 * @returns {string[]} de-duplicated bead ids, in first-seen order
 */
export function tipMovedBeadIds(streakOutcomes) {
    const seen = new Set();
    for (const o of streakOutcomes || []) {
        if (!o || o.outcome !== 'failed' || !o.tipMoved || o.publishBlocked || o.postDispatchSyncFailed) continue;
        for (const id of Array.isArray(o.unclosedIds) ? o.unclosedIds : []) seen.add(id);
    }
    return [...seen];
}

/** The last branch tip an outcome of the round recorded, or null. */
export function latestOutcomeTip(streakOutcomes) {
    let tip = null;
    for (const o of streakOutcomes || []) if (o && typeof o.tip === 'string' && o.tip) tip = o.tip;
    return tip;
}

/**
 * Adds `ids` to the sprint's review-scope ledger (sprintState.reviewedScopeIds,
 * see ../sprint-state.mjs), creating it when a caller's sprint state predates
 * it. Called by every Review round, the catch-up round included, before the
 * reviewer is dispatched: a bead that ENTERED a review round's scope is in the
 * ledger whatever that round concluded.
 *
 * @param {object|undefined} sprintState
 * @param {Iterable<string>} ids
 */
export function recordReviewedScope(sprintState, ids) {
    if (!sprintState) return;
    if (!(sprintState.reviewedScopeIds instanceof Set)) sprintState.reviewedScopeIds = new Set();
    for (const id of ids || []) sprintState.reviewedScopeIds.add(String(id));
}

/**
 * The bead ids a catch-up review must cover: dispatched by THIS sprint
 * (`workedOnIds` -- so a bead closed before the sprint started, or never
 * dispatched by it, is never pulled in), closed NOW in the sprint's scope
 * (`closedIds`, read from the scoped closed list after a D-pull), and never in
 * any review round's scope (`reviewedIds`, the ledger). Sorted for a
 * deterministic prompt.
 *
 * @param {{ workedOnIds?: Iterable<string>, closedIds?: Iterable<string>, reviewedIds?: Iterable<string> }} o
 * @returns {string[]}
 */
export function catchUpReviewBeadIds({ workedOnIds, closedIds, reviewedIds } = {}) {
    const closed = new Set([...(closedIds || [])].map(String));
    const reviewed = new Set([...(reviewedIds || [])].map(String));
    const out = new Set();
    for (const raw of workedOnIds || []) {
        const id = String(raw);
        if (closed.has(id) && !reviewed.has(id)) out.add(id);
    }
    return [...out].sort();
}

/**
 * Runs ONE Review round: reviewer dispatch plus the orchestrator-applied
 * transitions its verdict asks for.
 *
 * @param {object} state Explicit phase state; see this file's header.
 * @returns {Promise<{
 *   lastReviewVerdict: string|undefined,
 *   reviewedThisCycle: boolean,
 *   pendingRejectedNewTasks: object[],
 *   lastBuildFailing: boolean,
 * }>} The three REASSIGNED values described in the header, plus the
 *   run-scoped `lastBuildFailing` (set from a review that ran, else returned
 *   as passed in). Every other output
 *   of this phase is an in-place mutation of a Set/Map/array the caller still
 *   holds. On the empty-scope round (every streak failed) all three come back
 *   exactly as they were passed in.
 */
export async function runReviewPhase({
    // Presentation + dispatch seams.
    phase,
    log,
    command,
    // Sprint identity/config.
    cycle,
    validated,
    targetIssues,
    backlogMember,
    // The git/beads sync bracket this phase's post-mutation D-push goes
    // through.
    gitSync,
    // Per-sprint resolved state (../sprint-state.mjs): a NEEDS-DECISION
    // verdict records its pending decision and set-aside here.
    sprintState,
    // Per-cycle state. `replanIds`, `replannedThisCycle`, `perBeadFeedback` and
    // `rejectedNewTasks` are mutated in place (see header).
    replanIds,
    replannedThisCycle,
    perBeadFeedback,
    rejectedNewTasks,
    // Per-round inputs. `devRounds` arrives already incremented (see header);
    // the other two are this round's Develop phase output.
    devRounds,
    streakOutcomes,
    readyTitleById,
    // Reassigned, so passed in and returned (see header).
    lastReviewVerdict,
    reviewedThisCycle,
    pendingRejectedNewTasks,
    // RUN-scoped (never reset per cycle): whether the last review that
    // genuinely ran reported the build/tests failing. Passed in and returned
    // so a round that dispatches no review leaves it unchanged; see
    // nextLastBuildFailing in ../beads-transitions.mjs.
    lastBuildFailing = false,
    // The skipped reopenIds when the verdict is CHANGES_NEEDED but every
    // reopenId was skipped as below goal and nothing in-goal was left behind
    // (../beads-transitions.mjs belowGoalOnlyReopenIds), else null. Cycle
    // Evaluation treats such a verdict as APPROVED for the exit decision.
    // Passed in and returned like lastReviewVerdict.
    belowGoalOnlySkippedIds = null,
    // runSprintCycle-scoped locals and runner.js-exported helpers, injected
    // rather than imported (see header).
    dispatchReview,
    bdListScoped,
    goalMax,
    // Bead ids this sprint has dispatched or closed: a below-goal reopen of
    // one of them is applied, not deferred (see isDeferredScopeReopen).
    workedOnIds,
    recordReopen,
    childIdAllocator,
    sprintMutexId,
    computeChildFloor,
    createChildBeadWithAllocatedId,
    trackRejectedNewTaskForResurfacing,
    clearResubmittedNewTask,
    // The run's resolved tier policy (../tier-policy.mjs): prices the round's
    // review and decides whether a reopen escalates (../tier-escalation.mjs).
    tierPolicy = null,
    // Optional phase/site label override; the catch-up round
    // (runReviewCatchUpPhase) passes its own. Defaults to the round label.
    phaseLabel,
}) {
    // --- Review: self-contained, schema-validated, orchestrator-applied ---
    const reviewLabel = phaseLabel || `Review C${cycle} R${devRounds}`;
    if (phaseLabel) phase(phaseLabel);
    else phase(`Review C${cycle} R${devRounds}`);
    // Sort by (title, id) -- not raw outcome-recording order -- so this
    // evidence-gathering step is deterministic. See the readyTitleById
    // comment just above.
    // Review scope = every bead the engine's own read-back confirmed
    // closed AND published (see reviewScopeBeadIds), including beads a
    // failed or BLOCKED streak closed before it stopped.
    const byTitle = (a, b) => {
        const ta = readyTitleById.get(a) || a;
        const tb = readyTitleById.get(b) || b;
        return ta.localeCompare(tb) || a.localeCompare(b);
    };
    const closedScope = reviewScopeBeadIds(streakOutcomes).slice().sort(byTitle);
    // apra-fleet-lqdz.4: a round that closed nothing but whose failed doer
    // streak(s) pushed commits is still reviewed -- over the beads whose
    // commits landed -- instead of leaving that tip unreviewed behind a stale
    // verdict. No moved tip: no review (nothing to look at).
    const tipScope = closedScope.length === 0 ? tipMovedBeadIds(streakOutcomes).slice().sort(byTitle) : [];
    const assignedBeadIds = closedScope.length > 0 ? closedScope : tipScope;
    if (tipScope.length > 0) {
        log(`Develop C${cycle} R${devRounds}: every streak failed, but the sprint branch tip moved (commits pushed by failed/timed-out doer streak(s)) -- reviewing the new tip over bead(s) ${tipScope.join(', ')} instead of skipping Review.`);
    }
    const acceptanceCriteriaJson = assignedBeadIds.length > 0
        ? await command(`bd show ${assignedBeadIds.join(' ')} --json`, { member_name: backlogMember, silent: true })
        : '[]';

    // Empty-guard: when no bead was verified closed this round (every
    // streak failed before closing anything), assignedBeadIds
    // is [] and there is nothing for the Reviewer to look at. Skip the
    // dispatch entirely rather than sending an empty-scope review: an
    // empty review is prone to returning CHANGES_NEEDED with empty
    // reopenIds+newTasks, which trips the contract-violation check below
    // and, after the retry-once path, throws
    // ReviewerContractViolationError -- a hard sprint abort over a round
    // where no work happened at all. The `stillOpen` check just below
    // still runs, so the loop correctly continues instead of prematurely
    // treating the cycle as organically complete.
    if (assignedBeadIds.length === 0) {
        log(`Develop C${cycle} R${devRounds}: all streaks this round failed with no beadIds assigned -- skipping Review dispatch (nothing to review: no bead was verified closed this round). Failed-streak beads remain ready for the next Develop round.`);
    } else {
    // The review-scope ledger: these ids entered a review round's scope, so
    // the catch-up review before Final Review never covers them again.
    recordReviewedScope(sprintState, assignedBeadIds);
    // dispatchReview() applies the shared contract-violation
    // retry-once-then-throw rule (see its own doc comment and
    // ReviewerContractViolationError) -- a CHANGES_NEEDED verdict with
    // both reopenIds and newTasks empty is self-contradictory and must
    // never be treated as an ordinary "more work needed" round.
    // The round's beads as `bd show` read them (metadata included), for the
    // review tier and the reopen escalation below.
    const roundBeads = parseBeadList(acceptanceCriteriaJson);
    // Direct callers may hold no sprint state; escalation is then off anyway
    // (no tier policy), so a throwaway map serves.
    const escalations = sprintState
        ? (sprintState.tierEscalations || (sprintState.tierEscalations = new Map()))
        : new Map();
    // Review tier: under balanced/economy premium only when the round holds a
    // premium or escalated bead, else standard; quality is premium always.
    const roundTier = tierPolicy
        ? roleTier(tierPolicy, 'reviewer-round', { hasPremiumOrEscalated: roundHasPremiumOrEscalated(roundBeads, escalations) })
        : undefined;
    if (roundTier && !reproducesPrePolicyTiers(tierPolicy)) {
        log(`[tier-policy] Review C${cycle} R${devRounds}: reviewer round tier ${roundTier} (${tierPolicy.name}; ` +
            `${roundTier === 'premium' ? 'the round holds a premium or escalated bead' : 'no premium or escalated bead in the round'}).`);
    }
    const verdict = await dispatchReview({ beadIds: assignedBeadIds, acceptanceCriteriaJson, roundTier });
    // KB trust pipeline Phase 2: the reviewer decides, the engine
    // executes. Reviewer is the ONLY role whose kb_promotions are
    // honoured. apra-fleet-3swo.5.7: performed by the 'reviewer' row's
    // 'kb-apply' postResult step inside dispatchReview, so BOTH of its
    // call sites get it and a degraded round (which fabricates a
    // verdict carrying no KB fields) does not.
    // A5: the last reviewer verdict seen THIS cycle feeds the Cycle
    // Evaluation section's completion check below -- goal-priority
    // completion requires this to be exactly 'APPROVED', not just
    // an empty ready-bead list.
    lastReviewVerdict = verdict.verdict;
    // The last Review/Re-Review verdict and notes of the run (kept across
    // cycles, unlike lastReviewVerdict): a stall abort names it.
    // The verdict record names the tip it reviewed (the checkout tip a doer
    // outcome of this round recorded); a tip no review covered is cleared
    // from the unreviewed flag Cycle Evaluation reads.
    if (sprintState) {
        const reviewedTip = latestOutcomeTip(streakOutcomes);
        sprintState.lastReview = { verdict: verdict.verdict, notes: typeof verdict.notes === 'string' ? verdict.notes : '', site: 'Review', cycle, ...(reviewedTip ? { tip: reviewedTip } : {}) };
        sprintState.unreviewedTipMove = false;
    }
    recordReview(sprintState, cycle, 'Review', verdict);
    // Sticky red-build flag (../red-build-integ-gate.mjs): gates the
    // Integration Test dispatch until a later review reports the build green.
    lastBuildFailing = nextLastBuildFailing(lastBuildFailing, verdict);
    // A review genuinely ran THIS cycle -- the Cycle Evaluation section
    // below only trusts `lastReviewVerdict` when this is true (see the
    // `reviewedThisCycle` reset at the top of the cycle loop and the
    // re-review dispatch it guards).
    reviewedThisCycle = true;
    belowGoalOnlySkippedIds = null;

    // Orchestrator (this code) -- NOT the LLM -- applies every
    // structured transition: reopenIds via `bd update --status=open`,
    // newTasks via `bd create`. The reviewer's dispatch prompt above
    // explicitly forbade it from mutating beads itself; this is the
    // enforcement side of that contract (SKILL.md).
    // Deterministic goal-scope guard on reopenIds: the prompt-side
    // instruction (buildReviewerPrompt) asks the reviewer not to reopen
    // below-goal beads, but the orchestrator enforces it -- reopening a
    // DEFERRED P3 feature in a P1/P2 sprint injects out-of-scope work and
    // pins the verdict at CHANGES_NEEDED forever.
    // Ids actually reopened this round (survived the goal-scope
    // allowlist) -- gates which `replanIds` entries below are trusted,
    // so a reviewer naming a replanIds id that was never really
    // reopened (out of scope, or simply absent from reopenIds) can
    // never short-circuit the loop.
    const skippedBelowGoalIds = [];
    // The per-bead reason, normalized at the verdict boundary (dispatchReview).
    const reasonOf = (id) => reviewerReopenReason(verdict, id);
    const reopenedIds = new Set(await applyGuardedReopens({
        // reopenIds, plus a NEEDS-DECISION bead (../decisions.mjs).
        entries: reviewerReopenEntries(verdict, assignedBeadIds, sprintState),
        bdListScoped, goalMax, goal: validated.goal, log, command,
        member: backlogMember,
        workedOnIds,
        logPrefix: 'Reviewer reopenIds',
        buildReopenCommand: ({ id }) => buildReasonedReopenCommand(
            { id, reason: reasonOf(id) },
            { noteLabel: reviewLabel, label: 'per reviewer verdict' },
        ),
        onReopened: ({ id }) => {
            recordReopenApplied(sprintState, { id, reason: reasonOf(id) },
                { site: reviewLabel, cycle, logPrefix: 'Reviewer reopened', log });
            // Track per-bead reopen counts for reopen-thrash detection, and
            // the reviewer finding for the verify-close reopen guard.
            recordReopen(id, { reason: reasonOf(id) || verdict.notes, site: reviewLabel, cycle });
            // Per-bead feedback routing: only beads named in reopenIds
            // carry this round's feedback into the next round's doer
            // prompt -- never a blanket broadcast.
            // The bead's own reason; the verdict notes when it has none.
            perBeadFeedback.set(id, reasonOf(id) || verdict.notes);
        },
        onSkippedBelowGoal: ({ id }) => skippedBelowGoalIds.push(id),
    }));
    // One-step tier escalation (../tier-escalation.mjs): every bead the
    // reviewer reopened through reopenIds is redone one tier up, once per
    // bead per sprint (balanced/economy only). A NEEDS-DECISION reopen is not
    // a quality verdict and never escalates. Written before the D-push below.
    const reviewerReopened = new Set((Array.isArray(verdict.reopenIds) ? verdict.reopenIds : [])
        .filter((id) => typeof id === 'string' && reopenedIds.has(id)));
    if (reviewerReopened.size > 0) {
        await applyEscalations({
            beads: roundBeads.filter((b) => b && reviewerReopened.has(String(b.id))),
            policy: tierPolicy, escalations, reason: ESCALATION_REASONS.REOPEN,
            command, member: backlogMember, log,
            // Only to a tier some doer serves (tier eligibility).
            servedTiers: (sprintState && sprintState.doerServedTiers) || null,
        });
    }
    // A NEEDS-DECISION verdict: record the decision for an operator and set
    // the named bead aside -- see ../decisions.mjs. A closed bead was
    // reopened just above, through the same guarded reopen call
    // (reviewerReopenEntries).
    let decisionReturned = false;
    await applyReviewerDecision({
        verdict, scopeIds: assignedBeadIds, reopenedIds, sprintState, command,
        member: backlogMember, bdListScoped, cycle, round: devRounds,
        site: reviewLabel, log,
        onRejected: () => { decisionReturned = true; },
    });
    // A NEEDS-DECISION the engine returned (already answered, or an engine
    // question) is no review verdict: nothing was reviewed, reopened or set
    // aside. Do not count this as the cycle's review, so Cycle Evaluation runs
    // the Re-Review this cycle (its prompt carries the binding answer and the
    // returned feedback is on the bead) instead of losing a whole cycle.
    if (decisionReturned) {
        reviewedThisCycle = false;
        log(`${reviewLabel}: the reviewer's NEEDS-DECISION was returned to it -- this round does not count as the cycle's review; the Re-Review at Cycle Evaluation reviews again.`);
    }
    // Fold this round's reviewer `replanIds` (absent/undefined on
    // verdicts that do not use it, so a no-op then) into the cycle's
    // running union, consulted at the top of the next iteration's
    // currentReady computation above. Only ids that were ACTUALLY
    // reopened this round are tracked -- an id the reviewer named in
    // replanIds without ALSO naming it in reopenIds (contrary to the
    // buildReviewerPrompt instruction above) is dropped rather than
    // silently ignored: logged here so the drop is visible in the run
    // log instead of vanishing with no trace.
    // This is the replan loop guard's single enforcement point. A bead
    // that has ALREADY been through one in-cycle scoped replan this cycle
    // (replannedThisCycle) is refused a SECOND: it stays reopened (real
    // dev feedback still applies) but is NOT re-added to replanIds, so
    // the develop loop above never dispatches a second scoped planner
    // pass for it -- it is handed to the next cycle's planner instead.
    // This is what makes "max one scoped replan per bead per cycle" hold
    // regardless of the round budget.
    for (const id of foldReplanIds({
        replanIds: verdict.replanIds, reopenedIds, replannedThisCycle, cycle, log,
    })) {
        replanIds.add(id);
    }
    // newTasks that landed at an in-goal priority -- one of these (or a
    // surviving reopen) is what keeps a red branch from being left with no
    // dispatchable work (see ensureRedBranchFixTask below).
    let inGoalNewTaskCount = 0;
    for (const newTask of verdict.newTasks) {
        // Validate BEFORE interpolation -- see validateNewTask() above
        // for why this is an allowlist, not escaping. A rejection is
        // logged, recorded for the final-review evidence summary, and
        // skipped; it must never abort the sprint over one bad newTask.
        const validation = validateNewTask(newTask);
        if (!validation.ok) {
            log(`Reviewer newTasks: REJECTED (not sent to bd create) -- ${validation.reason}`);
            rejectedNewTasks.push({ cycle, reason: validation.reason, raw: newTask });
            // Track it for resurfacing into the NEXT planning-phase
            // dispatch too -- see trackRejectedNewTaskForResurfacing()'s
            // doc comment.
            pendingRejectedNewTasks = trackRejectedNewTaskForResurfacing(pendingRejectedNewTasks, {
                title: newTask && newTask.title, description: newTask && newTask.description,
                reason: validation.reason, cycle,
            });
            // A rejected finding must never simply vanish -- persist it
            // verbatim to the parent bead's notes as a fallback (itself
            // non-fatal: a notes write failure degrades to the run log,
            // never an abort).
            try {
                await appendRejectedFindingToParentNotes({
                    command, member: backlogMember, parentId: targetIssues[0],
                    newTask, reason: validation.reason, cycle, log,
                });
            } catch (noteErr) {
                log(`[fleet-sprint] rejected-finding notes fallback FAILED (non-fatal): ${noteErr.message}; finding preserved VERBATIM in this run log: ${JSON.stringify(newTask)}`);
            }
            continue;
        }
        const { title, description, priority } = validation;
        // A bead can only have one parent -- see the matching
        // comment on the re-review newTasks site below.
        //
        // Mint the child id through the supervisor-owned allocator so two
        // concurrent sprints creating follow-up work under the SAME
        // parent never derive the same child id. Under the null client
        // (lone sprint) childId is null and bd derives the id as before.
        const persisted = await persistNewTaskBestEffort({
            command, member: backlogMember, parentId: targetIssues[0],
            newTask, cycle, log, stage: 'develop-review',
            createFn: async () => {
                const floor = await computeChildFloor({ command, member: backlogMember, parentId: targetIssues[0], log });
                await createChildBeadWithAllocatedId({
                    command, allocator: childIdAllocator, member: backlogMember,
                    title, description, priority, parentId: targetIssues[0],
                    sprintId: sprintMutexId, floor, log,
                    label: `Create follow-up task from reviewer newTasks: ${title}`,
                });
            },
        });
        // This title just landed as a real bead -- if it was a
        // resubmission of an earlier rejected item, drop it from the
        // pending resurface list so it stops reappearing in future
        // planning prompts. Pass title+description (not just title) so a
        // resubmission that also corrected its title still clears via its
        // unchanged description.
        if (persisted) {
            pendingRejectedNewTasks = clearResubmittedNewTask(pendingRejectedNewTasks, { title, description });
            if (isInGoalPriority(priority, goalMax)) inGoalNewTaskCount += 1;
        }
    }

    // A red branch must never be left with zero open work: when the verdict
    // reports failing build/tests and no reopen or in-goal newTask survived
    // (all filtered by the goal-scope guard, or none named), file one in-goal
    // fix task carrying the reviewer's notes.
    await ensureRedBranchFixTask({
        verdict,
        reopenedCount: reopenedIds.size,
        inGoalNewTaskCount,
        skippedReopenIds: (verdict.reopenIds || []).filter((id) => typeof id === 'string' && !reopenedIds.has(id)),
        goal: validated.goal,
        site: reviewLabel,
        bdListScoped, log,
        createTask: (task) => persistNewTaskBestEffort({
            command, member: backlogMember, parentId: targetIssues[0],
            newTask: task, cycle, log, stage: 'develop-review-red-branch',
            createFn: async () => {
                const floor = await computeChildFloor({ command, member: backlogMember, parentId: targetIssues[0], log });
                return createChildBeadWithAllocatedId({
                    command, allocator: childIdAllocator, member: backlogMember,
                    title: task.title, description: task.description, priority: task.priority,
                    parentId: targetIssues[0], sprintId: sprintMutexId, floor, log,
                    label: `Create red-branch fix task: ${task.title}`,
                });
            },
        }),
    });

    // A CHANGES_NEEDED whose only reopenIds were skipped as below goal, with
    // no in-goal newTask, no red-branch fix task and no pending decision, does
    // not block the sprint exit (see belowGoalOnlyReopenIds).
    belowGoalOnlySkippedIds = belowGoalOnlyReopenIds({
        verdict: verdict,
        skippedBelowGoalIds,
        reopenedCount: reopenedIds.size,
        inGoalNewTaskCount,
        pendingDecisionCount: sprintState && sprintState.pendingDecisions instanceof Map ? sprintState.pendingDecisions.size : 0,
    });
    if (belowGoalOnlySkippedIds) {
        log(`${reviewLabel}: CHANGES_NEEDED named only reopenIds below this sprint's goal ${validated.goal}, all skipped (${belowGoalOnlySkippedIds.join(', ')}), with no in-goal newTask, no failing build and no pending decision -- treated as APPROVED for the exit decision; the skipped bead(s) are carried over.`);
    }

    // The orchestrator just MUTATED beads (reopens + newTask creates) in
    // its own clone -- D-push so members observe them on their next
    // dispatch's D-pull.
    await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
    } // end assignedBeadIds.length > 0 (Review dispatch + orchestrator-applied transitions)

    return { lastReviewVerdict, reviewedThisCycle, pendingRejectedNewTasks, lastBuildFailing, belowGoalOnlySkippedIds };
}

/**
 * The CATCH-UP review before the Final Review verdict is dispatched: reviews
 * every bead this sprint dispatched that is closed now but never entered any
 * review round's scope (catchUpReviewBeadIds). A streak whose beads were
 * still open at attribution is marked FAILED and contributes nothing to its
 * round's scope, and a close behind a failed publish is skipped by
 * reviewScopeBeadIds -- when such a close lands later its code would
 * otherwise reach the sprint's PR with no review at all.
 *
 * Called by phases/final-review.mjs (through runner.js's injected
 * `reviewCatchUp` closure) right AFTER Final Review's own D-pull and its
 * fresh scoped closed-list read, whose ids arrive as `closedIds`: this phase
 * issues no read of its own, so a sprint with nothing to catch up pays no
 * extra command at all. With catch-up ids it runs ONE runReviewPhase round
 * over exactly those ids, so its verdict/reopen/newTask handling applies
 * unchanged. When no review can run (the run's budget is spent), it reopens
 * those beads instead -- never passing them to Final Review unreviewed --
 * logs the decision and D-pushes the reopens.
 *
 * @param {object} state Explicit phase state: the runReviewPhase inputs that
 *   are not per-round, plus `closedIds` (in-scope closed bead ids, freshly
 *   read after a D-pull) and `budget` (the workflow run's budget).
 * @returns {Promise<{
 *   catchUpIds: string[], ran: boolean, reviewed: boolean, reopenedIds: string[],
 *   lastReviewVerdict: string|undefined, pendingRejectedNewTasks: object[],
 *   lastBuildFailing: boolean,
 * }>} `ran` is true when this phase reviewed or reopened anything (the
 *   caller's counts are then stale and must be re-read).
 */
export async function runReviewCatchUpPhase({
    phase, log, command,
    cycle, validated, targetIssues, backlogMember,
    gitSync, sprintState,
    closedIds,
    rejectedNewTasks,
    lastReviewVerdict, pendingRejectedNewTasks, lastBuildFailing = false,
    budget,
    dispatchReview, bdListScoped, goalMax, workedOnIds, recordReopen,
    childIdAllocator, sprintMutexId,
    computeChildFloor, createChildBeadWithAllocatedId,
    trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
    titleById = new Map(),
    tierPolicy = null,
}) {
    const ledger = sprintState && sprintState.reviewedScopeIds instanceof Set ? sprintState.reviewedScopeIds : new Set();
    const unchanged = { catchUpIds: [], ran: false, reviewed: false, reopenedIds: [], lastReviewVerdict, pendingRejectedNewTasks, lastBuildFailing };
    const catchUpIds = catchUpReviewBeadIds({ workedOnIds, closedIds, reviewedIds: ledger });
    if (catchUpIds.length === 0) return unchanged;

    const label = `Review C${cycle} catch-up`;
    const budgetSpent = !!(budget && budget.total !== null && budget.total !== undefined
        && typeof budget.remaining === 'function' && budget.remaining() <= 0);
    if (!budgetSpent) {
        log(`${label}: ${catchUpIds.length} bead(s) this sprint dispatched closed outside any reviewed round (${catchUpIds.join(', ')}) -- reviewing them before Final Review.`);
        try {
            const out = await runReviewPhase({
                phase, log, command,
                cycle, validated, targetIssues, backlogMember,
                gitSync, sprintState,
                // Post-loop: no further develop round consumes these.
                replanIds: new Set(), replannedThisCycle: new Set(), perBeadFeedback: new Map(),
                rejectedNewTasks,
                devRounds: 0,
                streakOutcomes: [{ beadIds: catchUpIds, closedIds: catchUpIds }],
                readyTitleById: titleById,
                lastReviewVerdict, reviewedThisCycle: false, pendingRejectedNewTasks, lastBuildFailing,
                dispatchReview, bdListScoped, goalMax, workedOnIds, recordReopen,
                childIdAllocator, sprintMutexId,
                computeChildFloor, createChildBeadWithAllocatedId,
                trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
                phaseLabel: label,
                tierPolicy,
            });
            return {
                catchUpIds, ran: true, reviewed: true, reopenedIds: [],
                lastReviewVerdict: out.lastReviewVerdict,
                pendingRejectedNewTasks: out.pendingRejectedNewTasks,
                lastBuildFailing: out.lastBuildFailing,
            };
        } catch (err) {
            if (!(err instanceof BudgetExceededError)) throw err;
            log(`${label}: the review could not run (${err.message}).`);
        }
    }

    // No review can run: reopen instead, so these beads are never passed to
    // Final Review as done without a review.
    log(`${label}: no review can run (the run's budget is spent) -- reopening ${catchUpIds.join(', ')} instead, so they are not passed to Final Review unreviewed.`);
    const reopenedIds = await applyGuardedReopens({
        entries: catchUpIds,
        bdListScoped, goalMax, goal: validated.goal, log, command,
        member: backlogMember,
        workedOnIds,
        logPrefix: 'Catch-up review reopen',
        buildReopenCommand: ({ id }) => ({
            cmd: `bd update ${id} --status=open`,
            label: `Reopen ${id}: closed outside any reviewed round and no review could run`,
        }),
        onReopened: ({ id }) => { if (typeof recordReopen === 'function') recordReopen(id); },
    });
    if (reopenedIds.length > 0) await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
    return { ...unchanged, catchUpIds, ran: reopenedIds.length > 0, reopenedIds };
}
