import { test, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    classifyRunEnd, createRunWarnings, createSprintEventSender, reportRunEnd, MAX_RUN_WARNINGS, RUN_END_NAMESPACE,
} from '../fleet-sprint/sprint-events.mjs';
import { validateDecisionNotify, notifyDecision } from '../fleet-sprint/decision-notify.mjs';
import { StalledSprintError, SprintBlockedOnOperatorError } from '../fleet-sprint/errors.mjs';
import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { defaultHasTerminalState, defaultRecordTerminalError } from '../src/supervisor/watchdog.mjs';
import { getRunningRunStatePath, getTerminalRunStatePath } from '@apralabs/apra-fleet-workflow/viewer/run-state-paths';
import { createNoticesRig, reservation, savedRun, NOTIFY, TOKEN, TOKEN_PART, RESERVED_AT } from './helpers/sprint-notices-rig.mjs';
import { primeWithRealImport, removeImportRepos } from './helpers/prime-with-real-import.mjs';
import { launchSprint, endLaunches, removeLaunchDirs } from './helpers/launch-sprint.mjs';
import { createBeadsFixture, envWithoutBeadsDir } from './helpers/beads-fixture.mjs';
import { stubFleet } from './helpers/stub-fleet.mjs';
import { createProcessTracker } from './helpers/owned-pids.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { TEST_CONCURRENCY } from './helpers/test-concurrency.mjs';

// One message when a sprint stalls, crashes or cannot start, end to end: every
// way a run can end, sent by a direct run, and by the supervisor for the saved
// state of the same end. The whole runner is driven in
// mock-sprint-stop-messages.test.mjs; launches that are refused or cannot be
// started, and reconcile() alone, in supervisor-sprint-notices.test.mjs.

const PKG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
after(async () => { removeImportRepos(); await endLaunches(); await removeLaunchDirs(); });

const carryOver = (exitReason) => ({
    result: { status: 'failed', verdict: 'FAIL', exitReason, carryOver: [{ id: 'bd-7', reason: 'cannot move' }] }, atGoalCarriedOver: ['bd-7'],
});
const stall = () => new StalledSprintError('Sprint stalled: nothing is ready', {});
const survivedError = new Error('lost promise');

/** Every end of a run: name, the input of classifyRunEnd(), the title of its message (null: none), its last error. */
const ENDS = [
    ['a thrown stall', { failed: true, err: stall() }, 'Sprint stalled', 'nothing is ready'],
    ['a no-progress carry-over', carryOver('no-progress'), 'Sprint stalled', 'bd-7 -- cannot move'],
    ['a set-aside carry-over', carryOver('set-aside-carry-over'), 'Sprint stalled', 'bd-7 -- cannot move'],
    ['a failure in init', { failed: true, err: new Error('member unreachable'), initFailure: true }, 'Sprint could not start', 'member unreachable'],
    ['a later crash', { failed: true, err: new Error('boom') }, 'Sprint crashed', 'boom'],
    ['a survived rejection, then a stall', { failed: true, err: stall(), survivedError }, 'Sprint stalled', 'nothing is ready'],
    ['a survived rejection, then a failure', { failed: true, err: new Error('boom'), survivedError }, 'Sprint crashed', 'boom'],
    ['PASS', { result: { status: 'success', verdict: 'PASS' } }, null],
    ['a survived rejection, then PASS', { result: { status: 'success', verdict: 'PASS' }, survivedError }, null],
    ['an ordinary FAIL', { result: { status: 'failed', verdict: 'FAIL' } }, null],
    ['a rejected-plan carry-over', carryOver('plan-rejected-carry-over'), null],
    ['an operator stop', { failed: true, err: Object.assign(new Error('stopped'), { sprintStopped: true }), stopped: true }, null],
    ['blocked on an operator', { failed: true, err: new SprintBlockedOnOperatorError('waiting', {}) }, null],
];

