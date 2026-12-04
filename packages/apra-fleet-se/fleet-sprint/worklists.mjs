// Worklist tier policy, effort-budget packing and the pure streak-assignment
// validation helpers for fleet-sprint's Develop/Review loop
// (apra-fleet-3swo.3.5). Moved verbatim out of runner.js -- runner.js
// re-exports every symbol this region previously exported (selectStreaks was
// module-private and is imported, not re-exported, for its own in-runner call
// sites), so behaviour is unchanged either way. This is a move-only
// extraction: no logic, ordering or tier-homogeneity rule changed.
//
// normalizeTierToken and DEFAULT_CONTEXT_CEILING stay in runner.js (out of
// this bead's scope -- normalizeTierToken is part of the newTask validation
// cluster, DEFAULT_CONTEXT_CEILING is shared with createRoundSessionRegistry's
// round-resume tracking) and are imported back here; the resulting runner.js
// <-> worklists.mjs cycle is safe because every use is inside a function
// body, never at module-evaluation time.
import { normalizeTierToken, DEFAULT_CONTEXT_CEILING } from './runner.js';
import { containerIdsOf, lowerOrderLaneMates } from './beads-scope.mjs';

/**
 * Validates a streak-assignment agent() result against the set of currently
 * ready bead objects and returns the resolved streaks (arrays of the original
 * bead objects, not just ids). Falls back to one-bead-per-streak -- which is
 * correct by construction -- whenever the candidate does not cover every ready
 * bead id EXACTLY once, so a malformed result can never drop or duplicate a
 * bead's assignment.
 *
 * Pure: no I/O, no agent() calls.
 * @param {{streaks: string[][]}|null|undefined} candidate
 * @param {Array<{id: string}>} currentReady
 * @returns {{ streaks: Array<Array<{id: string}>>, usedFallback: boolean, reason: string|null }}
 */
export function selectStreaks(candidate, currentReady) {
    const fallback = () => ({
        streaks: currentReady.map((b) => [b]),
        usedFallback: true,
    });

    if (!candidate || !Array.isArray(candidate.streaks)) {
        return { ...fallback(), reason: 'no candidate or candidate.streaks was not an array' };
    }

    const byId = new Map(currentReady.map((b) => [b.id, b]));
    const readyIds = currentReady.map((b) => b.id);
    const seen = new Set();
    const resolvedStreaks = [];

    for (const streakIds of candidate.streaks) {
        if (!Array.isArray(streakIds) || streakIds.length === 0) {
            return { ...fallback(), reason: 'a streak entry was not a non-empty array' };
        }
        const resolvedStreak = [];
        for (const id of streakIds) {
            if (!byId.has(id)) {
                return { ...fallback(), reason: `streak referenced unknown/non-ready bead id '${id}'` };
            }
            if (seen.has(id)) {
                return { ...fallback(), reason: `bead id '${id}' appeared in more than one streak` };
            }
            seen.add(id);
            resolvedStreak.push(byId.get(id));
        }
        resolvedStreaks.push(resolvedStreak);
    }

    if (seen.size !== readyIds.length) {
        return { ...fallback(), reason: `candidate covered ${seen.size} of ${readyIds.length} ready bead id(s)` };
    }

    return { streaks: resolvedStreaks, usedFallback: false, reason: null };
}

/**
 * Deterministic streak grouping from planner-emitted lane metadata (`streak` /
 * `streakOrder`, recorded by planner.md through the same beads `--metadata`
 * channel as `model`), intersected with the CURRENT ready set. When every ready
 * bead is laned the grouping is fully determined by the plan and no agent()
 * call is needed.
 *
 * Contract (mirrors selectStreaks' return shape, so the two are interchangeable
 * at the call site):
 * - Returns `null` when ANY ready bead is missing a non-empty
 *   `metadata.streak`. A partly-laned plan counts as "no lane metadata" so the
 *   caller falls back to the LLM assignment path; a plan must never be grouped
 *   by a mix of the two mechanisms.
 * - Otherwise returns `{ streaks, reason: null }`, arrays of the ORIGINAL bead
 *   objects grouped by `streak` id.
 *
 * Ordering is total and stable: within a lane by numeric `streakOrder`
 * ascending (missing/non-numeric last), then `title`, then `id`; lanes by their
 * minimum `streakOrder`, then `streak` id. Members of a ready set are mutually
 * unblocked over `blocks` edges (such an edge keeps the blocked side out of
 * the set), and lane order is enforced before this point by
 * holdBackByLaneOrder(): a bead whose lower-order lane-mate is open and not
 * in the same ready set never reaches here. So `streakOrder` alone cannot
 * violate a prerequisite and the title/id tiebreak only separates
 * otherwise-equal peers.
 *
 * Pure: no I/O, no agent() calls.
 * @param {Array<{id: string, title?: string, metadata?: {streak?: string, streakOrder?: number|string}}>} currentReady
 * @returns {{ streaks: Array<Array<object>>, reason: null } | null}
 */
