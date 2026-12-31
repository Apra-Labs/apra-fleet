// Doer streak attribution follows the SHARED beads remote, not the backlog
// clone's local read.
//
// THE BUG. A sprint logged "Doer streak attribution [a, b, c]: closed=[a, b,
// c]" while the shared beads remote had no close for a and b. The read behind
// that line (verifyDoerStreakClosed) D-pulled the backlog member's clone and
// ran `bd show` on it -- but that clone is not the remote. When the doer's
// `bd close` landed in that very clone (a local doer, a shared workspace) the
// read saw the close whether or not it ever reached the remote, and a D-pull
// merges remote state in without removing a local-only close. The reviewer
// and the integ runner, reading other clones, then saw a and b open forever.
//
// THE FIX UNDER TEST.
//   - verifyDoerStreakClosed confirms every locally-closed bead against the
//     remote-tracking branch the D-pull refreshed (`bd show <ids> --as-of
//     remotes/origin/<branch>`), publishes a local-only close once
//     (publishBeads), re-reads, and reports a still-unconfirmed close as NOT
//     closed (with a durability report for the caller);
//   - attributionMismatchLine names every bead whose doer report, clone read
//     and remote read disagree, in one line;
//   - verifiedPresentUnclosed / the develop phase close a bead whose work is
//     on the branch but whose close is missing, instead of re-dispatching it.
//
// The beads clone and the shared remote are modelled by a scripted command()
// (no Dolt server, no network); the engine-close scenario runs a mock sprint.
//
// ASCII only.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { verifyDoerStreakClosed } from '../fleet-sprint/runner.js';
import { invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures } from '../fleet-sprint/dolt-sync.mjs';
import { attributionMismatchLine, verifiedPresentUnclosed, engineCloseCommand } from '../fleet-sprint/streak-attribution.mjs';
import { runDevelopLoopScenario, withScenarioMarkers, MOCK_BRANCH_TIPS } from './helpers/mock-sprint-harness.mjs';

beforeEach(() => {
    invalidateSyncRemoteCache();
    clearLastSyncedTip();
    clearTipProbeFailures();
});

/**
 * A backlog clone plus a shared beads remote. `local` and `remote` map bead
 * id -> status; `onPush` decides what a D-push of the clone does to the
 * remote (default: the push never lands). Every command is recorded.
 */
function makeTwoSidedBeads({ local, remote, remoteConfigured = true, vcsStatus = { branch: 'main', commit: 'x', schema_version: 1 } }) {
    const calls = [];
    const show = (statuses, ids) => JSON.stringify(ids.filter((id) => statuses[id]).map((id) => ({ id, status: statuses[id], assignee: 'doer-actor' })));
    const command = async (cmd, opts = {}) => {
        calls.push({ cmd, opts });
        if (cmd.includes('bd config get sync.remote')) {
            return { ok: true, output: JSON.stringify({ key: 'sync.remote', value: remoteConfigured ? 'git+https://example.invalid/beads.git' : '' }), error: null };
        }
        if (cmd.includes('ls-remote')) return { ok: false, output: '', error: 'no tip probe in this test' };
        if (cmd.includes('bd dolt pull')) return { ok: true, output: 'Pull complete.', error: null };
        if (cmd === 'bd vc status --json') {
            return vcsStatus ? { ok: true, output: JSON.stringify(vcsStatus), error: null } : { ok: false, output: '', error: 'bd vc status failed' };
        }
        const m = cmd.match(/^bd show (.+?)( --as-of remotes\/origin\/\S+)? --json$/);
        if (m) {
            const ids = m[1].split(' ');
            if (m[2]) return { ok: true, output: show(remote, ids), error: null };
            return show(local, ids);
        }
        return { ok: true, output: '', error: null };
    };
    return { command, calls };
}

const ids3 = ['bd-a', 'bd-b', 'bd-c'];

