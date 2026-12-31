// =============================================================================
// NEEDS-DECISION: a doer, reviewer or planner asks a human operator to choose.
//
// A doer (status) or reviewer (verdict) may return NEEDS-DECISION with a
// `decision` object -- { beadId, question, options: [{ id, text }, ...],
// recommendation } (doer-output.json / reviewer-output.json). A planner
// returns the same object as an optional `decision` alongside its plan
// (planner-output.json; applyPlannerDecision below). The bead cannot
// go on until an operator chooses, so re-dispatching it only burns dispatches.
// recordPendingDecision() below:
//
//   1. files a dedicated DECISION bead for the operator: labelled `human`,
//      type `decision`, status `deferred`, carrying the full question and
//      every option verbatim, linked to the work bead by a `discovered-from`
//      edge. It is NEVER the work bead itself: `bd human respond <id>` adds a
//      comment AND CLOSES the bead it is given (reason "Responded"), so a
//      `human` label on the work bead would let an operator's answer close
//      unfinished work. It is not a child of anything and has no blocks edge,
//      so it is never sprint work; the deferred status keeps it out of
//      `bd ready` and out of the open-bead counts even in a sprint whose
//      scope is the whole database. `bd human list` still lists it.
//   2. appends the full request to the work bead's notes (`bd note --file`,
//      which appends; never `bd update --notes`, which replaces);
//   3. records the decision on `sprintState.pendingDecisions` (Map
//      decisionId -> { decisionId, beadId, question, options, recommendation,
//      decisionBeadId, raisedBy, cycle, round, notification: {} });
//   4. sets the work bead aside for the rest of the run on
//      `sprintState.doctorBlockedIds` with kind 'needs-decision' (and its open
//      blocks-edge dependents with kind 'dependent'), exactly like a doer
//      BLOCKED report, so it is excluded from every later round's streaks and
//      counts as set aside for the stall decision and the "Set aside this
//      run" report.
//
// The question and options are never truncated anywhere on this path: the
// set-aside reason carries the whole question.
//
// Every bd write is best-effort: a failed decision-bead create or note
// append is logged and the bead is still set aside (re-dispatching it would
// not answer the question either).
// =============================================================================

import { stageCommandBodyMemberSide } from './member-provisioning.mjs';
import { openBlocksDependents } from './beads-scope.mjs';
import { createDecisionBead } from './beads-children.mjs';
import { validateVerdict } from './contracts.mjs';
import {
    screenDecisionRequest, attachLineage, formatAnsweredDecisionLine, formatReturnedDecisionNote,
    formatMergedDecisionNote, DECISION_CATEGORIES,
} from './decision-binding.mjs';

/** The doer status / reviewer verdict asking for an operator decision. */
export const NEEDS_DECISION = 'NEEDS-DECISION';

/** The set-aside kind recorded on sprintState.doctorBlockedIds for it. */
export const NEEDS_DECISION_KIND = 'needs-decision';

/** The label `bd human list` / `bd human respond` select on. */
export const DECISION_BEAD_LABEL = 'human';

const BEAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Checks a NEEDS-DECISION request beyond the schema: trimmed non-empty
 * question and recommendation, at least two options each with an id and
 * text, unique option ids, and a bead id safe to put on a command line.
 * Returns the normalized request (strings trimmed, nothing shortened).
 *
 * @param {unknown} decision
 * @returns {{ ok: true, decision: { beadId: string, question: string, options: { id: string, text: string }[], recommendation: string } } | { ok: false, reason: string }}
 */
export function validateDecisionRequest(decision) {
    if (!decision || typeof decision !== 'object') return { ok: false, reason: 'no decision object' };
    const beadId = typeof decision.beadId === 'string' ? decision.beadId.trim() : '';
    if (!BEAD_ID_RE.test(beadId)) return { ok: false, reason: `decision.beadId ${JSON.stringify(decision.beadId)} is not a bead id` };
    const question = typeof decision.question === 'string' ? decision.question.trim() : '';
    if (!question) return { ok: false, reason: 'decision.question is empty' };
    const recommendation = typeof decision.recommendation === 'string' ? decision.recommendation.trim() : '';
    if (!recommendation) return { ok: false, reason: 'decision.recommendation is empty' };
    const rawOptions = Array.isArray(decision.options) ? decision.options : [];
    const options = [];
    for (const o of rawOptions) {
        const id = o && typeof o.id === 'string' ? o.id.trim() : '';
        const text = o && typeof o.text === 'string' ? o.text.trim() : '';
        if (!id || !text) return { ok: false, reason: 'every decision option needs an id and a text' };
        options.push({ id, text });
    }
    if (options.length < 2) return { ok: false, reason: `decision needs at least 2 options, got ${options.length}` };
    if (new Set(options.map((o) => o.id)).size !== options.length) return { ok: false, reason: 'decision option ids must be unique' };
    const out = { beadId, question, options, recommendation };
    // Optional fields (decision-binding.mjs): present on the result only when
    // the request carries them, so a request without them normalizes exactly
    // as before.
    const category = typeof decision.category === 'string' ? decision.category.trim().toLowerCase() : '';
    if (category) {
        if (!DECISION_CATEGORIES.includes(category) && category !== 'routing') {
            return { ok: false, reason: `decision.category ${JSON.stringify(decision.category)} is not one of ${DECISION_CATEGORIES.join(', ')}` };
        }
        out.category = category;
    }
    const sameAs = typeof decision.sameAs === 'string' ? decision.sameAs.trim() : '';
    if (sameAs) out.sameAs = sameAs;
    const newInformation = typeof decision.newInformation === 'string' ? decision.newInformation.trim() : '';
    if (newInformation) out.newInformation = newInformation;
    return { ok: true, decision: out };
}

