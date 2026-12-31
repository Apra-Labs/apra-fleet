import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPlanPhase } from '../fleet-sprint/phases/plan.mjs';
import { extractContestedBeadIds as realExtract } from '../fleet-sprint/newtask-text.mjs';
import { createRecordingCtx } from './helpers/dispatch-role-harness.mjs';
import { SprintBlockedOnOperatorError, SprintPlanRejectedError } from '../fleet-sprint/errors.mjs';
import { SECRET_VALUE_WARNING } from '../fleet-sprint/decisions.mjs';
import { AgentOutputError, AgentDispatchError, CancelledError } from '@apralabs/apra-fleet-workflow';

// The Plan phase driven directly (real dispatchRole engine over a recording
// ctx): a BLOCKED planner stops the loop and routes to a decision; contested
// beads held by an open decision bead are non-blocking; a genuine rejection
// is unchanged.

const NOTES = 'Planning needs the production region chosen by an operator before the DAG can be built.';

function fakeBd() {
    const commands = [];
    const command = async (cmd) => {
        commands.push(cmd);
        if (cmd.includes('rmSync')) return '';
        if (cmd.startsWith('node -e')) return `/tmp/staged-${commands.length}.txt`;
        if (cmd.startsWith('bd list')) return '[]';
        if (cmd.startsWith('bd create')) return 'x-dec\n';
        return '';
    };
    return { commands, command };
}

function harness({ responses, scope, decisionWait = null, sprintState = {}, allBeads = null, extract = null, tweakCtx = () => {} }) {
    const { ctx, rec } = createRecordingCtx({ responses });
    tweakCtx(ctx);
    const bd = fakeBd();
    const logs = [];
    const gitSync = {
        withOpenSyncBracket: async (fn) => fn(),
        syncBeadsAfter: async () => {},
        syncBeadsBefore: async () => {},
    };
    const run = () => runPlanPhase({
        phase: () => {}, log: (m) => logs.push(m), command: bd.command, dispatchCtx: ctx,
        cycle: 1, validated: { goal: 'P2', requirementsFile: null }, targetIssues: ['x-1'], requirementsContent: '',
        backlogMember: 'm', getMemberForRole: () => 'm',
        sprintState, gitSync, args: {},
        verifySetThisCycle: [], roundSessions: { resumeArgFor: () => false, record() {} },
        pendingRejectedNewTasks: [],
        resolveSettleShell: async () => '', parseBdJson: (raw) => JSON.parse(raw || '[]'),
        extractContestedBeadIds: extract || ((v) => (v && Array.isArray(v.taskAssignments)
            ? v.taskAssignments.map((a) => a.id).filter((id) => String(v.notes || '').includes(id)) : [])),
        reconcilePendingRejectedNewTasks: (p) => p, stageCommandBodyMemberSide: async () => '/tmp/n.txt',
        updateDashboard: async () => {},
        bdListScoped: async () => scope.map((b) => ({ ...b })),
        decisionWait,
        fetchAllBeads: async () => (allBeads || scope).map((b) => ({ ...b })),
    });
    return { run, rec, bd, logs, sprintState };
}

const roleDispatches = (rec, name) => rec.dispatches.filter((d) => d.options && (d.options.agent === name || d.options.role === name)).length;
const SCOPE = [{ id: 'x-1', status: 'open', priority: 1, dependencies: [] }, { id: 'x-2', status: 'open', dependencies: [] }];
const blocked = JSON.stringify({ status: 'BLOCKED', notes: NOTES });
const changesNeeded = (ids, findings) => ({
    verdict: 'CHANGES_NEEDED', notes: `${ids.join(' ')} need work.`,
    taskAssignments: [{ id: 'x-1', bucket: 'S', model: 'standard' }, { id: 'x-2', bucket: 'S', model: 'standard' }, { id: 'x-3', bucket: 'S', model: 'standard' }],
    findings,
});

test('planner BLOCKED, no pause channel: one planner dispatch, one decision bead, typed blocked-on-operator error (never plan rejection)', async () => {
    const h = harness({ responses: [blocked, changesNeeded(['x-1'], [])], scope: SCOPE });
    await assert.rejects(h.run(), (err) => {
        assert.ok(err instanceof SprintBlockedOnOperatorError, `${err && err.constructor.name}: ${err && err.message}`);
        assert.ok(!(err instanceof SprintPlanRejectedError));
        assert.equal(err.question, NOTES);
        assert.equal(err.decisionBeadId, 'x-dec');
        assert.deepEqual(err.beadIds, ['x-1']);
        return true;
    });
    assert.equal(h.rec.dispatches.length, 1, 'exactly one dispatch: the planner; no reviewer, no re-plan');
    const creates = h.bd.commands.filter((c) => c.startsWith('bd create'));
    assert.equal(creates.length, 1);
    assert.ok(/ -t decision /.test(creates[0]) && / -s deferred /.test(creates[0]) && / -l human /.test(creates[0]), creates[0]);
});

