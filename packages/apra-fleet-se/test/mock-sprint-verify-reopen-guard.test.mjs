// =============================================================================
// The verify reopen guard (fleet-sprint/verify-reopen-guard.mjs and
// applyReopenedVerifyCloseGuard in fleet-sprint/phases/integ-test.mjs).
//
// A reviewer reopens a verify-routed bead; Integration Test later closes it
// again. The close stands only when a commit after the reviewer's reopen sha
// touches a non-metadata path (anything outside .fleet/ and .beads/).
//
// Scenario (the same Re-Review trigger as
// mock-sprint-re-review-reopen-container-fix-task): C1 closes task A and
// leaves B blocked; C2's Deploy closes B out of band, the integ runner closes
// the sprint root (no reopen yet, accepted), the exit check reads 0 open and
// Re-Review reopens the root with FINDING, filing one fix task under it. C3 a
// doer closes the fix task without a commit and Integration Test closes the
// root again. The runner's own code-attribution check runs (its children,
// closed by doers, count as code work).
//
//   (1) the root has code and nothing changed since the reopen: the close is
//       refused, the root reopened with a note and left open (unfinished).
//
// Function level (applyReopenedVerifyCloseGuard driven directly):
//   (A) a verification-only (live-evidence) bead: the close stands
//   (B) a record marked exempt (replan), or a container whose reopen fix
//       task is verification-only: the close stands
//   (C) a bead with no code attributed to it this run: the close stands
//   (2) a guarded bead whose only later commits touch .fleet/ and .beads/ is
//       refused (path-scoped); (4) one with a src/ commit is accepted
//   (3) at the verify-gap cap: a NEEDS-DECISION with a decision channel; with
//       none, the bead stays open as a reopened-unchanged carry-over that
//       names the finding and what to do but never forces FAIL by itself
//   (5) an answered decision is never asked again
// =============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers, mockCmdResult } from './helpers/mock-sprint-harness.mjs';
import { applyReopenedVerifyCloseGuard } from '../fleet-sprint/phases/integ-test.mjs';
import { recordReviewerReopen, exemptReviewerReopen, hasAttributedCode, hasNoCodeFixTask, reopenGuardScopeReaders } from '../fleet-sprint/verify-reopen-guard.mjs';
import { REOPEN_FIX_TITLE_PREFIX } from '../fleet-sprint/beads-transitions.mjs';
import { LIVE_EVIDENCE_LABEL } from '../fleet-sprint/beads-scope.mjs';
import {
    buildVerifyCarryOver, REOPENED_UNCHANGED, syncDeferredVerifyIds, applyVerifyCarryOverVerdictGate, markReopenGuardCarryOver,
} from '../fleet-sprint/verify-carry-over.mjs';

const FINDING = 'Reopen-guard finding: the session cookie still drops its SameSite attribute.';
const TASK_A = 'Task: A closes normally (reopen guard scenario)';
const TASK_B = 'Task: B stays blocked (reopen guard scenario)';
const REFUSED_RE = /^Reopen guard: REFUSED the Integration Test C\d+ close of /;
const LOG_RE = /^git log -m --name-only --format=commit=%H [0-9a-f]+\.\.HEAD$/;

const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const verifyIdsOf = (prompt) => {
    const match = prompt.match(/verification-closure:\s*([^.]+)\./);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};
const errText = (run) => (run.error ? `${run.error.constructor.name}: ${run.error.message}` : 'none');

/**
 * Runs the shared scenario. `historyFor(n)` answers the n-th (1-based) guard
 * `git log` with the commit log text it should see.
 */
