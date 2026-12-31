// Beads scope discovery + the shared full-DB snapshot for fleet-sprint
// (apra-fleet-3swo.4.6). Extracted out of runner.js; runner.js re-exports
// every symbol it previously exported from this region, so existing importers
// of fleet-sprint/runner.js resolve unchanged.
//
// This module owns TWO things that used to be spread across runner.js:
//
//   1. ONE BFS scope-discovery implementation (discoverScope below). Before
//      the extraction there were two byte-independent copies of the same
//      rule -- one inside bdListScoped()'s closure and one inside
//      classifyVerifySet() -- kept apart only because classifyVerifySet had
//      to stay pure and testable while bdListScoped lived inside
//      runSprintCycle()'s closure. discoverScope() is pure, so both callers
//      now share it and the two copies cannot drift apart again.
//
//   2. The shared full-DB beads snapshot (createBeadsScope below): the single
//      `bd list --all --limit 0 --json --brief` fetch per phase (plus its by-id text read for the scope), its in-flight
//      coalescing, and -- critically -- the choke points that invalidate it.
//
// -----------------------------------------------------------------------------
// SNAPSHOT INVALIDATION CONTRACT (this is what the code ACTUALLY does; earlier
// planning text claiming the snapshot "is only invalidated at planner
// boundaries" was wrong)
// -----------------------------------------------------------------------------
//
// The snapshot lives AT MOST ONE PHASE. It is dropped on ALL of:
//
//   (a) EVERY phase boundary. wrapPhase() invalidates unconditionally on every
//       phase() call, so a new step can never inherit the previous step's
//       view. This is the dominant invalidation in practice -- a snapshot
//       almost never survives more than one phase step.
//   (b) EVERY beads-mutating command issued through the wrapCommand() wrapper.
//       `bd list|show|ready|config` and the sprint-start `bd --version` pin
//       probe are known reads (BD_READ_ONLY_RE) and keep
//       the snapshot; update/create/close/note/dep/dolt-pull and ANY
//       unrecognized `bd` subcommand are conservatively treated as mutations
//       and drop it. The failure mode is a redundant full fetch, never
//       silently stale data. Non-`bd` commands (git, node probes) never touch
//       beads state. Classification is on the LOGICAL command: the env
//       prefix a Windows member's bd sync carries (bd-sync-command.mjs) is
//       stripped first, and a caller may pass opts.logicalCommand. The drop
//       happens in a finally, so a mutation that throws still drops it.
//   (c) EVERY planner dispatch that returns successfully -- runner.js calls
//       invalidateAllBeadsCache() explicitly right after dispatchPlanner() in
//       both the main Planning Loop and the in-cycle scoped replan. The
//       planner mutates beads on ITS OWN clone via its own `bd create` tool
//       calls, never through this wrapper, so (b) cannot see it; and
//       Execution Prep runs later in the SAME "Plan C{cycle} R{round}" phase
//       (no intervening phase() call), so (a) cannot see it either. Without
//       (c) the planner's freshly created tasks are invisible to the very next
//       Execution Prep step, whose parent-feature filter then finds nothing
//       ready and silently skips Develop for the whole cycle. Deliberately
//       scoped to the PLANNER only: an unconditional per-dispatch
//       invalidation was tried and reverted, because it defeats the
//       "one full-DB fetch per phase" cost control that
//       full-db-fetch-tripwire.test.mjs pins, for every other role
//       (doer/reviewer/deployer/...) that has no same-phase reader depending
//       on its bead mutations.
//
// WHAT THE CONTRACT DOES *NOT* COVER, and the deliberate bypass sites that
// exist because of it: a bead mutation performed INSIDE an agent() dispatch
// (a doer's or the integ runner's own `bd close`) never passes through
// wrapCommand(), so (b) cannot see it. In a topology with no dolt sync remote
// nothing else forces a refresh either (doltPullBefore/After are benign
// no-ops there), so the snapshot can be stale by a full cycle. Three read
// sites in runner.js therefore deliberately BYPASS the snapshot by calling
// bdListScoped() with a non-empty filter -- which always issues a real,
// freshly-scoped `bd list` command (see bdListScoped below) -- instead of
// reading fetchAllBeadsShared():
//
//   1. the per-cycle stall-detection closed-list read (`closedBeadsNow`, the
//      `--status=closed --json` read feeding closedCountHistory),
//   2. the per-cycle verify-set exit check (`closedIdsForExitCheck`), which
//      runs after the Re-Review block may have pushed further mutations this
//      cycle, and
//   3. Final Review's `finalClosedBeads` read, which backs both
//      finalClosedCount and finalUnclosedVerifyIds.
//
// All three are counting/gating reads whose whole job is to observe closures
// an agent made; serving them from the snapshot would let a sprint exit (or
// declare a stall) on a stale count. Do not "optimize" them onto
// fetchAllBeadsShared().
// =============================================================================

import { logicalBdCommand } from './bd-sync-command.mjs';
import {
    createParentLinkLedger, parseRunEdgeChange, formatVanishedEdgeLog, formatDroppedEdgeLog, formatRestoreFailure, ParentLinkRestoreError,
    formatVanishedBlocksLog, formatDroppedBlocksLog, restoreCommandFor, describeEdge,
    isCycleRefusal, formatCycleSkippedBlocksLog,
} from './parent-link-guard.mjs';
import { knownAncestors } from './verify-block.mjs';

/** A logical `bd dolt pull` -- the one command whose links the scope brackets (see wrapCommand). */
const BD_DOLT_PULL_RE = /^bd\s+dolt\s+pull\b/i;

/**
 * `bd` subcommands that can never change beads state, so they must not drop a
 * cached full-DB snapshot. Anything else starting with `bd` is conservatively
 * treated as a mutation. Mirrored (deliberately, as an independent copy) by
 * full-db-fetch-guard.mjs, which judges the same rule from a command log.
 */
export const BD_READ_ONLY_RE = /^bd\s+(list|show|ready|config|--version)\b/i;

/**
 * True iff `cmdStr` is a `bd` command that must invalidate the shared full-DB
 * snapshot -- see clause (b) of the invalidation contract above.
 *
 * @param {string} cmdStr - a command string, already trimmed or not
 * @returns {boolean}
 */
export function isBeadsMutatingCommand(cmdStr) {
    if (typeof cmdStr !== 'string') return false;
    // Classify the LOGICAL command: on a Windows member a D-pull goes out as
    // `GOMAXPROCS=1 bd dolt pull` (gitbash) or `$env:GOMAXPROCS='1'; bd dolt
    // pull` (PowerShell). Testing the raw wire string would call both "not a
    // bd command" and keep a stale snapshot after the pull.
    const logical = logicalBdCommand(cmdStr);
    return /^bd\b/i.test(logical) && !BD_READ_ONLY_RE.test(logical);
}

// ---------------------------------------------------------------------------
// bd JSON-parse helper
// ---------------------------------------------------------------------------
//
// All `bd ... --json` output must be parsed through this rather than a bare
// JSON.parse: non-JSON noise on stdout (a warning or deprecation line) would
// otherwise raise an anonymous SyntaxError deep inside a multi-cycle run. This
// names the offending command and includes a snippet of the raw output.
//
// apra-fleet-3swo.6.13: moved verbatim out of runner.js -- it belongs with
// this module's other bd-output consumers (buildBeadGraph, discoverScope,
// classifyVerifySet, createBeadsScope's bdListScoped/fetchAllBeadsShared).
// runner.js re-exports it unchanged so no importer is edited by the move.
/**
 * The one full-DB fetch (fetchAllBeadsShared). `--brief` drops the free-text
 * fields (BD_BRIEF_OMITTED_FIELDS) from every row; the in-scope rows get them
 * back from scopeTextFetchCommand().
 */
export const FULL_DB_BRIEF_FETCH_CMD = 'bd list --all --limit 0 --json --brief';

/** The fields `bd list --brief` omits from each row (bd's documented list). */
export const BD_BRIEF_OMITTED_FIELDS = Object.freeze(['description', 'design', 'acceptance_criteria', 'notes', 'payload', 'waiters']);

/** Ids per in-scope text read, so one command line stays well under shell limits. */
export const HYDRATE_ID_CHUNK = 100;

/**
 * The full-text read for a set of in-scope ids: the same row shape as the
 * full-DB fetch, any status, limited to `ids`. The id list is double-quoted:
 * PowerShell parses a bare comma list as an array and hands bd a
 * space-joined value, which matches no id (same rule as runner.js's
 * NOT_DONE_STATUSES).
 * @param {string[]} ids
 * @returns {string}
 */
export function scopeTextFetchCommand(ids) {
    return `bd list --all --limit 0 --json --id "${ids.join(',')}"`;
}

/**
 * A by-id text read returned fewer rows than it asked for. The ids came from
 * the snapshot just read, so a short answer means the read itself is broken
 * (shell quoting, bd behaviour), not that the beads are gone; continuing would
 * silently serve in-scope rows with no text.
 */
export class BdScopeTextReadError extends Error {
    /**
     * @param {string} commandLabel
     * @param {string[]} missingIds
     */
    constructor(commandLabel, missingIds) {
        super(
            `[bd Scope Text Read] '${commandLabel}' returned no row for ${missingIds.length} requested id(s): ` +
            `${missingIds.slice(0, 10).join(', ')}${missingIds.length > 10 ? ', ...' : ''}. ` +
            'The ids come from the snapshot just read, so the by-id read itself is failing on this member.'
        );
        this.name = 'BdScopeTextReadError';
        this.code = 'BD_SCOPE_TEXT_READ_SHORT';
        this.commandLabel = commandLabel;
        this.missingIds = missingIds;
    }
}

