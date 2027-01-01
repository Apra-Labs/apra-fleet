// =============================================================================
// ONE-STEP TIER ESCALATION -- a bead the reviewer reopened, whose doer session
// ended with the bead still open after a real attempt (a verify failure), or
// whose doer ran out of its total time for the first time (a doer timeout), is
// redone ONE tier up: cheap -> standard -> premium; premium stays premium. A
// tier no doer serves is passed over (planEscalations servedTiers). Only under
// a tier policy with escalation on (balanced, economy); quality never
// escalates (tier-policy.mjs reproducesPrePolicyTiers).
//
// ONCE PER BEAD PER SPRINT. An escalation is recorded twice:
//   - on the bead, as metadata tierEscalatedFrom=<the planner's tier>. The
//     bead's model metadata is never rewritten (the planner's tier stays
//     visible), and the premium-cap gate (tier-cap.mjs) leaves a bead carrying
//     the key out of its count. A bead that already carries it is never
//     escalated again, so the record survives any runner restart.
//   - on the run context (holdTierEscalations), the same place the run holds
//     its tier policy, so a resume over the same context sees it even before
//     the bead metadata is read back.
//
// WHAT NEVER ESCALATES. Only a reviewer reopen, a verify failure or a doer
// timeout does. A doer timeout is a dispatch stopped at max_total_time; a
// second one in a row without progress sets the bead aside instead
// (phases/develop.mjs). A verify failure is a doer streak outcome 'failed'
// with failureReason 'left-open' and no dispatch error: the doer's session ran and returned, and
// the engine's own read-back still shows the bead open. Every other dispatch
// error -- a usage-limit stop, an empty response, an inactivity timeout, a
// transport error, a sync failure, a claim held elsewhere, a permission
// denial -- carries its own failureReason (and an error), and BLOCKED,
// NEEDS-DECISION and VERIFY-no-change carry theirs, so none of them
// escalates.
//
// Pure apart from applyEscalations(), whose only I/O is the injected
// command(); callers run it inside their own gitSync bracket and D-push.
// =============================================================================

import { normalizeTierToken } from './newtask-text.mjs';
import { isEscalated } from './tier-cap.mjs';
import { reproducesPrePolicyTiers } from './tier-policy.mjs';

/** The tier one step up; premium stays premium. */
const NEXT_TIER = Object.freeze({ cheap: 'standard', standard: 'premium', premium: 'premium' });
const TIER_RANK = Object.freeze({ cheap: 0, standard: 1, premium: 2 });

export const ESCALATION_REASONS = Object.freeze({
    REOPEN: 'reviewer reopen',
    VERIFY_FAILURE: 'verify failure',
    DOER_TIMEOUT: 'doer timeout',
});

/** The doer outcome failureReason that marks a verify failure (see header). */
export const VERIFY_FAILURE_REASON = 'left-open';

function tierToken(raw) {
    const tier = normalizeTierToken(raw);
    return typeof tier === 'string' && Object.prototype.hasOwnProperty.call(NEXT_TIER, tier) ? tier : null;
}

/** The tier one step above `tier`, or null when `tier` names no tier. */
export function escalatedTier(tier) {
    const t = tierToken(tier);
    return t ? NEXT_TIER[t] : null;
}

/**
 * The escalations a run holds for its whole life (bead id -> { from, to,
 * reason }), kept on the run context like the tier policy, so a runner resume
 * over the same context never escalates a bead a second time.
 * @param {object} context the run context
 * @returns {Map<string, {from: string, to: string, reason: string}>}
 */
export function holdTierEscalations(context) {
    return (context.tierEscalations ??= new Map());
}

/** The bead's planner-declared tier (metadata.model), or null. */
export function declaredBeadTier(bead) {
    return tierToken(bead && bead.metadata && bead.metadata.model);
}

/**
 * The tier a bead runs at now: its escalated tier when it was escalated (this
 * run, or earlier -- metadata.tierEscalatedFrom), else its declared tier.
 * @param {object} bead
 * @param {Map<string, {to: string}>} [escalations]
 * @returns {'cheap'|'standard'|'premium'|null}
 */
export function effectiveBeadTier(bead, escalations) {
    const held = escalations && bead ? escalations.get(String(bead.id)) : undefined;
    if (held && held.to) return held.to;
    if (isEscalated(bead)) {
        const recorded = tierToken(bead.metadata.tierEscalatedTo);
        if (recorded) return recorded;
        const up = escalatedTier(bead.metadata.tierEscalatedFrom);
        if (up) return up;
    }
    return declaredBeadTier(bead);
}

/** Whether a bead was escalated (this run or recorded on the bead). */
export function beadWasEscalated(bead, escalations) {
    return Boolean(bead) && ((escalations && escalations.has(String(bead.id))) || isEscalated(bead));
}

/**
 * Whether a per-round review over `beads` must run premium: the round holds a
 * bead running at premium, or an escalated bead.
 */
export function roundHasPremiumOrEscalated(beads, escalations) {
    return (Array.isArray(beads) ? beads : []).some((b) =>
        beadWasEscalated(b, escalations) || effectiveBeadTier(b, escalations) === 'premium');
}

