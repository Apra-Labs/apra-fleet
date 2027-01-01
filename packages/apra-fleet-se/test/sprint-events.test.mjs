import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyRunEnd, createSprintEventSender, reportRunEnd, formatSprintEventMessage, lastErrorLine,
    LAST_ERROR_MAX, RUN_END_NAMESPACE,
} from '../fleet-sprint/sprint-events.mjs';
import { validateDecisionNotify } from '../fleet-sprint/decision-notify.mjs';
import { installFatalDiagnosticsGuard } from '../fleet-sprint/fatal-diagnostics.mjs';
import { StalledSprintError, SprintBlockedOnOperatorError } from '../fleet-sprint/errors.mjs';
import { main } from '../fleet-sprint/runner.js';
import { finishFailedSprint } from '../bin/cli.mjs';

// One message when a directly started sprint stalls, crashes or cannot start,
// and the saved record of how every run ended.

const CONFIG = validateDecisionNotify({
    message_member: 'operator-1', timeout_s: 1, dashboard_url: 'http://127.0.0.1:8787/s1',
    email: { from: 'sprint@example.com', to: 'ops@example.com' },
});
const FACTS = { sprintId: 'feat/x', branch: 'feat/x', issueRoots: ['bd-1', 'bd-2'] };
const OK = { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };

// Built by concatenation so that secret scanners do not flag this file.
const TOKEN = 'gh' + 'p_' + 'Qz7Lm2Xv'.repeat(5).slice(0, 36);
const PASSWORD = 's3cret' + 'passw0rd';

const recordingFleet = (sent, result = OK) => ({
    sendMessage: async (o) => { sent.push(['message', o]); return result; },
    sendEmail: async (o) => { sent.push(['email', o]); return result; },
});

/** Runs one run end the way runner.js main() does. */
async function endRun(outcomeInput, { config = CONFIG, supervised = false, fleetApi, sent = [], sender } = {}) {
    const logs = [];
    const state = {};
    const end = classifyRunEnd(outcomeInput);
    const theSender = sender ?? createSprintEventSender({
        config, supervised, getFleetApi: () => fleetApi ?? recordingFleet(sent), log: (m) => logs.push(m),
    });
    await reportRunEnd({
        end, survivedError: outcomeInput.survivedError, sender: theSender, facts: FACTS,
        publishState: (ns, data) => { state[ns] = data; }, log: (m) => logs.push(m),
    });
    return { end, sent, logs, state, sender: theSender };
}

const stalled = () => new StalledSprintError('Sprint stalled: nothing is ready', {});
const carryOverResult = (exitReason) => ({
    status: 'failed', verdict: 'FAIL', exitReason, carryOver: [{ id: 'bd-7', reason: 'cannot move' }],
});

const SENDING = [
    ['a thrown stall', { failed: true, err: stalled() }, 'stalled', 'Sprint stalled', 'nothing is ready'],
    ['a no-progress exit', { result: carryOverResult('no-progress'), atGoalCarriedOver: ['bd-7'] }, 'stalled', 'Sprint stalled', 'bd-7 -- cannot move'],
    ['a set-aside carry-over', { result: carryOverResult('set-aside-carry-over'), atGoalCarriedOver: ['bd-7'] }, 'stalled', 'Sprint stalled', 'set-aside-carry-over'],
    ['a failure in init', { failed: true, err: new Error('member unreachable'), initFailure: true }, 'could-not-start', 'Sprint could not start', 'member unreachable'],
    ['a later failure', { failed: true, err: new Error('boom') }, 'crashed', 'Sprint crashed', 'boom'],
    ['a thrown string', { failed: true, err: 'plain text failure' }, 'crashed', 'Sprint crashed', 'plain text failure'],
];

for (const [name, input, outcome, title, lastError] of SENDING) {
    test(`${name} sends one message per configured channel with every field`, async () => {
        const { sent, state } = await endRun(input);
        assert.deepEqual(sent.map(([channel]) => channel), ['message', 'email']);
        assert.equal(sent[0][1].member_id, 'operator-1');
        assert.equal(sent[1][1].to, 'ops@example.com');
        for (const text of [sent[0][1].content, `${sent[1][1].subject}\n\n${sent[1][1].body}`]) {
            for (const part of [`${title}: feat/x`, 'Sprint: feat/x', 'Branch: feat/x', 'Issues: bd-1, bd-2', lastError,
                'Log: unknown', 'Dashboard: http://127.0.0.1:8787/s1']) {
                assert.ok(text.includes(part), `missing "${part}" in: ${text}`);
            }
        }
        assert.equal(state[RUN_END_NAMESPACE].outcome, outcome);
    });
}

