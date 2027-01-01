import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';

import {
    REFUSAL_REPEAT_MS, MAX_REFUSALS, classifySprintEnd, isLaunchFailed, lastErrorFromLog, lastLogLine, storableNotifyConfig, createSprintNotices, LOG_TAIL_BYTES,
} from '../src/supervisor/sprint-notices.mjs';
import { createCloudOrders } from '../src/supervisor/cloud-orders.mjs';
import { createLedger } from '../src/supervisor/ledger.mjs';
import { createSpawner } from '../src/supervisor/spawner.mjs';
import { createNoticesRig, reservation, savedRun, until, NOTIFY, TOKEN, TOKEN_PART, RESERVED_AT } from './helpers/sprint-notices-rig.mjs';

// The supervisor's one message per stalled, crashed or not started sprint:
// how an end is judged, the once-only record, and what is stored.
// The whole chain is covered in sprint-stop-messages.test.mjs.

const OUTCOMES = [
    ['stalled', savedRun({ outcome: 'stalled' }), 'stalled'],
    ['could not start', savedRun({ outcome: 'could-not-start' }), 'could-not-start'],
    ['crashed', savedRun({ outcome: 'crashed' }), 'crashed'],
    ['finished', savedRun({ outcome: 'finished' }), null],
    ['operator stop', savedRun({ outcome: 'operator-stop' }), null],
    ['blocked on operator', savedRun({ outcome: 'blocked-on-operator' }), null],
    ['a survived error that ended well', savedRun({ outcome: 'finished' }, { extensions: { terminal: { verdict: 'ABORTED' } } }), null],
    ['only a leftover ABORTED record and a result', savedRun(null, { result: { verdict: 'PASS' }, extensions: { terminal: { verdict: 'ABORTED' } } }), null],
    ['no run end, SIGTERM', savedRun(null, { terminalReason: 'SIGTERM' }), 'crashed'],
    ['no run end, SIGINT', savedRun(null, { terminalReason: 'SIGINT' }), null],
    ['no run end, failed without a result', savedRun(null), 'crashed'],
    ['no run end, a success', savedRun(null, { status: 'success' }), null],
    ['no state at all', null, 'crashed'],
    ['a state that is not an object', true, null],
];
for (const [name, state, event] of OUTCOMES) {
    test(`the saved state decides: ${name} -> ${event}`, () => {
        assert.equal(classifySprintEnd({ reservedAt: RESERVED_AT }, state).event, event);
    });
}

test('without a saved state: an operator stop is silent, a death in the launch window never started', () => {
    const at = (s) => new Date(Date.parse(RESERVED_AT) + s * 1000).toISOString();
    const entry = (s) => ({ reservedAt: RESERVED_AT, exitedAt: at(s) });
    assert.equal(classifySprintEnd(entry(5), null).event, 'could-not-start');
    assert.equal(classifySprintEnd(entry(61), null).event, 'crashed');
    assert.equal(classifySprintEnd(entry(61), null, { windowMs: 90_000 }).event, 'could-not-start');
    assert.equal(classifySprintEnd({ ...entry(5), stoppedBy: { sub: 'u' } }, null).event, null);
    assert.equal(classifySprintEnd({ stoppedBy: { sub: 'u' } }, savedRun(null, { terminalReason: 'SIGTERM' })).event, null);
    assert.equal(isLaunchFailed(entry(0)), false);
    assert.equal(isLaunchFailed({ reservedAt: RESERVED_AT }), false);
});

