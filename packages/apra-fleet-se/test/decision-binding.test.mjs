// Operator decisions are binding, not re-asked, merged and actionable
// (fleet-sprint/decision-binding.mjs), plus the decisions.mjs /
// decision-wait.mjs / prompts.mjs / viewer seams that apply those rules.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    computeLineage, attachLineage, screenDecisionRequest, isEngineRoutingRequest, operatorDecisionsBlock,
    withOperatorDecisions, decisionReworkLift, reopenClosedDecisionSubjects, markDecisionsDelivered, refreshDecisionLineage,
    decisionReopenCommand,
    formatPlannerReworkClause, DECISION_AWARE_ROLES,
} from '../fleet-sprint/decision-binding.mjs';
import { validateDecisionRequest, recordPendingDecision, reviewerReopenEntries, formatDecisionRequest } from '../fleet-sprint/decisions.mjs';
import { createDecisionWait } from '../fleet-sprint/decision-wait.mjs';
import { buildPlannerPrompt, buildPlanReviewerPrompt } from '../fleet-sprint/prompts.mjs';
import { renderDecisionsBannerHtml, composeDecisionAnswer } from '../fleet-sprint/viewer-extensions.mjs';
import { validateVerdict } from '../fleet-sprint/contracts.mjs';
import { markLiveHtmlReadOnly } from '../src/supervisor/proxy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// A small tree: epic E with feature F (tasks T1, T2) and task T3; a second
// root R with task U1 (unrelated lineage).
const BEADS = [
    { id: 'E', status: 'open' },
    { id: 'F', parent: 'E', status: 'open' },
    { id: 'T1', parent: 'F', status: 'open' },
    { id: 'T2', parent: 'F', status: 'open' },
    { id: 'T3', parent: 'E', status: 'open' },
    { id: 'R', status: 'open' },
    { id: 'U1', parent: 'R', status: 'open' },
];

const OPTIONS = [{ id: 'a', text: 'Hard delete the row.' }, { id: 'b', text: 'Soft delete with a deleted flag.' }];
const req = (beadId, extra = {}) => ({ beadId, question: `How should ${beadId} delete a note?`, options: OPTIONS, recommendation: 'b, it can be undone.', ...extra });

function answered(id, beadId, answer = 'b', extra = {}) {
    return attachLineage({
        decisionId: id, beadId, decisionBeadId: `${id}-bead`, question: `How should ${beadId} delete a note?`,
        options: OPTIONS, recommendation: 'b', answer, answeredAt: '2026-01-02T00:00:00.000Z', ...extra,
    }, BEADS);
}

function stateWith({ answeredList = [], pendingList = [] } = {}) {
    return {
        answeredDecisions: new Map(answeredList.map((r) => [r.decisionId, r])),
        pendingDecisions: new Map(pendingList.map((r) => [r.decisionId, r])),
        doctorBlockedIds: new Map(),
    };
}

/** A command() seam that records every command and answers staging calls. */
function fakeCommand() {
    const commands = [];
    const command = async (cmd) => {
        commands.push(cmd);
        if (cmd.startsWith('node -e')) return '/tmp/staged.txt';
        if (cmd.startsWith('bd create')) return 'X-dec';
        if (cmd.startsWith('bd list')) return '[]';
        return '';
    };
    return { command, commands };
}