/** The end of one run, as the runner reports it: what it sent, and the run state it leaves. */
async function endRun(input, { config = NOTIFY, supervised = false, warnings } = {}) {
    const sent = [];
    const record = (channel) => async (o) => { sent.push([channel, o]); return { content: [] }; };
    const extensions = input.survivedError ? { terminal: { verdict: 'ABORTED', reason: 'lost promise' } } : {};
    await reportRunEnd({
        end: classifyRunEnd(input), survivedError: input.survivedError, warnings,
        sender: createSprintEventSender({
            config: validateDecisionNotify(config), supervised,
            getFleetApi: () => ({ sendMessage: record('message'), sendEmail: record('email') }),
        }),
        facts: { sprintId: 's1', branch: 'feat/x', issueRoots: ['bd-1', 'bd-2'] },
        publishState: (ns, data) => { extensions[ns] = data; },
    });
    return { sent, state: { status: input.failed ? 'failed' : 'success', terminalReason: 'x', result: input.result ?? null, extensions } };
}

/** One message per configured channel, each with every one of `parts`. */
function assertMessages(sent, parts) {
    assert.deepEqual(sent.map(([channel]) => channel), ['message', 'email'], JSON.stringify(sent));
    const [[, message], [, email]] = sent;
    assert.equal(message.member_id, 'operator-1');
    assert.equal(email.to, 'ops@example.com');
    for (const text of [message.content, `${email.subject}\n\n${email.body}`]) {
        for (const part of parts) assert.ok(text.includes(part), `missing "${part}" in: ${text}`);
    }
}
const fields = (title, lastError) => [`${title}: s1\n`, 'Sprint: s1\n', 'Branch: feat/x\n', 'Issues: bd-1, bd-2\n', lastError];

for (const [name, input, title, lastError] of ENDS) {
    test(`direct run, ${name}: ${title ?? 'no message'}`, async () => {
        const { sent } = await endRun(input, { config: { ...NOTIFY, dashboard_url: 'http://127.0.0.1:1/view' } });
        if (!title) { assert.deepEqual(sent, []); return; }
        assertMessages(sent, [...fields(title, lastError), 'Log: unknown (a directly started sprint has no log file', 'Dashboard: http://127.0.0.1:1/view']);
        assert.deepEqual((await endRun(input, { config: null })).sent, [], 'nothing without a configuration, also not to the default target');
    });

    test(`supervised run, ${name}: ${title ? `the supervisor alone sends "${title}", once` : 'no message'}`, async (t) => {
        const { sent, state } = await endRun(input, { supervised: true });
        assert.deepEqual(sent, [], 'the sprint process sends nothing');
        const rig = await createNoticesRig(t);
        const s = await rig.boot();
        await s.ledger.claim('s1', reservation({ logPath: path.join(rig.dir, 's1.log') }));
        // Long after the launch window: the saved state decides, not the time.
        await s.ledger.recordExit('s1', { exitCode: 1, at: new Date(Date.parse(RESERVED_AT) + 3_600_000).toISOString() });
        await rig.saveState('s1', state);
        await s.pass();
        await s.pass();
        if (title) assertMessages(rig.sent(), [...fields(title, lastError), `Log: ${path.join(rig.dir, 's1.log')}\n`, 'Dashboard: http://127.0.0.1:8787/sprints/s1/live']);
        else assert.deepEqual(rig.sent(), []);
        assert.deepEqual(s.ledger.list(), [], 'the reservation is released');
    });
}

test('a killed process with an older harmless "fatal:" line in its log: no error, and the last log line under its own name', async (t) => {
    const harmless = "fatal: couldn't find remote ref feat/x";
    for (const [exit, told] of [[{ signal: 'SIGKILL' }, 'killed by signal SIGKILL at '], [null, 'pid gone)\n']]) {
        const rig = await createNoticesRig(t);
        const s = await rig.boot();
        const logPath = path.join(rig.dir, 's1.log');
        await fsp.writeFile(logPath, `starting\n${harmless}\nDispatching doer for ${TOKEN}\n`);
        await s.ledger.claim('s1', reservation({ logPath }));
        if (exit) await s.ledger.recordExit('s1', { ...exit, at: new Date(Date.parse(RESERVED_AT) + 3_600_000).toISOString() });
        await s.pass();
        assertMessages(rig.sent(), [...fields('Sprint crashed', `Last error: none, the process ended without an error (${told}`), '\nLast log line: Dispatching doer for ', `Log: ${logPath}`]);
        const text = JSON.stringify(rig.sent());
        assert.ok(!text.includes(harmless) && !text.includes(TOKEN_PART), text);
    }
});