export function groupStreaksFromLaneMetadata(currentReady) {
    if (!Array.isArray(currentReady) || currentReady.length === 0) {
        return null;
    }
    // A single un-laned bead disqualifies the whole deterministic path.
    for (const b of currentReady) {
        const streakId = b && b.metadata && b.metadata.streak;
        if (typeof streakId !== 'string' || streakId.trim() === '') {
            return null;
        }
    }

    const orderOf = (b) => {
        const raw = b.metadata.streakOrder;
        const n = typeof raw === 'number' ? raw : Number.parseInt(raw, 10);
        return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
    };
    const withinLane = (a, b) =>
        orderOf(a) - orderOf(b)
        || String(a.title || '').localeCompare(String(b.title || ''))
        || String(a.id).localeCompare(String(b.id));

    const lanes = new Map();
    for (const b of currentReady) {
        const streakId = b.metadata.streak;
        if (!lanes.has(streakId)) lanes.set(streakId, []);
        lanes.get(streakId).push(b);
    }

    const laneEntries = [...lanes.entries()].map(([streakId, beads]) => {
        const sorted = beads.slice().sort(withinLane);
        const minOrder = Math.min(...sorted.map(orderOf));
        return { streakId, sorted, minOrder };
    });
    laneEntries.sort((x, y) =>
        x.minOrder - y.minOrder
        || String(x.streakId).localeCompare(String(y.streakId)));

    return { streaks: laneEntries.map((e) => e.sorted), reason: null };
}

/**
 * Lane order is a prerequisite: a laned ready bead is dispatchable only when
 * every lane-mate with a LOWER `streakOrder` is closed or is itself in the
 * dispatchable set (it then runs ahead of it in the same streak, since
 * groupStreaksFromLaneMetadata puts one lane into one streak in order).
 * Holding one bead can hold its successors, so this runs to a fixpoint. Beads
 * without a finite `streakOrder` take no part.
 *
 * Pure: no I/O.
 * @param {Array<object>} ready this round's candidate beads, after every other exclusion
 * @param {Array<object>} scopeBeads every in-scope bead, any status
 * @returns {{ dispatchable: object[], held: Array<{ id: string, on: string[] }> }}
 */
export function holdBackByLaneOrder(ready, scopeBeads) {
    const list = Array.isArray(ready) ? ready : [];
    const kept = new Set(list.map((b) => String(b.id)));
    const byId = new Map();
    for (const b of [...(Array.isArray(scopeBeads) ? scopeBeads : []), ...list]) {
        if (b && b.id !== undefined && b.id !== null && !byId.has(String(b.id))) byId.set(String(b.id), b);
    }
    // A container (the parent of another in-scope bead) never holds a bead:
    // it can only close after its children (lowerOrderLaneMates).
    const containerIds = containerIdsOf(byId);
    const lowerOpenMates = (bead) => lowerOrderLaneMates(bead, byId, { containerIds });
    const heldOn = new Map();
    let changed = true;
    while (changed) {
        changed = false;
        for (const b of list) {
            const id = String(b.id);
            if (!kept.has(id)) continue;
            const missing = lowerOpenMates(b).filter((m) => !kept.has(m));
            if (missing.length > 0) {
                kept.delete(id);
                heldOn.set(id, missing.sort());
                changed = true;
            }
        }
    }
    return {
        dispatchable: list.filter((b) => kept.has(String(b.id))),
        held: [...heldOn.entries()].map(([id, on]) => ({ id, on })),
    };
}

export const SIZE_POINTS = Object.freeze({ S: 1, M: 2, L: 4 });
export const MODEL_WEIGHT = Object.freeze({ cheap: 1, standard: 10, premium: 20 });
export const DEFAULT_EFFORT_THRESHOLD = 200;

/**
 * Effort formula shared with planner.md: `effort = (sum of per-task size
 * points) x (max model weight across the lane)`. planner.md documents the
 * same formula as design-time math the planner applies when authoring lane
 * metadata; this is the executable reference the runtime effort budget and
 * the unit tests use.
 * @param {Array<{size: 'S'|'M'|'L', model: 'cheap'|'standard'|'premium'}>} tasks
 * @returns {number}
 */
export function computeLaneEffort(tasks) {
    const sizeSum = tasks.reduce((acc, t) => acc + (SIZE_POINTS[t.size] || 0), 0);
    const maxWeight = tasks.reduce((acc, t) => Math.max(acc, MODEL_WEIGHT[t.model] || 0), 0);
    return sizeSum * maxWeight;
}

// ---------------------------------------------------------------------------
// Multi-streak assignment per doer (ordered worklists)
// ---------------------------------------------------------------------------
//
// When a develop round has more ready streaks than doers, these functions pack
// them into PER-DOER ORDERED WORKLISTS so one doer can work several streaks
// back to back -- resuming its own session between them (mode ii, default) or
// carrying the whole worklist in a single batched dispatch (mode i,
// config-gated) -- instead of re-paying the fixed dispatch overhead per streak.
//
// The assignment/ordering decision is deterministic and makes no LLM call.

