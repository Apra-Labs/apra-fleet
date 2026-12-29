// =============================================================================
// Skip Plan when nothing needs planning.
//
// Route sends implementation-complete beads to verify (excluded from Plan and
// Develop). When EVERY open in-scope bead is such a bead -- or a parent whose
// open children are all such beads -- a planner can only be told not to plan
// them, and the plan-reviewer reviews nothing. Both dispatches are skipped
// then, with the reason logged. The test is strict on purpose (the stall
// detector stays the net): any other open bead in scope (a new [integ] bug, a
// plain task, a bead whose children are outside the scope), a bug the last
// Integration Test filed (named by the role, so it counts even when the
// snapshot predates it), a rejected newTask waiting to be re-submitted, an operator decision answered on a
// verify-routed bead (its rework must be plannable), or cycle 1 with a
// requirements file keeps Plan. So does a parent with a deferred child: the
// classifier keeps it out of verify, and a planner must look at it.
// =============================================================================

import { discoverScope } from './beads-scope.mjs';

/**
 * @param {{
 *   allBeads: object[],               // this cycle's Route snapshot
 *   targetIssues: string[],
 *   verifyIds: string[],              // this cycle's verify set
 *   cycle: number,
 *   requirementsContent?: string|null,
 *   pendingRejectedNewTasks?: unknown[],
 *   reworkLiftIds?: string[],         // decisionReworkLift(...).liftIds
 *   filedLastCycleIds?: string[],     // bugs the previous cycle's Integration Test filed
 * }} opts
 * @returns {{ skip: boolean, reason: string|null, needsPlanIds: string[] }}
 */
export function planSkipDecision({
    allBeads, targetIssues, verifyIds, cycle,
    requirementsContent = null, pendingRejectedNewTasks = [], reworkLiftIds = [], filedLastCycleIds = [],
}) {
    const keep = (why, ids = []) => ({ skip: false, reason: why, needsPlanIds: ids });
    if (cycle === 1 && typeof requirementsContent === 'string' && requirementsContent.trim()) return keep('cycle 1 with a requirements file');
    if (Array.isArray(pendingRejectedNewTasks) && pendingRejectedNewTasks.length > 0) return keep('rejected newTasks wait to be re-submitted');
    if (Array.isArray(reworkLiftIds) && reworkLiftIds.length > 0) return keep('an operator decision lifted verify-routed beads into planning');
    if (Array.isArray(filedLastCycleIds) && filedLastCycleIds.length > 0) return keep('the last Integration Test filed bugs', filedLastCycleIds.map(String));
    const verify = new Set((verifyIds || []).map(String));
    if (verify.size === 0) return keep('nothing is verify-routed');

    const { byId, childrenOf, scopeIds } = discoverScope(Array.isArray(allBeads) ? allBeads : [], targetIssues);
    const isOpen = (b) => b && b.status !== 'closed' && b.status !== 'deferred';
    const memo = new Map();
    const needsPlan = (id, depth = 0) => {
        if (memo.has(id)) return memo.get(id);
        memo.set(id, false); // cycle guard
        const bead = byId.get(id);
        let need;
        const openKids = bead ? (childrenOf.get(id) || []).filter(isOpen) : [];
        if (!bead || !isOpen(bead)) need = false;
        else if (verify.has(String(id))) {
            // Verify-routed itself, but an open child (a gap bug filed under
            // it) is still plannable work.
            need = depth <= 50 && openKids.some((k) => !verify.has(String(k.id)) && (!scopeIds.has(k.id) || needsPlan(k.id, depth + 1)));
        } else {
            // An open leaf that is not verify-routed is plannable work; a
            // parent is plannable when any open child is (or lies outside the
            // scope, which this test cannot judge).
            need = openKids.length === 0 || depth > 50
                || openKids.some((k) => !scopeIds.has(k.id) || needsPlan(k.id, depth + 1));
        }
        memo.set(id, need);
        return need;
    };
    const needsPlanIds = [...scopeIds].filter((id) => needsPlan(id)).map(String).sort();
    if (needsPlanIds.length > 0) return keep('open beads need planning', needsPlanIds);
    return {
        skip: true,
        reason: `every open bead in scope is verify-routed this cycle (or a parent of only such beads): ${[...verify].sort().join(', ')}`,
        needsPlanIds: [],
    };
}

/**
 * planSkipDecision on the cached snapshot first; a skip is confirmed on a
 * fresh read (`refetch()`), so a bead a role filed after the snapshot was
 * cached keeps Plan. Keeping Plan needs no extra read.
 */
export async function decidePlanSkip({ snapshot, refetch, ...inputs }) {
    const first = planSkipDecision({ allBeads: snapshot, ...inputs });
    if (!first.skip || typeof refetch !== 'function') return first;
    return planSkipDecision({ allBeads: await refetch(), ...inputs });
}