test('a supervised process that dies of an error without a saved state: crashed, with the last error of its log', async (t) => {
    const rig = await createNoticesRig(t);
    const alive = new Set([4242]);
    const s = await rig.boot({ alive });
    const logPath = path.join(rig.dir, 's1.log');
    await fsp.writeFile(logPath, 'starting\nError: out of memory\n    at f (x.js:1)\n');
    await s.ledger.claim('s1', reservation({ logPath }));
    await s.pass();
    assert.deepEqual(rig.sent(), [], 'nothing while it runs');
    alive.delete(4242);
    await s.ledger.recordExit('s1', { exitCode: 1, at: new Date(Date.parse(RESERVED_AT) + 3_600_000).toISOString() });
    await s.pass();
    await s.pass();
    assertMessages(rig.sent(), [...fields('Sprint crashed', 'Last error: Error: out of memory\n'), `Log: ${logPath}`]);
});

test('a supervised process that dies in the launch window: could not start', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation());
    await s.ledger.recordExit('s1', { exitCode: 1, at: new Date(Date.parse(RESERVED_AT) + 5000).toISOString() });
    await s.pass();
    assertMessages(rig.sent(), fields('Sprint could not start', 'Last error: exited 1'));
});

test('a reservation without a setting, or without the supervised mark, sends nothing, also not to the default target', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot({ noticesEnv: { FLEET_SPRINT_DECISION_NOTIFY: JSON.stringify(NOTIFY) } });
    await s.ledger.claim('s1', reservation({ decisionNotify: undefined }));
    await s.ledger.claim('s2', reservation({ supervised: undefined, members: ['bob'], issueRoots: ['bd-3'] }));
    await s.pass();
    assert.deepEqual(rig.sent(), []);
    assert.deepEqual(s.ledger.list(), []);
});

test('the environment variable alone configures a launch; its sprint is then reported', async (t) => {
    const rig = await createNoticesRig(t);
    const alive = new Set([7000]);
    const s = await rig.boot({ alive, noticesEnv: { FLEET_SPRINT_DECISION_NOTIFY: JSON.stringify(NOTIFY) } });
    const { sprintId } = await s.controller.launch({ issue: 'bd-1', members: ['alice'], branch: 'feat/x', base: 'main' });
    alive.clear();
    await s.pass();
    assertMessages(rig.sent(), [`Sprint crashed: ${sprintId}\n`, 'Branch: feat/x\n', 'Issues: bd-1\n']);
});

describe('a supervisor that ends at a bad moment', () => {
    const claimDead = async (s) => { await s.ledger.claim('s1', reservation()); };

    test('before the record is written: one message after the restart', async (t) => {
        const rig = await createNoticesRig(t);
        let wentOn;
        const stuck = new Promise((resolve) => { wentOn = resolve; });
        // This supervisor gets no further than the write of the record.
        let writing;
        const reached = new Promise((resolve) => { writing = resolve; });
        const first = await rig.boot({ fs: { ...fsp, writeFile: async () => { writing(); await stuck; throw new Error('the process has ended'); } } });
        await claimDead(first);
        const lost = first.watchdog.classifyAll();
        await Promise.race([reached, lost]); // `lost` ends first only when no record is written at all
        try {
            const second = await rig.boot();
            await second.startUp();
            await second.notices.stop();
            assertMessages(rig.sent(), fields('Sprint crashed', 'Last error: '));
            const third = await rig.boot();
            await third.startUp();
            await third.notices.stop();
            assert.equal(rig.sent().length, 2);
        } finally {
            wentOn();
            await lost;
        }
    });

    test('between the record and the send: no message, and one loud log line at the next start only', async (t) => {
        const rig = await createNoticesRig(t);
        const first = await rig.boot({ wrap: (n) => ({ ...n, claimEnd: async (...a) => (await n.claimEnd(...a) ? { send() {} } : null) }) });
        await claimDead(first);
        await first.pass();
        assert.deepEqual(first.ledger.list(), []);
        for (let i = 0; i < 2; i += 1) {
            const next = await rig.boot();
            await next.startUp();
            await next.notices.stop();
        }
        assert.deepEqual(rig.sent(), []);
        const loud = rig.logs.filter((l) => l.startsWith('ERROR ') && l.includes("sprint 's1'"));
        assert.equal(loud.length, 1, rig.logs.join('\n'));
        assert.match(loud[0], /may not have been sent/);
    });

    test('a record that cannot be written: no message, a log line, and the reservation is released', async (t) => {
        const rig = await createNoticesRig(t);
        const s = await rig.boot({ fs: { ...fsp, rename: async () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); } } });
        await claimDead(s);
        await s.pass();
        await s.pass();
        assert.deepEqual(rig.sent(), []);
        assert.deepEqual(s.ledger.list(), []);
        assert.equal(rig.logs.filter((l) => /^ERROR .*could not be written.*no space left/.test(l)).length, 1, rig.logs.join('\n'));
    });

    test('a release that fails after the record: the sprint is released by the next supervisor, with one message in total', async (t) => {
        const rig = await createNoticesRig(t);
        const first = await rig.boot();
        await claimDead(first);
        first.ledger.release = async () => { throw new Error('disk full'); };
        await first.pass();
        const second = await rig.boot();
        await second.startUp();
        await second.notices.stop();
        assert.equal(rig.sent().length, 2);
        assert.deepEqual(second.ledger.list(), []);
    });
});

