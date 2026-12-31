// =============================================================================
// TIER ELIGIBILITY -- which members serve which model tiers, and where a
// dispatch runs when no member assigned to its role serves the tier it asks
// for.
//
// A member serves the tiers that are keys of its declared model_tiers
// (list_members modelTiers). A member with no model_tiers serves every tier.
// Eligibility is decided at launch from those declarations, never from load:
// an eligible member that is busy is waited for, never swapped.
//
// tierFallback (tier-policy.mjs, tierOverrides key) says what happens to a
// tier no member of a role serves:
//   up   -- the nearest higher served tier (cost rises, quality kept);
//   down -- the nearest lower served tier (cost kept, quality may drop);
//   with up/down, when the preferred direction has no served tier, the other
//   direction is used;
//   fail -- the sprint is refused, naming the role(s) and tier(s).
//
// Only tiers in play are checked. Fixed roles' tiers are known at launch
// (buildTierRouting). Doer tiers are known only once the plan is final:
// checkDoerTiers() runs on the open task beads before every Develop round.
// =============================================================================

import { WorkflowError } from '@apralabs/apra-fleet-workflow';
import { TIERS, DEFAULT_TIER_FALLBACK, roleTier } from './tier-policy.mjs';
import { createRoleMemberResolver } from './role-members.mjs';

/**
 * The tiers a declared model_tiers map serves, in tier order. A missing,
 * non-object or empty map serves every tier.
 * @param {unknown} modelTiers
 * @returns {string[]}
 */
export function servedTiers(modelTiers) {
    if (!modelTiers || typeof modelTiers !== 'object' || Array.isArray(modelTiers)) return [...TIERS];
    const served = TIERS.filter((t) => typeof modelTiers[t] === 'string' && modelTiers[t].trim() !== '');
    return served.length > 0 ? served : [...TIERS];
}

/**
 * The tier a request runs at among `served` under `direction`. A request that
 * is not a tier name (a literal model id, or none) passes through unchanged.
 * @param {string|null|undefined} requested
 * @param {string[]} served
 * @param {'up'|'down'|'fail'} direction
 * @returns {string|null|undefined} null only under 'fail' for an unserved tier
 */
export function fallbackTier(requested, served, direction = DEFAULT_TIER_FALLBACK) {
    const idx = TIERS.indexOf(requested);
    if (idx < 0) return requested;
    if (served.includes(requested)) return requested;
    if (direction === 'fail') return null;
    const higher = TIERS.slice(idx + 1).filter((t) => served.includes(t));
    const lower = TIERS.slice(0, idx).filter((t) => served.includes(t)).reverse();
    const ordered = direction === 'down' ? [...lower, ...higher] : [...higher, ...lower];
    return ordered.length > 0 ? ordered[0] : null;
}

/**
 * Parse a list_members (format json) tool result into member name -> declared
 * model_tiers (null when none).
 * @param {unknown} result
 * @returns {{ ok: true, tiers: Map<string, object|null> } | { ok: false, error: string }}
 */
export function parseMemberModelTiers(result) {
    try {
        const text = result && result.content && result.content[0] && typeof result.content[0].text === 'string'
            ? result.content[0].text
            : (typeof result === 'string' ? result : JSON.stringify(result));
        const parsed = JSON.parse(text);
        if (!parsed || !Array.isArray(parsed.members)) return { ok: false, error: 'the result carries no members array' };
        const tiers = new Map();
        for (const m of parsed.members) {
            if (m && typeof m.name === 'string') tiers.set(m.name, m.modelTiers && typeof m.modelTiers === 'object' ? m.modelTiers : null);
        }
        return { ok: true, tiers };
    } catch (err) {
        return { ok: false, error: `unparseable list_members result (${err && err.message ? err.message : err})` };
    }
}

/**
 * The role entries the launch check covers: every fixed role's policy key,
 * the member role it dispatches to, and the tiers it requests under `policy`.
 * Doers are not here: their tiers come from the plan (checkDoerTiers).
 */
export function roleTierRequests(policy) {
    const fixed = (key, memberRole, extra = []) => {
        const tiers = new Set([roleTier(policy, key), ...extra]);
        return { role: key, memberRole, tiers: TIERS.filter((t) => tiers.has(t)) };
    };
    return [
        fixed('planner', 'planner'),
        fixed('re-planner', 'planner'),
        // Streak assignment borrows the planner member.
        fixed('streakAssignment', 'planner'),
        fixed('plan-reviewer', 'plan-reviewer'),
        fixed('reviewer-round', 'reviewer', policy.reviewerRound === 'by-round' ? ['premium'] : []),
        fixed('final-review', 'reviewer'),
        fixed('deployer', 'deployer'),
        fixed('integ-test-runner', 'integ-test-runner'),
        fixed('regression-test-runner', 'regression-test-runner'),
        fixed('harvester', 'harvester'),
    ];
}

