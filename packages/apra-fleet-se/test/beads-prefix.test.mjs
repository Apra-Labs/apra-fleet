import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
    checkBeadsPrefix, parseIssuePrefix, findPrefixMismatches, hyphenatedPrefixCandidate, isConfigOnlyRepair,
    beadsRenamePrefixCommand, BEADS_PREFIX_GET_CMD, BEADS_PREFIX_WARNING_PREFIX,
} from '../fleet-sprint/beads-prefix.mjs';

// A failSoft command() fake over a tiny bd model: a configured prefix and the
// bead ids, with bd 1.3.0's real `bd rename-prefix` wording.
function makeBd({ prefix, ids, getFails = false }) {
    const state = { prefix, ids: [...ids] };
    const calls = [];
    const prefixes = () => [...new Set(state.ids.map((id) => id.replace(/-[^-]+(\.\d+)*$/, '')))];
    const command = async (cmd, opts) => {
        calls.push(cmd);
        assert.equal(opts.failSoft, true, 'every prefix-check command must be failSoft');
        if (cmd === BEADS_PREFIX_GET_CMD) {
            if (getFails) return { ok: false, output: '', error: 'bd: not a beads workspace' };
            return { ok: true, output: `Exit code: 0\n{"key": "issue_prefix", "schema_version": 1, "value": "${state.prefix}"}`, error: null };
        }
        const m = cmd.match(/^bd rename-prefix ([a-z0-9-]+)-( --repair)?( --dry-run)?$/);
        if (m) {
            const [, to, , dry] = m;
            const ps = prefixes();
            if (ps.length > 1) {
                return { ok: false, output: '', error: `Multiple prefixes detected in database:\n${ps.map((p) => `  - ${p}`).join('\n')}\nError: cannot rename with multiple prefixes. Use --repair to consolidate.` };
            }
            if (ps[0] === to) {
                if (dry) return { ok: true, output: `DRY RUN: config prefix disagrees with issue IDs -- would repair config only: '${state.prefix}' -> '${to}' (${state.ids.length} issue IDs already correct)`, error: null };
                state.prefix = to;
                return { ok: true, output: `Repaired config prefix: '${prefix}' -> '${to}' (${state.ids.length} issue IDs already correct, none rewritten)`, error: null };
            }
            return { ok: true, output: `DRY RUN: would rename ${state.ids.length} issues from '${ps[0]}-' to '${to}-'`, error: null };
        }
        throw new Error(`unexpected command: ${cmd}`);
    };
    return { command, calls, state };
}

