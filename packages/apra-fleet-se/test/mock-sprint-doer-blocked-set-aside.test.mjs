import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import { openBlocksDependents } from '../fleet-sprint/beads-scope.mjs';
import {
    invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures,
} from '../fleet-sprint/dolt-sync.mjs';
import {
    doerBlockedReason, hasDoerBlockedNote, buildDoerBlockedNoteCommand,
} from '../fleet-sprint/beads-transitions.mjs';

// =============================================================================
// A bead a doer reports BLOCKED (named per bead via the report's blockedIds)
// is set aside for the rest of the run together with every open bead that
// depends on it over 'blocks' edges (sprintState.doctorBlockedIds in
// phases/develop.mjs). Its higher-order lane-mates are NOT set aside but are
// held by lane order (lane order is a prerequisite), and count as stuck for
// the immediate stall. A report that leaves beads open WITHOUT status
// BLOCKED sets nothing aside.
//
// The doer's stated reason is also appended to the notes of each bead the
// report blocked (waiting or set aside): once per reason, secrets masked.
// =============================================================================

const check = (cond, msg) => assert.ok(cond, msg);

const assignedIds = (opts) => {
    const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const approve = async () => ({
    content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }],
});
const doerDispatches = (scenario) => scenario.dispatched.filter((d) => d.agent === 'doer');
const dispatchedIds = (d) => {
    const match = d.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const resetSyncMemo = () => {
    invalidateSyncRemoteCache();
    clearLastSyncedTip();
    clearTipProbeFailures();
};
const setAsideEntries = (logs) => {
    const out = {};
    for (const m of logs) {
        if (!m.includes('Doer BLOCKED set-aside')) continue;
        const json = m.slice(m.indexOf('Entries: ') + 'Entries: '.length);
        Object.assign(out, JSON.parse(json));
    }
    return out;
};
// Every engine command that appends a doer BLOCKED note.
const noteCommands = (scenario) => scenario.commandLog
    .filter((c) => typeof c === 'string' && c.includes('--append-notes "Blocked (doer, '));

const LANE = ['Task: lane first', 'Task: lane second', 'Task: lane third'];
const DEPENDENT = 'Task: depends on first';
const DEPENDENT_2 = 'Task: depends on dependent';

// One 3-bead lane (all ready at once), plus a two-deep blocks chain hanging off
// the lane's first bead: DEPENDENT depends on LANE[0], DEPENDENT_2 on DEPENDENT.
const wireGraph = async ({ runCmd: rc, tempDir: td, tasks }) => {
    const id = (title) => tasks.find((x) => x.title === title).id;
    for (let i = 0; i < LANE.length; i++) {
        await rc(`bd update ${id(LANE[i])} --set-metadata streak=lane-x --set-metadata streakOrder=${i + 1}`, td);
    }
    await rc(`bd update ${id(DEPENDENT)} --set-metadata streak=lane-y --set-metadata streakOrder=1`, td);
    await rc(`bd update ${id(DEPENDENT_2)} --set-metadata streak=lane-y --set-metadata streakOrder=2`, td);
    await rc(`bd dep add ${id(DEPENDENT)} ${id(LANE[0])}`, td);
    await rc(`bd dep add ${id(DEPENDENT_2)} ${id(DEPENDENT)}`, td);
};
const specs = [...LANE, DEPENDENT, DEPENDENT_2].map((title) => ({ title }));

test('unit: openBlocksDependents walks blocks edges transitively, skips closed and parent-child', () => {
    const scope = [
        { id: 'a', status: 'open', dependencies: [{ depends_on_id: 'epic', type: 'parent-child' }] },
        { id: 'b', status: 'open', dependencies: [{ depends_on_id: 'a', type: 'blocks' }] },
        { id: 'c', status: 'open', dependencies: [{ depends_on_id: 'b', type: 'blocks' }] },
        { id: 'd', status: 'closed', dependencies: [{ depends_on_id: 'a', type: 'blocks' }] },
        { id: 'e', status: 'open', dependencies: [{ depends_on_id: 'd', type: 'blocks' }] },
        { id: 'f', status: 'open', dependencies: [{ depends_on_id: 'a', type: 'parent-child' }] },
        { id: 'g', status: 'open', dependencies: [] },
    ];
    const deps = openBlocksDependents(['a'], scope);
    assert.deepEqual([...deps.entries()].sort(), [['b', 'a'], ['c', 'a']]);
    assert.equal(openBlocksDependents(['g'], scope).size, 0);
    assert.equal(openBlocksDependents([], scope).size, 0);
});

test('mock sprint: a BLOCKED bead and its dependent chain are set aside; its later lane-mates are held by lane order, not set aside', async () => {
    resetSyncMemo();
    await withScenarioMarkers('doer blocked set-aside', async () => {
        let blockedId = null;
        const scenario = await runDevelopLoopScenario('dbsa-blocked', {
            members: ['local'],
            taskSpecs: specs,
            maxCycles: 2,
            beforeSprint: wireGraph,
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                const list = JSON.parse((await rc('bd list --json', td)).stdout || '[]');
                const first = list.find((b) => b.title === LANE[0]);
                if (first && ids.includes(first.id)) {
                    // Blocked on the lane's first bead; stops without reaching the
                    // other two (same-lane stop rule).
                    blockedId = first.id;
                    return { content: [{ text: JSON.stringify({ status: 'BLOCKED', closedIds: [], blockedIds: [first.id], notes: 'Blocked: needs live evidence.' }) }] };
                }
                for (const id of ids) await rc(`bd close ${id}`, td);
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Done.' }) }] };
            },
            reviewerHandler: approve,
        });
        const id = (title) => scenario.tasks.find((t) => t.title === title).id;
        const [a, b, c] = LANE.map(id);
        const d = id(DEPENDENT);
        const e = id(DEPENDENT_2);
        check(blockedId === a, 'the doer must have been dispatched on the lane first bead');
        // One note, on the named bead only: none on the unnamed lane-mates
        // or on the dependents.
        assert.deepEqual(noteCommands(scenario), [
            `bd update ${a} --append-notes "Blocked (doer, 2027-01-15): Blocked: needs live evidence."`,
        ]);

        const doers = doerDispatches(scenario);
        assert.deepEqual(dispatchedIds(doers[0]).slice().sort(), [a, b, c].sort(), 'round 1 dispatches the whole lane');
        // Intentional v2 change: b and c come after the set-aside a in lane
        // order, so they are held, never re-dispatched in this run (before,
        // they came back the next round and closed).
        assert.equal(doers.length, 1, `only round 1 dispatches: ${JSON.stringify(doers.map(dispatchedIds))}`);
        for (const held of [b, c]) assert.notEqual(scenario.finalBeadsById.get(held).status, 'closed', `${held} must stay open`);
        check(
            scenario.logs.some((m) => m.includes('HELD by lane order') && m.includes(`${b} (after ${a})`)),
            'the lane-order hold must be logged',
        );

        const entries = setAsideEntries(scenario.logs);
        assert.deepEqual(Object.keys(entries).sort(), [a, d, e].sort(), `set-aside ids: ${JSON.stringify(entries)}`);
        assert.equal(entries[a].kind, 'blocked');
        assert.equal(entries[a].blockedBy, a);
        check(/reported BLOCKED/.test(entries[a].reason), `blocked reason: ${entries[a].reason}`);
        for (const dep of [d, e]) {
            assert.equal(entries[dep].kind, 'dependent');
            assert.equal(entries[dep].blockedBy, a);
            check(entries[dep].reason.includes(a), `a dependent's reason must name the blocked bead: ${entries[dep].reason}`);
        }
        for (const entry of Object.values(entries)) {
            assert.equal(entry.cycle, 1);
            assert.equal(entry.round, 1);
        }
        // Everything left open is set aside or held behind a set-aside bead,
        // so the run stalls at once in C1 instead of spending a second cycle.
        // POLICY (set-aside carry-over): still SPRINT_STALLED, deliberately --
        // b and c were dispatched but nothing this run closed, and the
        // carry-over exit to Finalization only fires once work closed.
        check(scenario.error, 'the run must end in a stall once only set-aside beads remain');
        assert.equal(scenario.error.code, 'SPRINT_STALLED');
        assert.equal(scenario.error.details.cycle, 1, 'the stall must be declared in C1');
        check(!scenario.logs.some((m) => /\bC2 R\d|Cycle 2\b/.test(m)), 'no second cycle may start');
        for (const setAside of [a, b, c, d, e]) {
            check(scenario.error.blockerIds.includes(setAside), `blockerIds must name ${setAside}: ${JSON.stringify(scenario.error.blockerIds)}`);
            check(scenario.error.blockerReasons[setAside], `blockerReasons must explain ${setAside}`);
        }
        for (const held of [b, c]) {
            check(scenario.error.blockerReasons[held].startsWith(`held on ${a}`), `held reason: ${scenario.error.blockerReasons[held]}`);
        }
        assert.deepEqual(scenario.error.setAside.map((x) => x.id).sort(), [a, d, e].sort(), 'held beads are not set aside');
    });
});

