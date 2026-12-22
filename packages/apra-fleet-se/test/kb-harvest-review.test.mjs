import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    createKbWorkClient, kbHarvestReviewBlock, rotateForHarvest, splitHarvestBudget, vetKbWork, KB_HARVEST_REVIEW_LIMIT,
} from '../fleet-sprint/kb.mjs';
import { harvesterReport } from '../fleet-sprint/contracts.mjs';
import { buildHarvesterPrompt } from '../fleet-sprint/prompts.mjs';
import { buildKbChangesSection } from '../fleet-sprint/pr-body.mjs';
import { selfMaintainer, currentServerKbWork } from './helpers/kb-maintainer-fakes.mjs';
import { runDevelopLoopScenario, withScenarioMarkers } from './helpers/mock-sprint-harness.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { TEST_CONCURRENCY } from './helpers/test-concurrency.mjs';
import { memberUuid, createFakeFleet, buildCallTool, buildOnCommand } from './helpers/kb-bible-fake-fleet.mjs';

// =============================================================================
// The harvest review: the harvester corrects knowledge entries the way it
// corrects the docs. The engine offers a bounded set, the harvester proposes
// in its report, and apply() records only what was offered: a promotion as a
// kb_promote on the maintainer, a discard as a kb_invalidate, a demotion as a
// merge-carried withdrawal. With no open offer the harvester judges nothing.
// =============================================================================

const MAINT = { id: 'id-maint', name: 'maint', type: 'local' };
const REPO = 'example.com/org/repo';
const REASON = 'compared the claim with the code on the sprint branch';
const FILE = 'src/thing.js';
const START = Date.parse('2026-01-10T00:00:00.000Z');

const row = (id, extra = {}) => ({ id, type: 'knowledge', title: `title ${id}`, summary: `summary ${id}`, source_files: [FILE], ...extra });
const inferred = (id, extra = {}) => row(id, { confidence: 'INFERRED', created_at: '2026-01-10T01:00:00.000Z', ...extra });
const confirmed = (id, extra = {}) => row(id, { confidence: 'CONFIRMED', ...extra });