/**
 * In every operator-facing text of a decision request, whatever its category
 * (optional, and chosen by the agent): question and answer are kept in bead
 * notes, which can be pushed to a public repository.
 */
export const SECRET_VALUE_WARNING = 'Never put the value of a secret in your answer, only its name: the answer is stored in bead notes, which can become public.';

/**
 * The full, untruncated decision request text: the body of the decision
 * bead and of the note appended to the work bead.
 *
 * @param {{ beadId: string, question: string, options: { id: string, text: string }[], recommendation: string }} decision
 * @param {{ raisedBy?: string, cycle?: number, round?: number, decisionBeadId?: string|null }} [meta]
 * @returns {string}
 */
export function formatDecisionRequest(decision, { raisedBy, cycle, round, decisionBeadId, priorAnswers = [] } = {}) {
    const where = Number.isInteger(cycle) ? ` in C${cycle}${Number.isInteger(round) ? ` R${round}` : ''}` : '';
    const lines = [
        `[fleet-sprint] NEEDS-DECISION on ${decision.beadId}${raisedBy ? ` (raised by ${raisedBy}${where})` : where}`,
        '',
        'Question:',
        decision.question,
        '',
        'Options:',
        ...decision.options.map((o) => `(${o.id}) ${o.text}`),
        '',
        'Recommendation:',
        decision.recommendation,
    ];
    if (decision.category) lines.push('', `Category: ${decision.category}`);
    lines.push('', SECRET_VALUE_WARNING);
    // A request that revisits an answered decision on its lineage is filed
    // only with new information (decision-binding.mjs screenDecisionRequest)
    // and quotes the earlier answer(s), so the operator sees both.
    if (Array.isArray(priorAnswers) && priorAnswers.length > 0) {
        lines.push('', 'Earlier operator answer(s) on this bead\'s lineage:', ...priorAnswers.map(formatAnsweredDecisionLine));
    }
    if (decision.newInformation) lines.push('', 'New information (why the earlier answer may not apply):', decision.newInformation);
    if (decisionBeadId) {
        lines.push('', `Answer with: bd human respond ${decisionBeadId} "<chosen option id and any instructions>" ` +
            '(then resume the run from its dashboard), or answer from the sprint dashboard\'s decision banner.');
    }
    return lines.join('\n');
}

/** The decision bead's title (inline on the command line: bead ids only). */
export function decisionBeadTitle(beadId) {
    return `Decision needed for ${beadId}`;
}

/**
 * Looks up an existing NOT-closed decision bead for `beadId` (a relaunch has a
 * fresh sprintState, so the per-run pending map cannot see the prior run's).
 * Decision beads are filed `deferred`, so every non-closed status counts.
 * Best-effort: a failed or unparseable lookup returns null (caller files).
 * @returns {Promise<string|null>} the open decision bead's id, or null
 */
export async function findOpenDecisionBead({ command, member, beadId, log = () => {} }) {
    const title = decisionBeadTitle(beadId);
    try {
        const out = await command(
            `bd list -t decision -l ${DECISION_BEAD_LABEL} --title-contains "${title}" --status open,in_progress,blocked,deferred --json`,
            { member_name: member, silent: true, label: `Look up open decision bead for ${beadId}` },
        );
        const parsed = JSON.parse(String(out ?? '').trim() || '[]');
        const list = Array.isArray(parsed) ? parsed : [];
        const hit = list.find((b) => b && b.title === title && b.status !== 'closed' && BEAD_ID_RE.test(String(b.id)));
        return hit ? String(hit.id) : null;
    } catch (err) {
        log(`NEEDS-DECISION on '${beadId}': open decision bead lookup FAILED (non-fatal, filing a new one): ${err.message}`);
        return null;
    }
}

/** The set-aside reason for the work bead: names the decision bead and carries the whole question. */
export function needsDecisionReason({ decision, raisedBy, decisionBeadId }) {
    const where = decisionBeadId
        ? ` (decision bead ${decisionBeadId})`
        : ' (the decision bead could NOT be filed, so this run has no bd human respond path for it: ' +
          'record the decision in this bead\'s notes and re-run)';
    return `awaiting an operator decision${where} raised by ${raisedBy}: ${decision.question}`;
}

// Deletes a member-side staged body file once bd has read it. Best-effort:
// a failure only leaves one temp file behind. No backticks or `$`, like the
// staging script itself, so it is inert on every member shell.
export async function removeStagedBody({ command, member, file, log = () => {} }) {
    if (!file) return;
    try {
        await command(
            `node -e "require('fs').rmSync(process.argv[1],{force:true})" "${file}"`,
            { member_name: member, silent: true, label: 'Remove staged decision body' },
        );
    } catch (err) {
        log(`NEEDS-DECISION: could not remove staged body file (non-fatal): ${err.message}`);
    }
}

// Appends a note to a bead (stage the body member-side, `bd note --file`,
// remove the staged file). Best-effort; a stop propagates.
export async function appendBeadNote({ command, member, beadId, content, label, log = () => {} }) {
    let file = null;
    try {
        file = await stageCommandBodyMemberSide({ command, member, content, label: `Stage note for ${beadId}` });
        await command(`bd note ${beadId} --file "${file}"`, { member_name: member, silent: true, label: label || `Append note to ${beadId}` });
        return true;
    } catch (err) {
        if (err && err.name === 'CancelledError') throw err;
        log(`appending a note to '${beadId}' FAILED (non-fatal): ${err && err.message}`);
        return false;
    } finally {
        await removeStagedBody({ command, member, file, log });
    }
}