test('mock sprint: a report that leaves a bead open without BLOCKED sets nothing aside and the bead is retried', async () => {
    resetSyncMemo();
    await withScenarioMarkers('doer left-open no set-aside', async () => {
        const scenario = await runDevelopLoopScenario('dbsa-leftopen', {
            members: ['local'],
            taskSpecs: LANE.map((title) => ({ title })),
            beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
                for (let i = 0; i < LANE.length; i++) {
                    const t = tasks.find((x) => x.title === LANE[i]);
                    await rc(`bd update ${t.id} --set-metadata streak=lane-x --set-metadata streakOrder=${i + 1}`, td);
                }
            },
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                const list = JSON.parse((await rc('bd list --json', td)).stdout || '[]');
                const third = list.find((b) => b.title === LANE[2]);
                const closable = ids.filter((x) => !third || x !== third.id);
                for (const x of closable) await rc(`bd close ${x}`, td);
                // Success-looking report that leaves the third bead open.
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: closable, notes: 'ok' }) }] };
            },
            reviewerHandler: approve,
        });
        const third = scenario.tasks.find((t) => t.title === LANE[2]).id;
        check(!scenario.logs.some((m) => m.includes('Doer BLOCKED set-aside')), 'nothing may be set aside without status BLOCKED');
        check(!scenario.logs.some((m) => m.includes('set aside after a doer BLOCKED report')), 'no set-aside exclusion without BLOCKED');
        assert.deepEqual(noteCommands(scenario), [], 'a round without BLOCKED writes no note');
        const retried = doerDispatches(scenario).slice(1).some((dd) => dispatchedIds(dd).includes(third));
        check(retried, 'the left-open bead must be retried in a later round (current left-open retry unchanged)');
    });
});

