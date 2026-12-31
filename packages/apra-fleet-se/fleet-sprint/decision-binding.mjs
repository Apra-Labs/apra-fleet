// =============================================================================
// OPERATOR DECISIONS ARE BINDING, NOT RE-ASKED, MERGED AND ACTIONABLE.
//
// decisions.mjs files a NEEDS-DECISION request and decision-wait.mjs applies
// the operator's answer. This module holds the rules that sit between them,
// all deterministic (bead lineage and decision ids -- never fuzzy text
// matching):
//
// LINEAGE. Every decision record (pending or answered) carries
// `lineage: { subjectIds, ancestorIds, descendantIds, parentIds, familyIds }`
// computed from the bead graph (bead `parent` links):
//   - subjectIds:    the decision's bead plus any bead whose duplicate request
//                    was merged into it (see MERGE below);
//   - ancestorIds:   every parent up the chain of a subject bead;
//   - descendantIds: every bead below a subject bead;
//   - parentIds:     each subject bead's direct parent;
//   - familyIds:     subjects, ancestors, and the whole subtree of each
//                    subject's parent (siblings and their descendants) --
//                    the beads whose work the answer may govern.
// refreshDecisionLineage() recomputes it from a fresh bead snapshot (each
// cycle's Route and after planning), so beads planned after the answer --
// rework tasks especially -- are covered.
//
// 1. BINDING. operatorDecisionsBlock() renders a compact "Operator decisions
//    (binding)" block for a role dispatch: every answered decision whose
//    familyIds contain one of the dispatch's beads (or every answered decision
//    for a sprint-wide dispatch with no bead list), plus the pending ones (so
//    a role can mark a duplicate with `sameAs`). dispatchRole appends it to
//    the prompt of every decision-aware role (DECISION_AWARE_ROLES).
//
// 2. NO RE-ASKING. screenDecisionRequest() returns 'reject' for a request on
//    a bead that is a subject of an ANSWERED decision, or a descendant of a
//    subject that is not a sprint root (reasksDecision; ancestors never
//    count), unless the request carries a non-empty `newInformation` (why
//    the earlier answer does not settle it). A request that passes that way is
//    filed quoting the earlier answer(s) and the new information.
//
// 3. MERGE. A request whose `sameAs` names a PENDING decision (its decision id
//    or decision bead id) on the same lineage -- the same bead, an ancestor or
//    descendant of its subject, or a bead with the same parent -- is attached
//    to that decision (one operator answer releases both). A `sameAs` naming
//    anything else is ignored (logged) and the request is filed as usual.
//
// 5. ACTIONABLE PRODUCT QUESTIONS ONLY. A request whose `category` is one of
//    ENGINE_DECISION_CATEGORIES, or that declares no category and whose
//    question/options carry an ENGINE_DECISION_MARKERS term (vocabulary only the engine's own prompts
//    use), is returned to the role: engine routing is never the operator's
//    question.
//
// 4. REWORK MUST NOT DEADLOCK. decisionReworkLift() names, for the next
//    planning pass, the verify-routed beads (children all closed, so the
//    planner is told not to touch them) that are a subject or an ancestor of
//    a decision answered this run, and planReworkEntries() the matching
//    planner/plan-reviewer clause: rework under them is allowed when the
//    delivered work does not match the answer. reopenClosedDecisionSubjects()
//    reopens a closed subject (or in-scope ancestor) that no dispatch carrying
//    the answer has covered since (markDecisionsDelivered), so the work the
//    answer may require is plannable. Deterministic: no clock comparison.
// =============================================================================

/** Decision categories (the optional NEEDS-DECISION `category` field). */
export const DECISION_CATEGORIES = Object.freeze(['product', 'scope', 'environment', 'policy', 'engine']);

/**
 * Categories the engine never files for an operator: how the engine routes,
 * orders or schedules its own work is resolved internally (or reported as an
 * engine issue in the run log), never offered as an operator choice.
 * 'routing' is accepted as a synonym an agent may write.
 */
export const ENGINE_DECISION_CATEGORIES = Object.freeze(['engine', 'routing']);

