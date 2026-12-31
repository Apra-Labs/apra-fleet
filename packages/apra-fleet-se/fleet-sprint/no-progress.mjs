// =============================================================================
// No-progress cycle detection (apra-fleet-zrjl.1).
//
// A cycle that can neither develop nor verify anything only repeats Plan,
// Review and Integration Test against the same state. The cycle loop ends
// instead with a typed carry-over of kind 'no-progress' naming the beads that
// cannot move and why.
//
// At the start of a cycle (cycle >= 2), after Route, the cycle is NO-PROGRESS
// when ALL of these hold:
//   1. no ready in-scope task at or above goal priority is dispatchable;
//   2. no verify-routed bead is eligible for verification this cycle (a bead
//      newly eligible against the previous cycle, or one Integration Test can
//      still attempt, has its own bounded exit and is progress);
//   3. the previous cycle ran no Develop round (so produced no commit) and the
//      open at-goal bead id set did not change over it;
// and there is open at-goal work or an unverified verify-routed bead to name
// (otherwise the ordinary exits apply). Everything here is pure.
// =============================================================================

/** The cycle-loop exit reason (and carry-over kind) for a cycle that can make no progress. */
export const NO_PROGRESS_CARRY_OVER_EXIT = 'no-progress';

const idOf = (b) => (b && b.id !== undefined && b.id !== null ? String(b.id) : null);

function depIds(bead, types) {
    const deps = bead && Array.isArray(bead.dependencies) ? bead.dependencies : [];
    const out = [];
    for (const d of deps) {
        if (!d || typeof d !== 'object') continue;
        const type = d.type ?? d.dependency_type;
        if (!types.includes(type)) continue;
        const id = d.depends_on_id ?? d.id;
        if (id !== undefined && id !== null && id !== '') out.push(String(id));
    }
    return out;
}

const parentOf = (bead) => {
    if (!bead) return null;
    if (bead.parent !== undefined && bead.parent !== null && bead.parent !== '') return String(bead.parent);
    return depIds(bead, ['parent-child'])[0] ?? null;
};

/**
 * The ids of the open at/above-goal leaf beads of a scoped snapshot: not
 * closed, not deferred, priority within goalMax, not a decomposed parent (it
 * closes via its children) and not verify-routed.
 *
 * @param {Array<object>} scopeBeads
 * @param {{ goalMax: number, verifyIds?: Iterable<string> }} opts
 * @returns {string[]} sorted
 */
export function openAtGoalLeafIds(scopeBeads, { goalMax, verifyIds = [] }) {
    const rows = (Array.isArray(scopeBeads) ? scopeBeads : []).filter((b) => idOf(b) !== null);
    const parents = new Set();
    for (const b of rows) {
        const p = parentOf(b);
        if (p !== null) parents.add(p);
    }
    const verify = new Set([...verifyIds].map(String));
    return rows
        .filter((b) => b.status !== 'closed' && b.status !== 'deferred')
        .filter((b) => !(Number.isFinite(Number(b.priority)) && Number(b.priority) > goalMax))
        .filter((b) => !parents.has(idOf(b)) && !verify.has(idOf(b)))
        .map(idOf)
        .sort();
}

/**
 * Whether this cycle is a no-progress cycle. `readyAtGoalCount` is read lazily
 * (it costs a bd call) and only when the cheap conditions already hold.
 *
 * @param {{ cycle: number, previous: { openAtGoalIds: string[] }|null, current: { openAtGoalIds: string[] },
 *   developRanLastCycle: boolean, eligibleVerifyIds?: string[], unverifiedVerifyIds?: string[],
 *   readyAtGoalCount: () => Promise<number> }} input
 * @returns {Promise<boolean>}
 */