// --- Which open beads a BLOCKED report sets aside when blockedIds is not a
// non-empty list: only a single-bead dispatch falls back to "the one bead
// still open"; an explicit [] sets nothing aside; a bead the doer never
// named is never set aside.

const PAIR = ['Task: pair first', 'Task: pair second'];

test('mock sprint: 2-bead streak, doer closes the first as blocked and stops -- the unreached second bead is NOT set aside', async () => {
    resetSyncMemo();
    await withScenarioMarkers('doer blocked unnamed lane-mate', async () => {
        let firstDone = false;
        const scenario = await runDevelopLoopScenario('dbsa-unnamed', {
            members: ['local'],
            taskSpecs: PAIR.map((title) => ({ title })),
            beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
                for (let i = 0; i < PAIR.length; i++) {
                    const t = tasks.find((x) => x.title === PAIR[i]);
                    await rc(`bd update ${t.id} --set-metadata streak=lane-p --set-metadata streakOrder=${i + 1}`, td);
                }
            },
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                if (!firstDone) {
                    // Closes the first bead with a blocked reason, then stops
                    // without reaching the second, and names no blockedIds
                    // (nothing was left open because of the block).
                    firstDone = true;
                    await rc(`bd close ${ids[0]}`, td);
                    return { content: [{ text: JSON.stringify({ status: 'BLOCKED', closedIds: [ids[0]], notes: 'blocked: missing secret DEPLOY_TOKEN' }) }] };
                }
                for (const id of ids) await rc(`bd close ${id}`, td);
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Done.' }) }] };
            },
            reviewerHandler: approve,
        });
        const second = scenario.tasks.find((t) => t.title === PAIR[1]).id;
        check(!scenario.logs.some((m) => m.includes('Doer BLOCKED set-aside')), 'the unnamed second bead must not be set aside');
        check(scenario.logs.some((m) => m.includes('no blockedIds naming which')), 'the no-blockedIds multi-bead path must be logged');
        assert.deepEqual(noteCommands(scenario), [], 'an open bead the doer did not name gets no note');
        const doers = doerDispatches(scenario);
        check(doers.slice(1).some((dd) => dispatchedIds(dd).includes(second)), `the second bead must be re-dispatched: ${JSON.stringify(doers.map(dispatchedIds))}`);
        assert.equal(scenario.finalBeadsById.get(second).status, 'closed');
        check(!scenario.error, `no stall expected: ${scenario.error ? scenario.error.message : ''}`);
    });
});