test('a secret in the error, in a warning or in the log is in no message, record or stored reservation', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    const setting = { ...NOTIFY, dashboard_url: `http://bot:${TOKEN}@127.0.0.1:1/` };
    const logPath = path.join(rig.dir, 's2.log');
    await fsp.writeFile(logPath, `push failed for ${TOKEN}\n`);
    await s.ledger.claim('s1', reservation({ decisionNotify: s.notices.launchConfig(setting) }));
    await s.ledger.claim('s2', reservation({ members: ['bob'], issueRoots: ['bd-3'], logPath }));
    await s.ledger.recordExit('s2', { exitCode: 1, at: new Date(Date.parse(RESERVED_AT) + 3_600_000).toISOString() });
    // Not masked by the sprint process: the supervisor masks for itself.
    await rig.saveState('s1', savedRun({ outcome: 'crashed', lastError: `refused ${TOKEN}`, sprintWarnings: [`import with ${TOKEN}`], sprintWarningsOmitted: 0 }));
    await s.pass();
    assert.equal(rig.sent().length, 4);
    assert.ok(rig.sent().some(([, o]) => o.content?.includes('Warnings:\n- import with')));
    assert.ok(rig.sent().some(([, o]) => o.content?.includes('Last error: push failed for')));
    const files = (await fsp.readdir(rig.dir)).filter((f) => f.endsWith('.json'));
    const stored = files.map((f) => fs.readFileSync(path.join(rig.dir, f), 'utf-8'));
    assert.ok(files.length >= 2, String(files));
    assert.ok(!JSON.stringify([rig.sent(), stored, rig.logs]).includes(TOKEN_PART));

    const direct = await endRun({ failed: true, err: new Error(`refused ${TOKEN}`) });
    assert.equal(direct.sent.length, 2);
    assert.ok(!JSON.stringify(direct).includes(TOKEN_PART));
});

const FAILING = [
    ['fails', { respond: (tool) => (tool.startsWith('send_') ? { isError: true, content: [{ type: 'text', text: 'not connected' }] } : undefined) }],
    ['throws', { createFleetApi: () => { throw new Error('no fleet server'); } }],
    ['never answers', { hold: (tool) => tool === 'send_message' }],
];
for (const [name, { createFleetApi, ...fleetOpts }] of FAILING) {
    test(`a send that ${name} changes neither start-up, the answer of a launch nor the release`, async (t) => {
        const rig = await createNoticesRig(t, fleetOpts);
        const s = await rig.boot({ createFleetApi });
        const setting = { ...NOTIFY, timeout_s: 4 };
        await s.ledger.claim('s1', reservation({ decisionNotify: setting }));
        const bad = { issue: 'bd-9', members: ['bob'], branch: 'main', base: 'main' };
        const answer = (body) => s.controller.launch(body).then(() => assert.fail('refused'), (err) => [err.status, err.field, err.message]);
        const plain = await answer(bad);
        await s.startUp();
        assert.deepEqual(s.ledger.list(), []);
        assert.deepEqual(await answer({ ...bad, decisionNotify: setting }), plain);
        if (name === 'never answers') assert.equal((await rig.records()).s1.state, 'claimed', 'nothing waited for the message');
        await s.notices.stop();
        assert.ok(rig.logs.some((l) => /^ERROR .*NOTIFICATION FAILED/.test(l)), rig.logs.join('\n'));
        assert.equal((await rig.records()).s1.state, 'failed');
    });
}