describe('lineage', () => {
    test('subjects, ancestors, descendants, parents and family', () => {
        const l = computeLineage(['F'], BEADS);
        assert.deepEqual(l.ancestorIds, ['E']);
        assert.deepEqual(l.descendantIds.sort(), ['T1', 'T2']);
        assert.deepEqual(l.parentIds, ['E']);
        assert.deepEqual(l.familyIds.sort(), ['E', 'F', 'T1', 'T2', 'T3']);
        const t = computeLineage(['T1'], BEADS);
        assert.deepEqual(t.ancestorIds.sort(), ['E', 'F']);
        assert.ok(t.familyIds.includes('T2'), 'a sibling is in the family');
        assert.ok(!t.familyIds.includes('T3'), 'a cousin under the epic is not');
        assert.ok(!t.familyIds.includes('U1'), 'another root is not');
    });

    test('refreshDecisionLineage adds beads created after the decision (e.g. rework tasks)', () => {
        const rec = answered('d1', 'F');
        const state = stateWith({ answeredList: [rec] });
        refreshDecisionLineage(state, [...BEADS, { id: 'T9', parent: 'F', status: 'open' }]);
        assert.ok(rec.lineage.descendantIds.includes('T9'));
    });
});

describe('validateDecisionRequest optional fields', () => {
    test('category, sameAs and newInformation are kept (trimmed) only when present', () => {
        assert.deepEqual(Object.keys(validateDecisionRequest(req('T1')).decision).sort(), ['beadId', 'options', 'question', 'recommendation']);
        const v = validateDecisionRequest(req('T1', { category: ' Product ', sameAs: ' decision-1-T2 ', newInformation: ' new facts ' }));
        assert.equal(v.decision.category, 'product');
        assert.equal(v.decision.sameAs, 'decision-1-T2');
        assert.equal(v.decision.newInformation, 'new facts');
        assert.equal(validateDecisionRequest(req('T1', { category: 'whatever' })).ok, false);
    });

    test('contracts accept the optional fields and reject an unknown category', () => {
        const base = { status: 'NEEDS-DECISION', closedIds: [], notes: 'n' };
        assert.equal(validateVerdict('doerReport', { ...base, decision: req('T1', { category: 'environment', sameAs: 'd', newInformation: 'x' }) }).valid, true);
        assert.equal(validateVerdict('doerReport', { ...base, decision: req('T1', { category: 'nope' }) }).valid, false);
        assert.equal(validateVerdict('reviewerVerdict', { verdict: 'NEEDS-DECISION', notes: 'n', reopenIds: [], newTasks: [], decision: req('T1', { category: 'engine' }) }).valid, true);
        assert.equal(validateVerdict('plannerReport', { status: 'OK', notes: 'n', decision: req('T1', { category: 'scope' }) }).valid, true);
    });

    test('doer, reviewer and planner output schemas carry the same decision fields', () => {
        const dir = path.join(__dirname, '..', 'apra-pm', 'agents', 'schemas');
        const keys = (f) => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).properties.decision.properties).sort();
        const expected = ['beadId', 'category', 'newInformation', 'options', 'question', 'recommendation', 'sameAs'];
        for (const f of ['doer-output.json', 'reviewer-output.json', 'planner-output.json']) assert.deepEqual(keys(f), expected, f);
        const cat = JSON.parse(fs.readFileSync(path.join(dir, 'doer-output.json'), 'utf8')).properties.decision.properties.category.enum;
        assert.deepEqual(cat, ['product', 'scope', 'environment', 'policy', 'engine']);
    });
});

