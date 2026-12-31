import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createKbWorkClient, kbDemotionBlock } from '../fleet-sprint/kb.mjs';
import { createKbUsageTracker } from '../fleet-sprint/kb-usage.mjs';
import { selfMaintainer, currentServerKbWork } from './helpers/kb-maintainer-fakes.mjs';

// =============================================================================
// kb_wrong reports reach a verdict path: every reported id is ADDED to the
// final review's demotion candidates (marked, with the clipped reasons), under
// the same eligibility rules as the other candidates, the maintainer
// capability gate and the kb_demotion_loop switch. The engine itself never
// calls kb_demote or kb_feedback for a reported id.
// =============================================================================

const MAINT = { id: 'id-maint', name: 'maint', type: 'local' };
const CHANGED_FILE = 'src/changed.js';
const UNCHANGED_FILE = 'src/unrelated.js';
const REASON = 'the handler at src/unrelated.js:12 now retries twice; the claim says never';
const row = (id, over = {}) => ({ id, type: 'knowledge', confidence: 'CONFIRMED', title: `title ${id}`, summary: id, source_files: [UNCHANGED_FILE], ...over });

function harness({ bibleRows = [], ownRows = [], branchBible = [], reports = [], extra = {} } = {}) {
    const events = [];
    const logs = [];
    const usage = createKbUsageTracker();
    for (const r of reports) usage.record({ role: 'doer', result: { kb_wrong: [r] } });
    const client = currentServerKbWork(createKbWorkClient, {
        memberCall: async (member, tool, args) => {
            events.push({ tool, args });
            // The bible view honours the files filter, as the real read does.
            if (tool === 'kb_query') {
                return { l1_results: args.own_scope ? ownRows
                    : bibleRows.filter((e) => !Array.isArray(args.files) || e.source_files.some((f) => args.files.includes(f))) };
            }
            return {};
        },
        maintainers: selfMaintainer(MAINT, ['maint', 'reviewer-1']),
        sprintChangedFiles: async () => [CHANGED_FILE],
        reportedWrong: () => usage.wrongEntries(),
        // The sprint branch's committed bible, read by id.
        bibleEntriesById: async (member, ids) => {
            events.push({ tool: 'bible-by-id', ids });
            return { ok: true, rows: branchBible.filter((e) => ids.includes(e.id)) };
        },
        log: (m) => logs.push(m),
        ...extra,
    });
    return { client, events, logs };
}

