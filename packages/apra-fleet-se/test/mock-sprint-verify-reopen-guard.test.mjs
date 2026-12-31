// =============================================================================
// The verify reopen guard (fleet-sprint/verify-reopen-guard.mjs and
// applyReopenedVerifyCloseGuard in fleet-sprint/phases/integ-test.mjs).
//
// A reviewer reopens a verify-routed bead; Integration Test later closes it
// again. The close stands only when a commit after the reviewer's reopen sha
// touches a non-metadata path (anything outside .fleet/ and .beads/).
//
// Scenario (shared by the mock sprints below, the same Re-Review trigger as
// mock-sprint-re-review-reopen-container-fix-task): C1 closes task A and
// leaves B blocked; C2's Deploy closes B out of band, the integ runner closes
// the sprint root (no reopen yet, accepted), the exit check reads 0 open and
// Re-Review reopens the root with FINDING (filing one fix task under it). C3
// a doer closes the fix task and Integration Test closes the root again. The
// commit history the guard reads (`git log ... <sha>..HEAD` on the integ
// runner's member) is scripted per scenario.
//
//   (1) no commit since the reopen      -> refused: reopened, gap 1, not verified
//   (2) only a KB bible / beads commit  -> refused (path-scoped)
//   (3) refusals reach the verify-gap cap -> a NEEDS-DECISION naming FINDING
//       is filed (the mock workflow has a pause/resume decision channel; the
//       test stops the run at the decision pause), the root is never left
//       closed and the run is not a stall abort. With no decision channel the
//       cap is a reopened-unchanged carry-over and the verdict FAIL naming
//       FINDING (function-level test below: a runSprintCycle without the
//       pause/resume primitives cannot be driven from this harness).
//   (4) a commit on src/                -> the close is accepted
//
// How reverting the guard was checked: with the applyReopenedVerifyCloseGuard
// call in runner.js's Cycle Evaluation replaced by a no-op returning no
// refusals, (1) and (2) were run against real bd and both failed: (1) on "the
// guard read the commit log after the reopen" (no refusal path ran), (2) on
// "refused once" (zero "Reopen guard: REFUSED" lines). (3) asserts the same
// two refusal lines and the cap escalation, so it fails the same way; (4) does
// not depend on a refusal.
// =============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers, mockCmdResult } from './helpers/mock-sprint-harness.mjs';
import { StalledSprintError } from '../fleet-sprint/errors.mjs';
import { applyReopenedVerifyCloseGuard } from '../fleet-sprint/phases/integ-test.mjs';
import { recordReviewerReopen } from '../fleet-sprint/verify-reopen-guard.mjs';
import {
    buildVerifyCarryOver, REOPENED_UNCHANGED, syncDeferredVerifyIds, applyVerifyCarryOverVerdictGate,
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

test('(1) a Re-Review-reopened bead closed again by Integration Test with no new commit is reopened, counts a verify gap and is not verified', async () => {
    await withScenarioMarkers('reopen guard: unchanged HEAD', async () => {
        const { run, gitLogs } = await runReopenScenario('rguard1', { historyFor: () => '', maxCycles: 3 });
        const root = run.epicBeadId;
        assert.ok(!(run.error instanceof StalledSprintError), `no stall abort: ${errText(run)}`);
        assert.ok(gitLogs.length >= 1, 'the guard read the commit log after the reopen');
        const refused = refusedLines(run, root);
        assert.equal(refused.length, 1, `exactly one refusal in C3: ${run.logs.filter((l) => /Reopen guard/.test(l)).join('\n')}`);
        assert.match(refused[0], /verify gap 1\/2/);
        assert.ok(refused[0].includes(FINDING), 'the refusal names the reviewer finding');
        const rootBead = run.finalBeadsById.get(root);
        assert.notEqual(rootBead.status, 'closed', 'the root is not left closed (not verified)');
        assert.ok(String(rootBead.notes || '').includes(FINDING), `the reopen note names the finding: ${rootBead.notes}`);
        assert.match(String(rootBead.notes || ''), /reviewer reopen at [0-9a-f]{7,}/, 'the reopen note names the reopen sha');
        assert.notEqual(run.result && run.result.verdict, 'PASS', `the sprint is not PASS: ${JSON.stringify(run.result)}`);
    });
});

test('(2) a commit touching only the KB bible and the beads export is not new work: the close is still refused', async () => {
    await withScenarioMarkers('reopen guard: metadata-only commit', async () => {
        const history = 'commit=1111111111111111111111111111111111111111\n.fleet/kb-canonical.json\n\n' +
            'commit=2222222222222222222222222222222222222222\n.beads/issues.jsonl\n';
        const { run } = await runReopenScenario('rguard2', { historyFor: () => history, maxCycles: 3 });
        const root = run.epicBeadId;
        assert.ok(!(run.error instanceof StalledSprintError), `no stall abort: ${errText(run)}`);
        const refused = refusedLines(run, root);
        assert.equal(refused.length, 1, `refused once: ${run.logs.filter((l) => /Reopen guard/.test(l)).join('\n')}`);
        assert.match(refused[0], /2 commit\(s\) since the reviewer reopen/);
        assert.notEqual(run.finalBeadsById.get(root).status, 'closed');
    });
});

const stopOnDecisionPause = (seen) => async (workflow) => {
    workflow.on('state', (e) => { if (e.namespace === 'decisions') seen.states.push(e.data); });
    workflow.on('pause:requested', (e) => {
        if (e.source !== 'needs_decision' || seen.stopped) return;
        seen.stopped = true;
        workflow.requestStop('test: stop at the decision pause');
    });
};

test('(3) refusals that reach the verify-gap cap file a NEEDS-DECISION naming the finding; the bead is never left closed and the run is no stall abort', async () => {
    await withScenarioMarkers('reopen guard: cap', async () => {
        const seen = { states: [], stopped: false };
        const { run, integCloses } = await runReopenScenario('rguard3d', {
            historyFor: () => '', maxCycles: 6, onWorkflow: stopOnDecisionPause(seen),
        });
        const root = run.epicBeadId;
        assert.ok(!(run.error instanceof StalledSprintError), `no bare stall abort: ${errText(run)}`);
        assert.equal(refusedLines(run, root).length, 2, `two refusals reach the cap of 2: ${run.logs.filter((l) => /Reopen guard/.test(l)).join('\n')}`);
        assert.equal(integCloses(), 3, 'the integ runner was not dispatched with the root again after the cap');
        assert.ok(run.logs.some((l) => /^Reopen guard cap: /.test(l) && l.includes(root) && /NEEDS-DECISION/.test(l)), 'the cap escalated to a decision');
        assert.ok(seen.stopped, 'the run paused awaiting the operator decision');
        const all = [...run.finalBeadsById.values()];
        const decisionBead = all.find((b) => b.title === `Decision needed for ${root}`);
        assert.ok(decisionBead, `a decision bead was filed for the root: ${JSON.stringify(all.map((b) => b.title))}`);
        assert.ok(String(decisionBead.description || '').includes(FINDING), 'the decision names the reviewer finding');
        assert.notEqual(run.finalBeadsById.get(root).status, 'closed', 'the root was never left closed');
    });
});

test('(4) control: a commit on a non-metadata path after the reopen makes the Integration Test close stand', async () => {
    await withScenarioMarkers('reopen guard: real fix', async () => {
        const history = 'commit=3333333333333333333333333333333333333333\n.fleet/kb-canonical.json\nsrc/session/cookie.js\n';
        const { run, gitLogs } = await runReopenScenario('rguard4', { historyFor: () => history, maxCycles: 3 });
        const root = run.epicBeadId;
        assert.ok(!run.error, `the run finishes: ${errText(run)}`);
        assert.equal(gitLogs.length, 1, 'the guard checked the close once');
        assert.equal(refusedLines(run, root).length, 0, 'nothing refused');
        assert.ok(run.logs.some((l) => l.startsWith(`Reopen guard: ${root} closed by Integration Test`) && l.includes('close accepted')));
        assert.equal(run.finalBeadsById.get(root).status, 'closed');
    });
});

// --- the decision-channel branch of the cap, at the function level ----------

function fakeBd(statusById) {
    const commands = [];
    const command = async (cmd, opts = {}) => {
        commands.push({ cmd, opts });
        const show = /^bd show (\S+) --json$/.exec(cmd);
        if (show) return JSON.stringify([{ id: show[1], status: statusById.get(show[1]) }]);
        const update = /^bd update (\S+) --status=open$/.exec(cmd);
        if (update) { statusById.set(update[1], 'open'); return ''; }
        if (/^git log /.test(cmd)) return opts.failSoft ? { ok: true, output: '' } : '';
        if (/^node -e /.test(cmd)) return '/tmp/staged-note.txt';
        return '';
    };
    return { command, commands };
}

test('(3) with no decision channel the cap carries the bead over as reopened-unchanged and the verdict is FAIL naming the finding', async () => {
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
    const verdict = applyVerifyCarryOverVerdictGate({ verdict: 'PASS', notes: 'Final review pass.' }, carry);
    assert.equal(verdict.verdict, 'FAIL');
    assert.ok(verdict.notes.includes(FINDING), `the verdict notes name the finding: ${verdict.notes}`);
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

test('unit: a reopened-unchanged carry-over survives syncDeferredVerifyIds while the bead is open and forces FAIL', () => {
    const deferred = new Map([['b-1', { reason: `closed twice; reviewer finding: ${FINDING}`, bounceCap: true, reopenGuard: true }]]);
    syncDeferredVerifyIds(deferred, { beads: [{ id: 'b-1', status: 'open' }], verifyEverIds: new Set(['b-1']) });
    assert.ok(deferred.has('b-1'));
    const carry = buildVerifyCarryOver({ deferred });
    assert.equal(carry.entries[0].kind, REOPENED_UNCHANGED);
    assert.deepEqual(carry.bounceCapIds, ['b-1']);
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