async function runReopenScenario(tag, { historyFor, maxCycles, onWorkflow }) {
    let deployCalls = 0;
    let reviewCalls = 0;
    let integCloses = 0;
    const gitLogs = [];
    const run = await runDevelopLoopScenario(tag, {
        members: ['local'],
        taskSpecs: [{ title: TASK_A }, { title: TASK_B }],
        goal: 'P1/P2',
        maxCycles,
        withRunbooks: true,
        ...(onWorkflow ? { onWorkflow } : {}),
        onCommand: ({ command, member_name: member }) => {
            if (LOG_RE.test(command)) {
                gitLogs.push({ command, member });
                return mockCmdResult(0, historyFor(gitLogs.length), '');
            }
            return undefined;
        },
        doerHandler: async ({ opts, tempDir: td }) => {
            const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
            const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
            const all = JSON.parse((await runCmd('bd list --all --json', td)).stdout || '[]');
            const b = all.find((x) => x.title === TASK_B);
            for (const id of ids) {
                if (b && id === b.id) await runCmd(`bd update ${id} --status=blocked`, td);
                else await runCmd(`bd close ${id}`, td);
            }
            return report({ status: 'VERIFY', closedIds: ids, notes: 'done' });
        },
        reviewerHandler: async ({ epicBead }) => {
            reviewCalls++;
            if (reviewCalls === 2) {
                return report({ verdict: 'CHANGES_NEEDED', notes: FINDING, reopenIds: [epicBead.id], newTasks: [] });
            }
            return report({ verdict: 'APPROVED', notes: 'ok', reopenIds: [], newTasks: [] });
        },
        deployHandler: async ({ tempDir: td }) => {
            deployCalls++;
            if (deployCalls === 2) {
                const all = JSON.parse((await runCmd('bd list --json', td)).stdout || '[]');
                const b = all.find((x) => x.title === TASK_B);
                if (b) await runCmd(`bd close ${b.id}`, td);
            }
            return report({ deployed: true, notes: `Deploy call #${deployCalls}` });
        },
        integHandler: async ({ opts, epicBead, runCmd: rc, tempDir: td }) => {
            if (!verifyIdsOf(opts.prompt).includes(epicBead.id)) {
                return report({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'Nothing to verify.' });
            }
            integCloses++;
            await rc(`bd close ${epicBead.id} --reason "Verified: suites pass on the deployed build"`, td);
            return report({
                featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [],
                verifySetClosed: [epicBead.id], verifySetLeftOpen: [], summary: `Verified ${epicBead.id}.`,
            });
        },
        finalReviewHandler: async () => report({ verdict: 'PASS', notes: 'Final review pass.', reopenIds: [], newTasks: [] }),
    });
    return { run, gitLogs, integCloses: () => integCloses };
}

const refusedLines = (run, id) => run.logs.filter((l) => REFUSED_RE.test(l) && l.includes(` of ${id} `));

test('(1) a Re-Review-reopened code container closed again by Integration Test with no new commit is refused, reopened and left open as unfinished', async () => {
    await withScenarioMarkers('reopen guard: unchanged HEAD', async () => {
        const { run, gitLogs } = await runReopenScenario('rguard1', { historyFor: () => '', maxCycles: 3 });
        const root = run.epicBeadId;
        assert.ok(gitLogs.length >= 1, 'the guard read the commit log after the reopen (no exemption applied)');
        assert.ok(!run.logs.some((l) => l.includes(`Reopen guard: ${root} closed by Integration Test`) && /close accepted/.test(l)),
            `no exemption: ${run.logs.filter((l) => /Reopen guard/.test(l)).join('\n')}`);
        const refused = refusedLines(run, root);
        assert.equal(refused.length, 1, `exactly one refusal in C3: ${run.logs.filter((l) => /Reopen guard/.test(l)).join('\n')}`);
        assert.match(refused[0], /verify gap 1\/2/);
        assert.ok(refused[0].includes(FINDING), 'the refusal names the reviewer finding');
        const rootBead = run.finalBeadsById.get(root);
        assert.notEqual(rootBead.status, 'closed', 'the root is left open (unfinished)');
        assert.ok(String(rootBead.notes || '').includes(FINDING), `the reopen note names the finding: ${rootBead.notes}`);
        assert.match(String(rootBead.notes || ''), /address the finding with a code change/, 'the note says what to do');
        assert.notEqual(run.result && run.result.verdict, 'PASS', `the sprint is not PASS with the root open: ${JSON.stringify(run.result)}`);
    });
});