test('a damaged knowledge file is named in the message of a direct and of a supervised run; without a file there is no section', async (t) => {
    for (const [bible, named] of [['{ not json', true], [null, false]]) {
        const { warnings } = await primeWithRealImport(bible);
        for (const err of [stall(), new Error('boom')]) {
            const { sent } = await endRun({ failed: true, err }, { warnings });
            const { state } = await endRun({ failed: true, err }, { warnings, supervised: true });
            const rig = await createNoticesRig(t);
            const s = await rig.boot();
            await s.ledger.claim('s1', reservation());
            await rig.saveState('s1', state);
            await s.pass();
            for (const messages of [sent, rig.sent()]) {
                assert.equal(messages.length, 2);
                const text = messages[0][1].content;
                if (named) assert.match(text, /\nWarnings:\n- \[kb-prime\] kb_import skipped for 'm1'.*not valid JSON/);
                else assert.ok(!text.includes('Warnings'), text);
            }
        }
    }
});

test('a supervised message lists at most the limit of warnings and counts the rest', async (t) => {
    const warnings = createRunWarnings();
    for (let i = 0; i < MAX_RUN_WARNINGS + 2; i += 1) warnings.add(`warning ${i}`);
    const { state } = await endRun({ failed: true, err: new Error('boom') }, { warnings, supervised: true });
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation());
    await rig.saveState('s1', state);
    await s.pass();
    const text = rig.sent()[0][1].content;
    assert.equal(text.split('\n').filter((l) => l.startsWith('- warning ')).length, MAX_RUN_WARNINGS);
    assert.ok(text.endsWith('(2 more warning(s) left out)'), text);
});

test('the message that asks an operator to decide is byte for byte what it was', async () => {
    const sent = [];
    const send = async (o) => { sent.push(o); return { content: [] }; };
    await notifyDecision({
        decision: {
            decisionId: 'decision-1-x-1', beadId: 'x-1', decisionBeadId: 'x-dec', question: 'Which one?',
            options: [{ id: 'a', text: 'First' }, { id: 'b', text: 'Second' }], recommendation: 'a', notification: {},
        },
        config: validateDecisionNotify({ ...NOTIFY, dashboard_url: 'http://127.0.0.1:1/x' }),
        fleetApi: { sendMessage: send, sendEmail: send },
    });
    const body = [
        'A sprint is waiting for an operator decision on bead x-1.', '', 'Question:', 'Which one?', '', 'Options:', '(a) First', '(b) Second', '',
        'Recommendation:', 'a', '', 'How to answer:',
        '- bd human respond x-dec "<chosen option id and any instructions>" (the paused sprint picks the answer up within 5 minutes and resumes on its own)',
        '- or answer in the sprint dashboard (resumes the run at once): http://127.0.0.1:1/x', '',
        'Never put the value of a secret in your answer, only its name: the answer is stored in bead notes, which can become public.',
    ].join('\n');
    assert.deepEqual(sent, [
        { member_id: 'operator-1', content: `Sprint decision needed: x-1\n\n${body}` },
        { provider: 'sendgrid', from: 'sprint@example.com', to: 'ops@example.com', subject: 'Sprint decision needed: x-1', body },
    ]);
});

