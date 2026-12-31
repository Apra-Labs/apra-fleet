import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    ensureBlockedRecomputed,
    BEADS_RECOMPUTE_BLOCKED_COMMAND,
    BEADS_RECOMPUTE_BLOCKED_MARKER,
    BEADS_IDENTITY_WARNING_PREFIX,
    BEADS_TREE_COMMANDS,
} from '../fleet-sprint/beads-identity-check.mjs';
import { getSeCommands } from '../fleet-sprint/se-os-commands.mjs';
import { FILE_PROBE_PRESENT, FILE_PROBE_ABSENT } from '../fleet-sprint/se-posix.mjs';

// The one-time `bd recompute-blocked` repair per member clone, driven by a
// fake command() and a fake member shell: no bd or git runs.

const PROBE = (p) => `probe ${p}`;
const fakeShell = {
    fileExistsProbe: PROBE,
    ensureFile: (p) => `ensure-file ${p}`,
    ensureGitExcluded: (e) => `exclude ${e}`,
};
const memberShell = async () => fakeShell;

/** Per-member answers: `table[member][cmd]` = stdout, or { fail } for a failSoft failure. */
function fakeCommand(table) {
    const calls = [];
    const command = async (cmd, opts) => {
        calls.push({ cmd, member: opts.member_name, opts });
        const a = (table[opts.member_name] || {})[cmd];
        if (a && typeof a === 'object') return { ok: false, output: '', error: a.fail };
        return { ok: true, output: a === undefined ? '' : a, error: null };
    };
    return { command, calls };
}

const MARK_PROBE = PROBE(BEADS_RECOMPUTE_BLOCKED_MARKER);
const EXCLUDE = `exclude ${BEADS_RECOMPUTE_BLOCKED_MARKER}`;
const ENSURE = `ensure-file ${BEADS_RECOMPUTE_BLOCKED_MARKER}`;