test('mock sprint: a BLOCKED report with an explicit empty blockedIds sets nothing aside', async () => {
    resetSyncMemo();
    await withScenarioMarkers('doer blocked empty blockedIds', async () => {
        let calls = 0;
        const scenario = await runDevelopLoopScenario('dbsa-empty', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: single empty' }],
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                calls++;
                if (calls === 1) {
                    return { content: [{ text: JSON.stringify({ status: 'BLOCKED', closedIds: [], blockedIds: [], notes: 'Transient: retry.' }) }] };
                }
                for (const id of ids) await rc(`bd close ${id}`, td);
                return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Done.' }) }] };
            },
            reviewerHandler: approve,
        });
        const only = scenario.tasks[0].id;
        check(!scenario.logs.some((m) => m.includes('Doer BLOCKED set-aside')), 'an explicit [] must set nothing aside');
        check(scenario.logs.some((m) => m.includes('reported BLOCKED with an empty blockedIds')), 'the empty-blockedIds path must be logged');
        assert.deepEqual(noteCommands(scenario), [], 'an explicit [] names no bead, so no note');
        check(calls >= 2, `the bead must be re-dispatched, doer calls: ${calls}`);
        assert.equal(scenario.finalBeadsById.get(only).status, 'closed');
        check(!scenario.error, `no stall expected: ${scenario.error ? scenario.error.message : ''}`);
    });
});

// The single-bead case is also the missing-secret case: the mock doer handles a
// missing secret the way the schema attached to its dispatch says. Under an
// earlier contract that was an operator decision (NEEDS-DECISION), which filed a
// decision bead and parked the run with no time limit; now it is BLOCKED, so the
// bead stays open, nothing is filed for an operator, and the run ends with a
// stall that names the missing secret.
const SECRET_NOTES = 'missing secret PACKAGE_PUBLISH_TOKEN: needed to publish the package; it must be available on this member.';
const missingSecretIsBlocked = (prompt) => /BLOCKED: [^.]*missing secret/.test(prompt);

