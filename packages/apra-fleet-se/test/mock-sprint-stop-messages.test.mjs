import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers, defaultMockCallTool } from './helpers/mock-sprint-harness.mjs';
import { createNoticesRig, reservation, NOTIFY } from './helpers/sprint-notices-rig.mjs';
import { validateDecisionNotify } from '../fleet-sprint/decision-notify.mjs';
import { createSprintEventSender, RUN_END_NAMESPACE } from '../fleet-sprint/sprint-events.mjs';

// Whole mock sprints (runner.js main()) that stall, carry work over, crash,
// pass or are stopped: what the run itself sends, and that the supervisor
// sends the same one message for the run state such a sprint leaves.

const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const assignedIds = (prompt) => {
    const match = prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const approve = async () => report({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] });
const close = async ({ opts, runCmd, tempDir }) => {
    const ids = assignedIds(opts.prompt);
    for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
    return report({ status: 'VERIFY', closedIds: ids, notes: 'Done.' });
};
const neverCloses = async ({ opts }) => report({ status: 'VERIFY', closedIds: assignedIds(opts.prompt), notes: 'Claims done.' });
const ONE = [{ title: 'Task: only one' }];

/** Run a sprint; `sent` holds what it sent itself, `state` the run state it leaves. */
async function sprint(tag, options) {
    const sent = [];
    const answer = (channel, args) => { if (!args.probe) sent.push([channel, args]); return { content: [] }; };
    const run = await withScenarioMarkers(tag, () => runDevelopLoopScenario(tag, {
        members: ['local'], maxCycles: 3, reviewerHandler: approve, decisionNotify: NOTIFY,
        callToolFactory: (executeCommand) => {
            const base = defaultMockCallTool({ executeCommand });
            return async (name, args, opts) => {
                if (name === 'send_message') return answer('message', args);
                if (name === 'send_email') return answer('email', args);
                return base(name, args, opts);
            };
        },
        ...options,
    }));
    const extensions = Object.fromEntries(run.states.map((e) => [e.namespace, e.data]));
    return { run, sent, state: { status: run.error ? 'failed' : 'success', terminalReason: 'x', result: run.result ?? null, extensions } };
}

/** What the supervisor sends for a sprint that left `state`. */
async function supervisorSends(t, state) {
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation());
    await rig.saveState('s1', state);
    await s.pass();
    await s.pass();
    return rig.sent();
}

function assertOne(sent, title, parts) {
    assert.deepEqual(sent.map(([channel]) => channel), ['message', 'email'], JSON.stringify(sent));
    const text = sent[0][1].content;
    assert.ok(text.startsWith(`${title}: `), text);
    for (const part of parts) assert.ok(text.includes(part), `missing "${part}" in: ${text}`);
}

test('a sprint that stalls sends one message; the supervisor sends one for its saved state', async (t) => {
    const { run, sent, state } = await sprint('stopmsg-stall', { taskSpecs: ONE, doerHandler: neverCloses });
    assert.equal(run.error?.code, 'SPRINT_STALLED', String(run.error));
    assertOne(sent, 'Sprint stalled', [`Sprint: ${run.branch}\n`, `Branch: ${run.branch}\n`, `Issues: ${run.epicBeadId}\n`, 'Last error: ', 'Log: unknown', 'Dashboard: unknown']);
    assert.ok(!sent[0][1].content.includes('Last error: unknown'), sent[0][1].content);
    assertOne(await supervisorSends(t, state), 'Sprint stalled', []);
});

test('a stall without a configuration sends nothing, also not to the default target', async () => {
    const { run, sent, state } = await sprint('stopmsg-stall-silent', { taskSpecs: ONE, doerHandler: neverCloses, decisionNotify: undefined });
    assert.equal(run.error?.code, 'SPRINT_STALLED', String(run.error));
    assert.deepEqual(sent, []);
    assert.equal(state.extensions[RUN_END_NAMESPACE].outcome, 'stalled');
});

test('a supervised sprint that carries blocked work over sends nothing itself; the supervisor sends the one message', async (t) => {
    const own = [];
    const record = async (o) => { own.push(o); return { content: [] }; };
    const { run, sent, state } = await sprint('stopmsg-carry', {
        taskSpecs: [{ title: 'Task: closes' }, { title: 'Task: blocked' }],
        beforeSprint: async ({ runCmd, tempDir, tasks }) => {
            for (const [i, x] of tasks.entries()) await runCmd(`bd update ${x.id} --set-metadata streak=lane-${i} --set-metadata streakOrder=1`, tempDir);
        },
        doerHandler: async (ctx) => {
            const ids = assignedIds(ctx.opts.prompt);
            const blocked = JSON.parse((await ctx.runCmd('bd list --json', ctx.tempDir)).stdout || '[]').find((b) => b.title === 'Task: blocked');
            if (!blocked || !ids.includes(blocked.id)) return close(ctx);
            return report({ status: 'BLOCKED', closedIds: [], blockedIds: [blocked.id], notes: 'The test host is unreachable from this member.' });
        },
        sprintEvents: createSprintEventSender({ config: validateDecisionNotify(NOTIFY), supervised: true, getFleetApi: () => ({ sendMessage: record, sendEmail: record }) }),
    });
    assert.ok(!run.error, String(run.error));
    assert.equal(run.result.exitReason, 'set-aside-carry-over', JSON.stringify(run.result));
    assert.deepEqual([...sent, ...own], []);
    assertOne(await supervisorSends(t, state), 'Sprint stalled', ['Last error: set-aside-carry-over: ', 'Sprint: s1\n', 'Issues: bd-1, bd-2\n']);
});

test('a sprint that fails in the middle sends one crash message; the supervisor sends one for its saved state', async (t) => {
    const { run, sent, state } = await sprint('stopmsg-crash', {
        taskSpecs: ONE, doerHandler: close,
        // Asks for changes and names none: the run ends with a contract violation.
        reviewerHandler: async () => report({ verdict: 'CHANGES_NEEDED', notes: 'Something is wrong.', reopenIds: [], newTasks: [] }),
    });
    assert.ok(run.error && run.error.code !== 'SPRINT_STALLED', String(run.error));
    assertOne(sent, 'Sprint crashed', [`Issues: ${run.epicBeadId}\n`, 'Last error: ']);
    assertOne(await supervisorSends(t, state), 'Sprint crashed', []);
});

test('a sprint that passes sends nothing, nor does the supervisor', async (t) => {
    const { run, sent, state } = await sprint('stopmsg-pass', { taskSpecs: ONE, doerHandler: close });
    assert.equal(run.result?.verdict, 'PASS', `${run.error} ${JSON.stringify(run.result)}`);
    assert.deepEqual(sent, []);
    assert.deepEqual(await supervisorSends(t, state), []);
});

test('a sprint an operator stops sends nothing, nor does the supervisor', async (t) => {
    let workflow;
    const { run, sent, state } = await sprint('stopmsg-stop', {
        taskSpecs: ONE, onWorkflow: (w) => { workflow = w; },
        doerHandler: async (ctx) => { workflow.requestStop('test: an operator stops it'); return neverCloses(ctx); },
    });
    assert.ok(run.error, 'the stop ends the run');
    assert.equal(state.extensions[RUN_END_NAMESPACE].outcome, 'operator-stop');
    assert.deepEqual(sent, []);
    assert.deepEqual(await supervisorSends(t, state), []);
});