test('the last error of a log is the one that ended the process, not one it survived', () => {
    const old = 'fatal: harmless\nstill working\n';
    const thrown = "\u001b[31mError: boom\u001b[0m\n    at f (x.js:1) {\n  code: 'X'\n}\n";
    const CASES = [
        ['killed', old, {}, ''],
        ['killed right after the line', 'fatal: harmless\n', {}, ''],
        ['an error code, but the log went on', old, { exitedWithError: true }, ''],
        ['an error code after the error', old + thrown, { exitedWithError: true }, 'Error: boom'],
        ['an uncaught exception, exit not seen', `${old}${thrown}\nNode.js v22.1.0\n`, {}, 'Error: boom'],
        ['out of memory', `${old}FATAL ERROR: heap out of memory\n----- Native stack trace -----\n\n 1: 0x1 node::Abort()\n`, {}, 'FATAL ERROR: heap out of memory'],
        ['failed its own checks', 'Error: no member\nRegister it first.\n', { failedItself: true }, 'Error: no member'],
        ['empty', '', { exitedWithError: true }, ''],
    ];
    for (const [name, text, opts, expected] of CASES) assert.equal(lastErrorFromLog(text, opts), expected, name);
    assert.equal(lastLogLine('one\n\u001b[31mtwo\u001b[0m\n    at f (x.js:1)\n}\n\nNode.js v22.1.0\n'), 'two');
    assert.equal(lastLogLine(''), '');
});

test('the stored setting is the given one, never with a secret in its dashboard link', () => {
    assert.deepEqual(storableNotifyConfig(JSON.stringify(NOTIFY)), NOTIFY);
    assert.equal(storableNotifyConfig(undefined), null);
    assert.throws(() => storableNotifyConfig({ password: 'x' }));
    const stored = storableNotifyConfig({ dashboard_url: `http://bot:${TOKEN}@127.0.0.1:1/` });
    assert.ok(!JSON.stringify(stored).includes(TOKEN_PART), JSON.stringify(stored));
});

test('the ledger keeps the mark and the setting over a restart, and drops unusable ones', async (t) => {
    const rig = await createNoticesRig(t);
    const filePath = path.join(rig.dir, 'own-ledger.json');
    const ledger = createLedger({ filePath });
    await ledger.start();
    await ledger.claim('s1', reservation());
    await ledger.claim('s2', reservation({ members: ['bob'], issueRoots: ['bd-3'], supervised: 'yes', decisionNotify: 'x' }));
    const again = createLedger({ filePath });
    await again.start();
    assert.equal(again.get('s1').supervised, true);
    assert.deepEqual(again.get('s1').decisionNotify, NOTIFY);
    assert.ok(!('supervised' in again.get('s2')) && !('decisionNotify' in again.get('s2')));
});

test('the record is on disk before the release, and two callers get one message', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation());
    const [entry] = s.ledger.list();
    const notices = await Promise.all([s.notices.claimEnd(entry, null), s.notices.claimEnd(entry, null)]);
    assert.equal((await rig.records()).s1.state, 'claimed');
    assert.equal(notices.filter(Boolean).length, 1);
    assert.deepEqual(rig.sent(), []);
    notices.find(Boolean).send();
    await s.notices.stop();
    assert.equal(rig.sent().length, 2);
    assert.equal((await rig.records()).s1.state, 'sent');
});

test('a message that a channel refuses is recorded as failed and not sent again', async (t) => {
    const rig = await createNoticesRig(t, {
        respond: (tool) => (tool === 'send_email' ? { isError: true, content: [{ type: 'text', text: 'no credential' }] } : undefined),
    });
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation());
    await s.pass();
    assert.equal((await rig.records()).s1.state, 'failed');
    assert.ok(rig.logs.some((l) => /^ERROR .*NOTIFICATION FAILED \(email\)/.test(l)), rig.logs.join('\n'));
    const next = await rig.boot();
    await next.ledger.claim('s1', reservation());
    await next.pass();
    assert.equal(rig.sent().length, 2);
});

test('old finished records go first; those still held or not finished stay', async (t) => {
    const rig = await createNoticesRig(t);
    const held = new Set(['s0']);
    const notices = createSprintNotices({
        dataDir: rig.dir, maxRecords: 3, isHeld: (id) => held.has(id), logger: { log() {} }, env: {},
        createFleetApi: () => ({ sendMessage: async () => ({ content: [] }), sendEmail: async () => ({ content: [] }) }),
    });
    for (const id of ['s0', 's1', 's2', 's3', 's4']) {
        (await notices.claimEnd({ sprintId: id, ...reservation() }, null)).send();
        await notices.stop();
    }
    assert.deepEqual(Object.keys(await rig.records()), ['s0', 's3', 's4']);
});

