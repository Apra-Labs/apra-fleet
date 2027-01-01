// =============================================================================
// PHASE MODULE: Develop (apra-fleet-3swo.6.7).
//
// The FOURTH of runSprintCycle's twelve phase() boundaries -- one round of
// doer work: group this round's ready beads into streaks, pack the streaks
// into per-doer ordered worklists, and run every streak turn through the
// serialized doer barrier, recording a per-streak (and per-bead) outcome for
// each. Moved verbatim out of runner.js: every prompt, log line, dispatch
// option, sync bracket and outcome shape is byte-identical to the inline
// version, so the golden transcript is unchanged. Move-only, no behaviour
// change.
//
// WHERE THIS PHASE STARTS AND STOPS. It starts at its own phase() call and
// ends at the "streak outcomes" log line -- NOT at the next phase() call.
// Review runs in the SAME round loop iteration and consumes this phase's
// results, so the boundary is drawn where the doer work finishes rather than
// where the next label is emitted. Everything before the phase() call (the
// round loop's ready-set query, the scoped-replan branch -- now
// ./replan.mjs -- and the replan short-circuit that computes `currentReady`)
// stays in runner.js, because all three decide WHETHER this phase runs and
// two of them use loop control (`break`/`continue`) that cannot be expressed
// from inside a function.
//
// WHY devRounds IS PASSED IN ALREADY INCREMENTED. Same reason as ./replan.mjs:
// `devRounds` is the round loop's own counter, so the increment stays next to
// the loop and the incremented value arrives here only to build the
// `Develop C{cycle} R{devRounds}` label (and the two log lines that name the
// round).
//
// EXPLICIT STATE, NOT A CLOSURE. The inline version read roughly twenty
// runSprintCycle/round-loop locals off the enclosing scope. They arrive as
// one explicit state argument now, including `sprintState` -- the per-sprint
// resolved state from ../sprint-state.mjs, which the post-dispatch
// verifyDoerStreakClosed() read genuinely consumes -- and `parallel`, the
// workflow seam the per-worklist fan-out runs through. `perBeadFeedback` is a
// Map this phase only READS (the reviewer populates it); nothing here
// reassigns a caller binding, which is why the two values Review needs come
// back as an ordinary return value rather than being threaded.
//
// WHY THE RUNNER HELPERS ARE INJECTED RATHER THAN IMPORTED. claimBeadsBatched,
// verifyDoerStreakClosed, normalizeTierToken and kbQueryTerms are all exported
// BY runner.js. Importing them here would make phases/develop.mjs <->
// runner.js a circular pair for the sake of four helpers, so they come through
// the state argument instead -- the same rule phases/plan.mjs's header states.
// The dependencies that live in real sibling modules (dispatchRole/TURN_BASES,
// the prompt builders, the worklist/streak functions, policyFor, the error
// classes) are imported directly.
//
// GUARD COVERAGE: registered as 'phases/develop.mjs' in ../guarded-modules.mjs.
// It carries NO command() call site of its own -- every bd read/write it needs
// goes through an injected runner helper or a gitSync bracket (the
// NEEDS-DECISION writes run in ../decisions.mjs, inside one) -- plus the two
// dispatchRole call sites for the streak-assignment and doer ladders.
// =============================================================================

import { pathsFromText } from '../kb-hints.mjs';
import { WorkflowError } from '@apralabs/apra-fleet-workflow';

import { dispatchRole, TURN_BASES, clampMaxTurns } from '../dispatch-role.mjs';
import { buildStreakAssignmentPrompt, buildDoerPrompt } from '../prompts.mjs';
import {
    selectStreaks, groupStreaksFromLaneMetadata, streakRequiredTier,
    resolveWorklistTierPolicy, hasContextHeadroomForResume, assignDoerWorklists,
    splitLanesByTier, laneTier, formatLaneSplitLog,
} from '../worklists.mjs';
import { reproducesPrePolicyTiers } from '../tier-policy.mjs';
import {
    effectiveBeadTier, beadWasEscalated, isVerifyFailureOutcome, applyEscalations, ESCALATION_REASONS,
} from '../tier-escalation.mjs';
import { isPostDispatchSyncFailure, MemberPermissionDeniedError, PERMISSION_DENIED_DISPATCH_REASON } from '../errors.mjs';
import { isPermissionScopePostDispatchSyncFailure } from '../dispatch-failure.mjs';
import { policyFor } from '../role-policies.mjs';
import { CLAIMED_ELSEWHERE_REASON } from '../orphan-reclaim.mjs';
import { openBlocksDependents, parseBdJson, LIVE_EVIDENCE_LABEL } from '../beads-scope.mjs';
import { doerBlockedReason, hasDoerBlockedNote, buildDoerBlockedNoteCommand } from '../beads-transitions.mjs';
import { classifyBlockedReport, VERIFY_NO_CHANGE_KIND, VERIFY_NO_CHANGE_REASON, REPEATED_TIMEOUT_KIND } from '../set-aside.mjs';
import { NEEDS_DECISION, validateDecisionRequest, recordPendingDecision } from '../decisions.mjs';
import { attributionMismatchLine, verifiedPresentUnclosed, engineCloseCommand } from '../streak-attribution.mjs';

/**
 * Runs ONE Develop round: streak grouping, per-doer worklist packing, and the
 * serialized doer streak turns, with per-streak outcome attribution.
 *
 * @param {object} state Explicit phase state; see this file's header.
 * @returns {Promise<{
 *   streakOutcomes: object[],
 *   readyTitleById: Map<string, string>,
 * }>} `streakOutcomes` is this round's per-streak attribution (the Review
 *   phase filters its scope off it); `readyTitleById` is the stable
 *   (title, id) sort key Review's evidence command and reviewer prompt use so
 *   the non-deterministic completion order of parallel doer dispatches never
 *   leaks into a prompt.
 */
/**
 * The doer tier rule. beadTier: a bead's escalated tier when it was escalated,
 * else its declared model (an escalated bead anchors its own sub-lane, so it
 * runs at its escalated tier alone when its lane-mates were not escalated).
 * doerTierFor: the tier a doer dispatch of `streak` (its beads `beadIds`,
 * after any claim) requests. balanced/economy: the lane's own tier. quality:
 * the max tier in a packed round (and whenever doer eligibility routes, so
 * the routed tier is the tier that runs), else the first bead's. Then
 * doerDefault. undefined = the member default (standard).
 * @param {{ tierPolicy: object, escalations: Map|undefined, eligibilityActive: boolean }} opts
 */
export function createDoerTierRule({ tierPolicy, escalations, eligibilityActive = false }) {
    const singleTierLanes = !reproducesPrePolicyTiers(tierPolicy);
    const beadTier = (b) => effectiveBeadTier(b, escalations);
    const escalatedBead = (b) => beadWasEscalated(b, escalations);
    const doerTierFor = (streak, beadIds, packed, modelOf) => {
        const streakModels = [...new Set(beadIds.map((id) => modelOf(id)).filter(Boolean))];
        let doerModel = streakModels[0];
        if (singleTierLanes) {
            // A lane naming no tier at all (e.g. a literal provider model id)
            // passes its declared model through unchanged.
            doerModel = laneTier(streak, beadTier, escalatedBead) || streakModels[0];
        } else if (packed || eligibilityActive) {
            // A streak must never dispatch below its REQUIRED tier (the max of
            // its beads' declared models) in a packed round.
            const requiredTier = streakRequiredTier(streak);
            if (requiredTier) doerModel = requiredTier;
        }
        // tierOverrides.doerDefault: the tier of a dispatch whose beads
        // declare none (unset in every preset: the member default).
        if (!doerModel && tierPolicy && tierPolicy.doerDefault) doerModel = tierPolicy.doerDefault;
        return { doerModel, streakModels };
    };
    return { singleTierLanes, beadTier, escalatedBead, doerTierFor };
}

/**
 * The tier each planned task bead's doer dispatch runs at, by the same rule
 * Develop routes with: lanes from the plan's lane metadata (one bead per lane
 * when a bead has none), split into single-tier segments under
 * balanced/economy (every segment, not only this round's head), then the
 * routing tier of each segment (doerTierFor, packed) -- so a [test] bead
 * rides its lane's tier. A request naming no tier runs at standard.
 * @param {{ beads: object[], tierPolicy: object, escalations: Map|undefined,
 *   normalizeTierToken: (raw: unknown) => unknown }} opts
 * @returns {Array<{ id: string, tier: string }>}
 */
export function plannedDoerTiers({ beads, tierPolicy, escalations, normalizeTierToken }) {
    const list = Array.isArray(beads) ? beads : [];
    if (list.length === 0) return [];
    const rule = createDoerTierRule({ tierPolicy, escalations, eligibilityActive: true });
    const grouped = groupStreaksFromLaneMetadata(list);
    const lanes = grouped ? grouped.streaks : list.map((b) => [b]);
    const segments = [];
    if (rule.singleTierLanes) {
        let pending = lanes;
        while (pending.length > 0) {
            const split = splitLanesByTier(pending, { tierOf: rule.beadTier, pinned: rule.escalatedBead });
            segments.push(...split.streaks);
            pending = split.held;
        }
    } else {
        segments.push(...lanes);
    }
    const modelById = new Map(list.map((b) => [b.id, normalizeTierToken(b.metadata && b.metadata.model)]));
    const modelOf = (id) => modelById.get(id);
    return segments.flatMap((seg) => {
        const requested = rule.doerTierFor(seg, seg.map((b) => b.id), true, modelOf).doerModel;
        const tier = ['cheap', 'standard', 'premium'].includes(requested) ? requested : 'standard';
        return seg.map((b) => ({ id: b.id, tier }));
    });
}