// Tier-grouping key for a streak with no model metadata at all. Such a streak
// gets its own group rather than being folded into a real tier, which would
// either under-run required work or silently upgrade cheap work.
const UNSPECIFIED_TIER_KEY = 'unspecified';

/**
 * A streak's REQUIRED model tier: the maximum (most-capable) tier across its
 * member beads' `metadata.model`, per planner.md's "max model weight in the
 * lane" formula. A streak must never execute on a tier below this. Beads whose
 * model metadata is missing or is not one of the three tier names contribute
 * nothing; a streak where no bead names a tier returns `null`, and the
 * dispatch runs untiered.
 * @param {Array<{metadata?: {model?: unknown}}>} streak
 * @returns {'cheap'|'standard'|'premium'|null}
 */
export function streakRequiredTier(streak) {
    let best = null;
    for (const bead of streak || []) {
        const tier = normalizeTierToken(bead && bead.metadata && bead.metadata.model);
        if (typeof tier === 'string' && MODEL_WEIGHT[tier] && (!best || MODEL_WEIGHT[tier] > MODEL_WEIGHT[best])) {
            best = tier;
        }
    }
    return best;
}

// ---------------------------------------------------------------------------
// Single-tier lanes (tier policies balanced/economy; tier-policy.mjs)
// ---------------------------------------------------------------------------
//
// Under a tier policy other than quality, a doer dispatch runs at ONE tier:
// the tier of its lane's implementation beads. A lane whose ready beads
// declare different tiers is a planning slip; the engine splits it into
// consecutive single-tier segments, run strictly in lane order across rounds
// (splitLanesByTier), instead of rounding the whole lane up to its most
// expensive bead (quality keeps that older behaviour, see develop.mjs).
//
// ANCHORS AND RIDERS. A lane's anchors are its tiered beads whose title does
// not start with "[test]" (the implementation beads). Every other bead -- a
// [test] bead, or a bead with no tier at all -- RIDES: it joins the sub-lane
// of the nearest anchor that precedes it in lane order (or, when none
// precedes it, the first anchor of the lane), so it never raises, lowers or
// splits the lane's tier. A lane with no implementation bead anchors on its
// tiered [test] beads instead; a lane with no tiered bead at all is left as is.

const TEST_TITLE_RE = /^\s*\[test\]/i;

/** Whether a bead is a [test] bead (its title starts with "[test]"). */
export function isTestBead(bead) {
    return TEST_TITLE_RE.test(String((bead && bead.title) || ''));
}

/** Default tierOf: the bead's declared metadata.model, normalized; null when it names no tier. */
function declaredTier(bead) {
    const tier = normalizeTierToken(bead && bead.metadata && bead.metadata.model);
    return typeof tier === 'string' && MODEL_WEIGHT[tier] ? tier : null;
}

function laneAnchors(streak, tierOf, pinned) {
    const tiered = (streak || []).filter((b) => tierOf(b));
    const impl = tiered.filter((b) => !isTestBead(b) || (pinned && pinned(b)));
    return impl.length > 0 ? impl : tiered;
}

/**
 * The single tier a lane dispatches at under a single-tier policy: the tier
 * of its anchors (see above). After splitLanesByTier every anchor of a lane
 * shares one tier; null when no bead of the lane names a tier.
 * @param {Array<object>} streak
 * @param {(bead: object) => string|null} [tierOf]
 * @param {((bead: object) => boolean)|null} [pinned] beads that anchor even
 *   when they are [test] beads (an escalated bead runs at its own tier)
 * @returns {'cheap'|'standard'|'premium'|null}
 */
export function laneTier(streak, tierOf = declaredTier, pinned = null) {
    const anchors = laneAnchors(streak, tierOf, pinned);
    return anchors.length > 0 ? tierOf(anchors[0]) : null;
}

/**
 * Splits every lane whose anchors declare different tiers into CONSECUTIVE
 * single-tier segments, cut only at tier boundaries in lane (streakOrder)
 * order -- never regrouped by tier. Riders join the segment of the anchor
 * preceding them (see above). Lane [A std, B prem, C std, T test] becomes
 * the segments [A] [B] [C, T].
 *
 * The segments of one lane must run strictly in order, as one doer session
 * would run the lane: a later segment never runs before or beside an earlier
 * one, and never after an earlier one left a bead open. So only the HEAD
 * segment of a split lane runs this round; the rest of the lane is held
 * (`held`) and re-forms from the still-ready beads next round, where its next
 * segment is the head. A split can never cross a `blocks` edge: every bead of
 * a ready lane is ready, so none blocks another, and the segments run in lane
 * order anyway -- which is why no lane is ever rounded up to one tier.
 *
 * Pure: no I/O.
 * @param {Array<Array<object>>} streaks ordered lanes (arrays of bead objects)
 * @param {{ tierOf?: (bead: object) => string|null, pinned?: (bead: object) => boolean }} [opts]
 *   pinned: beads that anchor even when they are [test] beads
 * @returns {{ streaks: Array<Array<object>>, held: Array<Array<object>>,
 *   splits: Array<{ lane: string, segments: Array<{ tier: string, ids: string[] }>, heldIds: string[] }> }}
 *   streaks: what runs this round (unsplit lanes, and each split lane's head
 *   segment, in the input lane order); held: the held tail of each split lane
 */
