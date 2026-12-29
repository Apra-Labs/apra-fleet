// =============================================================================
// KB usage telemetry: what a doer or reviewer says the knowledge bank did for
// its dispatch.
//
// A doer or reviewer may return two OPTIONAL fields beside its verdict/report:
//   kb_used:  [id, ...]               entries that actually shaped the work
//   kb_wrong: [{ id, reason }, ...]   entries found wrong or stale, and why
//
// This module is the consumer. It vets the two fields (a malformed value is
// dropped with a WARN, it never fails a dispatch), logs exactly ONE
// `[kb-usage]` line per doer/reviewer dispatch, and keeps per-entry counts for
// the sprint: how often an entry was used, how often it was reported wrong and
// the (clipped) reasons. The counts are plain data on the tracker; the sprint
// PR body's KB report and the final review's demotion offer read them.
//
// kb_wrong is TELEMETRY here. This module never calls kb_demote or
// kb_feedback: a reported entry reaches a verdict only through the final
// review's demotion offer or the harvest review's (kb.mjs), which the engine
// runs separately.
//
// HONESTY RULE for `queries`: the number of kb_* calls the engine can attribute
// to the dispatch (dispatch-accounting.mjs session_stats delta). It is 0 when
// the engine could not establish a count, and is never omitted from the line.
//
// Scope: the tracker lives on the sprint state of one run, and every change is
// published to the run viewer (publishState namespace KB_USAGE_STATE_NAMESPACE).
// Nothing reads it back, so a relaunched sprint starts its counts at zero.
// =============================================================================

import { kbOffAudit } from './kb-off.mjs';

/** publishState namespace for the per-entry usage counts. */
export const KB_USAGE_STATE_NAMESPACE = 'kb-usage';

/** Roles that are asked for kb_used / kb_wrong (the persona names). */
export const KB_USAGE_ROLES = Object.freeze(new Set(['doer', 'reviewer']));

/** Longest reason kept per report, and in the log line. */
export const KB_WRONG_REASON_KEEP = 240;
export const KB_WRONG_REASON_LOG = 60;