/**
 * Engine-internal vocabulary: exact phrases the engine's own prompts use for
 * its routing (the verify-route exclusion). Consulted only for a request that
 * declares no `category`: one that declares a category is judged by it, so a
 * product question that happens to mention a "/verify route" still reaches
 * the operator. Kept deliberately narrow (exact engine phrases only).
 */
export const ENGINE_DECISION_MARKERS = Object.freeze([
    /\bverify-route exclusion\b/i,
    /\bverify-routed\b/i,
    /\bverify-set\b/i,
]);

/** Roles whose dispatch prompt receives the operator decisions block. */
export const DECISION_AWARE_ROLES = Object.freeze(new Set([
    'planner', 'plan-reviewer', 'scoped-replan-planner', 'scoped-replan-plan-reviewer',
    'doer', 'reviewer', 'integ-test-runner', 'final-review',
]));

/** Longest answer text quoted in a dispatch block (the full text is in the bead notes). */
export const BLOCK_ANSWER_MAX_CHARS = 2000;
/** Longest question gist quoted in a dispatch block. */
export const BLOCK_QUESTION_MAX_CHARS = 280;

function str(x) {
    return x === undefined || x === null ? '' : String(x);
}

function clip(text, max) {
    const s = str(text).trim();
    return s.length <= max ? s : `${s.slice(0, max).trimEnd()} ...`;
}

// --- lineage -----------------------------------------------------------------

function indexBeads(beads) {
    const byId = new Map();
    const childrenOf = new Map();
    for (const b of Array.isArray(beads) ? beads : []) {
        if (!b || b.id === undefined || b.id === null) continue;
        const id = String(b.id);
        byId.set(id, b);
        const parent = b.parent;
        if (parent !== undefined && parent !== null && parent !== '') {
            const p = String(parent);
            if (!childrenOf.has(p)) childrenOf.set(p, []);
            childrenOf.get(p).push(id);
        }
    }
    return { byId, childrenOf };
}

function subtree(rootId, childrenOf, out = new Set()) {
    const stack = [...(childrenOf.get(rootId) || [])];
    while (stack.length > 0) {
        const id = stack.pop();
        if (out.has(id)) continue;
        out.add(id);
        for (const k of childrenOf.get(id) || []) stack.push(k);
    }
    return out;
}

/**
 * The lineage of one or more subject beads in a bead snapshot (see header).
 * Beads absent from the snapshot contribute only themselves.
 *
 * @param {string[]} subjectIds
 * @param {Array<object>} beads bd list rows with `id` and `parent`
 * @returns {{ subjectIds: string[], ancestorIds: string[], descendantIds: string[], parentIds: string[], familyIds: string[] }}
 */
export function computeLineage(subjectIds, beads) {
    const { byId, childrenOf } = indexBeads(beads);
    const subjects = [...new Set((subjectIds || []).map(str).filter(Boolean))];
    const ancestors = new Set();
    const descendants = new Set();
    const parents = new Set();
    const family = new Set(subjects);
    for (const s of subjects) {
        let cur = byId.get(s);
        const seen = new Set([s]);
        let first = true;
        while (cur && cur.parent !== undefined && cur.parent !== null && cur.parent !== '') {
            const p = String(cur.parent);
            if (seen.has(p)) break;
            seen.add(p);
            if (first) { parents.add(p); first = false; }
            ancestors.add(p);
            cur = byId.get(p);
        }
        subtree(s, childrenOf, descendants);
    }
    for (const a of ancestors) family.add(a);
    for (const d of descendants) family.add(d);
    for (const p of parents) for (const id of subtree(p, childrenOf)) family.add(id);
    for (const s of subjects) { ancestors.delete(s); descendants.delete(s); }
    return {
        subjectIds: subjects,
        ancestorIds: [...ancestors],
        descendantIds: [...descendants],
        parentIds: [...parents],
        familyIds: [...family],
    };
}

/** The subject ids of a decision record: its bead plus every merged bead. */
export function decisionSubjectIds(record) {
    if (!record) return [];
    const attached = Array.isArray(record.attached) ? record.attached.map((a) => a && a.beadId) : [];
    return [...new Set([record.beadId, ...attached].map(str).filter(Boolean))];
}