/**
 * The note execute_command puts in front of a command's stdout when the output
 * passed its size cap: the head is kept, the rest went to a spill file on the
 * fleet server host. Machine-readable output with this prefix is cut short and
 * is never valid JSON.
 */
export const OUTPUT_TRUNCATED_RE = /^\s*\[OUTPUT TRUNCATED -- full stdout saved to ([^\]\r\n]*)\]/;

/**
 * A `bd ... --json` read whose output was cut by execute_command's output
 * size cap. Thrown instead of a generic JSON parse error so the failure names
 * its cause and the fix: the query returned more data than one command result
 * may carry, so it has to be narrowed (a scope, a status filter, --brief).
 */
export class BdOutputTruncatedError extends Error {
    /**
     * @param {string} commandLabel - the `bd` command whose output was cut
     * @param {string} spillPath - where the server saved the full output (on the fleet server host)
     */
    constructor(commandLabel, spillPath) {
        super(
            `[bd Output Truncated] '${commandLabel}' returned more output than one command result may carry, ` +
            `so its JSON was cut short and cannot be parsed. The full output was saved on the fleet server host at ${spillPath}. ` +
            'The beads database has outgrown this query: narrow it (scope it to ids or a parent, filter by status, or add --brief).'
        );
        this.name = 'BdOutputTruncatedError';
        this.code = 'BD_OUTPUT_TRUNCATED';
        this.commandLabel = commandLabel;
        this.spillPath = spillPath;
    }
}

/**
 * @param {string} raw - the raw text returned by `command()`
 * @param {string} commandLabel - the `bd` command that produced `raw`, for diagnostics
 * @returns {any}
 */
export function parseBdJson(raw, commandLabel) {
    const text = raw === undefined || raw === null || raw === '' ? '[]' : raw;
    const truncated = typeof text === 'string' ? OUTPUT_TRUNCATED_RE.exec(text) : null;
    if (truncated) throw new BdOutputTruncatedError(commandLabel, truncated[1]);
    try {
        return JSON.parse(text);
    } catch (err) {
        const snippet = text.length > 500 ? `${text.slice(0, 500)}... (truncated, ${text.length} chars total)` : text;
        throw new Error(
            `[bd JSON Parse Error] Failed to parse JSON output from '${commandLabel}': ${err.message}. ` +
            `Raw output snippet: ${JSON.stringify(snippet)}`
        );
    }
}

// ---------------------------------------------------------------------------
// Goal-priority helpers
// ---------------------------------------------------------------------------
//
// `validated.goal` is a slash-separated priority list (e.g. 'P1', 'P1/P2'),
// already validated against GOAL_PATTERN above. The sprint's exit condition
// (distinct from "is there work dispatchable right now", which `--ready`
// answers) is: are there any NOT-YET-CLOSED beads in scope at or above
// (numerically <=) the worst priority named in the goal? `bd list
// --priority-max=Pn` is inclusive of Pn, so the worst (highest numeric)
// priority in the goal is exactly the right `--priority-max` value.
//
// apra-fleet-3swo.6.13: moved verbatim out of runner.js, together with
// partitionByGoalMembership below, which calls it. runner.js re-exports both
// unchanged so no importer is edited by the move.
/**
 * @param {string} goal - e.g. 'P1', 'P1/P2', 'P1/P2/P3'
 * @returns {string} the lowest-priority (highest 'Pn' number) tier named in `goal`, e.g. 'P2'
 */
export function goalPriorityMax(goal) {
    const tiers = goal.split('/').map((p) => Number(p.slice(1)));
    const worst = Math.max(...tiers);
    return `P${worst}`;
}

// ---------------------------------------------------------------------------
// Deferred beads are DISPATCH-INELIGIBLE, so they are not "open work"
// (apra-fleet-rp7a.1)
// ---------------------------------------------------------------------------
//
// 'deferred' is a member of runner.js's NOT_DONE_STATUSES because it is
// genuinely not CLOSED -- but the Develop loop dispatches from `bd --ready`,
// which never offers a deferred bead, so nothing in a sprint can ever move one
// forward. Counting it as still-open at goal priority therefore makes the
// completion check unsatisfiable AND pins the closed-bead high-water mark,
// which is how a sprint whose real scope was finished still aborted as
// SPRINT_STALLED after STALL_CYCLE_LIMIT cycles.
//
// This is the ONE status whose meaning changes. 'blocked' and 'in_progress'
// deliberately KEEP counting as open (they are exactly the states `bd --ready`
// hides but a human still owes work on -- see NOT_DONE_STATUSES's own comment
// on why an empty `--ready` list must never be read as "the sprint is done").
//
// The deferred ids are RETURNED, not merely dropped, because a bead silently
// vanishing from the completion math is precisely the failure mode this
// function exists to fix: every caller is expected to name them in whatever
// text it emits, so a human can see what was skipped and why the sprint was
// allowed to finish.
//
// Lives here rather than in runner.js so the per-cycle Cycle Evaluation count
// and the Final Review's closing count cannot drift apart -- two consumers,
// one rule.
export const DEFERRED_BEAD_STATUS = 'deferred';

/**
 * Split a not-done bead list into the beads that still count as open work and
 * the ids of the deferred ones (dispatch-ineligible, treated as out of scope).
 *
 * Tolerant of a missing/odd `status` on purpose: an entry whose status cannot
 * be read as 'deferred' stays in `active`. Under-matching here leaves today's
 * behavior (the bead keeps counting as open); over-matching would let real
 * work disappear from the completion check.
 *
 * @param {Array<{id?: (string|number), status?: string}>} beads
 * @returns {{ active: object[], deferredIds: string[] }}
 */
export function partitionDeferredBeads(beads) {
    const list = Array.isArray(beads) ? beads : [];
    const active = [];
    const deferredIds = [];
    for (const bead of list) {
        const status = bead && typeof bead.status === 'string' ? bead.status.trim().toLowerCase() : '';
        if (status === DEFERRED_BEAD_STATUS) deferredIds.push(String(bead.id));
        else active.push(bead);
    }
    return { active, deferredIds };
}

// apra-fleet-eft.52.1.3: server-side goal-membership placement for the
// fleet-sprint dashboard's Sprint vs Backlog split. The viewer must NOT
// decide this itself (no CSS display:none hiding in the browser, no
// priority-only guess): goal membership is graph knowledge -- it needs the
// full dependency edge set to honor the blocks-edge exception below -- so it
// is computed here, in the state payload, and every task is returned tagged
// with a `placement` field ('sprint' | 'backlog') the viewer consumes
// verbatim.
//
// Rules, applied to TOP-LEVEL items only (an item whose `parent` points at no
// other item in the dataset -- same "only an in-dataset parent nests" rule
// the viewer's containment tree uses; descendants inherit their root's
// placement):
//
//   - A top-level item is a SPRINT item unless it is DEFINITIVELY below the
//     sprint's goal band -- i.e. it has a finite numeric priority strictly
//     greater (numerically) than goalPriorityMax(goal). An item with no /
//     non-numeric priority is NOT demoted (it is in-scope sprint work of
//     unknown rank, not deliberately-deferred backlog).
//   - EXCEPTION (visual continuity): a below-goal top-level item connected to
//     an in-goal top-level item by a 'blocks'-type dependency edge (in either
//     direction) stays a SPRINT item, so it renders alongside the sprint
//     subtree it blocks / is blocked by rather than being split off into the
//     Backlog section.
//
// Descendants of a top-level item always inherit that item's placement, so a
// whole subtree lands in one section.
/**
 * @param {Array<{id: (string|number), parent?: (string|number), priority?: number, dependencies?: Array<{depends_on_id: (string|number), type: string}>}>} tasks - scoped bead objects
 * @param {string} goal - sprint goal band, e.g. 'P1/P2'
 * @returns {{ sprintTasks: object[], backlogTasks: object[] }} the same tasks, each tagged with a `placement` field, partitioned by section
 */
export function partitionByGoalMembership(tasks, goal) {
    const list = Array.isArray(tasks) ? tasks : [];
    const byId = new Map();
    list.forEach((t) => {
        if (t && t.id !== undefined && t.id !== null) byId.set(String(t.id), t);
    });

    const hasInDatasetParent = (t) => {
        const p = t && t.parent;
        return p !== undefined && p !== null && byId.has(String(p));
    };

    // Walk `parent` up to the top-level in-dataset ancestor (cycle-guarded).
    const rootOf = (t) => {
        let cur = t;
        const seen = new Set();
        while (hasInDatasetParent(cur) && !seen.has(String(cur.id))) {
            seen.add(String(cur.id));
            cur = byId.get(String(cur.parent));
        }
        return cur;
    };

    const goalMaxNum = Number(goalPriorityMax(goal).slice(1));
    const isBelowGoal = (t) =>
        typeof t.priority === 'number' && Number.isFinite(t.priority) && t.priority > goalMaxNum;

    const topLevel = list.filter((t) => t && !hasInDatasetParent(t));
    // In-goal top-level items: everything not definitively below the goal band.
    const inGoalTopIds = new Set(
        topLevel.filter((t) => !isBelowGoal(t)).map((t) => String(t.id))
    );

    // Sprint set starts as the in-goal top-levels, then absorbs below-goal
    // top-levels connected to an in-goal top-level by a 'blocks' edge, in
    // either direction.
    const sprintTopIds = new Set(inGoalTopIds);
    topLevel.forEach((t) => {
        const id = String(t.id);
        if (sprintTopIds.has(id)) return;
        // Outgoing: this below-goal top-level depends_on (is blocked by) an
        // in-goal top-level -> keep it in Sprint.
        const deps = Array.isArray(t.dependencies) ? t.dependencies : [];
        if (deps.some((d) => d && d.type === 'blocks' && inGoalTopIds.has(String(d.depends_on_id)))) {
            sprintTopIds.add(id);
        }
    });
    // Incoming: an in-goal top-level depends_on (is blocked by) a below-goal
    // top-level -> keep that below-goal item in Sprint too.
    topLevel.forEach((t) => {
        if (!inGoalTopIds.has(String(t.id))) return;
        const deps = Array.isArray(t.dependencies) ? t.dependencies : [];
        deps.forEach((d) => {
            if (!d || d.type !== 'blocks') return;
            const other = byId.get(String(d.depends_on_id));
            if (other && !hasInDatasetParent(other)) sprintTopIds.add(String(other.id));
        });
    });

    const sprintTasks = [];
    const backlogTasks = [];
    list.forEach((t) => {
        if (!t) return;
        const root = rootOf(t);
        const placement = sprintTopIds.has(String(root.id)) ? 'sprint' : 'backlog';
        const tagged = { ...t, placement };
        if (placement === 'backlog') backlogTasks.push(tagged);
        else sprintTasks.push(tagged);
    });
    return { sprintTasks, backlogTasks };
}

