import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { vetKbWork, KB_TRUNCATED_MARKER, KB_MAX_CAPTURE_TITLE, KB_MAX_CAPTURE_SUMMARY, KB_MAX_CAPTURE_CONTENT, KB_FIRST_PERSON_RE } from '../fleet-sprint/kb.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';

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
    test('rule hidden-character: a control character, an isolate or an invisible operator is refused', () => {
        refusedWith({ summary: 'The cache evicts the oldest entry\u0007 whenever a write exceeds capacity.' }, 'hidden-character');
        refusedWith({ summary: 'The cache evicts the oldest \u2066entry\u2069 whenever a write exceeds capacity.' }, 'hidden-character');
        refusedWith({ summary: 'The cache evicts the oldest entry\u2061 whenever a write exceeds capacity.' }, 'hidden-character');
        refusedWith({ summary: 'The cache evicts the oldest entry\u0085 whenever a write exceeds capacity.' }, 'hidden-character');
    });
    test('routine invisible characters (RLM, LRM, ALM, ZWSP, soft hyphen, U+180E, BOM) are removed, not refused', () => {
        const c = accepted({
            title: 'Widget\u200bcache evicts',
            summary: 'The multi\u00adtenant cache keys by tenant\u200f id\u200e and\u061c region\u180e always.',
            content: '\ufeffEviction runs inside the write path before the new entry is stored, so a read racing a write may miss a key.',
        });
        assert.equal(c.title, 'Widgetcache evicts');
        assert.equal(c.summary, 'The multitenant cache keys by tenant id and region always.');
        assert.ok(c.content.startsWith('Eviction runs'));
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

    test('typographic folding leaves code spans and fenced blocks byte-identical', () => {
        const span = ' The splitter matches `\u201C` and `\u2014` and `a \u2192 b` literally.';
        const fence = '\n```js\nconst DASH = "\u2014"; // \u2018em\u2019 dash \u2026\n```';
        const tilde = '\n~~~\nquote = \u201Cx\u201D\n~~~';
        const c = accepted({ content: `Prose \u2014 folded.${span}${fence}${tilde}` });
        assert.equal(c.content, `Prose -- folded.${span}${fence}${tilde}`);
    });

    test('truncation never splits a surrogate pair (astral character at the cut, both parities)', () => {
        for (const ch of ['\u{1F600}', '\u{20000}']) {
            for (const pad of ['', 'x']) {
                const c = accepted({ content: `Eviction detail. ${pad}${ch.repeat(2100)}` });
                assert.ok(c.content.endsWith(KB_TRUNCATED_MARKER));
                assert.doesNotMatch(c.content, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, `${pad} ${ch}`);
                assert.ok(Array.from(c.content).length <= KB_MAX_CAPTURE_CONTENT);
            }
        }
    });

    // Captures in scripts other than Latin.
    const symbols = ['WidgetCache'];
    test('Russian: content different from the summary is accepted', () => accepted({
        symbols,
        title: '\u041A\u044D\u0448 \u0440\u0430\u0437\u0434\u0435\u043B\u044F\u0435\u0442 \u0430\u0440\u0435\u043D\u0434\u0430\u0442\u043E\u0440\u043E\u0432',
        summary: '\u041A\u044D\u0448 \u0432\u0438\u0434\u0436\u0435\u0442\u043E\u0432 \u0438\u043D\u0434\u0435\u043A\u0441\u0438\u0440\u0443\u0435\u0442 \u043A\u0430\u0436\u0434\u0443\u044E \u0437\u0430\u043F\u0438\u0441\u044C \u043F\u043E \u0430\u0440\u0435\u043D\u0434\u0430\u0442\u043E\u0440\u0443.',
        content: '\u041A\u043B\u044E\u0447 \u0441\u0442\u0440\u043E\u0438\u0442\u0441\u044F \u0438\u0437 \u0440\u0435\u0433\u0438\u043E\u043D\u0430 \u0438 \u0430\u0440\u0435\u043D\u0434\u0430\u0442\u043E\u0440\u0430, \u043F\u043E\u044D\u0442\u043E\u043C\u0443 \u0434\u0430\u0436\u0435 \u043E\u0434\u0438\u043D\u0430\u043A\u043E\u0432\u044B\u0435 \u0437\u0430\u043F\u0440\u043E\u0441\u044B \u043D\u0435 \u0434\u0435\u043B\u044F\u0442 \u043E\u0442\u0432\u0435\u0442. \u0421\u0440\u043E\u043A \u0436\u0438\u0437\u043D\u0438 \u043F\u044F\u0442\u044C \u043C\u0438\u043D\u0443\u0442.',
    }));
    test('Chinese: a 7-character title and content different from the summary are accepted', () => accepted({
        symbols,
        title: '\u7F13\u5B58\u6309\u79DF\u6237\u9694\u79BB',
        summary: '\u90E8\u4EF6\u7F13\u5B58\u6309\u79DF\u6237\u6807\u8BC6\u5BF9\u6BCF\u4E2A\u6761\u76EE\u8FDB\u884C\u952E\u63A7\uFF0C\u79DF\u6237\u4E4B\u95F4\u6C38\u4E0D\u5171\u4EAB\u3002',
        content: '\u8FD9\u4E2A\u7C7B\u5728\u6784\u9020\u952E\u65F6\u540C\u65F6\u4F7F\u7528\u533A\u57DF\u548C\u79DF\u6237\uFF0C\u5373\u4F7F\u8BF7\u6C42\u5B8C\u5168\u76F8\u540C\uFF0C\u4E24\u4E2A\u79DF\u6237\u4E5F\u4E0D\u4F1A\u5F97\u5230\u540C\u4E00\u4E2A\u7F13\u5B58\u7ED3\u679C\u3002\u8FC7\u671F\u65F6\u95F4\u4E3A\u4E94\u5206\u949F\u3002',
    }));
    test('Japanese: content different from the summary is accepted', () => accepted({
        symbols,
        title: '\u30AD\u30E3\u30C3\u30B7\u30E5\u306E\u30C6\u30CA\u30F3\u30C8\u5206\u96E2',
        summary: '\u30A6\u30A3\u30B8\u30A7\u30C3\u30C8\u30AD\u30E3\u30C3\u30B7\u30E5\u306F\u5404\u30A8\u30F3\u30C8\u30EA\u3092\u30C6\u30CA\u30F3\u30C8ID\u3067\u30AD\u30FC\u4ED8\u3051\u3057\u307E\u3059\u3002\u305D\u306E\u305F\u3081\u30C6\u30CA\u30F3\u30C8\u9593\u3067\u5171\u6709\u3055\u308C\u307E\u305B\u3093\u3002',
        content: 'src/cache.ts \u306E WidgetCache \u306F\u30C6\u30CA\u30F3\u30C8ID\u3068\u30EA\u30FC\u30B8\u30E7\u30F3\u3067\u30AD\u30FC\u3092\u4F5C\u308A\u307E\u3059\u3002\u540C\u3058\u30EA\u30AF\u30A8\u30B9\u30C8\u3067\u3082\u30C6\u30CA\u30F3\u30C8\u9593\u3067\u5171\u6709\u3055\u308C\u307E\u305B\u3093\u3002\u3053\u308C\u306F\u610F\u56F3\u7684\u306A\u8A2D\u8A08\u3067\u3059\u3002',
    }));
    test('Arabic: content different from the summary is accepted', () => accepted({
        symbols,
        title: '\u0639\u0632\u0644 \u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u062A\u062E\u0632\u064A\u0646 \u0627\u0644\u0645\u0624\u0642\u062A',
        summary: '\u0630\u0627\u0643\u0631\u0629 \u0627\u0644\u062A\u062E\u0632\u064A\u0646 \u0627\u0644\u0645\u0624\u0642\u062A \u0644\u0644\u0639\u0646\u0627\u0635\u0631 \u062A\u0641\u0635\u0644 \u0643\u0644 \u0645\u0633\u062A\u0623\u062C\u0631 \u0639\u0646 \u0627\u0644\u0622\u062E\u0631 \u062F\u0627\u0626\u0645\u0627.',
        content: '\u064A\u0628\u0646\u064A \u0627\u0644\u0635\u0646\u0641 \u0627\u0644\u0645\u0641\u062A\u0627\u062D \u0645\u0646 \u0627\u0644\u0645\u0646\u0637\u0642\u0629 \u0648\u0645\u0639\u0631\u0641 \u0627\u0644\u0645\u0633\u062A\u0623\u062C\u0631\u060C \u0644\u0630\u0644\u0643 \u0644\u0627 \u064A\u062A\u0634\u0627\u0631\u0643 \u0645\u0633\u062A\u0623\u062C\u0631\u0627\u0646 \u0627\u0644\u0646\u062A\u064A\u062C\u0629 \u0646\u0641\u0633\u0647\u0627 \u0623\u0628\u062F\u0627 \u062D\u062A\u0649 \u0645\u0639 \u0637\u0644\u0628\u0627\u062A \u0645\u062A\u0637\u0627\u0628\u0642\u0629. \u0645\u062F\u0629 \u0627\u0644\u0635\u0644\u0627\u062D\u064A\u0629 \u062E\u0645\u0633 \u062F\u0642\u0627\u0626\u0642.',
    }));
    test('content that repeats the summary is still refused in any script', () => {
        const ru = '\u041A\u044D\u0448 \u0432\u0438\u0434\u0436\u0435\u0442\u043E\u0432 \u0438\u043D\u0434\u0435\u043A\u0441\u0438\u0440\u0443\u0435\u0442 \u043A\u0430\u0436\u0434\u0443\u044E \u0437\u0430\u043F\u0438\u0441\u044C \u043F\u043E \u0430\u0440\u0435\u043D\u0434\u0430\u0442\u043E\u0440\u0443.';
        refusedWith({ summary: ru, content: `${ru} \u0414\u0430.` }, 'content-repeats-summary');
        const zh = '\u90E8\u4EF6\u7F13\u5B58\u6309\u79DF\u6237\u6807\u8BC6\u5BF9\u6BCF\u4E2A\u6761\u76EE\u8FDB\u884C\u952E\u63A7\u3002';
        refusedWith({ summary: zh, content: `${zh}\u662F\u7684\u3002` }, 'content-repeats-summary');
    });
    test('a 3-character Chinese title is still too short', () => refusedWith({ symbols, title: '\u7F13\u5B58\u9694' }, 'length'));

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
    test('lowercase us/we/our/my/me narrative is still refused', () => {
        for (const w of ['us', 'we', 'our', 'my', 'me']) {
            refusedWith({ summary: `The failure showed ${w} that the cache evicts the oldest entry on every write.` }, 'first-person');
        }
    });
    test('Title-case Us/We/Our/My/Me is refused where a sentence starts', () => {
        for (const w of ['Us', 'We', 'Our', 'My', 'Me']) {
            refusedWith({ summary: `${w} saw that the cache evicts the oldest entry on every write.` }, 'first-person');
            refusedWith({ summary: `The cache is slow. ${w} saw that it evicts the oldest entry on every write.` }, 'first-person');
            refusedWith({ content: `The cache evicts on write:\n- ${w} saw it evict the oldest entry on every write path.` }, 'first-person');
        }
    });
    test('a mid-sentence Title-case Me is a name; a unit after a bracketed number is not the pronoun', () => {
        accepted({ summary: 'The Me endpoint returns the profile of the calling account from the cache.' });
        accepted({ summary: 'Latency of the cache read is (100) us at p99 under the default eviction load.' });
    });
    test('a double-quoted span may run over a line break, never over a blank line', () => {
        accepted({ content: 'The eviction log says "we\ntried the oldest entry" at start, so a reader can tell it from a write miss.' });
        refusedWith({ content: 'The eviction log opens a "quote here.\n\nwe saw the oldest entry go" at start, on every write path.' }, 'first-person');
    });
    test('an unclosed double quote before many lines is judged in linear time and hides nothing', () => {
        const lines = Array.from({ length: 30 }, (_, i) => (i === 15 ? 'then we evict the oldest entry' : `line ${i} of the eviction notes`));
        const t0 = Date.now();
        refusedWith({ content: `The panel is 5" wide.\n${lines.join('\n')}` }, 'first-person');
        assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    });
    test('long whitespace runs and many title-case candidates are judged in linear time', () => {
        const n = 50000;
        const inputs = [
            { content: `Eviction runs in the write path. x${' '.repeat(n)}Me` },
            { summary: `The widget cache evicts the oldest entry.${' '.repeat(n)}x` },
            { content: `Eviction runs in the write path. ${' \n'.repeat(n / 2)}y` },
            { content: `Eviction runs in the write path. ${('\t\n').repeat(n / 2)}y` },
            { content: `Eviction runs in the write path. ${('x' + ' '.repeat(50) + 'Me').repeat(n / 53)}` },
            { content: `Eviction runs in the write path. ${('x' + ' '.repeat(200) + 'Our').repeat(n / 204)}` },
            { content: `Eviction runs in the write path. ${('x\n' + ' '.repeat(100) + 'Usx').repeat(n / 105)}` },
        ];
        const budget = scaledTimeout(250);
        for (const over of inputs) {
            const t0 = performance.now();
            accepted(over);
            const ms = performance.now() - t0;
            assert.ok(ms < budget, `took ${ms.toFixed(0)} ms (budget ${budget})`);
        }
        const t0 = performance.now();
        refusedWith({ content: `Eviction runs in the write path.${' '.repeat(n)}We saw it evict.` }, 'first-person');
        assert.ok(performance.now() - t0 < budget, `took ${(performance.now() - t0).toFixed(0)} ms`);
    });
    test('the linear first-person regex gives the same verdicts as the quadratic one on title-case cases', () => {
        // The regex before the lookahead gate was added (quadratic on whitespace runs).
        const QUADRATIC = /(?<![\w/\\.-])(?<!\d[)\]]?\s)(?<!--[\w-]+[ =])(?:me|my|we|our|us|(?<=(?:^|[.!?:]\s+|\n[ \t]*(?:[-*>+][ \t]+)?|[(\[]))(?:Me|My|We|Our|Us))(?![\w/\\-]|\.\w)/;
        const cases = ['Our team ships', 'Done. Our fix', 'Us first.', '(Our test)', 'our cache', 'Me first.', 'The Me endpoint', 'Done. We changed it', '(We tested)', '- We ship', 'about us', 'so We', 'x.  \n  We did', 'Ours is fine', 'Mean value', 'Usage notes', 'Myself only', 'WE and US', '**We**'];
        const contexts = ['', 'Done. ', 'Done! ', 'Why? ', 'Note: ', 'Done.\t\t', 'Line\n', 'Line\n  ', 'Line\n- ', 'Line\n* ', 'Line\n> ', 'Line\n+ ', 'Line\n  -  ', '(', '[', 'The ', 'so ', 'x.', 'a/', '--to ', '5 ', '(5) ', 'us-east-1 '];
        for (const w of ['Me', 'My', 'We', 'Our', 'Us', 'me', 'my', 'we', 'our', 'us', 'ME', 'Mean', 'Ours', 'Usx']) {
            for (const ctx of contexts) cases.push(`${ctx}${w} saw it`, `${ctx}${w}.`, `${ctx}${w}/x`);
        }
        let yes = 0;
        for (const s of cases) {
            const want = QUADRATIC.test(s);
            assert.equal(KB_FIRST_PERSON_RE.test(s), want, JSON.stringify(s));
            if (want) yes++;
        }
        assert.ok(yes > 50 && yes < cases.length - 50, `${yes} of ${cases.length} first-person`);
    });
});

describe('content-repeats-summary needs enough words to compare', () => {
    test('a summary under KB_REPEAT_MIN_WORDS words is not judged by word overlap', () => {
        // 4 summary words, 5 content words, 4 shared (overlap 0.8): refused if compared.
        accepted({
            summary: 'Configuration loader retries indefinitely.',
            content: 'Indefinitely: configuration loader retries, backoff-capped.',
        });
    });
});

describe('routine invisible characters inside code are kept, not stripped or refused', () => {
    test('soft hyphen, zero-width space and RLM in a code span or fence are stored byte-identical', () => {
        const span = ' The splitter matches `a\u00adb`, `c\u200bd` and `e\u200ff` literally.';
        const fence = '\n```\nconst SEP = "\u00ad\u200b\u200f";\n```';
        const c = accepted({ content: `Prose\u200b is stripped.${span}${fence}` });
        assert.equal(c.content, `Prose is stripped.${span}${fence}`);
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