test('a damaged record file is moved away with one loud line, and messages go on', async (t) => {
    const rig = await createNoticesRig(t);
    await fsp.writeFile(rig.noticesFile, '{ not json');
    const s = await rig.boot();
    assert.equal(rig.logs.filter((l) => /^ERROR .*is damaged/.test(l)).length, 1, rig.logs.join('\n'));
    assert.ok((await fsp.readdir(rig.dir)).some((f) => f.includes('.damaged-')));
    await s.ledger.claim('s1', reservation());
    await s.pass();
    assert.equal(rig.sent().length, 2);
});

test('a record file that cannot be read sends nothing and still releases', async (t) => {
    const rig = await createNoticesRig(t);
    await fsp.mkdir(rig.noticesFile);
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation());
    await s.pass();
    assert.deepEqual(rig.sent(), []);
    assert.deepEqual(s.ledger.list(), []);
    assert.ok(rig.logs.some((l) => /^ERROR .*cannot be read/.test(l)), rig.logs.join('\n'));
});

test('an operator who ends a sprint gets no message, also from a pass that meets the dying process', async (t) => {
    const rig = await createNoticesRig(t);
    const alive = new Set([4242]);
    let s;
    s = await rig.boot({ alive, hooks: { onKill: async (pid) => { alive.delete(pid); await s.pass(); } } });
    await s.ledger.claim('s1', reservation());
    await s.reconciler.forceRelease('s1', { reason: 'stop' });
    assert.deepEqual(s.killed, [4242]);
    await s.pass();
    assert.deepEqual(rig.sent(), []);
    assert.equal((await rig.records()).s1.state, 'operator-stop');
});

test('the log tail starts at a whole line, so no half secret can pass the mask', async (t) => {
    const rig = await createNoticesRig(t);
    const logPath = path.join(rig.dir, 's1.log');
    // The cut of the tail falls inside the token.
    await fsp.writeFile(logPath, `${'x'.repeat(50)} ${TOKEN}${'z'.repeat(LOG_TAIL_BYTES - 20)}`);
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation({ logPath }));
    await s.pass();
    assert.equal(rig.sent().length, 2);
    assert.ok(!JSON.stringify(rig.sent()).includes(TOKEN_PART));
});

test('a program that cannot be started is an error of the launch, not the end of the supervisor', async (t) => {
    const rig = await createNoticesRig(t);
    const errors = [];
    const spawner = createSpawner({
        basePort: 9300, isPortAvailable: async () => true, dataDir: rig.dir, command: path.join(rig.dir, 'no-such-program'),
        logger: { log() {}, error: (...a) => errors.push(a.join(' ')) },
    });
    await assert.rejects(spawner.spawnSprint({ issue: 'bd-1', members: 'alice', branch: 'feat/x', base: 'main', runId: 's1' }),
        (err) => /did not return a pid/.test(err.message) && typeof err.logPath === 'string');
    await until('the reason of the failed start', () => errors.some((l) => l.includes('ENOENT')));
});

test('reconcile() alone reports a dead sprint that no watchdog pass has met, once', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    await s.ledger.claim('s1', reservation());
    await rig.saveState('s1', savedRun({ outcome: 'stalled', lastError: 'nothing is ready' }));
    await s.history.start();
    assert.deepEqual((await s.reconciler.reconcile()).released, ['s1']);
    await s.pass();
    await s.reconciler.reconcile();
    await s.notices.stop();
    assert.deepEqual(rig.sent().map(([channel]) => channel), ['message', 'email']);
    assert.ok(rig.sent()[0][1].content.startsWith('Sprint stalled: s1\n'), rig.sent()[0][1].content);
    assert.deepEqual(s.ledger.list(), []);
});