// ---------------------------------------------------------------------------
// Below-goal beads are not DISPATCHED unless they serve in-goal work
// ---------------------------------------------------------------------------
//
// The develop loop used to dispatch every ready leaf in scope, ordering by
// priority but never excluding: a P3 streak could run in round 1 of a P1/P2
// sprint, ahead of P1/P2 work. Exclusion uses the same "below goal" test as
// partitionByGoalMembership (a FINITE numeric priority strictly worse than the
// goal max -- a bead with no numeric priority is never excluded) and the same
// blocks-edge idea, made transitive: a below-goal bead stays dispatchable when
//
//   - it (transitively, over 'blocks' edges) blocks an open in-goal bead --
//     in-goal work cannot finish without it; or
//   - this sprint already dispatched it (e.g. a reviewer reopen the
//     worked-on exemption let through) -- the sprint is repairing its own
//     work.
//
// Deliberately NO parent-chain exemption: a sprint's target root is normally
// an open in-goal epic, so "has an open in-goal ancestor" would keep every
// below-goal task in scope and make this filter inert.
//
// Consistent with the completion gate: that gate counts only beads at or above
// goal priority (`--priority-max=goalMax`), so an excluded below-goal bead
// never holds the sprint open.

/** A bead's `blocks` prerequisites (ids it depends on), across bd's two dependency shapes. */
function blocksPrereqIds(bead) {
    const deps = bead && Array.isArray(bead.dependencies) ? bead.dependencies : [];
    const out = [];
    for (const d of deps) {
        if (typeof d === 'string') { if (d) out.push(d); continue; }
        if (!d || typeof d !== 'object') continue;
        const type = d.type ?? d.dependency_type;
        if (type !== undefined && type !== 'blocks') continue;
        const id = d.depends_on_id ?? d.id;
        if (id !== undefined && id !== null && id !== '') out.push(String(id));
    }
    return out;
}

// ---------------------------------------------------------------------------
// Prerequisites: blocks edges and lane order
// ---------------------------------------------------------------------------
//
// A bead's prerequisites are (1) its open 'blocks' dependencies and (2) its
// open lane-mates with a LOWER `streakOrder` (same `metadata.streak`): inside
// a lane the planner orders work by `streakOrder` only, never by an edge, so
// lane order is a real prerequisite too.

