import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { roleHints, cleanQueryTerms } from '../fleet-sprint/kb-hints.mjs';
import { kbQueryTerms } from '../fleet-sprint/kb.mjs';

// Bug: local absolute paths in goals / bead titles leaked the machine user name
// into KB hint terms. Role-level check that two machines differing only in the
// user-name path segment get identical hints.

const win = (u) => `C:\\Users\\${u}\\git\\repo\\src\\loader.ts`;
const posix = (u) => `/home/${u}/git/repo/src/parser.ts`;
const home = (u) => `~/${u}/notes/design.md`;

const ctxFor = (u) => ({
    goals: [`Harden ${win(u)} handling`, `Cover ${posix(u)} edge cases`],
    beadTitles: [{ title: `Fix ${win(u)} and ${posix(u)}` }, { title: `Document ${home(u)}` }],
    beadIds: ['bd-1'],
});

describe('role KB hints are stable across machines differing only by user name', () => {
    for (const role of ['planner', 'doer']) {
        test(`roleHints(${role}) terms identical and free of the user name`, () => {
            const a = roleHints(role, ctxFor('akhilkumar'));
            const b = roleHints(role, ctxFor('someoneelse'));
            assert.deepEqual(a.terms, b.terms);
            assert.ok(a.terms.length > 0);
            for (const t of a.terms) assert.doesNotMatch(t, /akhilkumar|users|home|[\\/]/i);
            assert.ok(a.terms.includes('loader') && a.terms.includes('parser'));
        });
    }

    test('a user name with a space or an apostrophe leaks no part of the path', () => {
        const texts = [
            'Fix C:\\Users\\John Smith\\repo\\src\\kb.mjs startup',
            'Fix /Users/john smith/repo/a.ts parsing',
            "Fix C:\\Users\\O'Brien\\repo\\src\\loader.ts and C:\\Users\\O'Brien",
            "Fix '/home/o'brien/repo/parser.ts' quoting",
        ];
        const terms = cleanQueryTerms(texts);
        for (const t of terms) assert.doesNotMatch(t, /john|smith|brien|users|home|repo|[\\/]/i, JSON.stringify(terms));
        for (const t of ['kb', 'startup', 'parsing', 'loader', 'parser', 'quoting']) assert.ok(terms.includes(t), `${t}: ${JSON.stringify(terms)}`);
    });

    test('a file: URL or a path after a colon is still stripped', () => {
        const terms = cleanQueryTerms([
            'Crash at file:///C:/Users/John Smith/repo/src/kb.mjs on load',
            'Failed with cwd:/home/jsmith/repo/a.ts and error:C:\\Users\\jsmith\\x.ts',
        ]);
        for (const t of terms) assert.doesNotMatch(t, /john|smith|users|home|repo|[\\/]/i, JSON.stringify(terms));
    });

    test('a POSIX file: URL leaks no user name', () => {
        const terms = cleanQueryTerms(['Open file:///home/johnsmith/repo/widget.ts now', 'Open file://C:/Users/johnsmith/repo/loader.ts now']);
        for (const t of terms) assert.doesNotMatch(t, /johnsmith|users|home|repo|[\\/]/i, JSON.stringify(terms));
        assert.ok(terms.includes('widget') && terms.includes('loader'), JSON.stringify(terms));
    });

    test('prose after a path with no home root is not swallowed (spaces join segments only under a drive, ~, /Users/ or /home/)', () => {
        const terms = cleanQueryTerms([
            'Mount /mnt/data so the Widget Loader handles TCP/IP traffic',
            'Copy C:\\tmp\\x then fix Parser Cache and Index Builder\\ handling',
        ]);
        for (const t of ['Widget', 'Loader', 'handles', 'TCP/IP', 'traffic', 'Parser', 'Cache', 'Index', 'Builder\\', 'handling']) assert.ok(terms.includes(t), `${t}: ${JSON.stringify(terms)}`);
        for (const t of terms) assert.doesNotMatch(t, /^(?:mnt|data|tmp)$/i, JSON.stringify(terms));
    });

    test('a slash pair a few words after a path with no home root is kept', () => {
        const terms = cleanQueryTerms(['Mount /mnt/data then TCP/IP fails', 'Read /var/log then Widget/Loader retries']);
        for (const t of ['TCP/IP', 'fails', 'Widget/Loader', 'retries']) assert.ok(terms.includes(t), `${t}: ${JSON.stringify(terms)}`);
    });

    test('a web URL is not a local path', () => {
        const terms = cleanQueryTerms(['See https://example.com/org/widget-cache/blob/main/src/eviction.ts for the code']);
        assert.ok(terms.some((t) => t.includes('widget-cache/blob/main/src/eviction.ts')), JSON.stringify(terms));
    });

    test('kbQueryTerms identical and free of the user name', () => {
        const beads = (u) => ctxFor(u).beadTitles;
        const a = kbQueryTerms(beads('akhilkumar'), []);
        const b = kbQueryTerms(beads('someoneelse'), []);
        assert.deepEqual(a, b);
        assert.ok(a.length > 0);
        for (const t of a) assert.doesNotMatch(t, /akhilkumar|users|home|[\\/]/i);
    });
});