/** Thrown under tierFallback=fail when a tier in play is served by none of its role's members. */
export class TierEligibilityError extends WorkflowError {
    constructor(message, { unserved = [] } = {}) {
        super(message, { code: 'TIER_ELIGIBILITY', details: { unserved } });
        this.unserved = unserved;
    }
}

/**
 * Build the launch-time tier routing.
 *
 * @param {{
 *   policy: object,                                   resolveTierPolicy() result
 *   membersForRole: (memberRole: string) => string[], the members a role dispatches to
 *   memberTiers: Map<string, object|null>|null,       declared model_tiers per member (null: unknown)
 * }} opts
 * @returns {{
 *   active: boolean,                    false when no assigned member declares tiers
 *   fallback: 'up'|'down'|'fail',
 *   warnings: string[],                 launch WARN lines, one per fixed role+tier fallback
 *   unserved: Array<{ role: string, tier: string, members: string[] }>,  tierFallback=fail refusals (fixed roles)
 *   served: (member: string) => string[],
 *   effectiveTier: (member: string, requested: string|undefined) => string|undefined,
 *   unservedDispatchWarning: (member: string, requested: string, role?: string) => string|null,
 *   roleEffectiveTier: (memberRole: string, requested: string) => string|null,
 *   checkDoerTiers: (beads: Array<{ id: string, tier: string }>) => { warnings: string[], unserved: Array<{ role: 'doer', tier: string, beads: string[] }> },
 * }}
 */
export function buildTierRouting({ policy, membersForRole, memberTiers }) {
    const fallback = (policy && policy.tierFallback) || DEFAULT_TIER_FALLBACK;
    const servedOf = (member) => servedTiers(memberTiers ? memberTiers.get(member) : null);
    const unionOf = (members) => {
        const set = new Set();
        for (const m of members) for (const t of servedOf(m)) set.add(t);
        return TIERS.filter((t) => set.has(t));
    };
    const membersOf = (memberRole) => {
        const list = membersForRole(memberRole);
        return (Array.isArray(list) ? list : [list]).filter((m) => typeof m === 'string' && m);
    };
    const warnings = [];
    const unserved = [];
    // Routing is active when any assigned member (doers included) serves
    // fewer than every tier.
    let active = membersOf('doer').some((m) => servedOf(m).length < TIERS.length);
    for (const entry of roleTierRequests(policy)) {
        const members = membersOf(entry.memberRole);
        if (members.length === 0) continue;
        if (members.some((m) => servedOf(m).length < TIERS.length)) active = true;
        const union = unionOf(members);
        for (const tier of entry.tiers) {
            if (union.includes(tier)) continue;
            const eff = fallbackTier(tier, union, fallback);
            if (eff === null) {
                unserved.push({ role: entry.role, tier, members });
                continue;
            }
            warnings.push(fallbackWarning(`${entry.role} member`, 'dispatches', tier, members, eff, fallback));
        }
    }
    return {
        active,
        fallback,
        warnings,
        unserved,
        served: servedOf,
        // Per dispatch: the tier this member runs a request at. Routing
        // already picked a member that serves the role's effective tier, so
        // this equals it; the member-level rule only covers a request the
        // routing did not see. Under fail an unserved tier passes through
        // unchanged (the launch check refused every role-level gap).
        effectiveTier(member, requested) {
            if (!active || typeof requested !== 'string' || !TIERS.includes(requested)) return requested;
            const eff = fallbackTier(requested, servedOf(member), fallback);
            return eff === null ? requested : eff;
        },
        // Under fail, a dispatch whose tier its member does not serve (one
        // the launch and plan checks do not cover, e.g. the untiered sync
        // conflict-resolution dispatch, checked as standard) is not
        // rewritten, and the member runs its nearest served tier. Returns
        // the WARN line for it, or null when nothing runs unserved.
        unservedDispatchWarning(member, requested, role) {
            if (!active || fallback !== 'fail' || !TIERS.includes(requested)) return null;
            const served = servedOf(member);
            if (served.includes(requested)) return null;
            return `[tier-routing] WARN: ${role || 'dispatch'} on member '${member}' asks for tier '${requested}', which it does not serve ` +
                `(serves ${served.join(', ')}); tierFallback=fail does not cover this dispatch, so the member runs its nearest served tier.`;
        },
        roleEffectiveTier(memberRole, requested) {
            const union = unionOf(membersOf(memberRole));
            return fallbackTier(requested, union, fallback);
        },
        // After the plan is final: the tiers the open task beads run at,
        // checked against the doers. A WARN per tier in use that falls back;
        // under fail, each unserved tier with the beads that need it.
        checkDoerTiers(beads) {
            const doers = membersOf('doer');
            if (!active || doers.length === 0) return { warnings: [], unserved: [] };
            const union = unionOf(doers);
            const byTier = new Map();
            for (const { id, tier } of beads || []) {
                if (!TIERS.includes(tier) || union.includes(tier)) continue;
                if (!byTier.has(tier)) byTier.set(tier, []);
                byTier.get(tier).push(id);
            }
            const out = { warnings: [], unserved: [] };
            for (const tier of TIERS.filter((t) => byTier.has(t))) {
                const eff = fallbackTier(tier, union, fallback);
                if (eff === null) out.unserved.push({ role: 'doer', tier, beads: byTier.get(tier) });
                else out.warnings.push(fallbackWarning('doer', 'streaks', tier, doers, eff, fallback));
            }
            return out;
        },
        /** The tiers the doers serve (their union); null when routing is inactive (every tier). */
        doerServedTiers() {
            if (!active) return null;
            const union = unionOf(membersOf('doer'));
            return union.length > 0 ? union : null;
        },
        /** Each doer with the tiers it serves, for messages. */
        doerServedSummary() {
            return membersOf('doer').map((m) => `${m}: ${servedOf(m).join(', ')}`).join('; ');
        },
    };
}