test('planner BLOCKED with a pause channel: pauses on the answer, then plans again with the answer in the planner feedback', async () => {
    const waits = [];
    let pending = true;
    const decisionWait = {
        hasPending: () => pending,
        awaitAnswer: async (o) => { waits.push(o); pending = false; return [{ decisionId: 'd1', beadId: 'x-1', question: NOTES, answer: 'Use region eu-west.' }]; },
    };
    const ok = { verdict: 'APPROVED', notes: 'ok', taskAssignments: [] };
    const h = harness({ responses: [blocked, 'planned', ok], scope: SCOPE, decisionWait });
    const out = await h.run();
    assert.equal(waits.length, 1, 'paused once');
    assert.equal(h.bd.commands.filter((c) => c.startsWith('bd create')).length, 1, 'one decision bead');
    assert.equal(h.rec.dispatches.length, 3, 'planner (blocked), planner (after answer), plan-reviewer');
    assert.ok(h.rec.dispatches[1].prompt.includes('Use region eu-west.'), 'the answer reaches the planner feedback');
    assert.equal(out.lastVerdict.verdict, 'APPROVED');
});

test('last CHANGES_NEEDED whose contested beads are all held by an open decision bead proceeds (no plan rejection)', async () => {
    const scope = [
        { id: 'x-1', status: 'open', dependencies: [] },
        { id: 'x-2', status: 'open', dependencies: [] },
    ];
    // The decision bead is outside the scoped listing (a discovered-from edge is not walked).
    const allBeads = [...scope, { id: 'x-dec', status: 'deferred', issue_type: 'decision', labels: ['human'], dependencies: [{ depends_on_id: 'x-1', type: 'discovered-from' }] }];
    const verdict = changesNeeded(['x-1'], [{ id: 'x-1', kind: 'coverage', detail: 'held' }]);
    const h = harness({ responses: ['p1', verdict, 'p2', verdict, 'p3', verdict], scope, allBeads });
    const out = await h.run();
    assert.equal(out.planCapDeferredIds.length, 0);
    assert.ok(h.logs.some((l) => l.includes('held by an open operator decision')), h.logs.join('\n'));
});

test('genuine rejection (reviewer CHANGES_NEEDED on unheld beads for 3 rounds) still ends SPRINT_PLAN_REJECTED', async () => {
    const verdict = changesNeeded(['x-1', 'x-2', 'x-3'], [{ id: 'x-1', kind: 'coverage', detail: 'd' }]);
    const h = harness({ responses: ['p1', verdict, 'p2', verdict, 'p3', verdict], scope: SCOPE });
    await assert.rejects(h.run(), (err) => err instanceof SprintPlanRejectedError);
    assert.equal(h.rec.dispatches.length, 6);
});

test('planner BLOCKED that carries a decision while other work is unheld does not stop the cycle', async () => {
    const decision = { beadId: 'x-1', question: NOTES, options: [{ id: 'a', text: 'eu-west' }, { id: 'b', text: 'us-east' }], recommendation: 'a: closest to users' };
    const withDecision = JSON.stringify({ status: 'BLOCKED', notes: NOTES, decision });
    const ok = { verdict: 'APPROVED', notes: 'ok', taskAssignments: [] };
    const h = harness({ responses: [withDecision, ok], scope: SCOPE });
    const out = await h.run();
    assert.equal(out.lastVerdict.verdict, 'APPROVED', 'the plan went on to the reviewer instead of pausing');
    assert.equal(h.rec.dispatches.length, 2, 'planner, then plan-reviewer');
    assert.equal(h.bd.commands.filter((c) => c.startsWith('bd create')).length, 1, 'the decision is still filed once');
    assert.ok(h.logs.some((l) => l.includes('planning continues with the rest')), h.logs.join('\n'));
});