/** A bead's metadata as an object (bd may hand it back as a JSON string). */
function metadataOf(bead) {
    const m = bead && bead.metadata;
    if (!m) return {};
    if (typeof m === 'string') {
        try { const parsed = JSON.parse(m); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
    }
    return typeof m === 'object' ? m : {};
}

/**
 * A bead's lane position: `{ streak, order }` when it carries a non-empty
 * `streak` and a finite numeric `streakOrder`, else null (not ordered).
 * @param {object} bead
 * @returns {{ streak: string, order: number }|null}
 */
export function laneOf(bead) {
    const m = metadataOf(bead);
    const streak = m.streak;
    if (typeof streak !== 'string' || streak.trim() === '') return null;
    const raw = m.streakOrder;
    const order = typeof raw === 'number' ? raw : Number.parseInt(raw, 10);
    if (!Number.isFinite(order)) return null;
    return { streak, order };
}

/**
 * The ids of every CONTAINER among `beads`: a bead that is the `.parent` of
 * another bead in the same list (any status). Keyed on the parent edge, never
 * on issue_type.
 *
 * Pure: no I/O.
 * @param {Iterable<object>} beads
 * @returns {Set<string>}
 */
export function containerIdsOf(beads) {
    const out = new Set();
    const list = beads instanceof Map ? [...beads.values()] : [...(beads || [])];
    const ids = new Set(list.filter((b) => b && b.id !== undefined && b.id !== null).map((b) => String(b.id)));
    for (const b of list) {
        const p = b && b.parent;
        if (p === undefined || p === null || p === '') continue;
        if (ids.has(String(p)) && String(p) !== String(b.id)) out.add(String(p));
    }
    return out;
}

/**
 * The ONE lane-order rule: the ids of `bead`'s OPEN lane-mates in `beads`
 * (same metadata.streak, lower finite streakOrder), sorted by order then id.
 * A CONTAINER (see containerIdsOf) is never a lane-mate prerequisite: it can
 * only close after its children, so holding a bead behind one -- its own
 * parent, or a sibling container whose children are in the same lane --
 * deadlocks the lane. Its lane metadata is ignored.
 *
 * Pure: no I/O.
 * @param {object} bead
 * @param {Iterable<object>|Map<string, object>} beads candidate lane-mates, any status
 * @param {{ containerIds?: Set<string> }} [opts] precomputed containerIdsOf(beads)
 * @returns {string[]}
 */
export function lowerOrderLaneMates(bead, beads, { containerIds } = {}) {
    const lane = laneOf(bead);
    if (!lane) return [];
    const list = beads instanceof Map ? [...beads.values()] : [...(beads || [])];
    const containers = containerIds instanceof Set ? containerIds : containerIdsOf(list);
    const id = String(bead && bead.id);
    const mates = [];
    for (const m of list) {
        if (!m || String(m.id) === id || m.status === 'closed' || containers.has(String(m.id))) continue;
        const ml = laneOf(m);
        if (ml && ml.streak === lane.streak && ml.order < lane.order) mates.push({ id: String(m.id), order: ml.order });
    }
    mates.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    return [...new Set(mates.map((m) => m.id))];
}

/**
 * Every CONTAINER in `beads` (see containerIdsOf) that carries lane metadata,
 * as `{ id, streak }` sorted by id. lowerOrderLaneMates ignores that metadata.
 *
 * Pure: no I/O.
 * @param {Iterable<object>} beads
 * @returns {Array<{ id: string, streak: string }>}
 */
export function lanedContainers(beads) {
    const list = beads instanceof Map ? [...beads.values()] : [...(beads || [])];
    const containers = containerIdsOf(list);
    const out = new Map();
    for (const b of list) {
        if (!b || !containers.has(String(b.id)) || out.has(String(b.id))) continue;
        const lane = laneOf(b);
        if (lane) out.set(String(b.id), { id: String(b.id), streak: lane.streak });
    }
    return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The log line for a container whose lane metadata is ignored.
 * @param {{ id: string, streak: string }} c
 * @returns {string}
 */
export function formatIgnoredContainerLaneLog(c) {
    return `Lane order: ${c.id} carries lane metadata (streak ${c.streak}) but is a container (the parent of ` +
        'other in-scope beads) -- its lane position is ignored, because it can only close after its children. ' +
        'Lane metadata belongs on leaf tasks only.';
}

/**
 * The ignored-container log lines not yet emitted this run: one per laned
 * container whose id is not in `logged`, which is updated in place so the
 * same container is never logged twice in a run.
 *
 * @param {Iterable<object>} beads in-scope beads, any status
 * @param {Set<string>} logged run-scoped set of already-logged container ids
 * @returns {string[]}
 */
export function newIgnoredContainerLaneLogs(beads, logged) {
    const lines = [];
    for (const c of lanedContainers(beads)) {
        if (logged.has(c.id)) continue;
        logged.add(c.id);
        lines.push(formatIgnoredContainerLaneLog(c));
    }
    return lines;
}

function indexById(beads) {
    const byId = new Map();
    for (const b of beads || []) {
        if (b && b.id !== undefined && b.id !== null && !byId.has(String(b.id))) byId.set(String(b.id), b);
    }
    return byId;
}

/**
 * A bead's UNMET prerequisites, mechanically, from the bead graph alone:
 *   - `inScope`: open in-scope 'blocks' dependencies plus open lower-order
 *     lane-mates;
 *   - `outOfScope`: open 'blocks' dependencies outside the sprint scope
 *     (known only when `allBeads` is given) -- they cannot close in this run.
 *
 * @param {object} bead
 * @param {object} ctx
 * @param {Array<object>} ctx.scopeBeads every in-scope bead, any status
 * @param {Array<object>} [ctx.allBeads] every bead, any status (out-of-scope lookups)
 * @returns {{ inScope: string[], outOfScope: string[] }}
 */
export function unmetPrerequisites(bead, { scopeBeads, allBeads = null }) {
    const scopeById = scopeBeads instanceof Map ? scopeBeads : indexById(scopeBeads);
    const allById = allBeads instanceof Map ? allBeads : indexById(allBeads || []);
    const inScope = [];
    const outOfScope = [];
    const id = String(bead && bead.id);
    for (const pre of blocksPrereqIds(bead)) {
        if (pre === id) continue;
        const target = scopeById.get(pre);
        if (target) {
            if (target.status === 'closed') continue;
            inScope.push(pre);
        } else {
            const outside = allById.get(pre);
            if (outside && outside.status !== 'closed') outOfScope.push(pre);
        }
    }
    for (const m of lowerOrderLaneMates(bead, scopeById)) if (!inScope.includes(m)) inScope.push(m);
    return { inScope, outOfScope };
}

/**
 * Every OPEN (non-closed) bead in `scopeBeads` that depends on one of
 * `rootIds` over 'blocks' edges, directly or transitively, mapped to the root
 * id its chain leads back to (the first root reached, breadth-first). The
 * roots themselves are not included. Parent-child edges are not followed.
 *
 * @param {Iterable<string>} rootIds
 * @param {Array<object>} scopeBeads - in-scope beads, any status, with `dependencies`
 * @returns {Map<string, string>} dependent id -> root id
 */
export function openBlocksDependents(rootIds, scopeBeads) {
    const scope = Array.isArray(scopeBeads) ? scopeBeads : [];
    const roots = new Set([...rootIds].map(String));
    // prerequisite id -> beads that list it as a 'blocks' prerequisite
    const dependentsOf = new Map();
    for (const b of scope) {
        if (!b || b.id === undefined || b.id === null) continue;
        for (const pre of blocksPrereqIds(b)) {
            if (!dependentsOf.has(pre)) dependentsOf.set(pre, []);
            dependentsOf.get(pre).push(b);
        }
    }
    const out = new Map();
    const queue = [...roots].map((id) => ({ id, root: id }));
    const visited = new Set(roots);
    while (queue.length > 0) {
        const { id, root } = queue.shift();
        for (const dep of dependentsOf.get(id) || []) {
            const depId = String(dep.id);
            if (visited.has(depId)) continue;
            visited.add(depId);
            if (dep.status === 'closed') continue;
            out.set(depId, root);
            queue.push({ id: depId, root });
        }
    }
    return out;
}

/**
 * Split ready leaf beads into those the develop loop may dispatch and the
 * below-goal ones it must not (see the block comment above).
 *
 * @param {Array<object>} ready - ready leaf beads (bd list --ready shape)
 * @param {Array<object>} scopeBeads - every in-scope bead, any status, with `dependencies` and `parent`
 * @param {string} goal - sprint goal band, e.g. 'P1/P2'
 * @param {{ workedOnIds?: Set<string>|Iterable<string> }} [opts]
 * @returns {{ dispatchable: object[], excluded: Array<{ id: string, priority: number }> }}
 */
export function partitionReadyByGoal(ready, scopeBeads, goal, opts = {}) {
    const list = Array.isArray(ready) ? ready : [];
    const scope = Array.isArray(scopeBeads) ? scopeBeads : [];
    const goalMaxNum = Number(goalPriorityMax(goal).slice(1));
    const workedOn = opts.workedOnIds instanceof Set ? opts.workedOnIds : new Set(opts.workedOnIds || []);
    const isBelowGoal = (b) =>
        b && typeof b.priority === 'number' && Number.isFinite(b.priority) && b.priority > goalMaxNum;
    const isOpen = (b) => b && b.status !== 'closed';

    const byId = new Map();
    for (const b of [...scope, ...list]) {
        if (b && b.id !== undefined && b.id !== null && !byId.has(String(b.id))) byId.set(String(b.id), b);
    }

    // Every bead that (transitively) blocks an open in-goal bead: walk the
    // blocks prerequisites backwards from each open in-goal bead.
    const servesInGoal = new Set();
    const queue = [];
    for (const b of byId.values()) {
        if (isOpen(b) && !isBelowGoal(b)) queue.push(String(b.id));
    }
    // Lane order is a prerequisite too: a kept bead's open lower-order
    // lane-mates are walked like 'blocks' prerequisites, transitively, so an
    // [impl] task is kept whenever its [test] lane-mate is. A container is
    // never a lane-mate prerequisite (lowerOrderLaneMates).
    const containerIds = containerIdsOf(byId);
    const prereqsOf = (bead) => [...blocksPrereqIds(bead), ...lowerOrderLaneMates(bead, byId, { containerIds })];
    const visited = new Set(queue);
    while (queue.length > 0) {
        const id = queue.shift();
        for (const pre of prereqsOf(byId.get(id))) {
            servesInGoal.add(pre);
            if (!visited.has(pre)) { visited.add(pre); queue.push(pre); }
        }
    }
    // A below-goal bead kept for another reason (already worked on) keeps its
    // lower-order lane-mates too.
    const keepQueue = [...list].filter((b) => b && workedOn.has(String(b.id))).map((b) => String(b.id));
    while (keepQueue.length > 0) {
        const id = keepQueue.shift();
        for (const pre of prereqsOf(byId.get(id))) {
            if (servesInGoal.has(pre)) continue;
            servesInGoal.add(pre);
            keepQueue.push(pre);
        }
    }

    const dispatchable = [];
    const excluded = [];
    for (const b of list) {
        if (!b) continue;
        const id = String(b.id);
        if (!isBelowGoal(b) || workedOn.has(id) || servesInGoal.has(id)) {
            dispatchable.push(b);
        } else {
            excluded.push({ id, priority: b.priority });
        }
    }
    return { dispatchable, excluded };
}

/**
 * The run-log line for beads partitionReadyByGoal excluded from dispatch.
 *
 * @param {Array<{ id: string, priority: number }>} excluded
 * @param {string} goal
 * @returns {string}
 */
export function formatBelowGoalExclusionLog(excluded, goal) {
    const named = excluded.map((e) => e.id + ' (P' + e.priority + ')').join(', ');
    return `Develop dispatch: EXCLUDED ${named} -- below this sprint's goal ${goal}, not blocking any open ` +
        'in-goal bead, and not yet worked on by this sprint -- excluded as below goal, not dispatched.';
}

/**
 * Build the id->bead and parent->children indexes every scope walk needs.
 *
 * A bead is a child iff its `parent` field is a non-empty id: `undefined`,
 * `null` and `''` all mean "no parent" and must never create a `Map` entry
 * keyed on an empty string (which would then look like a real parent id to
 * the BFS).
 *
 * @param {Array<object>} allBeads - the FULL, unfiltered project bead list
 * @returns {{ byId: Map<string, object>, childrenOf: Map<string, object[]> }}
 */
export function buildBeadGraph(allBeads) {
    const beads = allBeads || [];
    const byId = new Map();
    const childrenOf = new Map();
    for (const b of beads) {
        if (!b) continue;
        if (b.id !== undefined && b.id !== null) byId.set(b.id, b);
        if (b.parent !== undefined && b.parent !== null && b.parent !== '') {
            if (!childrenOf.has(b.parent)) childrenOf.set(b.parent, []);
            childrenOf.get(b.parent).push(b);
        }
    }
    return { byId, childrenOf };
}

/**
 * THE scope-discovery rule -- the single implementation both former call
 * sites (bdListScoped and classifyVerifySet) now share.
 *
 * Scope cannot be built on `bd list --parent`: that flag accepts exactly one
 * id per invocation (a comma-joined list is treated as one nonexistent id and
 * returns `[]`) and is single-level only -- direct children, never
 * grandchildren -- so a level-3+ descendant would be invisible to the
 * dispatch scope, not just the dashboard tree. Instead this is an IN-MEMORY
 * BFS over the full project bead list: build a parent->children map, then
 * walk outward from every target issue to find every descendant at any depth,
 * regardless of status. That subsumes the multi-target union case without a
 * separate code path.
 *
 * Every target issue's OWN id is seeded into the result UNCONDITIONALLY. The
 * BFS only ever adds descendants, so without the seed a childless leaf
 * target's scope would be empty and every query would short-circuit to `[]`.
 * The seed used to be conditional on the target having no children, on the
 * theory that a target WITH children is a pure grouping node whose own status
 * never matters -- that is false: a target with pre-existing children (a
 * verify-routed parent) can itself transition open->closed, and
 * status-counting queries need to see that transition. Excluding it silently
 * dropped such a parent's own closure from the stall-detection progress
 * score.
 *
 * A childful target is STILL excluded from dispatch (readyLeafBeads()) and
 * from the exit-gate open-at-goal counts, via a separate structural
 * "is this someone's .parent" check that is independent of scope membership
 * -- so seeding here does not let a still-open childful target masquerade as
 * done, nor block dispatch as if it were a leaf.
 *
 * @param {Array<object>} allBeads - the FULL, unfiltered project bead list
 * @param {string[]} targetIssues - the sprint's target issue root id(s)
 * @returns {{ byId: Map<string, object>, childrenOf: Map<string, object[]>, scopeIds: Set<string> }}
 */
export function discoverScope(allBeads, targetIssues) {
    const { byId, childrenOf } = buildBeadGraph(allBeads);
    const targets = targetIssues || [];

    const scopeIds = new Set();
    const frontier = [...targets];
    while (frontier.length > 0) {
        const id = frontier.shift();
        for (const child of (childrenOf.get(id) || [])) {
            if (!scopeIds.has(child.id)) {
                scopeIds.add(child.id);
                frontier.push(child.id);
            }
        }
    }
    for (const id of targets) scopeIds.add(id);

    return { byId, childrenOf, scopeIds };
}

/**
 * The bead label that marks a verification-only LEAF: a childless bead whose
 * acceptance needs live evidence from the integration-test runner (a real
 * deployed build), never more development. classifyVerifySet routes such a
 * leaf to verify, readyLeafBeads() never hands it to a doer, and a doer that
 * reports a bead as needing live evidence gets it applied (phases/develop.mjs).
 */
export const LIVE_EVIDENCE_LABEL = 'needs-live-evidence';

/**
 * Whether a bead row carries the live-evidence marker label.
 *
 * @param {object} bead - a bd list/show JSON row
 * @returns {boolean}
 */
export function hasLiveEvidenceMarker(bead) {
    return !!bead && Array.isArray(bead.labels) && bead.labels.includes(LIVE_EVIDENCE_LABEL);
}

/**
 * Classify beads whose every child is closed as ready for the `verify` route:
 * implementation-complete parents that must be excluded from
 * Plan/Develop/Review and verified against the live deployed product, never
 * administratively closed on child-closure alone -- see
 * docs/fleet-sprint-phase-routing-design.md for the design.
 *
 * Pure: derives the verify set fresh from `allBeads` on every call. There is
 * no persisted list -- callers re-invoke this at each classification point
 * (pre-sprint validation, cycle top, IntegTest dispatch) rather than caching,
 * so a crash-restart re-derives it for free and nothing can drift out of sync
 * with the beads DB.
 *
 * Eligibility (a bead qualifies iff ALL of):
 *   1. in scope: is itself one of `targetIssues`, or is a BFS descendant of
 *      one -- via discoverScope() above, the same rule bdListScoped uses.
 *   2. status is 'open' or 'in_progress' (not already closed/deferred).
 *   3. has at least one child. Childless beads are leaves -- they route
 *      through the normal Plan/Develop pipeline, never verify -- EXCEPT a
 *      leaf carrying LIVE_EVIDENCE_LABEL (a verification-only leaf): it is
 *      eligible when it has no open 'blocks' prerequisite on itself or any
 *      known ancestor, in or out of scope, and no open lower-order lane-mate
 *      of its own. Otherwise, record the reason it is ineligible. Eligible
 *      marked leaves are reported in `leafVerifyIds` too.
 *   4. EVERY child (any issue_type) has status 'closed', checked against the
 *      FULL unfiltered `allBeads` list, not a scope-filtered subset -- an
 *      out-of-scope open child must still block eligibility. Partial closure
 *      never qualifies. KEPT deliberately even when every open child is
 *      below the goal priority or unrelated: the integration-test runner
 *      files gap bugs under a verify target with no priority floor
 *      (buildIntegVerifyClause in phases/integ-test.mjs), so exempting
 *      below-goal children would let a parent with an open gap bug be
 *      verified again and break the gap-bug-routes-back-to-development
 *      path. The hold is made observable instead: a parent with at least one
 *      closed child and at least one open child gets an `ineligible` entry
 *      ({ kind: 'open-children', heldBy: [{ id, priority, status, inScope }],
 *      reason }) naming each open child and its priority, and
 *      belowGoalVerifyHolds() picks out the holds made only by below-goal or
 *      out-of-scope children for the Route log and the end-of-run summary.
 *   5. no unmet 'blocks' dependency: a parent whose blocker is still being
 *      implemented in this same run must not be verified against today's
 *      incomplete state.
 *
 * A marked leaf that gets a gap bug filed under it becomes a parent with an
 * open child, so rule 4 routes it back to development until that gap's work
 * closes; it then returns to verify as an all-children-closed parent.
 *
 * @param {Array<object>} allBeads - the FULL, unfiltered project bead list.
 * @param {string[]} targetIssues - the sprint's target issue root id(s).
 * @returns {{ verifyIds: string[], leafVerifyIds: string[], ineligible: Array<{id: string, reason: string, kind?: string, heldBy?: Array<object>}> }}
 */
export function classifyVerifySet(allBeads, targetIssues) {
    const { byId, childrenOf, scopeIds } = discoverScope(allBeads, targetIssues);

    const verifyIds = [];
    const leafVerifyIds = [];
    const ineligible = [];
    let scopeBeads = null;
    for (const id of scopeIds) {
        const bead = byId.get(id);
        if (!bead) continue;
        if (bead.status !== 'open' && bead.status !== 'in_progress') continue;

        const kids = childrenOf.get(id) || [];
        if (kids.length === 0) {
            // A plain leaf takes the normal pipeline; only a marked
            // verification-only leaf is a verify target.
            if (!hasLiveEvidenceMarker(bead)) continue;
            if (!scopeBeads) scopeBeads = [...scopeIds].map((s) => byId.get(s)).filter(Boolean);
            const { inScope, outOfScope } = unmetPrerequisites(bead, { scopeBeads, allBeads: byId });
            const unmet = new Set([...inScope, ...outOfScope]);
            for (const ancestor of knownAncestors(bead, byId)) {
                for (const pre of blocksPrereqIds(ancestor)) {
                    const prerequisite = byId.get(pre);
                    if (prerequisite && prerequisite.status !== 'closed') unmet.add(pre);
                }
            }
            if (unmet.size > 0) {
                ineligible.push({ id, reason: `unmet prerequisite(s): ${[...unmet].join(', ')}` });
                continue;
            }
            verifyIds.push(id);
            leafVerifyIds.push(id);
            continue;
        }

        const openKids = kids.filter((k) => k.status !== 'closed');
        if (openKids.length > 0) {
            // Partial closure never qualifies (rule 4). A parent with at
            // least one closed child is held out of verify by its open
            // children: record that hold, naming each holding child and its
            // priority, so Route and the end-of-run summary can say why the
            // parent was not verified instead of leaving it silently open.
            if (openKids.length < kids.length) {
                const heldBy = openKids.map((k) => ({
                    id: k.id,
                    priority: Number.isFinite(k.priority) ? k.priority : null,
                    status: k.status,
                    inScope: scopeIds.has(k.id),
                }));
                ineligible.push({
                    id,
                    kind: 'open-children',
                    heldBy,
                    reason: `open child(ren) hold verify: ${heldBy.map(formatHeldChild).join(', ')}`,
                });
            }
            continue;
        }

        const unmetBlockerIds = (bead.dependencies || [])
            .filter((d) => d.type === 'blocks')
            .map((d) => d.depends_on_id)
            .filter((depId) => {
                const dep = byId.get(depId);
                return dep && dep.status !== 'closed';
            });
        if (unmetBlockerIds.length > 0) {
            ineligible.push({ id, reason: `unmet blocker(s): ${unmetBlockerIds.join(', ')}` });
            continue;
        }

        verifyIds.push(id);
    }

    return { verifyIds, leafVerifyIds, ineligible };
}

function formatHeldChild(c) {
    return `${c.id} (${c.priority === null ? 'P?' : `P${c.priority}`})`;
}

/**
 * From classifyVerifySet's `ineligible` list, the parents held out of verify
 * ONLY by open children that are below the sprint goal priority or out of
 * scope. Such a hold never blocks the exit gate (a decomposed parent is not
 * counted in open-at-goal), so without naming it the run ends with the parent
 * silently left open and unverified. A child with no priority counts as at
 * goal, as partitionByGoal (verify-block.mjs) treats it; a parent with any
 * at-goal in-scope open child is ordinary unfinished work and is not listed.
 *
 * @param {Array<object>} ineligible - classifyVerifySet(...).ineligible
 * @param {string|number} goalMax - goalPriorityMax(goal) ('Pn') or n
 * @returns {Array<{id: string, heldBy: Array<{id: string, priority: number|null, inScope: boolean}>}>}
 */
export function belowGoalVerifyHolds(ineligible, goalMax) {
    const max = typeof goalMax === 'number' ? goalMax : Number(String(goalMax).replace(/^P/i, ''));
    if (!Number.isFinite(max)) {
        throw new TypeError(`belowGoalVerifyHolds: goalMax must be a 'Pn' priority token or a number; got ${JSON.stringify(goalMax)}`);
    }
    const holds = [];
    for (const entry of ineligible || []) {
        if (!entry || entry.kind !== 'open-children' || !Array.isArray(entry.heldBy) || entry.heldBy.length === 0) continue;
        const onlyBelowGoalOrOutOfScope = entry.heldBy.every((c) => !c.inScope || (c.priority !== null && c.priority > max));
        if (onlyBelowGoalOrOutOfScope) holds.push({ id: entry.id, heldBy: entry.heldBy });
    }
    return holds;
}

/**
 * One-line rendering of belowGoalVerifyHolds() output:
 * "<parent> (held by <child> (Pn)[, ...])[; ...]".
 *
 * @param {Array<{id: string, heldBy: Array<object>}>} holds
 * @returns {string}
 */
export function formatVerifyHolds(holds) {
    return (holds || []).map((h) => `${h.id} (held by ${h.heldBy.map((c) => `${formatHeldChild(c)}${c.inScope ? '' : ' out of scope'}`).join(', ')})`).join('; ');
}

/**
 * The per-sprint beads scope client: the shared full-DB snapshot, the two
 * invalidation choke points that keep it correct (wrapCommand/wrapPhase), and
 * the scoped query helper every caller reads beads through.
 *
 * The wrappers are returned rather than applied by the caller so the
 * invalidation contract documented at the top of this file is implemented
 * HERE, in one place, instead of being re-derived at each call site. runner.js
 * installs both before any other statement in runSprintCycle() uses `command`
 * or `phase`, so every direct call -- and every helper that receives
 * `command` via an options object -- transparently goes through them.
 *
 * `getBacklogMember` is a getter, not a value, because the orchestrator
 * member is resolved from the role->member mapping well after this client is
 * constructed (the snapshot must exist before the `command` wrapper does,
 * and the wrapper must exist before anything can resolve members). No fetch
 * can happen before that point, so the getter is always called on a resolved
 * value.
 *
 * @param {object} opts
 * @param {string[]} opts.targetIssues - the sprint's target issue root id(s)
 * @param {string|null} [opts.assignee] - `--assignee` narrowing for filtered queries
 * @param {(raw: string, label: string) => any} opts.parseBdJson - bd JSON parser (injected to avoid an import cycle back into runner.js)
 * @param {() => string} opts.getBacklogMember - resolves the member every read is dispatched to
 * @param {(line: string) => void} [opts.log] - where the parent-link guard writes its ERROR lines
 */
export function createBeadsScope(opts = {}) {
    const targetIssues = opts.targetIssues || [];
    const assignee = opts.assignee || null;
    const parseBdJson = opts.parseBdJson;
    const getBacklogMember = opts.getBacklogMember;
    if (typeof parseBdJson !== 'function') {
        throw new TypeError('createBeadsScope({ parseBdJson }): parseBdJson must be a function');
    }
    if (typeof getBacklogMember !== 'function') {
        throw new TypeError('createBeadsScope({ getBacklogMember }): getBacklogMember must be a function');
    }

    const log = typeof opts.log === 'function' ? opts.log : () => {};

    let allBeadsSnapshot = null; // { beads } -- cleared by invalidateAllBeadsCache()
    let allBeadsInFlight = null;
    let command = null; // installed by wrapCommand(); see fetchAllBeadsShared

    // STABLE PARENTHOOD (parent-link-guard.mjs): every in-scope
    // parent-child/blocks edge and scope id this run has seen, plus the
    // links a conflicted pull dropped on each clone (owed). Fed by every
    // fresh full-DB snapshot (fetchAllBeadsShared) and by the command
    // wrapper, which brackets every `bd dolt pull`. A backlog D-pull drops
    // the snapshot (clause (b) above), so the first beads read after every
    // D-pull is a fresh snapshot and restores what that pull owes.
    const parentLinks = createParentLinkLedger();
    // member -> count of `bd dolt pull`s started on that clone (and whether
    // one is in flight). A read is only noted as a baseline/agent-removal
    // read when no pull on that clone started or ran while it was taken: a
    // read that straddles a pull would compare pre-pull rows with the
    // post-pull baseline and mistake links the pull brought in for removals.
    const pullEpochs = new Map();
    const pullsInFlight = new Map();
    const pullEpochOf = (member) => pullEpochs.get(member) ?? 0;
    const readUnraced = (member, epoch) => pullEpochOf(member) === epoch && (pullsInFlight.get(member) ?? 0) === 0;

    /** Drop the shared snapshot. Cheap and idempotent. */
    function invalidateAllBeadsCache() { allBeadsSnapshot = null; }

    /** Whether a snapshot is currently cached -- diagnostics/tests only. */
    function hasCachedSnapshot() { return allBeadsSnapshot !== null; }

    /**
     * Wrap the raw `command()` seam so clause (b) of the invalidation
     * contract holds for every orchestrator-side command, and remember the
     * wrapped function as the one this module issues its own reads through
     * (so a scope read can never sneak past its own invalidation seam).
     *
     * `onCommand(trimmedCmd, opts)` is an optional post-command hook for
     * concerns that are NOT beads-snapshot related but need the same single
     * choke point (runner.js uses it for DoltSync's per-member sync.remote
     * memo invalidation). It runs after the invalidation decision, matching
     * the pre-extraction ordering.
     */
    function wrapCommand(rawCommand, wrapOpts = {}) {
        if (typeof rawCommand !== 'function') {
            throw new TypeError('beadsScope.wrapCommand(rawCommand): rawCommand must be a function');
        }
        const onCommand = typeof wrapOpts.onCommand === 'function' ? wrapOpts.onCommand : null;
        const wrapped = async (cmdStr, cmdOpts) => {
            // Classify on the LOGICAL command when the caller supplies it
            // (runDoltStep passes `logicalCommand` alongside its member-bound,
            // possibly env-prefixed wire string); otherwise on the wire
            // string, which isBeadsMutatingCommand also de-prefixes.
            const logical = cmdOpts && typeof cmdOpts.logicalCommand === 'string'
                ? cmdOpts.logicalCommand
                : cmdStr;
            const mutating = isBeadsMutatingCommand(logical);
            const pullMember = cmdOpts && cmdOpts.member_name;
            const anyPull = typeof logical === 'string' && BD_DOLT_PULL_RE.test(logicalBdCommand(logical));
            const isPull = anyPull && parentLinks.hasScope();
            if (anyPull) {
                pullEpochs.set(pullMember, pullEpochOf(pullMember) + 1);
                pullsInFlight.set(pullMember, (pullsInFlight.get(pullMember) ?? 0) + 1);
            }
            let result;
            let settled = false;
            let bracket = null;
            try {
                bracket = isPull ? await readLinksBeforePull(rawCommand, pullMember) : null;
                result = await rawCommand(cmdStr, cmdOpts);
                settled = true;
            } finally {
                if (anyPull) pullsInFlight.set(pullMember, (pullsInFlight.get(pullMember) ?? 1) - 1);
                // A pull that could not be bracketed (or threw) leaves no
                // trustworthy baseline: the clone's next read only sets one.
                if (isPull && (!bracket || !settled)) parentLinks.forgetRead(pullMember);
                // In a finally: a mutation that THROWS may still have changed
                // beads state on the member, so the snapshot is dropped either way.
                if (mutating) {
                    invalidateAllBeadsCache();
                    // A link change this run made (attempted) cancels any owed
                    // restore of that link.
                    parentLinks.noteRunEdgeChange(parseRunEdgeChange(logicalBdCommand(logical)));
                }
            }
            if (bracket && settled) await noteLinksAfterPull(rawCommand, pullMember, bracket, result);
            if (typeof cmdStr === 'string' && onCommand) {
                onCommand(logicalBdCommand(typeof logical === 'string' ? logical : cmdStr), cmdOpts);
            }
            return result;
        };
        command = wrapped;
        return wrapped;
    }

    /** Read one clone's rows for the link comparison (never through the wrapper: no invalidation, no recursion). */
    async function readCloneRows(rawCommand, member) {
        const res = await rawCommand(FULL_DB_BRIEF_FETCH_CMD, { member_name: member, silent: true, failSoft: true });
        if (res && typeof res === 'object' && res.ok === false) throw new Error(res.error || 'command failed');
        const rows = parseBdJson(res && typeof res === 'object' ? res.output : res, FULL_DB_BRIEF_FETCH_CMD);
        return Array.isArray(rows) ? rows : [];
    }

    /**
     * PULL BRACKET, first half (parent-link-guard.mjs, "WHAT IS RESTORED"):
     * the pulling clone's links immediately before its `bd dolt pull`.
     * Always a real read, even on the backlog clone: a cached snapshot can
     * predate an agent's edit on that clone in the same phase, which would
     * then look like a loss. A failed read leaves this pull unbracketed,
     * with a WARN: nothing it drops can be told apart from an agent's
     * removal.
     */
    async function readLinksBeforePull(rawCommand, member) {
        try {
            return { before: await readCloneRows(rawCommand, member) };
        } catch (err) {
            log(`WARN: could not read the beads links of member '${member}' before its beads pull (${(err && err.message) || err}); ` +
                'links that pull might drop cannot be told apart from deliberate removals, so none of them will be restored.');
            return null;
        }
    }

    /**
     * PULL BRACKET, second half: read the clone again and owe every in-scope
     * link present before and missing after that is not on the run-wide
     * agent-removal record (parent-link-guard.mjs). Every pull is compared:
     * the pinned bd reports a conflict only on stderr, which the command
     * seam does not return on success, so a clean pull cannot be told apart
     * from a lossy one -- the record is what keeps another clone's
     * deliberate removal from being restored. A pull that failed leaves no
     * trustworthy baseline. If the after-read fails, every link the clone
     * held before the pull is owed (the verify restores only those still
     * missing).
     */
    async function noteLinksAfterPull(rawCommand, member, bracket, result) {
        if (result && typeof result === 'object' && result.ok === false) {
            parentLinks.forgetRead(member);
            return;
        }
        let after = null;
        try {
            after = await readCloneRows(rawCommand, member);
        } catch (err) {
            log(`ERROR: could not read the beads links of member '${member}' after its beads pull (${(err && err.message) || err}); ` +
                'every link it held before the pull is owed and is verified before its next beads push.');
        }
        const lost = parentLinks.notePull(member, bracket.before, after);
        for (const edge of lost) {
            log(`WARN: a beads pull on member '${member}' dropped the ${describeEdge(edge)}, which no clone removed on purpose; ` +
                `it is restored before that clone's next beads push${member === getBacklogMember() ? ' and on the next beads read' : ''}.`);
        }
    }

    /** Note one read of `member`'s clone in the ledger, logging every link newly put on the agent-removal record. */
    function noteCloneRead(member, rows) {
        for (const edge of parentLinks.noteRead(member, rows)) {
            log(`[beads-links] member '${member}' removed the ${describeEdge(edge)} on purpose; it is not restored by any clone's pull for the rest of this run.`);
        }
    }

    /**
     * BASELINE BEFORE AN AGENT EDITS (parent-link-guard.mjs): the dispatch
     * bracket calls this right before a beads-pushing agent runs. When the
     * member's clone has no link baseline yet -- its pre-dispatch pull was
     * skipped, or could not be bracketed -- it reads the clone now, so a
     * link the agent removes is recorded at its push instead of being
     * mistaken for a pull loss on another clone. A clone that already has a
     * baseline issues no command. Never throws: a failed read only WARNs.
     *
     * @param {string} member
     * @returns {Promise<{ read: boolean }>}
     */
    async function ensureLinkBaseline(member) {
        if (!parentLinks.hasScope() || !command || parentLinks.hasBaseline(member)) return { read: false };
        const epoch = pullEpochOf(member);
        let rows;
        try {
            const beads = parseBdJson(await command(FULL_DB_BRIEF_FETCH_CMD, { member_name: member, silent: true }), FULL_DB_BRIEF_FETCH_CMD);
            rows = Array.isArray(beads) ? beads : [];
        } catch (err) {
            log(`WARN: could not read the beads links of member '${member}' before its dispatch (${(err && err.message) || err}); ` +
                'links the agent removes there are not recorded, so another clone may restore them after pulling its push.');
            return { read: false };
        }
        if (!readUnraced(member, epoch)) return { read: false };
        noteCloneRead(member, rows);
        return { read: true };
    }

    /**
     * Wrap the raw `phase()` seam so clause (a) of the invalidation contract
     * holds: a new step never inherits the previous step's snapshot.
     */
    function wrapPhase(rawPhase) {
        if (typeof rawPhase !== 'function') {
            throw new TypeError('beadsScope.wrapPhase(rawPhase): rawPhase must be a function');
        }
        return (title) => {
            invalidateAllBeadsCache();
            return rawPhase(title);
        };
    }

    /**
     * The one full-DB fetch. Serves from the snapshot whenever one is still
     * valid -- the snapshot survives across separate, non-overlapping calls
     * (see the invalidation contract at the top of this file for what drops
     * it) -- and otherwise coalesces concurrent callers onto a single
     * in-flight request.
     *
     * Coalescing matters beyond saving a round trip: the command text is
     * identical for every caller, and the bd-replay test shim matches
     * recorded responses FIFO per exact command string, so N indistinguishable
     * concurrent commands have no reliable replay order.
     *
     * `--all` because `bd list` excludes closed issues by default, which would
     * drop a closed node's parent link and orphan its whole subtree from
     * discovery; `--limit 0` because the default row cap could silently
     * truncate a larger scope.
     */
    async function fetchAllBeadsShared() {
        if (allBeadsSnapshot) return allBeadsSnapshot.beads;
        if (!command) {
            throw new Error('beadsScope.fetchAllBeadsShared(): wrapCommand() must be installed before any beads read');
        }
        if (!allBeadsInFlight) {
            const allLabel = FULL_DB_BRIEF_FETCH_CMD;
            const readMember = getBacklogMember();
            const epoch = pullEpochOf(readMember);
            allBeadsInFlight = command(allLabel, { member_name: readMember, silent: true })
                .then((raw) => parseBdJson(raw, allLabel))
                .then((beads) => restoreVanishedParentLinks(beads))
                .then((beads) => hydrateScopeText(beads))
                .then((beads) => {
                    parentLinks.observe(beads, scopeOf(beads).scopeIds);
                    // A fresh snapshot is a read of the backlog clone: it sets
                    // that clone's link baseline (the launch gate's pull runs
                    // before the scope is known, and the first planner's
                    // pre-dispatch pull is skipped, so no pull bracket sets one)
                    // and records links removed there since its previous read.
                    if (readUnraced(readMember, epoch)) noteCloneRead(readMember, Array.isArray(beads) ? beads : []);
                    allBeadsSnapshot = { beads };
                    return beads;
                })
                .finally(() => { allBeadsInFlight = null; });
        }
        return allBeadsInFlight;
    }

    /**
     * The full-DB fetch is `--brief` (no free text), so its size grows with
     * the row count, not with every description ever written; an unscoped
     * full-text dump outgrew execute_command's output cap on a large beads
     * database. Readers of IN-SCOPE rows still need the free text (dashboard
     * descriptions, file hints), so it is read back for the scope only, by
     * id, in chunks that keep each command line short, and merged onto the
     * brief rows. Structure (parent, status, labels, dependencies) always
     * comes from the brief snapshot, so one consistent view drives scope.
     */
    async function hydrateScopeText(beads) {
        // Snapshot row order (bd's own), not id order: ids are generated, so
        // sorting them would make the command text vary run to run.
        const { scopeIds } = scopeOf(beads);
        const ids = beads.filter((b) => b && scopeIds.has(b.id)).map((b) => String(b.id));
        if (ids.length === 0) return beads;
        const textById = new Map();
        for (let i = 0; i < ids.length; i += HYDRATE_ID_CHUNK) {
            const chunk = ids.slice(i, i + HYDRATE_ID_CHUNK);
            const label = scopeTextFetchCommand(chunk);
            const rows = parseBdJson(await command(label, { member_name: getBacklogMember(), silent: true }), label);
            for (const row of (Array.isArray(rows) ? rows : [])) {
                if (row && row.id !== undefined && row.id !== null) textById.set(String(row.id), row);
            }
            const missing = chunk.filter((id) => !textById.has(id));
            if (missing.length > 0) {
                const err = new BdScopeTextReadError(label, missing);
                log(err.message);
                throw err;
            }
        }
        return beads.map((b) => {
            const full = b && textById.get(String(b.id));
            if (!full) return b;
            const merged = { ...b };
            for (const field of BD_BRIEF_OMITTED_FIELDS) {
                if (full[field] !== undefined) merged[field] = full[field];
            }
            return merged;
        });
    }

    /**
     * The vanished-link check on a FRESH snapshot: every link a conflicted
     * pull on the backlog clone dropped (the pull bracket in wrapCommand,
     * see parent-link-guard.mjs) whose endpoints are still in the DB and that
     * is still missing is restored through the normal command path
     * (`bd update <child> --parent <parent>`, `bd dep add <blocked> <blocker>`)
     * with an ERROR line naming it. A recorded link that is missing for any
     * other reason -- an agent or this run removed or moved it -- is
     * forgotten, never restored. The returned snapshot carries the
     * restored links, so this phase's readers see the run's true structure
     * without a second full fetch. A failed restore is logged and THROWN
     * (ParentLinkRestoreError): continuing on a scope that lost its
     * children would dispatch a parent as a leaf and stall the run.
     * An edge with a DELETED endpoint (child or parent no longer in the DB)
     * is not a lost link: it is forgotten with a WARN naming it and why,
     * never restored. A child moved to another parent is simply followed,
     * unless the conflicted pull moved it (the link to its pre-pull parent is
     * owed): that revert is restored like a vanished edge.
     *
     * Invariant H5 (see parent-link-guard.mjs): a link a conflicted pull
     * dropped is never absent from what a beads push publishes -- this
     * read-side restore is one half; the other is verifyLinksBeforePush
     * below, run inside doltPushAfter.
     */
    async function restoreVanishedParentLinks(beads) {
        const backlogMember = getBacklogMember();
        const { vanished, dropped, vanishedBlocks, droppedBlocks } = parentLinks.reconcile(beads, backlogMember);
        for (const drop of dropped) log(formatDroppedEdgeLog(drop));
        for (const drop of droppedBlocks) log(formatDroppedBlocksLog(drop));
        if (vanished.length === 0 && vanishedBlocks.length === 0) return beads;
        const allVanished = [...vanished.map((e) => ({ kind: 'parent-child', ...e })), ...vanishedBlocks];
        const skippedBlocks = new Set();
        for (const edge of allVanished) {
            log(edge.kind === 'blocks' ? formatVanishedBlocksLog(edge) : formatVanishedEdgeLog(edge));
            const label = restoreCommandFor(edge);
            let failure = null;
            try {
                const res = await command(label, { member_name: getBacklogMember(), silent: true, failSoft: true });
                if (res && typeof res === 'object' && res.ok === false) failure = res.error || 'command failed';
            } catch (err) {
                failure = (err && err.message) || String(err);
            }
            if (failure && isCycleRefusal(edge, failure)) {
                log(formatCycleSkippedBlocksLog(edge, failure));
                parentLinks.forgetBlocksEdge(edge.blocked, edge.blocker);
                skippedBlocks.add(`${edge.blocked}\u0000${edge.blocker}`);
                continue;
            }
            if (failure) {
                const message = edge.kind === 'blocks'
                    ? formatLinkRestoreFailure([{ edge, reason: failure }], allVanished, 'The sprint would dispatch a bead before its prerequisite is done')
                    : formatRestoreFailure(edge, failure);
                log(message);
                throw new ParentLinkRestoreError(message, { edges: allVanished });
            }
        }
        parentLinks.settleOwed(backlogMember);
        const restoredParent = new Map(vanished.map((e) => [e.child, e.parent]));
        const restoredBlocks = new Map();
        for (const e of vanishedBlocks) {
            if (skippedBlocks.has(`${e.blocked}\u0000${e.blocker}`)) continue;
            if (!restoredBlocks.has(e.blocked)) restoredBlocks.set(e.blocked, []);
            restoredBlocks.get(e.blocked).push(e.blocker);
        }
        return beads.map((b) => {
            if (!b || (!restoredParent.has(b.id) && !restoredBlocks.has(b.id))) return b;
            const out = { ...b };
            if (restoredParent.has(b.id)) out.parent = restoredParent.get(b.id);
            if (restoredBlocks.has(b.id)) {
                const deps = Array.isArray(b.dependencies) ? [...b.dependencies] : [];
                for (const blocker of restoredBlocks.get(b.id)) {
                    deps.push({ issue_id: b.id, depends_on_id: blocker, type: 'blocks' });
                }
                out.dependencies = deps;
            }
            return out;
        });
    }

    /**
     * VERIFY BEFORE PUSH (invariant H5, see parent-link-guard.mjs): a link a
     * pull dropped, that no clone removed on purpose, is never absent from
     * what a beads push publishes.
     *
     * doltPushAfter (dolt-sync.mjs) calls this through its `verifyLinks`
     * option before EVERY push attempt of a member: after committing the
     * merged working set before the first push of a member whose earlier
     * pull merged remote changes, after every reconcile `bd dolt pull` inside
     * the push path (BEFORE the re-push), and otherwise as a plain read
     * before the push. It reads the PUSHING clone (`member`) and:
     *   1. notes the read in the ledger (noteRead): a link that clone lost
     *      since its previous read with no pull in between was removed on
     *      purpose there, and goes on the run-wide agent-removal record, so
     *      no other clone's pull comparison restores it once this push
     *      publishes the removal;
     *   2. restores every link that member OWES (dropped by a pull on that
     *      clone, per the pull bracket in wrapCommand, and not on the
     *      record) and is still missing, through the normal command path on
     *      that clone, and only then returns.
     * A link an agent removed -- before or after the pull, on this clone or
     * another one the engine reads -- is not owed and is left alone, so a
     * retarget, reversal or cycle-break published by the push stays as the
     * agent made it. Any restore that fails -- or, while the member owes a
     * link, a read that fails, since an unverified clone must not be
     * published -- throws ParentLinkRestoreError naming every owed edge and
     * the manual fix, and doltPushAfter then issues no push; the links stay
     * owed. A failed read with nothing owed only WARNs (the clone's next read
     * sets a new baseline) and the push goes ahead.
     *
     * Issues no command at all while no id is in the run's scope.
     *
     * @param {string} member - the clone that is about to push
     * @returns {Promise<{ checked: boolean, restored: object[] }>}
     */
    async function verifyLinksBeforePush(member) {
        if (!parentLinks.hasScope()) return { checked: false, restored: [] };
        if (!command) {
            throw new Error('beadsScope.verifyLinksBeforePush(): wrapCommand() must be installed before any beads read');
        }
        const owes = parentLinks.hasOwedLinks(member);
        let beads;
        try {
            beads = parseBdJson(await command(FULL_DB_BRIEF_FETCH_CMD, { member_name: member, silent: true }), FULL_DB_BRIEF_FETCH_CMD);
        } catch (err) {
            parentLinks.forgetRead(member);
            if (!owes) {
                log(`WARN: could not read the beads links of member '${member}' before its beads push (${(err && err.message) || err}); ` +
                    'links it removed on purpose since its last read are not recorded, so another clone may restore them after pulling this push.');
                return { checked: false, restored: [] };
            }
            const message = `ERROR: could not read the beads links of member '${member}' to verify them before a beads push: ` +
                `${(err && err.message) || err}. The push is aborted so a clone that may have lost links is never published; ` +
                'the next push of this member verifies again.';
            log(message);
            throw new ParentLinkRestoreError(message, { edges: [], cause: err });
        }
        const rows = Array.isArray(beads) ? beads : [];
        noteCloneRead(member, rows);
        if (!owes) return { checked: true, restored: [] };
        const vanished = parentLinks.findVanishedLinks(member, rows);
        if (vanished.length === 0) {
            parentLinks.settleOwed(member);
            return { checked: true, restored: [] };
        }
        const failures = [];
        const skipped = [];
        for (const edge of vanished) {
            log(`${edge.kind === 'blocks' ? formatVanishedBlocksLog(edge) : formatVanishedEdgeLog(edge)} (member '${member}', before its beads push)`);
            let failure = null;
            try {
                const res = await command(restoreCommandFor(edge), { member_name: member, silent: true, failSoft: true });
                if (res && typeof res === 'object' && res.ok === false) failure = res.error || 'command failed';
            } catch (err) {
                failure = (err && err.message) || String(err);
            }
            if (failure && isCycleRefusal(edge, failure)) {
                log(`${formatCycleSkippedBlocksLog(edge, failure)} (member '${member}', before its beads push)`);
                parentLinks.forgetBlocksEdge(edge.blocked, edge.blocker);
                skipped.push(edge);
                continue;
            }
            if (failure) failures.push({ edge, reason: failure });
        }
        if (failures.length > 0) {
            const message = formatLinkRestoreFailure(failures, vanished, `The beads push of member '${member}' is aborted so the loss is never published`);
            log(message);
            throw new ParentLinkRestoreError(message, { edges: vanished });
        }
        parentLinks.settleOwed(member);
        return { checked: true, restored: vanished.filter((e) => !skipped.includes(e)) };
    }

    /**
     * Scope of a snapshot: the BFS scope, widened by every id this run has
     * already seen in scope (a descendant once in scope stays in scope).
     */
    function scopeOf(allBeads) {
        const discovered = discoverScope(allBeads, targetIssues);
        const present = new Set();
        for (const b of (allBeads || [])) if (b && b.id !== undefined && b.id !== null) present.add(b.id);
        for (const id of parentLinks.knownScopeIds()) if (present.has(id)) discovered.scopeIds.add(id);
        return discovered;
    }

    /**
     * Scope-filtered `bd list`. With no extra args this is the pure in-memory
     * path (the already-fetched project-wide any-status dump filtered to
     * scope, no new command issued).
     *
     * With extra args it ALWAYS issues a real, fresh `bd list` -- the caller's
     * filter flags (--ready/--status/--type/--priority-max/etc) express
     * bd-side computed properties, readiness in particular, that a plain
     * in-memory filter over the snapshot cannot reliably replicate. That
     * freshness is also exactly why the three deliberate cache-bypass sites
     * documented at the top of this file call this with a filter instead of
     * reading fetchAllBeadsShared(). When an assignee is configured,
     * `--assignee` narrows that query to this sprint's claimed beads so two
     * sprints never select the same one.
     *
     * Note the asymmetry, which is deliberate: the SCOPE always comes from
     * the (possibly cached) snapshot, while the FILTER result is always
     * fresh. Scope membership is structural and changes only when beads are
     * created/reparented; status is what moves under the sprint's feet.
     */
    /**
     * The in-scope rows of an already-fetched full-DB snapshot (exactly what
     * bdListScoped('') returns for that snapshot), with no bd call -- for a
     * caller that holds a snapshot from earlier in the same cycle.
     * @param {Array<object>} allBeads
     */
    function scopedFromSnapshot(allBeads) {
        const beads = Array.isArray(allBeads) ? allBeads : [];
        const { scopeIds } = scopeOf(beads);
        if (scopeIds.size === 0) return [];
        return beads.filter((b) => b && scopeIds.has(b.id));
    }

    async function bdListScoped(restArgs) {
        const rest = restArgs ? restArgs.trim() : '';

        const allBeads = await fetchAllBeadsShared();
        const { scopeIds } = scopeOf(allBeads);

        if (scopeIds.size === 0) return [];

        if (!rest) {
            return allBeads.filter((b) => b && scopeIds.has(b.id));
        }

        let filterArgs = rest;
        if (assignee) {
            filterArgs = `${rest} --assignee ${assignee}`;
        }
        const filterLabel = `bd list ${filterArgs} --limit 0`;
        const filterRaw = await command(filterLabel, { member_name: getBacklogMember(), silent: true });
        return parseBdJson(filterRaw, filterLabel).filter((b) => b && scopeIds.has(b.id));
    }

    /**
     * The scope-member ids that are someone's `--parent` -- decomposed
     * grouping nodes, never leaf units of work. Built from children of ANY
     * status (a parent whose children all closed is still a parent), plus
     * every parent the run's link ledger still records: a link a beads merge
     * dropped keeps its parent a parent (and is restored), so it is never
     * seeded to a doer as a leaf. A parent whose children were all deleted or
     * moved to another parent is no longer one and is routed as a leaf.
     */
    async function decomposedParentIds() {
        const allAnyStatus = await bdListScoped('');
        const ids = new Set(allAnyStatus.filter((b) => b.parent).map((b) => b.parent));
        for (const id of parentLinks.knownParentIds()) ids.add(id);
        return ids;
    }

    /**
     * The scope-member ids that are childless verification-only leaves
     * (LIVE_EVIDENCE_LABEL), any status, read from the snapshot (whose rows
     * carry labels) rather than from a filtered query.
     */
    async function liveEvidenceLeafIds() {
        const [allAnyStatus, parentIds] = await Promise.all([bdListScoped(''), decomposedParentIds()]);
        return new Set(allAnyStatus.filter((b) => hasLiveEvidenceMarker(b) && !parentIds.has(b.id)).map((b) => b.id));
    }

    /**
     * This scope's ready beads minus any decomposed parent (see
     * decomposedParentIds above) and minus any verification-only leaf
     * (liveEvidenceLeafIds above): only the integration-test runner closes
     * one, so a doer never receives it. STRUCTURAL, not an issue_type check.
     */
    async function readyLeafBeads() {
        const [ready, parentIds, liveLeafIds] = await Promise.all([
            bdListScoped('--ready --json'),
            decomposedParentIds(),
            liveEvidenceLeafIds(),
        ]);
        return ready.filter((b) => !parentIds.has(b.id) && !liveLeafIds.has(b.id));
    }

    return {
        invalidateAllBeadsCache,
        hasCachedSnapshot,
        wrapCommand,
        wrapPhase,
        fetchAllBeadsShared,
        bdListScoped,
        scopedFromSnapshot,
        decomposedParentIds,
        liveEvidenceLeafIds,
        readyLeafBeads,
        verifyLinksBeforePush,
        ensureLinkBaseline,
        /** Every bead the run's link ledger records as a parent -- diagnostics/tests. */
        knownParentIds: () => parentLinks.knownParentIds(),
    };
}

/**
 * The ERROR line (and error message) when one or more vanished links could
 * not be restored: names EVERY vanished edge, which restores failed and why,
 * and the manual fix command for each failed one.
 */
function formatLinkRestoreFailure(failures, vanished, consequence) {
    const failed = failures.map(({ edge, reason }) => `${describeEdge(edge)} (${reason})`).join('; ');
    const all = vanished.map(describeEdge).join(', ');
    const fixes = failures.map(({ edge }) => `'${restoreCommandFor(edge)}'`).join(', ');
    return `ERROR: could not restore vanished beads link(s): ${failed}. Vanished links: ${all}. ${consequence}; ` +
        `stopping. Restore them by hand with ${fixes} and re-run the sprint.`;
}
