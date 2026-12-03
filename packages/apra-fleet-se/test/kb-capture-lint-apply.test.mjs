import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createKbWorkClient } from '../fleet-sprint/kb.mjs';
import { buildKbChangesSection } from '../fleet-sprint/pr-body.mjs';
import { fakeMaintainerSelector } from './helpers/kb-maintainer-fakes.mjs';

// =============================================================================
// The capture lint through the engine's real KB apply path (createKbWorkClient
// .apply): a role result mixing one good capture with lint-failing ones reaches
// the fake fleet's kb_capture only for the good one, each refusal is logged with
// its rule name, and a refused sibling never costs the good capture its report.
// =============================================================================

const REPO = 'github.com/org/repo-a';
const MAINT = Object.freeze({ id: 'id-maint-a', name: 'maint-a', type: 'remote' });

const base = (over) => ({
    type: 'knowledge',
    title: 'Widget cache keyed per tenant',
    summary: 'WidgetCache.get keys every entry by tenant id, so tenants never share a hit.',
    content: 'src/widget-cache.ts builds its key from the tenant and the entry id; a cross-tenant read always misses, which keeps tenants isolated from one another.',
    source_files: ['src/widget-cache.ts'],
    ...over,
});
const placeholder = ['{{', 'secret', '.', 'TOKEN', '}}'].join('');

function harness() {
    const calls = [];
    const logs = [];
    const client = createKbWorkClient({
        maintainers: fakeMaintainerSelector({
            repoOf: { 'doer-a': REPO, 'maint-a': REPO },
            maintainerOf: { [REPO]: MAINT },
        }),
        memberCall: async (member, tool, args) => {
            if (tool === 'kb_capture') calls.push(args);
            return {};
        },
        gPull: async () => {},
        log: (m) => logs.push(m),
    });
    return { client, calls, logs };
}

describe('capture lint through the engine apply path', () => {
    test('only the good capture reaches kb_capture; each refusal is logged with its rule', async () => {
        const h = harness();
        const out = await h.client.apply('doer', 'doer-a', {
            kb_captures: [
                base({ title: 'Bad first person capture', summary: 'We found that the widget cache keys every entry by tenant id.' }),
                base({ title: 'Good capture survives siblings' }),
                base({ title: 'Bad line reference capture', summary: 'The widget cache keys by tenant id; see widget-cache.ts:130 for the code.' }),
                base({ title: 'Bad bidi override capture', summary: 'The widget cache keys every entry by tenant id \u202e so tenants never share a hit.' }),
                base({ title: 'Bad placeholder capture', content: `Launch the loader with ${placeholder} exported so the widget cache can authenticate every request.` }),
            ],
        });
        assert.equal(out.captured, 1);
        assert.equal(out.refused, 4);
        assert.deepEqual(h.calls.map((c) => c.title), ['Good capture survives siblings']);
        for (const [title, rule] of [['Bad first person capture', 'first-person'], ['Bad line reference capture', 'line-number-only'],
            ['Bad bidi override capture', 'hidden-character'], ['Bad placeholder capture', 'placeholder']]) {
            assert.ok(h.logs.some((l) => l.includes(`refused -- doer: capture "${title}" refused -- rule ${rule}:`)), `${rule}: ${JSON.stringify(h.logs)}`);
        }
    });

    test('a country name and a ccTLD host:port do not cause a refusal', async () => {
        const h = harness();
        const out = await h.client.apply('doer', 'doer-a', {
            kb_captures: [
                base({ title: 'Region quirk for the US', summary: 'Do it in the US region because the default endpoint is not offered there.' }),
                base({ title: 'Proxy host quirk on pl domain', summary: 'Connect to api.example.pl:443 fails behind the corporate proxy.' }),
            ],
        });
        assert.equal(out.captured, 2);
        assert.equal(out.refused, 0);
        assert.deepEqual(h.calls.map((c) => c.title), ['Region quirk for the US', 'Proxy host quirk on pl domain']);
    });

    test('the PR body KB section carries a WARN line with the refused captures by rule', async () => {
        const h = harness();
        assert.equal(h.client.kbChangesReport(), null, 'no refusal, no report');
        for (const n of [1, 2]) {
            await h.client.apply('doer', 'doer-a', {
                kb_captures: [
                    base({ title: `First person capture ${n}`, summary: 'We found that the widget cache keys every entry by tenant id.' }),
                    base({ title: `Line reference capture ${n}`, summary: 'The widget cache keys by tenant id; see widget-cache.ts:130 for the code.' }),
                ].slice(0, n === 1 ? 2 : 1),
            });
        }
        const report = h.client.kbChangesReport();
        assert.deepEqual(report.captureRefusals, { 'first-person': 2, 'line-number-only': 1 });
        const section = buildKbChangesSection(report);
        assert.equal(section.text, 'WARN: 3 KB capture(s) refused by the capture lint (first-person 2, line-number-only 1; run log).');
        assert.equal(section.fit(section.text, 120), section.text, 'the WARN line is kept under budget pressure');
    });
});