test('mock sprint: a single-bead dispatch reported BLOCKED with blockedIds omitted sets that bead aside; for a missing secret the run never parks and its stall names the secret', { timeout: 180_000 }, async () => {
    resetSyncMemo();
    await withScenarioMarkers('doer blocked single omitted', async () => {
        const contracts = [];
        let decisionPauses = 0;
        const scenario = await runDevelopLoopScenario('dbsa-single', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: single omitted' }],
            onWorkflow: async (workflow) => {
                workflow.on('pause:requested', (e) => {
                    if (e.source !== 'needs_decision') return;
                    decisionPauses += 1;
                    // Reaching this is the defect: stop at once instead of
                    // waiting for an answer nobody gives.
                    workflow.requestStop('test: parked awaiting an operator decision for a missing secret');
                });
            },
            doerHandler: async ({ opts }) => {
                const [id] = assignedIds(opts);
                if (missingSecretIsBlocked(opts.prompt)) {
                    contracts.push('BLOCKED');
                    return { content: [{ text: JSON.stringify({ status: 'BLOCKED', closedIds: [], notes: SECRET_NOTES }) }] };
                }
                contracts.push('NEEDS-DECISION');
                return { content: [{ text: JSON.stringify({
                    status: 'NEEDS-DECISION', closedIds: [], notes: SECRET_NOTES,
                    decision: {
                        beadId: id, category: 'environment',
                        question: 'The bead needs the secret PACKAGE_PUBLISH_TOKEN to publish the package. Is it available now?',
                        options: [{ id: 'a', text: 'It is now available: carry on.' }, { id: 'b', text: 'Leave this work out.' }],
                        recommendation: 'a',
                    },
                }) }] };
            },
            reviewerHandler: approve,
        });
        const only = scenario.tasks[0].id;
        assert.deepEqual(contracts, ['BLOCKED'], 'the schema attached to the doer dispatch says a missing secret is BLOCKED');
        assert.equal(decisionPauses, 0, 'the run never parks awaiting an operator decision');
        assert.deepEqual(scenario.commandLog.filter((c) => typeof c === 'string' && c.includes('-t decision')), [], 'no decision bead is filed');
        const entries = setAsideEntries(scenario.logs);
        assert.deepEqual(Object.keys(entries), [only], JSON.stringify(entries));
        assert.equal(entries[only].kind, 'blocked');
        assert.deepEqual(noteCommands(scenario), [
            `bd update ${only} --append-notes "Blocked (doer, 2027-01-15): ${SECRET_NOTES}"`,
        ], 'the omitted-blockedIds single bead gets the note, naming the missing secret');
        assert.equal(doerDispatches(scenario).length, 1, 'the set-aside bead is dispatched exactly once');
        assert.notEqual(scenario.finalBeadsById.get(only).status, 'closed', 'the bead stays open');
        check(scenario.error && scenario.error.code === 'SPRINT_STALLED', `expected the set-aside stall, got: ${scenario.error ? scenario.error.message : 'no error'}`);
        assert.deepEqual(scenario.error.blockerIds, [only]);
        check(scenario.error.message.includes('missing secret PACKAGE_PUBLISH_TOKEN'), `the stall names the missing secret: ${scenario.error.message}`);
    });
});

// --- The saved note itself.

// Token-shaped values are built by concatenation so that secret scanners do
// not flag this source file.
const TOKEN_BODY = 'Qz7Lm2Xv'.repeat(5).slice(0, 36);
const TOKEN = 'gh' + 'p_' + TOKEN_BODY;
const KEY_VALUE = 'hunter2' + 'value99';
const URL_PASSWORD = 's3cret' + 'passw0rd';
// A leading fragment of each secret: the command must hold none of them.
const SECRET_FRAGMENTS = [TOKEN_BODY.slice(0, 7), KEY_VALUE.slice(0, 6), URL_PASSWORD.slice(0, 6)];
const assertNoSecret = (text) => {
    for (const fragment of SECRET_FRAGMENTS) {
        assert.ok(!text.includes(fragment), `part of a secret (${fragment}) is in: ${text}`);
    }
};
const noteCommandFor = (notes) => buildDoerBlockedNoteCommand({ id: 'x-1', reason: doerBlockedReason(notes), date: '2027-01-15' }).cmd;

const HOSTILE_NOTES = 'cannot publish "the package" with `npm publish` into $HOME \\ tmp\n'
    + `needs PUBLISH_API_KEY=${KEY_VALUE} and token ${TOKEN} via https://bot:${URL_PASSWORD}@example.com/repo.git`;