export function splitLanesByTier(streaks, opts = {}) {
    const tierOf = typeof opts.tierOf === 'function' ? opts.tierOf : declaredTier;
    const pinned = typeof opts.pinned === 'function' ? opts.pinned : null;
    const out = [];
    const held = [];
    const splits = [];
    for (const streak of Array.isArray(streaks) ? streaks : []) {
        const anchors = new Set(laneAnchors(streak, tierOf, pinned));
        const anchorTiers = new Set([...anchors].map((b) => tierOf(b)));
        if (anchorTiers.size <= 1) {
            out.push(streak);
            continue;
        }
        const firstAnchorTier = tierOf(streak.find((b) => anchors.has(b)));
        const segments = [];
        let current = null;
        for (const bead of streak) {
            if (anchors.has(bead)) current = tierOf(bead);
            const tier = current || firstAnchorTier;
            const last = segments[segments.length - 1];
            if (last && last.tier === tier) last.beads.push(bead);
            else segments.push({ tier, beads: [bead] });
        }
        out.push(segments[0].beads);
        const tail = segments.slice(1).flatMap((seg) => seg.beads);
        held.push(tail);
        const first = streak[0];
        const laneId = first && first.metadata && typeof first.metadata.streak === 'string' && first.metadata.streak.trim()
            ? first.metadata.streak
            : `[${streak.map((b) => b.id).join(', ')}]`;
        splits.push({
            lane: laneId,
            segments: segments.map((seg) => ({ tier: seg.tier, ids: seg.beads.map((b) => String(b.id)) })),
            heldIds: tail.map((b) => String(b.id)),
        });
    }
    return { streaks: out, held, splits };
}

/** The one log line for a lane splitLanesByTier split (event tier.split). */
export function formatLaneSplitLog(split) {
    const [head, ...rest] = split.segments;
    return `[tier-lanes] tier.split: lane '${split.lane}' mixes tiers -- split in lane order into single-tier segments ` +
        split.segments.map((t) => `${t.tier} [${t.ids.join(', ')}]`).join(' -> ') +
        `; this round runs only the first segment, ${head.tier} [${head.ids.join(', ')}]` +
        (rest.length > 0 ? `, and holds [${split.heldIds.join(', ')}] for a later round so the lane keeps its order` : '') +
        ' (the plan should have been single-tier per lane).';
}

/**
 * A streak's priority: the MINIMUM (i.e. most urgent) numeric priority among
 * its member beads (bd's `priority` field, where 0 = P0). Beads without a
 * numeric priority contribute nothing; a streak with none at all returns
 * POSITIVE_INFINITY so it sorts after every priority-carrying streak and falls
 * through to the deterministic tie-break.
 * @param {Array<{priority?: unknown}>} streak
 * @returns {number}
 */
export function streakMinPriority(streak) {
    let min = Number.POSITIVE_INFINITY;
    for (const bead of streak || []) {
        const p = bead ? bead.priority : undefined;
        if (typeof p === 'number' && Number.isFinite(p) && p < min) {
            min = p;
        }
    }
    return min;
}

/**
 * A streak's effort-point total, computed with the shared planner.md formula
 * (computeLaneEffort: sum of size points x max model weight). planner.md
 * mandates `size` alongside `model`/`streak`/`streakOrder`, but the defaults
 * below still cover beads created outside a planner pass (e.g. reviewer
 * `newTasks`, `[integ]` bugs, adopted carry-over beads): a bead without a
 * usable `metadata.size` (S/M/L) defaults to 'M', the middle of the scale,
 * and a bead without a tier-shaped model defaults to 'standard' for the
 * WEIGHT term only. The defaults feed budget arithmetic and never affect
 * which model a dispatch runs on -- streakRequiredTier decides that.
 * @param {Array<{metadata?: {size?: unknown, model?: unknown}}>} streak
 * @returns {number}
 */
export function streakEffortPoints(streak) {
    const tasks = (streak || []).map((bead) => {
        const rawSize = bead && bead.metadata ? bead.metadata.size : undefined;
        const size = typeof rawSize === 'string' && SIZE_POINTS[rawSize.trim().toUpperCase()]
            ? rawSize.trim().toUpperCase()
            : 'M';
        const tier = normalizeTierToken(bead && bead.metadata && bead.metadata.model);
        const model = typeof tier === 'string' && MODEL_WEIGHT[tier] ? tier : 'standard';
        return { size, model };
    });
    return computeLaneEffort(tasks);
}

/**
 * The ids a bead declares a `blocks`-type dependency on, i.e. beads that must
 * finish BEFORE it. Accepts either shape a dependency entry can take: a full
 * object carrying `dependency_type` (as `bd show --json` emits) or a plain id
 * string. Entries of any other dependency type are not ordering constraints
 * and are ignored.
 * @param {{dependencies?: Array<string|{id?: string, depends_on_id?: string, dependency_type?: string}>}} bead
 * @returns {string[]}
 */
