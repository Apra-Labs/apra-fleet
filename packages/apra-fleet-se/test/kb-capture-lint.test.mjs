import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { vetKbWork } from '../fleet-sprint/kb.mjs';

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

    test('rule ascii-only', () => refusedWith({ summary: 'The cache evicts the oldest entry \u2014 whenever a write exceeds capacity.' }, 'ascii-only'));
    test('rule length: title too short', () => refusedWith({ title: 'short' }, 'length'));
    test('rule length: title too long', () => refusedWith({ title: 'T'.repeat(161) }, 'length'));
    test('rule length: summary too short', () => refusedWith({ summary: 'too short' }, 'length'));
    test('rule length: content too long', () => refusedWith({ content: 'word '.repeat(500) }, 'length'));
    test('role schema minimums (8/20/40) are not refused for length', () => {
        accepted({ title: 'abcdefgh', summary: 'twenty chars exactly', content: 'x'.repeat(10) + ' unique extra detail not in summary text.' });
    });

    test('rule placeholder', () => {
        const tok = ['{{', 'secret', '.', 'API_KEY', '}}'].join('');
        refusedWith({ content: `Pass the credential as ${tok} when launching the loader process every time.` }, 'placeholder');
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

    test('rule line-number-only', () => refusedWith({ summary: 'The cache evicts the oldest entry; see widget-cache.ts:130 for details.' }, 'line-number-only'));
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