function harness({ unconfirmed = [], bible = [], listError, extra = {} } = {}) {
    const events = [];
    const logs = [];
    const memberCall = async (member, tool, args) => {
        events.push({ tool, args });
        if (tool === 'kb_list') {
            if (listError) throw new Error(listError);
            return { results: bible, total: bible.length };
        }
        if (tool === 'kb_query') {
            if (Array.isArray(args.files)) return { l1_results: bible };
            if (args.own_scope) return { l1_results: [] };
            return { l1_results: unconfirmed };
        }
        if (tool === 'kb_promote') return { id: args.id, previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED' };
        if (tool === 'kb_invalidate') return { discarded: args.ids, not_found: [], already_discarded: [] };
        if (tool === 'kb_bible_commit') {
            return { merged: args.ids || [], demoted: [], withdrawn: (args.withdrawals || []).map((w) => w.id), restored: args.restore_ids || [], skipped: [], entry_count: 1, committed: true };
        }
        return {};
    };
    const client = currentServerKbWork(createKbWorkClient, {
        memberCall,
        maintainers: selfMaintainer(MAINT, ['maint', 'harv']),
        gPull: async () => {},
        gPush: async () => {},
        bibleBase: async () => ({ baseBranch: 'main', baseCommit: 'a'.repeat(40) }),
        bibleUnpushed: async () => ({ unpushed: false }),
        sprintChangedFiles: async () => [FILE],
        currentFileHashes: async () => ({}),
        sprintStartMs: () => START,
        log: (m) => logs.push(m),
        ...extra,
    });
    const calls = (tool) => events.filter((e) => e.tool === tool);
    return { client, events, logs, calls };
}

const ids = (list) => list.map((e) => e.id);

describe('harvestCandidates(): what the harvester is offered', () => {
    test('unconfirmed captures of this sprint come first, then older ones; CONFIRMED entries come from the whole bible', async () => {
        const h = harness({
            unconfirmed: [inferred('old-1', { created_at: '2025-12-01T00:00:00.000Z' }), inferred('new-1'), inferred('old-2', { created_at: '2025-11-01T00:00:00.000Z' })],
            bible: [confirmed('c-1', { source_files: ['src/never-touched.js'] }), confirmed('c-2')],
        });
        const out = await h.client.harvestCandidates('harv');
        assert.equal(out.promotions[0].id, 'new-1');
        assert.deepEqual(ids(out.promotions).sort(), ['new-1', 'old-1', 'old-2']);
        assert.deepEqual(ids(out.demotions).sort(), ['c-1', 'c-2'], 'an entry whose files the sprint never touched is offered too');
        assert.deepEqual(h.calls('kb_list').map((c) => c.args), [{ confidence: ['CONFIRMED'], limit: 500 }]);
    });

    test('the offer is capped, and neither kind starves the other', async () => {
        const many = (n, f, p) => Array.from({ length: n }, (_, i) => f(`${p}-${i}`));
        const h = harness({ unconfirmed: many(60, inferred, 'u'), bible: many(60, confirmed, 'c') });
        const out = await h.client.harvestCandidates('harv');
        assert.equal(out.promotions.length + out.demotions.length, KB_HARVEST_REVIEW_LIMIT);
        assert.equal(out.promotions.length, KB_HARVEST_REVIEW_LIMIT / 2);
        assert.deepEqual(splitHarvestBudget(3, 60, 20), { promotions: 3, demotions: 17 });
        assert.deepEqual(splitHarvestBudget(60, 2, 20), { promotions: 18, demotions: 2 });
        assert.deepEqual(splitHarvestBudget(0, 0, 20), { promotions: 0, demotions: 0 });
    });

    test('the rotation is stable for one sprint and differs between sprints', () => {
        const rows = Array.from({ length: 40 }, (_, i) => confirmed(`c-${i}`));
        assert.deepEqual(ids(rotateForHarvest(rows, 1)), ids(rotateForHarvest([...rows].reverse(), 1)));
        assert.notDeepEqual(ids(rotateForHarvest(rows, 1)).slice(0, 10), ids(rotateForHarvest(rows, 2)).slice(0, 10));
        const seen = new Set();
        for (let s = 0; s < 60; s += 1) for (const id of ids(rotateForHarvest(rows, s)).slice(0, 10)) seen.add(id);
        assert.equal(seen.size, rows.length, 'every entry comes up over time');
    });

    test('entries the final review already judged, or that this sprint confirmed, are not offered again', async () => {
        const h = harness({ unconfirmed: [inferred('p-1')], bible: [confirmed('judged'), confirmed('p-1'), confirmed('fresh', { source_files: ['src/other.js'] })] });
        await h.client.promotionCandidates('harv');
        await h.client.demotionCandidates('harv');
        await h.client.apply('reviewer', 'harv', {
            kb_promotions: [{ id: 'p-1', reason: REASON }],
            kb_holds: ['judged'],
        });
        const out = await h.client.harvestCandidates('harv');
        assert.deepEqual(ids(out.demotions), ['fresh']);
    });

    test('superseded, stale-tier and user-directive rows are never offered for demotion', async () => {
        const h = harness({ bible: [confirmed('d', { type: 'user-directive' }), confirmed('s', { superseded_at: '2026-01-01T00:00:00.000Z' }), row('i', { confidence: 'INFERRED' }), confirmed('ok')] });
        assert.deepEqual(ids((await h.client.harvestCandidates('harv')).demotions), ['ok']);
    });

    test("nothing is offered or read when the switch is 'off', after a FAIL verdict, or after an abort", async () => {
        for (const arrange of [
            () => harness({ unconfirmed: [inferred('u')], bible: [confirmed('c')], extra: { demotionLoop: 'off' } }),
            () => { const h = harness({ unconfirmed: [inferred('u')], bible: [confirmed('c')] }); h.client.seal('final review verdict FAIL', { confirmationsOnly: true }); return h; },
            () => { const h = harness({ unconfirmed: [inferred('u')], bible: [confirmed('c')] }); h.client.seal('sprint aborted'); return h; },
        ]) {
            const h = arrange();
            assert.deepEqual(await h.client.harvestCandidates('harv'), { promotions: [], demotions: [] });
            assert.deepEqual(h.events, []);
            assert.ok(h.logs.some((l) => l.includes('offering the harvester no entries')), JSON.stringify(h.logs));
            const out = await h.client.apply('harvester', 'harv', { kb_demotions: [{ id: 'c', reason: REASON, evidence_files: [FILE] }] });
            assert.equal(out.demoted, 0);
            assert.deepEqual(h.client.pendingWithdrawals(), []);
        }
    });

    test('a maintainer whose KB cannot list entries still offers the unconfirmed half', async () => {
        const h = harness({ unconfirmed: [inferred('u')], listError: 'E-KB-HTTP-UNSUPPORTED: no list route' });
        const out = await h.client.harvestCandidates('harv');
        assert.deepEqual(ids(out.promotions), ['u']);
        assert.deepEqual(out.demotions, []);
        assert.ok(h.logs.some((l) => l.includes('could not list CONFIRMED entries')), JSON.stringify(h.logs));
    });
});

describe('apply(): the harvester judges only what it was offered', () => {
    test('an offered promotion, discard and demotion are all recorded, in one bible commit', async () => {
        const h = harness({ unconfirmed: [inferred('good'), inferred('bad')], bible: [confirmed('false-now')] });
        await h.client.harvestCandidates('harv');
        const out = await h.client.apply('harvester', 'harv', {
            status: 'OK', notes: 'done',
            kb_promotions: [{ id: 'good', reason: REASON }],
            kb_discards: [{ id: 'bad', reason: REASON }],
            kb_demotions: [{ id: 'false-now', reason: REASON, evidence_files: [FILE] }],
        });
        assert.deepEqual([out.promoted, out.discarded, out.demoted, out.refused], [1, 1, 1, 0]);
        await h.client.commitRound('harvest');
        assert.deepEqual(h.calls('kb_promote').map((c) => c.args.id), ['good']);
        assert.deepEqual(h.calls('kb_invalidate').flatMap((c) => c.args.ids), ['bad']);
        assert.equal(h.calls('kb_demote').length, 0, 'a demotion is a merge-carried withdrawal, never a kb_demote');
        const commit = h.calls('kb_bible_commit')[0].args;
        assert.deepEqual(commit.ids, ['good']);
        assert.deepEqual(commit.withdrawals, [{ id: 'false-now', note: REASON, evidence_files: [FILE] }]);
        const section = buildKbChangesSection(await h.client.kbChangesOnMerge());
        assert.match(JSON.stringify(section), /title false-now/, 'the PR body names the entry that merging withdraws');
    });

    test('ids that were not offered are refused, whichever list they are in', async () => {
        const h = harness({ unconfirmed: [inferred('u')], bible: [confirmed('c')] });
        await h.client.harvestCandidates('harv');
        const out = await h.client.apply('harvester', 'harv', {
            kb_promotions: [{ id: 'made-up', reason: REASON }, { id: 'c', reason: REASON }],
            kb_discards: [{ id: 'made-up-2', reason: REASON }],
            kb_demotions: [{ id: 'u', reason: REASON, evidence_files: [FILE] }],
        });
        assert.deepEqual([out.promoted, out.discarded, out.demoted, out.refused], [0, 0, 0, 4]);
        assert.deepEqual(h.client.pendingWithdrawals(), []);
        assert.equal(h.calls('kb_promote').length + h.calls('kb_invalidate').length, 0);
    });

    test('a short reason, or a demotion without evidence_files, is refused', async () => {
        const h = harness({ unconfirmed: [inferred('u')], bible: [confirmed('c')] });
        await h.client.harvestCandidates('harv');
        const out = await h.client.apply('harvester', 'harv', {
            kb_promotions: [{ id: 'u', reason: 'ok' }],
            kb_demotions: [{ id: 'c', reason: REASON }],
        });
        assert.deepEqual([out.promoted, out.demoted, out.refused], [0, 0, 2]);
    });

    test('the offer is used once, and without one the harvester judges nothing', async () => {
        const h = harness({ unconfirmed: [inferred('u')], bible: [confirmed('c')] });
        const judge = { kb_promotions: [{ id: 'u', reason: REASON }], kb_demotions: [{ id: 'c', reason: REASON, evidence_files: [FILE] }] };
        const before = await h.client.apply('harvester', 'harv', judge);
        assert.deepEqual([before.promoted, before.demoted], [0, 0]);
        await h.client.harvestCandidates('harv');
        await h.client.apply('harvester', 'harv', { status: 'OK', notes: 'judged nothing' });
        const after = await h.client.apply('harvester', 'harv', judge);
        assert.deepEqual([after.promoted, after.demoted], [0, 0]);
    });

    test('an open harvest offer lets no other role judge', async () => {
        const h = harness({ unconfirmed: [inferred('u')], bible: [confirmed('c')] });
        await h.client.harvestCandidates('harv');
        const out = await h.client.apply('doer', 'harv', { kb_promotions: [{ id: 'u', reason: REASON }] });
        assert.equal(out.promoted, 0);
        assert.deepEqual(vetKbWork('harvester', { kb_promotions: [{ id: 'u', reason: REASON }] }).promotions, []);
    });
});

describe('the harvest prompt and output contract', () => {
    test('the block lists both kinds, asks for a full read with a limit, and is absent when nothing is offered', () => {
        const text = kbHarvestReviewBlock({ promotions: [inferred('u-1')], demotions: [confirmed('c-1')] }).join('\n');
        assert.match(text, /^KB REVIEW/);
        assert.match(text, /"unconfirmed"[\s\S]*"u-1"[\s\S]*"confirmed"[\s\S]*"c-1"/);
        assert.match(text, /`limit: 5`/);
        assert.match(text, /`confidence: \["INFERRED", "UNVERIFIED"\]` and once with `confidence: \["CONFIRMED"\]`/);
        assert.match(text, /disagrees with a listed one, check the code/);
        assert.match(text, /leave out the rest/);
        assert.deepEqual(kbHarvestReviewBlock({ promotions: [], demotions: [] }), []);
        assert.deepEqual(kbHarvestReviewBlock(undefined), []);
        const base = { branch: 'b', baseBranch: 'main', targetIssues: ['x-1'], analysisArtifactFile: 'docs/a.md', analysisText: 'text' };
        assert.ok(!buildHarvesterPrompt(base).includes('KB REVIEW'));
        assert.ok(buildHarvesterPrompt({ ...base, kbReview: { demotions: [confirmed('c-1')] } }).includes('"c-1"'));
    });

    test('an entry awaiting re-verification gets its own block', () => {
        const text = kbHarvestReviewBlock({ promotions: [confirmed('r-1', { reverify: true, changed_files: [{ path: FILE, reason: 'changed' }] })] }).join('\n');
        assert.match(text, /re-verification candidates[\s\S]*"r-1"/);
        assert.ok(!text.includes('"unconfirmed"'));
    });

    test('the harvester report declares the three optional fields', () => {
        for (const f of ['kb_promotions', 'kb_discards', 'kb_demotions']) assert.ok(harvesterReport.properties[f], f);
        assert.deepEqual(harvesterReport.required, ['status', 'notes']);
    });
});

describe('mock sprint: the harvester corrects the knowledge bank', () => {
    const URL_ = 'https://github.com/mock-org/mock-repo.git';
    const LEFT = 'eeee7777-kb-left-unjudged';
    const STALE = 'aaaa1111-kb-base-claim-now-false';

    async function run(label, { verdict = 'PASS' } = {}) {
        const fleet = createFakeFleet();
        fleet.published.set(FILE, 1);
        fleet.published.set('src/other.js', 1);
        fleet.bible.entries.set(STALE, { 'src/other.js': 1 });
        fleet.baseEntries.set(STALE, { 'src/other.js': 1 });
        fleet.seedEntry('maint', { id: STALE, type: 'knowledge', confidence: 'CONFIRMED', title: 'Old claim', summary: 'A claim the code no longer supports.', source_files: ['src/other.js'], basis: { 'src/other.js': 1 }, created_at: '2025-01-01T00:00:00.000Z' });
        let doerCalls = 0;
        let harvestPrompt = '';
        const doerHandler = async ({ opts, tempDir, runCmd }) => {
            doerCalls += 1;
            if (doerCalls === 1) fleet.seedEntry('maint', { id: LEFT, type: 'knowledge', title: 'Left unjudged', summary: 'A capture no reviewer judged.', source_files: [FILE], created_at: new Date().toISOString() });
            const beadIds = (opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
            for (const id of beadIds) await runCmd(`bd close ${id}`, tempDir);
            return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: beadIds, notes: 'done' }) }] };
        };
        const harvesterHandler = async ({ opts }) => {
            harvestPrompt = opts.prompt;
            return { content: [{ text: JSON.stringify({
                status: 'OK', notes: 'Harvested.',
                kb_promotions: [{ id: LEFT, reason: REASON }],
                kb_demotions: [{ id: STALE, reason: REASON, evidence_files: ['src/other.js'] }],
            }) }] };
        };
        const r = await runDevelopLoopScenario(label, {
            members: ['maint', 'dev'],
            roleMap: { doer: ['dev'], reviewer: ['dev'] },
            beadsIdentity: { maint: { repoRemote: URL_ }, dev: { repoRemote: URL_ } },
            taskSpecs: [{ title: `Task: kb harvest review ${label}` }],
            doerHandler,
            reviewerHandler: async () => ({ content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }] }),
            finalReviewHandler: async () => ({ content: [{ text: JSON.stringify({ verdict, notes: 'Reviewed.' }) }] }),
            harvesterHandler,
            maxCycles: 1,
            callToolFactory: (executeCommand) => buildCallTool(fleet, executeCommand),
            onCommand: buildOnCommand(fleet, { changedFiles: [FILE] }),
        });
        return { r, fleet, prompt: () => harvestPrompt };
    }
    const kbLog = (r) => r.logs.filter((l) => l.includes('[kb-work]')).join('\n');

    test('PASS: an unjudged capture is confirmed and an untouched false claim is withdrawn on the branch', { timeout: scaledTimeout(240000, { concurrency: TEST_CONCURRENCY }) }, async () => {
        await withScenarioMarkers('kb harvest review pass', async () => {
            const { r, fleet, prompt } = await run('harvestreviewpass');
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);
            assert.ok(prompt().includes('KB REVIEW --') && prompt().includes(LEFT) && prompt().includes(STALE), kbLog(r));
            const last = fleet.bibleCommits[fleet.bibleCommits.length - 1];
            assert.ok(last.merged.includes(LEFT), `${JSON.stringify(fleet.bibleCommits)}\n${kbLog(r)}`);
            assert.ok(last.withdrawn.includes(STALE), JSON.stringify(fleet.bibleCommits));
            assert.ok(fleet.bible.tombstones.has(STALE));
            const kept = fleet.kbOf(memberUuid('maint')).find((e) => e.id === STALE);
            assert.equal(kept.confidence, 'CONFIRMED', 'the maintainer\'s own entry only changes when the branch merges');
        });
    });

    test('FAIL: the harvester is offered nothing and what it returns anyway is refused', { timeout: scaledTimeout(240000, { concurrency: TEST_CONCURRENCY }) }, async () => {
        await withScenarioMarkers('kb harvest review fail', async () => {
            const { r, fleet, prompt } = await run('harvestreviewfail', { verdict: 'FAIL' });
            assert.ok(prompt() && !prompt().includes('KB REVIEW --') && !prompt().includes(STALE), 'the harvester ran without a review block');
            assert.deepEqual(fleet.bibleCommits, [], kbLog(r));
            assert.ok(fleet.bible.entries.has(STALE));
        });
    });
});