export function beadBlocksDependencyIds(bead) {
    const out = [];
    const deps = bead && Array.isArray(bead.dependencies) ? bead.dependencies : [];
    for (const dep of deps) {
        if (typeof dep === 'string' && dep) {
            out.push(dep);
        } else if (dep && typeof dep === 'object') {
            if (dep.dependency_type && dep.dependency_type !== 'blocks') continue;
            const id = dep.depends_on_id || dep.id;
            if (typeof id === 'string' && id) out.push(id);
        }
    }
    return out;
}

/**
 * The tier policy for this round's worklist assignment, and the single place
 * the "provider supports model-switch-on-resume" capability check is made.
 * Mode (i) BATCH is one dispatch and therefore one model, so it ALWAYS
 * requires a tier-homogeneous worklist; a mixed batch is rejected at
 * assignment time rather than resolved by running everything at max tier. Mode
 * (ii) RESUMED SEQUENCE may carry mixed tiers only when the provider can
 * change model on a resumed session, signalled by `resumeModelSwitch`, whose
 * default of false is the safe fallback to tier-homogeneous grouping.
 *
 * PRODUCTIZE-OR-PRUNE AUDIT (apra-fleet-3swo.7.13): `doer_worklist_mode`
 * 'batch' and `resume_model_switch` (the two sprint-args.mjs keys this
 * function consumes) have no CLI flag and no caller in this repo, but both
 * were audited and PRODUCTIZED -- see sprint-args.mjs's KNOWN_ARG_KEYS
 * comments and docs/fleet-sprint-cli-contract.md's "Dormant argument audit"
 * for the caller-search evidence and the tests that exercise each end-to-end.
 * @param {{ mode: 'resume'|'batch', resumeModelSwitch?: boolean }} opts
 * @returns {{ tierHomogeneous: boolean }}
 */
export function resolveWorklistTierPolicy({ mode, resumeModelSwitch = false }) {
    if (mode === 'batch') return { tierHomogeneous: true };
    return { tierHomogeneous: !resumeModelSwitch };
}

/**
 * Whether the last dispatch's reported usage leaves enough context headroom to
 * RESUME that session for the next streak. Mirrors createRoundSessionRegistry's
 * near-ceiling rule: admission fails when the reported total_tokens is at or
 * above `ceilingFraction` of `contextCeiling`. Unknown usage admits, the same
 * stance the registry takes. On refusal the caller must fall back to a FRESH
 * session carrying the FULL prompt -- never a delta prompt into a fresh
 * session, since a delta only makes sense against a resumed session id.
 * @param {{total_tokens?: number}|null|undefined} usage
 * @param {{ contextCeiling?: number, ceilingFraction?: number }} [opts]
 * @returns {boolean}
 */
export function hasContextHeadroomForResume(usage, opts = {}) {
    const contextCeiling = typeof opts.contextCeiling === 'number' && opts.contextCeiling > 0
        ? opts.contextCeiling
        : DEFAULT_CONTEXT_CEILING;
    const ceilingFraction = typeof opts.ceilingFraction === 'number' && opts.ceilingFraction > 0
        ? opts.ceilingFraction
        : 0.9;
    const totalTokens = usage && typeof usage.total_tokens === 'number' ? usage.total_tokens : null;
    if (totalTokens === null) return true;
    return totalTokens < contextCeiling * ceilingFraction;
}