test('live case: the doer reports success and its clone shows the beads closed, but a and b never reached the shared remote -> attributed failed, one loud line names a and b', async () => {
    const beads = makeTwoSidedBeads({
        local: { 'bd-a': 'closed', 'bd-b': 'closed', 'bd-c': 'closed' },
        remote: { 'bd-a': 'in_progress', 'bd-b': 'in_progress', 'bd-c': 'closed' },
    });
    let publishes = 0;
    let durability = null;
    const logs = [];

    const unclosed = await verifyDoerStreakClosed({
        command: beads.command, backlogMember: 'orchestrator', beadIds: ids3, log: (m) => logs.push(m),
        publishBeads: async () => { publishes++; }, // the push never lands
        onDurability: (d) => { durability = d; },
    });

    assert.deepEqual(unclosed, ['bd-a', 'bd-b'], 'closes that are not on the shared remote are NOT counted as closed');
    assert.equal(publishes, 1, 'the engine publishes the local-only closes exactly once before giving up on them');
    assert.deepEqual(durability.localClosed, ids3);
    assert.deepEqual(durability.remoteClosed, ['bd-c']);
    assert.deepEqual(durability.unconfirmed, ['bd-a', 'bd-b']);
    assert.ok(beads.calls.some((c) => c.cmd === 'bd show bd-a bd-b bd-c --as-of remotes/origin/main --json'), 'the remote-tracking read names every locally-closed bead');
    for (const c of beads.calls) assert.equal(c.opts.member_name, 'orchestrator', `every read names the backlog member: ${c.cmd}`);

    const line = attributionMismatchLine({
        streakIds: ids3, report: { status: 'VERIFY', closedIds: ids3 }, durability, unclosedIds: unclosed, where: 'C1 R1',
    });
    assert.ok(line && line.startsWith('ATTRIBUTION MISMATCH C1 R1'), `one loud mismatch line: ${line}`);
    assert.ok(line.includes('bd-a: agent=closed local-clone=closed shared-remote=open -> attributed FAILED (open)'), line);
    assert.ok(line.includes('bd-b: agent=closed local-clone=closed shared-remote=open -> attributed FAILED (open)'), line);
    assert.ok(!line.includes('bd-c:'), 'a bead every side agrees on is not listed');
});

test('a local-only close the engine publishes successfully is attributed closed after the re-read', async () => {
    const remote = { 'bd-a': 'open', 'bd-b': 'closed' };
    const beads = makeTwoSidedBeads({ local: { 'bd-a': 'closed', 'bd-b': 'closed' }, remote });
    let durability = null;

    const unclosed = await verifyDoerStreakClosed({
        command: beads.command, backlogMember: 'orchestrator', beadIds: ['bd-a', 'bd-b'],
        publishBeads: async () => { remote['bd-a'] = 'closed'; },
        onDurability: (d) => { durability = d; },
    });

    assert.deepEqual(unclosed, []);
    assert.equal(durability.published, true);
    assert.deepEqual(durability.unconfirmed, []);
    const pullsAfterPublish = beads.calls.filter((c) => c.cmd.includes('bd dolt pull')).length;
    assert.ok(pullsAfterPublish >= 2, 'the clone is D-pulled again before the re-read');
});

test('control: closes that reached the remote are attributed closed, nothing is published, and no mismatch line is logged', async () => {
    const beads = makeTwoSidedBeads({
        local: { 'bd-a': 'closed', 'bd-b': 'closed', 'bd-c': 'closed' },
        remote: { 'bd-a': 'closed', 'bd-b': 'closed', 'bd-c': 'closed' },
    });
    let publishes = 0;
    let durability = null;

    const unclosed = await verifyDoerStreakClosed({
        command: beads.command, backlogMember: 'orchestrator', beadIds: ids3,
        publishBeads: async () => { publishes++; },
        onDurability: (d) => { durability = d; },
    });

    assert.deepEqual(unclosed, []);
    assert.equal(publishes, 0);
    assert.equal(durability.checked, true);
    assert.equal(attributionMismatchLine({ streakIds: ids3, report: { status: 'VERIFY', closedIds: ids3 }, durability, unclosedIds: unclosed }), null);
});

test('no shared beads remote at all: the clone is the only state, no remote read is issued', async () => {
    const beads = makeTwoSidedBeads({ local: { 'bd-a': 'closed' }, remote: {}, remoteConfigured: false });
    const unclosed = await verifyDoerStreakClosed({ command: beads.command, backlogMember: 'orchestrator', beadIds: ['bd-a'] });
    assert.deepEqual(unclosed, []);
    assert.ok(!beads.calls.some((c) => c.cmd.includes('--as-of') || c.cmd === 'bd vc status --json'), JSON.stringify(beads.calls.map((c) => c.cmd)));
});

test('an inconclusive remote read keeps the local read and says so', async () => {
    const beads = makeTwoSidedBeads({ local: { 'bd-a': 'closed', 'bd-b': 'open' }, remote: {}, vcsStatus: null });
    const logs = [];
    const unclosed = await verifyDoerStreakClosed({ command: beads.command, backlogMember: 'orchestrator', beadIds: ['bd-a', 'bd-b'], log: (m) => logs.push(m) });
    assert.deepEqual(unclosed, ['bd-b']);
    assert.ok(logs.some((l) => l.includes('durability check') && l.includes('inconclusive')), JSON.stringify(logs));
});