describe('reported-wrong entries join the final review demotion offer', () => {
    test('an eligible CONFIRMED entry citing an unchanged file is offered with the reason, and a DEMOTE verdict is recorded', async () => {
        const { client, events, logs } = harness({
            ownRows: [row('kb-wrong-1')],
            reports: [{ id: 'kb-wrong-1', reason: REASON }],
        });
        const offered = await client.demotionCandidates('reviewer-1');
        assert.deepEqual(offered.map((e) => e.id), ['kb-wrong-1']);
        assert.deepEqual(offered[0].reported_wrong, [REASON]);
        const block = kbDemotionBlock(offered).join('\n');
        assert.match(block, /reported_wrong_by_a_role/);
        assert.ok(block.includes('kb-wrong-1') && block.includes('retries twice'), block);

        await client.apply('reviewer', 'reviewer-1', {
            kb_demotions: [{ id: 'kb-wrong-1', reason: 'src/unrelated.js:12 now retries twice, contradicting the claim', evidence_files: [UNCHANGED_FILE] }],
        });
        const [v] = client.demotionVerdicts();
        assert.deepEqual(v.offered, ['kb-wrong-1']);
        assert.deepEqual(v.demoted, ['kb-wrong-1']);
        // The summary line lists the offered, demoted and held ids.
        assert.ok(logs.some((l) => /final review demotion verdicts for \S+: 1 offered \[kb-wrong-1\], 1 demoted \[kb-wrong-1\], 0 held \[\], 0 with no verdict \[\]/.test(l)), logs.join('\n'));
        assert.ok(!events.some((e) => e.tool === 'kb_demote' || e.tool === 'kb_feedback'), JSON.stringify(events.map((e) => e.tool)));
    });

    test("another member's bible entry citing an unchanged file is offered when reported (read from the branch bible by id)", async () => {
        // Captured elsewhere: no member:<maintainer> tag, so the own read never
        // returns it, and it cites no changed file, so the bible view does not.
        const foreign = row('kb-foreign', { tags: ['member:someone-else'] });
        const { client, events } = harness({
            bibleRows: [foreign],
            branchBible: [foreign],
            reports: [{ id: 'kb-foreign', reason: REASON }],
        });
        const offered = await client.demotionCandidates('reviewer-1');
        assert.deepEqual(offered.map((e) => e.id), ['kb-foreign']);
        assert.deepEqual(offered[0].reported_wrong, [REASON]);
        assert.match(kbDemotionBlock(offered).join('\n'), /reported_wrong_by_a_role/);
        assert.deepEqual(events.filter((e) => e.tool === 'bible-by-id').map((e) => e.ids), [['kb-foreign']]);
    });

    test('with no unresolved report the branch bible is not read', async () => {
        const { client, events } = harness({ ownRows: [row('kb-wrong-1')], reports: [{ id: 'kb-wrong-1', reason: REASON }] });
        assert.deepEqual((await client.demotionCandidates('reviewer-1')).map((e) => e.id), ['kb-wrong-1']);
        assert.ok(!events.some((e) => e.tool === 'bible-by-id'));
    });

    test('a reported id that is also a normal candidate is offered once, with the reasons', async () => {
        const both = row('kb-both', { source_files: [CHANGED_FILE] });
        const { client } = harness({ bibleRows: [both], ownRows: [both], reports: [{ id: 'kb-both', reason: REASON }] });
        const offered = await client.demotionCandidates('reviewer-1');
        assert.deepEqual(offered.map((e) => e.id), ['kb-both']);
        assert.deepEqual(offered[0].reported_wrong, [REASON]);
    });

    test('an ineligible reported id is not offered and a log line names the id and why', async () => {
        const { client, logs } = harness({
            ownRows: [row('kb-inferred', { confidence: 'INFERRED' }), row('kb-super', { superseded_at: '2026-01-01T00:00:00Z' }), row('kb-dir', { type: 'user-directive' })],
            reports: [
                { id: 'kb-inferred', reason: REASON }, { id: 'kb-super', reason: REASON },
                { id: 'kb-dir', reason: REASON }, { id: 'kb-unknown', reason: REASON },
            ],
        });
        const offered = await client.demotionCandidates('reviewer-1');
        assert.deepEqual(offered, []);
        for (const id of ['kb-inferred', 'kb-super', 'kb-dir']) {
            assert.ok(logs.some((l) => l.includes(`reported-wrong entry ${id} not offered`) && /not a demotable entry/.test(l)), logs.join('\n'));
        }
        assert.ok(logs.some((l) => l.includes('reported-wrong entry kb-unknown not offered') && /not among/.test(l)), logs.join('\n'));
    });

    test('with kb_demotion_loop off the reported ids are logged and not offered', async () => {
        const { client, logs } = harness({
            ownRows: [row('kb-wrong-1')],
            reports: [{ id: 'kb-wrong-1', reason: REASON }],
            extra: { demotionLoop: 'off' },
        });
        assert.deepEqual(await client.demotionCandidates('reviewer-1'), []);
        assert.ok(logs.some((l) => l.includes('reported-wrong entry kb-wrong-1 not offered') && /kb_demotion_loop/.test(l)), logs.join('\n'));
    });

    test('a maintainer that cannot record a withdrawal offers nothing; the reported id is logged as not offered', async () => {
        const { client, logs } = harness({
            ownRows: [row('kb-wrong-1')],
            reports: [{ id: 'kb-wrong-1', reason: REASON }],
            extra: { listTools: async () => ({ tools: [] }) },
        });
        assert.deepEqual(await client.demotionCandidates('reviewer-1'), []);
        assert.ok(logs.some((l) => l.includes('reported-wrong entry kb-wrong-1 not offered')), logs.join('\n'));
    });

    test('with no reports the offer is unchanged and nothing is logged about reports', async () => {
        const { client, logs } = harness({ bibleRows: [row('kb-n', { source_files: [CHANGED_FILE] })] });
        const offered = await client.demotionCandidates('reviewer-1');
        assert.deepEqual(offered.map((e) => e.id), ['kb-n']);
        assert.equal(offered[0].reported_wrong, undefined);
        assert.ok(!logs.some((l) => l.includes('reported-wrong')));
    });

    test('the summary line lists offered, demoted, held and no-verdict ids', async () => {
        const { client, logs } = harness({
            bibleRows: [row('kb-a', { source_files: [CHANGED_FILE] }), row('kb-b', { source_files: [CHANGED_FILE] }), row('kb-c', { source_files: [CHANGED_FILE] })],
        });
        await client.demotionCandidates('reviewer-1');
        await client.apply('reviewer', 'reviewer-1', {
            kb_demotions: [{ id: 'kb-a', reason: 'src/changed.js:3 contradicts the claim at HEAD', evidence_files: [CHANGED_FILE] }],
            kb_holds: ['kb-b'],
        });
        assert.ok(logs.some((l) => l.endsWith('3 offered [kb-a, kb-b, kb-c], 1 demoted [kb-a], 1 held [kb-b], 1 with no verdict [kb-c]')), logs.join('\n'));
    });
});