describe('screenDecisionRequest', () => {
    test('engine routing: category engine/routing or verify-route vocabulary is rejected', () => {
        const state = stateWith();
        assert.equal(screenDecisionRequest(validateDecisionRequest(req('T1', { category: 'engine' })).decision, state).action, 'reject');
        assert.equal(isEngineRoutingRequest({ question: 'q', options: [{ id: 'a', text: 'Lift the verify-route exclusion and add a rework lane' }, { id: 'b', text: 'Run integ' }] }), true);
        assert.equal(isEngineRoutingRequest(req('T1', { category: 'product' })), false, 'a product question with ordinary words passes');
        assert.equal(isEngineRoutingRequest({ question: 'Which integration test environment should the suite run against?', options: OPTIONS }), false, 'an environment question is not engine routing');
        // A product question about a target's own "/verify route" reaches the operator.
        assert.equal(isEngineRoutingRequest({ question: 'Should the /verify route return 404 or 410 for an expired link?', options: OPTIONS }), false);
        assert.equal(isEngineRoutingRequest({ question: 'q', category: 'product', options: [{ id: 'a', text: 'Keep the verify-route exclusion' }, { id: 'b', text: 'x' }] }), false, 'a declared category is judged by itself');
    });

    test('an ancestor is NOT suppressed: an answer on a task does not settle a question on its epic', () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1')] });
        assert.equal(screenDecisionRequest(req('F'), state).action, 'file');
        assert.equal(screenDecisionRequest(req('E'), state).action, 'file');
    });

    test('an answer on a sprint root settles only the root itself, not every question below it', () => {
        const state = { ...stateWith({ answeredList: [answered('d1', 'E')] }), decisionRootIds: new Set(['E']) };
        assert.equal(screenDecisionRequest(req('E'), state).action, 'reject', 'the root itself');
        for (const id of ['F', 'T1', 'T3']) assert.equal(screenDecisionRequest(req(id), state).action, 'file', id);
    });

    test('no re-ask: the subject and a descendant of an answered decision are rejected without newInformation', () => {
        const state = stateWith({ answeredList: [answered('d1', 'F')] });
        for (const id of ['F', 'T1', 'T2']) {
            const s = screenDecisionRequest(req(id), state);
            assert.equal(s.action, 'reject', id);
            assert.equal(s.reason, 'already-answered');
            assert.match(s.feedback, /binding/);
            assert.match(s.feedback, /operator answer: b/);
        }
    });

    test('a sibling or an unrelated bead is NOT suppressed (no false positive)', () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1')] });
        assert.equal(screenDecisionRequest(req('T2'), state).action, 'file', 'sibling: a different question may be legitimate');
        assert.equal(screenDecisionRequest(req('T3'), state).action, 'file', 'cousin');
        assert.equal(screenDecisionRequest(req('U1'), state).action, 'file', 'other root');
    });

    test('newInformation files the re-ask with the earlier answer attached', () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1')] });
        const s = screenDecisionRequest(validateDecisionRequest(req('T1', { newInformation: 'The storage layer cannot keep deleted rows.' })).decision, state);
        assert.equal(s.action, 'file');
        assert.deepEqual(s.priorAnswers.map((p) => p.decisionId), ['d1']);
        const text = formatDecisionRequest(validateDecisionRequest(req('T1', { newInformation: 'The storage layer cannot keep deleted rows.' })).decision, { priorAnswers: s.priorAnswers });
        assert.match(text, /Earlier operator answer\(s\)/);
        assert.match(text, /operator answer: b/);
        assert.match(text, /The storage layer cannot keep deleted rows\./);
    });

    test('merge: sameAs naming a pending decision on the same lineage (sibling) merges; elsewhere it is filed', () => {
        const pend = attachLineage({ decisionId: 'decision-1-T1', beadId: 'T1', decisionBeadId: 'T1-dec', question: 'q', options: OPTIONS, recommendation: 'a' }, BEADS);
        const state = stateWith({ pendingList: [pend] });
        assert.equal(screenDecisionRequest({ ...req('T2'), sameAs: 'decision-1-T1' }, state, { parentId: 'F' }).action, 'merge');
        assert.equal(screenDecisionRequest({ ...req('T2'), sameAs: 'T1-dec' }, state, { parentId: 'F' }).action, 'merge', 'by decision bead id');
        const other = screenDecisionRequest({ ...req('U1'), sameAs: 'decision-1-T1' }, state, { parentId: 'R' });
        assert.equal(other.action, 'file', 'another lineage is never merged');
        assert.equal(other.sameAsIgnored, 'decision-1-T1');
        assert.equal(screenDecisionRequest({ ...req('T2'), sameAs: 'decision-9-zz' }, state, { parentId: 'F' }).action, 'file');
        assert.equal(screenDecisionRequest(req('T2'), state, { parentId: 'F' }).action, 'file', 'without sameAs nothing is merged (no fuzzy matching)');
    });
});

