import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReopenedSection, buildSprintPrBody } from '../fleet-sprint/pr-body.mjs';
import { firstSentence, buildReasonedReopenCommand, recordReopenApplied } from '../fleet-sprint/beads-transitions.mjs';

const baseOpts = { verdict: 'PASS', goal: 'P1', branch: 'fleet-sprint/x', baseBranch: 'main', runId: 'r1', now: new Date(0), notes: 'n' };

test('buildReopenedSection: null when nothing was reopened', () => {
    assert.equal(buildReopenedSection([]), null);
    assert.equal(buildReopenedSection(undefined), null);
    assert.ok(!buildSprintPrBody({ ...baseOpts, sections: [buildReopenedSection([])].filter(Boolean) }).body.includes('Reopened by review'));
});

test('buildReopenedSection: one line per reopen with id, site, cycle and reason; rendered in the PR body', () => {
    const section = buildReopenedSection([
        { id: 'BD-1', reason: 'Defect one.', site: 'Re-Review', cycle: 2 },
        { id: 'BD-2', reason: 'Defect two.', site: 'Review C1 R1', cycle: 1 },
    ]);
    assert.equal(section.text.split('\n').length, 2);
    const out = buildSprintPrBody({ ...baseOpts, sections: [section] });
    const body = typeof out === 'string' ? out : out.body;
    assert.ok(body.includes('Reopened by review') && body.includes('BD-1') && body.includes('Defect two.'), body);
});

test('firstSentence stops at the first sentence end and is capped', () => {
    assert.equal(firstSentence('First one. Second one.'), 'First one.');
    assert.equal(firstSentence('No terminator here'), 'No terminator here');
    assert.equal(firstSentence('v1.2 is wrong! Next'), 'v1.2 is wrong!');
    assert.ok(firstSentence('x'.repeat(500)).length <= 200);
});

test('buildReasonedReopenCommand appends (never --notes) and still reopens on an empty reason', () => {
    const c = buildReasonedReopenCommand({ id: 'BD-1', reason: 'It broke `the build`. More.' }, { noteLabel: 'Re-Review C2', label: 'x' });
    assert.match(c.cmd, /^bd update BD-1 --status=open --append-notes "\[Re-Review C2\] Reopened -- /);
    assert.ok(!c.cmd.includes('`') && !/ --notes[ =]/.test(c.cmd));
    const e = buildReasonedReopenCommand({ id: 'BD-1', reason: '```' }, { noteLabel: 'Re-Review C2', label: 'x' });
    assert.ok(e.cmd.startsWith('bd update BD-1 --status=open --append-notes'));
});

test('recordReopenApplied logs a WARN line and appends to the reopen log', () => {
    const state = {}; const logs = [];
    recordReopenApplied(state, { id: 'BD-1', reason: 'First. Second.' }, { site: 'Re-Review', cycle: 2, logPrefix: 'Re-review reopened', log: (m) => logs.push(m) });
    assert.deepEqual(state.reopenLog, [{ id: 'BD-1', reason: 'First. Second.', site: 'Re-Review', cycle: 2 }]);
    assert.ok(logs[0].includes('WARN') && logs[0].includes('BD-1') && logs[0].includes('First.') && !logs[0].includes('Second'));
});
