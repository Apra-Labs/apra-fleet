// =============================================================================
// MEMBER SYNC -- the per-member git/dolt sync brackets
// (apra-fleet-3swo.6.10)
// =============================================================================
//
// Moved VERBATIM out of runner.js. This module owns the four bracket entry
// points the orchestrator wraps every dispatch (and every resume) in:
//
//   1. syncMemberBefore() -- G-pull: fetch + ff-only merge (or a reset to the
//      remote tip on a mutating retry) before a member does any work.
//   2. syncMemberAfter() -- G-push: push, with ONE bounded pull-rebase retry
//      and the Tier 2 conflict-resolution dispatch behind it.
//   3. syncMemberAfterOrdered() -- the ordered post-dispatch step: G-push
//      (code) BEFORE D-push (beads), so a bead close can never be published
//      ahead of the code that justifies it.
//   4. resyncReacquiredMember() -- the resume path's unconditional
//      re-reconciliation of ONE member that was just re-acquired.
//
// These are the CALLERS of the git-topology layer (./git-topology.mjs), not
// part of it: every git command they issue goes through runGitStep, and every
// failure they classify goes through resolveGitProviderForClassification.
// git-topology.mjs's own header records that these four deliberately stayed in
// runner.js when it was extracted; they now live here, which is why this
// extraction had to run AFTER that one -- the other order would have forced a
// temporary back-import from runner.js into the new module.
//
// WHY resolveSettleShell did NOT move with them: syncMemberAfterOrdered calls
// it to resolve the member's registered shell before building the dolt-settle
// callback, but it stays DEFINED IN runner.js and is imported back from there
// (see the import below for the anchoring test and the call-site split). It was
// module-private before this extraction and is now merely exported so this
// module can reach it; it is not otherwise part of runner.js's moved surface.
//
// GUARD REGISTRATION: this module is registered in ./guarded-modules.mjs as
// part of this extraction (see that file's STANDING RULE). It carries
// syncMemberAfter's one member_name-bearing command() site -- the Tier 2
// post-resolution `git status --porcelain` read -- and, more importantly, it
// is where syncMemberAfterOrdered now lives, which is the sanctioned wrapper
// unbracketed-push-guard.mjs resolves BY NAME WITHIN A FILE: its bare
// syncMemberAfter()/DoltSync.syncAfter() calls stay sanctioned only because
// the wrapper that contains them travelled here with them.
//
// Dependency-injection stance is unchanged: nothing here does I/O of its own.
// Every git command is issued via an injected command() with an explicit
// `member_name`, and the resume path's git/dolt runners are injected too, so
// unit tests drive all of it with no live fleet.
// =============================================================================

import { GitDivergedError, GitSyncError } from './errors.mjs';
import { runGitStep, createSignInRetry, resolveGitProviderForClassification, isMissingRemoteRefError } from './git-topology.mjs';
import { parseUnmergedPaths, detectAndAbortRebaseConflict, dispatchConflictResolutionAgent } from './conflict-ladder.mjs';
import { DoltSync } from './dolt-sync.mjs';
import { buildSettleCallback } from './dolt-settle.mjs';
import { decideEnsureBranchAction } from './branch-ensure.mjs';
// resolveSettleShell stays in runner.js: test/sprint-state.test.mjs anchors it
// there by symbol ('resolveSettleShell must still exist in runner.js'), and six
// of its seven call sites are runner.js's own orchestrator-side settle brackets.
// This is the same runner.js back-import abort.mjs, prompts.mjs and worklists.mjs
// already use; nothing here touches it at module-evaluation time, so the cycle
// resolves through the hoisted function declaration at call time.
import { resolveSettleShell } from './runner.js';

// ---------------------------------------------------------------------------
// Orchestrator-bracketed git sync helpers
// ---------------------------------------------------------------------------
//
// Stance: SINGLE-WRITER TOKEN PASSING. The writer pushes, then the next reader
// pulls, so every intra-sprint git merge is fast-forward BY CONSTRUCTION. A
// non-FF result is therefore not a merge to resolve -- it is proof the
// invariant is already broken, so it is a HARD, TYPED error
// (GitDivergedError), never auto-resolved.
//
// Every bracket must fail-soft-with-retry in a way that DISTINGUISHES
// transient-retry (network unreachable, an index/ref lock) from diverged-abort
// (non-FF, unmerged/conflicted paths). A diverged state must NEVER be retried
// blindly. classifyGitFailure() is that classifier -- it moved to
// ./git-topology.mjs with runGitStep (apra-fleet-3swo.6.3); the two failure
// classes surface as two distinct WorkflowError subclasses (GitSyncError vs
// GitDivergedError) so callers and tests can assert them apart.
//
// Every git command is issued via the injected command() with an explicit
// `member_name` -- agents never run sync themselves; the orchestrator brackets
// each dispatch. `command` is dependency-injected so unit tests can drive these
// helpers with a mock command() and no live fleet.

// isMissingRemoteRefError() moved to ./git-topology.mjs so runGitStep can skip
// the auth self-heal for a missing remote ref (apra-fleet-ta3); re-exported
// here for existing importers.
export { isMissingRemoteRefError };

/**
 * G-pull: bring `member` up to the shared branch tip before it does any work --
 * `git fetch` then `git merge --ff-only`. Because of single-writer token
 * passing this merge is fast-forward by construction; a non-FF result is a
 * distinct typed GitDivergedError (NOT a generic failure), never auto-merged.
 * Transient (network/lock) failures are retried up to `maxTransientRetries`;
 * divergence is never retried.
 *
 * Every git command is issued via the injected command() with an explicit
 * member_name.
 *
 * An optional injected `onAuthFailure` is threaded through to runGitStep's
 * bounded one-shot self-heal, since a stale token can break a pull as easily as
 * a push.
 *
 * An optional `resetToRemoteTip` (default false) changes the pull half from
 * `git merge --ff-only` to `git reset --hard <remote>/<branch>` so a RETRIED
 * doer dispatch resumes on the published tip instead of failing on (or
 * re-committing over) a divergence its own prior attempt left behind. It must
 * only be set on a retry that may have mutated state (withGitSync's
 * resumeOntoRemoteTip); omitting it keeps the ff-only-merge behaviour for every
 * first attempt. Before the reset, any unpublished local commits and
 * uncommitted tracked changes are pinned on a local fleet-salvage/ side ref
 * (see salvageBeforeReset); if that fails, no reset happens.
 *
 * An optional `restoreSalvage` (default false, only meaningful together with
 * `resetToRemoteTip`) carries that salvaged work INTO the retry: after the
 * reset, restoreSalvageAfterReset() re-applies it on the fresh tip as staged,
 * uncommitted changes, leaving the fleet-salvage/ ref in place. A restore
 * conflict is cleaned back to the bare tip, logged, and reported so the retry
 * prompt carries an explicit instruction to restore the ref itself. The result
 * then carries `salvageRestore: { status: 'restored'|'conflict', ref, notice }`.
 *
 * apra-fleet-417.7: an optional injected `resolveMemberProvider` (see
 * createMemberVcsProviderResolver) is resolved ONCE at the top of this call
 * and threaded into every runGitStep call below, so a G-pull auth failure for
 * a non-GitHub member classifies via that member's own provider chain.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, maxTransientRetries?: number, remote?: string, branch?: string, onAuthFailure?: Function, resetToRemoteTip?: boolean, restoreSalvage?: boolean, resolveMemberProvider?: (member: string) => Promise<string|undefined> }} opts
 * @returns {Promise<{ ok: true, member: string, salvageRef?: string, salvageRestore?: { status: 'restored'|'conflict', ref: string, notice: string, error?: string } }>}
 */