describe('the operator decisions block', () => {
    test('bead-scoped dispatches get only decisions whose family holds one of their beads; sprint-wide get all', () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1', 'b -- keep an undo window of 30 days'), answered('d2', 'U1', 'a')] });
        const forT2 = operatorDecisionsBlock(state, ['T2']);
        assert.match(forT2, /OPERATOR DECISIONS \(binding\)/);
        assert.match(forT2, /decision d1 \(decision bead d1-bead\) on T1/);
        assert.match(forT2, /answer: b -- keep an undo window of 30 days/);
        assert.match(forT2, /overrides any bead text/);
        assert.doesNotMatch(forT2, /decision d2/);
        assert.equal(operatorDecisionsBlock(state, ['T3']), '', 'a cousin is outside the family');
        const all = operatorDecisionsBlock(state, null);
        assert.match(all, /decision d1/);
        assert.match(all, /decision d2/);
    });

    test('pending decisions are listed so a role can set sameAs', () => {
        const pend = attachLineage({ decisionId: 'decision-1-T1', beadId: 'T1', decisionBeadId: 'T1-dec', question: 'Which retention?', options: OPTIONS, recommendation: 'a' }, BEADS);
        const block = operatorDecisionsBlock(stateWith({ pendingList: [pend] }), ['T2']);
        assert.match(block, /OPERATOR DECISIONS PENDING/);
        assert.match(block, /sameAs/);
        assert.match(block, /decision-1-T1/);
    });

    test('withOperatorDecisions is a no-op without decisions and for roles that are not decision-aware', () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1')] });
        assert.equal(withOperatorDecisions('P', { sprintState: stateWith(), role: 'doer', beadIds: ['T1'] }), 'P');
        assert.equal(withOperatorDecisions('P', { sprintState: state, role: 'harvester', beadIds: null }), 'P');
        for (const role of ['planner', 'plan-reviewer', 'doer', 'reviewer', 'integ-test-runner', 'final-review']) {
            assert.ok(DECISION_AWARE_ROLES.has(role), role);
            assert.match(withOperatorDecisions('P', { sprintState: state, role, beadIds: role === 'doer' || role === 'reviewer' ? ['T1'] : null }), /^P\n\nOPERATOR DECISIONS/);
        }
    });
});

