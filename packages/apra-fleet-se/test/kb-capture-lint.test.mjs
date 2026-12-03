import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { vetKbWork, KB_TRUNCATED_MARKER, KB_MAX_CAPTURE_TITLE, KB_MAX_CAPTURE_SUMMARY, KB_MAX_CAPTURE_CONTENT } from '../fleet-sprint/kb.mjs';

// Capture quality lint in vetKbWork: a refused capture names its rule and is
// never forwarded; a well-formed one is forwarded in the unchanged shape.

const good = (over = {}) => ({
    type: 'knowledge',
    title: 'Widget cache evicts on write',
    summary: 'The widget cache evicts the oldest entry whenever a write exceeds capacity.',
    content: 'Eviction runs inside the write path before the new entry is stored, so a read racing a write may miss a key that was present a moment earlier. Callers must tolerate that.',
    source_files: ['src/widget-cache.ts'],
    symbols: [],
    ...over,
});
const vet = (over) => vetKbWork('doer', { kb_captures: [good(over)] });
const refusedWith = (over, rule) => {
    const r = vet(over);
    assert.equal(r.captures.length, 0, `capture must not be forwarded (rule ${rule})`);
    assert.equal(r.refused.length, 1);
    assert.match(r.refused[0], new RegExp(`^doer: capture ".*" refused -- rule ${rule}:`));
};
const accepted = (over) => {
    const r = vet(over);
    assert.deepEqual(r.refused, []);
    assert.equal(r.captures.length, 1);
    return r.captures[0];
};