/** Sets `record.lineage` from a bead snapshot; a missing snapshot keeps subjects only. */
export function attachLineage(record, beads) {
    if (!record) return record;
    record.lineage = computeLineage(decisionSubjectIds(record), beads);
    return record;
}

function lineageOf(record) {
    if (record && record.lineage && Array.isArray(record.lineage.familyIds)) return record.lineage;
    const subjects = decisionSubjectIds(record);
    return { subjectIds: subjects, ancestorIds: [], descendantIds: [], parentIds: [], familyIds: subjects };
}

function answeredMap(sprintState) {
    return sprintState && sprintState.answeredDecisions instanceof Map ? sprintState.answeredDecisions : new Map();
}

function pendingMap(sprintState) {
    return sprintState && sprintState.pendingDecisions instanceof Map ? sprintState.pendingDecisions : new Map();
}

/**
 * Recomputes the lineage of every pending and answered decision from a fresh
 * bead snapshot (each cycle's Route, after planning). A failed or empty
 * snapshot leaves the stored lineage as it was.
 */
export function refreshDecisionLineage(sprintState, beads) {
    if (!Array.isArray(beads) || beads.length === 0) return;
    for (const rec of [...pendingMap(sprintState).values(), ...answeredMap(sprintState).values()]) attachLineage(rec, beads);
}

/** True when `beadId` is a subject, ancestor or descendant of the decision. */
export function onDecisionLine(record, beadId) {
    const id = str(beadId);
    if (!id) return false;
    const l = lineageOf(record);
    return l.subjectIds.includes(id) || l.ancestorIds.includes(id) || l.descendantIds.includes(id);
}

/**
 * True when `beadId` is on the decision's line, or shares a parent with one
 * of its subjects (the same parent group). `parentId` is the new bead's
 * parent, when known.
 */
export function inDecisionGroup(record, beadId, parentId = null) {
    if (onDecisionLine(record, beadId)) return true;
    const p = str(parentId);
    return Boolean(p) && lineageOf(record).parentIds.includes(p);
}

/** True when the decision governs `beadId` (it is in the decision's family). */
export function decisionTouches(record, beadId) {
    const id = str(beadId);
    return Boolean(id) && lineageOf(record).familyIds.includes(id);
}

// --- screening (no re-ask, merge, engine questions) ---------------------------

/** True when the request is an engine-routing choice (category or marker). */
export function isEngineRoutingRequest(decision) {
    if (!decision) return false;
    const category = str(decision.category).trim().toLowerCase();
    if (ENGINE_DECISION_CATEGORIES.includes(category)) return true;
    if (category) return false;
    const texts = [decision.question, ...(Array.isArray(decision.options) ? decision.options.map((o) => o && o.text) : [])].map(str);
    return texts.some((t) => ENGINE_DECISION_MARKERS.some((re) => re.test(t)));
}

/**
 * True when a request on `beadId` would re-ask the answered decision `rec`:
 * the bead is one of its subjects, or a descendant of a subject that is not a
 * sprint root (`rootIds`). An answer on a task never settles a question on
 * its epic (ancestors do not count), and an answer on a sprint root does not
 * settle every question in the sprint: those go through as new questions.
 */
export function reasksDecision(rec, beadId, rootIds = null) {
    const id = str(beadId);
    if (!id) return false;
    const l = lineageOf(rec);
    if (l.subjectIds.includes(id)) return true;
    if (!l.descendantIds.includes(id)) return false;
    const roots = rootIds instanceof Set ? rootIds : new Set(Array.isArray(rootIds) ? rootIds.map(str) : []);
    return l.subjectIds.some((s) => !roots.has(s));
}

/** The answered decisions a request on `beadId` would re-ask (reasksDecision). */
export function answeredDecisionsOnLine(sprintState, beadId) {
    const roots = sprintState ? sprintState.decisionRootIds : null;
    return [...answeredMap(sprintState).values()].filter((rec) => reasksDecision(rec, beadId, roots));
}

