// A doer retry after a salvage starts FROM the salvaged work, driven against a
// REAL git repository.
//
// THE BUG. A retried doer dispatch hard-resets the member checkout onto the
// remote tip. salvageBeforeReset() already pins the killed attempt's
// unpublished commits and uncommitted tracked edits on a local
// fleet-salvage/<branch-slug>/<short-sha> ref first, but the retry then
// started from the bare remote tip with no mention of that ref, so every
// retry threw the prior attempt's work away and started over.
//
// THE FIX UNDER TEST. With restoreSalvage (set by withGitSync together with
// resumeOntoRemoteTip, i.e. only on a doer retry), syncMemberBefore re-applies
// the salvage on the fresh tip as staged, uncommitted changes
// (restoreSalvageAfterReset), keeps the ref, and hands a notice to the
// dispatch; dispatchRole appends it to the retry prompt. A restore conflict is
// cleaned back to the bare tip (never left mid-merge), logged, and the notice
// instead tells the agent to restore the ref itself.
//
// HOW. helpers/git-repo-fixture.mjs stands up a bare origin, a member clone
// and a peer clone in one temp dir (no network, no credentials, hermetic git
// config); its command() runs every composed git string verbatim in the
// member clone. The end-to-end tests drive the real dispatch ladder
// (dispatchRole, 'doer' row) through the real withGitSync bracket, with only
// agent() scripted: attempt 1 leaves work behind and drops its transport,
// attempt 2 is the retry under test.
//
// HOST GATING: a host without a usable git skips WITH THE REASON attached.
//
// ASCII only.

import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { dispatchRole } from '../fleet-sprint/dispatch-role.mjs';
import { createSyncBrackets, createGitSync } from '../fleet-sprint/git-sync.mjs';
import { GitSyncError } from '../fleet-sprint/errors.mjs';
import {
    syncMemberBefore,
    syncMemberAfter,
    syncMemberAfterOrdered,
    isNoMutationDispatchFailure,
} from '../fleet-sprint/runner.js';
import { createGitRepoFixture, probeGitRepoFixtureSupport } from './helpers/git-repo-fixture.mjs';
import { ROLE_CALL_OPTS, createRecordingCtx, transportError } from './helpers/dispatch-role-harness.mjs';

const support = probeGitRepoFixtureSupport();
if (!support.ok) {
    console.error(`[retry-salvage-carry-real-repo] DEGRADED -- real-git salvage carry coverage did NOT run on this host: ${support.reason}`);
}

const SALVAGE_PREFIX = 'fleet-salvage/';