test('verifiedPresentUnclosed: only a VERIFY-claimed, still-open bead of a dispatch that moved the branch, once per run', () => {
    const base = { report: { status: 'VERIFY', closedIds: ['x', 'y'] }, unclosedIds: ['x', 'y', 'z'], durability: { localClosed: [] }, tipBefore: 'a1', tipAfter: 'b2' };
    assert.deepEqual(verifiedPresentUnclosed(base), ['x', 'y'], 'claimed + open + tip moved');
    assert.deepEqual(verifiedPresentUnclosed({ ...base, tipAfter: 'a1' }), [], 'no commits on the branch: not verified present');
    assert.deepEqual(verifiedPresentUnclosed({ ...base, tipBefore: null }), [], 'unknown tip: not verified present');
    assert.deepEqual(verifiedPresentUnclosed({ ...base, report: { status: 'BLOCKED', closedIds: ['x'] } }), []);
    assert.deepEqual(verifiedPresentUnclosed({ ...base, durability: { localClosed: ['x'] } }), ['y'], 'a local-only close is a publish problem, not this case');
    assert.deepEqual(verifiedPresentUnclosed({ ...base, alreadyEngineClosed: new Set(['y']) }), ['x'], 'never closed by the engine twice');
    assert.deepEqual(verifiedPresentUnclosed({ ...base, report: { status: 'VERIFY', closedIds: ['x', 'y'], blockedIds: ['x'], liveEvidenceIds: ['y'] } }), [],
        'a bead the same report names as blocked or needing live evidence was left open on purpose');
});

test('engineCloseCommand closes on behalf of the holder, never with --force', () => {
    assert.equal(engineCloseCommand('bd-a', 'E2E Tester'), 'bd close bd-a --actor "E2E Tester"');
    assert.equal(engineCloseCommand('bd-a', null), 'bd close bd-a');
    assert.equal(engineCloseCommand('bd-a', 'bad"name$(x)'), 'bd close bd-a', 'an unsafe holder name is never put in a command string');
    assert.ok(!engineCloseCommand('bd-a', 'x').includes('--force'));
});

// -----------------------------------------------------------------------------
// End to end: work on the branch, close missing -> closed by the engine.
// -----------------------------------------------------------------------------

const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const assignedIds = (prompt) => {
    const match = prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    return match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
};

test('mock sprint: a doer that committed the work and reported it closed but never closed it -> the engine closes it; no re-implementation dispatch, one review', async () => {
    await withScenarioMarkers('engine closes verified-present work', async () => {
        const scenario = await runDevelopLoopScenario('sad-engine-close', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: sad present but unclosed' }],
            maxCycles: 2,
            doerHandler: async ({ opts }) => {
                const ids = assignedIds(opts.prompt);
                // Real work committed on the branch; the doer's own close never ran.
                MOCK_BRANCH_TIPS.set(opts.member_name || '(none)', 'e'.repeat(40));
                return report({ status: 'VERIFY', closedIds: ids, notes: 'done (close lost)' });
            },
            reviewerHandler: async () => report({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }),
        });
        MOCK_BRANCH_TIPS.clear();
        const id = scenario.tasks.find((t) => t.title === 'Task: sad present but unclosed').id;

        const doers = scenario.dispatched.filter((d) => d.agent === 'doer');
        assert.equal(doers.length, 1, `no re-implementation dispatch: ${JSON.stringify(doers.map((d) => assignedIds(d.prompt)))}`);
        assert.equal(scenario.finalBeadsById.get(id).status, 'closed', 'the engine closed the bead');
        assert.ok(scenario.logs.some((m) => m.includes(`bead(s) [${id}] were reported closed by the doer`) && m.includes('the engine closes them now')), 'the engine close is logged');
        assert.ok(scenario.logs.some((m) => m.startsWith(`Doer streak attribution [${id}]: closed=[${id}] failed=[]`)), 'attributed closed after the engine close');
        const reviews = scenario.dispatched.filter((d) => d.agent === 'reviewer' && typeof d.prompt === 'string' && d.prompt.includes(id) && !d.prompt.startsWith('Final review'));
        assert.ok(reviews.length <= 1, `the bead is reviewed at most once per the normal flow, not in a loop: ${reviews.length}`);
        assert.ok(!scenario.error, `no stall: ${scenario.error ? scenario.error.message : ''}`);
    });
});