const assertSafeNoteCommand = (cmd) => {
    const m = /^bd update \S+ --append-notes "([^"]*)"$/.exec(cmd);
    assert.ok(m, `the note must stay one quoted argument: ${cmd}`);
    assert.doesNotMatch(m[1], /[`$\\\r\n]/, `shell characters left in: ${cmd}`);
};

test('unit: a doer BLOCKED note command masks secrets and keeps quotes, backticks, dollar signs and newlines out', () => {
    const cmd = noteCommandFor(HOSTILE_NOTES);
    assertNoSecret(cmd);
    assertSafeNoteCommand(cmd);
    assert.ok(cmd.startsWith('bd update x-1 --append-notes "Blocked (doer, 2027-01-15): cannot publish '), cmd);
});

test('unit: a secret placed across the length cap leaves no part of it in the command', () => {
    const secrets = [TOKEN, `PUBLISH_API_KEY=${KEY_VALUE}`, `https://bot:${URL_PASSWORD}@example.com/x`];
    for (const secret of secrets) {
        // Every start position around the cap on the saved reason.
        for (let start = 940; start <= 1000; start += 1) {
            const notes = `${'word '.repeat(200).slice(0, start - 1)} ${secret} and more text after it`;
            assertNoSecret(noteCommandFor(notes));
        }
    }
});

test('unit: a secret cut in half by the input limit does not reach the command', () => {
    // The blank run collapses, so the cut tail would survive the length cap.
    const url = `https://bot:${URL_PASSWORD}@example.com/x`;
    const lead = `blocked on token ${TOKEN}`;
    const notes = `${lead}${' '.repeat(8000 - lead.length - 20)}${url}`;
    const cmd = noteCommandFor(notes);
    assertNoSecret(cmd);
    assert.ok(cmd.includes('): blocked'), cmd);
});

test('unit: a saved reason is recognised on any date, a different one is not; empty notes are said so', () => {
    const reason = doerBlockedReason(`${HOSTILE_NOTES} ${'long '.repeat(400)}`);
    const notes = `an older note\nBlocked (doer, 2026-01-02): ${reason}\n`;
    assert.equal(hasDoerBlockedNote(notes, reason), true);
    assert.equal(hasDoerBlockedNote(notes, doerBlockedReason('another reason')), false);
    assert.equal(hasDoerBlockedNote(undefined, reason), false);
    assert.equal(doerBlockedReason('  \n '), 'no reason was given');
    assert.equal(doerBlockedReason(undefined), 'no reason was given');
});

const WAIT = {
    p1: 'Task: note p first', p2: 'Task: note p second', live: 'Task: note live',
    q1: 'Task: note q first', q2: 'Task: note q second',
};
const OLD_NOTE = 'an older note that must stay';