// --- the decision-channel branch of the cap, at the function level ----------

function fakeBd(statusById, { labels = [], history = '' } = {}) {
    const commands = [];
    const command = async (cmd, opts = {}) => {
        commands.push({ cmd, opts });
        const show = /^bd show (\S+) --json$/.exec(cmd);
        if (show) return JSON.stringify([{ id: show[1], status: statusById.get(show[1]), labels }]);
        const update = /^bd update (\S+) --status=open$/.exec(cmd);
        if (update) { statusById.set(update[1], 'open'); return ''; }
        if (/^git log /.test(cmd)) return opts.failSoft ? { ok: true, output: history } : history;
        if (/^node -e /.test(cmd)) return '/tmp/staged-note.txt';
        return '';
    };
    return { command, commands };
}

test('(3) with no decision channel the cap leaves the bead open as a reopened-unchanged carry-over naming the finding and what to do; it does not force FAIL', async () => {
    const statusById = new Map([['b-1', 'closed']]);
    const { command } = fakeBd(statusById);
    const reopenRecords = new Map();
    recordReviewerReopen(reopenRecords, 'b-1', { reason: FINDING, site: 'Re-Review C2', member: 'm1' });
    reopenRecords.get('b-1').sha = 'abcdef1234567';
    reopenRecords.get('b-1').pending = false;
    const verifyGapCounts = new Map([['b-1', 1]]);
    const deferredVerifyIds = new Map();
    const out = await applyReopenedVerifyCloseGuard({
        log: () => {}, command, cycle: 4, backlogMember: 'm1', integMember: 'm2',
        dispatchedIds: ['b-1'], reopenRecords, verifyGapCounts, integFailures: [], deferredVerifyIds,
        parseBdJson: (raw) => JSON.parse(raw), VERIFY_GAP_LIMIT: 2,
        raiseDecision: null,
    });
    assert.deepEqual(out.refusedIds, ['b-1']);
    assert.deepEqual(out.escalated, [{ id: 'b-1', via: 'carry-over' }]);
    assert.equal(statusById.get('b-1'), 'open', 'the bead was reopened, never left closed');
    const carry = buildVerifyCarryOver({ deferred: deferredVerifyIds, closedIds: new Set() });
    assert.equal(carry.entries[0].kind, REOPENED_UNCHANGED);
    assert.deepEqual(carry.bounceCapIds, [], 'not a FAIL-forcing entry');
    const verdict = applyVerifyCarryOverVerdictGate({ verdict: 'PASS', notes: 'Final review pass.' }, carry);
    assert.equal(verdict.verdict, 'PASS', 'the carry-over alone never forces FAIL');
    assert.ok(verdict.notes.includes(FINDING), `the verdict notes name the finding: ${verdict.notes}`);
    assert.ok(/stays open and is unfinished/.test(verdict.notes), 'the notes say the bead is unfinished');
    assert.ok(/To finish it: commit a code change that addresses the finding/.test(verdict.notes), 'the notes say what to do');
});