// A request decision-binding.mjs screened out: it is not filed and its bead
// is not set aside. The feedback goes to the bead's notes (a later dispatch
// reads it) and to the caller's onRejected (its own feedback channel), and is
// kept on sprintState.decisionRejections for the run report.
async function rejectDecisionRequest({ sprintState, decision, raisedBy, cycle, round, screen, command, member, log, onRejected }) {
    const entry = {
        beadId: decision.beadId, raisedBy, cycle, round: Number.isInteger(round) ? round : null,
        reason: screen.reason, question: decision.question, feedback: screen.feedback,
        priorDecisionIds: (screen.priorAnswers || []).map((p) => p.decisionId),
    };
    sprintState.decisionRejections = Array.isArray(sprintState.decisionRejections) ? sprintState.decisionRejections : [];
    sprintState.decisionRejections.push(entry);
    log(
        `NEEDS-DECISION on '${decision.beadId}' from ${raisedBy} NOT filed (${screen.reason === 'engine-routing'
            ? 'an engine-routing question: operators only decide product, scope, environment or policy questions'
            : `already answered on this bead's lineage by ${entry.priorDecisionIds.join(', ')} and no newInformation given`}); ` +
        'returned to the role with feedback, the bead is not set aside.',
    );
    await appendBeadNote({
        command, member, beadId: decision.beadId, content: formatReturnedDecisionNote(decision, screen.feedback),
        label: `Append returned decision feedback to ${decision.beadId} notes`, log,
    });
    if (typeof onRejected === 'function') {
        try { onRejected(entry); } catch (err) { log(`NEEDS-DECISION rejection callback failed (non-fatal): ${err && err.message}`); }
    }
    return null;
}

// A sameAs duplicate of a pending decision on the same lineage: the bead (and
// its open blocks dependents) is set aside under THAT decision, so its one
// answer releases both; nothing new is filed for the operator. Returns the
// pending record (the bead is set aside, as for a filed decision).
async function mergeDecisionRequest({ sprintState, decision, into, raisedBy, cycle, round, command, member, scopeBeads, log }) {
    const blocked = sprintState.doctorBlockedIds;
    into.attached = Array.isArray(into.attached) ? into.attached : [];
    into.attached.push({
        beadId: decision.beadId, raisedBy, question: decision.question,
        cycle, round: Number.isInteger(round) ? round : null, raisedAt: new Date().toISOString(),
    });
    attachLineage(into, scopeBeads);
    const where = { cycle, round: Number.isInteger(round) ? round : null };
    blocked.set(decision.beadId, {
        kind: NEEDS_DECISION_KIND, blockedBy: decision.beadId,
        reason: `awaiting an operator decision (merged into ${into.decisionId}${into.decisionBeadId ? `, decision bead ${into.decisionBeadId}` : ''} on '${into.beadId}') raised by ${raisedBy}: ${decision.question}`,
        decisionId: into.decisionId, decisionBeadId: into.decisionBeadId,
        ...where,
    });
    const dependents = [];
    for (const [id, root] of openBlocksDependents([decision.beadId], scopeBeads || [])) {
        if (blocked.has(id)) continue;
        blocked.set(id, {
            kind: 'dependent', blockedBy: root,
            reason: `depends (via blocks edges) on bead '${root}', which awaits an operator decision${into.decisionBeadId ? ` (${into.decisionBeadId})` : ''}`,
            decisionId: into.decisionId,
            ...where,
        });
        dependents.push(id);
    }
    await appendBeadNote({
        command, member, beadId: decision.beadId, content: formatMergedDecisionNote(decision, into, raisedBy),
        label: `Append merged decision note to ${decision.beadId} notes`, log,
    });
    log(
        `NEEDS-DECISION on '${decision.beadId}' from ${raisedBy} merged into pending decision ${into.decisionId} ` +
        `(sameAs, same lineage as '${into.beadId}'): set aside with dependent(s) [${dependents.join(', ')}]; one operator answer releases both.`,
    );
    if (typeof sprintState.republishDecisions === 'function') {
        try { sprintState.republishDecisions(); } catch { /* publishing is best-effort */ }
    }
    return into;
}

function normalizePriority(priority) {
    const n = Number(String(priority ?? '').replace(/^P/i, ''));
    return Number.isInteger(n) && n >= 0 && n <= 4 ? n : 2;
}

/**
 * Records one NEEDS-DECISION request (see this file's header). A bead with a
 * decision already pending this run is not filed twice.
 *
 * @param {object} opts
 * @param {object} opts.sprintState
 * @param {object} opts.decision a request that passed validateDecisionRequest()
 * @param {string} opts.raisedBy e.g. "doer on member 'm1'"
 * @param {number} opts.cycle
 * @param {number|null} [opts.round]
 * @param {Function} opts.command the workflow command() seam
 * @param {string} opts.member the member whose beads clone the engine writes through
 * @param {Array<object>} [opts.scopeBeads] every in-scope bead (for blocks-edge dependents and the priority)
 * @param {Function} [opts.log]
 * @returns {Promise<object|null>} the pending-decision record, or null when one was already pending
 */
