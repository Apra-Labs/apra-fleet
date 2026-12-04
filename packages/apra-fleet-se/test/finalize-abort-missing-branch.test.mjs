import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finalizeAbort } from '../fleet-sprint/runner.js';

// finalizeAbort when the sprint branch was never created: the abort-diff
// rev-list fails, the branch probe finds no ref, and the abort finalizes with
// the zero-commit outcome instead of throwing [Abort Finalize Failed].
// Controls: an existing branch with commits still pushes; a rev-list failure
// while the branch DOES exist still throws. Reverting the guard in abort.mjs
// makes the first test fail (a CommandError is thrown).

const BRANCH = 'fleet-sprint/never-created';

function mock({ branchExists, revListFails, commits = 0 }) {
    const cmds = [];
    const command = async (cmd, opts = {}) => {
        cmds.push(cmd);
        const ok = (output) => ({ ok: true, output, error: null });
        const fail = (error) => ({ ok: false, output: '', error });
        if (/^git fetch origin\b/.test(cmd)) return ok('');
        if (/^git rev-list --count\b/.test(cmd)) {
            return revListFails ? fail('fatal: bad revision') : ok(String(commits));
        }
        if (/^git rev-parse --verify --quiet\b/.test(cmd)) return branchExists ? ok('abc123') : fail('');
        if (/^git push\b/.test(cmd)) return ok('pushed');
        if (/^git remote get-url origin\b/.test(cmd)) return ok('file:///mock/bare.git');
        throw new Error(`unexpected command: ${cmd}`);
    };
    return { command, cmds };
}

const run = (m, logs = []) => finalizeAbort({
    error: new Error('aborted early'), branch: BRANCH, baseBranch: 'main', member: 'local',
    command: m.command, log: (x) => logs.push(x),
});

test('never-created branch: zero-commit outcome, no throw', async () => {
    const logs = [];
    const m = mock({ branchExists: false, revListFails: true });
    const out = await run(m, logs);
    assert.deepEqual(out, { prUrl: null, reason: 'zero-commit-abort', pushed: false, commitCount: 0 });
    assert.ok(!m.cmds.some((c) => c.startsWith('git push')), 'nothing is pushed');
    assert.ok(logs.some((l) => l.includes('does not exist')), 'one explanatory log line');
});

test('control: existing branch with commits takes the push path', async () => {
    const m = mock({ branchExists: true, revListFails: false, commits: 3 });
    const out = await run(m);
    assert.equal(out.commitCount, 3);
    assert.equal(out.pushed, true);
    assert.ok(m.cmds.some((c) => c.startsWith(`git push -u origin ${BRANCH}`)));
});

test('control: a rev-list failure with the branch present still throws', async () => {
    const m = mock({ branchExists: true, revListFails: true });
    await assert.rejects(run(m), /Abort Finalize Failed/);
});