test('(3) with a decision channel the cap files a NEEDS-DECISION naming the finding instead of a carry-over', async () => {
    const statusById = new Map([['b-1', 'closed']]);
    const { command } = fakeBd(statusById);
    const reopenRecords = new Map();
    recordReviewerReopen(reopenRecords, 'b-1', { reason: FINDING, site: 'Re-Review C2', member: 'm1' });
    reopenRecords.get('b-1').sha = 'abcdef1234567';
    reopenRecords.get('b-1').pending = false;
    const deferredVerifyIds = new Map();
    const raised = [];
    const out = await applyReopenedVerifyCloseGuard({
        log: () => {}, command, cycle: 4, backlogMember: 'm1', integMember: 'm2',
        dispatchedIds: ['b-1'], reopenRecords, verifyGapCounts: new Map([['b-1', 1]]), integFailures: [], deferredVerifyIds,
        parseBdJson: (raw) => JSON.parse(raw), VERIFY_GAP_LIMIT: 2,
        raiseDecision: async (req) => { raised.push(req); return { decisionId: 'decision-1-b-1' }; },
    });
    assert.deepEqual(out.escalated, [{ id: 'b-1', via: 'decision' }]);
    assert.equal(raised.length, 1);
    assert.equal(raised[0].record.reason, FINDING);
    assert.equal(statusById.get('b-1'), 'open');
    assert.equal(deferredVerifyIds.size, 0, 'no carry-over when the decision was recorded');
});

test('unit: a reopened-unchanged carry-over survives syncDeferredVerifyIds while the bead is open and does not force FAIL', () => {
    const deferred = new Map();
    markReopenGuardCarryOver(deferred, 'b-1', `closed twice; reviewer finding: ${FINDING}`);
    syncDeferredVerifyIds(deferred, { beads: [{ id: 'b-1', status: 'open' }], verifyEverIds: new Set(['b-1']) });
    assert.ok(deferred.has('b-1'));
    const carry = buildVerifyCarryOver({ deferred });
    assert.equal(carry.entries[0].kind, REOPENED_UNCHANGED);
    assert.deepEqual(carry.bounceCapIds, []);
});

const guardedRecord = (opts = {}) => {
    const reopenRecords = new Map();
    recordReviewerReopen(reopenRecords, 'b-1', { reason: FINDING, site: 'Re-Review C2', member: 'm1' });
    reopenRecords.get('b-1').sha = 'abcdef1234567';
    reopenRecords.get('b-1').pending = false;
    if (opts.exempt) exemptReviewerReopen(reopenRecords, 'b-1', opts.exempt);
    return reopenRecords;
};
const runGuard = async ({ labels, history, exempt, hasCode, noCodeFixTask } = {}) => {
    const statusById = new Map([['b-1', 'closed']]);
    const { command, commands } = fakeBd(statusById, { labels, history });
    const reopenRecords = guardedRecord({ exempt });
    const logs = [];
    const out = await applyReopenedVerifyCloseGuard({
        log: (l) => logs.push(l), command, cycle: 3, backlogMember: 'm1', integMember: 'm2',
        dispatchedIds: ['b-1'], reopenRecords, verifyGapCounts: new Map(), integFailures: [], deferredVerifyIds: new Map(),
        parseBdJson: (raw) => JSON.parse(raw), VERIFY_GAP_LIMIT: 2,
        ...(hasCode !== undefined ? { hasCode: async () => hasCode } : {}),
        ...(noCodeFixTask !== undefined ? { noCodeFixTask: async () => noCodeFixTask } : {}),
    });
    return { out, statusById, commands, logs, reopenRecords };
};
const readLog = (commands) => commands.some((c) => /^git log /.test(c.cmd));

test('(A) a verification-only (live-evidence) bead a reviewer reopened: its Integration Test close on new evidence stands, no commit needed', async () => {
    const { out, statusById, commands, logs } = await runGuard({ labels: [LIVE_EVIDENCE_LABEL], hasCode: true });
    assert.deepEqual(out.acceptedIds, ['b-1']);
    assert.deepEqual(out.refusedIds, []);
    assert.equal(statusById.get('b-1'), 'closed');
    assert.equal(readLog(commands), false);
    assert.ok(logs.some((l) => /verification-only bead/.test(l)));
});

