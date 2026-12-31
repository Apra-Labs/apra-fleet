import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runEnsureSprintBranchPhase } from '../fleet-sprint/phases/ensure-sprint-branch.mjs';

// Drives the phase with a fake command(). Behaviour of the fake mirrors the
// real one: a non-ok result throws unless failSoft is set.
// NOTE: reverting the heal in ensure-sprint-branch.mjs makes the "unmerged ->
// add, stash, checkout" test fail (no `git add -A` / stash in the sequence).
const BRANCH = 'sprint/x';
const UNMERGED = `100644 aaa 1\ta.txt\n100644 bbb 2\ta.txt\n100644 ccc 3\ta.txt\n100644 ddd 2\tdir/b.txt\n`;

function run({ lsFiles = [''], present = [], failOn = null, members = ['m1'] } = {}) {
    const cmds = [];
    const logs = [];
    let lsCall = 0;
    const command = async (cmd, opts = {}) => {
        cmds.push(cmd);
        let res = { ok: true, output: '', error: '' };
        if (cmd === 'git ls-files -u') {
            res.output = lsFiles[Math.min(lsCall++, lsFiles.length - 1)];
        } else if (cmd.startsWith('git rev-parse -q --verify ')) {
            res.ok = present.includes(cmd.split(' ').pop());
        } else if (cmd.startsWith('git rev-parse --verify --quiet refs/heads/')) {
            res.ok = false; // no local branch -> fresh checkout
        } else if (cmd.startsWith('git fetch origin ' + BRANCH)) {
            res.ok = false; res.error = "fatal: couldn't find remote ref " + BRANCH;
        }
        if (failOn && failOn.test(cmd)) res = { ok: false, output: '', error: 'boom' };
        if (!res.ok && !opts.failSoft) throw new Error(res.error || 'command failed');
        return res;
    };
    const phaseArgs = {
        command, log: (m) => logs.push(m), group() {}, phase() {}, endGroup() {}, publishState() {},
        branchEnsureMembers: members,
        validated: { branch: BRANCH, baseBranch: 'main', goal: 'g', maxCycles: 1 },
    };
    return { cmds, logs, go: () => runEnsureSprintBranchPhase(phaseArgs) };
}
const idx = (cmds, pred) => cmds.findIndex(pred);

test('unmerged index -> add -A, named stash, then checkout; WARN names member and paths', async () => {
    const r = run({ lsFiles: [UNMERGED, ''] });
    await r.go();
    const add = idx(r.cmds, (c) => c === 'git add -A');
    const stash = idx(r.cmds, (c) => c.startsWith('git stash push -u -m "fleet-sprint[sprint/x] auto-stash of unmerged (conflicted) files before branch ensure"'));
    const checkout = idx(r.cmds, (c) => c.startsWith('git checkout -B'));
    assert.ok(add >= 0 && stash > add && checkout > stash, JSON.stringify(r.cmds));
    const warn = r.logs.find((l) => l.startsWith('WARN'));
    assert.ok(warn && warn.includes("'m1'") && warn.includes('a.txt') && warn.includes('dir/b.txt'), String(warn));
    assert.equal(r.cmds.filter((c) => c === 'git ls-files -u').length, 2);
});

test('MERGE_HEAD present -> git merge --quit after the stash; absent -> no quit command', async () => {
    const withMerge = run({ lsFiles: [UNMERGED, ''], present: ['MERGE_HEAD'] });
    await withMerge.go();
    const stash = idx(withMerge.cmds, (c) => c.startsWith('git stash push'));
    const quit = idx(withMerge.cmds, (c) => c === 'git merge --quit');
    assert.ok(quit > stash && stash >= 0, JSON.stringify(withMerge.cmds));
    assert.ok(idx(withMerge.cmds, (c) => c.startsWith('git checkout -B')) > quit);

    const without = run({ lsFiles: [UNMERGED, ''] });
    await without.go();
    assert.ok(!without.cmds.some((c) => /--quit$/.test(c)), JSON.stringify(without.cmds));
});

test('REBASE_HEAD and CHERRY_PICK_HEAD present -> matching quit commands', async () => {
    const r = run({ lsFiles: [UNMERGED, ''], present: ['REBASE_HEAD', 'CHERRY_PICK_HEAD'] });
    await r.go();
    assert.ok(r.cmds.includes('git rebase --quit') && r.cmds.includes('git cherry-pick --quit'));
    assert.ok(!r.cmds.includes('git merge --quit'));
});

test('still-unmerged after heal -> throws naming member, paths, manual fix; no checkout', async () => {
    const r = run({ lsFiles: [UNMERGED, UNMERGED] });
    await assert.rejects(r.go(), (e) =>
        e.message.includes("'m1'") && e.message.includes('a.txt') && e.message.includes('dir/b.txt') &&
        e.message.includes("Manual fix: resolve the conflicts on the member (or 'git add' the conflicted files, then stash them) and relaunch"));
    assert.ok(!r.cmds.some((c) => c.startsWith('git checkout -B')), JSON.stringify(r.cmds));
});

test('stash failure -> throws setup error naming member, paths, manual fix; no checkout', async () => {
    const r = run({ lsFiles: [UNMERGED], failOn: /^git stash push/ });
    await assert.rejects(r.go(), (e) =>
        e.message.includes("'m1'") && e.message.includes('a.txt') && e.message.includes('Manual fix'));
    assert.ok(!r.cmds.some((c) => c.startsWith('git checkout -B')));
});

test('clean index -> exactly one extra command (the ls-files probe), no heal commands', async () => {
    const r = run({ lsFiles: [''] });
    await r.go();
    assert.equal(r.cmds.filter((c) => c === 'git ls-files -u').length, 1);
    const withoutProbe = r.cmds.filter((c) => c !== 'git ls-files -u');
    assert.equal(r.cmds.length, withoutProbe.length + 1);
    assert.ok(!r.cmds.some((c) => c === 'git add -A' || c.startsWith('git stash')));
    assert.ok(!r.logs.some((l) => l.startsWith('WARN')));
    // probe precedes the checkout
    assert.ok(idx(r.cmds, (c) => c === 'git ls-files -u') < idx(r.cmds, (c) => c.startsWith('git checkout -B')));
});

test('heal runs on every ensure-set member', async () => {
    const r = run({ lsFiles: [''], members: ['m1', 'm2'] });
    await r.go();
    assert.equal(r.cmds.filter((c) => c === 'git ls-files -u').length, 2);
});