function clip(text, max) {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, Math.max(0, max - 3))}...` : flat;
}

/** Non-ASCII characters are replaced, so the line is ASCII whatever the role sent. */
function ascii(text) {
    return String(text).replace(/[^\x20-\x7e]/g, '?');
}

/**
 * Vet a result's kb_used / kb_wrong. Pure. Anything malformed is dropped and
 * named in `warnings`; nothing here throws.
 *
 * @param {any} result a doer report or reviewer verdict
 * @returns {{ used: string[], wrong: Array<{id: string, reason: string}>, warnings: string[] }}
 */
export function vetKbUsage(result) {
    const used = [];
    const wrong = [];
    const warnings = [];
    const hasField = (name) => result && typeof result === 'object' && result[name] !== undefined && result[name] !== null;

    if (hasField('kb_used')) {
        if (!Array.isArray(result.kb_used)) {
            warnings.push('kb_used is not an array; dropped');
        } else {
            for (const id of result.kb_used) {
                if (typeof id !== 'string' || id.trim().length === 0) {
                    warnings.push(`kb_used item ${JSON.stringify(id)} is not a non-empty string; dropped`);
                    continue;
                }
                const clean = id.trim();
                if (!used.includes(clean)) used.push(clean);
            }
        }
    }

    if (hasField('kb_wrong')) {
        if (!Array.isArray(result.kb_wrong)) {
            warnings.push('kb_wrong is not an array; dropped');
        } else {
            for (const w of result.kb_wrong) {
                if (!w || typeof w !== 'object' || typeof w.id !== 'string' || w.id.trim().length === 0
                    || typeof w.reason !== 'string' || w.reason.trim().length === 0) {
                    warnings.push(`kb_wrong item ${clip(JSON.stringify(w) ?? 'undefined', 80)} lacks a string id and reason; dropped`);
                    continue;
                }
                const id = w.id.trim();
                if (wrong.some((x) => x.id === id)) continue;
                wrong.push({ id, reason: clip(w.reason, KB_WRONG_REASON_KEEP) });
            }
        }
    }
    return { used, wrong, warnings };
}

/**
 * The tracker: one per sprint (sprint-state.mjs kbUsage).
 *
 * @param {{ log?: Function, publishState?: (ns: string, payload: object) => void }} [deps]
 */
export function createKbUsageTracker({ log = () => {}, publishState } = {}) {
    /** id -> { used, wrong, reasons: string[] } */
    const entries = new Map();
    /** role -> { dispatches, queries } */
    const roles = new Map();

    function entry(id) {
        let e = entries.get(id);
        if (!e) {
            e = { used: 0, wrong: 0, reasons: [] };
            entries.set(id, e);
        }
        return e;
    }

    function snapshot() {
        return {
            entries: [...entries.entries()].map(([id, e]) => ({ id, used: e.used, wrong: e.wrong, reasons: e.reasons.slice() })),
            roles: [...roles.entries()].map(([role, r]) => ({ role, dispatches: r.dispatches, queries: r.queries })),
        };
    }

    function publish() {
        if (typeof publishState !== 'function') return;
        try {
            publishState(KB_USAGE_STATE_NAMESPACE, snapshot());
        } catch (err) {
            log(`[kb-usage] could not publish the usage counts (non-fatal): ${err && err.message || err}`);
        }
    }

    return {
        /**
         * Record one doer/reviewer dispatch: vet the result's fields, log the
         * single [kb-usage] line, update the counts. Never throws.
         *
         * @param {{ role: string, beads?: number, queries?: number, result: any }} info
         * @returns {{ used: string[], wrong: Array<{id: string, reason: string}> }}
         */
        record({ role, beads = 0, queries = 0, result } = {}) {
            let vetted = { used: [], wrong: [], warnings: [] };
            try {
                vetted = vetKbUsage(result);
            } catch (err) {
                vetted.warnings.push(`kb_used/kb_wrong could not be read: ${err && err.message || err}`);
            }
            for (const w of vetted.warnings) {
                log(`[kb-usage] WARN role=${role}: ${ascii(w)} (the dispatch is not failed).`);
            }
            const q = Number.isInteger(queries) && queries >= 0 ? queries : 0;
            const b = Number.isInteger(beads) && beads >= 0 ? beads : 0;
            for (const id of vetted.used) entry(id).used++;
            for (const w of vetted.wrong) {
                const e = entry(w.id);
                e.wrong++;
                if (!e.reasons.includes(w.reason)) e.reasons.push(w.reason);
            }
            let r = roles.get(role);
            if (!r) {
                r = { dispatches: 0, queries: 0 };
                roles.set(role, r);
            }
            r.dispatches++;
            r.queries += q;
            const usedText = vetted.used.map(ascii).join(',');
            const wrongText = vetted.wrong.map((w) => `${ascii(w.id)}:${ascii(clip(w.reason, KB_WRONG_REASON_LOG))}`).join(',');
            log(`[kb-usage] role=${role} beads=${b} queries=${q} used=[${usedText}] wrong=[${wrongText}]`);
            publish();
            return { used: vetted.used, wrong: vetted.wrong };
        },
        /** Entries reported wrong so far: [{ id, count, reasons }]. */
        wrongEntries() {
            return [...entries.entries()]
                .filter(([, e]) => e.wrong > 0)
                .map(([id, e]) => ({ id, count: e.wrong, reasons: e.reasons.slice() }));
        },
        /** Entries reported used so far: [{ id, count }]. */
        usedEntries() {
            return [...entries.entries()].filter(([, e]) => e.used > 0).map(([id, e]) => ({ id, count: e.used }));
        },
        /** Per-role dispatch and kb_* query totals: [{ role, dispatches, queries }]. */
        roleQueries() {
            return [...roles.entries()].map(([role, r]) => ({ role, dispatches: r.dispatches, queries: r.queries }));
        },
        snapshot,
    };
}

/**
 * Record the usage line for one finished doer/reviewer dispatch from the
 * pieces a postResult step has: the sprint state (tracker + per-dispatch
 * kb_* call records), the policy, the result and the dispatch options.
 *
 * beads: the dispatch's own bead ids (opts.usageBeadIds, else the doer's tier
 * context, else the ids a doer report lists as closed); 0 when none apply.
 * queries: the kb_* count of the most recent accounting record for this member
 * and persona; 0 when the record is absent or its count is 'unknown'.
 * Never throws.
 */
export function recordKbUsage({ sprintState, policy, value, member, opts } = {}) {
    try {
        const tracker = sprintState && sprintState.kbUsage;
        if (!tracker) return null;
        const role = policy && policy.agentType;
        let beadIds = opts && Array.isArray(opts.usageBeadIds) ? opts.usageBeadIds : null;
        if (!beadIds && opts && opts.tierContext) {
            const ctx = typeof opts.tierContext === 'function' ? opts.tierContext() : opts.tierContext;
            if (ctx && Array.isArray(ctx.beadIds)) beadIds = ctx.beadIds;
        }
        if (!beadIds && value && Array.isArray(value.closedIds)) beadIds = value.closedIds;
        let queries = 0;
        const records = Array.isArray(sprintState.dispatchToolCalls) ? sprintState.dispatchToolCalls : [];
        for (let i = records.length - 1; i >= 0; i--) {
            const r = records[i];
            if (r && r.member === member && r.role === role) {
                if (Number.isInteger(r.kb) && r.kb >= 0) queries = r.kb;
                break;
            }
        }
        return tracker.record({ role, beads: beadIds ? beadIds.length : 0, queries, result: value });
    } catch {
        return null;
    }
}

/**
 * The sprint KB report handed to pr-body.mjs buildKbUsageSection: the
 * tracker's used and wrong entries and per-role kb_* query totals, with each
 * wrong entry's fate at the final review taken from `verdicts` (kbWork
 * demotionVerdicts(): [{ offered, demoted, held, noVerdict }]). With no
 * verdicts at all the offer status is unknown (null), never "not offered".
 * Returns null when there is no tracker. Never throws.
 *
 * With `kbOff`, the report also carries `kbOff`: the KB-off baseline audit of
 * every dispatch-accounting record (kbOffAudit), so a contaminated or
 * unverified baseline is stated in the PR body.
 *
 * @param {ReturnType<typeof createKbUsageTracker>|null|undefined} tracker
 * @param {Array<{ offered: string[], demoted: string[], held: string[], noVerdict: string[] }>} [verdicts]
 * `harvest` (kbWork harvestVerdicts()) adds what the harvest review did with a
 * wrong entry it was offered: 'demote' or 'kept'.
 *
 * @param {{ kbOff?: boolean, dispatchToolCalls?: object[], harvest?: { offered: string[], demoted: string[] } }} [opts]
 */
export function buildKbUsageReport(tracker, verdicts = [], { kbOff = false, dispatchToolCalls = [], harvest } = {}) {
    try {
        if (!tracker) return null;
        const list = Array.isArray(verdicts) ? verdicts : [];
        const has = (key, id) => list.some((v) => v && Array.isArray(v[key]) && v[key].includes(id));
        const inHarvest = (key, id) => !!harvest && Array.isArray(harvest[key]) && harvest[key].includes(id);
        const wrong = tracker.wrongEntries().map((w) => (inHarvest('offered', w.id)
            ? { ...w, harvest: inHarvest('demoted', w.id) ? 'demote' : 'kept' } : w)).map((w) => {
            if (list.length === 0) return { ...w, offered: null, verdict: null };
            const offered = has('offered', w.id);
            const verdict = !offered ? null : (has('demoted', w.id) ? 'demote' : (has('held', w.id) ? 'holds' : 'none'));
            return { ...w, offered, verdict };
        });
        const report = { used: tracker.usedEntries(), wrong, roles: tracker.roleQueries() };
        if (kbOff) report.kbOff = kbOffAudit(dispatchToolCalls);
        return report;
    } catch {
        return null;
    }
}