const LAUNCH = { issue: 'PROJ-1, PROJ-2', members: ['alice'], branch: 'feat/x', base: 'main', decisionNotify: NOTIFY };
/** Every field of the message, in the chat text and in the mail. */
function assertBoth(sent, parts) {
    assert.deepEqual(sent.map(([channel]) => channel), ['message', 'email']);
    const [[, message], [, email]] = sent;
    assert.equal(message.member_id, 'operator-1');
    assert.equal(email.to, 'ops@example.com');
    for (const text of [message.content, `${email.subject}\n\n${email.body}`]) {
        for (const part of parts) assert.ok(text.includes(part), `missing "${part}" in: ${text}`);
    }
}

test('a refused launch sends one message per channel and answers as before; a check-only request sends nothing', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    const bad = { ...LAUNCH, branch: 'main' };
    await s.controller.checkSetup(bad);
    await s.notices.stop();
    assert.deepEqual(rig.sent(), []);
    await assert.rejects(s.controller.launch(bad), (err) => err.status === 400);
    await s.notices.stop();
    assertBoth(rig.sent(), ['Sprint could not start: none yet (the launch was refused)', 'Branch: main', 'Issues: PROJ-1, PROJ-2',
        'Last error: ', 'Log: none (no sprint process was started)', 'Dashboard: http://127.0.0.1:8787']);
    assert.ok(!rig.sent()[0][1].content.includes('Last error: unknown'));
});

test('a launch whose process cannot be started sends one message with the sprint id and its log', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot({ spawn: () => { throw new Error(`spawn refused for ${TOKEN}`); } });
    await assert.rejects(s.controller.launch(LAUNCH), (err) => err.status === 500);
    await s.notices.stop();
    assertBoth(rig.sent(), ['Sprint could not start: PROJ-1-', 'Branch: feat/x', 'Issues: PROJ-1, PROJ-2', 'Last error: spawn refused',
        `Log: ${rig.dir}`, 'Dashboard: http://127.0.0.1:8787']);
    assert.ok(!JSON.stringify(rig.sent()).includes(TOKEN_PART));
});

test('a cloud order that is asked again after a refusal sends one message, and its sprint is still reported when it starts later', async (t) => {
    const rig = await createNoticesRig(t);
    const first = await rig.boot();
    const order = { order: true, sprintId: 'order-1' };
    for (let i = 0; i < 2; i += 1) await assert.rejects(first.controller.launch({ ...LAUNCH, branch: 'main' }, order));
    await first.notices.stop();
    const alive = new Set([7000]);
    const second = await rig.boot({ alive });
    await assert.rejects(second.controller.launch({ ...LAUNCH, branch: 'main' }, order));
    await second.notices.stop();
    assertBoth(rig.sent(), ['Sprint could not start: order-1\n', 'Branch: main\n']);
    await second.controller.launch(LAUNCH, order);
    alive.clear();
    await second.pass();
    assert.deepEqual(rig.sent().filter(([c]) => c === 'message').map(([, o]) => o.content.split('\n')[0]), ['Sprint could not start: order-1', 'Sprint crashed: order-1']);
});

const diskFull = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });
const titles = (rig) => rig.sent().filter(([c]) => c === 'message').map(([, o]) => o.content.split('\n')[0]);