test('(B) a reopen marked exempt (its criteria went to the planner): the close stands', async () => {
    const { out, statusById, commands, logs } = await runGuard({ exempt: 'its acceptance criteria went back to the planner (replan)', hasCode: true });
    assert.deepEqual(out.acceptedIds, ['b-1']);
    assert.equal(statusById.get('b-1'), 'closed');
    assert.equal(readLog(commands), false);
    assert.ok(logs.some((l) => /close accepted: its acceptance criteria went back to the planner/.test(l)));
});

test('(B) a container whose reopen fix task is verification-only (needs no code change): the close stands; an ordinary fix task does not exempt', async () => {
    const yes = await runGuard({ noCodeFixTask: true, hasCode: true });
    assert.deepEqual(yes.out.acceptedIds, ['b-1']);
    assert.ok(yes.logs.some((l) => /reopen fix task is verification-only/.test(l)));
    const no = await runGuard({ noCodeFixTask: false, hasCode: true });
    assert.deepEqual(no.out.refusedIds, ['b-1']);
});

test('unit: hasNoCodeFixTask needs a reopen fix task under the bead marked verification-only', () => {
    const opts = { liveEvidenceLabel: LIVE_EVIDENCE_LABEL, fixTitlePrefix: REOPEN_FIX_TITLE_PREFIX };
    const fix = { id: 'f1', parent: 'root', title: `${REOPEN_FIX_TITLE_PREFIX} root` };
    assert.equal(hasNoCodeFixTask('root', [{ ...fix, labels: [LIVE_EVIDENCE_LABEL] }], opts), true);
    assert.equal(hasNoCodeFixTask('root', [{ ...fix, labels: [] }], opts), false);
    assert.equal(hasNoCodeFixTask('root', [{ ...fix, title: 'Task: other', labels: [LIVE_EVIDENCE_LABEL] }], opts), false);
    assert.equal(hasNoCodeFixTask('other', [{ ...fix, labels: [LIVE_EVIDENCE_LABEL] }], opts), false);
});

test('(C) a bead with no code attributed to it this run: the close stands', async () => {
    const { out, statusById } = await runGuard({ hasCode: false });
    assert.deepEqual(out.acceptedIds, ['b-1']);
    assert.equal(statusById.get('b-1'), 'closed');
});

test('(2) a guarded bead whose only later commits touch .fleet/ and .beads/ is refused', async () => {
    const history = 'commit=1111111111111111111111111111111111111111\n.fleet/kb-canonical.json\n\n' +
        'commit=2222222222222222222222222222222222222222\n.beads/issues.jsonl\n';
    const { out, statusById, logs } = await runGuard({ history, hasCode: true });
    assert.deepEqual(out.refusedIds, ['b-1']);
    assert.equal(statusById.get('b-1'), 'open');
    assert.ok(logs.some((l) => /REFUSED/.test(l) && /2 commit\(s\) since the reviewer reopen/.test(l)));
});

test('(4) control: a guarded bead with a later commit on a non-metadata path: the close stands', async () => {
    const history = 'commit=3333333333333333333333333333333333333333\n.fleet/kb-canonical.json\nsrc/session/cookie.js\n';
    const { out, statusById, commands } = await runGuard({ history, hasCode: true });
    assert.deepEqual(out.acceptedIds, ['b-1']);
    assert.equal(statusById.get('b-1'), 'closed');
    assert.equal(readLog(commands), true);
});

test('unit: hasAttributedCode follows descendants by parent', () => {
    const rows = [{ id: 'root' }, { id: 'c1', parent: 'root' }, { id: 'g1', parent: 'c1' }, { id: 'other' }];
    assert.equal(hasAttributedCode('root', rows, new Set(['g1'])), true);
    assert.equal(hasAttributedCode('c1', rows, new Set(['g1'])), true);
    assert.equal(hasAttributedCode('root', rows, new Set(['other'])), false);
    assert.equal(hasAttributedCode('root', rows, new Set()), false);
});