describe('the real sprint process (bin/cli.mjs)', () => {
    /** A launch that fails because member 'ghost' is not registered. */
    const failing = async (name, { send = () => undefined, ...over } = {}) => {
        const sent = [];
        const run = await launchSprint(name, {
            members: ['alice', 'ghost'],
            server: async (tool, args) => {
                if (tool === 'list_members') return { content: [{ type: 'text', text: JSON.stringify({ members: [{ name: 'alice' }] }) }] };
                if (!tool.startsWith('send_')) return undefined;
                sent.push([tool === 'send_message' ? 'message' : 'email', args]);
                return send();
            },
            ...over,
        });
        return { ...run, sent: sent.filter(([, a]) => !a.probe) };
    };
    const setting = JSON.stringify(NOTIFY);

    test('one message per channel; none without a setting or when supervised; the same exit code always', async () => {
        const plain = await failing('stop-plain', { extraEnv: { FLEET_SPRINT_DECISION_NOTIFY: '' } });
        assert.equal(plain.exitCode, 1, plain.output);
        assert.deepEqual(plain.sent, []);
        const told = await failing('stop-told', { extraArgs: ['--decision-notify', setting] });
        assert.equal(told.exitCode, 1, told.output);
        assertMessages(told.sent, ['Sprint could not start: feat/x', 'Branch: feat/x', 'Issues: PROJ-1', 'ghost']);
        const byEnv = await failing('stop-env', { extraEnv: { FLEET_SPRINT_DECISION_NOTIFY: setting } });
        assert.equal(byEnv.sent.length, 2);
        const supervised = await failing('stop-supervised', { extraArgs: ['--decision-notify', setting, '--supervised'] });
        assert.equal(supervised.exitCode, 1, supervised.output);
        assert.deepEqual(supervised.sent, []);
    });

    test('a supervised launch that fails in its checks is told as not started, however long they took', async (t) => {
        const run = await failing('stop-checks', { extraArgs: ['--decision-notify', setting, '--supervised', '--run-id', 's1'] });
        assert.equal(run.exitCode, 1, run.output);
        const runEnv = { APRA_FLEET_DATA_DIR: run.dataDir };
        const rig = await createNoticesRig(t);
        const s = await rig.boot({ runStateEnv: runEnv });
        await s.ledger.claim('s1', reservation());
        await s.ledger.recordExit('s1', { exitCode: 1, at: new Date(Date.parse(RESERVED_AT) + 3_600_000).toISOString() });
        assert.equal(defaultHasTerminalState('s1', 'feat/x', runEnv), null, 'no result: the supervisor lists it as before');
        // The watchdog writes its own finding into the same file first.
        defaultRecordTerminalError({ sprintId: 's1', childPid: 4242, env: runEnv, logger: { log() {} } });
        await s.pass();
        assertMessages(rig.sent(), fields('Sprint could not start', 'Last error: '));
    });

    test('no word is left without a setting, and none once the run has begun', async () => {
        const unset = await failing('stop-checks-unset', { extraArgs: ['--supervised', '--run-id', 's1'], extraEnv: { FLEET_SPRINT_DECISION_NOTIFY: '' } });
        assert.equal(unset.exitCode, 1, unset.output);
        const begun = await launchSprint('stop-begun', { goOn: true, server: async (tool, args) => (tool === 'execute_command' && args.command.startsWith('bd list') ? { isError: true, content: [{ type: 'text', text: 'down' }] } : undefined),
            extraArgs: ['--decision-notify', setting, '--supervised', '--run-id', 's1'] });
        assert.match(begun.output, /Starting fleet-sprint/);
        assert.notEqual(begun.exitCode, 0, begun.output);
        for (const run of [unset, begun]) assert.equal(fs.existsSync(getRunningRunStatePath('s1', { APRA_FLEET_DATA_DIR: run.dataDir })), false);
    });

    test('a send that fails or never answers leaves the exit code', async () => {
        const refused = await failing('stop-refused', { extraArgs: ['--decision-notify', setting], send: () => ({ isError: true, content: [{ type: 'text', text: 'down' }] }) });
        const silent = await failing('stop-silent', { extraArgs: ['--decision-notify', JSON.stringify({ ...NOTIFY, timeout_s: 1 })], send: () => new Promise(() => {}) });
        for (const run of [refused, silent]) {
            assert.equal(run.exitCode, 1, run.output);
            assert.equal(run.sent.length, 2);
            assert.match(run.output, /NOTIFICATION FAILED \(message\)/);
        }
    });
});