function fallbackWarning(who, what, tier, members, eff, fallback) {
    return `[tier-routing] WARN: tier '${tier}' is not served by any ${who} (${members.join(', ')}); ` +
        `${tier} ${what} will run at '${eff}' (tierFallback=${fallback}).`;
}

/** The Develop refusal message for tierFallback=fail when planned task beads need a tier no doer serves. */
export function formatDoerTierRefusal(unserved, doerServedSummary) {
    const list = unserved.map(({ tier, beads }) => `${tier} (${beads.join(', ')})`).join('; ');
    return `[tier-routing] Develop refused (tierFallback=fail): no doer serves the tier of these planned task beads -- ${list}. ` +
        `Doers serve: ${doerServedSummary}. Add the tier to a doer's model_tiers, assign a doer that serves it, or relaunch with ` +
        'tierOverrides {"tierFallback": "up"} (or "down").';
}

/**
 * The fixed-role tiers no assigned member serves under tierFallback=fail, as
 * the supervisor sees them before spawning: the same role -> member rule as
 * the engine (role-members.mjs) over the launch's members and roleMap, and
 * the declared tiers from a list_members-shaped result (array or {members}).
 * Empty unless tierFallback is fail. Doer tiers need the plan; not checked.
 * @returns {{ unserved: Array<{ role: string, tier: string, members: string[] }>, served: (m: string) => string[] }}
 */
export function launchTierRefusals({ policy, members, roleMap, membersList }) {
    if (!policy || policy.tierFallback !== 'fail') return { unserved: [], served: () => [...TIERS] };
    const list = Array.isArray(membersList) ? membersList : (membersList && Array.isArray(membersList.members) ? membersList.members : []);
    const memberTiers = new Map();
    for (const m of list) {
        if (m && typeof m === 'object' && typeof m.name === 'string') {
            memberTiers.set(m.name, m.modelTiers && typeof m.modelTiers === 'object' ? m.modelTiers : null);
        }
    }
    const resolver = createRoleMemberResolver({ members, roleMap });
    const routing = buildTierRouting({
        policy,
        membersForRole: (role) => (role === 'doer' ? resolver.getMembersForRole(role) : [resolver.getMemberForRole(role)]),
        memberTiers,
    });
    return { unserved: routing.unserved, served: routing.served };
}

/** The launch refusal message for tierFallback=fail. */
export function formatUnservedRefusal(unserved) {
    const byRole = new Map();
    for (const { role, tier } of unserved) {
        if (!byRole.has(role)) byRole.set(role, []);
        byRole.get(role).push(tier);
    }
    const list = [...byRole.entries()].map(([role, tiers]) => `${role}: ${tiers.join(', ')}`).join('; ');
    return `[tier-routing] launch refused (tierFallback=fail): no assigned member serves these role tiers -- ${list}. ` +
        'Add the tier to a member\'s model_tiers, assign a member that serves it to the role, or relaunch with ' +
        'tierOverrides {"tierFallback": "up"} (or "down").';
}