test('unit: implicated paths are every path outside the engine metadata prefixes; malformed log output is not "no commits"', async () => {
    const { isImplicatedPath, parseReopenCommitLog, reopenCommitLogCommand, implicatedCommits } = await import('../fleet-sprint/verify-reopen-guard.mjs');
    assert.equal(isImplicatedPath('.fleet/kb-canonical.json'), false);
    assert.equal(isImplicatedPath('.beads/issues.jsonl'), false);
    assert.equal(isImplicatedPath('.fleet'), false);
    assert.equal(isImplicatedPath('src/a.js'), true);
    assert.equal(isImplicatedPath('docs/.fleet-notes.md'), true);
    assert.equal(isImplicatedPath('.fleetrc'), true);
    assert.deepEqual(parseReopenCommitLog(''), { ok: true, commits: [] });
    assert.equal(parseReopenCommitLog('ok (mocked)').ok, false);
    const parsed = parseReopenCommitLog('commit=aaaaaaa\n.fleet/x.json\n\ncommit=bbbbbbb\nlib/y.js\n');
    assert.equal(parsed.commits.length, 2);
    assert.deepEqual(implicatedCommits(parsed.commits).map((c) => c.sha), ['bbbbbbb']);
    assert.throws(() => reopenCommitLogCommand('HEAD; rm -rf /'), /not a commit sha/);
});

test('(5) an answered guard decision is never asked again: a later refusal on unchanged code is a reopened-unchanged carry-over', async () => {
    const statusById = new Map([['b-1', 'closed']]);
    const { command } = fakeBd(statusById);
    const reopenRecords = new Map();
    recordReviewerReopen(reopenRecords, 'b-1', { reason: FINDING, site: 'Re-Review C2', member: 'm1' });
    reopenRecords.get('b-1').sha = 'abcdef1234567';
    reopenRecords.get('b-1').pending = false;
    const deferredVerifyIds = new Map();
    const raised = [];
    const out = await applyReopenedVerifyCloseGuard({
        log: () => {}, command, cycle: 5, backlogMember: 'm1', integMember: 'm2',
        dispatchedIds: ['b-1'], reopenRecords, verifyGapCounts: new Map([['b-1', 2]]), integFailures: [], deferredVerifyIds,
        parseBdJson: (raw) => JSON.parse(raw), VERIFY_GAP_LIMIT: 2,
        answeredIds: new Set(['b-1']),
        raiseDecision: async (req) => { raised.push(req); return { decisionId: 'decision-2-b-1' }; },
    });
    assert.equal(raised.length, 0, 'the answered decision is not asked again');
    assert.deepEqual(out.refusedIds, ['b-1'], 'the close on unchanged code is still refused');
    assert.deepEqual(out.escalated, [{ id: 'b-1', via: 'carry-over' }]);
    assert.equal(statusById.get('b-1'), 'open');
    assert.ok(reopenRecords.has('b-1'), 'the guard keeps checking the bead');
});

test('unit: the runner\'s guard readers count a closed doer child as code work (the scope is read with every status)', async () => {
    // bdListScoped semantics: '' is the full snapshot, closed included; any
    // filter (e.g. '--json') is bd list's default, open beads only.
    const all = [
        { id: 'root', parent: null, status: 'open', title: 'Root' },
        { id: 'kid', parent: 'root', status: 'closed', title: 'Task: kid' },
    ];
    const calls = [];
    const bdListScoped = async (args) => { calls.push(args); return args ? all.filter((r) => r.status !== 'closed') : all; };
    const readers = reopenGuardScopeReaders({
        bdListScoped, workedOnIds: new Set(['kid']),
        liveEvidenceLabel: LIVE_EVIDENCE_LABEL, fixTitlePrefix: REOPEN_FIX_TITLE_PREFIX,
    });
    assert.equal(await readers.hasCode('root'), true, 'the closed doer child counts');
    assert.equal(await readers.noCodeFixTask('root'), false);
    assert.deepEqual(calls, [''], 'one all-status read, shared by both readers');
});