// holdsRun false: the decision is filed and its bead set aside exactly as
// always, but the run never waits for it in decision-wait (decision-wait.mjs
// holding()): it goes on with the other work or ends at the set-aside stall,
// whose text carries the question.
export async function recordPendingDecision({ sprintState, decision, raisedBy, cycle, round = null, command, member, scopeBeads = [], log = () => {}, onRejected = null, holdsRun = true }) {
    sprintState.pendingDecisions = sprintState.pendingDecisions instanceof Map ? sprintState.pendingDecisions : new Map();
    sprintState.doctorBlockedIds = sprintState.doctorBlockedIds instanceof Map ? sprintState.doctorBlockedIds : new Map();
    const pending = sprintState.pendingDecisions;
    const blocked = sprintState.doctorBlockedIds;
    const beadId = decision.beadId;
    for (const existing of pending.values()) {
        if (existing.beadId === beadId) {
            // A later decision that holds the run makes a non-holding one on the
            // same bead hold, so the run behaves as if only the later one existed.
            if (holdsRun !== false && existing.holdsRun === false) delete existing.holdsRun;
            log(`NEEDS-DECISION on '${beadId}' from ${raisedBy}: a decision is already pending for this bead (${existing.decisionId}) -- not filing a second one.`);
            return null;
        }
    }
    const workBeadRow = (scopeBeads || []).find((b) => b && String(b.id) === beadId);
    // decision-binding.mjs: an engine-routing question or a re-ask of an
    // answered decision is returned to the role; a sameAs duplicate of a
    // pending decision on the same lineage is merged into it.
    const screen = screenDecisionRequest(decision, sprintState, { parentId: workBeadRow ? workBeadRow.parent ?? null : null });
    if (screen.action === 'reject') {
        return rejectDecisionRequest({ sprintState, decision, raisedBy, cycle, round, screen, command, member, log, onRejected });
    }
    if (screen.action === 'merge') {
        if (holdsRun !== false && screen.into && screen.into.holdsRun === false) delete screen.into.holdsRun;
        return mergeDecisionRequest({ sprintState, decision, into: screen.into, raisedBy, cycle, round, command, member, scopeBeads, log });
    }
    if (screen.sameAsIgnored) {
        log(`NEEDS-DECISION on '${beadId}' from ${raisedBy}: sameAs ${JSON.stringify(screen.sameAsIgnored)} names no pending decision on this bead's lineage -- filing it as a new decision.`);
    }
    const priorAnswers = screen.priorAnswers || [];
    sprintState.decisionSeq = (Number.isInteger(sprintState.decisionSeq) ? sprintState.decisionSeq : 0) + 1;
    const decisionId = `decision-${sprintState.decisionSeq}-${beadId}`;
    const workBead = (scopeBeads || []).find((b) => b && String(b.id) === beadId);
    const priority = normalizePriority(workBead && workBead.priority);

    let decisionBeadId = await findOpenDecisionBead({ command, member, beadId, log });
    const reused = decisionBeadId !== null;
    if (reused) log(`NEEDS-DECISION on '${beadId}': reusing the open decision bead ${decisionBeadId} from an earlier run -- not filing a new one.`);
    let bodyFile = null;
    if (!reused) try {
        bodyFile = await stageCommandBodyMemberSide({
            command, member,
            content: formatDecisionRequest(decision, { raisedBy, cycle, round, priorAnswers }),
            label: `Stage decision request for ${beadId}`,
        });
        const out = await createDecisionBead({
            command, member, workBeadId: beadId, title: decisionBeadTitle(beadId), bodyFile, priority,
            labelName: DECISION_BEAD_LABEL, label: `File decision bead for ${beadId}`,
        });
        const id = String(out ?? '').trim().split(/\s+/).pop() || '';
        decisionBeadId = BEAD_ID_RE.test(id) ? id : null;
        if (!decisionBeadId) log(`NEEDS-DECISION on '${beadId}': bd create returned no bead id (${JSON.stringify(String(out ?? ''))}).`);
    } catch (err) {
        log(`NEEDS-DECISION on '${beadId}': filing the decision bead FAILED (non-fatal, the bead is still set aside): ${err.message}`);
    }
    await removeStagedBody({ command, member, file: bodyFile, log });

    let noteFile = null;
    try {
        noteFile = await stageCommandBodyMemberSide({
            command, member,
            content: formatDecisionRequest(decision, { raisedBy, cycle, round, decisionBeadId, priorAnswers }),
            label: `Stage decision note for ${beadId}`,
        });
        await command(
            `bd note ${beadId} --file "${noteFile}"`,
            { member_name: member, silent: true, label: `Append decision request to ${beadId} notes` },
        );
    } catch (err) {
        log(`NEEDS-DECISION on '${beadId}': appending the request to its notes FAILED (non-fatal): ${err.message}`);
    }
    await removeStagedBody({ command, member, file: noteFile, log });

    const record = {
        decisionId, beadId,
        question: decision.question,
        options: decision.options.map((o) => ({ id: o.id, text: o.text })),
        recommendation: decision.recommendation,
        decisionBeadId, raisedBy, cycle,
        raisedAt: new Date().toISOString(),
        round: Number.isInteger(round) ? round : null,
        notification: {},
    };
    if (decision.category) record.category = decision.category;
    if (holdsRun === false) record.holdsRun = false;
    if (decision.newInformation) record.newInformation = decision.newInformation;
    if (priorAnswers.length > 0) record.priorDecisionIds = priorAnswers.map((p) => p.decisionId);
    attachLineage(record, scopeBeads);
    pending.set(decisionId, record);

    const where = { cycle, round: record.round };
    blocked.set(beadId, {
        kind: NEEDS_DECISION_KIND, blockedBy: beadId,
        reason: needsDecisionReason({ decision, raisedBy, decisionBeadId }),
        decisionId, decisionBeadId,
        ...where,
    });
    const dependents = [];
    for (const [id, root] of openBlocksDependents([beadId], scopeBeads || [])) {
        if (blocked.has(id)) continue;
        blocked.set(id, {
            kind: 'dependent', blockedBy: root,
            reason: `depends (via blocks edges) on bead '${root}', which awaits an operator decision${decisionBeadId ? ` (${decisionBeadId})` : ''}`,
            decisionId,
            ...where,
        });
        dependents.push(id);
    }
    log(
        `NEEDS-DECISION set-aside C${cycle}${record.round !== null ? ` R${record.round}` : ''}: bead '${beadId}' awaits an operator decision ` +
        `(${decisionId}, decision bead ${decisionBeadId || 'NOT FILED'}); set aside for the rest of this run with its open dependent(s) ` +
        `[${dependents.join(', ')}] and not re-dispatched while the decision is pending. Request: ${JSON.stringify(record)}`,
    );
    // Tell the operator (decision-notify.mjs). Injected by the runner as
    // sprintState.notifyDecision; it never throws, and a failure here must
    // never change the sprint, so this guard is belt and braces.
    if (typeof sprintState.notifyDecision === 'function') {
        try {
            await sprintState.notifyDecision(record);
        } catch (err) {
            log(`NOTIFICATION FAILED for decision ${decisionId}: ${err && err.message}. The sprint continues unchanged.`);
        }
    }
    return record;
}