for (const [name, fail] of [
    ['whose reservation cannot be written', (s, err) => { s.ledger.claim = async () => { throw err; }; return {}; }],
    ['whose hook after the start fails', (s, err) => ({ afterSpawn: async () => { throw err; } })],
]) {
    test(`a launch ${name} sends one message that names the running process, and answers with the same error`, async (t) => {
        const rig = await createNoticesRig(t);
        const alive = new Set([7000]);
        const s = await rig.boot({ alive });
        const err = diskFull();
        await assert.rejects(s.controller.launch(LAUNCH, fail(s, err)), (e) => e === err);
        await s.notices.stop();
        assertBoth(rig.sent(), ['Sprint could not start: PROJ-1-', 'Branch: feat/x', 'Issues: PROJ-1, PROJ-2',
            'Last error: the sprint process (pid 7000) was started and may still run, but this supervisor has no reservation for it: no space left', `Log: ${rig.dir}`]);
        assert.deepEqual([s.killed, s.ledger.list()], [[], []], 'the process is left alone');
        alive.clear();
        await s.pass();
        assert.equal(rig.sent().length, 2);
    });

    test(`a launch ${name} sends nothing without a setting`, async (t) => {
        const rig = await createNoticesRig(t);
        const s = await rig.boot();
        const { decisionNotify, ...plain } = LAUNCH;
        const err = diskFull();
        await assert.rejects(s.controller.launch(plain, fail(s, err)), (e) => e === err);
        await s.notices.stop();
        assert.deepEqual(rig.sent(), []);
    });
}

test('a launch whose last check before the start fails starts nothing and sends one message, also when the order is asked again', async (t) => {
    const rig = await createNoticesRig(t);
    const spawned = [];
    const s = await rig.boot({ spawn: (...a) => { spawned.push(a); } });
    const err = diskFull();
    const order = { order: true, sprintId: 'order-1', beforeSpawn: async () => { throw err; } };
    for (let i = 0; i < 2; i += 1) await assert.rejects(s.controller.launch(LAUNCH, order), (e) => e === err);
    await s.notices.stop();
    assertBoth(rig.sent(), ['Sprint could not start: order-1\n', 'Last error: no space left', 'Log: none (no sprint process was started)']);
    assert.deepEqual(spawned, []);
});

test('the same refusal is told once an hour; another reason, or a launch that went through, makes it news', async (t) => {
    const rig = await createNoticesRig(t);
    let ms = Date.parse(RESERVED_AT);
    const s = await rig.boot({ now: () => new Date(ms).toISOString(), alive: new Set([7000]) });
    const count = async () => { await s.notices.stop(); return titles(rig).length; };
    const refused = (over) => assert.rejects(s.controller.launch({ ...LAUNCH, ...over }), (err) => err.status >= 400 && err.status < 500);
    const busy = {};
    await s.ledger.claim('other', { members: ['alice'], issueRoots: ['bd-9'], childPid: 7000 });
    await refused(busy);
    await refused(busy);
    await refused({ issue: 'PROJ-2,PROJ-1' });
    assert.equal(await count(), 1, 'an identical refusal is not told again');
    await refused({ maxCycles: -1 });
    assert.equal(await count(), 2, 'another reason');
    await refused({ branch: 'feat/y' });
    assert.equal(await count(), 3, 'another branch');
    await refused({ issue: 'PROJ-3' });
    assert.equal(await count(), 4, 'other issues');
    ms += REFUSAL_REPEAT_MS - 1;
    await refused(busy);
    assert.equal(await count(), 4);
    ms += 1;
    await refused(busy);
    assert.equal(await count(), 5, 'an hour later');
    await s.ledger.release('other');
    const { sprintId } = await s.controller.launch(LAUNCH);
    await s.ledger.release(sprintId);
    await s.ledger.claim('other', { members: ['alice'], issueRoots: ['bd-9'], childPid: 7000 });
    await refused(busy);
    assert.equal(await count(), 6, 'a launch went through in between');
});

test('the refusals remembered are bounded: the oldest is forgotten first', async () => {
    const sent = [];
    const notices = createSprintNotices({
        dataDir: 'unused', env: {}, logger: { log() {} },
        createFleetApi: () => ({ sendMessage: async (o) => { sent.push(o); return { content: [] }; }, sendEmail: async () => ({ content: [] }) }),
    });
    const refuse = (i) => notices.launchFailed({ request: { ...LAUNCH, issue: `bd-${i}` }, error: new Error('busy') });
    for (let i = 0; i <= MAX_REFUSALS; i += 1) refuse(i);
    refuse(MAX_REFUSALS);
    await notices.stop();
    assert.equal(sent.length, MAX_REFUSALS + 1);
    refuse(0);
    await notices.stop();
    assert.equal(sent.length, MAX_REFUSALS + 2);
});

