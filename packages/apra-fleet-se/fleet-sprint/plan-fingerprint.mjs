// =============================================================================
// Planning-input fingerprint (apra-fleet-lqdz.1).
//
// The Plan phase dispatches a planner and a plan-reviewer every cycle. When a
// cycle starts with exactly the open in-scope work the last APPROVED plan was
// made for (a redo of one unchanged bead after a failed streak, say) both
// dispatches only reproduce the same DAG, so the phase skips them and reuses
// the approved plan.
//
// The fingerprint covers every not-done in-scope bead: id, normalised status
// (in_progress counts as open -- an in-run reclaim flips it), title,
// description, acceptance criteria, a hash of its notes, its parent link and
// its dependency edges. It also folds in the other planning inputs: the
// verify-routed ids excluded from planning, the rejected newTasks the planner
// must resubmit, and the ids held by an operator decision, so any of them
// changing re-runs planning. Everything here is pure.
// =============================================================================

import { createHash } from 'node:crypto';

const sha = (text) => createHash('sha256').update(String(text ?? '')).digest('hex');

const normStatus = (status) => (status === 'in_progress' ? 'open' : (status ?? ''));

function depSignature(bead) {
    const deps = Array.isArray(bead.dependencies) ? bead.dependencies : [];
    return deps
        .map((d) => {
            if (d && typeof d === 'object') return `${d.type ?? ''}:${d.depends_on_id ?? d.id ?? ''}`;
            return String(d);
        })
        .sort();
}

/**
 * @param {{ scopeBeads: Array<object>, verifyIds?: Iterable<string>, pendingRejectedNewTasks?: Array<object>, heldIds?: Iterable<string> }} input
 * @returns {string} hex digest
 */
export function planningFingerprint({ scopeBeads, verifyIds = [], pendingRejectedNewTasks = [], heldIds = [] }) {
    const open = (Array.isArray(scopeBeads) ? scopeBeads : [])
        .filter((b) => b && b.id !== undefined && b.id !== null && b.status !== 'closed')
        .map((b) => ({
            id: String(b.id),
            status: normStatus(b.status),
            title: b.title ?? '',
            description: b.description ?? '',
            acceptance: b.acceptance_criteria ?? b.acceptance ?? '',
            notes: sha(b.notes),
            parent: b.parent ?? null,
            deps: depSignature(b),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    return sha(JSON.stringify({
        open,
        verify: [...verifyIds].map(String).sort(),
        rejected: sha(JSON.stringify(pendingRejectedNewTasks || [])),
        held: [...heldIds].map(String).sort(),
    }));
}
