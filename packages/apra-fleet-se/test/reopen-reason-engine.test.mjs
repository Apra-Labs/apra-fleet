import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
    applyGuardedReopens, buildReasonedReopenCommand, recordReopenApplied, firstSentence,
    REOPEN_REASON_CAP,
} from '../fleet-sprint/beads-transitions.mjs';

// =============================================================================
// Engine side of the per-round reviewer / Re-Review reopen reason: the reopen
// command appends the bead's own sanitized reason to its notes, an empty
// reason still reopens the bead, each applied reopen logs a WARN line and is
// recorded in sprintState.reopenLog, and a below-goal skip records nothing.
//
// The phases (phases/review.mjs, phases/re-review.mjs) wire these helpers into
// applyGuardedReopens exactly as wireLikeAPhase() below does; the mock sprints
// (mock-sprint-develop-reopen.test.mjs, mock-sprint-re-review-reopen-reason.test.mjs)
// cover the wiring end to end.
// =============================================================================

describe('buildReasonedReopenCommand', () => {
    test('reopens and appends the sanitized per-bead reason under the site label', () => {
        const { cmd, label } = buildReasonedReopenCommand(
            { id: 'x-1', reason: 'Broke the "login" flow; see `npm test` $HOME.' },
            { noteLabel: 'Re-Review C2', label: 'per re-review verdict' },
        );
        assert.match(cmd, /^bd update x-1 --status=open --append-notes "\[Re-Review C2\] Reopened -- /);
        assert.ok(!/ --notes[ =]/.test(cmd), `never --notes: ${cmd}`);
        // The note sits inside one double-quoted argument: nothing inside it may
        // end the quote or expand in a shell.
        const inner = cmd.slice(cmd.indexOf('"') + 1, cmd.lastIndexOf('"'));
        assert.ok(!/["`$]/.test(inner), `unsafe characters survived sanitizing: ${inner}`);
        assert.ok(inner.includes('Broke the'), inner);
        assert.equal(label, 'Reopen x-1 per re-review verdict');
    });

    test('a reason that sanitizes to empty still reopens the bead with a generic note', () => {
        for (const reason of ['', '   ', undefined, '"""``$$$']) {
            const built = buildReasonedReopenCommand({ id: 'x-2', reason }, { noteLabel: 'Review C1 R2', label: 'per reviewer verdict' });
            assert.ok(built, `a reopen must never be refused for lack of a reason (${JSON.stringify(reason)})`);
            assert.match(built.cmd, /^bd update x-2 --status=open --append-notes "\[Review C1 R2\] Reopened -- [^"\s]/);
        }
    });

    test('an oversized reason is capped in the note and the reopen log (blanket-notes fallback)', () => {
        const tail = 'ZZ-TAIL-SENTINEL';
        const reason = `real finding. ${'x'.repeat(REOPEN_REASON_CAP * 2)}${tail}`;
        const { cmd } = buildReasonedReopenCommand({ id: 'x-3', reason }, { noteLabel: 'Review C1 R1', label: 'per reviewer verdict' });
        assert.ok(!cmd.includes(tail), 'the tail past the cap must not reach the bead notes');
        assert.ok(cmd.includes('real finding.') && cmd.includes('[...truncated]'), cmd.slice(0, 120));
        const inner = cmd.slice(cmd.indexOf('"') + 1, cmd.lastIndexOf('"'));
        assert.ok(inner.length <= REOPEN_REASON_CAP + 64, `note length ${inner.length} exceeds the cap`);
        const state = {};
        recordReopenApplied(state, { id: 'x-3', reason }, { site: 'review', cycle: 1, logPrefix: 'Reviewer reopened', log: () => {} });
        assert.ok(state.reopenLog[0].reason.length <= REOPEN_REASON_CAP + 20);
        assert.ok(!state.reopenLog[0].reason.includes(tail));
    });
});

describe('firstSentence', () => {
    test('cuts at the first sentence-ending mark followed by space or end', () => {
        assert.equal(firstSentence('One defect. Then more.'), 'One defect.');
        assert.equal(firstSentence('Is it broken? Yes.'), 'Is it broken?');
        assert.equal(firstSentence('See v1.2 for details'), 'See v1.2 for details');
        assert.equal(firstSentence(''), '');
    });

    test('caps a long sentence', () => {
        const out = firstSentence('a'.repeat(500));
        assert.ok(out.length <= 200, `length ${out.length}`);
        assert.ok(out.endsWith('...'));
    });
});

describe('recordReopenApplied', () => {
    test('appends {id, reason, site, cycle} to sprintState.reopenLog and logs a WARN line with the first sentence', () => {
        const sprintState = { reopenLog: [] };
        const logs = [];
        recordReopenApplied(sprintState, { id: 'x-1', reason: 'First part. Second part.' },
            { site: 'Re-Review', cycle: 3, logPrefix: 'Re-review reopened', log: (m) => logs.push(m) });
        assert.deepEqual(sprintState.reopenLog, [{ id: 'x-1', reason: 'First part. Second part.', site: 'Re-Review', cycle: 3 }]);
        assert.deepEqual(logs, ['WARN: Re-review reopened x-1: First part.']);
    });

    test('an empty reason still logs a WARN line naming the bead', () => {
        const logs = [];
        recordReopenApplied({}, { id: 'x-9', reason: '' },
            { site: 'Review C1 R1', cycle: 1, logPrefix: 'Reviewer reopened', log: (m) => logs.push(m) });
        assert.equal(logs.length, 1);
        assert.match(logs[0], /^WARN: Reviewer reopened x-9: \S/);
    });
});

describe('a phase-style applyGuardedReopens wiring', () => {
    // Mirrors phases/re-review.mjs: reasonOf + buildReasonedReopenCommand +
    // recordReopenApplied in onReopened.
    async function wireLikeAPhase({ entries, reasons, beads, workedOnIds = [] }) {
        const cmds = [];
        const logs = [];
        const sprintState = { reopenLog: [] };
        const reasonOf = (id) => reasons[id] || '';
        const reopened = await applyGuardedReopens({
            entries,
            bdListScoped: async () => beads,
            goalMax: 2, goal: 'P1/P2',
            log: (m) => logs.push(m),
            command: async (cmd) => { cmds.push(cmd); return {}; },
            member: 'm',
            workedOnIds: new Set(workedOnIds),
            logPrefix: 'Re-review reopenIds',
            buildReopenCommand: ({ id }) => buildReasonedReopenCommand(
                { id, reason: reasonOf(id) }, { noteLabel: 'Re-Review C1', label: 'per re-review verdict' }),
            onReopened: ({ id }) => recordReopenApplied(sprintState, { id, reason: reasonOf(id) },
                { site: 'Re-Review', cycle: 1, logPrefix: 'Re-review reopened', log: (m) => logs.push(m) }),
        });
        return { reopened, cmds, logs, sprintState };
    }

    test('one bd update per bead with its own reason, one reopenLog entry per applied reopen, none for a below-goal skip', async () => {
        const { reopened, cmds, logs, sprintState } = await wireLikeAPhase({
            entries: ['in-1', 'in-2', 'low-1'],
            reasons: { 'in-1': 'Reason one. More.', 'in-2': '', 'low-1': 'Should never be applied.' },
            beads: [
                { id: 'in-1', priority: 1 },
                { id: 'in-2', priority: 2 },
                { id: 'low-1', priority: 4 },
            ],
        });
        assert.deepEqual(reopened, ['in-1', 'in-2']);
        assert.equal(cmds.length, 2);
        assert.ok(cmds[0].startsWith('bd update in-1 --status=open --append-notes "[Re-Review C1] Reopened -- Reason one. More."'), cmds[0]);
        // Empty reason: still reopened.
        assert.ok(cmds[1].startsWith('bd update in-2 --status=open --append-notes "[Re-Review C1] Reopened -- '), cmds[1]);
        assert.deepEqual(sprintState.reopenLog.map((e) => e.id), ['in-1', 'in-2']);
        assert.ok(!sprintState.reopenLog.some((e) => e.id === 'low-1'), 'a below-goal skip is never recorded');
        assert.ok(logs.includes('WARN: Re-review reopened in-1: Reason one.'), JSON.stringify(logs));
        assert.ok(logs.some((m) => m.startsWith('WARN: Re-review reopened in-2: ')), JSON.stringify(logs));
        assert.ok(!logs.some((m) => m.startsWith('WARN: Re-review reopened low-1')), JSON.stringify(logs));
        assert.ok(logs.some((m) => m.includes("SKIPPED 'low-1'") && m.includes('deferred scope, not reopened')), JSON.stringify(logs));
    });
});