/**
 * Every pending decision of this run, in raise order.
 * @param {{ pendingDecisions?: Map<string, object> }|null|undefined} sprintState
 * @returns {object[]}
 */
export function collectPendingDecisions(sprintState) {
    const pending = sprintState && sprintState.pendingDecisions instanceof Map ? sprintState.pendingDecisions : new Map();
    return [...pending.values()];
}

/**
 * The reopen entries for a reviewer verdict: its `reopenIds`, plus -- for a
 * usable NEEDS-DECISION naming a bead in this review's scope -- that bead, so
 * a closed bead is reopened through the SAME guarded reopen call as every
 * other reopen of the verdict (applyGuardedReopens in
 * beads-transitions.mjs). Reopening a bead that is already open is a no-op.
 *
 * @param {{ verdict: string, reopenIds?: string[], decision?: object }} verdict
 * @param {string[]} scopeIds bead ids this review covered
 * @returns {string[]}
 */
export function reviewerReopenEntries(verdict, scopeIds, sprintState = null) {
    const entries = Array.isArray(verdict && verdict.reopenIds) ? [...verdict.reopenIds] : [];
    if (!verdict || verdict.verdict !== NEEDS_DECISION) return entries;
    const checked = validateDecisionRequest(verdict.decision);
    if (!checked.ok || !(scopeIds || []).map(String).includes(checked.decision.beadId)) return entries;
    // A request the engine will return to the reviewer (decision-binding.mjs:
    // engine routing, or a re-ask of an answered decision) is not filed, so
    // its bead is not reopened for it either.
    if (sprintState && screenDecisionRequest(checked.decision, sprintState).action === 'reject') return entries;
    if (!entries.includes(checked.decision.beadId)) entries.push(checked.decision.beadId);
    return entries;
}

/**
 * The per-bead reopen reason for a reviewer / Re-Review verdict: the
 * verdict's explicit `reopenReasons[id]` when it has one, else -- for the
 * bead a usable NEEDS-DECISION names (the one reviewerReopenEntries() adds
 * without a reopenReasons entry) -- "Needs operator decision: <question>".
 * The caller still passes the result through the sanitize/cap path.
 *
 * @param {{ verdict: string, reopenReasons?: Record<string,string>, decision?: object }} verdict
 * @param {string} id
 * @returns {string}
 */
export function reviewerReopenReason(verdict, id) {
    const explicit = verdict && verdict.reopenReasons && verdict.reopenReasons[id];
    if (explicit) return explicit;
    if (!verdict || verdict.verdict !== NEEDS_DECISION) return '';
    const checked = validateDecisionRequest(verdict.decision);
    if (!checked.ok || checked.decision.beadId !== String(id)) return '';
    return `Needs operator decision: ${checked.decision.question}`;
}

/**
 * Applies a reviewer NEEDS-DECISION verdict (per-round Review and
 * Re-Review), AFTER the caller applied the verdict's reopens with
 * reviewerReopenEntries(): the named bead must be in this review's scope and
 * open now (it was open already, or the guarded reopen just reopened it);
 * the decision is then recorded exactly as for a doer
 * (recordPendingDecision). A non-NEEDS-DECISION verdict is a no-op.
 *
 * @param {object} opts
 * @param {{ verdict: string, decision?: object }} opts.verdict
 * @param {string[]} opts.scopeIds bead ids this review covered
 * @param {Set<string>} opts.reopenedIds ids the guarded reopen actually reopened
 * @param {object} opts.sprintState
 * @param {Function} opts.command
 * @param {string} opts.member
 * @param {Function} opts.bdListScoped
 * @param {number} opts.cycle
 * @param {number|null} [opts.round]
 * @param {string} opts.site e.g. 'Review C1 R2'
 * @param {Function} [opts.log]
 * @returns {Promise<object|null>} the pending-decision record, or null
 */