/** Whether a doer streak outcome is a verify failure (see header). */
export function isVerifyFailureOutcome(outcome) {
    return Boolean(outcome) && outcome.outcome === 'failed'
        && outcome.failureReason === VERIFY_FAILURE_REASON
        && !outcome.error && !outcome.postDispatchSyncFailed && !outcome.publishBlocked;
}

/**
 * Decides which of `beads` escalate for `reason` under `policy`.
 * `servedTiers` (optional): the tiers the doers serve (tier eligibility; null
 * = every tier). A bead escalates to the next tier above its own that some
 * doer serves, never above doerCeiling -- across a gap when needed ({cheap} +
 * {premium} doers: cheap -> premium) -- so a redo never asks for a tier no
 * doer serves. None: skipped (tier.escalation_at_ceiling).
 * @param {{ beads: object[], policy: object|null, escalations: Map, reason: string, servedTiers?: string[]|null }} o
 * @returns {{ escalate: Array<{id: string, from: string, to: string, reason: string}>,
 *   skipped: Array<{id: string, why: string}> }}
 */
export function planEscalations({ beads, policy, escalations, reason, servedTiers = null }) {
    const escalate = [];
    const skipped = [];
    if (reproducesPrePolicyTiers(policy) || !policy.escalation) return { escalate, skipped };
    for (const bead of Array.isArray(beads) ? beads : []) {
        if (!bead || bead.id === undefined || bead.id === null) continue;
        const id = String(bead.id);
        if (beadWasEscalated(bead, escalations)) {
            skipped.push({ id, why: 'already escalated once this sprint -- no second escalation' });
            continue;
        }
        const from = declaredBeadTier(bead);
        if (!from) {
            skipped.push({ id, why: 'no declared tier' });
            continue;
        }
        if (from === 'premium') {
            skipped.push({ id, why: 'already premium -- premium stays premium (tier.escalation_at_ceiling)' });
            continue;
        }
        // tierOverrides.doerCeiling: escalation never raises a bead above it.
        const ceiling = tierToken(policy.doerCeiling) || 'premium';
        if (TIER_RANK[NEXT_TIER[from]] > TIER_RANK[ceiling]) {
            skipped.push({ id, why: `already at the doer ceiling ${ceiling} -- not raised to ${NEXT_TIER[from]} (tier.escalation_at_ceiling)` });
            continue;
        }
        const served = Array.isArray(servedTiers) ? servedTiers.map(tierToken).filter(Boolean) : null;
        const to = Object.keys(TIER_RANK).find((t) => TIER_RANK[t] > TIER_RANK[from]
            && TIER_RANK[t] <= TIER_RANK[ceiling] && (!served || served.includes(t)));
        if (!to) {
            skipped.push({ id, why: `no doer serves a tier above ${from} up to the doer ceiling ${ceiling} ` +
                `(the doers serve ${served.join(', ')}) -- not raised (tier.escalation_at_ceiling)` });
            continue;
        }
        escalate.push({ id, from, to, reason });
    }
    return { escalate, skipped };
}

/** The bd write that records an escalation on its bead. */
export function escalationCommand(e) {
    // A jump across a served-tier gap also records the tier it ran at, so a
    // later run reads the same tier (effectiveBeadTier).
    const to = e.to && e.to !== NEXT_TIER[e.from] ? ` --set-metadata tierEscalatedTo=${e.to}` : '';
    return `bd update ${e.id} --set-metadata tierEscalatedFrom=${e.from}${to}`;
}

/** The log line for one escalation: the planner's tier and the escalated one. */
export function formatEscalationLog(e) {
    return `[tier-escalation] bead ${e.id} escalated ${e.from} -> ${e.to} (${e.reason}); the planner's tier ` +
        `${e.from} stays on the bead, recorded as tierEscalatedFrom=${e.from}${e.to !== NEXT_TIER[e.from] ? ` (tierEscalatedTo=${e.to}: the next tier a doer serves)` : ""}. Its redo runs at ${e.to}.`;
}

/**
 * Plans and applies the escalations for `beads`: writes tierEscalatedFrom on
 * each escalated bead through the injected command(), records it on
 * `escalations`, and logs every escalation and every skip. Returns the
 * escalations applied.
 */
export async function applyEscalations({ beads, policy, escalations, reason, command, member, log, servedTiers = null }) {
    const { escalate, skipped } = planEscalations({ beads, policy, escalations, reason, servedTiers });
    for (const s of skipped) {
        if (s.why !== 'no declared tier') log(`[tier-escalation] bead ${s.id} not escalated on ${reason}: ${s.why}.`);
    }
    const applied = [];
    for (const e of escalate) {
        // Recorded on the run first: the redo runs escalated even when the
        // bead write fails (logged loudly); the bead record is what a later
        // run reads.
        escalations.set(e.id, { from: e.from, to: e.to, reason: e.reason });
        try {
            await command(escalationCommand(e), {
                member_name: member, silent: true, label: `Record tier escalation of ${e.id}`,
            });
        } catch (err) {
            log(`[tier-escalation] WARN: could not record tierEscalatedFrom on bead ${e.id} (${err && err.message ? err.message : err}); ` +
                'the escalation holds for this run only.');
        }
        log(formatEscalationLog(e));
        applied.push(e);
    }
    return applied;
}