/** One-line summary of an answered decision, for feedback and filed requests. */
export function formatAnsweredDecisionLine(rec) {
    const bead = rec.decisionBeadId ? `, decision bead ${rec.decisionBeadId}` : '';
    return `- on ${rec.beadId}${bead}: question "${clip(rec.question, BLOCK_QUESTION_MAX_CHARS)}" -- operator answer: ${clip(rec.answer || '(closed without a response text)', BLOCK_ANSWER_MAX_CHARS)}`;
}

/**
 * Decides what to do with a validated NEEDS-DECISION request (see header):
 *   { action: 'reject', reason, feedback }    -- do not file; return to the role
 *   { action: 'merge', into }                 -- attach to a pending decision
 *   { action: 'file', priorAnswers }          -- file it (priorAnswers: answered
 *                                                decisions on the line it revisits)
 * Order: engine routing first, then an answered decision on the line (unless
 * newInformation), then a sameAs merge.
 *
 * @param {object} decision validated request (validateDecisionRequest)
 * @param {object} sprintState
 * @param {{ parentId?: string|null }} [opts] the request bead's parent
 */
export function screenDecisionRequest(decision, sprintState, { parentId = null } = {}) {
    if (isEngineRoutingRequest(decision)) {
        return {
            action: 'reject',
            reason: 'engine-routing',
            feedback:
                `Your NEEDS-DECISION on ${decision.beadId} was not sent to the operator: it asks how the engine should route, ` +
                'order or schedule its own work (an engine-routing choice). Operators only decide product, scope, environment ' +
                'or policy questions, and every option must be one the agents can carry out. Resolve this within your own role ' +
                '(plan the work, or report the obstacle in your notes as an engine issue) and continue.',
        };
    }
    const prior = answeredDecisionsOnLine(sprintState, decision.beadId);
    const newInformation = str(decision.newInformation).trim();
    if (prior.length > 0 && !newInformation) {
        return {
            action: 'reject',
            reason: 'already-answered',
            priorAnswers: prior,
            feedback:
                `Your NEEDS-DECISION on ${decision.beadId} was not sent to the operator: the operator already answered a ` +
                'decision on this bead\'s lineage, and that answer is binding:\n' +
                prior.map(formatAnsweredDecisionLine).join('\n') +
                '\nFollow it. Bead text that still says the matter is undecided or reserved for the operator is superseded by ' +
                'this answer. Only if the question is genuinely different, or you found facts that make the answer not apply, ' +
                'raise it again with a non-empty `newInformation` field saying exactly what is new.',
        };
    }
    const sameAs = str(decision.sameAs).trim();
    if (sameAs) {
        const target = [...pendingMap(sprintState).values()]
            .find((p) => p && (p.decisionId === sameAs || (p.decisionBeadId && p.decisionBeadId === sameAs)));
        if (target && inDecisionGroup(target, decision.beadId, parentId)) return { action: 'merge', into: target };
        return { action: 'file', priorAnswers: prior, sameAsIgnored: sameAs };
    }
    return { action: 'file', priorAnswers: prior };
}

// --- the dispatch block -------------------------------------------------------

/**
 * The answered and pending decisions relevant to a dispatch. `beadIds` null or
 * empty means a sprint-wide dispatch: every decision is relevant.
 */
export function decisionsForDispatch(sprintState, beadIds = null) {
    const ids = Array.isArray(beadIds) ? beadIds.map(str).filter(Boolean) : [];
    const relevant = (rec) => ids.length === 0 || ids.some((id) => decisionTouches(rec, id));
    return {
        answered: [...answeredMap(sprintState).values()].filter(relevant),
        pending: [...pendingMap(sprintState).values()].filter(relevant),
    };
}

/**
 * The "Operator decisions (binding)" block, or '' when none is relevant.
 * Generic text only.
 */
