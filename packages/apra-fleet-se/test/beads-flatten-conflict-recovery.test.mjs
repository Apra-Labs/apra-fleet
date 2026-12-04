// A clone BEHIND a remote the maintenance playbook pruned and flattened fails
// its pull with an ordinary merge-conflict sentence, not "no common ancestor"
// (recorded on the pinned bd: test/fixtures/dolt-prune-flatten/). These tests
// pin how that output is classified and routed:
//   - the dolt provider files it as MERGE_CONFLICT, a refinement of DIVERGED
//     that keeps the 'diverged' verdict; every other dolt corpus sample keeps
//     its kind;
//   - the launch beads-health gate and the member beads set-up run the
//     flattened-remote recovery on it BEFORE settle, keeping the re-bootstrap
//     only on positive prune evidence and no local-only work;
//   - with no prune evidence the clone is put back and the ordinary path runs
//     (settle, then DoltDivergedError);
//   - a mid-sprint D-pull never re-bootstraps.
// The member is the simulated work folder of test/helpers/flatten-member.mjs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { preflightBeadsHealthGate, doltPullBefore, classifyDoltFailure, parseBdDiffKeptClosed } from '../fleet-sprint/dolt-sync.mjs';
import { setupMemberBeads } from '../fleet-sprint/beads-identity-check.mjs';
import { classifyFailure } from '../fleet-sprint/vcs-module.mjs';
import {
    BeadsFlattenRecoveryRefusedError,
    BeadsIdentityError,
    DoltDivergedError,
    VCS_FAILURE_KINDS as K,
} from '../fleet-sprint/errors.mjs';
import { FLATTEN_BACKUP_PREFIX, FLATTEN_RECOVERY_WARNING_PREFIX } from '../fleet-sprint/beads-flatten-recovery.mjs';
import { getSeCommands } from '../fleet-sprint/se-os-commands.mjs';
import { FIXTURE, PRUNE_FLATTEN_FIXTURE, REMOTE, makeMember } from './helpers/flatten-member.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const posix = getSeCommands({ os: 'linux', shell: 'bash' });
const powershell = getSeCommands({ os: 'windows', shell: 'powershell' });

// The ordinary-conflict sentence the existing D-pull tests use.
const ORDINARY_CONFLICT = 'Error: merge origin/main: merge conflicts in issues require operator resolution; merge aborted and working set restored';

const T = '2026-11-20T10:00:00Z';
const OLD = '2026-01-01T00:00:00Z';
const issue = (id, updatedAt = T) => ({ _type: 'issue', id, title: id, status: 'open', updated_at: updatedAt });
const closedOld = (id) => ({ _type: 'issue', id, title: id, status: 'closed', updated_at: OLD, closed_at: OLD });
const BASE = [issue('p-1'), issue('p-2')];

/** A member whose pull fails with `pullOutput`; `local` / `remote` are the
 *  clone's and the (re-bootstrapped) remote's exports. */
function conflictedMember({ local, remote, pullOutput = PRUNE_FLATTEN_FIXTURE }) {
    return makeMember({ local, remote, pullOutput });
}

/** Gate options with a settle spy that records when it ran. */
function gateFor(member, { settleResult = null, shell = posix } = {}) {
    const logs = [];
    const settleCalls = [];
    const opts = {
        command: async (cmd, o) => {
            if (cmd === 'pwd') return { ok: true, output: '/work/m1', error: null };
            return member.command(cmd, o);
        },
        log: (l) => logs.push(l),
        checkSyncRemoteConfigured: async () => true,
        remoteTipFingerprint: false,
        sleep: async () => {},
        flattenRecovery: async () => shell,
        settle: async (ctx) => {
            settleCalls.push({ ctx, callsSoFar: member.texts().length });
            return settleResult;
        },
    };
    return { opts, logs, settleCalls };
}

const bootstrapIndex = (member) => member.texts().findIndex((t) => t === 'bd bootstrap --yes');