const SILENT = [
    ['PASS', { result: { status: 'success', verdict: 'PASS' } }, 'finished'],
    ['another FAIL', { result: { status: 'failed', verdict: 'FAIL' } }, 'finished'],
    ['plan-rejected-carry-over', { result: carryOverResult('plan-rejected-carry-over'), atGoalCarriedOver: ['bd-7'] }, 'finished'],
    ['a carry-over with nothing at goal', { result: carryOverResult('no-progress'), atGoalCarriedOver: [] }, 'finished'],
    ['an operator stop that returned', { result: { status: 'failed', verdict: 'FAIL' }, stopped: true }, 'operator-stop'],
    ['an operator stop that threw', { failed: true, err: Object.assign(new Error('stopped'), { sprintStopped: true }) }, 'operator-stop'],
    ['blocked on an operator', { failed: true, err: new SprintBlockedOnOperatorError('waiting', {}) }, 'blocked-on-operator'],
];

for (const [name, input, outcome] of SILENT) {
    test(`${name} sends nothing and is saved as ${outcome}`, async () => {
        const { sent, state } = await endRun(input);
        assert.deepEqual(sent, []);
        assert.equal(state[RUN_END_NAMESPACE].outcome, outcome);
    });
}

test('nothing is sent without a configuration or by a supervised process, and the state is still saved', async () => {
    for (const opts of [{ config: null }, { supervised: true }]) {
        const { sent, state, logs } = await endRun({ failed: true, err: stalled() }, opts);
        assert.deepEqual(sent, []);
        assert.deepEqual(logs, []);
        assert.equal(state[RUN_END_NAMESPACE].outcome, 'stalled');
    }
});

test('the saved record tells the ends apart: exit reason, at-goal carry-over and the init-failure flag', async () => {
    const carried = await endRun({ result: carryOverResult('no-progress'), atGoalCarriedOver: ['bd-7'] });
    const record = carried.state[RUN_END_NAMESPACE];
    assert.equal(record.exitReason, 'no-progress');
    assert.equal(record.atGoalCarriedOver, true);
    assert.equal(record.initFailure, false);
    const init = await endRun({ failed: true, err: Object.assign(new Error('x'), { sprintInitFailure: true }) });
    assert.equal(init.state[RUN_END_NAMESPACE].initFailure, true);
    assert.equal(init.state[RUN_END_NAMESPACE].outcome, 'could-not-start');
    assert.ok(!('terminal' in init.state), 'no terminal record is touched without a survived error');
});

/** Fires one survived rejection through the real guard. */
function surviveOne(message) {
    const published = [];
    const before = process.listeners('unhandledRejection');
    const uninstall = installFatalDiagnosticsGuard({ publishState: (ns, data) => published.push([ns, data]) });
    const handler = process.listeners('unhandledRejection').find((l) => !before.includes(l));
    handler(new Error(message));
    uninstall();
    return { survivedError: uninstall.survivedError(), published };
}

test('a survived rejection followed by PASS sends nothing and leaves no ABORTED record behind', async () => {
    const { survivedError, published } = surviveOne('lost promise');
    assert.equal(published[0][1].verdict, 'ABORTED');
    const { sent, state } = await endRun({ result: { status: 'success', verdict: 'PASS' }, survivedError });
    assert.deepEqual(sent, []);
    assert.deepEqual(state.terminal, {});
    assert.equal(state[RUN_END_NAMESPACE].outcome, 'finished');
});

test('a survived rejection followed by a stall or a failure sends exactly one message', async () => {
    const { survivedError } = surviveOne('lost promise');
    const first = await endRun({ failed: true, err: stalled(), survivedError });
    assert.equal(first.sent.filter(([c]) => c === 'message').length, 1);
    assert.ok(first.sent[0][1].content.startsWith('Sprint stalled: '));
    assert.ok(!first.sent[0][1].content.includes('lost promise'), 'the run failed with its own error text');
    // A second report of the same run (the CLI after the runner) adds nothing.
    await endRun({ failed: true, err: new Error('again') }, { sender: first.sender, sent: first.sent });
    assert.equal(first.sent.filter(([c]) => c === 'message').length, 1);

    const noText = await endRun({ failed: true, err: new Error(''), survivedError });
    assert.equal(noText.sent.filter(([c]) => c === 'message').length, 1);
    assert.ok(noText.sent[0][1].content.includes('Last error: lost promise'), noText.sent[0][1].content);
});