export function formatOperatorDecisionsBlock({ answered = [], pending = [] } = {}) {
    if (answered.length === 0 && pending.length === 0) return '';
    const lines = [];
    if (answered.length > 0) {
        lines.push(
            'OPERATOR DECISIONS (binding) -- a human operator answered these questions during this sprint. Each answer ' +
            'is binding on your work: it overrides any bead text (description, acceptance criteria, notes) that says the ' +
            'matter is undecided, open, or reserved for the operator. Follow the answer; do not re-ask it (a NEEDS-DECISION ' +
            'on the same subject is returned to you unless it carries a newInformation field stating what is new).',
        );
        for (const rec of answered) {
            const subjects = decisionSubjectIds(rec);
            lines.push(
                `- decision ${rec.decisionId}${rec.decisionBeadId ? ` (decision bead ${rec.decisionBeadId})` : ''} on ${subjects.join(', ')}\n` +
                `  question: ${clip(rec.question, BLOCK_QUESTION_MAX_CHARS)}\n` +
                `  answer: ${clip(rec.answer || '(closed without a response text)', BLOCK_ANSWER_MAX_CHARS)}`,
            );
        }
    }
    if (pending.length > 0) {
        lines.push(
            'OPERATOR DECISIONS PENDING -- already asked and awaiting an operator answer. Do not ask them again: if your own ' +
            'question has the same subject, return it with `sameAs` set to that decision id so one answer settles both.',
        );
        for (const rec of pending) {
            lines.push(
                `- decision ${rec.decisionId}${rec.decisionBeadId ? ` (decision bead ${rec.decisionBeadId})` : ''} on ${decisionSubjectIds(rec).join(', ')}: ` +
                clip(rec.question, BLOCK_QUESTION_MAX_CHARS),
            );
        }
    }
    return lines.join('\n');
}

/** The block for one dispatch (see decisionsForDispatch). */
export function operatorDecisionsBlock(sprintState, beadIds = null) {
    return formatOperatorDecisionsBlock(decisionsForDispatch(sprintState, beadIds));
}

/**
 * Appends the operator decisions block to a role prompt when the role is
 * decision-aware and a decision is relevant; otherwise returns the prompt
 * unchanged (so a run with no decisions dispatches byte-identical prompts).
 */
export function withOperatorDecisions(prompt, { sprintState, role, beadIds = null }) {
    if (typeof prompt !== 'string' || !DECISION_AWARE_ROLES.has(role)) return prompt;
    const block = operatorDecisionsBlock(sprintState, beadIds);
    return block ? `${prompt}\n\n${block}` : prompt;
}

// --- notes ----------------------------------------------------------------------

/** The note appended to an ancestor (epic/parent) of an answered decision's subject. */
export function formatAncestorDecisionNote(decision, answer) {
    return [
        `[fleet-sprint] OPERATOR DECISION (binding) on ${decisionSubjectIds(decision).join(', ')}, below this bead` +
            (decision.decisionBeadId ? ` (decision bead ${decision.decisionBeadId})` : ''),
        '',
        'Answer:',
        answer || '(closed without a response text)',
        '',
        'Question was:',
        decision.question,
        '',
        'This answer is binding and supersedes any text in this bead (or its children) that says the matter is ' +
            'undecided, open, or reserved for the operator.',
    ].join('\n');
}

/** The note on a bead whose NEEDS-DECISION was returned to its role, not filed. */
export function formatReturnedDecisionNote(decision, feedback) {
    return [`[fleet-sprint] NEEDS-DECISION on ${decision.beadId} returned to the role (not filed for the operator)`, '', feedback].join('\n');
}

/** The note on a bead whose request was merged into a pending decision. */
export function formatMergedDecisionNote(decision, into, raisedBy) {
    return [
        `[fleet-sprint] NEEDS-DECISION on ${decision.beadId}${raisedBy ? ` (raised by ${raisedBy})` : ''} merged into pending decision ` +
            `${into.decisionId}${into.decisionBeadId ? ` (decision bead ${into.decisionBeadId})` : ''} on ${into.beadId}: one operator answer settles both.`,
        '',
        'Question raised here:',
        decision.question,
    ].join('\n');
}

// --- rework (no deadlock) ---------------------------------------------------------