describe('dolt provider: the pruned+flattened pull output', () => {
    test('the recorded fixture is a real failure capture with the conflict sentence', () => {
        assert.match(PRUNE_FLATTEN_FIXTURE, /merge conflicts in child_counters, issues require operator resolution/);
    });

    test('it classifies MERGE_CONFLICT with the unchanged diverged verdict', () => {
        assert.equal(classifyFailure(PRUNE_FLATTEN_FIXTURE, { provider: 'dolt' }).kind, K.MERGE_CONFLICT);
        assert.equal(classifyDoltFailure(PRUNE_FLATTEN_FIXTURE), 'diverged');
    });

    test('the ordinary conflict sentence reads the same (the text cannot tell them apart), still diverged', () => {
        assert.equal(classifyFailure(ORDINARY_CONFLICT, { provider: 'dolt' }).kind, K.MERGE_CONFLICT);
        assert.equal(classifyDoltFailure(ORDINARY_CONFLICT), 'diverged');
    });

    test('other diverged texts stay DIVERGED', () => {
        for (const raw of [
            'Error: cannot fast-forward',
            'Error: working set not clean',
            'error: failed to push some refs; updates were rejected',
        ]) {
            assert.equal(classifyFailure(raw, { provider: 'dolt' }).kind, K.DIVERGED, raw);
            assert.equal(classifyDoltFailure(raw), 'diverged', raw);
        }
    });

    test('the unrelated-history fixture and every dolt sample in the vcs-stderr corpus keep their kinds', () => {
        assert.equal(classifyDoltFailure(FIXTURE), 'unrelated-history');
        const corpus = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'vcs-stderr', 'vcs-stderr-corpus.json'), 'utf8'));
        const dolt = corpus.samples.filter((s) => s.tool === 'dolt');
        assert.ok(dolt.length > 0);
        for (const s of dolt) assert.equal(classifyDoltFailure(s.stderr), s.expect, s.id);
    });
});

describe('launch beads-health gate: merge-conflicted pull behind a pruned+flattened remote', () => {
    test('prune evidence, no local-only work: re-bootstrapped before (and instead of) settle', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old')], remote: [...BASE, issue('p-new')] });
        const { opts, logs, settleCalls } = gateFor(member);
        const res = await preflightBeadsHealthGate('m1', opts);
        assert.equal(res.ok, true);
        assert.equal(res.recovered, true, logs.join('\n'));
        assert.ok(res.backup.startsWith(FLATTEN_BACKUP_PREFIX));
        assert.equal(settleCalls.length, 0, 'settle never ran');
        assert.equal(member.fsx.get('.beads').db.original, false, 're-bootstrapped');
        const warn = logs.filter((l) => l.startsWith(FLATTEN_RECOVERY_WARNING_PREFIX));
        assert.equal(warn.length, 1, logs.join('\n'));
        assert.match(warn[0], /1 closed bead\(s\) the remote pruned/);
    });

    test('prune evidence plus local-only work: refused, the clone left as it was, settle never ran', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old'), issue('p-mine')], remote: BASE });
        const original = member.fsx.get('.beads');
        const { opts, settleCalls } = gateFor(member, { shell: powershell });
        await assert.rejects(() => preflightBeadsHealthGate('m1', opts), (err) => {
            assert.ok(err instanceof BeadsFlattenRecoveryRefusedError, `${err && err.name}: ${err && err.message}`);
            assert.deepEqual(err.details.localOnly.map((w) => w.id), ['p-mine']);
            assert.deepEqual(err.details.pruned, ['p-old']);
            assert.match(err.message, /merge conflicts/);
            return true;
        });
        assert.strictEqual(member.fsx.get('.beads'), original);
        assert.equal(settleCalls.length, 0);
    });

    test('no prune evidence: the clone is put back, THEN settle runs, and the gate ends in DoltDivergedError', async () => {
        const member = conflictedMember({ local: [...BASE, issue('p-mine', '2026-11-22T00:00:00Z')], remote: [issue('p-1', '2026-11-21T00:00:00Z'), issue('p-2')], pullOutput: ORDINARY_CONFLICT });
        const original = member.fsx.get('.beads');
        const { opts, logs, settleCalls } = gateFor(member);
        await assert.rejects(() => preflightBeadsHealthGate('m1', opts), (err) => err instanceof DoltDivergedError && /beads DB diverged/.test(err.message));
        assert.strictEqual(member.fsx.get('.beads'), original, 'the original clone is back');
        assert.deepEqual([...member.fsx.keys()], ['.beads'], 'no backup or pending directory left');
        assert.equal(settleCalls.length, 1);
        // ORDER: the recovery's bootstrap ran before settle was called.
        const iBoot = bootstrapIndex(member);
        assert.ok(iBoot >= 0 && iBoot < settleCalls[0].callsSoFar, `bootstrap at ${iBoot}, settle after ${settleCalls[0].callsSoFar} calls`);
        assert.ok(logs.some((l) => /no sign of a flattened remote/.test(l)), logs.join('\n'));
        assert.equal(logs.filter((l) => l.startsWith(FLATTEN_RECOVERY_WARNING_PREFIX)).length, 0);
    });

    test('no prune evidence, settle resolves the conflict: the gate passes as before', async () => {
        const member = conflictedMember({ local: [...BASE, issue('p-mine')], remote: BASE, pullOutput: ORDINARY_CONFLICT });
        const { opts, settleCalls } = gateFor(member, { settleResult: { ok: true, resolvedTables: ['issues'] } });
        const res = await preflightBeadsHealthGate('m1', opts);
        assert.equal(res.ok, true);
        assert.equal(res.recovered, true);
        assert.deepEqual(res.settledTables, ['issues']);
        assert.equal(settleCalls.length, 1);
        assert.equal(member.fsx.get('.beads').db.original, true);
    });

    test('a diverged pull that is not a merge conflict never re-bootstraps: settle, then DoltDivergedError', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old')], remote: BASE, pullOutput: 'Error: cannot fast-forward' });
        const { opts, settleCalls } = gateFor(member);
        await assert.rejects(() => preflightBeadsHealthGate('m1', opts), (err) => err instanceof DoltDivergedError);
        assert.equal(bootstrapIndex(member), -1);
        assert.ok(!member.texts().some((t) => /bd export|mv --/.test(t)));
        assert.equal(settleCalls.length, 1);
    });

    test('without flattenRecovery the gate behaves as before (no recovery, DoltDivergedError)', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old')], remote: BASE });
        const { opts } = gateFor(member);
        delete opts.flattenRecovery;
        await assert.rejects(() => preflightBeadsHealthGate('m1', opts), (err) => err instanceof DoltDivergedError);
        assert.equal(bootstrapIndex(member), -1);
    });
});