// Plan-cap exhaustion with the real extractContestedBeadIds: a finding on
// anything but a known task (x-1..x-3) must block Develop, whatever else is
// in `findings`.
const finding = (id) => ({ id, kind: 'coverage', detail: `objection on ${id}` });
async function exhaustPlanRounds(findings, opts = {}) {
    const verdict = changesNeeded([], findings);
    const h = harness({ responses: ['p1', verdict, 'p2', verdict, 'p3', verdict], scope: SCOPE, extract: realExtract, ...opts });
    const outcome = await h.run().then((out) => ({ out }), (err) => ({ err }));
    return { ...outcome, deferred: h.bd.commands.filter((c) => c.includes('--status=deferred') && c.startsWith('bd update')) };
}

for (const [name, ids] of [
    ['feature + task', ['x-feature', 'x-1']],
    ['plan + task', ['plan', 'x-1']],
    ['unknown id + task', ['x-999', 'x-1']],
    ['feature only', ['x-feature']],
    ['unknown id only', ['x-999']],
]) {
    test(`plan-cap exhaustion, ${name}: the plan is rejected and nothing is deferred`, async () => {
        const { err, deferred } = await exhaustPlanRounds(ids.map(finding));
        assert.ok(err instanceof SprintPlanRejectedError, `expected a plan rejection, got ${err ? err.stack : 'a plan that went on to Develop'}`);
        assert.deepEqual(deferred, []);
        assert.deepEqual(err.details.findings.map((f) => f.id), ids, 'the objections stay on the error');
    });
}

test('plan-cap exhaustion, task only: that task is deferred and the plan proceeds', async () => {
    const { out, err, deferred } = await exhaustPlanRounds([finding('x-1')]);
    assert.ok(!err, err && err.stack);
    assert.deepEqual(out.planCapDeferredIds, ['x-1']);
    assert.equal(deferred.length, 1);
});

test('plan-cap exhaustion: a contested task missing from taskAssignments is deferred too, the plan is not rejected', async () => {
    const scope = [...SCOPE, { id: 'x-9', status: 'open', issue_type: 'task', dependencies: [] }];
    const { out, err } = await exhaustPlanRounds([finding('x-1'), finding('x-9')], { scope });
    assert.ok(!err, err && err.stack);
    assert.deepEqual(out.planCapDeferredIds, ['x-1', 'x-9']);
});

test('plan-cap exhaustion: a finding on an open leaf bug left out of taskAssignments is deferred with the task, the plan is not rejected', async () => {
    const scope = [...SCOPE, { id: 'x-bug', status: 'open', issue_type: 'bug', dependencies: [] }];
    const { out, err } = await exhaustPlanRounds([finding('x-1'), finding('x-bug')], { scope });
    assert.ok(!err, err && err.stack);
    assert.deepEqual(out.planCapDeferredIds, ['x-1', 'x-bug']);
});

test('plan-cap exhaustion: a finding on an in-scope feature that still has open children stays plan-wide', async () => {
    const scope = [...SCOPE, { id: 'x-feat', status: 'open', issue_type: 'feature', dependencies: [] },
        { id: 'x-child', status: 'open', issue_type: 'task', parent: 'x-feat', dependencies: [] }];
    const { err, deferred } = await exhaustPlanRounds([finding('x-feat'), finding('x-1')], { scope });
    assert.ok(err instanceof SprintPlanRejectedError, err ? err.stack : 'the plan went on');
    assert.deepEqual(deferred, []);
});

test('plan-cap exhaustion: a finding on a feature held by an open decision does not make a task finding plan-wide', async () => {
    const allBeads = [...SCOPE, { id: 'x-feature', status: 'open', dependencies: [] },
        { id: 'x-dec', status: 'deferred', issue_type: 'decision', labels: ['human'], dependencies: [{ depends_on_id: 'x-feature', type: 'discovered-from' }] }];
    const { out, err } = await exhaustPlanRounds([finding('x-feature'), finding('x-1')], { scope: [...SCOPE, allBeads[2]], allBeads });
    assert.ok(!err, err && err.stack);
    assert.deepEqual(out.planCapDeferredIds, ['x-1']);
});

// A planner whose reply never validates did its real work in beads all the
// same: the plan goes on to review on the reply text, and is never planned
// again or failed over the JSON.
const invalidReplies = (texts, err) => (entry) => {
    for (const t of texts) entry.options.onInvalidOutput(t);
    throw err;
};
const okVerdict = { verdict: 'APPROVED', notes: 'ok', taskAssignments: [] };