export async function applyReviewerDecision({ verdict, scopeIds, reopenedIds = new Set(), sprintState, command, member, bdListScoped, cycle, round = null, site, log = () => {}, onRejected = null }) {
    if (!verdict || verdict.verdict !== NEEDS_DECISION) return null;
    const checked = validateDecisionRequest(verdict.decision);
    if (!checked.ok) {
        log(`${site}: reviewer returned NEEDS-DECISION with an unusable decision (${checked.reason}) -- nothing is set aside.`);
        return null;
    }
    const decision = checked.decision;
    if (!(scopeIds || []).map(String).includes(decision.beadId)) {
        log(`${site}: reviewer returned NEEDS-DECISION on '${decision.beadId}', which is not in this review's scope -- nothing is set aside.`);
        return null;
    }
    const reopened = reopenedIds instanceof Set && reopenedIds.has(decision.beadId);
    const scopeBeads = (await bdListScoped(''))
        .map((b) => (b && reopened && String(b.id) === decision.beadId ? { ...b, status: 'open' } : b));
    const bead = scopeBeads.find((b) => b && String(b.id) === decision.beadId);
    if (!bead) {
        log(`${site}: reviewer returned NEEDS-DECISION on '${decision.beadId}', which is not in the sprint scope -- nothing is set aside.`);
        return null;
    }
    // A request the engine returns to the reviewer was deliberately not
    // reopened (reviewerReopenEntries); it still reaches recordPendingDecision
    // so the rejection is noted and reported.
    const returned = screenDecisionRequest(decision, sprintState, { parentId: bead.parent ?? null }).action === 'reject';
    if (bead.status === 'closed' && !returned) {
        log(`${site}: reviewer returned NEEDS-DECISION on closed bead '${decision.beadId}', which the guarded reopen did not reopen -- nothing is set aside.`);
        return null;
    }
    return recordPendingDecision({
        sprintState, decision,
        raisedBy: `reviewer (${site})`,
        cycle, round, command, member, scopeBeads, log, onRejected,
    });
}

/**
 * The ids this run holds aside for a pending operator decision: the work bead
 * of every decision (kind 'needs-decision') and its open blocks-edge
 * dependents (recorded with the same decisionId). The Plan phase tells the
 * plan-reviewer these are non-blocking and does not let a finding on them
 * hold the plan back (phases/plan.mjs).
 *
 * @param {{ doctorBlockedIds?: Map<string, object> }|null|undefined} sprintState
 * @returns {Map<string, object>} id -> its set-aside entry
 */
export function decisionSetAsideEntries(sprintState) {
    const blocked = sprintState && sprintState.doctorBlockedIds instanceof Map ? sprintState.doctorBlockedIds : new Map();
    const out = new Map();
    for (const [id, entry] of blocked) {
        if (entry && (entry.kind === NEEDS_DECISION_KIND || entry.decisionId)) out.set(id, entry);
    }
    return out;
}

// The beads held aside for a pending operator decision, for the plan-reviewer
// prompt (prompts.mjs buildPlanReviewerPrompt decisionSetAside).
export function decisionSetAsideList(sprintState) {
    return [...decisionSetAsideEntries(sprintState)].map(([id, entry]) => ({
        id, decisionBeadId: entry.decisionBeadId || null, kind: entry.kind,
    }));
}

// The bead ids a non-approving verdict names: its structured `findings` ids
// when present (a held bead is often a bug or feature, absent from the
// task-level taskAssignments that extractContestedBeadIds intersects with),
// else the contested set from the deprecated notes scan.
export function namedFindingIds(verdict, extractContestedBeadIds) {
    if (Array.isArray(verdict.findings)) {
        return [...new Set(verdict.findings.map((f) => f && f.id).filter((id) => typeof id === 'string' && id.length > 0))];
    }
    return extractContestedBeadIds(verdict);
}

// True when every bead a non-approving verdict names is held aside for a
// pending decision (and it names at least one). Only the structured channel
// counts: the plan-reviewer contract carries a plan-wide objection as
// `findings: []` and every per-bead objection as a finding with that bead's
// id, so the waiver is refused when:
//   - the verdict has no structured `findings` array (a legacy verdict has
//     no way to tell a held-bead finding from a plan-wide one);
//   - `findings` is empty (a plan-wide objection);
//   - a finding names any id that is not a held bead (another bead, or a
//     plan-level id); or
//   - the notes name an assigned task that is not held (an objection on
//     another bead that was left out of `findings`).
// Free prose in the notes ("x is held; otherwise the plan looks good") is
// narration and never refuses the waiver: refusing it would re-reject the
// same verdict every round and end in a plan rejection instead of the
// decision wait.
export function onlyDecisionSetAsideFindings(verdict, sprintState, extractContestedBeadIds, extraHeldIds = null) {
    if (!verdict || verdict.dispatchFailed) return false;
    const held = decisionSetAsideEntries(sprintState);
    // Beads held by an OPEN decision/human bead in scope (operatorHeldBeadIds),
    // not only the ones this run's sprintState set aside.
    if (extraHeldIds) for (const id of extraHeldIds) if (!held.has(id)) held.set(id, { kind: 'open-decision-bead' });
    if (held.size === 0) return false;
    if (!Array.isArray(verdict.findings)) return false;
    const named = namedFindingIds(verdict, extractContestedBeadIds);
    if (!(named.length > 0 && named.every((id) => held.has(id)))) return false;
    return !notesNameOtherAssignedTask(verdict, held);
}

function idPattern(id) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // An id never matches inside a longer id: not after an id character,
    // not before one, and not before a dotted child suffix (`x-1` vs `x-1.2`).
    return new RegExp(`(?:^|[^A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9])`);
}

// Whether the verdict's notes name an assigned task that is not held.
function notesNameOtherAssignedTask(verdict, held) {
    const notes = typeof verdict.notes === 'string' ? verdict.notes : '';
    const assigned = Array.isArray(verdict.taskAssignments)
        ? verdict.taskAssignments.map((a) => a && a.id).filter((id) => typeof id === 'string' && id.length > 0 && !held.has(id))
        : [];
    return assigned.some((id) => idPattern(id).test(notes));
}