/**
 * The verify-routed beads the next planning pass must NOT exclude because an
 * operator answered a decision on them (or below them) this run, and the
 * planner/plan-reviewer clause entries. Every answered decision counts until
 * the first planning pass after its answer has seen it (`reworkCycle` is set
 * to that cycle on first use and the lift stays for that whole cycle).
 *
 * @param {object} sprintState
 * @param {string[]} verifyIds this cycle's verify set
 * @param {number} cycle
 * @returns {{ liftIds: string[], entries: Array<{ beadIds: string[], decisionId: string, decisionBeadId: string|null, question: string, answer: string }> }}
 */
export function decisionReworkLift(sprintState, verifyIds, cycle) {
    const verify = new Set((verifyIds || []).map(str));
    const lift = new Set();
    const entries = [];
    for (const rec of answeredMap(sprintState).values()) {
        if (Number.isInteger(rec.reworkCycle) && rec.reworkCycle !== cycle) continue;
        const l = lineageOf(rec);
        const hit = [...l.subjectIds, ...l.ancestorIds].filter((id) => verify.has(id));
        if (!Number.isInteger(rec.reworkCycle)) rec.reworkCycle = cycle;
        if (hit.length === 0) continue;
        for (const id of hit) lift.add(id);
        entries.push({
            beadIds: hit, decisionId: rec.decisionId, decisionBeadId: rec.decisionBeadId || null,
            question: rec.question, answer: rec.answer || '',
        });
    }
    return { liftIds: [...lift], entries };
}

/** Planner clause for a rework lift (empty string when none). Generic text only. */
export function formatPlannerReworkClause(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return '';
    return [
        'OPERATOR DECISION REWORK -- these bead(s) are implementation-complete, but an operator answered a decision on ' +
        'them (or on a bead below them) during this sprint, possibly after their work was done. For each one: check ' +
        'whether the delivered work matches the answer. If it does not, create the rework task(s) under that bead (with ' +
        'acceptance criteria quoting the answer and model metadata, plus a [test] task where testable) -- this overrides ' +
        'the verify-route exclusion and the pending-closure rule for these beads only. If it already matches, create ' +
        'nothing for it. Never ask the operator how to route this.',
        ...entries.map((e) => `- ${e.beadIds.join(', ')}: decision ${e.decisionId}${e.decisionBeadId ? ` (decision bead ${e.decisionBeadId})` : ''}; ` +
            `question: ${clip(e.question, BLOCK_QUESTION_MAX_CHARS)}; answer: ${clip(e.answer || '(none)', BLOCK_ANSWER_MAX_CHARS)}`),
    ].join('\n');
}

/** Plan-reviewer clause for a rework lift (empty string when none). Generic text only. */
export function formatPlanReviewerReworkClause(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return '';
    return 'OPERATOR DECISION REWORK -- an operator answered a decision on these implementation-complete bead(s) this ' +
        `sprint: ${[...new Set(entries.flatMap((e) => e.beadIds))].join(', ')}. They are NOT excluded from this plan: new ` +
        'rework task(s) under them that bring the work in line with the answer are expected and valid. Do not reject a plan ' +
        'for adding such rework, and do not ask for an operator decision about routing it.';
}

// Roles whose dispatch, carrying an answer, settles the covered beads against
// it: a doer works them, a reviewer accepts or reopens them, an integ runner
// verifies them.
const DELIVERY_ROLES = new Set(['doer', 'reviewer', 'integ-test-runner']);
const SPRINT_WIDE_DELIVERY = '(sprint-wide)';

/**
 * Records that a SUCCESSFUL dispatch of `role` covering `beadIds` (null or
 * empty: the whole sprint) carried every answered decision relevant to it. A
 * closed bead an answer was delivered to is not reopened for that answer. A
 * sprint-wide dispatch (the integ runner) settles only the ancestors it
 * verifies, never a closed subject: a subject needs a dispatch scoped to it.
 */