export async function runDevelopPhase({
    // Presentation + dispatch seams.
    phase,
    log,
    command,
    parallel,
    dispatchCtx,
    // Sprint identity/config.
    cycle,
    validated,
    args,
    backlogMember,
    // Per-sprint resolved state (../sprint-state.mjs), the git/beads sync
    // brackets every doer dispatch and verification read goes through, and the
    // dashboard refresh each completed streak turn triggers.
    sprintState,
    gitSync,
    updateDashboard,
    // The KB clients the doer prompt is primed from.
    kbPriming,
    kbInjection,
    kbWork,
    // Per-round inputs. `devRounds` arrives already incremented (see header);
    // `perBeadFeedback` is read-only here.
    devRounds,
    currentReady,
    doerPool,
    perBeadFeedback,
    // Injected runner helpers -- see the header for why these are not imports.
    // `bdListScoped` is read only to find the open in-scope dependents of a
    // doer-BLOCKED bead (see doctorBlockedIds below).
    bdListScoped,
    // Read only on the doer-BLOCKED path, right after bdListScoped(''), so it
    // is served from the same snapshot: the status of a prerequisite that
    // lies outside the sprint scope.
    fetchAllBeadsShared,
    claimBeadsBatched,
    verifyDoerStreakClosed,
    normalizeTierToken,
    kbQueryTerms,
    // The run's resolved tier policy (tier-policy.mjs, held on the run
    // context). Absent or quality: today's doer pricing (first-bead pick,
    // required-tier max in packed rounds). balanced/economy: single-tier lanes
    // (see the split below) and the lane's own tier.
    tierPolicy = null,
    // Launch-time tier routing (../tier-eligibility.mjs). When a doer does
    // not serve every tier, streaks pack only onto doers serving their
    // effective tier. Absent, or every doer serving every tier: unchanged.
    tierRouting = null,
}) {
    phase(`Develop C${cycle} R${devRounds}`);
    // One-step tier escalations held for the run (../tier-escalation.mjs).
    const escalations = sprintState.tierEscalations || (sprintState.tierEscalations = new Map());

    // Doer tier eligibility: only when some doer serves fewer than every tier.
    const doerServed = doerPool.map((m) => (tierRouting ? tierRouting.served(m) : null));
    const doerEligibility = Boolean(tierRouting && tierRouting.active
        && doerServed.some((served) => Array.isArray(served) && served.length < 3));
    // The ONE doer tier rule (createDoerTierRule), shared by routing, the
    // dispatch and the post-plan eligibility check (plannedDoerTiers).
    const { singleTierLanes, beadTier, escalatedBead, doerTierFor } = createDoerTierRule({
        tierPolicy, escalations, eligibilityActive: doerEligibility,
    });

    // --- Permission-scope publish-blocked carry-over (apra-fleet-2wdc.4) ---
    // A permission-scope post-dispatch sync failure (runStreakTurn's
    // dispatchError handling below) can NEVER be fixed by re-dispatching: the
    // App/token permission set that refused the push is the SAME set a fresh
    // dispatch would push with, so a bead flagged here would otherwise be
    // re-selected into `currentReady` every subsequent round -- and every
    // subsequent CYCLE, since `sprintState` is created once per sprint and
    // threaded unchanged through every phase call (see ../sprint-state.mjs) --
    // spinning the sprint on a wall only an operator (granting the missing
    // permission in the App's own settings) can clear. `permissionScopeBlockedBeads`
    // is lazily attached to `sprintState` rather than passed as its own
    // parameter, so this stays a develop.mjs-local concern with no change to
    // sprint-state.mjs's documented shape or to runner.js's call site --
    // consistent with review.mjs's own precedent of mutating a caller-held
    // Map/Set in place (`replanIds`/`replannedThisCycle`) rather than
    // threading a new return value through every round.
    sprintState.permissionScopeBlockedBeads = sprintState.permissionScopeBlockedBeads || new Map();
    const permissionScopeBlockedBeads = sprintState.permissionScopeBlockedBeads;
    const carriedOverBlocked = currentReady.filter((b) => permissionScopeBlockedBeads.has(b.id));
    if (carriedOverBlocked.length > 0) {
        for (const b of carriedOverBlocked) {
            log(`[Sync] PUBLISH BLOCKED (carried over from an earlier round this sprint): bead '${b.id}' -- ${permissionScopeBlockedBeads.get(b.id)}`);
        }
        log(
            `Develop C${cycle} R${devRounds}: excluding ${carriedOverBlocked.length} bead(s) already publish-blocked by a ` +
            `permission-scope sync failure (${carriedOverBlocked.map((b) => b.id).join(', ')}) from this round's streak ` +
            'assignment -- not re-dispatching for that reason alone until an operator grants the missing permission.'
        );
        currentReady = currentReady.filter((b) => !permissionScopeBlockedBeads.has(b.id));
    }

    // --- Doer-BLOCKED set-aside carry-over ---
    // A bead a doer reported BLOCKED (see recordDoerBlocked below), plus every
    // open in-scope bead depending on it over 'blocks' edges, is set aside for
    // the rest of the RUN: re-dispatching it would only hit the same block, and
    // its dependents cannot start until it closes. Same lazily-attached,
    // sprint-lifetime Map pattern as permissionScopeBlockedBeads above, so the
    // exclusion holds across rounds AND cycles. Each entry is
    // { kind: 'blocked'|'dependent', blockedBy, reason, cycle, round } --
    // `blockedBy` is the bead the doer reported (itself, for kind 'blocked'),
    // and cycle/round record when the bead was first set aside. Lane-mates of
    // the blocked bead are NOT set aside: lower-order ones return to the next
    // round's pool; higher-order ones stay open but are held back by lane
    // order (the runner's holdBackByLaneOrder), and count as stuck for the
    // immediate-stall check.
    sprintState.doctorBlockedIds = sprintState.doctorBlockedIds || new Map();
    const doctorBlockedIds = sprintState.doctorBlockedIds;
    // Beads whose doer streak ran out of max_total_s this run (bead id ->
    // { count, note }). The first timeout re-dispatches the bead once on
    // changed input (escalated tier, `note` in the prompt); a second sets it
    // aside (REPEATED_TIMEOUT_KIND). timedOutFirstIds: this round's first-time
    // timeouts, escalated after the round.
    const doerTimeouts = sprintState.doerTimeouts || (sprintState.doerTimeouts = new Map());
    const timedOutFirstIds = new Set();
    // Beads a doer reported BLOCKED while they still had an open prerequisite
    // in this sprint: they WAIT (id -> { on, cycle, round }) instead of being
    // set aside, and doctorBlockedIds keeps genuine blockers only. The runner's
    // ready set (dispatchableReadyLeafBeads) holds a waiting bead back until
    // its prerequisites close; the entry is kept for the "Waited this run"
    // report line and to bound the retry (a second BLOCKED sets it aside).
    sprintState.waitingIds = sprintState.waitingIds || new Map();
    const waitingIds = sprintState.waitingIds;
    const setAsideReady = currentReady.filter((b) => doctorBlockedIds.has(b.id));
    if (setAsideReady.length > 0) {
        log(
            `Develop C${cycle} R${devRounds}: excluding ${setAsideReady.length} bead(s) set aside after a doer BLOCKED report ` +
            `(${setAsideReady.map((b) => `${b.id}: ${doctorBlockedIds.get(b.id).reason}`).join('; ')}) from this round's streak ` +
            'assignment -- not re-dispatching them this run.'
        );
        currentReady = currentReady.filter((b) => !doctorBlockedIds.has(b.id));
    }
    if (currentReady.length === 0) {
        log(setAsideReady.length > 0
            ? `Develop C${cycle} R${devRounds}: every still-ready bead this round is set aside (doer-BLOCKED or publish-blocked) -- skipping streak assignment and dispatch entirely.`
            : `Develop C${cycle} R${devRounds}: every still-ready bead this round is publish-blocked -- skipping streak assignment and dispatch entirely.`);
        return { streakOutcomes: [], readyTitleById: new Map() };
    }

    // Records the bead(s) a doer reported BLOCKED, and their open in-scope
    // 'blocks' dependents, on doctorBlockedIds. WHICH open beads are blocked is
    // read off the report's structured `blockedIds` field, never its notes:
    // the reported ids that the engine's own read-back still shows open. An
    // explicit empty `blockedIds` means the doer left nothing open BECAUSE of
    // the block, so nothing is set aside. With the field omitted, the only
    // unambiguous case is a single-bead dispatch whose one bead is still open:
    // that bead is the blocked one. In any larger dispatch an open bead the
    // doer did not name may simply not have been reached (for example after
    // the doer closed an earlier bead as blocked and stopped), so a bead the
    // doer never named is never set aside: nothing is set aside and the
    // existing left-open retry applies.
    //
    // Beads the report names in `liveEvidenceIds` are handled first and are
    // never set aside: see applyLiveEvidenceMarker below. A named bead whose
    // marker label write failed is set aside here, ahead of the blockedIds
    // ladder, so it is never re-dispatched to a doer that would only report
    // it live again.
    const recordDoerBlocked = async ({ report, unclosedIds, streakIds, doerMember }) => {
        const { labelled: liveIds, failed: labelFailed } = await applyLiveEvidenceMarker({ report, unclosedIds, streakIds });
        const labelFailedById = new Map(labelFailed.map((f) => [f.id, f.error]));
        const hasField = Array.isArray(report.blockedIds);
        const reported = hasField
            ? report.blockedIds.map(String).filter((id) => !liveIds.includes(id) && !labelFailedById.has(id))
            : [];
        let blockedIds = [];
        if (liveIds.length > 0 && unclosedIds.every((id) => liveIds.includes(id))) {
            blockedIds = [];
        } else if (hasField && reported.length === 0) {
            log(
                `Doer streak [${streakIds.join(', ')}] reported BLOCKED with an empty blockedIds -- no bead was left open ` +
                'because of the block, so nothing is set aside; the open beads stay eligible for the next round.'
            );
        } else if (reported.length > 0) {
            blockedIds = reported.filter((id) => unclosedIds.includes(id));
            const ignored = reported.filter((id) => !unclosedIds.includes(id));
            if (ignored.length > 0) {
                log(`Doer streak [${streakIds.join(', ')}] reported blockedIds not open in this streak (ignored): ${ignored.join(', ')}.`);
            }
        } else if (streakIds.length === 1 && unclosedIds.length === 1 && liveIds.length === 0 && labelFailed.length === 0) {
            blockedIds = [...unclosedIds];
        } else if (labelFailed.length === 0) {
            log(
                `Doer streak [${streakIds.join(', ')}] reported BLOCKED with ${unclosedIds.length} bead(s) still open ` +
                'and no blockedIds naming which -- cannot tell blocked from not reached, so nothing is set aside; ' +
                'the open beads stay eligible for the next round.'
            );
        }
        if (blockedIds.length === 0 && labelFailed.length === 0) return;
        const where = { cycle, round: devRounds };
        // The doer's own notes are carried verbatim (whitespace-collapsed,
        // never shortened) so the stall report says what to fix; they are
        // reported, never parsed. They used to be capped at 300 characters,
        // which cut an operator-facing request to a few words in the stall
        // abort text.
        const doerNotes = typeof report.notes === 'string' ? report.notes.replace(/\s+/g, ' ').trim() : '';
        const doerReason = `doer on member '${doerMember}' reported BLOCKED on streak [${streakIds.join(', ')}]` +
            (doerNotes ? `: ${doerNotes}` : '');

        // Wait vs set-aside, decided mechanically from the bead graph (never
        // from the notes): a reported bead that still has an open
        // prerequisite in this sprint -- an open 'blocks' dependency or an
        // open lower-order lane-mate -- WAITS (sprintState.waitingIds) instead
        // of being set aside; it is not dispatched again until those close. A
        // bead with no open prerequisite, or one that already waited once, or
        // one whose open prerequisite lies outside the sprint scope (it cannot
        // close in this run), is set aside as before. The streak's own beads
        // are read from the verified unclosedIds (fresh) rather than the
        // possibly older snapshot.
        let scopeBeads = [];
        let allBeads = [];
        if (typeof bdListScoped === 'function') {
            const closedNow = new Set(streakIds.filter((id) => !unclosedIds.includes(id)));
            scopeBeads = (await bdListScoped('')).map((b) => (b && closedNow.has(b.id) ? { ...b, status: 'closed' } : b));
            if (typeof fetchAllBeadsShared === 'function') allBeads = await fetchAllBeadsShared();
        }
        const decision = blockedIds.length > 0
            ? classifyBlockedReport({ blockedIds, scopeBeads, allBeads, doctorBlockedIds, waitingIds })
            : { wait: [], setAside: [] };
        const fresh = [];
        const waitedNow = [];
        for (const [id, error] of labelFailedById) {
            if (doctorBlockedIds.has(id)) continue;
            doctorBlockedIds.set(id, {
                kind: 'blocked', blockedBy: id,
                reason: `${doerReason} -- the doer reported it needs live integration evidence, but writing the ` +
                    `${LIVE_EVIDENCE_LABEL} label failed (${error}); fix the bd write and label it so the Integration Test phase verifies it`,
                ...where,
            });
            fresh.push(id);
        }
        for (const w of decision.wait) {
            waitingIds.set(w.id, { on: [...w.on], ...where });
            waitedNow.push(w.id);
        }
        for (const s of decision.setAside) {
            doctorBlockedIds.set(s.id, {
                kind: 'blocked', blockedBy: s.id,
                reason: s.suffix ? `${doerReason}${s.suffix}` : doerReason,
                ...where,
            });
            fresh.push(s.id);
        }
        for (const id of waitedNow) {
            log(
                `Doer BLOCKED wait C${cycle} R${devRounds}: bead '${id}' waiting on ${waitingIds.get(id).on.join(', ')} ` +
                '(open prerequisite(s) in this sprint) -- not set aside; it is not dispatched again until they close.'
            );
        }
        await saveDoerBlockedReason({ ids: [...new Set([...blockedIds, ...labelFailedById.keys()])], notes: report.notes, streakIds });
        if (fresh.length === 0) return;
        let dependents = new Map();
        if (typeof bdListScoped === 'function') {
            dependents = openBlocksDependents(fresh, scopeBeads);
        }
        const freshDependents = [];
        for (const [id, root] of dependents) {
            if (doctorBlockedIds.has(id)) continue;
            doctorBlockedIds.set(id, {
                kind: 'dependent', blockedBy: root,
                reason: `depends (via blocks edges) on doer-BLOCKED bead '${root}'`,
                ...where,
            });
            freshDependents.push(id);
        }
        log(
            `Doer BLOCKED set-aside C${cycle} R${devRounds}: setting aside for the rest of this run bead(s) ` +
            `[${fresh.join(', ')}] reported BLOCKED and their open dependent(s) [${freshDependents.join(', ')}]; ` +
            `other open bead(s) of streak [${streakIds.join(', ')}] return to the ready pool. Entries: ` +
            JSON.stringify(Object.fromEntries([...fresh, ...freshDependents].map((id) => [id, doctorBlockedIds.get(id)])))
        );
    };

    // Saves the doer's stated reason as a note on each bead its report
    // blocked (waiting or set aside), where the planner and re-planner read it
    // with `bd show`. A bead that already holds the same reason, from any
    // round or sprint, gets no second note. A failed read, write or push is
    // one log line and changes nothing else. `args.now` is the injectable
    // clock for the note's date.
    const saveDoerBlockedReason = async ({ ids, notes, streakIds }) => {
        const failed = (what, err) => log(
            `Doer BLOCKED note C${cycle} R${devRounds}: could not ${what} (streak [${streakIds.join(', ')}], continuing): ` +
            `${String(err && err.message ? err.message : err).replace(/\s+/g, ' ')}`
        );
        try {
            const reason = doerBlockedReason(notes);
            const date = (typeof args?.now === 'function' ? args.now() : new Date()).toISOString().slice(0, 10);
            let written = 0;
            await gitSync.withOpenSyncBracket(async () => {
                for (const id of ids) {
                    try {
                        const read = `bd show ${id} --json`;
                        const bead = [parseBdJson(await command(read, { member_name: backlogMember, silent: true }), read)].flat()[0];
                        if (hasDoerBlockedNote(bead?.notes, reason)) continue;
                        const note = buildDoerBlockedNoteCommand({ id, reason, date });
                        await command(note.cmd, { member_name: backlogMember, silent: true, label: note.label });
                        written += 1;
                    } catch (err) {
                        failed(`save the reason on bead ${id}`, err);
                    }
                }
            });
            if (written > 0) await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
        } catch (err) {
            failed('save the reason', err);
        }
    };

    // A doer that must refuse a bead because its acceptance needs LIVE
    // integration evidence (doers never manufacture it) names that bead in
    // the report's structured `liveEvidenceIds` (never parsed from notes).
    // Each named bead that is assigned to this streak, still open and in the
    // sprint scope gets the live-evidence marker label (LIVE_EVIDENCE_LABEL)
    // through the wrapped command, which drops the beads snapshot; it is NOT
    // set aside as doer-BLOCKED and neither are its dependents. From the next
    // classification on it is a verify target for the Integration Test phase
    // (classifyVerifySet) and readyLeafBeads() never offers it to a doer
    // again. A run without integ-test-playbook.md or deploy.md carries it over
    // with a typed reason at Cycle Evaluation. Any other named id is ignored
    // with a log line. Returns { labelled, failed }: the ids that got the
    // marker, and { id, error } for each whose label write failed.
    const applyLiveEvidenceMarker = async ({ report, unclosedIds, streakIds }) => {
        if (!Array.isArray(report.liveEvidenceIds) || report.liveEvidenceIds.length === 0) return { labelled: [], failed: [] };
        const named = [...new Set(report.liveEvidenceIds.map(String))];
        let scopeIds = null;
        if (typeof bdListScoped === 'function') {
            scopeIds = new Set((await bdListScoped('')).map((b) => b && b.id));
        }
        const accepted = [];
        const ignored = [];
        for (const id of named) {
            if (!streakIds.includes(id)) ignored.push(`${id} (not assigned to this streak)`);
            else if (!unclosedIds.includes(id)) ignored.push(`${id} (not open)`);
            else if (scopeIds && !scopeIds.has(id)) ignored.push(`${id} (not in the sprint scope)`);
            else accepted.push(id);
        }
        if (ignored.length > 0) {
            log(`Doer streak [${streakIds.join(', ')}] reported liveEvidenceIds the engine ignores: ${ignored.join(', ')}.`);
        }
        if (accepted.length === 0) return { labelled: [], failed: [] };
        // A failed label write is logged and returned in `failed`; the
        // caller sets that bead aside (it must not go back to a doer).
        const labelled = [];
        const failed = [];
        await gitSync.withOpenSyncBracket(async () => {
            for (const id of accepted) {
                try {
                    await command(`bd update ${id} --add-label ${LIVE_EVIDENCE_LABEL}`, { member_name: backlogMember, silent: true });
                    labelled.push(id);
                } catch (err) {
                    failed.push({ id, error: err && err.message ? err.message : String(err) });
                    log(
                        `Doer live-evidence C${cycle} R${devRounds}: could not label bead ${id} ${LIVE_EVIDENCE_LABEL} ` +
                        `(streak [${streakIds.join(', ')}]): ${err && err.message ? err.message : err} -- set aside as doer-BLOCKED instead.`
                    );
                }
            }
        });
        if (labelled.length === 0) return { labelled, failed };
        // The engine just mutated beads in its own clone: D-push so every
        // member sees the marker.
        await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
        log(
            `Doer live-evidence C${cycle} R${devRounds}: bead(s) [${labelled.join(', ')}] need live integration evidence ` +
            `(reported by the doer of streak [${streakIds.join(', ')}]) -- labelled ${LIVE_EVIDENCE_LABEL} and routed to ` +
            'the Integration Test phase as verify target(s); not set aside as doer-BLOCKED and never dispatched to a doer again.'
        );
        return { labelled, failed };
    };

    // Records a doer NEEDS-DECISION report (../decisions.mjs): the named
    // bead -- which must still be open in this streak -- gets a decision bead
    // labelled for a human, an appended note with the full request, an entry
    // on sprintState.pendingDecisions, and is set aside (kind
    // 'needs-decision') with its open blocks-edge dependents, so it is never
    // re-dispatched in this run while the decision is pending. Other open
    // beads of the streak are not set aside: lower-order lane-mates return
    // to the pool and higher-order ones are held by lane order. Returns true
    // when the bead was set aside.
    const recordDoerNeedsDecision = async ({ report, unclosedIds, streakIds, doerMember }) => {
        const checked = validateDecisionRequest(report.decision);
        if (!checked.ok) {
            log(`Doer streak [${streakIds.join(', ')}] reported NEEDS-DECISION with an unusable decision (${checked.reason}) -- nothing is set aside; the open beads stay eligible for the next round.`);
            return false;
        }
        const decision = checked.decision;
        if (!unclosedIds.includes(decision.beadId)) {
            log(`Doer streak [${streakIds.join(', ')}] reported NEEDS-DECISION on '${decision.beadId}', which is not open in this streak -- nothing is set aside.`);
            return false;
        }
        let scopeBeads = [];
        if (typeof bdListScoped === 'function') {
            const closedNow = new Set(streakIds.filter((id) => !unclosedIds.includes(id)));
            scopeBeads = (await bdListScoped('')).map((b) => (b && closedNow.has(b.id) ? { ...b, status: 'closed' } : b));
        }
        // A request decision-binding.mjs returns to the doer (an engine-routing
        // question, or a re-ask of an answered decision) is not set aside: the
        // bead stays open with the feedback in its notes, and its next doer
        // dispatch carries the binding operator decisions block.
        let returned = false;
        await gitSync.withOpenSyncBracket(() => recordPendingDecision({
            sprintState, decision,
            raisedBy: `doer on member '${doerMember}'`,
            cycle, round: devRounds, command, member: backlogMember, scopeBeads, log,
            onRejected: () => { returned = true; },
        }));
        // The engine just mutated beads (decision bead, note) in its own
        // clone: D-push so the operator and every member see them.
        await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
        return !returned;
    };

    // Records a doer streak that returned VERIFY (nothing left to code) while
    // the engine's own read-back shows it closed NONE of its beads. Before,
    // such a streak counted as an ordinary left-open failure and its bead came
    // back every round (and every cycle) to a doer that had already said there
    // was nothing to do -- burning the cycle and ending in a stall. Now, after
    // that ONE round, the streak's first still-open bead (in dispatch order:
    // the bead the doer works first, which a lane's later beads wait behind)
    // is set aside for the run (kind VERIFY_NO_CHANGE_KIND) and so carried over
    // instead of re-dispatched. A streak that closed any of its beads made a
    // change and keeps the existing left-open retry for the rest, and so does
    // one whose dispatch committed or left a diff (branch tip or work tree
    // changed) and one whose report claims a close of its own beads. Returns the
    // set-aside id, or null when nothing was set aside.
    const readBranchSnapshot = async (member) => {
        try { return await gitSync.branchSnapshot(member); } catch { return null; }
    };
    // True only when both snapshots read and show the same commit and a clean
    // work tree: a dispatch that committed or left a diff, or whose state
    // cannot be read, is NOT a no-change VERIFY.
    // The tip facts of a FAILED streak outcome: the checkout tip after the
    // dispatch, and tipMoved when it differs from the tip before it (the doer
    // committed). Unknown snapshots yield no facts.
    const tipFactsOf = (before, after) => (after && after.tip
        ? { tip: after.tip, ...(before && before.tip && before.tip !== after.tip ? { tipMoved: true } : {}) }
        : {});
    const branchUnchanged = (before, after) => Boolean(before && after && !after.dirty && before.tip === after.tip);

    // ATTRIBUTION MISMATCH (../streak-attribution.mjs): one loud line when
    // the doer report, the backlog clone and the shared beads remote disagree.
    const logAttributionMismatch = ({ streakIds, report, durability, unclosedIds }) => {
        const line = attributionMismatchLine({ streakIds, report, durability, unclosedIds, where: `C${cycle} R${devRounds}` });
        if (line) log(line);
    };

    // WORK VERIFIED PRESENT, CLOSE MISSING. A doer that reported VERIFY,
    // named a bead in its report's closedIds AND moved the sprint branch tip
    // during the dispatch (its commits are on the branch) did the work; when
    // that bead is nevertheless still open (its own bd close never ran or
    // never stuck) re-dispatching it would re-implement work that already
    // exists, and the round after would review it again. The engine closes
    // it instead -- once per bead per run, on behalf of the bead's holder
    // (engineCloseCommand) -- and re-reads durably; the review that follows
    // covers it like any other close, so the doer's claim is still checked,
    // just not redone. Eligibility: verifiedPresentUnclosed.
    sprintState.engineClosedIds = sprintState.engineClosedIds || new Set();
    const engineClosedIds = sprintState.engineClosedIds;
    const closeVerifiedPresentWork = async ({ streakIds, ids, durability, snapshotBefore, snapshotAfter, doerMember }) => {
        log(
            `Doer streak [${streakIds.join(', ')}] on member '${doerMember}': bead(s) [${ids.join(', ')}] were reported closed by the doer and its commits are on the sprint branch ` +
            `(tip ${snapshotBefore.tip} -> ${snapshotAfter.tip}), but the close is missing -- the engine closes them now instead of re-dispatching work that already exists; the review covers them as usual.`
        );
        let any = false;
        for (const id of ids) {
            engineClosedIds.add(id);
            const holder = durability && durability.assigneeById ? durability.assigneeById[id] : null;
            let res;
            try {
                res = await command(engineCloseCommand(id, holder), {
                    member_name: backlogMember, silent: true, failSoft: true,
                    label: `Engine close of verified-present bead '${id}'`,
                });
            } catch (err) {
                res = { ok: false, error: (err && err.message) || String(err) };
            }
            if (res && res.ok === false) {
                log(`Doer streak [${streakIds.join(', ')}]: the engine close of '${id}' failed (${res.error}); it stays open and is re-dispatched as usual.`);
            } else {
                any = true;
            }
        }
        return any;
    };

    const recordDoerVerifyNoChange = ({ report, streakIds, unclosedIds, doerMember }) => {
        if (unclosedIds.length === 0 || unclosedIds.length !== streakIds.length) return null;
        // The doer's own report must agree that it closed nothing. A report
        // that CLAIMS closes the read-back disproves is a different failure (a
        // false claim, or a close that never reached the shared DB) and keeps
        // the ordinary left-open retry.
        const claimed = Array.isArray(report.closedIds) ? report.closedIds.map(String) : [];
        if (claimed.some((x) => streakIds.includes(x))) return null;
        const id = streakIds.find((x) => unclosedIds.includes(x));
        if (!id || doctorBlockedIds.has(id)) return null;
        const doerNotes = typeof report.notes === 'string' ? report.notes.replace(/\s+/g, ' ').trim() : '';
        doctorBlockedIds.set(id, {
            kind: VERIFY_NO_CHANGE_KIND, blockedBy: id,
            reason: `doer on member '${doerMember}' returned VERIFY on streak [${streakIds.join(', ')}] but closed none of its beads ` +
                '(no change); not re-dispatched to a doer this run' + (doerNotes ? `: ${doerNotes}` : ''),
            cycle, round: devRounds,
        });
        log(
            `Doer VERIFY-no-change set-aside C${cycle} R${devRounds}: setting aside for the rest of this run bead '${id}' -- ` +
            `streak [${streakIds.join(', ')}] reported VERIFY but closed none of its beads, so re-dispatching it would only repeat ` +
            `the same answer. Entry: ${JSON.stringify({ [id]: doctorBlockedIds.get(id) })}`
        );
        return id;
    };

    // A doer streak ended with max_total_time (never retried within the round:
    // the 'doer' row's noRetryReasons). Each still-open bead of the streak is
    // counted: the first timeout queues a one-tier escalation after the round
    // and a note naming the timeout for the bead's next prompt; the second
    // sets the bead aside for the run with REPEATED_TIMEOUT_KIND.
    // A timeout whose dispatch moved the sprint branch tip (its commits are
    // on the branch) made progress: it is treated like a first timeout every
    // time and never sets the bead aside; the stall detector still bounds it.
    const recordDoerTimeout = ({ unclosedIds, doerMember, streakIds, elapsedS, salvageRef, tipMoved = false }) => {
        for (const id of unclosedIds) {
            const prior = doerTimeouts.get(id);
            const count = tipMoved ? 1 : (prior ? prior.count : 0) + 1;
            const facts = `timed out (max_total_time) after ${elapsedS}s on member '${doerMember}' in cycle ${cycle} round ${devRounds}` +
                (salvageRef ? `; its unpublished work is saved on local ref '${salvageRef}'` : '');
            if (count >= 2) {
                doerTimeouts.set(id, { count, note: prior ? prior.note : '' });
                if (doctorBlockedIds.has(id)) continue;
                doctorBlockedIds.set(id, {
                    kind: REPEATED_TIMEOUT_KIND, blockedBy: id,
                    reason: `doer streak [${streakIds.join(', ')}] ${facts}, and the earlier attempt on this bead timed out too; not re-dispatched to a doer this run`,
                    cycle, round: devRounds,
                });
                log(`Doer repeated-timeout set-aside C${cycle} R${devRounds}: setting aside for the rest of this run bead '${id}' -- its second doer dispatch also hit max_total_time. Entry: ${JSON.stringify({ [id]: doctorBlockedIds.get(id) })}`);
                continue;
            }
            doerTimeouts.set(id, {
                count,
                note: `RETRY AFTER A TIMEOUT: the previous doer attempt on this bead ${facts}. The same approach will time out again: ` +
                    'work in smaller steps, commit and push as you go, and reach the VERIFY checkpoint within the time budget.',
            });
            timedOutFirstIds.add(id);
            log(`Doer timeout C${cycle} R${devRounds}: bead '${id}' ${facts}; it is not retried this round and is re-dispatched once next round on changed input (escalated tier when one exists, the timeout named in the prompt).`);
        }
    };

    // --- Streak grouping ------------------------------------------
    // PREFER deterministic grouping straight from the planner's lane
    // metadata (`streak`/`streakOrder`, emitted per planner.md through
    // the same `--metadata` channel as `model`), intersected with THIS
    // round's ready set. When every ready bead carries a `streak` id the
    // grouping is fully determined by the plan, so the runtime "Streak
    // Assignment" LLM dispatch is skipped entirely -- deterministic,
    // zero prompt drift, one fewer agent round-trip. The LLM path below
    // is retained ONLY as a fallback for plans that lack lane metadata;
    // see groupStreaksFromLaneMetadata() for the all-or-nothing rule.
    let streaks, usedFallback, reason;
    const laneGrouping = groupStreaksFromLaneMetadata(currentReady);
    if (laneGrouping) {
        ({ streaks, reason } = laneGrouping);
        usedFallback = false;
        log(
            `Streak grouping: deterministic from lane metadata -- ${laneGrouping.streaks.length} streak(s), ` +
            `no Streak Assignment dispatch (${laneGrouping.streaks.map((s) => `[${s.map((b) => b.id).join(', ')}]`).join(' ')}).`
        );
    } else {
    // --- Streak assignment (FALLBACK) ---------------------------------
    // Reached only when the plan lacks lane metadata (see above).
    // Schema-validated {streaks: string[][]}; falls back to a
    // deterministic one-bead-per-streak grouping whenever the candidate
    // does not cover every ready bead id exactly once -- invalid output,
    // or agent()'s own bounded schema-repair loop exhausted. See
    // selectStreaks().
    log('Streak grouping: no lane metadata on this round\'s ready beads -- falling back to LLM Streak Assignment dispatch (back-compat with pre-eft.76 plans).');
    // apra-fleet-3swo.5.3: the 'streak-assignment' row of
    // role-policies.mjs, executed by dispatchRole. That row owns the
    // one variance nothing else in the table has -- NO git-sync
    // bracket at all, because this is pure compute with no repo access
    // -- plus the deliberate absence of an agentType (this call has no
    // vendored persona of its own; see the streakAssignment schema
    // comment in contracts.mjs, and activating the full `planner`
    // persona on this narrow grouping task makes the model go
    // exploring with its Bash/Read/Grep tools instead of answering
    // from the prompt, which can run long enough to hit the transport
    // timeout), the planner MEMBER borrowed purely for model-tier
    // routing, its own cheap tier, and the transport-default budgets.
    //
    // The bounded semantic-repair re-ask is the row's
    // `semanticRepairReAsks: 1` plus its `select-streaks-validate`
    // postResult step: agent()'s own schema-repair only fixes
    // JSON-shape problems, so a candidate can be schema-valid yet
    // semantically invalid (e.g. bead ids returned with their prefix
    // stripped). Dropping the whole grouping to the one-bead-per-streak
    // fallback silently discards sequencing intent, which on a
    // multi-doer fleet would PARALLELIZE beads the model said must run
    // sequentially. The engine re-asks ONCE with the exact validation
    // failure -- guarded, never looped -- and only then falls back.
    //
    // `validate` is that step: selectStreaks() is what decides whether
    // the fallback is used, and the engine hands its result back as
    // `validation` on BOTH the success path and the degrade path (a
    // spent ladder validates a null candidate, which is exactly the
    // deterministic one-bead-per-streak grouping the old ladder fell
    // back to).
    const streakPrompt = buildStreakAssignmentPrompt({ readyBeadIds: currentReady.map((b) => b.id) });
    const streakOutcome = await dispatchRole(dispatchCtx, 'streak-assignment', {
        prompt: streakPrompt,
        label: 'Streak Assignment',
        repairPrompt: (rejectionReason) => streakPrompt
            + `\n\nYour previous answer was REJECTED: ${rejectionReason}. `
            + 'Return the bead ids exactly as listed -- verbatim, full prefix included.',
        repairLabel: 'Streak Assignment (semantic repair)',
        roleLabel: 'Streak Assignment',
        validate: (candidate) => {
            const selected = selectStreaks(candidate, currentReady);
            return { ok: !selected.usedFallback, reason: selected.reason, result: selected };
        },
    });
    // No duplicate log() dump -- see dispatchReview() for why. The
    // standard AGENT row (label 'Streak Assignment') already renders
    // through the same generic path as every other dispatch.
    ({ streaks, usedFallback, reason } = streakOutcome.validation);
    if (usedFallback) {
        log(`Streak Assignment: using one-bead-per-streak fallback (${reason}).`);
    }
    } // end LLM-fallback branch (no lane metadata)
    // --- Single-tier lanes (balanced/economy) ---------------------------
    // A lane whose implementation beads declare different tiers is split
    // into consecutive single-tier segments in lane order (worklists.mjs
    // splitLanesByTier): no doer dispatch ever runs a cheap bead at a
    // premium lane-mate's tier. [test] and untiered beads ride the tier of
    // the implementation bead before them. Only the first segment runs this
    // round; the rest of the lane is held and re-forms next round, so the
    // segments run strictly in order, never beside each other and never past
    // a segment that left a bead open (an escalated bead's successors wait
    // for its redo). quality keeps mixed lanes and today's pricing.
    if (singleTierLanes) {
        const split = splitLanesByTier(streaks, { tierOf: beadTier, pinned: escalatedBead });
        for (const entry of split.splits) log(formatLaneSplitLog(entry));
        streaks = split.streaks;
    }
    // Title lookup for the assignedBeadIds sort below. Doer dispatches
    // run in `parallel`, so the order their outcomes are recorded in is
    // completion order -- correctly non-deterministic. The Review
    // phase's `bd show` evidence command and reviewer prompt must not
    // inherit that race as prompt drift; see the sort-by-title comment
    // above for why `title` is the only stable key.
    const readyTitleById = new Map(currentReady.map((b) => [b.id, b.title]));

    // beadId -> declared model tier, read out of the SAME `bd list
    // --ready --json` response already fetched to build `currentReady`:
    // that response carries each bead's full record including metadata,
    // so no extra `bd show` round-trip is needed to recover the `model`
    // key the planner records via `--metadata`. See resolveDoerModel()
    // for how a possibly-multi-bead streak's model is picked from this
    // map. normalizeTierToken() guards this single read site -- see its
    // doc comment.
    const modelByBeadId = new Map(currentReady.map((b) => [b.id, normalizeTierToken(b.metadata && b.metadata.model)]));

    // --- Doer barrier: serialized turns, isolated failures ---
    // Streak turns are strictly serialized through `globalDoerTurn`: a
    // promise chain each turn awaits before doing any work and releases
    // in a `finally`, so at most one doer dispatch is ever in flight and
    // a thrown streak can never deadlock the next one. Serialization is
    // required because concurrent writers break the
    // fast-forward-by-construction invariant the git/beads sync brackets
    // depend on. parallel() with continueOnError is retained only for
    // per-worklist failure isolation and outcome accounting.
    let globalDoerTurn = Promise.resolve();
    const streakOutcomes = [];

    // --- Per-doer ORDERED WORKLISTS -----------------------------------
    // When this round has more ready streaks than doers, pack them into
    // per-doer ordered worklists (dependency order -> priority -> the
    // existing tie-break, plus tier grouping and an effort budget -- see
    // assignDoerWorklists) instead of feeding one streak per doer. Each
    // doer then works its worklist back to back: mode 'resume' (the
    // default) re-dispatches per streak, resuming the SAME doer session
    // by explicit session id so warm context carries across streaks
    // while every engine checkpoint (sync bracket, per-streak failure
    // attribution) is kept BETWEEN streaks; mode 'batch' sends one
    // dispatch carrying the whole ordered worklist. When streaks <=
    // doers, assignDoerWorklists is a pass-through.
    const worklistMode = validated.doerWorklistMode || 'resume';
    const { tierHomogeneous } = resolveWorklistTierPolicy({
        mode: worklistMode,
        resumeModelSwitch: validated.resumeModelSwitch === true,
    });
    const worklistPacking = assignDoerWorklists(streaks, doerPool.length, {
        effortBudget: validated.worklistEffortBudget,
        tierHomogeneous,
        ...(singleTierLanes ? { streakTier: (s) => laneTier(s, beadTier, escalatedBead) } : {}),
        // Pack each streak only onto the doers serving the tier it will run
        // at (requested tier after tierFallback); never onto an idle
        // ineligible doer.
        ...(doerEligibility ? {
            eligibility: {
                doerServed,
                streakTier: (s) => {
                    const requested = doerTierFor(s, s.map((b) => b.id), true, (id) => modelByBeadId.get(id)).doerModel;
                    const tier = ['cheap', 'standard', 'premium'].includes(requested) ? requested : 'standard';
                    return tierRouting.roleEffectiveTier('doer', tier) || tier;
                },
            },
        } : {}),
    });
    const doerFor = (index) => doerPool[worklistPacking.doerOf[index] ?? (index % doerPool.length)];
    if (doerEligibility) {
        const fmtStreak = (s) => `(${s.map((b) => b.id).join(', ')})`;
        log(
            '[tier-routing] doer worklists by served tier: ' +
            worklistPacking.worklists.map((wl, i) => `doer '${doerFor(i)}' (serves ${doerServed[worklistPacking.doerOf[i]].join(', ')}): ${wl.map(fmtStreak).join(' -> ')}`).join('; ') +
            (worklistPacking.overflow.length > 0 ? `; queued to the next round: ${worklistPacking.overflow.map(fmtStreak).join(' ')}` : '')
        );
    }
    if (worklistPacking.packed) {
        const fmtStreak = (s) => `(${s.map((b) => b.id).join(', ')})`;
        const fmtWorklist = (wl) => `[${wl.map(fmtStreak).join(' -> ')}]`;
        log(
            `Doer worklists: ${streaks.length} ready streak(s) > ${doerPool.length} doer(s) -- ` +
            `packed into per-doer ordered worklists (mode: ${worklistMode}, ` +
            `${tierHomogeneous ? 'tier-homogeneous' : 'mixed tiers allowed (resume_model_switch)'}): ` +
            worklistPacking.worklists.map((wl, i) => `doer '${doerFor(i)}': ${fmtWorklist(wl)}`).join('; ') +
            (worklistPacking.overflow.length > 0
                ? `; overflow queued to the next round (effort budget/tier grouping): ${worklistPacking.overflow.map(fmtStreak).join(' ')}`
                : '')
        );
    }

    // One streak's full dispatch turn (claim -> dispatch -> verify ->
    // attribute), run once per streak of a worklist. Each call captures
    // and replaces the global gate synchronously, before its first
    // `await`, so the FIRST turn of each worklist enqueues in
    // deterministic worklist order; subsequent turns of a worklist
    // enqueue as their predecessors complete.
    // `worklistCtx` carries the doer's session id + last reported usage
    // across the streaks of ONE worklist (never across worklists/doers);
    // `batchStreaks` (mode 'batch') is the ordered list of sub-streaks a
    // single merged dispatch carries, for per-streak outcome
    // attribution.
    const runStreakTurn = async ({ streak, doerMember, worklistCtx, worklistPosition = 0, worklistLength = 1, packed = false, batchStreaks = null }) => {
        const priorTurn = globalDoerTurn;
        let releaseTurn;
        globalDoerTurn = new Promise((resolve) => { releaseTurn = resolve; });
        await priorTurn;
        try {
        let actualBeadIds = streak.map((b) => b.id);  // May be reduced by claiming if assignee is set
        let hasClaimedBeads = false;  // Track whether we've done claiming yet
        // Set when the claim found every bead of this streak already held by
        // another sprint. Carried onto the failed outcome as the STRUCTURED
        // failureReason the in-run orphan reclaim (runner.js) keys on, so a
        // claim another sprint holds is identified without reading message
        // text -- and sticky, so a retried attempt refuses the same way
        // instead of dispatching a doer on beads it does not own.
        let claimedElsewhere = false;

        // The base turn budget the resume ladder escalates from. Read
        // out of the ENGINE's TURN_BASES (apra-fleet-3swo.5.7) rather
        // than re-declared here: the 'doer' policy row records its turn
        // budget symbolically, by the NAME of this constant, and a
        // second copy in runner.js is a second thing to drift.
        const BASE_DOER_MAX_TURNS = TURN_BASES.BASE_DOER_MAX_TURNS;
        // apra-fleet-3swo.5.7: the doer ladder -- its dispatch, its
        // pushCode/pushBeads git-sync bracket, its bounded escalating
        // max_turns resume ladder, its closed-streak short-circuit, its
        // refusal to re-dispatch a streak whose post-dispatch sync
        // failed, its auth self-heal plus bounded retry, its generic
        // retry onto the streak branch's remote tip, and its per-bead
        // attribution degrade -- is now the 'doer'/'doer-resume' rows of
        // fleet-sprint/role-policies.mjs, executed by dispatchRole.
        //
        // THREE things make this ladder different from every other one,
        // and all three are expressed as data:
        //
        //  1. The claim runs INSIDE the bracket. Per-bead claiming is
        //     only meaningful once the bracket's D-pull has brought in
        //     which beads other sprints already hold, so
        //     'claim-beads-batched' is one of role-policies.mjs's
        //     PRE_DISPATCH_STEPS_IN_BRACKET. It can NARROW the streak,
        //     which is why the prompt, the label and the tier this
        //     dispatch is priced at are all built by `prepare` -- inside
        //     the bracket, after the claim -- rather than passed in.
        //
        //  2. The resume ladder ESCALATES and is bounded. The row records
        //     resumeAttempts: 2 and a 'runtime' turn budget; the bindings
        //     thunk below is handed the attempt number and doubles from
        //     the base each time. A resume that fails for any reason
        //     other than spending its turns again is not something more
        //     turns can fix, and the engine stops escalating there.
        //
        //  3. A turn-exhausted streak whose beads are ALL already closed
        //     is a SUCCESS, not a failure -- the doer merely ran past its
        //     VERIFY checkpoint. That is the 'verify-streak-closed'
        //     preDispatch step on the RESUME dispatch, recorded before
        //     'kill-stale-session' precisely so the check happens before
        //     anything is killed or re-dispatched, and it short-circuits
        //     the resume entirely.
        //
        // The per-bead attribution below is what the CALLER does with a
        // failed outcome, so it stays here: the row's degrade is
        // 'per-bead-attribution' and fabricates nothing.
        const streakScope = () => `[${actualBeadIds.join(', ')}]`;
        // Branch snapshot before the dispatch, so a VERIFY that closed nothing
        // can be told apart from one that committed work (see
        // recordDoerVerifyNoChange). Never throws; null = unknown.
        // Taken INSIDE the dispatch's git-sync bracket (onDispatchWindow below),
        // after the pre-dispatch pull and before the post-dispatch push, so a
        // tip moved by another lane's push is never read as the doer's work.
        let snapshotBefore = null;
        let snapshotAfter = null;
        // The durable streak read (verifyDoerStreakClosed): the backlog
        // clone's read confirmed against the shared beads remote, with ONE
        // engine D-push of that clone for a close that never left it. The
        // last durability report is kept for the attribution mismatch line.
        let lastDurability = null;
        const verifyStreakClosedDurably = () => gitSync.withOpenSyncBracket(() => verifyDoerStreakClosed({
            command, backlogMember, beadIds: actualBeadIds, log, args, sprintState,
            publishBeads: () => gitSync.syncBeadsAfter(backlogMember, { pushBeads: true }),
            onDurability: (d) => { lastDurability = d; },
        }));
        const dispatchStartedMs = Date.now();
        const doerOutcome = await dispatchRole(dispatchCtx, 'doer', {
            roleLabel: `Doer streak ${streakScope()}`,
            // Never used: `prepare` builds both prompts, because both
            // depend on the streak the claim actually secured.
            prompt: null,
            resumePrompt: null,
            onDispatchWindow: async (phase) => {
                if (phase === 'before') {
                    if (!snapshotBefore) snapshotBefore = await readBranchSnapshot(doerMember);
                } else {
                    snapshotAfter = await readBranchSnapshot(doerMember);
                }
            },
            // Bead ids, each premium bead's tierReason and any escalation, for
            // the per-dispatch tier log line (read lazily: the claim narrows
            // actualBeadIds inside the dispatch bracket).
            tierContext: () => {
                const claimed = new Set(actualBeadIds.map(String));
                const beads = streak.filter((b) => claimed.has(String(b.id)));
                const tierReasons = {};
                const escalationList = [];
                for (const b of beads) {
                    const reason = b.metadata && b.metadata.tierReason;
                    if (reason && beadTier(b) === 'premium') tierReasons[b.id] = reason;
                    if (escalatedBead(b)) {
                        const held = escalations.get(String(b.id));
                        const from = (held && held.from) || (b.metadata && b.metadata.tierEscalatedFrom);
                        const to = beadTier(b);
                        if (from && to) escalationList.push({ id: b.id, from, to });
                    }
                }
                return { beadIds: [...claimed], tierReasons, escalations: escalationList };
            },
            onSessionId: (id, meta) => {
                if (!worklistCtx) return;
                worklistCtx.sessionId = id;
                worklistCtx.usage = meta && meta.usage ? meta.usage : null;
            },
            // The escalating resume ladder: BASE * 2^n, bounded by the
            // row's resumeAttempts. resumeAttempt 0 is the main
            // dispatch, which takes its budget from the row's constant.
            bindings: ({ resumeAttempt }) => ({
                doerMember,
                maxTurns: BASE_DOER_MAX_TURNS * (2 ** Math.max(resumeAttempt, 1)),
            }),
            // Claim once per streak turn, after the D-pull. Batched into
            // ONE bd update id-list --claim --json call
            // (apra-fleet-7h6n.7) instead of one call per bead -- see the
            // claimBeadsBatched doc comment above for the verified
            // multi-id --claim contract (non-atomic, JSON-array-only
            // success signal) this relies on.
            claimBeads: async () => {
                const claimedElsewhereError = () => new WorkflowError(
                    `All beads already claimed by other sprints`,
                    { details: { beadIds: actualBeadIds, reason: CLAIMED_ELSEWHERE_REASON } }
                );
                if (claimedElsewhere) throw claimedElsewhereError();
                if (hasClaimedBeads) return;
                hasClaimedBeads = true;
                if (!validated.assignee) return;
                const { claimedBeadIds, skippedBeadIds } = await claimBeadsBatched({
                    command, backlogMember, beadIds: actualBeadIds, log,
                });
                if (claimedBeadIds.length === 0) {
                    // All beads in this streak are already claimed by
                    // other sprints. Skip this streak entirely.
                    log(`Doer streak: all beads ${streakScope()} are already claimed by other sprints -- skipping this streak.`);
                    claimedElsewhere = true;
                    throw claimedElsewhereError();
                }
                if (skippedBeadIds.length > 0) {
                    actualBeadIds = claimedBeadIds; // Only the successfully claimed ones
                }
            },
            // CRITICAL: never trust the doer's own success claim -- verify
            // via `bd show` that the assigned bead ids are actually
            // closed. verifyDoerStreakClosed() D-pulls the orchestrator's
            // OWN beads clone BEFORE this read: the doer closed its beads
            // in ITS clone and D-pushed them, so on a multi-member sprint
            // the orchestrator's clone is a DIFFERENT clone and without
            // that D-pull this read sees stale (still-open) status and
            // EVERY remote doer streak is falsely marked FAILED.
            // (apra-fleet-p2to.4.1) it D-pulls internally
            // (DoltSync.syncBefore) -- treat the whole call as one bracket.
            verifyStreakClosed: async (phase) => {
                const unclosed = await verifyStreakClosedDurably();
                if (phase === 'preDispatch' && unclosed.length === 0) {
                    log(
                        `Doer streak ${streakScope()} on member '${doerMember}' exhausted its turn limit ` +
                        '(max_turns), but all assigned bead id(s) are already closed -- WARNING: the doer ' +
                        'missed the VERIFY checkpoint (kept running after its last bd close instead of ' +
                        'stopping). Treating this streak as a successful completion, not a failure; ' +
                        'issuing NO resume dispatch.'
                    );
                }
                return unclosed;
            },
            // Built INSIDE the bracket, after the claim: the streak this
            // dispatch actually owns is only known once the claim has run.
            prepare: async ({ dispatch, resumeAttempt, freshSession, refusalNotice }) => {
                // The engine's one same-session resume after a refusal no
                // permission grant can allow: its notice names the refused
                // call(s); the streak scope is restated below it.
                if (refusalNotice && !freshSession) {
                    log(
                        `Doer streak ${streakScope()} on member '${doerMember}' was refused tool calls no permission grant can allow -- ` +
                        'resuming the same session once with a notice naming them.'
                    );
                    return {
                        prompt:
                            `${refusalNotice}\n\n` +
                            `Your scope, restated so a resumed dispatch never loses it: assigned bead id(s) ${actualBeadIds.join(', ')} on sprint branch ${validated.branch}. ` +
                            'Pick up from your last action on those bead(s) and proceed to the VERIFY checkpoint.',
                        label: `Streak ${streakScope()} (resume after refused calls)`,
                    };
                }
                // freshSession: the engine has no explicit session id to resume
                // (or the id was not found), so this secondary dispatch is a
                // FRESH session and gets the FULL streak prompt below, with the
                // worklist's warm-session resume suppressed.
                if (dispatch.kind === 'max-turns-resume' && !freshSession) {
                    const resumeTurns = clampMaxTurns(BASE_DOER_MAX_TURNS * (2 ** resumeAttempt));
                    log(
                        `Doer streak ${streakScope()} on member '${doerMember}' exhausted its turn limit ` +
                        `(max_turns) -- resuming the same session with max_turns=${resumeTurns} ` +
                        `(attempt ${resumeAttempt}/${policyFor('doer').retry.resumeAttempts}) instead of ` +
                        'giving up or regrouping.'
                    );
                    return {
                        // Restate the streak's scope: a resumed dispatch
                        // replaces the delivered prompt artifact, so a
                        // bare "continue" leaves the session with no
                        // record of what it was asked to do.
                        prompt:
                            'Continue exactly where you left off from this same session -- do not restart, re-read from scratch, or re-plan. ' +
                            `Your scope, restated so a resumed dispatch never loses it: assigned bead id(s) ${actualBeadIds.join(', ')} on sprint branch ${validated.branch}. ` +
                            'Pick up from your last action on those bead(s) and proceed to the VERIFY checkpoint.',
                        label: `Streak ${streakScope()} (resume, max_turns=${resumeTurns})`,
                    };
                }

                const feedbackForStreak = [
                    ...actualBeadIds.map((id) => perBeadFeedback.get(id)),
                    ...actualBeadIds.map((id) => (doerTimeouts.get(id) || {}).note),
                ]
                    .filter(Boolean)
                    .join('\n\n');

                // Resolve the model to price this dispatch against. Beads
                // are normally streaked one-per-model, but when a streak
                // DOES span beads with different declared models this
                // deterministically picks the first (by bead-id order, not
                // dispatch completion order) and logs the discrepancy
                // rather than guessing a blended price. A bead with no
                // `model` metadata resolves to `undefined`, which
                // FleetWorkflow treats the same as never passing `model`
                // -- the dispatch still runs, it is simply not priced
                // (calculateCost() returns null; see pricing.mjs).
                // CAVEAT: this is the model the PLANNER ASKED the doer to
                // run on. The fleet does not echo back the model it
                // actually resolved/ran with, so this -- and therefore
                // budget._spent / BudgetExceededError -- is an ESTIMATE,
                // not a verified actual.
                // The ONE doer tier rule (doerTierFor above), shared with routing.
                const { doerModel, streakModels } = doerTierFor(streak, actualBeadIds, packed, (id) => modelByBeadId.get(id));
                if (!singleTierLanes && streakModels.length > 1) {
                    log(`Doer streak ${streakScope()} spans beads with different declared models (${streakModels.join(', ')}) -- pricing this dispatch as '${doerModel}'.`);
                }

                // Mode (ii) RESUMED SEQUENCE: resume the doer's OWN
                // prior-streak session by EXPLICIT session id when one was
                // captured for this worklist and
                // hasContextHeadroomForResume() passes. On refusal, or
                // when no session id exists (first streak of the worklist,
                // provider without resume support, prior streak failed),
                // fall back to a FRESH session carrying the FULL prompt --
                // never a delta prompt into a fresh session.
                let worklistResumeArg = false;
                if (worklistCtx && worklistCtx.sessionId && !freshSession) {
                    if (hasContextHeadroomForResume(worklistCtx.usage)) {
                        worklistResumeArg = worklistCtx.sessionId;
                    } else {
                        log(
                            `Doer worklist on '${doerMember}': context headroom insufficient to resume session ` +
                            `'${worklistCtx.sessionId}' for streak ${worklistPosition + 1}/${worklistLength} ` +
                            `${streakScope()} -- starting a FRESH session with the full prompt instead.`
                        );
                        worklistCtx.sessionId = null;
                        worklistCtx.usage = null;
                    }
                }
                if (worklistResumeArg) {
                    log(
                        `Doer worklist on '${doerMember}': dispatching streak ${worklistPosition + 1}/${worklistLength} ` +
                        `${streakScope()} as a RESUME of session '${worklistResumeArg}'` +
                        `${doerModel ? ` (model=${doerModel})` : ''} -- warm context carries over.`
                    );
                }

                // KNOWLEDGE BANK: injected unless this doer member's own fleet
                // MCP was verified at sprint init (it then reads the KB
                // itself); otherwise fetched from the repository's
                // kb_maintainer, ranked by the bead titles and the files the
                // lane touches (kb-injection.mjs).
                const laneBeads = Array.isArray(streak) ? streak : [];
                const doerKbBlock = kbInjection
                    ? await kbInjection.blockFor({
                        role: 'doer',
                        member: doerMember,
                        context: {
                            beadIds: actualBeadIds,
                            beadTitles: laneBeads,
                            laneFiles: pathsFromText(laneBeads.map((b) => b && `${b.description || ''}\n${b.acceptance_criteria || ''}\n${b.notes || ''}`)),
                        },
                        captureChannel: true,
                    })
                    : undefined;
                const basePrompt = buildDoerPrompt({
                    beadIds: actualBeadIds,
                    branch: validated.branch,
                    baseBranch: validated.baseBranch,
                    feedback: feedbackForStreak || null,
                    kbKnowledge: kbInjection ? undefined : kbPriming.knowledgeOf(doerMember),
                    kbBlock: doerKbBlock,
                });
                let doerPrompt = basePrompt;
                if (batchStreaks) {
                    // Mode (i) BATCH: one dispatch carries the whole
                    // ordered worklist. The prompt names each streak
                    // boundary and mandates strict in-order completion.
                    doerPrompt =
                        'ORDERED MULTI-STREAK WORKLIST (single batched dispatch): your assigned beads below form ' +
                        `${batchStreaks.length} streak(s). Work them strictly in this order, fully completing each ` +
                        'streak (implement, verify, `bd close` its beads) before starting the next: ' +
                        batchStreaks.map((s, i) => `streak ${i + 1}: [${s.map((b) => b.id).join(', ')}]`).join('; ') +
                        '.\n\n' + basePrompt;
                } else if (worklistResumeArg) {
                    // A resumed dispatch restates its FULL scope (the
                    // entire buildDoerPrompt output), never a bare
                    // "continue" delta -- the preamble only tells the
                    // session it may reuse its warm context.
                    doerPrompt =
                        'WORKLIST CONTINUATION: you are the same doer session that just completed the previous ' +
                        'streak of your worklist. Your warm context (repository layout, conventions, files already ' +
                        'read) carries over -- do not re-explore the repository from scratch. Your NEXT assigned ' +
                        'streak follows, with its scope restated in full.\n\n' + basePrompt;
                }
                return {
                    prompt: doerPrompt,
                    label: `Streak ${streakScope()}`,
                    resumeArg: worklistResumeArg,
                    bindings: { doerMember, doerModel },
                };
            },
        }).catch((err) => {
            // A refused tool call the permission heal could not fix ends the
            // doer ladder with MemberPermissionDeniedError. The member CLI
            // ran (a refusal is reported after the turn), so the streak may
            // already have closed beads: record it as a dispatch failure
            // through the per-bead attribution below, so the beads it closed
            // still enter this round's Review instead of the streak vanishing
            // from the outcomes. Any other ladder throw propagates unchanged.
            if (!(err instanceof MemberPermissionDeniedError)) throw err;
            log(`Doer streak ${streakScope()} on member '${doerMember}' failed on refused tool calls: ${err.message}`);
            return { value: null, error: err, attempts: 1, resumesIssued: 0, stepResults: {} };
        });
        const report = doerOutcome.value;
        const dispatchError = doerOutcome.error;
        // A streak that needed a second dispatch of any kind -- a generic
        // retry or a turn-exhaustion resume -- is recorded as retried.
        const wasRetried = doerOutcome.attempts > 1 || doerOutcome.resumesIssued > 0;
        if (dispatchError) {
            // A dispatch-level failure means this worklist's captured
            // session can no longer be trusted (the failed attempt may
            // have run partial turns in it) -- clear it so the worklist's
            // NEXT streak starts from a FRESH session with the full
            // prompt, mirroring createRoundSessionRegistry's
            // clear-on-failure rule. (The max-turns ladder is unaffected:
            // it resumes the failed dispatch's own explicit session id, or
            // starts a fresh full-prompt session, never this worklist id.)
            if (worklistCtx) {
                worklistCtx.sessionId = null;
                worklistCtx.usage = null;
            }
            // (apra-fleet-2wdc.4) A permission-scope post-dispatch sync
            // failure is a DISTINCT case from every other post-dispatch sync
            // failure: it is not merely un-redispatchable THIS turn (every
            // PostDispatchSyncError already gets that via dispatch-role.mjs's
            // skipRedispatchOnPostDispatchSyncFailure) -- it can never be
            // fixed by ANY future redispatch either, because the App/token
            // permission set that refused the push is exactly what a fresh
            // dispatch would push with again. Detected below and handled
            // distinctly from the generic isPostDispatchSyncFailure branch.
            if (isPermissionScopePostDispatchSyncFailure(dispatchError)) {
                log(`[Sync] PUBLISH BLOCKED: doer streak ${streakScope()} on member '${doerMember}' COMPLETED and its work is committed locally, but the post-dispatch G-push was refused for a permission-scope reason that a redispatch cannot fix: ${dispatchError.message} Reporting this streak as work done/publish-blocked, NOT as a failed dispatch -- not re-dispatching these bead(s) again this sprint until an operator grants the missing permission.`);
            } else if (isPostDispatchSyncFailure(dispatchError)) {
                log(`Doer streak ${streakScope()} on member '${doerMember}' COMPLETED but its post-dispatch sync failed: ${dispatchError.message} Not re-dispatching -- the work is already committed locally.`);
            } else if (doerOutcome.resumesIssued > 0) {
                log(`Doer streak ${streakScope()} on member '${doerMember}' still failing after ${doerOutcome.resumesIssued} resume attempt(s) (last: ${dispatchError.message}) -- flagging as too-complex-for-one-streak.`);
            }
        }

        if (dispatchError) {
            const permissionScopeBlocked = isPermissionScopePostDispatchSyncFailure(dispatchError);
            // Per-bead failure attribution: a dispatch-level throw
            // (crash, transport error, exhausted resumes) does NOT mean
            // none of this streak's beads closed -- a doer can close bead
            // 1 of 2, then error out on bead 2. Verify via `bd show`
            // (same D-pull-then-read as the happy path below) rather than
            // assuming every bead in the streak is still open, so
            // completed work is never discarded because a sibling in the
            // same streak was never reached.
            // (apra-fleet-p2to.4.1) verifyDoerStreakClosed() D-pulls internally
            // (DoltSync.syncBefore) -- treat the whole call as one sync bracket.
            const unclosedIds = await verifyStreakClosedDurably();
            const closedIds = actualBeadIds.filter((id) => !unclosedIds.includes(id));
            log(`Doer streak attribution [${actualBeadIds.join(', ')}]: closed=[${closedIds.join(', ')}] failed=[${unclosedIds.join(', ')}] (dispatch error: ${dispatchError.message}).`);
            logAttributionMismatch({ streakIds: actualBeadIds, report: null, durability: lastDurability, unclosedIds });
            // Structured failure facts for the in-run orphan reclaim
            // (runner.js, ../orphan-reclaim.mjs): WHY the streak failed, read
            // off the error's own fields (never its message text), and
            // whether the turn COMPLETED with only its post-dispatch sync
            // failing (work committed locally -- never re-laned).
            // apra-fleet-lqdz.4: did this failed dispatch move the branch tip?
            // The after-window read never ran (the dispatch threw), so read
            // the member's checkout now. Commits a failed/timed-out doer
            // pushed are work nobody reviewed: review.mjs reviews them.
            const tipSnapshot = claimedElsewhere ? null : (snapshotAfter || await readBranchSnapshot(doerMember));
            const tipFacts = tipFactsOf(snapshotBefore, tipSnapshot);
            const failureFacts = {
                ...tipFacts,
                failureReason: claimedElsewhere
                    ? CLAIMED_ELSEWHERE_REASON
                    : ((dispatchError.details && dispatchError.details.reason)
                        || (dispatchError instanceof MemberPermissionDeniedError ? PERMISSION_DENIED_DISPATCH_REASON : 'dispatch-error')),
                ...(isPostDispatchSyncFailure(dispatchError) ? { postDispatchSyncFailed: true } : {}),
            };
            // NOTE ON REVIEW SCOPE: review.mjs's reviewScopeBeadIds() builds the
            // round's review scope from each outcome's `closedIds` -- this
            // engine's own read-back of the shared beads DB just above, never the
            // doer's claim -- so a failed or BLOCKED streak still contributes the
            // beads it verifiably closed. Two flags carry "the close was not
            // published" and make reviewScopeBeadIds skip the outcome: `publishBlocked`
            // (permission-scope G-push refusal; the App/token cannot push, see
            // member-sync.mjs's syncMemberAfterOrdered) and `postDispatchSyncFailed`
            // (any other post-dispatch sync failure: a failed G-push skips the
            // D-push, so the closes never reached the shared DB even though the
            // doer's own clone shows them closed). Both are set on EVERY outcome
            // of the dispatch, including sub-outcomes whose beads all closed.
            // A single-streak dispatch error whose beads ALL verified closed is
            // recorded as success/retried (the work stands); only still-open
            // beads make an outcome 'failed' and eligible for re-laning.
            const unpublishedFlags = {
                ...(permissionScopeBlocked ? { publishBlocked: true } : {}),
                ...(isPostDispatchSyncFailure(dispatchError) ? { postDispatchSyncFailed: true } : {}),
            };
            if (batchStreaks) {
                // Mode (i): PER-STREAK attribution for a failed batch
                // dispatch -- a sub-streak whose beads all verifiably
                // closed before the failure keeps its work (outcome
                // 'success', its closes stand and go to review); only
                // sub-streaks with still-open beads are 'failed' and
                // re-lane next round (permission-scope ones are additionally
                // recorded on `permissionScopeBlockedBeads` below so they are
                // excluded from re-laning instead of actually retried).
                for (const sub of batchStreaks) {
                    const subIds = sub.map((b) => b.id).filter((id) => actualBeadIds.includes(id));
                    if (subIds.length === 0) continue;
                    const subUnclosed = subIds.filter((id) => unclosedIds.includes(id));
                    const subClosed = subIds.filter((id) => !subUnclosed.includes(id));
                    streakOutcomes.push({
                        beadIds: subIds, doerMember, wasRetried, report: null,
                        unclosedIds: subUnclosed, closedIds: subClosed,
                        outcome: subUnclosed.length > 0 ? 'failed' : (wasRetried ? 'retried' : 'success'),
                        ...(subUnclosed.length > 0 ? {
                            error: dispatchError.message,
                            ...failureFacts,
                        } : {}),
                        ...unpublishedFlags,
                    });
                }
            } else {
                streakOutcomes.push({
                    beadIds: actualBeadIds, doerMember, wasRetried,
                    // A claimed-elsewhere streak never ran, so its beads (possibly
                    // closed by another sprint) stay 'failed' here.
                    outcome: unclosedIds.length > 0 || claimedElsewhere ? 'failed' : (wasRetried ? 'retried' : 'success'),
                    report: null, unclosedIds,
                    closedIds: claimedElsewhere ? [] : closedIds,
                    error: dispatchError.message,
                    ...failureFacts,
                    ...unpublishedFlags,
                });
            }
            if (!claimedElsewhere && dispatchError.details && dispatchError.details.reason === 'max_total_time') {
                recordDoerTimeout({
                    unclosedIds, doerMember, streakIds: actualBeadIds,
                    elapsedS: Math.round((Date.now() - dispatchStartedMs) / 1000),
                    salvageRef: dispatchError.details.salvageRef || null,
                    tipMoved: Boolean(tipFacts.tipMoved),
                });
            }
            if (permissionScopeBlocked) {
                // Record every still-open bead id so future rounds AND
                // future cycles this sprint skip them outright (see the
                // carry-over filter at the top of this function) instead of
                // re-selecting them into `currentReady` and reproducing the
                // identical refusal. Beads this dispatch DID manage to close
                // (closedIds) are deliberately excluded -- their work already
                // stands and they are not "ready" again regardless.
                for (const id of unclosedIds) {
                    permissionScopeBlockedBeads.set(id, dispatchError.message);
                }
                // Refresh the dashboard/terminal summary state so the
                // publish-blocked outcome (and its operator referral) is
                // visible there too, exactly as a normal completed turn
                // does below -- not just in the log.
                await updateDashboard();
                // Deliberately NOT rethrown: this is a recognised, handled
                // condition (work done, publish blocked), not a dispatch
                // crash for parallel()'s continueOnError accounting to
                // isolate. Every OTHER dispatchError class still rethrows
                // below, unchanged.
                return;
            }
            // Rethrow so parallel()'s continueOnError:true isolates
            // this failure from sibling streaks (the outcome above
            // is already recorded via closure, so no information is
            // lost when parallel() substitutes `null` for this branch).
            throw dispatchError;
        }

        // No duplicate log() dump of `report` here -- see dispatchReview()
        // for why. The doer streak's own AGENT row already carries this
        // verbatim as its `output`, and its label names the bead ids.

        // CRITICAL: never trust the doer's own success claim -- verify
        // via `bd show` that the assigned bead ids are actually closed. A
        // doer that returns a success-looking report but leaves a bead
        // open is treated as a FAILED streak regardless of what it said.
        //
        // apra-fleet-3swo.5.7: that verification is the 'doer' row's
        // 'verify-streak-closed' postResult step, which the engine ran
        // immediately after the successful dispatch -- read its answer
        // back off the outcome rather than doing the (D-pulling) read a
        // second time. The row's 'kb-apply' step ran right after it:
        // the doer decides what to capture and the engine executes it
        // against the repo THAT doer worked in.
        let unclosedIds = doerOutcome.stepResults['verify-streak-closed'];

        // Work verified present, close missing: see closeVerifiedPresentWork.
        const engineClosable = verifiedPresentUnclosed({
            report, unclosedIds, durability: lastDurability,
            tipBefore: snapshotBefore && snapshotBefore.tip, tipAfter: snapshotAfter && snapshotAfter.tip,
            alreadyEngineClosed: engineClosedIds,
        });
        if (engineClosable.length > 0) {
            const closedNow = await closeVerifiedPresentWork({
                streakIds: actualBeadIds, ids: engineClosable, durability: lastDurability, snapshotBefore, snapshotAfter, doerMember,
            });
            if (closedNow) {
                // Publish the engine's own close (the backlog clone wrote it),
                // then attribute from the durable read like any other close.
                await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
                unclosedIds = await verifyStreakClosedDurably();
            }
        }
        const closedIds = actualBeadIds.filter((id) => !unclosedIds.includes(id));

        // apra-fleet-eft.76.4: per-bead failure attribution -- always
        // emitted (not only when something failed) so every streak's
        // report leaves an audit trail of exactly which beads closed
        // vs which stayed open. Closed beads stay closed regardless
        // of a sibling bead in the same streak being refused; only
        // the still-open ones are eligible for re-laning next round
        // (the next dev round's `currentReady` query naturally omits
        // whatever already closed here).
        log(`Doer streak attribution [${actualBeadIds.join(', ')}]: closed=[${closedIds.join(', ')}] failed=[${unclosedIds.join(', ')}].`);
        logAttributionMismatch({ streakIds: actualBeadIds, report, durability: lastDurability, unclosedIds });

        // The doer RETURNED (its session ended) but left bead(s) open: a
        // BLOCKED report, or a success-looking report the bd read disproves.
        const leftOpenReason = report && report.status === 'BLOCKED'
            ? 'blocked'
            : (report && report.status === NEEDS_DECISION ? 'needs-decision' : 'left-open');
        if (unclosedIds.length > 0) {
            log(`Doer streak [${actualBeadIds.join(', ')}] reported status '${report ? report.status : 'unknown'}' but bead(s) still open: ${unclosedIds.join(', ')} -- treating streak as FAILED.`);
        }
        if (report && report.status !== 'BLOCKED'
            && Array.isArray(report.liveEvidenceIds) && report.liveEvidenceIds.length > 0) {
            log(`Doer streak [${actualBeadIds.join(', ')}] named liveEvidenceIds [${report.liveEvidenceIds.join(', ')}] with status '${report.status}' -- ignored; they are honoured only on a BLOCKED report.`);
        }
        if (leftOpenReason === 'blocked' && unclosedIds.length > 0) {
            await recordDoerBlocked({ report, unclosedIds, streakIds: actualBeadIds, doerMember });
        }
        if (leftOpenReason === 'needs-decision' && unclosedIds.length > 0) {
            await recordDoerNeedsDecision({ report, unclosedIds, streakIds: actualBeadIds, doerMember });
        }
        // VERIFY with no change: only when the whole dispatch closed nothing
        // (in batch mode one dispatch carries several sub-streaks; a dispatch
        // that closed any bead may simply not have reached a later one), then
        // per sub-streak -- see recordDoerVerifyNoChange.
        const noChangeSetAside = new Set();
        if (leftOpenReason === 'left-open' && report && report.status === 'VERIFY'
            && unclosedIds.length > 0 && closedIds.length === 0
            && branchUnchanged(snapshotBefore, snapshotAfter)) {
            const groups = batchStreaks
                ? batchStreaks.map((sub) => sub.map((b) => b.id).filter((id) => actualBeadIds.includes(id)))
                : [actualBeadIds];
            for (const ids of groups) {
                if (ids.length === 0) continue;
                const id = recordDoerVerifyNoChange({
                    report, streakIds: ids, unclosedIds: ids.filter((x) => unclosedIds.includes(x)), doerMember,
                });
                if (id) noChangeSetAside.add(id);
            }
        }
        const failureReasonFor = (ids) => (ids.some((id) => noChangeSetAside.has(id)) ? VERIFY_NO_CHANGE_REASON : leftOpenReason);

        if (batchStreaks) {
            // Mode (i): PER-STREAK outcome attribution for the batch
            // dispatch -- one outcome per sub-streak, so review scope and
            // re-laning stay per-streak exactly as in mode (ii).
            for (const sub of batchStreaks) {
                const subIds = sub.map((b) => b.id).filter((id) => actualBeadIds.includes(id));
                if (subIds.length === 0) continue;
                const subUnclosed = subIds.filter((id) => unclosedIds.includes(id));
                const subClosed = subIds.filter((id) => !subUnclosed.includes(id));
                streakOutcomes.push({
                    beadIds: subIds, doerMember, wasRetried, report,
                    unclosedIds: subUnclosed, closedIds: subClosed,
                    outcome: subUnclosed.length > 0 ? 'failed' : (wasRetried ? 'retried' : 'success'),
                    ...(subUnclosed.length > 0 ? { failureReason: failureReasonFor(subUnclosed), ...tipFactsOf(snapshotBefore, snapshotAfter) } : {}),
                });
            }
        } else {
            streakOutcomes.push({
                beadIds: actualBeadIds, doerMember, wasRetried, report, unclosedIds, closedIds,
                outcome: unclosedIds.length > 0 ? 'failed' : (wasRetried ? 'retried' : 'success'),
                ...(unclosedIds.length > 0 ? { failureReason: failureReasonFor(unclosedIds), ...tipFactsOf(snapshotBefore, snapshotAfter) } : {}),
            });
        }
        await updateDashboard();
        } finally {
            releaseTurn();
        }
    };

    await parallel(worklistPacking.worklists, async (worklist, index) => {
        if (!worklist || worklist.length === 0) return;  // a packed round can leave a doer idle
        const doerMember = doerFor(index);
        // Per-worklist session context: the doer's captured session id +
        // last reported usage, carried across the streaks of THIS
        // worklist only -- never across doers or rounds.
        const worklistCtx = { sessionId: null, usage: null };

        if (worklistMode === 'batch' && worklist.length > 1) {
            // Mode (i) BATCH: one dispatch carries the whole ordered
            // worklist (assignDoerWorklists guarantees it is
            // tier-homogeneous). Per-streak outcomes are attributed
            // after the fact via `batchStreaks`.
            await runStreakTurn({
                streak: worklist.flat(),
                doerMember,
                worklistCtx,
                packed: worklistPacking.packed,
                batchStreaks: worklist,
            });
            return;
        }

        // Mode (ii) RESUMED SEQUENCE (default): one dispatch per streak,
        // in worklist order, each going through the SAME global FIFO
        // gate (runStreakTurn acquires it per streak) and the same
        // git/dolt sync brackets -- so every engine checkpoint is kept
        // BETWEEN streaks. A failure in streak N is recorded and
        // isolated: streaks 1..N-1's closes already stand (per-bead
        // attribution), and N+1.. still dispatch (fresh session -- the
        // catch clears the worklist session so a broken session is
        // never resumed).
        let firstError = null;
        for (let wIdx = 0; wIdx < worklist.length; wIdx++) {
            try {
                await runStreakTurn({
                    streak: worklist[wIdx],
                    doerMember,
                    worklistCtx,
                    worklistPosition: wIdx,
                    worklistLength: worklist.length,
                    packed: worklistPacking.packed,
                });
            } catch (err) {
                firstError = firstError || err;
                worklistCtx.sessionId = null;
                worklistCtx.usage = null;
            }
        }
        // Rethrow (after ALL streaks ran) so parallel()'s
        // continueOnError:true accounting records this worklist's
        // failure.
        if (firstError) throw firstError;
    }, { continueOnError: true });

    // A failed streak whose commits reached the branch leaves a tip no review
    // has seen: flagged here, cleared by the Review that covers it.
    if (streakOutcomes.some((o) => o && o.outcome === 'failed' && o.tipMoved && !o.publishBlocked && !o.postDispatchSyncFailed)) {
        sprintState.unreviewedTipMove = true;
    }
    log(`Develop C${cycle} R${devRounds} streak outcomes: ${JSON.stringify(streakOutcomes.map((o) => ({ beadIds: o.beadIds, outcome: o.outcome })))}`);

    // One-step tier escalation on a verify failure (../tier-escalation.mjs):
    // a bead a doer session ran on and returned from with the bead still open
    // (failureReason 'left-open', no dispatch error) is redone one tier up.
    // Usage-limit stops and every infra/dispatch/sync failure carry a
    // dispatch error and never escalate. balanced/economy only. Only the
    // FIRST still-open bead of the streak (in streak order) is the one the
    // doer failed on; a later open bead may simply not have been reached (a
    // doer stops its lane once a bead stays open), so it does not escalate.
    const verifyFailedIds = new Set(streakOutcomes
        .filter(isVerifyFailureOutcome)
        .map((o) => (o.beadIds || []).find((id) => (o.unclosedIds || []).includes(id)))
        .filter((id) => id !== undefined)
        .map(String));
    if (singleTierLanes && verifyFailedIds.size > 0) {
        const applied = await gitSync.withOpenSyncBracket(() => applyEscalations({
            beads: currentReady.filter((b) => verifyFailedIds.has(String(b.id))),
            policy: tierPolicy, escalations, reason: ESCALATION_REASONS.VERIFY_FAILURE,
            command, member: backlogMember, log, servedTiers: sprintState.doerServedTiers || null,
        }));
        // The engine just wrote bead metadata in its own clone: D-push.
        if (applied.length > 0) await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
    }
    // A first max_total_time timeout redoes the bead one tier up too (same
    // once-per-bead rule); a bead already at the ceiling still re-dispatches,
    // with the timeout named in its prompt.
    if (singleTierLanes && timedOutFirstIds.size > 0) {
        const applied = await gitSync.withOpenSyncBracket(() => applyEscalations({
            beads: currentReady.filter((b) => timedOutFirstIds.has(String(b.id)) && !verifyFailedIds.has(String(b.id))),
            policy: tierPolicy, escalations, reason: ESCALATION_REASONS.DOER_TIMEOUT,
            command, member: backlogMember, log, servedTiers: sprintState.doerServedTiers || null,
        }));
        if (applied.length > 0) await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
    }

    // The two values the Review phase (still inline in runner.js, in this same
    // round loop iteration) reads out of this round -- see the return shape in
    // this function's doc comment.
    return { streakOutcomes, readyTitleById };
}