// Every top-level JSON object in `text`, in order of appearance: a scan that
// is string-aware (braces inside JSON strings do not count), so prose or a
// fenced block around the planner's JSON result does not hide it.
function jsonObjectsIn(text) {
    const found = [];
    const s = String(text ?? '');
    let i = 0;
    while (i < s.length) {
        const start = s.indexOf('{', i);
        if (start < 0) break;
        let depth = 0;
        let inString = false;
        let escaped = false;
        let end = -1;
        for (let j = start; j < s.length; j++) {
            const c = s[j];
            if (inString) {
                if (escaped) escaped = false;
                else if (c === '\\') escaped = true;
                else if (c === '"') inString = false;
                continue;
            }
            if (c === '"') inString = true;
            else if (c === '{') depth++;
            else if (c === '}') {
                depth--;
                if (depth === 0) { end = j; break; }
            }
        }
        if (end < 0) break;
        try {
            const parsed = JSON.parse(s.slice(start, end + 1));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                found.push(parsed);
                i = end + 1;
                continue;
            }
        } catch { /* not JSON from this brace: try the next one */ }
        i = start + 1;
    }
    return found;
}

/**
 * Reads the planner's structured result (planner-output.json) out of its
 * dispatch value: normally the validated object, taken as is. A planner whose
 * reply never validated still counts as having planned (role-policies.mjs
 * unvalidatedTextFallback), and then the value is the list of its replies,
 * oldest first, each read on its own so one broken reply cannot hide another:
 * the newest `decision` wins, else the newest known `status`. For one text, returns
 * the LAST object that carries a `decision` key, else the last object that
 * carries a `status`, else null. Never throws.
 *
 * @param {unknown} value
 * @returns {object|null}
 */
export function parsePlannerReport(value) {
    if (Array.isArray(value)) {
        const reports = value.filter((v) => typeof v === 'string').map(parsePlannerReport).filter(Boolean).reverse();
        return reports.find((r) => 'decision' in r) || reports.find((r) => r.status === 'OK' || r.status === 'BLOCKED') || null;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value !== 'string') return null;
    const objects = jsonObjectsIn(value);
    for (let k = objects.length - 1; k >= 0; k--) if ('decision' in objects[k]) return objects[k];
    for (let k = objects.length - 1; k >= 0; k--) if ('status' in objects[k]) return objects[k];
    return null;
}

/**
 * Applies a planner decision (planner-output.json `decision`): when the
 * planner's result carries one, it must validate against the planner output
 * contract (contracts.mjs plannerReport -- the same decision shape as the
 * doer's) and validateDecisionRequest(), and name a bead that is in the
 * sprint scope and not closed. The decision is then recorded exactly as for a
 * doer or reviewer (recordPendingDecision): a separate decision bead, the
 * request appended to the work bead's notes, the work bead (never labelled
 * human) and its open blocks dependents set aside, and the run pauses for an
 * answer once only set-aside work remains. A result without a decision is a
 * no-op, so a planner that returns none behaves exactly as before.
 *
 * @param {object} opts
 * @param {unknown} opts.value the planner dispatch value (reply text or object)
 * @param {object} opts.sprintState
 * @param {Function} opts.command
 * @param {string} opts.member the member whose beads clone the engine writes through
 * @param {Function} opts.bdListScoped
 * @param {number} opts.cycle
 * @param {number|null} [opts.round]
 * @param {string} opts.site e.g. 'Plan C1 R1'
 * @param {Function} [opts.log]
 * @returns {Promise<object|null>} the pending-decision record, or null
 */
export async function applyPlannerDecision({ value, sprintState, command, member, bdListScoped, cycle, round = null, site, log = () => {}, onRejected = null }) {
    const report = parsePlannerReport(value);
    if (!report || report.decision === undefined || report.decision === null) return null;
    const contract = validateVerdict('plannerReport', report);
    if (!contract.valid) {
        log(`${site}: planner returned a decision that does not match its output contract (${JSON.stringify(contract.errors)}) -- nothing is set aside.`);
        return null;
    }
    const checked = validateDecisionRequest(report.decision);
    if (!checked.ok) {
        log(`${site}: planner returned an unusable decision (${checked.reason}) -- nothing is set aside.`);
        return null;
    }
    const decision = checked.decision;
    const scopeBeads = typeof bdListScoped === 'function' ? await bdListScoped('') : [];
    const bead = (scopeBeads || []).find((b) => b && String(b.id) === decision.beadId);
    if (!bead) {
        log(`${site}: planner returned a decision on '${decision.beadId}', which is not in the sprint scope -- nothing is set aside.`);
        return null;
    }
    if (bead.status === 'closed') {
        log(`${site}: planner returned a decision on closed bead '${decision.beadId}' -- nothing is set aside.`);
        return null;
    }
    return recordPendingDecision({
        sprintState, decision,
        raisedBy: `planner (${site})`,
        cycle, round, command, member, scopeBeads, log, onRejected,
    });
}

// ---------------------------------------------------------------------------
// Operator-blocked planning (planner BLOCKED, open decision gates)
// ---------------------------------------------------------------------------

/**
 * The decision request filed when a planner returns status BLOCKED without a
 * usable decision object of its own: the question is the planner's notes, the
 * bead is the first in-scope target issue, and the options are the two ways an
 * operator can unblock planning.
 *
 * @param {{ notes?: string }|null|undefined} report parsed planner result
 * @param {string[]} targetIssues the sprint's target issue ids
 * @returns {{ ok: true, decision: object } | { ok: false, reason: string }}
 */
export function plannerBlockedDecisionRequest(report, targetIssues) {
    const notes = report && typeof report.notes === 'string' ? report.notes.trim() : '';
    const beadId = Array.isArray(targetIssues) ? targetIssues.find((id) => typeof id === 'string' && id) : undefined;
    return validateDecisionRequest({
        beadId,
        question: notes || 'The planner reported that planning is blocked on an operator input but gave no detail.',
        options: [
            { id: 'answer', text: 'Answer the question above (for a secret: say that it is available, never its value); planning then runs again with it.' },
            { id: 'drop', text: 'Drop the blocked scope from this sprint (say which beads); planning then runs again without it.' },
        ],
        recommendation: 'answer, because planning cannot go on without the missing input.',
    });
}