describe('the real supervisor (bin/serve.mjs)', () => {
    const children = createProcessTracker();
    const cleanups = [];
    after(async () => {
        children.killAll();
        for (const c of cleanups.reverse()) await c();
    });

    test('sprints that ended while no supervisor ran: one message each at the next start, none at the one after', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'stop-messages-serve-'));
        cleanups.push(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
        const [dataDir, seDir] = [path.join(dir, 'fleet'), path.join(dir, 'se')];
        fs.mkdirSync(dataDir);
        fs.mkdirSync(seDir);
        const fleet = await stubFleet(['m0']);
        cleanups.push(() => fleet.close());
        fleet.publish(dataDir);
        const beads = await createBeadsFixture();
        cleanups.push(beads.cleanup);

        const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
        await once(gone, 'exit');
        const DOWN = [
            ['stalled', { outcome: 'stalled', lastError: 'nothing is ready' }, 'Sprint stalled'],
            ['not-started', { outcome: 'could-not-start', lastError: 'member unreachable' }, 'Sprint could not start'],
            ['crashed', { outcome: 'crashed', lastError: 'boom' }, 'Sprint crashed'],
            ['killed', null, 'Sprint crashed'],
            ['passed', { outcome: 'finished' }, null],
            ['failed', { outcome: 'finished', exitReason: null }, null],
            ['stopped', { outcome: 'operator-stop' }, null],
            ['blocked', { outcome: 'blocked-on-operator' }, null],
            ['unmarked', { outcome: 'crashed' }, null, { supervised: undefined }],
            ['unconfigured', { outcome: 'crashed' }, null, { decisionNotify: undefined }],
        ];
        const ledger = createLedger({ filePath: path.join(seDir, LEDGER_FILENAME) });
        await ledger.start();
        for (const [i, [id, runEnd, , over]] of DOWN.entries()) {
            await ledger.claim(id, reservation({ members: [`m${i}`], issueRoots: [`bd-${i}`], branch: `feat/${id}`, childPid: gone.pid, logPath: path.join(seDir, `${id}.log`), ...over }));
            if (!runEnd) continue;
            const file = getTerminalRunStatePath(id, { APRA_FLEET_DATA_DIR: dataDir });
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify({ runId: id, ...savedRun(runEnd) }));
        }
        /** Wait until that many messages arrived; a start or a shutdown waits for none of them. */
        const arrived = async (n) => {
            const end = Date.now() + scaledTimeout(15000, { concurrency: TEST_CONCURRENCY, multiplier: 3 });
            while (sends().length < n && Date.now() < end) await new Promise((r) => { setTimeout(r, 50); });
        };
        const sends = () => fleet.calls.filter((c) => c.name === 'send_message' || c.name === 'send_email');

        /** Start the supervisor, wait until it answers, run `whileUp`, shut it down and wait for its exit. */
        async function serveOnce(whileUp = async () => {}) {
            const port = await new Promise((resolve) => {
                const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
            });
            const env = envWithoutBeadsDir({ APRA_FLEET_DATA_DIR: dataDir, FLEET_SE_DATA_DIR: seDir });
            delete env.FLEET_SPRINT_DECISION_NOTIFY;
            const child = spawn(process.execPath, [path.join(PKG, 'bin', 'serve.mjs'), '--port', String(port), '--beads-dir', beads.dir],
                { cwd: PKG, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
            children.track(child);
            let output = '';
            child.stdout.on('data', (d) => { output += d; });
            child.stderr.on('data', (d) => { output += d; });
            const exited = once(child, 'exit');
            const url = `http://127.0.0.1:${port}`;
            const end = Date.now() + scaledTimeout(15000, { concurrency: TEST_CONCURRENCY, multiplier: 6 });
            for (;;) {
                if (child.exitCode !== null) throw new Error(`serve.mjs ended early:\n${output}`);
                if (Date.now() > end) throw new Error(`serve.mjs did not answer:\n${output}`);
                try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* not up yet */ }
                await new Promise((r) => { setTimeout(r, 100); });
            }
            await whileUp(url);
            await fetch(`${url}/api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
            await exited;
            return output;
        }

        const output = await serveOnce(() => arrived(8));
        const ofSprint = (id) => sends().filter((c) => JSON.stringify(c.args).includes(`feat/${id}\\n`));
        for (const [id, , title] of DOWN) {
            const mine = ofSprint(id);
            assert.deepEqual(mine.map((c) => c.name), title ? ['send_message', 'send_email'] : [], `${id}\n${output}`);
            if (title) assert.ok(mine[0].args.content.startsWith(`${title}: ${id}\n`), mine[0].args.content);
        }
        assert.equal(sends().length, 8);
        assert.match(ofSprint('crashed')[0].args.content, /Dashboard: http:\/\/127\.0\.0\.1:\d+\/sprints\/crashed\/live/);

        await serveOnce(async (url) => {
            const sprints = await (await fetch(`${url}/api/sprints`)).text();
            assert.ok(!sprints.includes('ops@example.com'), sprints);
            // A refused launch through the real route: the same answer, one message per channel.
            const launch = (body) => fetch(`${url}/api/sprints`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
            const res = await launch({ issue: 'bd-1', members: ['m0'], branch: 'main', base: 'main', decisionNotify: NOTIFY });
            assert.equal(res.status, 400);
            await arrived(10);
        });
        assert.equal(sends().length, 10, 'the second start sends nothing for the old sprints');
        assert.ok(sends()[8].args.content.startsWith('Sprint could not start: none yet'), sends()[8].args.content);
    });
});