describe('mid-sprint D-pull on the same output', () => {
    test('doltPullBefore without the launch opt-in never re-bootstraps: settle, then DoltDivergedError', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old')], remote: BASE });
        const { opts, settleCalls } = gateFor(member);
        delete opts.flattenRecovery;
        await assert.rejects(() => doltPullBefore('m1', opts), (err) => err instanceof DoltDivergedError);
        assert.equal(bootstrapIndex(member), -1);
        assert.ok(!member.texts().some((t) => /bd export|mv --|Move-Item/.test(t)), member.texts().join('\n'));
        assert.equal(settleCalls.length, 1);
        assert.equal(member.fsx.get('.beads').db.original, true);
    });

    test('flattenRecovery alone (the gate option) is not read by doltPullBefore', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old')], remote: BASE });
        const { opts } = gateFor(member);
        await assert.rejects(() => doltPullBefore('m1', opts), (err) => err instanceof DoltDivergedError);
        assert.equal(bootstrapIndex(member), -1);
    });
});

describe('member beads set-up (existing database) on the same output', () => {
    const setupCommand = (member) => async (cmd, opts) => {
        if (cmd === 'bd dolt remote list --json') return { ok: true, output: JSON.stringify([{ name: 'origin', url: REMOTE }]), error: null };
        if (cmd === 'git rev-parse --show-prefix') return { ok: true, output: '\n', error: null };
        return member.command(cmd, opts);
    };

    test('prune evidence, no local-only work: re-bootstrapped through DoltSync and the set-up succeeds', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old')], remote: BASE });
        const logs = [];
        await setupMemberBeads({
            command: setupCommand(member), member: 'm2', url: REMOTE, hasDb: true,
            memberShell: async () => posix, log: (l) => logs.push(l), sleep: async () => {},
        });
        assert.equal(member.fsx.get('.beads').db.original, false, 're-bootstrapped');
        assert.ok(member.texts().some((t) => /^bd dolt pull/.test(t)), 'the pull went through DoltSync');
        assert.ok(logs.some((l) => l.startsWith(FLATTEN_RECOVERY_WARNING_PREFIX) && l.includes(`'m2'`)), logs.join('\n'));
    });

    test('prune evidence plus local-only work: the typed refusal propagates, the clone untouched', async () => {
        const member = conflictedMember({ local: [...BASE, closedOld('p-old'), issue('p-mine')], remote: BASE });
        const original = member.fsx.get('.beads');
        await assert.rejects(
            () => setupMemberBeads({ command: setupCommand(member), member: 'm2', url: REMOTE, hasDb: true, memberShell: async () => posix, sleep: async () => {} }),
            (err) => err instanceof BeadsFlattenRecoveryRefusedError && err.message.includes('p-mine'),
        );
        assert.strictEqual(member.fsx.get('.beads'), original);
    });

    test('no prune evidence: the clone is put back and the set-up fails on the pull as before', async () => {
        const member = conflictedMember({ local: [...BASE, issue('p-mine')], remote: BASE, pullOutput: ORDINARY_CONFLICT });
        const original = member.fsx.get('.beads');
        await assert.rejects(
            () => setupMemberBeads({ command: setupCommand(member), member: 'm2', url: REMOTE, hasDb: true, memberShell: async () => posix, sleep: async () => {} }),
            (err) => err instanceof BeadsIdentityError && /cannot pull/.test(err.message),
        );
        assert.strictEqual(member.fsx.get('.beads'), original);
        assert.deepEqual([...member.fsx.keys()], ['.beads']);
    });
});