/** True for a bead that is itself an operator decision gate (decision type or human label). */
function isDecisionGateBead(b) {
    if (!b) return false;
    if (b.issue_type === 'decision') return true;
    return Array.isArray(b.labels) && b.labels.includes(DECISION_BEAD_LABEL);
}

function depTargets(b, types) {
    const deps = b && Array.isArray(b.dependencies) ? b.dependencies : [];
    const out = [];
    for (const d of deps) {
        if (!d || typeof d !== 'object') continue;
        // Explicit types only: an untyped edge is never assumed to be one of
        // `types` (it could be any relation, parent-child included).
        const type = d.type ?? d.dependency_type;
        if (!types.includes(type)) continue;
        const id = d.depends_on_id ?? d.id;
        if (id !== undefined && id !== null && id !== '') out.push(String(id));
    }
    return out;
}

/**
 * The ids of in-scope beads held by an OPEN operator decision gate: beads a
 * sprintState decision set-aside names, beads an open decision/human bead was
 * discovered from (its only holding edge -- a gate's own blocks deps are its
 * prerequisites, not beads it holds), beads blocked (blocks edge, directly or transitively) by
 * an open gate or a held bead, and any parent whose open children are all
 * held. Gate beads themselves are not included.
 *
 * A decision bead is linked to its work bead by a discovered-from edge, which
 * the sprint scope walk does not follow, so the gates are read from `allBeads`
 * (every bead in the database; defaults to the scope listing).
 *
 * @param {Array<object>} scopeBeads in-scope beads, any status
 * @param {object} [sprintState]
 * @param {Array<object>} [allBeads] every bead, any status, to find open gates in
 * @returns {{ gateIds: Set<string>, heldIds: Set<string> }}
 */
export function operatorHeldBeadIds(scopeBeads, sprintState, allBeads = null) {
    const scope = Array.isArray(scopeBeads) ? scopeBeads.filter((b) => b && b.id !== undefined && b.id !== null) : [];
    const open = scope.filter((b) => b.status !== 'closed');
    const everyBead = Array.isArray(allBeads) ? allBeads.filter((b) => b && b.id !== undefined && b.id !== null) : scope;
    const openGates = everyBead.filter((b) => b.status !== 'closed' && isDecisionGateBead(b));
    const gateIds = new Set(openGates.map((b) => String(b.id)));
    const held = new Set(decisionSetAsideEntries(sprintState).keys());
    // Only a gate's discovered-from edge names the work it holds. A gate's own
    // `blocks` deps are ITS prerequisites (a {depends_on_id: X, type: 'blocks'}
    // row on bead A means X blocks A), so a gate waiting on ready work must
    // not hold that work; beads blocked BY a gate are found below through
    // openBlocksDependents. `related` carries no holding meaning either.
    for (const g of openGates) {
        for (const id of depTargets(g, ['discovered-from'])) held.add(id);
    }
    for (const id of gateIds) held.delete(id);
    // Beads blocked by a gate or by a held bead.
    for (const [id] of openBlocksDependents([...gateIds, ...held], open)) held.add(id);
    for (const id of gateIds) held.delete(id);
    // A parent whose open children are all held is held (to a fixpoint).
    const children = new Map();
    for (const b of open) {
        const parent = b.parent ?? depTargets(b, ['parent-child'])[0];
        if (parent === undefined || parent === null || parent === '') continue;
        const key = String(parent);
        if (!children.has(key)) children.set(key, []);
        children.get(key).push(String(b.id));
    }
    for (let changed = true; changed;) {
        changed = false;
        for (const [parent, kids] of children) {
            if (held.has(parent) || gateIds.has(parent)) continue;
            if (!open.some((b) => String(b.id) === parent)) continue;
            if (kids.every((k) => held.has(k) || gateIds.has(k))) { held.add(parent); changed = true; }
        }
    }
    return { gateIds, heldIds: held };
}

/**
 * Pure: true when the in-scope open work is non-empty and every open work bead
 * is held by an open operator decision gate (decision/human beads themselves,
 * and deferred beads, are not work). A planner dispatched against such a scope
 * can only come back BLOCKED.
 *
 * @param {Array<object>} scopeBeads
 * @param {object} [sprintState]
 * @param {Array<object>} [allBeads] every bead, to find open gates in
 * @returns {{ gated: boolean, heldIds: string[], gateIds: string[] }}
 */
export function allRemainingWorkOperatorGated(scopeBeads, sprintState, allBeads = null) {
    const { gateIds, heldIds } = operatorHeldBeadIds(scopeBeads, sprintState, allBeads);
    const work = (Array.isArray(scopeBeads) ? scopeBeads : [])
        .filter((b) => b && b.id !== undefined && b.status !== 'closed' && b.status !== 'deferred' && !gateIds.has(String(b.id)));
    const gated = work.length > 0 && work.every((b) => heldIds.has(String(b.id)));
    return { gated, heldIds: [...heldIds], gateIds: [...gateIds] };
}

/**
 * The planner feedback after an operator answered the question that blocked
 * planning. Generic text only.
 * @param {Array<{ question?: string, answer?: string }>} answers
 * @returns {string}
 */
export function plannerFeedbackAfterAnswer(answers) {
    const list = Array.isArray(answers) ? answers : [];
    const parts = list.map((a) => `Question: ${a && a.question ? a.question : '(not recorded)'}\nOperator answer: ${a && a.answer ? a.answer : '(none)'}`);
    return `An operator answered the question that blocked planning. Plan again using the answer.\n\n${parts.join('\n\n')}`;
}