describe('ensureBlockedRecomputed', () => {
    test('no marker: runs bd recompute-blocked, logs rows corrected, excludes then writes the marker', async () => {
        const { command, calls } = fakeCommand({
            m1: { [MARK_PROBE]: `${FILE_PROBE_ABSENT}\n`, [BEADS_RECOMPUTE_BLOCKED_COMMAND]: '{\n  "rows_corrected": 7,\n  "schema_version": 1\n}\n' },
        });
        const logs = [];
        const res = await ensureBlockedRecomputed({ command, members: ['m1'], memberShell, log: (l) => logs.push(l) });
        assert.deepEqual(res, { m1: { status: 'ran', rowsCorrected: 7 } });
        assert.deepEqual(calls.map((c) => c.cmd), [MARK_PROBE, BEADS_RECOMPUTE_BLOCKED_COMMAND, BEADS_TREE_COMMANDS.prefix, EXCLUDE, ENSURE]);
        for (const c of calls) {
            assert.equal(c.member, 'm1');
            assert.equal(c.opts.failSoft, true);
        }
        assert.ok(logs.some((l) => /member 'm1'.*recompute-blocked.*rows corrected: 7/.test(l)), logs.join('\n'));
    });

    test('work folder below the repo root: the exclude entry carries the root prefix', async () => {
        const { command, calls } = fakeCommand({
            m1: { [MARK_PROBE]: FILE_PROBE_ABSENT, [BEADS_RECOMPUTE_BLOCKED_COMMAND]: '{"rows_corrected":0}', [BEADS_TREE_COMMANDS.prefix]: 'sub/dir/\n' },
        });
        await ensureBlockedRecomputed({ command, members: ['m1'], memberShell });
        assert.ok(calls.some((c) => c.cmd === `exclude sub/dir/${BEADS_RECOMPUTE_BLOCKED_MARKER}`));
    });

    test('marker present: no bd call at all', async () => {
        const { command, calls } = fakeCommand({ m1: { [MARK_PROBE]: `${FILE_PROBE_PRESENT}\r\n` } });
        const res = await ensureBlockedRecomputed({ command, members: ['m1'], memberShell });
        assert.deepEqual(res, { m1: { status: 'already' } });
        assert.deepEqual(calls.map((c) => c.cmd), [MARK_PROBE]);
    });

    test('bd fails (e.g. dirty working set): loud warning naming member and fix, no marker, not fatal, next member still runs', async () => {
        const { command, calls } = fakeCommand({
            m1: { [MARK_PROBE]: FILE_PROBE_ABSENT, [BEADS_RECOMPUTE_BLOCKED_COMMAND]: { fail: 'needs a clean working set' } },
            m2: { [MARK_PROBE]: FILE_PROBE_ABSENT, [BEADS_RECOMPUTE_BLOCKED_COMMAND]: '{"rows_corrected":0}' },
        });
        const logs = [];
        const res = await ensureBlockedRecomputed({ command, members: ['m1', 'm2'], memberShell, log: (l) => logs.push(l) });
        assert.equal(res.m1.status, 'failed');
        assert.equal(res.m2.status, 'ran');
        assert.ok(!calls.some((c) => c.member === 'm1' && c.cmd === ENSURE));
        const warn = logs.find((l) => l.startsWith(BEADS_IDENTITY_WARNING_PREFIX) && l.includes("'m1'"));
        assert.ok(warn, logs.join('\n'));
        assert.match(warn, /needs a clean working set/);
        assert.match(warn, /bd ready/);
        assert.match(warn, /To fix now: run 'bd recompute-blocked --json'/);
    });

    test('server mode answer (maintained_by server) counts as done', async () => {
        const { command } = fakeCommand({ m1: { [MARK_PROBE]: FILE_PROBE_ABSENT, [BEADS_RECOMPUTE_BLOCKED_COMMAND]: '{"rows_corrected":0,"maintained_by":"server"}' } });
        const logs = [];
        const res = await ensureBlockedRecomputed({ command, members: ['m1'], memberShell, log: (l) => logs.push(l) });
        assert.deepEqual(res, { m1: { status: 'ran', rowsCorrected: 0 } });
        assert.ok(logs.some((l) => l.includes('maintained by server')));
    });

    test('marker cannot be written: repaired but unmarked, warns it re-runs next launch', async () => {
        const { command } = fakeCommand({ m1: { [MARK_PROBE]: FILE_PROBE_ABSENT, [BEADS_RECOMPUTE_BLOCKED_COMMAND]: '{"rows_corrected":2}', [EXCLUDE]: { fail: 'read-only' } } });
        const logs = [];
        const res = await ensureBlockedRecomputed({ command, members: ['m1'], memberShell, log: (l) => logs.push(l) });
        assert.deepEqual(res, { m1: { status: 'unmarked', rowsCorrected: 2 } });
        assert.ok(logs.some((l) => l.startsWith(BEADS_IDENTITY_WARNING_PREFIX) && /runs again next launch/.test(l)));
    });

    test('no shell for the member: warns, issues nothing', async () => {
        const { command, calls } = fakeCommand({});
        const logs = [];
        const res = await ensureBlockedRecomputed({ command, members: ['m1'], memberShell: async () => null, log: (l) => logs.push(l) });
        assert.deepEqual(res, { m1: { status: 'skipped' } });
        assert.equal(calls.length, 0);
        assert.ok(logs.some((l) => l.startsWith(BEADS_IDENTITY_WARNING_PREFIX)));
    });

    test('duplicate members are repaired once', async () => {
        const { command, calls } = fakeCommand({ m1: { [MARK_PROBE]: FILE_PROBE_PRESENT } });
        await ensureBlockedRecomputed({ command, members: ['m1', 'm1'], memberShell });
        assert.equal(calls.length, 1);
    });

    test('every member shell (POSIX, PowerShell, git-bash) builds the commands the repair needs', () => {
        for (const target of [{ os: 'linux' }, { os: 'windows' }, { os: 'windows', shell: 'gitbash' }]) {
            const sh = getSeCommands(target);
            for (const cmd of [sh.fileExistsProbe(BEADS_RECOMPUTE_BLOCKED_MARKER), sh.ensureFile(BEADS_RECOMPUTE_BLOCKED_MARKER), sh.ensureGitExcluded(`a/${BEADS_RECOMPUTE_BLOCKED_MARKER}`)]) {
                assert.equal(typeof cmd, 'string');
                // PowerShell commands are -EncodedCommand, so only non-empty is checkable here.
                assert.ok(cmd.length > 0);
            }
        }
    });
});