/**
 * Packs this round's streaks (as produced by groupStreaksFromLaneMetadata or
 * selectStreaks) into per-doer ORDERED worklists.
 *
 * Pass-through: when `streaks.length <= doerCount` there is nothing to pack --
 * every doer gets exactly one streak in the exact input order, with no
 * re-sorting, no budget, and no tier logic.
 *
 * Packing path (`streaks.length > doerCount`) orders streaks by, in strict
 * precedence:
 *  1. `blocks`-edge constraints between streaks, which are HARD: a streak
 *     depending on beads in another streak of this round is placed in the SAME
 *     worklist AFTER that streak, co-location being the only arrangement that
 *     guarantees order under the global FIFO dispatch gate, or overflows if
 *     that is impossible. A streak whose in-round dependency overflowed
 *     overflows too. Lane formation normally prevents such edges between ready
 *     streaks, but one that exists is never violated.
 *  2. Priority: among streaks with no dependency relationship,
 *     streakMinPriority ascending, so a P3 streak never occupies a doer ahead
 *     of an equally-ready P0 streak.
 *  3. Input index, which is itself already a deterministic order (lane
 *     minOrder, then streakId/title/id on the lane-metadata path), so the
 *     tie-break adds no nondeterminism.
 *
 * Grouping rules:
 *  - TIER-OUTLIER ISOLATION: streaks are PARTITIONED BY TIER FIRST, before any
 *    priority/effort-budget packing, and each partition packs independently
 *    into its own slot(s). A minority-tier outlier is never folded into a
 *    majority-tier worklist just because effort-budget headroom allows it,
 *    which is what keeps tier homogeneity from silently escalating cheaper
 *    work to a costlier tier. Slots round-robin over the doer pool at the
 *    dispatch site, so under a homogeneous tier policy more partitions than
 *    doers still dispatch this round, each as its own tier-pure worklist on a
 *    shared doer; a mixed worklist is never built. When mixed tiers are
 *    allowed, whole partitions merge into at most doerCount worklists, each
 *    appended as its own CONTIGUOUS run, never interleaved with another tier's
 *    streaks.
 *  - Effort budget (opts.effortBudget, default DEFAULT_EFFORT_THRESHOLD, in
 *    the planner.md effort points): a streak joins a non-empty worklist only
 *    if the running total stays within budget, otherwise it queues to the next
 *    round via `overflow`. An EMPTY worklist always accepts, so a single
 *    over-budget streak still dispatches rather than starving forever.
 *
 * TIER ELIGIBILITY (opts.eligibility, tier-eligibility.mjs): when some doer
 * does not serve every tier, streaks are grouped by their EFFECTIVE tier
 * (eligibility.streakTier: the tier the dispatch will run at, after
 * tierFallback) and each group packs, with the rules above, ONLY onto the
 * doers that serve that tier -- never onto another doer because it is idle.
 * `doerOf[i]` names the doer index worklist i runs on. A streak whose
 * in-round `blocks` dependency sits in another tier group overflows to the
 * next round (the groups run on different doers, so order across them is not
 * guaranteed). A doer holds at most ONE worklist per round, across tier
 * groups (worklists run in parallel): groups claim free eligible doers most
 * urgent first (lowest priority number, then fewest eligible doers); a group
 * with no free eligible doer left waits whole for the next round, so tiers
 * stay homogeneous and in-round dependency order holds (a cross-group
 * dependent already overflowed above). Without opts.eligibility the doer of
 * worklist i is i % doerCount, exactly as before.
 *
 * @param {Array<Array<object>>} streaks - arrays of ORIGINAL bead objects
 * @param {number} doerCount
 * @param {{ effortBudget?: number, tierHomogeneous?: boolean,
 *   streakTier?: (streak: Array<object>) => string|null,
 *   eligibility?: { doerServed: Array<string[]>, streakTier: (streak: Array<object>) => string } }} [opts]
 * @returns {{
 *   worklists: Array<Array<Array<object>>>,  // ordered streak lists
 *   doerOf: number[],                         // doerOf[i] = doer index worklist i runs on
 *   overflow: Array<Array<object>>,          // streaks queued to the next round
 *   packed: boolean,                          // false = pass-through (no packing needed)
 * }}
 */
export function assignDoerWorklists(streaks, doerCount, opts = {}) {
    if (!Array.isArray(streaks) || streaks.length === 0
        || !Number.isInteger(doerCount) || doerCount < 1) {
        return { worklists: [], doerOf: [], overflow: [], packed: false };
    }
    if (opts.eligibility) return assignByEligibility(streaks, doerCount, opts);
    const packing = packDoerWorklists(streaks, doerCount, opts);
    return { ...packing, doerOf: packing.worklists.map((_, i) => i % doerCount) };
}

function assignByEligibility(streaks, doerCount, opts) {
    const { doerServed, streakTier } = opts.eligibility;
    const { eligibility: _drop, ...packOpts } = opts;
    const tierOfStreak = streaks.map((s) => streakTier(s));
    const groupOfBead = new Map();
    streaks.forEach((s, i) => { for (const b of s) groupOfBead.set(String(b && b.id), i); });
    // Cross-group in-round dependencies overflow, to a fixpoint (a dependent of
    // an overflowed streak overflows too).
    const overflowed = new Set();
    let changed = true;
    while (changed) {
        changed = false;
        streaks.forEach((s, i) => {
            if (overflowed.has(i)) return;
            for (const b of s) {
                for (const dep of beadBlocksDependencyIds(b)) {
                    const j = groupOfBead.get(String(dep));
                    if (j === undefined || j === i) continue;
                    if (overflowed.has(j) || tierOfStreak[j] !== tierOfStreak[i]) {
                        overflowed.add(i);
                        changed = true;
                        return;
                    }
                }
            }
        });
    }
    const groups = new Map();
    streaks.forEach((s, i) => {
        if (overflowed.has(i)) return;
        if (!groups.has(tierOfStreak[i])) groups.set(tierOfStreak[i], []);
        groups.get(tierOfStreak[i]).push(s);
    });
    const eligibleFor = (tier) => {
        const eligible = [];
        for (let d = 0; d < doerCount; d++) {
            const served = doerServed[d];
            if (!Array.isArray(served) || served.includes(tier)) eligible.push(d);
        }
        // The effective tier is computed over the doers' served union, so
        // some doer always serves it; all doers is only a defensive default.
        return eligible.length > 0 ? eligible : Array.from({ length: doerCount }, (_, d) => d);
    };
    const groupMinPriority = (members) => Math.min(...members.map((m) => streakMinPriority(m)));
    const ordered = [...groups.entries()]
        .map(([tier, members], order) => ({ tier, members, order, eligible: eligibleFor(tier), priority: groupMinPriority(members) }))
        .sort((a, b) => a.priority - b.priority || a.eligible.length - b.eligible.length || a.order - b.order);
    const worklists = [];
    const doerOf = [];
    const overflow = streaks.filter((_, i) => overflowed.has(i));
    const taken = new Set();
    let packed = false;
    for (const { tier, members, eligible } of ordered) {
        // Narrowest doers first (fewest served tiers; stable otherwise), so a
        // broad doer stays free for a tier only it can serve this round.
        const width = (d) => (Array.isArray(doerServed[d]) ? doerServed[d].length : Number.POSITIVE_INFINITY);
        const free = eligible.filter((d) => !taken.has(d)).sort((x, y) => width(x) - width(y) || x - y);
        if (free.length === 0) {
            // Every doer serving this tier already holds a worklist this round.
            overflow.push(...members);
            continue;
        }
        const sub = packDoerWorklists(members, free.length, { ...packOpts, streakTier: () => tier });
        sub.worklists.forEach((wl, i) => {
            if (i >= free.length) {
                overflow.push(...wl);
                return;
            }
            worklists.push(wl);
            doerOf.push(free[i]);
            taken.add(free[i]);
        });
        overflow.push(...sub.overflow);
        packed = packed || sub.packed;
    }
    return { worklists, doerOf, overflow, packed };
}