export function markDecisionsDelivered(sprintState, role, beadIds = null) {
    if (!DELIVERY_ROLES.has(role)) return;
    const ids = Array.isArray(beadIds) ? beadIds.map(str).filter(Boolean) : [];
    for (const rec of answeredMap(sprintState).values()) {
        if (ids.length > 0 && !ids.some((id) => decisionTouches(rec, id))) continue;
        if (!(rec.deliveredTo instanceof Set)) rec.deliveredTo = new Set();
        if (ids.length === 0) rec.deliveredTo.add(SPRINT_WIDE_DELIVERY);
        else for (const id of ids) rec.deliveredTo.add(id);
    }
}

function closedWithoutAnswer(bead, rec, isSubject) {
    if (!bead || bead.status !== 'closed') return false;
    const delivered = rec.deliveredTo instanceof Set ? rec.deliveredTo : new Set();
    if (delivered.has(String(bead.id))) return false;
    return isSubject || !delivered.has(SPRINT_WIDE_DELIVERY);
}

/**
 * The closed beads an operator answer must reopen, once per decision: every
 * subject or in-scope ancestor of a decision answered this run that is closed
 * and that no successful dispatch carrying the answer has covered
 * (markDecisionsDelivered) -- the closing work could not have followed the
 * answer -- so the next planning pass can plan the rework the answer may
 * require. Marks each decision checked.
 *
 * @returns {Array<{ id: string, reason: string, decisionId: string }>}
 */
export function decisionReopenEntries({ sprintState, beads, scopeIds = null }) {
    const byId = new Map((Array.isArray(beads) ? beads : []).filter((b) => b && b.id !== undefined).map((b) => [String(b.id), b]));
    const inScope = scopeIds ? new Set([...scopeIds].map(str)) : null;
    const entries = [];
    for (const rec of answeredMap(sprintState).values()) {
        if (rec.reworkReopenChecked) continue;
        rec.reworkReopenChecked = true;
        const l = lineageOf(rec);
        const subjects = new Set(l.subjectIds);
        for (const id of [...l.subjectIds, ...l.ancestorIds]) {
            if (entries.some((e) => e.id === id)) continue;
            if (inScope && !inScope.has(id)) continue;
            if (!closedWithoutAnswer(byId.get(id), rec, subjects.has(id))) continue;
            const reason = `operator decision ${rec.decisionId}${rec.decisionBeadId ? ` (decision bead ${rec.decisionBeadId})` : ''} ` +
                'was answered after this bead closed (no later dispatch carried it); reopened so the work the answer may require can be planned';
            entries.push({ id, reason: reason.replace(/["`$\\]/g, ''), decisionId: rec.decisionId });
        }
    }
    return entries;
}

/** The reopen command for one decisionReopenEntries() entry. */
export function decisionReopenCommand({ id, reason }) {
    return {
        cmd: `bd update ${id} --status=open --append-notes "[fleet-sprint] Reopened -- ${reason}"`,
        label: `Reopen ${id} for an operator decision`,
    };
}

/**
 * Reopens the decisionReopenEntries() beads. `reopen(entries)` (the engine
 * passes the goal-scope guarded reopen, beads-transitions.mjs
 * applyGuardedReopens) returns the ids actually reopened; without it each
 * entry is reopened directly. Best-effort: a failed reopen is logged.
 *
 * @returns {Promise<string[]>} the reopened ids
 */
export async function reopenClosedDecisionSubjects({ sprintState, beads, scopeIds = null, command, member, log = () => {}, reopen = null }) {
    const entries = decisionReopenEntries({ sprintState, beads, scopeIds });
    if (entries.length === 0) return [];
    if (typeof reopen === 'function') return reopen(entries);
    const reopened = [];
    for (const entry of entries) {
        const { cmd, label } = decisionReopenCommand(entry);
        try {
            await command(cmd, { member_name: member, silent: true, label });
            reopened.push(entry.id);
            log(`Decision ${entry.decisionId}: reopened closed bead '${entry.id}' (closed without the answer) so the rework it may require can be planned.`);
        } catch (err) {
            if (err && err.name === 'CancelledError') throw err;
            log(`Decision ${entry.decisionId}: reopening closed bead '${entry.id}' FAILED (non-fatal): ${err && err.message}`);
        }
    }
    return reopened;
}