test('no message and no saved record holds a secret value; the last error is one capped line', async () => {
    const message = `push failed\nfor https://bot:${PASSWORD}@example.com/r.git\nwith token ${TOKEN}`;
    for (const filler of ['', 'word '.repeat(52), 'word '.repeat(795)]) {
        const { sent, state } = await endRun({ failed: true, err: new Error(filler + message) });
        const all = JSON.stringify([sent, state]);
        assert.ok(!all.includes(PASSWORD.slice(0, 6)), all);
        assert.ok(!all.includes('Qz7Lm2X'), all);
    }
    const long = lastErrorLine(`a\nb ${'c '.repeat(600)}`);
    assert.ok(!long.includes('\n'));
    assert.ok(long.length <= LAST_ERROR_MAX + ' [...]'.length);
});

test('a send that fails or hangs is one log line per channel and never throws', async () => {
    const failures = [
        () => { throw new Error('down'); },
        async () => ({ isError: true, content: [{ type: 'text', text: 'member not connected' }] }),
        () => new Promise(() => {}),
    ];
    for (const send of failures) {
        const config = { ...CONFIG, timeoutMs: 20 };
        const { logs } = await endRun({ failed: true, err: stalled() }, { config, fleetApi: { sendMessage: send, sendEmail: send } });
        assert.equal(logs.filter((l) => l.startsWith('NOTIFICATION FAILED')).length, 2, logs.join('\n'));
    }
});

test('an unknown field of the message says so', () => {
    const { body } = formatSprintEventMessage({ event: 'crashed' });
    for (const field of ['Sprint', 'Branch', 'Issues', 'Last error', 'Log', 'Dashboard']) {
        assert.match(body, new RegExp(`^${field}: unknown`, 'm'));
    }
});

const mainContext = (args) => {
    const calls = [];
    const state = {};
    return {
        calls,
        state,
        context: {
            log: () => {},
            publishState: (ns, data) => { state[ns] = data; },
            command: async () => { throw new Error('fleet unavailable'); },
            agent: async () => { throw new Error('fleet unavailable'); },
            args: {
                callTool: async (name, toolArgs) => { calls.push([name, toolArgs]); return OK; },
                decision_notify: { message_member: 'operator-1' },
                ...args,
            },
        },
    };
};
const messages = (calls) => calls.filter(([name, a]) => name === 'send_message' && a.content);

test('runner main(): a run that fails before its work starts sends one could-not-start message and rethrows the same error', async () => {
    const { context, calls, state } = mainContext({
        target_issues: ['bd-1'], members: ['m1'], branch: 'feat/events-init', base_branch: 'main',
    });
    await assert.rejects(main(context), (err) => err.sprintInitFailure === true);
    assert.equal(messages(calls).length, 1, JSON.stringify(calls.map(([n]) => n)));
    assert.match(messages(calls)[0][1].content, /^Sprint could not start: feat\/events-init\n/);
    assert.equal(state[RUN_END_NAMESPACE].outcome, 'could-not-start');
});

test('runner main(): rejected arguments are reported too', async () => {
    const { context, calls } = mainContext({ branch: 'feat/events-bad-args' });
    await assert.rejects(main(context), /Arg Contract/);
    assert.equal(messages(calls).length, 1);
    assert.match(messages(calls)[0][1].content, /^Sprint could not start: feat\/events-bad-args\n/);
});

test('the CLI reports before the failure grace window and the transport close', async () => {
    const order = [];
    await finishFailedSprint({
        err: new Error('boom'),
        server: { close: () => order.push('server') },
        closeTransport: async () => order.push('transport'),
        report: async () => order.push('report'),
        graceMs: 0,
        viewerPort: 0,
        exit: () => order.push('exit'),
        proc: {},
        out: { error: () => {}, log: () => {} },
    });
    assert.deepEqual(order, ['report', 'server', 'transport', 'exit']);
});
