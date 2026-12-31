import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKbWorkClient } from '../fleet-sprint/runner.js';
import { selfMaintainer } from './helpers/kb-maintainer-fakes.mjs';

// The KB read tools default to CONFIRMED undisputed entries only. Every caller
// that needs non-CONFIRMED entries must therefore pass an explicit confidence
// list. The three prompt files are read verbatim (they ARE the caller: an LLM
// follows them), and the engine's promotion listing is exercised through an
// injected fake memberCall that captures the kb_query args.

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(here, '..', rel), 'utf8');

const EXPLICIT_ALL = 'confidence: ["CONFIRMED", "INFERRED", "UNVERIFIED"]';

describe('callers needing non-CONFIRMED KB entries pass an explicit confidence list', () => {
    test('agents/kb-reconciler.md passes an explicit tier list on kb_query/kb_list lookups', () => {
        const md = read('apra-pm/agents/kb-reconciler.md');
        assert.ok(md.includes(EXPLICIT_ALL), 'kb-reconciler.md must show an explicit confidence list');
        assert.match(md, /kb_list\(\{ confidence: \[/);
        assert.match(md, /flagged_only` is exempt/);
    });

    test('kb-reconciler.md: every non-flagged_only kb_query example passes an explicit limit and tier list', () => {
        // A member session's kb_query without an explicit limit returns slim
        // summary rows and no L2 content, so a prompt example that expects the
        // entry content must pass limit. flagged_only is exempt from the filter.
        const md = read('apra-pm/agents/kb-reconciler.md');
        const calls = [...md.matchAll(/kb_query\(\{([^}]*)\}\)/g)].map((m) => m[1]);
        const direct = calls.filter((body) => !/\bflagged_only\s*:\s*true\b/.test(body));
        assert.ok(direct.length > 0, 'kb-reconciler.md must show at least one direct kb_query example');
        for (const body of direct) {
            assert.match(body, /\blimit\s*:\s*\d+/, `direct kb_query example must pass an explicit limit: ${body}`);
            assert.match(body, /\bconfidence\s*:\s*\[/, `direct kb_query example must pass a tier list: ${body}`);
        }
    });

    test('kb-reconciler.md does not claim kb_list returns full entry content', () => {
        // Normalise whitespace so a sentence wrapped across lines is still one sentence.
        const text = read('apra-pm/agents/kb-reconciler.md').replace(/\s+/g, ' ');
        const sentences = text.split(/(?<=[.:;])\s/);
        const offending = sentences.filter((s) => /kb_list/.test(s) && /full content/i.test(s));
        assert.deepEqual(offending, [], 'no sentence may say kb_list yields full content');
    });

    test('skills/pm/kb-review.md passes an explicit tier list for non-flagged lookups', () => {
        const md = read('apra-pm/skills/pm/kb-review.md');
        assert.ok(md.includes(EXPLICIT_ALL), 'kb-review.md must show an explicit confidence list');
        assert.match(md, /flagged_only` is exempt/);
    });

    test('skills/pm/kb-reconcile.md passes an explicit tier list on pair lookups', () => {
        const md = read('apra-pm/skills/pm/kb-reconcile.md');
        assert.ok(md.includes(EXPLICIT_ALL), 'kb-reconcile.md must show an explicit confidence list');
        assert.match(md, /flagged_only: true \}\)` is exempt/);
    });

    test('kb.mjs promotion-candidate read passes confidence as an array including INFERRED', async () => {
        const calls = [];
        const memberCall = async (member, name, args) => {
            calls.push({ name, args, member });
            return { content: [{ type: 'text', text: JSON.stringify({ l1_results: [] }) }] };
        };
        const reviewer = { id: 'id-reviewer', name: 'reviewer', type: 'local' };
        const client = createKbWorkClient({ memberCall, maintainers: selfMaintainer(reviewer), log: () => {} });
        await client.promotionCandidates(reviewer);

        const queryCall = calls.find((c) => c.name === 'kb_query');
        assert.ok(queryCall, 'kb_query was never called');
        assert.ok(Array.isArray(queryCall.args.confidence), 'confidence must be an explicit array');
        assert.ok(queryCall.args.confidence.includes('INFERRED'), 'must include the tier it promotes');
        assert.ok(!queryCall.args.confidence.includes('CONFIRMED') || queryCall.args.confidence.length > 1);
    });
});