export async function syncMemberBefore(member, opts = {}) {
    const { command, log = () => {}, maxTransientRetries = 1, remote = 'origin', branch, onAuthFailure, resetToRemoteTip = false, restoreSalvage = false, resolveMemberProvider } = opts;
    if (typeof command !== 'function') {
        throw new Error("syncMemberBefore requires an injected command() in opts");
    }
    const provider = await resolveGitProviderForClassification(resolveMemberProvider, member, log);

    const fetchCmd = branch ? `git fetch ${remote} ${branch}` : `git fetch ${remote}`;
    const fetch = await runGitStep({
        command, member, cmd: fetchCmd,
        label: `G-pull fetch for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
    });
    if (!fetch.ok) {
        // A brand-new sprint branch created locally from base, before its
        // first G-push, makes this fetch fail with "couldn't find remote ref
        // <branch>". That is a benign, expected state: there is nothing on the
        // remote to pull, so the bracket's pull half is a no-op, not an error.
        // Only this precise git message may be treated as
        // branch-doesn't-exist; anything else must still surface.
        if (isMissingRemoteRefError(fetch.error)) {
            log(`[Sync] G-pull for member '${member}': branch '${branch}' does not exist on '${remote}' yet (not pushed); skipping pull (nothing to sync down).`);
            return { ok: true, member };
        }
        // A fetch cannot "diverge" -- any failure here is transient-exhausted
        // or unknown; surface it as a (non-diverged) sync error.
        throw new GitSyncError(
            `[Sync] G-pull fetch failed for member '${member}': ${fetch.error}`,
            { member, gitOutput: fetch.error },
        );
    }

    // On a RETRIED dispatch whose prior attempt was not provably a no-mutation
    // failure (it may have committed and/or pushed its streak), `git merge
    // --ff-only` is the wrong recovery: if the prior attempt pushed and the
    // local tip then diverged with a re-implemented duplicate commit, the
    // ff-only merge raises GitDivergedError and the streak can NEVER resume,
    // because every subsequent push/merge fails non-fast-forward. Hard-resetting
    // onto the freshly fetched remote tip makes the retry resume ON TOP of
    // already-published work instead of re-committing it. Only the code checkout
    // is touched (beads live in a separate Dolt clone). A concrete branch is
    // required to name a remote tip; without one this falls through to the
    // ff-only merge below.
    //
    // SALVAGE FIRST (GitHub #716). The reset must never be the only copy of
    // the prior attempt's work: a stall kill or a transport drop can leave real
    // unpublished commits and uncommitted tracked edits behind. Before every
    // reset, salvageBeforeReset() pins them on a LOCAL side ref
    // (fleet-salvage/<branch-slug>/<short-sha>) without moving the sprint
    // branch, staging anything, or touching untracked files. If the salvage
    // cannot be completed the reset does not run (fail closed).
    if (resetToRemoteTip && branch) {
        const resetTarget = `${remote}/${branch}`;
        const salvage = await salvageBeforeReset(member, { command, log, remote, branch });
        const reset = await runGitStep({
            command, member, cmd: `git reset --hard ${resetTarget}`,
            label: `G-pull reset-to-remote-tip for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
        });
        if (!reset.ok) {
            const salvageNote = salvage ? ` The prior work is also saved on local ref '${salvage.ref}'.` : '';
            throw new GitSyncError(
                `[Sync] G-pull reset-to-remote-tip failed for member '${member}'; the local branch was left at its prior tip.${salvageNote} ${reset.error}`,
                { member, gitOutput: reset.error, details: salvage ? { salvageRef: salvage.ref } : undefined },
            );
        }
        log(`[Sync] G-pull for member '${member}': hard-reset local branch onto '${resetTarget}' so a retried dispatch resumes on the published tip instead of re-committing.`);
        if (!salvage) return { ok: true, member };
        // CARRY THE SALVAGE INTO THE RETRY (opt-in: only the doer retry
        // bracket asks for it -- a bible-commit retry reset must NOT re-apply
        // its own rejected commit). See restoreSalvageAfterReset.
        if (!restoreSalvage) return { ok: true, member, salvageRef: salvage.ref };
        const salvageRestore = await restoreSalvageAfterReset(member, { command, log, salvage });
        return { ok: true, member, salvageRef: salvage.ref, salvageRestore };
    }

    const mergeCmd = branch ? `git merge --ff-only ${remote}/${branch}` : 'git merge --ff-only';
    const merge = await runGitStep({
        command, member, cmd: mergeCmd,
        label: `G-pull ff-only merge for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
    });
    if (!merge.ok) {
        if (merge.kind === 'diverged') {
            throw new GitDivergedError(
                `[Sync] G-pull for member '${member}' could not fast-forward -- it has DIVERGED from the shared branch and must not be auto-merged: ${merge.error}`,
                { member, gitOutput: merge.error, operation: 'pull' },
            );
        }
        throw new GitSyncError(
            `[Sync] G-pull ff-only merge failed for member '${member}': ${merge.error}`,
            { member, gitOutput: merge.error },
        );
    }

    return { ok: true, member };
}

// G-push landed check. `git push` exiting 0 is not proof the shared branch
// now carries this member's work (a push reported as success by a transport
// that never delivered it was read as landed). After a push reports success,
// confirm the remote branch CONTAINS the local HEAD: equal tips, or -- when
// another writer pushed on top of ours in the meantime -- a remote tip that
// has our HEAD as an ancestor. Only positive evidence that the branch lacks
// our HEAD fails the push; an inconclusive read (unparseable output, a failed
// fetch, no branch name) keeps the pre-check behavior and is logged.

/** Refs/remotes safe to place in a command string on any member shell. */
const SAFE_GIT_NAME_RE = /^[A-Za-z0-9._/-]+$/;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

function outputOf(res) {
    if (!res || res.ok === false) return null;
    return String((typeof res === 'object' ? res.output : res) ?? '');
}

// ---------------------------------------------------------------------------
// Retry salvage (GitHub #716)
// ---------------------------------------------------------------------------
//
// syncMemberBefore's resetToRemoteTip mode runs `git reset --hard` on a member
// checkout whose prior attempt may have been killed mid-work. That reset must
// never destroy work that exists nowhere else, so salvageBeforeReset() first
// pins it on a LOCAL side ref:
//
//   - `git rev-parse HEAD <remote>/<branch>` and `git rev-list --count` decide
//     whether the local branch has commits the remote tip lacks;
//   - `git stash create` snapshots uncommitted TRACKED changes as a dangling
//     commit WITHOUT touching the index, the work tree or the stash reflog
//     (untracked files -- .env, build output, provider permission files the
//     fleet writes into the work folder -- are excluded by design and are not
//     deleted by `reset --hard` either). The stash commit's first parent is
//     HEAD, so one ref on it reaches both the WIP and every local commit;
//   - `git branch -f fleet-salvage/<branch-slug>/<short-sha> <sha>` creates
//     the ref. The sprint branch itself is never moved, nothing is staged and
//     nothing is committed on it, and the ref is never pushed (every push in
//     this module names the sprint branch explicitly).
//
// Every command is a plain token list: no shell expansion, no revision
// operators beyond `--not`, and every output is parsed here in JavaScript, so
// the same strings run unchanged in a POSIX shell or PowerShell. These local
// commands deliberately do not go through runGitStep: a failure here is never
// a credential problem, so the auth self-heal and transient retries do not
// apply. Any failure or unparseable output throws GitSyncError and the caller
// does not reset (fail closed).

const SALVAGE_REF_PREFIX = 'fleet-salvage';
// Identity for `git stash create` only (it writes a commit object, which needs
// a committer even on a member with no git identity configured). Plain tokens:
// no spaces, no angle brackets, no '@'.
const SALVAGE_IDENTITY_ARGS = '-c user.name=fleet-salvage -c user.email=fleet-salvage.invalid';
const FULL_SHA_LINE_RE = /^[0-9a-f]{40,64}$/i;

/**
 * One local git command of the salvage/restore path on `member`'s checkout.
 * Never throws: a thrown command() or an empty result becomes { ok: false }.
 */
async function runLocalSalvageGit(command, member, cmd, label) {
    let res;
    try {
        res = await command(cmd, { member_name: member, silent: true, failSoft: true, label: `${label} for '${member}'` });
    } catch (err) {
        res = { ok: false, error: (err && err.message) || String(err) };
    }
    return res || { ok: false, error: 'no result' };
}

/** Lines of a command's output, trimmed, blanks dropped. */
function outputLines(text) {
    return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** A single-component ref slug for `branch`: anything outside [A-Za-z0-9_-] becomes '-'. */
export function salvageBranchSlug(branch) {
    const slug = String(branch || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return slug || 'branch';
}

/**
 * Pin a member's unpublished commits and uncommitted tracked changes on a
 * local fleet-salvage/ ref before a reset onto `<remote>/<branch>`. Resolves
 * null when there is nothing to save; throws GitSyncError when the salvage
 * could not be completed (the caller must then not reset).
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, remote: string, branch: string }} opts
 * @returns {Promise<null|{ ref: string, target: string, headSha: string, remoteTipSha: string, ahead: number, stashSha: string|null }>}
 */
export async function salvageBeforeReset(member, { command, log = () => {}, remote, branch }) {
    const remoteRef = `${remote}/${branch}`;
    const fail = (what, output) => {
        throw new GitSyncError(
            `[Sync] Retry salvage for member '${member}' failed (${what}); NOT resetting onto '${remoteRef}', so the local branch and its uncommitted changes are left exactly as they were.${output ? ` Output: ${output}` : ''}`,
            { member, gitOutput: output || null, details: { kind: 'retry-salvage-failed' } },
        );
    };
    const run = (cmd, label) => runLocalSalvageGit(command, member, cmd, label);

    // 1. Local HEAD and the freshly fetched remote tip, in one read.
    const revs = await run(`git rev-parse HEAD ${remoteRef}`, 'Retry salvage: HEAD and remote tip read');
    const revOut = outputOf(revs);
    if (revOut === null) fail(`could not read HEAD and ${remoteRef}`, revs.error);
    const shas = outputLines(revOut).filter((l) => FULL_SHA_LINE_RE.test(l)).map((l) => l.toLowerCase());
    if (shas.length !== 2) fail(`unrecognized output reading HEAD and ${remoteRef}`, revOut.trim());
    const [headSha, remoteTipSha] = shas;

    // 2. Commits on the local branch that the remote tip lacks.
    let ahead = 0;
    if (headSha !== remoteTipSha) {
        const countRes = await run(`git rev-list --count ${headSha} --not ${remoteTipSha}`, 'Retry salvage: unpublished commit count');
        const countOut = outputOf(countRes);
        if (countOut === null) fail('could not count unpublished local commits', countRes.error);
        const countLines = outputLines(countOut).filter((l) => /^\d+$/.test(l));
        if (countLines.length !== 1) fail('unrecognized output counting unpublished local commits', countOut.trim());
        ahead = Number(countLines[0]);
    }

    // 3. Uncommitted tracked changes, as a dangling commit (empty = clean).
    const stashRes = await run(`git ${SALVAGE_IDENTITY_ARGS} stash create`, 'Retry salvage: snapshot of uncommitted tracked changes');
    const stashOut = outputOf(stashRes);
    if (stashOut === null) fail('could not snapshot uncommitted tracked changes', stashRes.error);
    const stashLines = outputLines(stashOut);
    let stashSha = null;
    if (stashLines.length > 0) {
        const found = stashLines.filter((l) => FULL_SHA_LINE_RE.test(l));
        if (found.length !== 1) fail('unrecognized output snapshotting uncommitted tracked changes', stashOut.trim());
        stashSha = found[0].toLowerCase();
    }

    if (ahead === 0 && !stashSha) {
        log(`[Sync] Retry salvage for member '${member}': nothing unpublished to save (no local commits ahead of '${remoteRef}', no uncommitted tracked changes); no side ref created.`);
        return null;
    }

    // 4. The side ref. The sprint branch is not touched.
    const target = stashSha || headSha;
    const slug = salvageBranchSlug(branch);
    const ref = `${SALVAGE_REF_PREFIX}/${slug}/${target.slice(0, 12)}`;
    const branchRes = await run(`git branch -f ${ref} ${target}`, 'Retry salvage: create side ref');
    if (outputOf(branchRes) === null) {
        const text = String(branchRes.error || branchRes.output || '');
        const conflict = text.match(/'refs\/heads\/([^']+)' exists;\s*cannot create/i);
        if (conflict || /cannot lock ref/i.test(text)) {
            const blocking = conflict ? conflict[1] : `${SALVAGE_REF_PREFIX}/${slug}`;
            throw new GitSyncError(
                `[Sync] Retry salvage for member '${member}' could not create side ref '${ref}': an existing ref '${blocking}' blocks that name (a ref cannot be both a branch and a directory of branches). ` +
                `NOT resetting onto '${remoteRef}'; the local branch is unchanged. Inspect it with 'git log ${blocking}', then delete it with 'git branch -D ${blocking}' in that member's work folder and re-run. Output: ${text.trim()}`,
                { member, gitOutput: text || null, details: { kind: 'retry-salvage-ref-conflict', ref, conflictingRef: blocking } },
            );
        }
        fail(`could not create side ref '${ref}'`, text.trim());
    }

    const recovery = [`git log ${ref}`];
    if (ahead > 0) recovery.push(`git cherry-pick ${remoteTipSha}..${headSha}`);
    if (stashSha) recovery.push(`git stash apply ${stashSha}`);
    log(
        `[Sync] Retry salvage for member '${member}': saved ${ahead} unpublished local commit(s)` +
        `${stashSha ? ' and the uncommitted tracked changes' : ''} on local side ref '${ref}' before resetting onto '${remoteRef}'. ` +
        `Recover with: ${recovery.join(' ; ')}. Untracked files are left in place. The side ref is local only and is never pushed.`
    );
    return { ref, target, headSha, remoteTipSha, ahead, stashSha };
}

// ---------------------------------------------------------------------------
// Carrying the salvage into the retry
// ---------------------------------------------------------------------------
//
// DESIGN (chosen over "only tell the retry about the ref"): the engine restores
// the salvaged work onto the fresh checkout itself, and falls back to a prompt
// instruction only when that restore conflicts. A retry that starts from the
// bare remote tip throws away everything the killed attempt did (hours of
// re-recorded fixtures, in the incident that motivated this), and an
// instruction alone relies on the agent noticing and acting on it first.
//
//   - `git merge --squash --ff <salvage-ref>` replays BOTH the unpublished
//     commits and the uncommitted tracked edits (the ref's stash commit sits on
//     top of the commits) onto the fresh tip as staged, uncommitted changes. A
//     squash merge never creates MERGE_HEAD and never moves HEAD, so the sprint
//     branch is untouched and nothing is committed or pushed by the engine;
//     the retry's own commit publishes the work. `--ff` overrides a member's
//     merge.ff=false/only config, which would otherwise refuse --squash or a
//     non-fast-forward. Work the remote tip already carries (a prior attempt
//     that did publish some of it) merges cleanly as identical changes.
//   - The fleet-salvage ref is NEVER deleted here: it stays as the backup the
//     retry has not yet consumed. A second failure salvages the restored state
//     again on a NEW ref (its stash commit differs), leaving the first intact.
//   - A conflict (or any failure: untracked files in the way, a git error) is
//     logged and cleaned back to the bare tip with `git reset --hard
//     <remote tip sha>`, which also clears the squash state. The tree is then
//     verified clean (no unmerged paths, no tracked changes); if it is not,
//     GitSyncError is thrown so no agent is dispatched onto a half-merged tree.
//     The result then carries a notice telling the retry to restore the ref.
//
// The `notice` text is appended to the retry's prompt by dispatchRole (via the
// withGitSync bracket), whichever way the restore went.

/** The retry-prompt notice for a salvage restore outcome. Generic git wording only. */
export function salvageRestoreNotice(status, ref) {
    if (status === 'restored') {
        return 'WORK RESTORED FROM AN INTERRUPTED ATTEMPT: a previous attempt on this work was stopped before it published. ' +
            'The engine restored its unpublished commits and uncommitted tracked changes into this checkout as STAGED, uncommitted ' +
            `changes on top of the current branch tip; a backup copy stays on local ref '${ref}' (do not delete it). ` +
            "Before anything else, inspect them with 'git status' and 'git diff --cached', keep what is correct, and continue from " +
            'there instead of starting over.';
    }
    return 'UNRESTORED WORK FROM AN INTERRUPTED ATTEMPT: a previous attempt on this work was stopped before it published. ' +
        `Its unpublished commits and uncommitted tracked changes are saved on local ref '${ref}', but the engine could not restore ` +
        'them automatically because they conflict with the current branch tip. Before anything else, restore them with ' +
        `'git merge --squash --ff ${ref}', resolve the conflicts it reports, and continue from the restored work instead of ` +
        'starting over. Do not delete that ref.';
}

/**
 * Restore a salvage (as returned by salvageBeforeReset) onto the freshly reset
 * checkout. Resolves { status: 'restored' } or, after cleaning a failed
 * restore back to the bare tip, { status: 'conflict', error }; both carry the
 * ref and the retry-prompt notice. Throws GitSyncError only when a failed
 * restore could not be cleaned back to a clean tree.
 *
 * @param {string} member
 * @param {{ command: Function, log?: Function, salvage: { ref: string, remoteTipSha: string } }} opts
 * @returns {Promise<{ status: 'restored'|'conflict', ref: string, notice: string, error?: string }>}
 */
export async function restoreSalvageAfterReset(member, { command, log = () => {}, salvage }) {
    const { ref, remoteTipSha } = salvage;
    const run = (cmd, label) => runLocalSalvageGit(command, member, cmd, label);
    const unmergedPaths = async (label) => {
        const out = outputOf(await run('git ls-files --unmerged', label));
        return out === null ? null : outputLines(out);
    };

    const merge = await run(`git merge --squash --ff ${ref}`, 'Retry salvage restore: squash-merge the salvage ref');
    let failure = null;
    if (outputOf(merge) === null) {
        failure = String(merge.error || merge.output || 'git merge --squash failed').trim();
    } else {
        const unmerged = await unmergedPaths('Retry salvage restore: unmerged path check');
        if (unmerged === null) failure = 'could not list unmerged paths after the squash merge';
        else if (unmerged.length > 0) failure = `unmerged paths after the squash merge: ${unmerged.join(' | ')}`;
    }
    if (!failure) {
        log(
            `[Sync] Retry salvage restore for member '${member}': re-applied the work saved on local ref '${ref}' onto the fresh tip as staged, uncommitted changes; ` +
            'the ref is kept as a backup. The retry is told to continue from it.'
        );
        return { status: 'restored', ref, notice: salvageRestoreNotice('restored', ref) };
    }

    // Clean back to the bare tip. The salvage ref holds everything, so a hard
    // reset here destroys nothing that exists only in the work tree.
    const reset = await run(`git reset --hard ${remoteTipSha}`, 'Retry salvage restore: clean a failed restore');
    const unmergedAfter = await unmergedPaths('Retry salvage restore: post-clean unmerged path check');
    const statusOut = outputOf(await run('git status --porcelain --untracked-files=no', 'Retry salvage restore: post-clean status'));
    const clean = outputOf(reset) !== null && unmergedAfter !== null && unmergedAfter.length === 0
        && statusOut !== null && outputLines(statusOut).length === 0;
    if (!clean) {
        throw new GitSyncError(
            `[Sync] Retry salvage restore for member '${member}' failed (${failure}) and the checkout could not be cleaned back to '${remoteTipSha}'; ` +
            `NOT dispatching onto a half-restored tree. The prior work is saved on local ref '${ref}'.` +
            `${reset && reset.ok === false && reset.error ? ` Output: ${reset.error}` : ''}`,
            { member, gitOutput: (reset && reset.error) || null, details: { kind: 'retry-salvage-restore-unclean', salvageRef: ref } },
        );
    }
    log(
        `[Sync] Retry salvage restore for member '${member}': could not re-apply local ref '${ref}' onto the fresh tip (${failure}); ` +
        `cleaned the checkout back to '${remoteTipSha}' and the retry prompt now tells the agent to restore that ref itself. The ref is kept.`
    );
    return { status: 'conflict', ref, notice: salvageRestoreNotice('conflict', ref), error: failure };
}

/**
 * Does `remote`/`branch` contain `member`'s local HEAD? Never throws.
 *
 * @param {string} member
 * @param {{ command: Function, remote: string, branch?: string }} opts
 * @returns {Promise<{ status: 'contained'|'not-contained'|'unverified', why?: string, localHead?: string, remoteTip?: string }>}
 */
export async function checkGitPushLanded(member, { command, remote, branch }) {
    if (!branch) return { status: 'unverified', why: 'no branch name to check the push against' };
    if (!SAFE_GIT_NAME_RE.test(branch) || !SAFE_GIT_NAME_RE.test(remote)) return { status: 'unverified', why: 'remote or branch name is outside the safe character set' };
    const run = async (cmd, label) => {
        try {
            return await command(cmd, { member_name: member, silent: true, failSoft: true, label: `${label} for '${member}'` });
        } catch (err) {
            return { ok: false, error: (err && err.message) || String(err) };
        }
    };

    const headOut = outputOf(await run('git rev-parse HEAD', 'G-push landed check: local HEAD read'));
    const localHead = headOut === null ? null : headOut.trim().split(/\r?\n/)[0].trim();
    if (!localHead || !GIT_SHA_RE.test(localHead)) return { status: 'unverified', why: 'could not read the local HEAD' };

    const lsOut = outputOf(await run(`git ls-remote ${remote} refs/heads/${branch}`, 'G-push landed check: remote branch read'));
    if (lsOut === null) return { status: 'unverified', why: `could not read ${remote}/${branch}` };
    let remoteTip = null;
    for (const line of lsOut.split(/\r?\n/)) {
        const m = line.match(/^([0-9a-f]{40,64})\s+(\S+)\s*$/i);
        if (m && m[2] === `refs/heads/${branch}`) { remoteTip = m[1].toLowerCase(); break; }
    }
    if (!remoteTip) {
        if (lsOut.trim() === '') return { status: 'not-contained', localHead, why: `branch '${branch}' does not exist on '${remote}'` };
        return { status: 'unverified', localHead, why: `unrecognized ls-remote output for ${remote}/${branch}` };
    }
    if (remoteTip === localHead.toLowerCase()) return { status: 'contained', localHead, remoteTip };

    // The remote moved past (or away from) our HEAD. Fetch it, then count
    // commits in our HEAD that the remote tip lacks: 0 means contained.
    const fetchRes = await run(`git fetch ${remote} ${branch}`, 'G-push landed check: remote branch fetch');
    if (outputOf(fetchRes) === null) return { status: 'unverified', localHead, remoteTip, why: `could not fetch ${remote}/${branch}: ${fetchRes && fetchRes.error}` };
    const countOut = outputOf(await run(`git rev-list --count ${localHead} --not ${remoteTip}`, 'G-push landed check: containment count'));
    const count = countOut === null ? NaN : Number(countOut.trim());
    if (!Number.isInteger(count)) return { status: 'unverified', localHead, remoteTip, why: 'could not compare the local HEAD with the remote tip' };
    if (count === 0) return { status: 'contained', localHead, remoteTip };
    return { status: 'not-contained', localHead, remoteTip, why: `${remote}/${branch} is at ${remoteTip}, which lacks ${count} commit(s) of the local HEAD ${localHead}` };
}

/**
 * G-push: publish `member`'s committed work to the shared branch after a
 * dispatch -- `git push` with ONE bounded pull-rebase retry. If the
 * push is rejected as non-FF (another writer got there first), do a single
 * `git pull --rebase` and re-push exactly once; if it is STILL rejected, raise
 * a typed GitDivergedError -- the single-writer invariant is violated and the
 * push must never be retried further/blindly. Transient (network/lock)
 * failures are retried up to `maxTransientRetries`; divergence is never
 * retried beyond the one bounded rebase.
 *
 * `pushCode: false` makes this a no-op (a read-only bracket has nothing to
 * publish). Every git command is issued via the injected command() with an
 * explicit member_name.
 *
 * Tier 2 of the git conflict ladder: when the pull-rebase retry hits a REAL
 * content conflict (unmerged paths, not just a plain non-FF race), an optional
 * injected `agent()` gets exactly ONE bounded conflict-resolution-runbook
 * dispatch before this function gives up and throws the typed
 * GitDivergedError. The agent's own claim of success is never trusted: this
 * function mechanically re-checks `git status --porcelain` for a clean tree and
 * then attempts one real re-push; only that observed outcome decides whether
 * Tier 2 resolved the conflict. Omitting `agent` leaves Tier 1 only.
 *
 * An optional injected `onAuthFailure` is threaded through to every runGitStep
 * call below for a bounded one-shot self-heal (call it once, retry the same
 * command once) whenever a step is classified 'auth'.
 *
 * apra-fleet-417.7: an optional injected `resolveMemberProvider` (see
 * createMemberVcsProviderResolver) is resolved ONCE at the top of this call
 * and threaded into every runGitStep call below, so a G-push auth failure for
 * a non-GitHub member classifies via that member's own provider chain.
 *
 * @param {string} member
 * @param {{
 *   command: Function, pushCode?: boolean, log?: Function,
 *   maxTransientRetries?: number, remote?: string, branch?: string,
 *   agent?: Function, resolveConflictModel?: string, onAuthFailure?: Function,
 *   resolveMemberProvider?: (member: string) => Promise<string|undefined>,
 * }} opts
 * @returns {Promise<{ ok: true, member: string, pushed: boolean, rebased: boolean, tier2Resolved?: boolean }>}
 */
export async function syncMemberAfter(member, opts = {}) {
    const {
        command, pushCode = true, log = () => {}, maxTransientRetries = 1, remote = 'origin', branch,
        agent, resolveConflictModel, onAuthFailure, resolveMemberProvider, setUpstream = false,
    } = opts;
    if (typeof command !== 'function') {
        throw new Error("syncMemberAfter requires an injected command() in opts");
    }

    if (!pushCode) {
        return { ok: true, member, pushed: false, rebased: false };
    }
    const provider = await resolveGitProviderForClassification(resolveMemberProvider, member, log);

    // apra-fleet: `setUpstream` (opt-in, default false -- every existing
    // caller's command text is byte-for-byte unchanged) is for Publish PR's
    // push specifically: it needs `-u` to set the tracking branch on a brand
    // new sprint branch's first push, AND that distinct spelling is what lets
    // mock-sprint-publish-push-failure.test.mjs's `gitGhFailurePattern` (and
    // any real-world log grep) target Publish's push in isolation from every
    // OTHER per-dispatch G-push in the same sprint, which all share the plain
    // `git push <remote> <branch>` spelling below.
    const pushCmd = branch ? `git push${setUpstream ? ' -u' : ''} ${remote} ${branch}` : 'git push';

    // A push step reported success: only return success when the remote
    // branch provably carries our HEAD, or the check is inconclusive.
    const confirmLanded = async (result, label) => {
        const verdict = await checkGitPushLanded(member, { command, remote, branch });
        if (verdict.status === 'not-contained') {
            throw new GitSyncError(
                `[Sync] ${label} reported success but the push did NOT land: ${verdict.why}. The member's commits have NOT reached the shared branch.`,
                { member, gitOutput: verdict.why, details: { kind: 'push-not-landed', operation: 'push', localHead: verdict.localHead, remoteTip: verdict.remoteTip } },
            );
        }
        if (verdict.status === 'unverified' && branch) {
            log(`[Sync] ${label} reported success, but whether it landed could not be verified: ${verdict.why}`);
        }
        return result;
    };

    let push = await runGitStep({
        command, member, cmd: pushCmd,
        label: `G-push for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
    });
    if (push.ok) {
        return await confirmLanded({ ok: true, member, pushed: true, rebased: false }, `G-push for member '${member}'`);
    }

    if (push.kind !== 'diverged') {
        // Transient-exhausted or unknown non-FF failure -- not a divergence,
        // so no rebase retry; surface the (non-diverged) sync error.
        throw new GitSyncError(
            `[Sync] G-push for member '${member}' failed: ${push.error}`,
            { member, gitOutput: push.error },
        );
    }

    // Non-FF push: attempt EXACTLY ONE pull --rebase then re-push.
    log(`[Sync] G-push for member '${member}' was rejected as non-fast-forward; attempting a single pull --rebase then one re-push.`);
    const rebaseCmd = branch ? `git pull --rebase ${remote} ${branch}` : 'git pull --rebase';
    const rebase = await runGitStep({
        command, member, cmd: rebaseCmd,
        label: `G-push pull-rebase retry for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
    });
    if (!rebase.ok) {
        // Missing-remote-ref guard (apra-fleet-ta3.3). ROOT CAUSE: the
        // initial push above can be classified 'diverged' even when `remote`
        // has NO such branch at all -- git's non-fast-forward rejection
        // trailers ("failed to push some refs", "[rejected]") are GENERIC:
        // they are also the trailer git prints for other push rejections,
        // and nothing in that first push's own error text can distinguish
        // "the remote branch exists and truly diverged" from "the remote
        // branch does not exist yet". The only place that distinction
        // becomes observable is here: `git pull --rebase` against a
        // nonexistent remote branch fails with the SAME exact, unambiguous
        // "couldn't find remote ref <branch>" message syncMemberBefore
        // already treats as benign (see isMissingRemoteRefError() above) --
        // so this is not a divergence to reconcile, it is a brand-new local
        // branch that has simply never been pushed. Skip the doomed
        // rebase/conflict machinery entirely and retry a plain push, which
        // creates the branch on `remote`.
        if (isMissingRemoteRefError(rebase.error)) {
            log(`[Sync] G-push pull-rebase for member '${member}': branch '${branch}' does not exist on '${remote}' yet (never pushed) -- nothing to rebase against; retrying the push directly to create it.`);
            const createPush = await runGitStep({
                command, member, cmd: pushCmd,
                label: `G-push retry (create missing remote branch) for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
            });
            if (createPush.ok) {
                return await confirmLanded({ ok: true, member, pushed: true, rebased: false }, `G-push retry (create missing remote branch) for member '${member}'`);
            }
            if (createPush.kind === 'diverged') {
                // The branch now exists on the remote -- a concurrent writer
                // must have published it between our rebase attempt and this
                // retry. That IS a genuine divergence; the single-writer
                // invariant is violated and this must not be retried further.
                throw new GitDivergedError(
                    `[Sync] G-push for member '${member}' was rejected on retry after a missing-remote-ref rebase skip -- another writer published '${branch}' first; the single-writer token invariant is violated: ${createPush.error}`,
                    { member, gitOutput: createPush.error, operation: 'push' },
                );
            }
            throw new GitSyncError(
                `[Sync] G-push retry (create missing remote branch) for member '${member}' failed: ${createPush.error}`,
                { member, gitOutput: createPush.error },
            );
        }

        // Tier 1 scripted detection: confirm from git's own porcelain status --
        // not from this failing command's exit code/message classification --
        // whether the rebase actually left unmerged paths, and if so restore a
        // clean tree via `git rebase --abort` BEFORE the typed divergence error
        // below propagates. This is the single Tier 1 -> Tier 2 escalation
        // point.
        const unmergedPaths = await detectAndAbortRebaseConflict({ command, member, log, maxTransientRetries, runGitStep });

        // Tier 2: unmergedPaths.length > 0 means a real content conflict, not
        // just a non-FF race. Attempt exactly ONE bounded agent-with-runbook
        // dispatch (when an agent() was injected) before falling back to the
        // typed GitDivergedError below. Every outcome (agent throws, agent
        // returns, or agent unavailable) is mechanically re-verified against
        // real git state -- never the agent's own claim.
        if (unmergedPaths.length > 0 && typeof agent === 'function') {
            try {
                await dispatchConflictResolutionAgent({
                    agent, member, branch, unmergedPaths, log, model: resolveConflictModel, remote,
                });
            } catch (tier2Err) {
                log(`[Sync] Tier 2 conflict-resolution dispatch for member '${member}' threw and will not be retried (script-first: no further escalation): ${tier2Err.message}`);
            }

            const postTier2Status = await command('git status --porcelain', { member_name: member, silent: true, failSoft: true, label: `Tier 2 post-resolution clean-state check for '${member}'` });
            const stillUnmerged = parseUnmergedPaths(postTier2Status && postTier2Status.output ? postTier2Status.output : '');
            if (stillUnmerged.length === 0) {
                const rePush = await runGitStep({
                    command, member, cmd: pushCmd,
                    label: `G-push after Tier 2 conflict resolution for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
                });
                if (rePush.ok) {
                    const landed = await confirmLanded({ ok: true, member, pushed: true, rebased: true, tier2Resolved: true }, `G-push after Tier 2 conflict resolution for member '${member}'`);
                    log(`[Sync] Tier 2 conflict resolution for member '${member}' succeeded -- working tree clean and the resolved code was pushed.`);
                    return landed;
                }
                log(`[Sync] Tier 2 conflict resolution for member '${member}' left a clean tree but the re-push still failed: ${rePush.error}`);
            } else {
                log(`[Sync] Tier 2 conflict resolution for member '${member}' did not fully resolve -- porcelain still shows unmerged path(s): ${stillUnmerged.join(', ')}. Restoring a clean tree before failing this streak.`);
                await detectAndAbortRebaseConflict({ command, member, log, maxTransientRetries, runGitStep });
            }
        }

        if (rebase.kind === 'diverged' || unmergedPaths.length > 0) {
            throw new GitDivergedError(
                `[Sync] G-push pull-rebase for member '${member}' hit unmergeable divergence (conflict) -- must not be retried blindly: ${rebase.error}`,
                { member, gitOutput: rebase.error, operation: 'push-rebase', details: { unmergedPaths } },
            );
        }
        throw new GitSyncError(
            `[Sync] G-push pull-rebase for member '${member}' failed: ${rebase.error}`,
            { member, gitOutput: rebase.error },
        );
    }

    push = await runGitStep({
        command, member, cmd: pushCmd,
        label: `G-push re-push after rebase for '${member}'`, log, maxTransientRetries, onAuthFailure, provider,
    });
    if (push.ok) {
        return await confirmLanded({ ok: true, member, pushed: true, rebased: true }, `G-push re-push after rebase for member '${member}'`);
    }

    // Still rejected after the one bounded rebase -- diverged, never retried further.
    throw new GitDivergedError(
        `[Sync] G-push for member '${member}' still rejected after one pull-rebase retry -- the single-writer token invariant is violated; refusing to retry further: ${push.error}`,
        { member, gitOutput: push.error, operation: 'push' },
    );
}

/**
 * The ordered post-dispatch sync step every withGitSync() bracket's `finally`
 * runs: G-push (code) BEFORE D-push (beads).
 *
 * For code-writing roles (pushCode:true), G-push MUST succeed before D-push is
 * attempted. If G-push throws at all, D-push is skipped ENTIRELY and the error
 * is rethrown, never swallowed -- closing a bead in dolt while the code that
 * justifies the close never left this member's checkout would advertise an
 * UNREACHABLE CLOSE: a reviewer, or the next streak's G-pull, would see the
 * bead done and find no matching commit on the shared branch.
 *
 * With pushCode:false, syncMemberAfter never touches git and cannot throw, so
 * D-push always still runs.
 *
 * `agent`/`resolveConflictModel` are threaded through to syncMemberAfter's
 * conflict-resolution escalation; `onAuthFailure` is threaded through to BOTH
 * syncMemberAfter and doltPushAfter for their bounded one-shot self-heal.
 *
 * @param {string} member
 * @param {{
 *   command: Function, pushCode?: boolean, pushBeads?: boolean,
 *   log?: Function, mutex?: { acquire: Function, release: Function },
 *   sprintId?: string, branch?: string, maxTransientRetries?: number,
 *   remote?: string, agent?: Function, resolveConflictModel?: string,
 *   onAuthFailure?: Function,
 *   resolveMemberProvider?: (member: string) => Promise<string|undefined>,
 *   args?: { callTool?: Function },
 *   sprintState?: object,
 *   verifyLinks?: (member: string) => Promise<unknown>,
 * }} opts
 * @returns {Promise<{ ok: true, member: string, gPush: object, dPush: object }>}
 */
export async function syncMemberAfterOrdered(member, opts = {}) {
    const {
        command, pushCode = true, pushBeads = true, log = () => {},
        mutex, sprintId, branch, maxTransientRetries = 1, remote = 'origin',
        agent, resolveConflictModel, onAuthFailure, resolveMemberProvider, args, sprintState, verifyLinks,
    } = opts;

    let gPush;
    try {
        gPush = await syncMemberAfter(member, { command, pushCode, log, branch, maxTransientRetries, remote, agent, resolveConflictModel, onAuthFailure, resolveMemberProvider });
    } catch (gPushErr) {
        log(`[Sync] G-push failed for member '${member}' -- skipping D-push and failing this streak rather than advertising an unreachable close (a beads close whose justifying code never reached the shared branch): ${gPushErr.message}`);
        throw gPushErr;
    }

    // EXPLICITLY FATAL (apra-fleet-417.3.1): DoltSync.syncAfter is degraded by
    // default, but this is the post-dispatch bracket -- the member's beads
    // closes must reach the shared remote or the orchestrator's next read sees
    // a bead this streak believes it closed. A silent degrade here would
    // advertise an unreachable close, exactly what the G-push-before-D-push
    // ordering above exists to prevent, and would erase the
    // BEADS_SYNC_CONFLICT terminal reason the dashboard reports.
    //
    // Before that fatal divergence surfaces, run the deterministic settle
    // (settleDoltConflicts, dolt-settle.mjs). It is TOTAL over row-level
    // conflicts -- no gates, no allowlist, no LLM escalation -- and a resolved
    // settle is a VERIFIED recovery, because settle republishes (bd dolt pull
    // + push) and checks the push actually landed before returning. The streak
    // only fails (DoltDivergedError -> BEADS_SYNC_CONFLICT) when settle itself
    // hits an operational failure (no usable dolt binary, the ephemeral server
    // would not start, a SQL statement errored).
    //
    // Notably, the data-loss hazard that forced the old ladder's Path B to be
    // disabled at THIS call site does not exist for settle: it never discards
    // and re-bootstraps a clone, so an arbitrary multi-command dispatch's bead
    // mutations cannot be silently thrown away here. There is no pendingMutation
    // to capture and replay because nothing is ever dropped.
    // Thread this member's REGISTERED shell into dolt-settle the same way
    // the pre-dispatch bracket does (apra-fleet-7dir.16/.24), guarded on
    // `args.callTool` so a caller with no MCP client (mock-sprint scenarios)
    // keeps the pre-shell-aware default.
    const shell = await resolveSettleShell({ args, member, log, sprintState });
    const settle = buildSettleCallback(member, { command, log, shell });
    // verifyLinks: doltPushAfter's verify-before-push hook (invariant H5,
    // parent-link-guard.mjs) -- undefined leaves the push path unchanged.
    const dPush = await DoltSync.syncAfter(member, { command, pushBeads, log, mutex, sprintId, onAuthFailure, fatal: true, settle, verifyLinks });
    return { ok: true, member, gPush, dPush };
}

/**
 * (apra-fleet-p2to.4.2) Re-sync ONE member that was just re-acquired on resume.
 * Runs -- UNCONDITIONALLY, never gated on a "looks unchanged" heuristic -- the
 * same three reconciliation steps a fresh dispatch would rely on, because while
 * this sprint was paused both origin and the beads DB can have moved (another
 * sprint, a human push) on top of the released member:
 *
 *   1. `git fetch` (base branch, then the sprint branch soft -- a brand-new
 *      branch legitimately has no remote ref yet).
 *   2. The pure decideEnsureBranchAction() probe: fetch outcome + a local-branch
 *      existence probe + (when both tips exist) a two-way ancestor comparison,
 *      fed into the SAME decision helper the Ensure Sprint Branch phase uses.
 *      An 'abort' decision (fetch failed for a non-"missing ref" reason, or the
 *      tips diverged) THROWS rather than touch git -- resuming onto a diverged
 *      branch could silently discard real pushed work. A 'checkout' decision is
 *      executed so the member's working branch is reconciled to origin's new
 *      tip before work continues.
 *   3. `bd dolt pull` -- re-sync the beads clone to whatever landed while paused.
 *
 * All I/O is injected so this stays transport-agnostic and unit-testable:
 *   - `runGit(cmd)` -> Promise<{ ok: boolean, stdout?: string, error?: string }>
 *     (a SOFT git runner: it never throws; this function decides which failures
 *     are fatal).
 *   - `doltPull(member)` -> Promise<any> (runs `bd dolt pull` on the member).
 *
 * @param {{ member: string, branch: string, baseBranch: string,
 *           runGit: (cmd: string) => Promise<{ ok: boolean, stdout?: string, error?: string }>,
 *           doltPull: (member: string) => Promise<any>, log?: Function, onAuthFailure?: Function }} opts
 *   `onAuthFailure` renews a credential that expired during the pause, only
 *   when a fetch is refused for it (createSignInRetry).
 * @returns {Promise<void>}
 */
export async function resyncReacquiredMember(opts = {}) {
    const { member, branch, baseBranch, runGit, doltPull, log = () => {}, onAuthFailure } = opts;
    if (typeof runGit !== 'function' || typeof doltPull !== 'function') {
        throw new TypeError('resyncReacquiredMember requires runGit() and doltPull() to be injected');
    }

    const withRenewal = createSignInRetry({ member, onAuthFailure, log });
    async function gitStep(cmd, { failSoft = false } = {}) {
        const res = await (cmd.startsWith('git fetch ') ? withRenewal(cmd, () => runGit(cmd)) : runGit(cmd));
        if (!failSoft && !(res && res.ok)) {
            throw new Error(
                `[resume-resync] '${cmd}' failed on member '${member}': ${(res && (res.error || res.stdout)) || 'unknown error'}`
            );
        }
        return res || { ok: false };
    }

    // 1. git fetch: base (hard -- a missing base is a real problem) then the
    //    sprint branch (soft -- a brand-new branch has no remote ref yet).
    await gitStep(`git fetch origin ${baseBranch} --quiet`);
    const branchFetch = await gitStep(`git fetch origin ${branch} --quiet`, { failSoft: true });

    // 2. decideEnsureBranchAction probe: local-branch existence + tip comparison.
    const localProbe = await gitStep(`git rev-parse --verify --quiet refs/heads/${branch}`, { failSoft: true });
    const localBranchExists = localProbe.ok;
    let localTipStatus;
    if (branchFetch.ok && localBranchExists) {
        const localIsAncestorOfRemote = await gitStep(
            `git merge-base --is-ancestor ${branch} origin/${branch}`, { failSoft: true }
        );
        const remoteIsAncestorOfLocal = await gitStep(
            `git merge-base --is-ancestor origin/${branch} ${branch}`, { failSoft: true }
        );
        if (localIsAncestorOfRemote.ok) {
            localTipStatus = 'behind-or-equal';
        } else if (remoteIsAncestorOfLocal.ok) {
            localTipStatus = 'ahead';
        } else {
            localTipStatus = 'diverged';
        }
    }
    const decision = decideEnsureBranchAction({
        branch,
        baseBranch,
        branchFetchOk: branchFetch.ok,
        branchFetchError: branchFetch.error,
        localBranchExists,
        localTipStatus,
    });
    if (decision.action === 'abort') {
        throw new Error(`[resume-resync] ${decision.message} (member '${member}')`);
    }
    // Reconcile the member's working branch to origin's (possibly moved) tip.
    await gitStep(decision.command);

    // 3. bd dolt pull: re-sync the beads clone.
    await doltPull(member);

    log(`[resume-resync] member '${member}' re-synced (git fetch + branch reconcile + beads D-pull) before work resumed`);
}