describe('recordPendingDecision screening', () => {
    test('a re-ask is returned: not filed, not set aside, a note appended, onRejected called', async () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1')] });
        const { command, commands } = fakeCommand();
        let rejected = null;
        const rec = await recordPendingDecision({
            sprintState: state, decision: validateDecisionRequest(req('T1')).decision, raisedBy: 'reviewer (Re-Review C2)',
            cycle: 2, command, member: 'm', scopeBeads: BEADS, onRejected: (e) => { rejected = e; },
        });
        assert.equal(rec, null);
        assert.equal(state.pendingDecisions.size, 0);
        assert.equal(state.doctorBlockedIds.size, 0);
        assert.equal(rejected.reason, 'already-answered');
        assert.ok(commands.some((c) => c.startsWith('bd note T1 --file')), 'the feedback is noted on the bead');
        assert.ok(!commands.some((c) => c.startsWith('bd create')), 'nothing filed for the operator');
        assert.equal(state.decisionRejections.length, 1);
    });

    test('an engine-routing request is returned the same way', async () => {
        const state = stateWith();
        const { command, commands } = fakeCommand();
        const rec = await recordPendingDecision({
            sprintState: state, decision: validateDecisionRequest(req('E', { category: 'engine' })).decision, raisedBy: 'planner (Plan C3 R3)',
            cycle: 3, command, member: 'm', scopeBeads: BEADS,
        });
        assert.equal(rec, null);
        assert.ok(!commands.some((c) => c.startsWith('bd create')));
        assert.equal(state.decisionRejections[0].reason, 'engine-routing');
    });

    test('a sameAs duplicate is merged: set aside under the pending decision, nothing new filed', async () => {
        const state = stateWith();
        const { command, commands } = fakeCommand();
        const first = await recordPendingDecision({ sprintState: state, decision: validateDecisionRequest(req('T1')).decision, raisedBy: 'reviewer', cycle: 1, command, member: 'm', scopeBeads: BEADS });
        assert.ok(first && first.decisionBeadId === 'X-dec');
        const creates = commands.filter((c) => c.startsWith('bd create')).length;
        const merged = await recordPendingDecision({
            sprintState: state, decision: validateDecisionRequest(req('T2', { sameAs: first.decisionId })).decision, raisedBy: 'doer', cycle: 1,
            command, member: 'm', scopeBeads: BEADS,
        });
        assert.equal(merged, first, 'the pending record is returned');
        assert.equal(commands.filter((c) => c.startsWith('bd create')).length, creates, 'no second decision bead');
        assert.equal(state.pendingDecisions.size, 1);
        assert.deepEqual(first.attached.map((a) => a.beadId), ['T2']);
        assert.equal(state.doctorBlockedIds.get('T2').decisionId, first.decisionId);
        assert.ok(commands.some((c) => c.startsWith('bd note T2 --file')));
    });

    test('reviewerReopenEntries does not reopen a bead for a request that will be returned', () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1')] });
        const verdict = { verdict: 'NEEDS-DECISION', reopenIds: [], decision: req('T1') };
        assert.deepEqual(reviewerReopenEntries(verdict, ['T1'], state), []);
        assert.deepEqual(reviewerReopenEntries(verdict, ['T1']), ['T1'], 'unchanged without sprintState');
        assert.deepEqual(reviewerReopenEntries({ ...verdict, decision: req('T1', { newInformation: 'new facts' }) }, ['T1'], state), ['T1']);
    });
});

describe('applying an answer', () => {
    test('notes the subject, every merged bead and every in-scope ancestor; one answer releases the merged bead', async () => {
        const state = stateWith();
        const { command, commands } = fakeCommand();
        const first = await recordPendingDecision({ sprintState: state, decision: validateDecisionRequest(req('T1')).decision, raisedBy: 'reviewer', cycle: 1, command, member: 'm', scopeBeads: BEADS });
        await recordPendingDecision({ sprintState: state, decision: validateDecisionRequest(req('T2', { sameAs: first.decisionId })).decision, raisedBy: 'doer', cycle: 1, command, member: 'm', scopeBeads: BEADS });
        const wait = createDecisionWait({
            sprintState: state, requestPause: () => {}, requestResume: async () => {}, command, member: 'm',
            pullBeads: async () => {}, pushBeads: async () => {}, pollIntervalMs: 60_000, readPollIntervalMs: 60_000,
        });
        await wait.recordDecisionAnswer(first.decisionId, 'b -- keep 30 days');
        const applied = await wait.applyRecordedAnswers();
        assert.equal(applied.length, 1);
        for (const id of ['T1', 'T2', 'F', 'E']) assert.ok(commands.some((c) => c.startsWith(`bd note ${id} --file`)), `note on ${id}`);
        assert.equal(state.doctorBlockedIds.size, 0, 'both beads released');
        assert.ok(applied[0].released.includes('T2'));
        assert.equal(state.answeredDecisions.get(first.decisionId).answer, 'b -- keep 30 days');
    });

    test('the published pending decision carries recordedAnswer and attached beads', async () => {
        const state = stateWith();
        const { command } = fakeCommand();
        const published = [];
        const first = await recordPendingDecision({ sprintState: state, decision: validateDecisionRequest(req('T1')).decision, raisedBy: 'reviewer', cycle: 1, command, member: 'm', scopeBeads: BEADS });
        await recordPendingDecision({ sprintState: state, decision: validateDecisionRequest(req('T2', { sameAs: first.decisionId })).decision, raisedBy: 'doer', cycle: 1, command, member: 'm', scopeBeads: BEADS });
        const wait = createDecisionWait({ sprintState: state, requestPause: () => {}, requestResume: async () => {}, command, member: 'm', publishState: (ns, d) => published.push(d) });
        await wait.recordDecisionAnswer(first.decisionId, 'a');
        const last = published[published.length - 1].pending[0];
        assert.equal(last.answerRecorded, true);
        assert.equal(last.recordedAnswer, 'a');
        assert.deepEqual(last.attached.map((a) => a.beadId), ['T2']);
    });
});