const ORDER = '01KDXR8N0000000000000000A1';
/** Orders over a supervisor of the rig, whose first `failures` reservations fail. */
async function startOrder(rig, { failures }) {
    const alive = new Set([7000]);
    const s = await rig.boot({ alive, noticesEnv: { FLEET_SPRINT_DECISION_NOTIFY: JSON.stringify(NOTIFY) } });
    await s.history.start();
    const claim = s.ledger.claim.bind(s.ledger);
    let left = failures;
    s.ledger.claim = async (...a) => { if (left > 0) { left -= 1; throw diskFull(); } return claim(...a); };
    const orders = createCloudOrders({
        controller: s.controller, ledger: s.ledger, history: s.history, reconciler: s.reconciler,
        dataDir: rig.dir, repoRoot: rig.dir, logger: { log() {}, error() {} },
        backlogMember: { get: () => ({ status: 'ready', member: { name: 'sup' } }) },
        readTerminalState: () => null, checkRequirementsFile: async () => null,
        verifyChild: async (pid) => ({ status: alive.has(pid) ? 'match' : 'gone' }),
    });
    await orders.start();
    const request = { runId: 'run-1', supervisor: 'sup', launch: { issue: 'PROJ-1', members: ['alice'], branch: 'feat/x', base: 'main' } };
    const { storeId } = await orders.check(ORDER, request);
    return { s, orders, alive, check: () => orders.check(ORDER, request), run: () => orders.startSprint(ORDER, { ...request, storeId }) };
}

test('a cloud order that waits for a member sends nothing; when it is given up, one message; when it starts or is stopped, none', async (t) => {
    for (const [end, expected] of [['given up', 1], ['starts', 0], ['stopped', 0]]) {
        const rig = await createNoticesRig(t);
        const { s, orders, run, alive } = await startOrder(rig, { failures: 0 });
        await s.ledger.claim('other', { members: ['alice'], issueRoots: ['bd-9'], childPid: 7000 });
        for (let i = 0; i < 2; i += 1) await assert.rejects(run(), (err) => err.findings.some((f) => f.code === 'member_in_use'));
        await s.notices.stop();
        assert.deepEqual(rig.sent(), [], 'it may still start');
        if (end === 'starts') {
            await s.ledger.release('other');
            alive.add(7000);
            assert.equal((await run()).phase, 'running');
        }
        if (end === 'stopped') await orders.stopRun('run-1');
        assert.deepEqual([await orders.gaveUp(ORDER), await orders.gaveUp(ORDER)], [{ reported: expected === 1 }, { reported: false }], end);
        await s.notices.stop();
        assert.deepEqual(titles(rig), expected ? [`Sprint could not start: cloud-${ORDER}`] : [], end);
        if (expected) assert.match(rig.sent()[0][1].content, /Last error: .*already claims \[alice\]/);
    }
});

test('a cloud order whose member is taken just before the start waits too', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot();
    const waits = [];
    const taken = Object.assign(new Error('taken'), { code: 'member_in_use', findings: [{ level: 'error', code: 'member_in_use' }] });
    const order = { order: true, sprintId: 'order-1', onWaiting: (report) => waits.push(report), beforeSpawn: async () => { throw taken; } };
    await assert.rejects(s.controller.launch(LAUNCH, order), (e) => e === taken);
    await s.notices.stop();
    assert.deepEqual([rig.sent(), waits.length], [[], 1]);
    // Any other reason is told at once.
    await assert.rejects(s.controller.launch({ ...LAUNCH, branch: 'main' }, order));
    await s.notices.stop();
    assert.deepEqual([titles(rig), waits.length], [['Sprint could not start: order-1'], 1]);
});