export async function isNoProgressCycle({ cycle, previous, current, developRanLastCycle, eligibleVerifyIds = [], unverifiedVerifyIds = [], readyAtGoalCount }) {
    if (cycle < 2 || !previous) return false;
    if (current.openAtGoalIds.length === 0 && unverifiedVerifyIds.length === 0) return false;
    if (developRanLastCycle) return false;
    if (eligibleVerifyIds.length > 0) return false;
    const before = previous.openAtGoalIds.join('\n');
    if (before !== current.openAtGoalIds.join('\n')) return false;
    return (await readyAtGoalCount()) === 0;
}

/**
 * True when a cycle that changed nothing is waiting by design and so is never
 * a no-progress cycle: a deploy failure is being retried, or an operator
 * decision is pending (recorded in sprint state or held by the decision
 * channel) or answered and queued for the next Develop round.
 * @param {{ lastDeployFailure?: unknown, pendingDecisionCount?: number, decisionWait?: { hasPending: () => boolean, hasQueuedAnswers: () => boolean }|null }} opts
 * @returns {boolean}
 */
export function isWaitingByDesign({ lastDeployFailure = null, pendingDecisionCount = 0, decisionWait = null } = {}) {
    if (lastDeployFailure !== null && lastDeployFailure !== undefined) return true;
    if (pendingDecisionCount > 0) return true;
    return Boolean(decisionWait && (decisionWait.hasPending() || decisionWait.hasQueuedAnswers()));
}

/**
 * Why one bead cannot move: held by open children (e.g. a gap bug), blocked by
 * an open bead, claimed in progress, or simply not dispatchable.
 *
 * @param {object|null} bead
 * @param {Array<object>} scopeBeads
 * @param {{ verifyRouted?: boolean }} [opts]
 * @returns {string}
 */
export function noProgressReason(bead, scopeBeads, { verifyRouted = false } = {}) {
    const rows = Array.isArray(scopeBeads) ? scopeBeads : [];
    const byId = new Map(rows.filter((b) => idOf(b) !== null).map((b) => [idOf(b), b]));
    const id = idOf(bead);
    const openChildren = rows.filter((b) => b.status !== 'closed' && parentOf(b) === id).map(idOf);
    const openBlockers = depIds(bead, ['blocks']).filter((x) => byId.has(x) && byId.get(x).status !== 'closed');
    const parts = [];
    if (verifyRouted) parts.push('verify-routed bead still unverified');
    if (openChildren.length > 0) parts.push(`waiting on open child bead(s) ${openChildren.join(', ')} that cannot be dispatched`);
    if (openBlockers.length > 0) parts.push(`blocked by open bead(s) ${openBlockers.join(', ')}`);
    if (bead && bead.status === 'in_progress') parts.push('claimed in progress with no running dispatch');
    if (bead && bead.status === 'blocked') parts.push('status blocked');
    if (parts.length === 0) parts.push('open but not dispatchable by Develop');
    return parts.join('; ');
}

/**
 * The carry-over handed to Finalization (same shape as set-aside.mjs's).
 *
 * @param {{ cycle: number, blockingIds: string[], reasons: Record<string, string>, atGoalIds: string[], closedIds?: Iterable<string> }} opts
 */
export function buildNoProgressCarryOver({ cycle, blockingIds, reasons, atGoalIds, closedIds = [] }) {
    return {
        reason: NO_PROGRESS_CARRY_OVER_EXIT,
        where: `Cycle ${cycle} start`,
        cycle,
        closedIds: [...closedIds],
        entries: blockingIds.map((id) => ({ id, reason: reasons[id] || 'cannot move' })),
        atGoalIds: [...atGoalIds],
    };
}

/** The carry-over paragraph for a no-progress exit. */
export function formatNoProgressNotes(carryOver) {
    const items = carryOver.entries.map((e) => `${e.id} -- ${e.reason}`).join('; ');
    return `Carried over (${carryOver.where}, no-progress): no ready task, no newly verifiable bead, no new commit and no ` +
        `change in the open at-goal work since the previous cycle, so another cycle could only repeat Plan, Review and ` +
        `Integration Test; the sprint went on to Final Review instead. Cannot move: ${items}.`;
}