test('mock sprint: doer BLOCKED note -- a waiting bead gets it once per reason, on a later date too; live-evidence and unnamed beads get none', async () => {
    resetSyncMemo();
    await withScenarioMarkers('doer blocked note wait and repeat', async () => {
        let day = '2027-01-15';
        const scenario = await runDevelopLoopScenario('dbsa-note-wait', {
            members: ['local'],
            taskSpecs: Object.values(WAIT).map((title) => ({ title })),
            maxCycles: 2,
            now: () => new Date(`${day}T12:00:00Z`),
            beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
                const id = (title) => tasks.find((x) => x.title === title).id;
                const lanes = { 'lane-p': [WAIT.p1, WAIT.p2, WAIT.live], 'lane-q': [WAIT.q1, WAIT.q2] };
                for (const [lane, titles] of Object.entries(lanes)) {
                    for (let i = 0; i < titles.length; i++) {
                        await rc(`bd update ${id(titles[i])} --set-metadata streak=${lane} --set-metadata streakOrder=${i + 1}`, td);
                    }
                }
                await rc(`bd update ${id(WAIT.p2)} --append-notes "${OLD_NOTE}"`, td);
            },
            doerHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                const ids = assignedIds(opts);
                const list = JSON.parse((await rc('bd list --all --json', td)).stdout || '[]');
                const id = (title) => list.find((b) => b.title === title)?.id;
                const reply = (report) => ({ content: [{ text: JSON.stringify({ closedIds: [], ...report }) }] });
                const lane = ids.includes(id(WAIT.p2)) ? 'p' : ids.includes(id(WAIT.q2)) ? 'q' : null;
                if (lane) {
                    const second = id(WAIT[`${lane}2`]);
                    const later = !ids.includes(id(WAIT[`${lane}1`]));
                    // Earlier report: the lane's first bead is still open, so the
                    // named second bead waits. Later report: it is on its own.
                    day = later ? '2027-02-20' : '2027-01-15';
                    const notes = lane === 'p' ? HOSTILE_NOTES : (later ? 'the registry is down' : 'the build host is missing');
                    return reply({
                        status: 'BLOCKED', blockedIds: [second], notes,
                        ...(ids.includes(id(WAIT.live)) ? { liveEvidenceIds: [id(WAIT.live)] } : {}),
                    });
                }
                for (const x of ids) await rc(`bd close ${x}`, td);
                return reply({ status: 'VERIFY', closedIds: ids, notes: 'Done.' });
            },
            reviewerHandler: approve,
        });
        const id = (title) => scenario.tasks.find((t) => t.title === title).id;
        const [p1, p2, live, q1, q2] = Object.values(WAIT).map(id);
        const doers = doerDispatches(scenario).map(dispatchedIds);
        for (const waiter of [p2, q2]) {
            assert.equal(doers.filter((d) => d.includes(waiter)).length, 2, `${waiter} waits, then runs again: ${JSON.stringify(doers)}`);
            check(scenario.logs.some((m) => m.includes(`bead '${waiter}' waiting on`)), `${waiter} must wait first`);
        }

        const pReason = doerBlockedReason(HOSTILE_NOTES);
        const commands = noteCommands(scenario);
        assert.deepEqual(commands.slice().sort(), [
            `bd update ${p2} --append-notes "Blocked (doer, 2027-01-15): ${pReason}"`,
            `bd update ${q2} --append-notes "Blocked (doer, 2027-01-15): the build host is missing"`,
            `bd update ${q2} --append-notes "Blocked (doer, 2027-02-20): the registry is down"`,
        ].sort());
        for (const cmd of commands) {
            assertNoSecret(cmd);
            assertSafeNoteCommand(cmd);
        }

        const notesOf = (beadId) => String(scenario.finalBeadsById.get(beadId).notes ?? '');
        assert.ok(notesOf(p2).includes(OLD_NOTE), `the existing note is kept: ${notesOf(p2)}`);
        assert.ok(notesOf(p2).includes(`Blocked (doer, 2027-01-15): ${pReason}`), notesOf(p2));
        assert.equal(notesOf(p2).split('Blocked (doer, ').length - 1, 1, 'the same reason is saved once');
        assert.equal(notesOf(q2).split('Blocked (doer, ').length - 1, 2, 'a different reason adds one note');
        for (const other of [p1, q1, live]) assert.ok(!notesOf(other).includes('Blocked (doer, '), `${other}: ${notesOf(other)}`);
    });
});

test('mock sprint: doer BLOCKED note -- a failing write is logged and changes nothing else', async () => {
    resetSyncMemo();
    await withScenarioMarkers('doer blocked note write fails', async () => {
        const scenario = await runDevelopLoopScenario('dbsa-note-fail', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: note write fails' }],
            commandFailurePattern: /--append-notes "Blocked \(doer, /,
            doerHandler: async () => ({ content: [{ text: JSON.stringify({ status: 'BLOCKED', closedIds: [], notes: SECRET_NOTES }) }] }),
            reviewerHandler: approve,
        });
        const only = scenario.tasks[0].id;
        assert.equal(noteCommands(scenario).length, 1, 'the write was tried');
        check(scenario.logs.some((m) => m.includes(`could not save the reason on bead ${only}`)), 'the failed write must be logged');
        assert.deepEqual(Object.keys(setAsideEntries(scenario.logs)), [only]);
        assert.equal(setAsideEntries(scenario.logs)[only].kind, 'blocked');
        assert.equal(doerDispatches(scenario).length, 1);
        check(scenario.error && scenario.error.code === 'SPRINT_STALLED', `expected the set-aside stall, got: ${scenario.error ? scenario.error.message : 'no error'}`);
        assert.deepEqual(scenario.error.blockerIds, [only]);
    });
});
