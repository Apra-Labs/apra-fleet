import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { validateVerdict } from '../fleet-sprint/contracts.mjs';
import { vetKbUsage, createKbUsageTracker, recordKbUsage } from '../fleet-sprint/kb-usage.mjs';

// =============================================================================
// KB usage telemetry: kb_used / kb_wrong from a doer or reviewer produce one
// [kb-usage] line per dispatch and per-entry counts; a malformed value is
// dropped with a WARN and never fails the dispatch; kb_wrong is telemetry and
// never causes a kb_demote or kb_feedback call.
// =============================================================================

const USED_A = '11111111-aaaa-kb-used-one';
const USED_B = '22222222-bbbb-kb-used-two';
const WRONG = '33333333-cccc-kb-wrong-one';
const REVIEWER_USED = '44444444-dddd-kb-used-reviewer';

const doerReturn = (ids, extra) => ({ content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'done', ...extra }) }] });
const approve = async () => ({ content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }] });
const closeAssigned = async ({ opts, tempDir, runCmd }) => {
    const ids = (opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
    return ids;
};

describe('output schemas accept kb_used and kb_wrong', () => {
    test('doer and reviewer outputs validate with and without them', () => {
        const doerBase = { status: 'VERIFY', closedIds: ['x'], notes: 'n' };
        assert.equal(validateVerdict('doerReport', doerBase).valid, true);
        assert.equal(validateVerdict('doerReport', { ...doerBase, kb_used: ['a'], kb_wrong: [{ id: 'b', reason: 'stale' }] }).valid, true);
        const revBase = { verdict: 'APPROVED', notes: 'n', reopenIds: [], newTasks: [] };
        assert.equal(validateVerdict('reviewerVerdict', revBase).valid, true);
        assert.equal(validateVerdict('reviewerVerdict', { ...revBase, kb_used: ['a'], kb_wrong: [{ id: 'b', reason: 'stale' }] }).valid, true);
        // kb_used must be a string array.
        assert.equal(validateVerdict('doerReport', { ...doerBase, kb_used: [5] }).valid, false);
        // kb_wrong items are {id, reason} objects, both required (as vetKbUsage keeps them).
        for (const bad of ['b', { id: 'b' }, { reason: 'stale' }]) {
            assert.equal(validateVerdict('doerReport', { ...doerBase, kb_wrong: [bad] }).valid, false, JSON.stringify(bad));
            assert.equal(validateVerdict('reviewerVerdict', { ...revBase, kb_wrong: [bad] }).valid, false, JSON.stringify(bad));
        }
    });
});

describe('vetKbUsage', () => {
    test('keeps well-formed ids, dedupes, and drops malformed items with a warning each', () => {
        const v = vetKbUsage({ kb_used: ['a', 'a', '', 7, ' b '], kb_wrong: [{ id: 'w', reason: ' too  old ' }, { id: 'x' }, 'str', { id: 'w', reason: 'dup' }] });
        assert.deepEqual(v.used, ['a', 'b']);
        assert.deepEqual(v.wrong, [{ id: 'w', reason: 'too old' }]);
        assert.equal(v.warnings.length, 4, v.warnings.join('\n'));
    });
    test('a non-array field is dropped whole; absent fields warn nothing', () => {
        const v = vetKbUsage({ kb_used: 'a', kb_wrong: { id: 'w', reason: 'r' } });
        assert.deepEqual([v.used, v.wrong], [[], []]);
        assert.equal(v.warnings.length, 2);
        assert.deepEqual(vetKbUsage({}), { used: [], wrong: [], warnings: [] });
        assert.deepEqual(vetKbUsage(null), { used: [], wrong: [], warnings: [] });
    });
});

describe('createKbUsageTracker / recordKbUsage', () => {
    test('queries is the accounted kb_* count and 0 when unknown; the line is always logged', () => {
        const logs = [];
        const tracker = createKbUsageTracker({ log: (l) => logs.push(l) });
        const sprintState = {
            kbUsage: tracker,
            dispatchToolCalls: [
                { member: 'm', role: 'doer', kb: 3, code: 1 },
                { member: 'm', role: 'reviewer', kb: 'unknown', code: 'unknown' },
            ],
        };
        recordKbUsage({ sprintState, policy: { agentType: 'doer' }, value: { closedIds: ['b1', 'b2'], kb_used: ['e1'] }, member: 'm', opts: {} });
        recordKbUsage({ sprintState, policy: { agentType: 'reviewer' }, value: {}, member: 'm', opts: { usageBeadIds: ['b1'] } });
        assert.deepEqual(logs, [
            '[kb-usage] role=doer beads=2 queries=3 used=[e1] wrong=[]',
            '[kb-usage] role=reviewer beads=1 queries=0 used=[] wrong=[]',
        ]);
        assert.deepEqual(tracker.usedEntries(), [{ id: 'e1', count: 1 }]);
    });
    test('per-entry counts accumulate across dispatches, reasons are kept', () => {
        const tracker = createKbUsageTracker();
        tracker.record({ role: 'doer', result: { kb_used: ['e1'], kb_wrong: [{ id: 'e2', reason: 'first' }] } });
        tracker.record({ role: 'reviewer', result: { kb_used: ['e1', 'e2'], kb_wrong: [{ id: 'e2', reason: 'second' }] } });
        assert.deepEqual(tracker.usedEntries(), [{ id: 'e1', count: 2 }, { id: 'e2', count: 1 }]);
        assert.deepEqual(tracker.wrongEntries(), [{ id: 'e2', count: 2, reasons: ['first', 'second'] }]);
    });
    test('state is published on every change', () => {
        const published = [];
        const tracker = createKbUsageTracker({ publishState: (ns, p) => published.push([ns, p]) });
        tracker.record({ role: 'doer', result: { kb_used: ['e1'] } });
        assert.equal(published.length, 1);
        assert.equal(published[0][0], 'kb-usage');
        assert.deepEqual(published[0][1].entries, [{ id: 'e1', used: 1, wrong: 0, reasons: [] }]);
    });
});

describe('mock sprint: [kb-usage] lines from real dispatches', () => {
    test('doer and reviewer reports produce one [kb-usage] line each, kb_wrong never reaches kb_demote or kb_feedback', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb usage lines', async () => {
            const doerHandler = async (ctx) => {
                const ids = await closeAssigned(ctx);
                return doerReturn(ids, { kb_used: [USED_A, USED_B], kb_wrong: [{ id: WRONG, reason: 'the cache claim no longer holds' }] });
            };
            const reviewerHandler = async () => ({ content: [{ text: JSON.stringify({
                verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [], kb_used: [REVIEWER_USED],
            }) }] });
            const r = await runDevelopLoopScenario('kbusage1', {
                members: ['dev'],
                roleMap: { doer: ['dev'], reviewer: ['dev'] },
                taskSpecs: [{ title: 'Task: kb usage lines' }],
                doerHandler, reviewerHandler,
                maxCycles: 1,
            });
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);
            const lines = r.logs.filter((l) => l.includes('[kb-usage]'));
            const doerLines = lines.filter((l) => /\[kb-usage\] role=doer /.test(l));
            const reviewerLines = lines.filter((l) => /\[kb-usage\] role=reviewer /.test(l));
            assert.equal(doerLines.length, 1, lines.join('\n'));
            assert.match(doerLines[0], new RegExp(`^\\[kb-usage\\] role=doer beads=\\d+ queries=\\d+ used=\\[${USED_A},${USED_B}\\] wrong=\\[${WRONG}:the cache claim no longer holds\\]$`));
            assert.ok(reviewerLines.length >= 1, 'a reviewer dispatch logged no line');
            assert.match(reviewerLines[0], new RegExp(`used=\\[${REVIEWER_USED}\\] wrong=\\[\\]$`));
            // The doer and reviewer each log exactly one line per dispatch.
            assert.ok(reviewerLines.every((l) => /beads=\d+ queries=\d+ used=\[.*\] wrong=\[.*\]$/.test(l)));
            // Telemetry only: no demotion or feedback call came from kb_wrong.
            const all = (r.commandLog || []).join('\n');
            assert.doesNotMatch(all, /kb_demote|kb_feedback/);
        });
    });

    test('a dispatch returning neither field still logs [kb-usage] with empty used and wrong', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb usage none', async () => {
            const doerHandler = async (ctx) => doerReturn(await closeAssigned(ctx));
            const r = await runDevelopLoopScenario('kbusage2', {
                members: ['dev'],
                roleMap: { doer: ['dev'], reviewer: ['dev'] },
                taskSpecs: [{ title: 'Task: kb usage none' }],
                doerHandler, reviewerHandler: approve,
                maxCycles: 1,
            });
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);
            const doerLines = r.logs.filter((l) => /\[kb-usage\] role=doer /.test(l));
            assert.equal(doerLines.length, 1, r.logs.filter((l) => l.includes('kb-usage')).join('\n'));
            assert.match(doerLines[0], /used=\[\] wrong=\[\]$/);
        });
    });

    test('a schema-valid but unusable kb_wrong is dropped with a WARN and the dispatch is not failed', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb usage malformed', async () => {
            // The schema requires {id, reason} strings; a blank one passes it
            // and is dropped by vetKbUsage.
            const doerHandler = async (ctx) => {
                const ids = await closeAssigned(ctx);
                return doerReturn(ids, { kb_used: [USED_A], kb_wrong: [{ id: '  ', reason: 'stale' }, { id: WRONG, reason: '' }] });
            };
            const r = await runDevelopLoopScenario('kbusage3', {
                members: ['dev'],
                roleMap: { doer: ['dev'], reviewer: ['dev'] },
                taskSpecs: [{ title: 'Task: kb usage malformed' }],
                doerHandler, reviewerHandler: approve,
                maxCycles: 1,
            });
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);
            assert.ok(r.logs.some((l) => /\[kb-usage\] WARN role=doer: kb_wrong item/.test(l)), r.logs.filter((l) => l.includes('kb-usage')).join('\n'));
            const doerLines = r.logs.filter((l) => /\[kb-usage\] role=doer /.test(l));
            assert.equal(doerLines.length, 1);
            assert.match(doerLines[0], new RegExp(`used=\\[${USED_A}\\] wrong=\\[\\]$`));
        });
    });
});