describe('rework after an answer (no deadlock)', () => {
    test('a verify-routed subject or ancestor is lifted for the first plan after the answer, for that cycle only', () => {
        const rec = answered('d1', 'T1');
        const state = stateWith({ answeredList: [rec] });
        const lift = decisionReworkLift(state, ['F', 'E', 'U1'], 3);
        assert.deepEqual(lift.liftIds.sort(), ['E', 'F']);
        assert.equal(lift.entries[0].decisionId, 'd1');
        assert.deepEqual(decisionReworkLift(state, ['F', 'E'], 3).liftIds.sort(), ['E', 'F'], 'a later round of the same cycle keeps it');
        assert.deepEqual(decisionReworkLift(state, ['F', 'E'], 4).liftIds, [], 'not again in a later cycle');
        const clause = formatPlannerReworkClause(lift.entries);
        assert.match(clause, /OPERATOR DECISION REWORK/);
        assert.match(clause, /overrides\s+the verify-route exclusion/);
        assert.match(clause, /Never ask the operator how to route this/);
    });

    test('planner and plan-reviewer prompts carry the rework clause and drop the lifted beads from the exclusion', () => {
        const entries = [{ beadIds: ['E'], decisionId: 'd1', decisionBeadId: 'd1-bead', question: 'q', answer: 'c' }];
        const planner = buildPlannerPrompt({ isDeltaCycle: true, targetIssues: ['E'], goal: 'P1', feedback: null, verifyExcluded: [], decisionRework: entries });
        assert.match(planner, /OPERATOR DECISION REWORK/);
        assert.doesNotMatch(planner, /VERIFY-ROUTE EXCLUSION/);
        const reviewer = buildPlanReviewerPrompt({ targetIssues: ['E'], goal: 'P1', decisionRework: entries });
        assert.match(reviewer, /OPERATOR DECISION REWORK/);
        assert.match(reviewer, /expected and valid/);
        assert.doesNotMatch(buildPlannerPrompt({ isDeltaCycle: true, targetIssues: ['E'], goal: 'P1', feedback: null }), /OPERATOR DECISION REWORK/, 'absent without entries');
    });

    test('a closed subject no dispatch carried the answer to is reopened once; one a reviewer saw it on is left alone', async () => {
        const rec = answered('d1', 'T1', 'c');
        const state = stateWith({ answeredList: [rec] });
        const beads = BEADS.map((b) => (b.id === 'T1' || b.id === 'F' ? { ...b, status: 'closed' } : b));
        markDecisionsDelivered(state, 'planner', ['T1']);
        markDecisionsDelivered(state, 'reviewer', ['F']);
        const { command, commands } = fakeCommand();
        const reopened = await reopenClosedDecisionSubjects({ sprintState: state, beads, command, member: 'm' });
        assert.deepEqual(reopened, ['T1'], 'a planner dispatch does not settle a bead; a reviewer dispatch does');
        assert.ok(commands.some((c) => c.startsWith('bd update T1 --status=open --append-notes')));
        assert.deepEqual(await reopenClosedDecisionSubjects({ sprintState: state, beads, command, member: 'm' }), [], 'once per decision');
    });

    test('a sprint-wide integ dispatch settles the ancestors it verifies, never a closed subject', async () => {
        const rec = answered('d1', 'T1', 'c');
        const state = stateWith({ answeredList: [rec] });
        const beads = BEADS.map((b) => (b.id === 'T1' || b.id === 'F' ? { ...b, status: 'closed' } : b));
        markDecisionsDelivered(state, 'integ-test-runner', null);
        const { command } = fakeCommand();
        assert.deepEqual(await reopenClosedDecisionSubjects({ sprintState: state, beads, command, member: 'm' }), ['T1']);
    });

    test('an injected guarded reopen receives the entries and decides what is reopened', async () => {
        const state = stateWith({ answeredList: [answered('d1', 'T1')] });
        const beads = BEADS.map((b) => (b.id === 'T1' ? { ...b, status: 'closed' } : b));
        const { command, commands } = fakeCommand();
        let got = null;
        const out = await reopenClosedDecisionSubjects({ sprintState: state, beads, command, member: 'm', reopen: async (entries) => { got = entries; return []; } });
        assert.deepEqual(out, [], 'the guard refused it');
        assert.deepEqual(got.map((e) => e.id), ['T1']);
        assert.ok(decisionReopenCommand(got[0]).cmd.startsWith('bd update T1 --status=open --append-notes "[fleet-sprint] Reopened -- operator decision d1'));
        assert.equal(commands.length, 0, 'nothing reopened directly');
    });
});