describe('checkBeadsPrefix -- sprint-start issue-prefix check', () => {
    test('matching prefixes: one read, nothing else, no log', async () => {
        const bd = makeBd({ prefix: 'my-proj', ids: ['my-proj-a1', 'my-proj-b2'] });
        const logs = [];
        const res = await checkBeadsPrefix({ command: bd.command, member: 'm', targetIds: ['my-proj-a1'], log: (l) => logs.push(l) });
        assert.equal(res.status, 'ok');
        assert.deepEqual(bd.calls, [BEADS_PREFIX_GET_CMD]);
        assert.deepEqual(logs, []);
    });

    test('the JSONL-bootstrap state (underscored prefix, every bead hyphenated) is repaired config-only and pushed', async () => {
        const bd = makeBd({ prefix: 'my_proj', ids: ['my-proj-a1', 'my-proj-b2', 'my-proj-b2.1'] });
        const logs = [];
        let pushed = 0;
        const res = await checkBeadsPrefix({
            command: bd.command, member: 'm', targetIds: ['my-proj-a1', 'my-proj-b2'], log: (l) => logs.push(l),
            pushBeads: async () => { pushed += 1; },
        });
        assert.equal(res.status, 'repaired');
        assert.equal(bd.state.prefix, 'my-proj');
        assert.deepEqual(bd.calls, [
            BEADS_PREFIX_GET_CMD,
            'bd rename-prefix my-proj- --dry-run',
            'bd rename-prefix my-proj-',
            BEADS_PREFIX_GET_CMD,
        ], 'the real rename runs only after bd\'s dry run confirmed a config-only repair, and is verified');
        assert.equal(pushed, 1);
        assert.ok(logs.some((l) => l.includes("Repaired it to 'my-proj'") && l.includes('no bead id was rewritten')), JSON.stringify(logs));
        assert.ok(!logs.some((l) => l.startsWith(BEADS_PREFIX_WARNING_PREFIX)));
    });

    test('a database holding both prefixes is never renamed: it warns with the --repair command instead', async () => {
        const bd = makeBd({ prefix: 'my_proj', ids: ['my-proj-a1', 'my_proj-x9'] });
        const logs = [];
        let pushed = 0;
        const res = await checkBeadsPrefix({
            command: bd.command, member: 'm', targetIds: ['my-proj-a1'], log: (l) => logs.push(l),
            pushBeads: async () => { pushed += 1; },
        });
        assert.equal(res.status, 'mismatch');
        assert.deepEqual(res.mismatched, ['my-proj-a1']);
        assert.equal(bd.state.prefix, 'my_proj');
        assert.ok(!bd.calls.includes('bd rename-prefix my-proj-'), 'no id-rewriting rename may run automatically');
        assert.equal(pushed, 0);
        const warning = logs.find((l) => l.startsWith(BEADS_PREFIX_WARNING_PREFIX));
        assert.ok(warning, JSON.stringify(logs));
        assert.match(warning, /configured issue prefix is 'my_proj'/);
        assert.match(warning, /my-proj-a1/);
        assert.match(warning, /bd rename-prefix my-proj- --repair --dry-run/);
        assert.match(warning, /REWRITES the id/);
    });

    test('a prefix that is not the underscored spelling of the targets\' prefix only warns, with a generic hint', async () => {
        const bd = makeBd({ prefix: 'other', ids: ['my-proj-a1'] });
        const logs = [];
        const res = await checkBeadsPrefix({ command: bd.command, member: 'm', targetIds: ['my-proj-a1'], log: (l) => logs.push(l) });
        assert.equal(res.status, 'mismatch');
        assert.equal(res.candidate, null);
        assert.deepEqual(bd.calls, [BEADS_PREFIX_GET_CMD]);
        assert.ok(logs.some((l) => l.startsWith(BEADS_PREFIX_WARNING_PREFIX) && l.includes("bd rename-prefix <prefix>- --repair --dry-run")), JSON.stringify(logs));
    });

    test('an unreadable prefix is logged and skipped, never thrown', async () => {
        const bd = makeBd({ prefix: 'x', ids: [], getFails: true });
        const logs = [];
        const res = await checkBeadsPrefix({ command: bd.command, member: 'm', targetIds: ['a-1'], log: (l) => logs.push(l) });
        assert.equal(res.status, 'unknown');
        assert.ok(logs.some((l) => l.includes('could not read')), JSON.stringify(logs));
    });

    test('a command() that throws is contained', async () => {
        const res = await checkBeadsPrefix({
            command: async () => { throw new Error('transport down'); }, member: 'm', targetIds: ['a-1'], log: () => {},
        });
        assert.equal(res.status, 'unknown');
    });

    test('no targets: nothing is read', async () => {
        const bd = makeBd({ prefix: 'x', ids: [] });
        const res = await checkBeadsPrefix({ command: bd.command, member: 'm', targetIds: [], log: () => {} });
        assert.equal(res.status, 'ok');
        assert.deepEqual(bd.calls, []);
    });
});

describe('beads-prefix helpers', () => {
    test('parseIssuePrefix tolerates leading noise and rejects junk', () => {
        assert.equal(parseIssuePrefix('warning: x\n{"key":"issue_prefix","value":"ab-c"}'), 'ab-c');
        assert.equal(parseIssuePrefix('{"value": ""}'), null);
        assert.equal(parseIssuePrefix('not json'), null);
    });

    test('findPrefixMismatches matches on the whole "<prefix>-" boundary', () => {
        assert.deepEqual(findPrefixMismatches(['ab-1', 'abc-2', 'ab_x-3'], 'ab'), ['abc-2', 'ab_x-3']);
    });

    test('hyphenatedPrefixCandidate needs an underscore and every mismatch to agree', () => {
        assert.equal(hyphenatedPrefixCandidate('my_proj', ['my-proj-1', 'my-proj-2.1']), 'my-proj');
        assert.equal(hyphenatedPrefixCandidate('my_proj', ['my-proj-1', 'zz-2']), null);
        assert.equal(hyphenatedPrefixCandidate('myproj', ['my-proj-1']), null);
        assert.equal(hyphenatedPrefixCandidate('My_Proj', ['My-Proj-1']), null, 'only bd-renameable prefixes are proposed');
    });

    test('isConfigOnlyRepair recognises only bd\'s config-only wording', () => {
        assert.equal(isConfigOnlyRepair("DRY RUN: config prefix disagrees with issue IDs \u2014 would repair config only: 'a_b' -> 'a-b' (3 issue IDs already correct)"), true);
        assert.equal(isConfigOnlyRepair("\u2713 Repaired config prefix: 'a_b' -> 'a-b' (3 issue IDs already correct, none rewritten)"), true);
        assert.equal(isConfigOnlyRepair("DRY RUN: would rename 3 issues from 'a-' to 'b-'"), false);
        assert.equal(isConfigOnlyRepair('Multiple prefixes detected in database ... would repair config only'), false);
    });

    test('beadsRenamePrefixCommand spellings', () => {
        assert.equal(beadsRenamePrefixCommand('a-b'), 'bd rename-prefix a-b-');
        assert.equal(beadsRenamePrefixCommand('a-b', { dryRun: true }), 'bd rename-prefix a-b- --dry-run');
        assert.equal(beadsRenamePrefixCommand('a-b', { repair: true, dryRun: true }), 'bd rename-prefix a-b- --repair --dry-run');
    });
});