describe('doer retry after a salvage starts from the salvaged work (real git, no network)', { skip: support.ok ? false : support.reason }, () => {
    let fixture = null;
    let priorInstantBackoff;

    before(() => {
        priorInstantBackoff = process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF;
        process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF = '1';
    });

    after(() => {
        if (priorInstantBackoff === undefined) delete process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF;
        else process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF = priorInstantBackoff;
    });

    afterEach(() => {
        if (!fixture) return;
        const { root } = fixture;
        // Nothing may land outside the fixture's own temp dir: real git's
        // HOME/XDG/global config are redirected into it, so anything it wrote
        // for a "user" is enumerable here, and then the whole tree goes.
        const unexpected = fixture.homeEntries().filter((e) => !['.config', '.gitconfig', '.gitconfig-system'].includes(e));
        assert.deepEqual(unexpected, [], `real git wrote unexpected entries into the sandbox HOME: ${JSON.stringify(unexpected)}`);
        fixture.cleanup();
        assert.equal(fs.existsSync(root), false, 'the fixture temp dir is fully removed');
        fixture = null;
    });

    function readIn(rel) {
        const abs = path.join(fixture.clonePath, rel);
        return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : null;
    }
    function gitDir() {
        return fixture.gitSetup(['rev-parse', '--absolute-git-dir']).stdout.trim();
    }
    function unmergedPaths() {
        return fixture.gitSetup(['ls-files', '--unmerged']).stdout.trim();
    }
    /** Mid-merge state of any kind the restore could have left behind. */
    function midMergeMarkers() {
        const dir = gitDir();
        return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
            .filter((f) => fs.existsSync(path.join(dir, f)));
    }

    function makeGitSync(log) {
        return createGitSync({
            brackets: createSyncBrackets(),
            command: fixture.command,
            log,
            branch: fixture.branch,
            args: {},
            agent: undefined,
            doltPushMutex: undefined,
            sprintId: 'sprint-salvage-carry',
            onAuthFailure: undefined,
            resolveMemberProvider: undefined,
            ensureVcsAuthFresh: async () => {},
            syncMemberBefore,
            syncMemberAfter,
            syncMemberAfterOrdered,
            isNoMutationDispatchFailure,
        });
    }

    /**
     * The real doer ladder through the real bracket. `killedAttempt` runs as
     * attempt 1 (it leaves work in the checkout, then its transport drops);
     * `retryAttempt` runs as attempt 2 and sees the checkout the retry got.
     */
    async function runDoerRetry({ killedAttempt, retryAttempt }) {
        const logs = [];
        const { ctx, rec } = createRecordingCtx({
            responses: [
                async () => { killedAttempt(); return transportError('connection dropped mid-turn'); },
                async (entry) => retryAttempt(entry),
            ],
        });
        ctx.log = (m) => { logs.push(String(m)); rec.logs.push(m); };
        const gitSync = makeGitSync((m) => logs.push(String(m)));
        ctx.withGitSync = (member, pushCode, dispatchFn, options) => gitSync.withGitSync(member, pushCode, dispatchFn, options);
        const result = await dispatchRole(ctx, 'doer', ROLE_CALL_OPTS.doer);
        return { result, rec, logs };
    }

    test('unpublished commit + uncommitted tracked edit: the retry checkout contains both, its prompt says so, and the salvage ref survives', async () => {
        fixture = createGitRepoFixture({ member: 'carry-member', prefix: 'salvage-carry-1-' });
        let killedCommit = null;
        let seen = null;

        const { result, rec, logs } = await runDoerRetry({
            killedAttempt: () => {
                killedCommit = fixture.memberCommit('recorded-fixture', 'hours of re-recorded fixture');
                fixture.memberWriteFile('README.md', 'seed\nuncommitted tracked edit');
            },
            retryAttempt: (entry) => {
                seen = {
                    prompt: entry.prompt,
                    head: fixture.localTip(),
                    readme: readIn('README.md'),
                    fixtureFile: readIn('recorded-fixture.txt'),
                    refs: fixture.localBranchesUnder(SALVAGE_PREFIX),
                    markers: midMergeMarkers(),
                };
                // The retry finishes the work and commits it, as a doer would
                // (--allow-empty only so a regression surfaces at the content
                // assertions below rather than at this setup step).
                fixture.gitSetup(['commit', '-q', '--allow-empty', '-m', 'resume the salvaged work']);
                return 'dispatch ok';
            },
        });

        assert.equal(rec.dispatches.length, 2, 'one killed attempt and one retry');

        // The retry started from the published tip WITH the salvaged work.
        assert.equal(seen.fixtureFile, 'hours of re-recorded fixture\n', 'the unpublished commit\'s file is present in the retry checkout');
        assert.equal(seen.readme, 'seed\nuncommitted tracked edit\n', 'the uncommitted tracked edit is present in the retry checkout');
        assert.equal(seen.head, fixture.seedSha, 'the retry starts on the remote tip (HEAD was reset, not moved onto a salvage commit)');
        assert.ok(result.ok, `the retry succeeds: ${JSON.stringify(result.error && result.error.message)}`);
        assert.deepEqual(seen.markers, [], 'the checkout is not mid-merge');

        // The salvage ref existed when the retry began and still exists after.
        assert.equal(seen.refs.length, 1, `exactly one salvage ref at retry start: ${JSON.stringify(seen.refs)}`);
        const ref = seen.refs[0];
        assert.deepEqual(fixture.localBranchesUnder(SALVAGE_PREFIX), [ref], 'the salvage ref is kept after the retry');
        assert.equal(fixture.isAncestor(killedCommit, ref), true, 'the ref still reaches the killed commit');

        // The retry prompt names the restore and the backup ref.
        assert.ok(seen.prompt.startsWith('DOER PROMPT'), 'the caller prompt still opens the dispatch');
        assert.ok(seen.prompt.includes('WORK RESTORED FROM AN INTERRUPTED ATTEMPT'), `the retry prompt says the work was restored: ${seen.prompt}`);
        assert.ok(seen.prompt.includes(`'${ref}'`), 'the retry prompt names the salvage ref');
        assert.ok(!rec.dispatches[0].prompt.includes('INTERRUPTED ATTEMPT'), 'the first attempt carries no salvage notice');

        // The retry's commit published the carried work; the ref never did.
        assert.equal(fixture.originFileAt('recorded-fixture.txt'), 'hours of re-recorded fixture', 'the carried commit content reached origin through the retry');
        assert.equal(fixture.originFileAt('README.md'), 'seed\nuncommitted tracked edit', 'the carried edit reached origin through the retry');
        assert.deepEqual(fixture.originRefNames().filter((r) => r.includes('fleet-salvage')), [], 'the salvage ref is never pushed');
        assert.ok(logs.some((l) => l.includes('Retry salvage restore') && l.includes(ref)), `the restore is logged: ${JSON.stringify(logs)}`);
    });

    test('a forced restore conflict: the tree is left clean (no MERGE_HEAD, no unmerged paths) and the retry prompt tells the agent to restore the ref', async () => {
        fixture = createGitRepoFixture({ member: 'conflict-member', prefix: 'salvage-carry-2-' });
        let seen = null;

        const { result, rec, logs } = await runDoerRetry({
            killedAttempt: () => {
                fixture.memberCommitFile('README.md', 'member version of the line', 'member edits README');
                fixture.memberWriteFile('README.md', 'member version, further edited');
                // Another machine published a conflicting change meanwhile.
                fixture.peerPublishFile('README.md', 'peer version of the line', 'peer edits README');
            },
            retryAttempt: (entry) => {
                seen = {
                    prompt: entry.prompt,
                    head: fixture.localTip(),
                    readme: readIn('README.md'),
                    status: fixture.localStatus(),
                    unmerged: unmergedPaths(),
                    markers: midMergeMarkers(),
                    refs: fixture.localBranchesUnder(SALVAGE_PREFIX),
                };
                return 'dispatch ok';
            },
        });

        assert.ok(result.ok, 'the retry still runs: a restore conflict never fails it');
        assert.equal(rec.dispatches.length, 2);
        assert.equal(seen.head, fixture.originTip(), 'the retry starts on the remote tip');
        assert.equal(seen.readme, 'peer version of the line\n', 'the work tree is the bare tip, not a half-merged file');
        assert.equal(seen.status, '', 'no tracked changes and no unmerged paths in the retry checkout');
        assert.equal(seen.unmerged, '', 'git ls-files --unmerged is empty');
        assert.deepEqual(seen.markers, [], 'no MERGE_HEAD (or any other in-progress state) is left behind');

        assert.equal(seen.refs.length, 1, 'the salvage ref exists when the retry begins');
        const ref = seen.refs[0];
        assert.equal(fixture.localFileAt(ref, 'README.md'), 'member version, further edited', 'the ref still carries the killed attempt\'s work');
        assert.deepEqual(fixture.localBranchesUnder(SALVAGE_PREFIX), [ref], 'the ref is kept');

        assert.ok(seen.prompt.includes('UNRESTORED WORK FROM AN INTERRUPTED ATTEMPT'), `the prompt falls back to the restore instruction: ${seen.prompt}`);
        assert.ok(seen.prompt.includes(`git merge --squash --ff ${ref}`), 'the prompt gives the exact restore command for the ref');
        assert.ok(logs.some((l) => l.includes('could not re-apply') && l.includes(ref)), `the conflict is logged: ${JSON.stringify(logs)}`);
    });

    test('a second failure salvages again to a NEW ref and leaves the first intact', async () => {
        fixture = createGitRepoFixture({ member: 'twice-member', prefix: 'salvage-carry-3-' });
        const opts = { command: fixture.command, branch: fixture.branch, resetToRemoteTip: true, restoreSalvage: true };

        // First killed attempt, first retry sync.
        fixture.memberCommit('first-attempt', 'first attempt work');
        fixture.memberWriteFile('README.md', 'seed\nfirst attempt edit');
        const first = await syncMemberBefore(fixture.member, opts);
        assert.equal(first.salvageRestore && first.salvageRestore.status, 'restored');
        const firstRef = first.salvageRef;
        const firstSha = fixture.localRev(`refs/heads/${firstRef}`);
        assert.deepEqual(fixture.localBranchesUnder(SALVAGE_PREFIX), [firstRef]);

        // The retry adds more work, then is killed too.
        fixture.memberWriteFile('second.txt', 'second attempt work');
        fixture.gitSetup(['add', '--', 'second.txt']);
        const second = await syncMemberBefore(fixture.member, opts);

        assert.equal(second.salvageRestore && second.salvageRestore.status, 'restored');
        assert.notEqual(second.salvageRef, firstRef, 'the second salvage gets its own ref');
        assert.deepEqual(fixture.localBranchesUnder(SALVAGE_PREFIX), [firstRef, second.salvageRef].sort(), 'both refs exist');
        assert.equal(fixture.localRev(`refs/heads/${firstRef}`), firstSha, 'the first ref was not overwritten');
        assert.equal(readIn('first-attempt.txt'), 'first attempt work\n', 'the first attempt\'s work is still carried');
        assert.equal(readIn('README.md'), 'seed\nfirst attempt edit\n');
        assert.equal(readIn('second.txt'), 'second attempt work\n', 'the second attempt\'s work is carried too');
        assert.equal(fixture.localTip(), fixture.seedSha, 'the sprint branch never moved');
    });

    test('restore is opt-in: a plain resetToRemoteTip (e.g. a bible-commit retry) still leaves the bare remote tip', async () => {
        fixture = createGitRepoFixture({ member: 'optin-member', prefix: 'salvage-carry-4-' });
        fixture.memberCommit('unpublished', 'unpublished work');
        fixture.memberWriteFile('README.md', 'seed\nedit');

        const res = await syncMemberBefore(fixture.member, { command: fixture.command, branch: fixture.branch, resetToRemoteTip: true });

        assert.equal(res.salvageRestore, undefined, 'no restore without restoreSalvage');
        assert.equal(readIn('README.md'), 'seed\n');
        assert.equal(readIn('unpublished.txt'), null);
        assert.equal(fixture.commandsOf('git merge --squash').length, 0);
    });

    test('salvage failure still fails closed: GitSyncError, no reset and no restore attempt', async () => {
        fixture = createGitRepoFixture({ member: 'failclosed-member', prefix: 'salvage-carry-5-' });
        const c1 = fixture.memberCommit('unpublished', 'unpublished work');
        fixture.memberWriteFile('README.md', 'seed\nedit');
        const failingStash = async (cmd, o) => {
            if (/stash create/.test(cmd)) {
                fixture.calls.push({ cmd, opts: o });
                return { ok: false, output: '', error: 'fatal: simulated stash failure' };
            }
            return fixture.command(cmd, o);
        };

        await assert.rejects(
            syncMemberBefore(fixture.member, { command: failingStash, branch: fixture.branch, resetToRemoteTip: true, restoreSalvage: true }),
            (err) => err instanceof GitSyncError && /Retry salvage/.test(err.message),
        );
        assert.equal(fixture.commandsOf('git reset --hard').length, 0, 'no reset');
        assert.equal(fixture.commandsOf('git merge --squash').length, 0, 'no restore');
        assert.equal(fixture.localTip(), c1);
        assert.equal(readIn('README.md'), 'seed\nedit\n');
    });
});