describe('banner rendering', () => {
    const data = (extra = {}) => ({ state: 'paused-awaiting-decision', pending: [{ decisionId: 'd1', beadId: 'T1', question: 'Hard or soft delete?', options: OPTIONS, recommendation: 'b, it can be undone.', ...extra }] });

    test('form with option cards, the recommended option marked, and a free-text box', () => {
        const html = renderDecisionsBannerHtml(data());
        assert.match(html, /<form data-decision-form="d1"/);
        assert.match(html, /data-decision-option="b" class="fsd-opt" data-recommended="true"/);
        assert.equal((html.match(/data-recommended/g) || []).length, 1);
        assert.match(html, /<textarea[^>]*name="text"/);
        assert.match(html, /font-size:1[4-6]px/);
        assert.doesNotMatch(html, /https?:\/\//, 'no external assets');
        assert.doesNotMatch(html, /[^\x00-\x7f]/, 'ASCII only');
    });

    test('answerRecorded (or a locally recorded answer) renders recorded with no form; readOnly renders no form', () => {
        const rec = renderDecisionsBannerHtml(data({ answerRecorded: true, recordedAnswer: 'b -- 30 days' }));
        assert.match(rec, /Answer recorded: b -- 30 days -- applying\.\.\./);
        assert.doesNotMatch(rec, /<form/);
        const local = renderDecisionsBannerHtml(data(), { recorded: { d1: 'a' } });
        assert.match(local, /Answer recorded: a -- applying\.\.\./);
        assert.doesNotMatch(local, /<form/);
        const ro = renderDecisionsBannerHtml(data(), { readOnly: true });
        assert.doesNotMatch(ro, /<form/);
        assert.match(ro, /Answering needs the operator role/);
        assert.match(ro, /data-decision-option="a"/);
    });

    test('composeDecisionAnswer: option, free text, or both', () => {
        assert.equal(composeDecisionAnswer('b', ''), 'b');
        assert.equal(composeDecisionAnswer('', ' my own answer '), 'my own answer');
        assert.equal(composeDecisionAnswer('b', 'keep 30 days'), 'b -- keep 30 days');
        assert.equal(composeDecisionAnswer('', ''), '');
    });

    test('the live proxy marks a read-only page body', () => {
        assert.equal(markLiveHtmlReadOnly('<html><body data-view="live">x</body>', true), '<html><body data-fleet-can-operate="0" data-view="live">x</body>');
        assert.equal(markLiveHtmlReadOnly('<body>', false), '<body>');
    });
});
