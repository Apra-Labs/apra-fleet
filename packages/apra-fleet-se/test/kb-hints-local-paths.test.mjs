import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { roleHints } from '../fleet-sprint/kb-hints.mjs';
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

    test('kbQueryTerms identical and free of the user name', () => {
        const beads = (u) => ctxFor(u).beadTitles;
        const a = kbQueryTerms(beads('akhilkumar'), []);
        const b = kbQueryTerms(beads('someoneelse'), []);
        assert.deepEqual(a, b);
        assert.ok(a.length > 0);
        for (const t of a) assert.doesNotMatch(t, /akhilkumar|users|home|[\\/]/i);
    });
});