test('planner JSON still malformed after repairs: logged, planned once, and the plan goes to review', async () => {
    const h = harness({
        responses: [invalidReplies(['Planned 3 tasks.', '{"status": "DONE"}', '{"notes": 1}'], new AgentOutputError('validation failed after 3 attempt(s)')), okVerdict],
        scope: SCOPE,
    });
    const out = await h.run();
    assert.equal(out.lastVerdict.verdict, 'APPROVED');
    assert.equal(h.rec.dispatches.length, 2, 'one planner dispatch, one plan-reviewer dispatch');
    assert.deepEqual(h.rec.dispatches.map((d) => d.options.repairOnlyInSession), [true, undefined], 'planning is never re-asked in a fresh session');
    assert.ok(h.rec.logs.some((l) => l.startsWith('WARN: Planner:') && l.includes('continuing with its reply text (3 replies)')), h.rec.logs.join('\n'));
});

test('planner whose repair round fails to dispatch: its first reply is used, the planning is not repeated', async () => {
    const h = harness({
        responses: [invalidReplies(['Planned 3 tasks.'], new AgentDispatchError('dispatch failed', { details: { reason: 'inactivity_timeout' } })), okVerdict],
        scope: SCOPE,
    });
    assert.equal((await h.run()).lastVerdict.verdict, 'APPROVED');
    assert.equal(h.rec.dispatches.length, 2);
});

test('planner BLOCKED in a reply that never validated is still honoured from the text', async () => {
    const h = harness({
        responses: [invalidReplies([`Stopped. {"status": "BLOCKED", "notes": ${JSON.stringify(NOTES)}, "taskIds": "none"}`], new AgentOutputError('invalid'))],
        scope: SCOPE,
    });
    await assert.rejects(h.run(), (err) => err instanceof SprintBlockedOnOperatorError && err.question === NOTES);
});

test('control: a planner dispatch that never replied is retried, and a cancelled repair round is not swallowed', async () => {
    const retried = harness({ responses: [new AgentDispatchError('dispatch failed', { details: { reason: 'empty_response' } }), { status: 'OK', notes: 'Planned.' }, okVerdict], scope: SCOPE });
    await retried.run();
    assert.equal(retried.rec.dispatches.length, 3, 'planner, planner again, plan-reviewer');
    const cancelled = harness({ responses: [invalidReplies(['Planned.'], new CancelledError('stop'))], scope: SCOPE });
    await assert.rejects(cancelled.run(), CancelledError);
});

test('the watchdog fires during a repair round: the recorded reply is used, the stale session is stopped, nothing is planned twice', async () => {
    const h = harness({
        responses: [(entry) => { entry.options.onInvalidOutput('Planned 3 tasks.'); return new Promise(() => {}); }, okVerdict],
        scope: SCOPE,
        tweakCtx: (ctx) => {
            const race = ctx.withDispatchWatchdog;
            let first = true;
            ctx.withDispatchWatchdog = (p, o) => {
                race(p, o);
                if (!first) return p;
                first = false;
                return Promise.reject(new AgentDispatchError('watchdog', { details: { reason: 'watchdog_timeout' } }));
            };
        },
    });
    assert.equal((await h.run()).lastVerdict.verdict, 'APPROVED');
    assert.deepEqual(h.rec.dispatches.map((d) => d.options.agentType), ['planner', 'plan-reviewer']);
    assert.deepEqual(h.rec.kills, ['member:planner'], 'the abandoned repair round must not keep writing beads');
});

test('an unclosed brace in an early planner reply does not hide a BLOCKED in a later one', async () => {
    const h = harness({
        responses: [invalidReplies(['Planning { still open', `{"status": "BLOCKED", "notes": ${JSON.stringify(NOTES)}, "taskIds": 1}`], new AgentOutputError('invalid'))],
        scope: SCOPE,
    });
    await assert.rejects(h.run(), (err) => err instanceof SprintBlockedOnOperatorError && err.question === NOTES);
});

test('the decision filed for a BLOCKED planner never asks for a value, and carries the secret warning', async () => {
    const h = harness({ responses: [blocked], scope: SCOPE });
    await assert.rejects(h.run(), SprintBlockedOnOperatorError);
    const bodies = h.bd.commands.filter((c) => c.startsWith('node -e') && !c.includes('rmSync'))
        .map((c) => Buffer.from(c.match(/"([A-Za-z0-9+/=]+)"$/)[1], 'base64').toString('utf8'));
    assert.ok(bodies.length > 0);
    for (const body of bodies) {
        assert.ok(body.includes(SECRET_VALUE_WARNING), body);
        assert.match(body, /\(answer\) .*never its value/);
    }
});