// An IN-SYNC clone (its pull succeeds, exit 0) keeps the rows a prune+flatten
// of the remote deleted; its next push would republish them. The opted-in
// callers (launch gate, member set-up) check it after the successful pull.
describe('in-sync clone after prune + flatten (successful pull)', () => {
    const NO_CHANGES = 'No changes between remotes/origin/main and main';
    /** Real bd 1.3.0 `bd diff --json` row shapes. */
    const KEPT_CLOSED_ROW = { IssueID: 'p-old', DiffType: 'added', OldValue: null, NewValue: { id: 'p-old', status: 'closed' } };
    const MODIFIED_ROW = { IssueID: 'p-1', DiffType: 'modified', OldValue: { id: 'p-1', status: 'open' }, NewValue: { id: 'p-1', status: 'in_progress' } };
    /**
     * A member whose pull succeeds. `ahead`: true (a closed bead the remote
     * lacks), false (No changes), 'modified' (only edits differ) or null
     * (the diff read is unanswered).
     */
    function inSyncMember({ local, remote, ahead = null }) {
        const member = makeMember({ local, remote });
        member.fsx.get('.beads').db.unrelated = false;
        const command = async (cmd, opts) => {
            if (cmd === 'pwd') return { ok: true, output: '/work/m1', error: null };
            if (cmd === 'bd dolt remote list --json') return { ok: true, output: JSON.stringify([{ name: 'origin', url: REMOTE }]), error: null };
            if (cmd === 'git rev-parse --show-prefix') return { ok: true, output: '\n', error: null };
            if (ahead !== null && cmd === 'bd vc status --json') return { ok: true, output: JSON.stringify({ branch: 'main' }), error: null };
            if (ahead !== null && /^bd diff remotes\/origin\/main main --json$/.test(cmd)) {
                const rows = ahead === 'modified' ? [MODIFIED_ROW] : ahead ? [KEPT_CLOSED_ROW] : null;
                return { ok: true, output: rows ? JSON.stringify(rows) : NO_CHANGES, error: null };
            }
            return member.command(cmd, opts);
        };
        return { member, command };
    }
    const setup = (command, logs = []) => setupMemberBeads({
        command, member: 'm2', url: REMOTE, hasDb: true, memberShell: async () => posix, log: (l) => logs.push(l), sleep: async () => {},
    });
    const gate = (command, logs = []) => preflightBeadsHealthGate('m1', {
        command, log: (l) => logs.push(l), checkSyncRemoteConfigured: async () => true, remoteTipFingerprint: false,
        sleep: async () => {}, flattenRecovery: async () => posix,
    });
    const exported = (member) => member.texts().some((t) => /^bd export/.test(t));

    test('member set-up: pruned closed bead kept, clone ahead of the remote -> re-bootstrapped with one warning', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, closedOld('p-old')], remote: BASE, ahead: true });
        const logs = [];
        await setup(command, logs);
        assert.equal(member.fsx.get('.beads').db.original, false, 're-bootstrapped');
        assert.ok([...member.fsx.keys()].some((k) => k.startsWith(FLATTEN_BACKUP_PREFIX)), 'backup kept');
        assert.equal(logs.filter((l) => l.startsWith(FLATTEN_RECOVERY_WARNING_PREFIX)).length, 1, logs.join('\n'));
    });

    test('launch gate: same clone is recovered (recovered:true)', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, closedOld('p-old')], remote: BASE, ahead: true });
        const res = await gate(command);
        assert.equal(res.recovered, true);
        assert.equal(member.fsx.get('.beads').db.original, false);
    });

    test('member set-up: prune evidence plus local-only work -> typed refusal, clone untouched', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, closedOld('p-old'), issue('p-mine')], remote: BASE, ahead: true });
        const original = member.fsx.get('.beads');
        await assert.rejects(() => setup(command), (err) => err instanceof BeadsFlattenRecoveryRefusedError && err.message.includes('p-mine'));
        assert.strictEqual(member.fsx.get('.beads'), original);
    });

    test('a plain fast-forward (nothing ahead of the remote) runs no bootstrap comparison', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, closedOld('p-old')], remote: BASE, ahead: false });
        await setup(command);
        assert.equal(exported(member), false, member.texts().join('\n'));
        assert.equal(bootstrapIndex(member), -1);
        assert.equal(member.fsx.get('.beads').db.original, true);
    });

    test('unreadable diff (ahead unknown): the clone is left untouched and the skip is logged', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, closedOld('p-old')], remote: BASE, ahead: null });
        const original = member.fsx.get('.beads');
        const logs = [];
        await setup(command, logs);
        assert.equal(exported(member), false, member.texts().join('\n'));
        assert.equal(bootstrapIndex(member), -1);
        assert.strictEqual(member.fsx.get('.beads'), original);
        assert.equal(member.fsx.get('.beads').db.original, true);
        assert.ok(logs.some((l) => /could not tell whether the clone holds closed beads/.test(l)), logs.join('\n'));
        const res = await gate(command);
        assert.notEqual(res.recovered, true);
        assert.strictEqual(member.fsx.get('.beads'), original);
    });

    test('ahead with edits only (modified rows): no bootstrap comparison runs', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, closedOld('p-old')], remote: BASE, ahead: 'modified' });
        const original = member.fsx.get('.beads');
        await setup(command);
        await gate(command);
        assert.equal(exported(member), false, member.texts().join('\n'));
        assert.equal(bootstrapIndex(member), -1);
        assert.strictEqual(member.fsx.get('.beads'), original);
    });

    test('ahead but no prune evidence (ordinary merge): the clone is left untouched', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, issue('p-mine')], remote: BASE, ahead: true });
        const original = member.fsx.get('.beads');
        await setup(command);
        assert.strictEqual(member.fsx.get('.beads'), original);
        assert.equal(member.fsx.get('.beads').db.original, true);
    });

    test('mid-sprint D-pull (no flattenConflictRecovery) never runs the check', async () => {
        const { member, command } = inSyncMember({ local: [...BASE, closedOld('p-old')], remote: BASE });
        const res = await doltPullBefore('m1', {
            command, log: () => {}, checkSyncRemoteConfigured: async () => true, remoteTipFingerprint: false, sleep: async () => {},
        });
        assert.equal(res.ok, true);
        assert.equal(exported(member), false);
        assert.equal(member.fsx.get('.beads').db.original, true);
    });
});

