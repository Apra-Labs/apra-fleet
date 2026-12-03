import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildSprintPrBody, buildKbUsageSection, SECTION_PRIORITY, RUN_HISTORY_MARKER } from '../fleet-sprint/pr-body.mjs';
import { createKbUsageTracker, buildKbUsageReport } from '../fleet-sprint/kb-usage.mjs';

// The sprint "KB usage" PR-body section goes through the shared section hook
// (one budget, buildSprintPrBody `sections`), just below the notes. ASCII only,
// no bead ids.

const ID = (n) => `${String(n).padStart(2, '0')}abcdef-0000-4000-8000-000000000000`;
const SMALLEST_BUDGET = 3500;

const busyReport = () => ({
    used: Array.from({ length: 30 }, (_, i) => ({ id: ID(i), count: i + 1 })),
    wrong: Array.from({ length: 20 }, (_, i) => ({
        id: ID(50 + i), count: 2, reasons: [`the claim about module ${i} no longer holds at HEAD because the handler was rewritten`.repeat(2)],
        offered: true, verdict: i % 2 === 0 ? 'demote' : 'holds',
    })),
    roles: [
        { role: 'doer', dispatches: 6, queries: 41 }, { role: 'reviewer', dispatches: 5, queries: 17 },
    ],
});

const bodyWith = (section, extra = {}) => buildSprintPrBody({
    verdict: 'PASS', goal: 'g', branch: 'b', baseBranch: 'main', runId: 'r1', now: new Date('2026-12-03T00:00:00Z'),
    notes: 'n'.repeat(1200), sections: section ? [section] : [], maxLength: SMALLEST_BUDGET, ...extra,
});

describe('buildKbUsageSection', () => {
    test('null (no empty heading) when nothing was used, reported wrong or queried', () => {
        assert.equal(buildKbUsageSection(null), null);
        assert.equal(buildKbUsageSection({ used: [], wrong: [], roles: [] }), null);
        // Dispatches that made no query (or an unknown count, recorded as 0) are not "queried".
        assert.equal(buildKbUsageSection({ used: [], wrong: [], roles: [{ role: 'doer', dispatches: 3, queries: 0 }] }), null);
        const { body } = bodyWith(buildKbUsageSection({ used: [], wrong: [], roles: [] }));
        assert.doesNotMatch(body, /KB usage/);
    });

    test('renders used counts, wrong entries with offer status, and per-role query counts', () => {
        const s = buildKbUsageSection({
            used: [{ id: ID(1), count: 3 }, { id: ID(2), count: 1 }],
            wrong: [
                { id: ID(3), count: 2, reasons: ['the cache no longer evicts on write'], offered: true, verdict: 'demote' },
                { id: ID(4), count: 1, reasons: ['stale'], offered: false, verdict: null },
                { id: ID(5), count: 1, reasons: ['unclear'], offered: null, verdict: null },
            ],
            roles: [{ role: 'doer', dispatches: 2, queries: 12 }, { role: 'reviewer', dispatches: 1, queries: 4 }],
        });
        assert.equal(s.priority, SECTION_PRIORITY.kbUsage);
        assert.ok(s.priority < SECTION_PRIORITY.notes && s.priority > SECTION_PRIORITY.extra, 'just below the notes');
        assert.match(s.text, /\*\*Entries used \(2\):\*\* 01abcdef x3, 02abcdef x1/);
        assert.match(s.text, /- 03abcdef x2 \(offered to the final review: demote\) -- "the cache no longer evicts on write"/);
        assert.match(s.text, /- 04abcdef x1 \(not offered to the final review\) -- "stale"/);
        assert.match(s.text, /- 05abcdef x1 -- "unclear"/);
        assert.match(s.text, /\*\*kb_\* queries \(16\):\*\* doer 12, reviewer 4/);
    });

    test('a busy run: the section is present and the whole body stays within the smallest budget, counts kept, prose dropped first', () => {
        const section = buildKbUsageSection(busyReport());
        const { body } = bodyWith(section);
        assert.ok(body.length <= SMALLEST_BUDGET, `body is ${body.length} chars`);
        assert.match(body, /### KB usage/);
        assert.ok(body.includes('doer 41, reviewer 17'), 'the per-role query counts are kept');
        assert.ok(body.includes('01abcdef x2'), 'a per-entry count is kept');
        assert.ok(body.trimEnd().endsWith('-->') && body.includes(RUN_HISTORY_MARKER), 'the run-history frame is intact');
        // Prose goes first: forced to a tight budget, counts survive while reasons do not.
        const tight = section.fit(section.text, 700);
        assert.ok(tight.length <= 700, `${tight.length}`);
        assert.doesNotMatch(tight, /no longer holds at HEAD/);
        assert.match(tight, /x2/);
        assert.match(tight, /queries/);
    });

    test('ASCII only and no bead ids, even for non-ASCII reasons', () => {
        const s = buildKbUsageSection({ used: [{ id: ID(1), count: 1 }], wrong: [{ id: ID(2), count: 1, reasons: ['caf' + String.fromCharCode(233) + ' is wrong'], offered: null, verdict: null }], roles: [] });
        const { body } = bodyWith(s);
        assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(body), 'body is ASCII');
        assert.doesNotMatch(s.text, /apra-fleet-[a-z0-9]{4}/);
    });
});

describe('buildKbUsageReport', () => {
    test('derives each wrong entry\'s offer status and verdict from the final review verdicts; null without any', () => {
        const tracker = createKbUsageTracker();
        tracker.record({ role: 'doer', queries: 5, result: { kb_used: ['u1'], kb_wrong: [{ id: 'w-demo', reason: 'r1' }, { id: 'w-hold', reason: 'r2' }, { id: 'w-none', reason: 'r3' }, { id: 'w-off', reason: 'r4' }] } });
        const none = buildKbUsageReport(tracker, []);
        assert.ok(none.wrong.every((w) => w.offered === null && w.verdict === null));
        const r = buildKbUsageReport(tracker, [{ offered: ['w-demo', 'w-hold', 'w-none'], demoted: ['w-demo'], held: ['w-hold'], noVerdict: ['w-none'] }]);
        const by = Object.fromEntries(r.wrong.map((w) => [w.id, [w.offered, w.verdict]]));
        assert.deepEqual(by, { 'w-demo': [true, 'demote'], 'w-hold': [true, 'holds'], 'w-none': [true, 'none'], 'w-off': [false, null] });
        assert.deepEqual(r.used, [{ id: 'u1', count: 1 }]);
        assert.deepEqual(r.roles, [{ role: 'doer', dispatches: 1, queries: 5 }]);
        assert.equal(buildKbUsageReport(null), null);
    });
});