function packDoerWorklists(streaks, doerCount, opts = {}) {
    if (streaks.length <= doerCount) {
        return { worklists: streaks.map((s) => [s]), overflow: [], packed: false };
    }

    const effortBudget = typeof opts.effortBudget === 'number' && opts.effortBudget > 0
        ? opts.effortBudget
        : DEFAULT_EFFORT_THRESHOLD;
    const tierHomogeneous = opts.tierHomogeneous === true;
    // The tier a streak is grouped under: its REQUIRED (max) tier by default;
    // a single-tier policy passes the lane's own tier (laneTier) instead.
    const streakTierOf = typeof opts.streakTier === 'function' ? opts.streakTier : streakRequiredTier;

    // --- Descriptors -------------------------------------------------------
    const descs = streaks.map((streak, index) => ({
        streak,
        index,
        priority: streakMinPriority(streak),
        tierKey: streakTierOf(streak) || UNSPECIFIED_TIER_KEY,
        effort: streakEffortPoints(streak),
        beadIds: new Set(streak.map((b) => String(b && b.id))),
        depIndexes: new Set(),
    }));
    const descByBeadId = new Map();
    for (const d of descs) {
        for (const id of d.beadIds) descByBeadId.set(id, d);
    }
    for (const d of descs) {
        for (const bead of d.streak) {
            for (const depId of beadBlocksDependencyIds(bead)) {
                const other = descByBeadId.get(String(depId));
                if (other && other !== d) d.depIndexes.add(other.index);
            }
        }
    }

    // --- Global order: dependency (hard) -> priority -> input index --------
    // Kahn-style topological pass that, among the currently-unblocked streaks,
    // always picks the (priority, index)-minimal one, so dependency order wins
    // over priority and priority only orders mutually-independent streaks.
    const order = [];
    const remaining = new Set(descs.map((d) => d.index));
    while (remaining.size > 0) {
        let ready = [...remaining]
            .map((i) => descs[i])
            .filter((d) => [...d.depIndexes].every((di) => !remaining.has(di)));
        if (ready.length === 0) {
            // Dependency cycle between streaks (cannot happen for genuinely
            // ready beads; defensive) -- fall back to (priority, index) order
            // for the remainder rather than looping forever.
            ready = [...remaining].map((i) => descs[i]);
        }
        ready.sort((a, b) => a.priority - b.priority || a.index - b.index);
        const next = ready[0];
        order.push(next);
        remaining.delete(next.index);
    }

    // --- Packing: TIER-OUTLIER ISOLATION (partition-first) ------------------
    // Streaks are partitioned by tier before any priority/effort-budget
    // packing, and each partition's slot(s) pack independently, so a
    // minority-tier outlier is never folded into a majority-tier worklist and
    // silently escalated to that tier's cost. The global topo+priority order
    // applies WITHIN a partition; partitions are claimed in order of their
    // first appearance in that order, so the highest-priority work claims
    // slots first.
    //
    // A SLOT is not a doer: the returned worklists round-robin over the doer
    // pool at the dispatch site (worklists[i] -> doerPool[i % N]), so more
    // partitions than doers still all dispatch this round, sequentially on a
    // shared doer via the global FIFO gate. Sessions never carry across
    // worklists, so a shared doer's second worklist is tier-pure by
    // construction.
    const overflow = [];
    const overflowed = new Set();
    const slots = []; // { items: desc[], effort: number }
    const slotOfDesc = new Map(); // desc.index -> slot object

    const newSlot = () => {
        const slot = { items: [], effort: 0 };
        slots.push(slot);
        return slot;
    };
    const fits = (slot, d) => slot.items.length === 0 || slot.effort + d.effort <= effortBudget;
    const place = (slot, d) => {
        slot.items.push(d);
        slot.effort += d.effort;
        slotOfDesc.set(d.index, slot);
    };
    const spill = (d) => {
        overflow.push(d.streak);
        overflowed.add(d.index);
    };

    // Tier partitions, in order of each tier's first appearance in the global
    // order; members stay in global (topo -> priority -> tie-break) order.
    const partitions = [];
    const partitionByTier = new Map();
    for (const d of order) {
        if (!partitionByTier.has(d.tierKey)) {
            const p = { tierKey: d.tierKey, members: [], slots: [] };
            partitionByTier.set(d.tierKey, p);
            partitions.push(p);
        }
        partitionByTier.get(d.tierKey).members.push(d);
    }

    // Slot allocation. Every partition gets AT LEAST one dedicated slot
    // (outlier isolation: a 1-streak minority partition gets a whole slot of
    // its own before any majority partition gets a second one) -- EXCEPT in
    // the mixed-tiers-allowed case below when partitions outnumber doers.
    // When there are FEWER partitions than doers, the spare doer capacity is
    // handed out one slot at a time to the partition with the highest
    // per-slot load (ties: earliest partition), so e.g. 4 same-tier streaks
    // over 2 doers still split 2/2. Deterministic throughout.
    if (!tierHomogeneous && partitions.length > doerCount) {
        // Mixed tiers allowed and more partitions than doers: merge WHOLE
        // partitions into doerCount slots, each appended as its own contiguous
        // run so no tier's streaks interleave with another's. Each partition
        // joins the slot with the fewest streaks claimed so far, ties broken by
        // creation order. Claims are whole partitions, so balance on claimed
        // member counts rather than on items already placed.
        for (let i = 0; i < doerCount; i++) newSlot();
        const claimedCount = new Map(slots.map((s) => [s, 0]));
        for (const p of partitions) {
            const host = slots
                .map((slot, si) => ({ slot, si }))
                .sort((a, b) => claimedCount.get(a.slot) - claimedCount.get(b.slot) || a.si - b.si)[0].slot;
            p.slots = [host];
            claimedCount.set(host, claimedCount.get(host) + p.members.length);
        }
    } else {
        for (const p of partitions) {
            p.slots = [newSlot()];
        }
        let spare = doerCount - partitions.length;
        while (spare > 0) {
            let target = null;
            for (const p of partitions) {
                const load = p.members.length / p.slots.length;
                if (!target || load > target.members.length / target.slots.length) target = p;
            }
            if (!target) break;
            target.slots.push(newSlot());
            spare--;
        }
    }

    // Dependency gate: a streak whose in-round `blocks` dependency
    // overflowed, is not placed yet (cross-partition edges are placed in
    // partition order, and slots interleave at dispatch time, so order across
    // slots is never guaranteed), or whose placed dependencies span slots the
    // candidate set cannot honor, overflows to the next round (its dependency
    // closes first). Returns the single slot all placed deps share, `null`
    // for "no in-round dependency constraint", or `false` for "cannot place".
    const depSlotFor = (d) => {
        if (d.depIndexes.size === 0) return null;
        const depSlots = new Set();
        for (const di of d.depIndexes) {
            if (overflowed.has(di)) return false;
            if (!slotOfDesc.has(di)) return false; // not placed (yet) -> no order guarantee
            depSlots.add(slotOfDesc.get(di));
        }
        return depSlots.size === 1 ? [...depSlots][0] : false;
    };

    for (const p of partitions) {
        for (const d of p.members) {
            const depSlot = depSlotFor(d);
            if (depSlot === false) { spill(d); continue; }
            // Dependency co-location: the dependent must land in the SAME
            // slot AFTER its dependency -- but only if that slot is one this
            // partition may use (tier purity is never sacrificed for a
            // dependency; a cross-tier in-round edge overflows instead).
            const candidates = (depSlot !== null ? [depSlot] : p.slots)
                .filter((slot) => (depSlot === null || p.slots.includes(slot)) && fits(slot, d))
                .sort((a, b) => a.items.length - b.items.length || slots.indexOf(a) - slots.indexOf(b));
            if (candidates.length === 0) spill(d);
            else place(candidates[0], d);
        }
    }

    // Drop slots that ended up empty (a mixed-merge pre-created slot no
    // partition landed on, or a partition slot whose members all spilled).
    const worklists = slots
        .filter((slot) => slot.items.length > 0)
        // Worklist order within each slot = insertion order: contiguous tier
        // blocks (partition-by-partition placement), and inside each block
        // the global topo -> priority -> tie-break order (partition members
        // were placed in that order).
        .map((slot) => slot.items.map((d) => d.streak));

    return { worklists, overflow, packed: true };
}