describe('parseBdDiffKeptClosed (in-sync prune+flatten suspicion)', () => {
    const row = (DiffType, status) => ({ IssueID: 'p-1', DiffType, OldValue: null, NewValue: status === undefined ? { id: 'p-1' } : { id: 'p-1', status } });
    test('No changes and edit-only or open-added diffs are not suspect', () => {
        assert.equal(parseBdDiffKeptClosed('No changes between remotes/origin/main and main'), false);
        assert.equal(parseBdDiffKeptClosed('[]'), false);
        assert.equal(parseBdDiffKeptClosed(JSON.stringify([row('modified', 'closed'), row('added', 'open'), row('removed', 'closed')])), false);
    });
    test('a closed bead the remote lacks, an unknown row shape or an unreadable status is suspect', () => {
        assert.equal(parseBdDiffKeptClosed(JSON.stringify([row('modified', 'open'), row('added', 'closed')])), true);
        assert.equal(parseBdDiffKeptClosed(JSON.stringify([{ id: 'x' }])), true);
        assert.equal(parseBdDiffKeptClosed(JSON.stringify([row('renamed', 'open')])), true);
        assert.equal(parseBdDiffKeptClosed(JSON.stringify([row('added')])), true);
    });
    test('unparseable output is unknown', () => {
        assert.equal(parseBdDiffKeptClosed('error: boom'), null);
        assert.equal(parseBdDiffKeptClosed('{"a":1}'), null);
        assert.equal(parseBdDiffKeptClosed(''), null);
    });
});