describe('vetKbWork capture lint', () => {
    test('a well-formed capture is forwarded with exactly the existing fields', () => {
        const c = accepted({ symbols: ['WidgetCache'], summary: 'WidgetCache evicts at src/widget-cache.ts:42 when over capacity.' });
        assert.deepEqual(Object.keys(c).sort(), ['content', 'source_files', 'summary', 'symbols', 'title', 'type']);
        assert.equal(c.title, 'Widget cache evicts on write');
    });

    test('typographic dashes, quotes, ellipsis and nbsp are folded to ASCII, not refused', () => {
        const c = accepted({
            title: 'Widget cache evicts \u2014 on write',
            summary: 'The cache evicts the oldest entry \u2013 whenever a write\u00a0exceeds \u201ccapacity\u201d\u2026',
            content: 'Eviction runs inside the write path \u2192 before the new entry is stored, so a read racing a write may miss a key it\u2019s seen. Callers must tolerate that.',
        });
        assert.equal(c.title, 'Widget cache evicts -- on write');
        assert.equal(c.summary, 'The cache evicts the oldest entry - whenever a write exceeds "capacity"...');
        assert.match(c.content, /write path -> before .* it's seen\./);
    });
    test('non-English letters are accepted as written', () => {
        const name = 'Gr\u00f6\u00dfe';
        const c = accepted({ symbols: [name], title: 'Bestellung \u30b5\u30a4\u30ba label', summary: `The ${name} field of the order holds the size label shown to buyers.` });
        assert.ok(c.summary.includes(name));
        assert.equal(c.title, 'Bestellung \u30b5\u30a4\u30ba label');
    });
    test('rule hidden-character: a bidi override is refused', () => refusedWith({ summary: 'The cache evicts the oldest \u202eentry whenever a write exceeds capacity.' }, 'hidden-character'));
    test('rule hidden-character: a zero-width space or a control character is refused', () => {
        refusedWith({ title: 'Widget\u200bcache evicts' }, 'hidden-character');
        refusedWith({ summary: 'The cache evicts the oldest entry\u0007 whenever a write exceeds capacity.' }, 'hidden-character');
    });
    test('rule length: title too short', () => refusedWith({ title: 'short' }, 'length'));
    test('rule length: summary too short', () => refusedWith({ summary: 'too short' }, 'length'));
    test('over-long title, summary and content are cut with a marker, not refused', () => {
        const c = accepted({ title: 'T'.repeat(200), summary: 'The cache evicts entries. '.repeat(30), content: 'Eviction detail number. '.repeat(120) });
        for (const [field, max] of [['title', KB_MAX_CAPTURE_TITLE], ['summary', KB_MAX_CAPTURE_SUMMARY], ['content', KB_MAX_CAPTURE_CONTENT]]) {
            assert.ok(c[field].length <= max, `${field} within ${max}`);
            assert.ok(c[field].endsWith(KB_TRUNCATED_MARKER), `${field} ends with the marker`);
        }
    });
    test('text past the cap is still linted (a secret beyond the cut is refused)', () => {
        const tok = 'ghp_' + 'A1b2'.repeat(6);
        refusedWith({ content: `${'Eviction detail number. '.repeat(90)} The rejected header carried ${tok} upstream.` }, 'secret');
    });
    test('role schema minimums (8/20/40) are not refused for length', () => {
        accepted({ title: 'abcdefgh', summary: 'twenty chars exactly', content: 'x'.repeat(10) + ' unique extra detail not in summary text.' });
    });

    test('rule placeholder', () => {
        const tok = ['{{', 'secret', '.', 'API_KEY', '}}'].join('');
        refusedWith({ content: `Pass the credential as ${tok} when launching the loader process every time.` }, 'placeholder');
    });
    test('placeholder syntax inside backticks or a fence is documentation, not a token', () => {
        const tok = ['{{', ' item', '.', 'title ', '}}'].join('');
        accepted({ content: `A list row renders \`${tok}\` from the bound record, so a missing title shows empty text.` });
        accepted({ content: `A list row renders the bound record:\n\`\`\`\n<li>${tok}</li>\n\`\`\`\nso a missing title shows empty text.` });
        accepted({ content: `A list row renders the bound record:\n~~~\n<li>${tok}</li>\n~~~\nso a missing title shows empty text.` });
    });
    test('rule secret', () => {
        const tok = 'ghp_' + 'A1b2'.repeat(6);
        refusedWith({ content: `The failing request carried the header token ${tok} which was then rejected upstream.` }, 'secret');
    });

    test('rule first-person', () => refusedWith({ summary: 'We found that the cache evicts the oldest entry on every write.' }, 'first-person'));
    test('rule first-person: the pronoun I', () => refusedWith({ summary: 'I noticed the cache evicts the oldest entry on every write.' }, 'first-person'));
    test('first-person words inside quotes or paths are not narrative', () => {
        accepted({ summary: 'The error message "we could not open the file" appears when the path C:\\Users\\me is bad.' });
    });

    test('single-quoted text is quoted speech; apostrophes are not quotes', () => {
        accepted({ summary: "The prompt 'Let me know' appears when the session's token expired." });
        accepted({ summary: "The resolver comment 'resolve from my own row' describes the row lookup order." });
        refusedWith({ summary: "We saw the session's token expire before the cache could refresh it." }, 'first-person');
    });
    test('numerals, flag values and tilde-fenced code are not the pronoun', () => {
        accepted({ summary: 'Appendix I lists the cache limits; Option I keeps the default eviction order.' });
        accepted({ summary: 'Run the tracker with --assign-to me to claim the task for the caller.' });
        accepted({ content: 'The setup writes the config:\n~~~\nwe write my config here\n~~~\nso a later read always finds the eviction settings.' });
    });

    test('rule line-number-only', () => refusedWith({ summary: 'The cache evicts the oldest entry; see widget-cache.ts:130 for details.' }, 'line-number-only'));
    test('line N with no source file, and product versions, are not line references', () => {
        accepted({ summary: 'The importer skips line 1 of the CSV because it holds the header row.' });
        accepted({ summary: 'Line 3 of the config sets the eviction limit for the widget cache.' });
        accepted({ summary: 'The image pins Node.js:18 because the cache client needs that runtime.' });
    });
    test('a bare line N, or line N of a source file, is still a line reference', () => {
        refusedWith({ summary: 'The cache evicts the oldest entry; see line 130 of kb.mjs for details.' }, 'line-number-only');
        refusedWith({ summary: 'The cache evicts the oldest entry; see widget-cache.ts line 42 for details.' }, 'line-number-only');
        refusedWith({ summary: 'The cache evicts the oldest entry; see line 42 for the details.' }, 'line-number-only');
        refusedWith({ summary: 'The cache evicts the oldest entry; see App.js:12 for the details.' }, 'line-number-only');
    });
    test('line reference is allowed when a symbol is named', () => {
        accepted({ symbols: ['WidgetCache'], summary: 'WidgetCache evicts the oldest entry; see src/widget-cache.ts:130 for the path.' });
    });

    test('rule content-repeats-summary', () => {
        const s = 'The widget cache evicts the oldest entry whenever a write exceeds capacity.';
        refusedWith({ summary: s, content: s }, 'content-repeats-summary');
    });

    test('a refused capture does not sink its good sibling', () => {
        const r = vetKbWork('doer', { kb_captures: [good({ summary: 'We found that the cache evicts the oldest entry on every write.' }), good({ title: 'Second good capture here' })] });
        assert.equal(r.captures.length, 1);
        assert.equal(r.captures[0].title, 'Second good capture here');
        assert.equal(r.refused.length, 1);
    });

    test('no trigger / recall_cues / error_signatures is required or forwarded', () => {
        const c = accepted({ trigger: 'env-quirk', recall_cues: ['x'], error_signatures: ['y'] });
        for (const k of ['trigger', 'recall_cues', 'error_signatures']) assert.equal(k in c, false);
    });
});

describe('first-person rule is case-sensitive (country name US)', () => {
    test('all-caps US, ME and WE are names, not narrative', () => {
        accepted({ summary: 'Do it in the US region because the default endpoint is not available there.' });
        accepted({ summary: 'The state abbreviation ME and the code WE both appear in the locale table.' });
    });
    test('lowercase and Title-case us/we/our/my/me narrative is still refused', () => {
        for (const w of ['us', 'Us', 'we', 'We', 'our', 'Our', 'my', 'My', 'me', 'Me']) {
            refusedWith({ summary: `The failure showed ${w} that the cache evicts the oldest entry on every write.` }, 'first-person');
        }
    });
});

describe('line-number rule treats ccTLD host:port as a host (6agk.1.6)', () => {
    test('hosts under ccTLDs that are also extensions are accepted', () => {
        accepted({ summary: 'Connect to api.example.pl:443 fails behind proxy' });
        accepted({ summary: 'Mirror mirror.example.sh:22 rejects keys when offered' });
        accepted({ summary: 'Connect to api.example.pl:8443 fails behind the corporate proxy' });
        accepted({ summary: 'Connect to api.example.pl:9000 fails behind the corporate proxy' });
        accepted({ summary: 'registry.npmjs.org:443 is unreachable behind the corporate proxy' });
    });
    test('a bare file or path reference with no symbol is still refused', () => {
        refusedWith({ summary: 'The cache evicts the oldest entry; see kb.mjs:130 for details.' }, 'line-number-only');
        refusedWith({ summary: 'The cache evicts the oldest entry; see src/a.ts:42 for details.' }, 'line-number-only');
        refusedWith({ summary: 'The cache evicts the oldest entry; see src/tool.py:42 for details.' }, 'line-number-only');
        refusedWith({ summary: 'The cache evicts the oldest entry; see notes.md:7 for details.' }, 'line-number-only');
        refusedWith({ summary: 'The cache evicts the oldest entry; see a.py:23 for details.' }, 'line-number-only');
    });
    test('known false negative: a one-label ccTLD-extension file on a well-known port reads as a host', () => {
        // a.py:22 and example.py:22 (a host under the .py ccTLD) have the same shape.
        accepted({ summary: 'The cache evicts the oldest entry; see a.py:22 for details.' });
        accepted({ summary: 'The cache evicts the oldest entry; see x.sh:443 for details.' });
        accepted({ summary: 'Connect to example.pl:443 fails behind the corporate proxy' });
    });
});