test('a cloud order whose run is stopped just before the start sends nothing', async (t) => {
    const rig = await createNoticesRig(t);
    const { s, orders, run } = await startOrder(rig, { failures: 0 });
    // The launch has passed its first look at the stopped runs when the stop is written.
    const [started, stopped] = await Promise.allSettled([run(), orders.stopRun('run-1')]);
    assert.equal(started.reason?.code, 'stopped');
    assert.equal(stopped.value?.ended, true);
    await s.notices.stop();
    assert.deepEqual([rig.sent(), s.ledger.list()], [[], []]);
});

test('a cloud order that gets its reservation at the second try runs: no could-not-start message, and its crash is reported', async (t) => {
    const rig = await createNoticesRig(t);
    const { s, alive, run } = await startOrder(rig, { failures: 1 });
    assert.equal((await run()).phase, 'running');
    await s.notices.stop();
    assert.deepEqual(rig.sent(), []);
    alive.clear();
    await s.pass();
    assert.deepEqual(titles(rig), [`Sprint crashed: cloud-${ORDER}`]);
});

test('a cloud order that stays without a reservation sends one message, also after an earlier refusal and when it is reserved later', async (t) => {
    const rig = await createNoticesRig(t);
    const { s, orders, alive, run } = await startOrder(rig, { failures: 2 });
    await assert.rejects(s.controller.launch({ ...LAUNCH, branch: 'main' }, { order: true, sprintId: `cloud-${ORDER}` }));
    await s.notices.stop();
    assert.equal(titles(rig).length, 1, 'the refusal');
    await assert.rejects(run(), /no space left/);
    await s.notices.stop();
    assert.equal(titles(rig).length, 2);
    assert.match(rig.sent().filter(([c]) => c === 'message')[1][1].content, /process \(pid 7000\) was started/);
    assert.equal((await orders.state(ORDER)).phase, 'running');
    assert.ok(s.ledger.get(`cloud-${ORDER}`), 'reserved by the later question');
    alive.clear();
    await s.pass();
    assert.equal(titles(rig).length, 2);
});

test('a launch stores the mark and the setting, and no answer of the API shows the setting', async (t) => {
    const rig = await createNoticesRig(t);
    const s = await rig.boot({ alive: new Set([7000]) });
    const answer = await s.controller.launch({ ...LAUNCH, decisionNotify: { ...NOTIFY, message_member: 'marker-member' } });
    const entry = s.ledger.get(answer.sprintId);
    assert.equal(entry.supervised, true);
    assert.equal(entry.decisionNotify.message_member, 'marker-member');
    const shown = JSON.stringify([
        answer, await s.controller.listSprints(), await s.controller.getSprint(answer.sprintId),
        await s.reconciler.forceRelease(answer.sprintId, {}),
    ]);
    assert.ok(!shown.includes('marker-member') && !shown.includes('ops@example.com'), shown);
});

test('the environment is used without a setting in the request; an unusable one sends nothing', async (t) => {
    const rig = await createNoticesRig(t);
    const { decisionNotify, ...plain } = LAUNCH;
    for (const [value, used] of [[JSON.stringify(NOTIFY), true], ['{ not json', false], [undefined, false]]) {
        const s = await rig.boot({ noticesEnv: { FLEET_SPRINT_DECISION_NOTIFY: value } });
        const before = rig.sent().length;
        await assert.rejects(s.controller.launch({ ...plain, branch: 'main' }));
        await s.notices.stop();
        assert.equal(rig.sent().length - before, used ? 2 : 0, String(value));
    }
    const s = await rig.boot({ noticesEnv: { FLEET_SPRINT_DECISION_NOTIFY: JSON.stringify(NOTIFY) } });
    await assert.rejects(s.controller.launch({ ...plain, decisionNotify: { password: 'x' } }), (err) => err.field === 'decisionNotify');
    await s.notices.stop();
    assert.equal(rig.sent().length, 2, 'an invalid request setting does not fall back to the environment');
});
