// =============================================================================
// LAUNCH-TIME MEMBER ALIGNMENT (apra-fleet-rsd9.1.1)
// =============================================================================
//
// Before this module existed, a multi-member legacy-mode launch compared
// `git rev-parse HEAD` across members (checkMemberTopology, ./git-topology.mjs)
// and refused to start whenever the members simply sat on different commits --
// even though the engine's own Ensure Sprint Branch phase would have put every
// member on the sprint branch a moment later. The operator had to align every
// member by hand and relaunch.
//
// alignMembersToBase() closes that gap: it brings every topology member to the
// sprint branch (origin/<branch> when it exists, else cut from origin/<base>)
// BEFORE the topology check runs, and refuses loudly only for what cannot be
// reconciled automatically.
//
// TWO PASSES, NO PARTIAL START. Pass 1 (preconditions) issues only read-only
// commands -- origin URL, fetches, local-branch/tip probes, working-tree
// status -- on EVERY member, and refuses before any member is moved if any
// precondition fails anywhere: unreachable member, differing origin URLs, base
// missing on origin, fetch auth failure, a diverged sprint branch. Pass 2
// (alignment) then stashes uncommitted work under a named stash and checks out
// the sprint branch per member, logging one line per member. A dirty member
// with an unmerged (conflicted) index is healed first by the Ensure Sprint
// Branch phase's own healUnmergedIndex(), since a plain stash fails on it.
//
// The checkout decision is the engine's own decideEnsureBranchAction()
// (./branch-ensure.mjs), so a relaunch keeps pushed sprint history and a
// locally ahead/diverged sprint branch is handled exactly the way the Ensure
// Sprint Branch phase handles it. Fetch failures are classified through
// runGitStep()/classifyGitFailure()/isMissingRemoteRefError()
// (./git-topology.mjs) -- the one git-failure classifier.
//
// SHELL NEUTRALITY. Members may run PowerShell. Every command is ONE git
// invocation issued per member: no `&&`, no shell variable expansion, no home
// shorthand. Nothing here does I/O of its own: every command goes through the
// injected runGit(cmd, member), so unit tests drive it with a fake runner and
// bin/cli.mjs wires it to the fleet's execute_command.
// =============================================================================

import { checkMemberTopology, runGitStep, createSignInRetry, commandResultToSoftGit } from './git-topology.mjs';
import { decideEnsureBranchAction } from './branch-ensure.mjs';
import { healUnmergedIndex, gitErrorDetail } from './phases/ensure-sprint-branch.mjs';

/** Prefix of every line this module logs, and of its refusal messages. */
export const ALIGN_LOG_PREFIX = '[Align]';

/**
 * Named-stash message used to preserve uncommitted work during launch
 * alignment. Same `fleet-sprint[<branch>]` convention as the Ensure Sprint
 * Branch phase's orphaned-WIP stash, so both are found by one search.
 * @param {string} branch
 * @returns {string}
 */
export function launchAlignStashMessage(branch) {
    return `fleet-sprint[${branch}] auto-stash of uncommitted work before launch alignment`;
}

/**
 * Map an execute_command MCP result -- or a thrown transport error -- to the
 * soft result alignMembersToBase() consumes:
 *   { ok, output, error, unreachable }
 * `ok` comes from the command's real exit code (commandResultToSoftGit), never
 * from isError alone. `unreachable` is true when no exit code exists at all, or
 * the tool reported a dispatch-level failure (isError + reason/exitCode -1), i.e.
 * the call threw or the command never ran:
 * the member itself could not be reached, which is a different cause and fix
 * from a git failure.
 * @param {any} res - the execute_command result (ignored when `thrown` is set)
 * @param {unknown} [thrown] - the error the call threw, if it threw
 * @returns {{ ok: boolean, output: string, error: string|null, unreachable: boolean }}
 */
export function toAlignCommandResult(res, thrown) {
    if (thrown !== undefined) {
        const msg = thrown && thrown.message ? thrown.message : String(thrown);
        return { ok: false, output: '', error: msg || 'command dispatch failed', unreachable: true };
    }
    const soft = commandResultToSoftGit(res);
    const hasExitCode =
        (res && res.structuredContent && typeof res.structuredContent.exitCode === 'number') ||
        /Exit code:\s*-?\d+/.test(soft.stdout || '');
    // A structured dispatch-level failure (preflight_offline, transport_error, timeout, ...)
    // carries exitCode -1 plus isError and a reason: the command never ran, so it is not a
    // git failure even though an exit code exists. A real git exit code (>= 0) stays a git failure.
    const sc = res && res.structuredContent;
    const dispatchFailed = !!sc && sc.isError === true &&
        (typeof sc.exitCode !== 'number' || sc.exitCode < 0 || typeof sc.reason === 'string');
    const stdout = res && res.structuredContent && typeof res.structuredContent.stdout === 'string'
        ? res.structuredContent.stdout
        : soft.stdout;
    return {
        ok: soft.ok,
        output: stdout || '',
        error: soft.ok ? null : (soft.error || 'unknown error'),
        unreachable: !soft.ok && (!hasExitCode || dispatchFailed),
    };
}

function firstLine(text) {
    return String(text || '').trim().split(/\r?\n/)[0].trim();
}

function refusal(failures) {
    const detail = failures.map((f) => `member '${f.member}': ${f.cause} -- fix: ${f.fix}`).join('; ');
    return (
        `${ALIGN_LOG_PREFIX} Refusing to start: ${failures.length === 1 ? 'one member' : `${failures.length} members`} ` +
        `cannot be aligned to the sprint base automatically, and no member was moved. ${detail}.`
    );
}

/** How long a git process that still holds the index lock gets to finish. */
export const INDEX_LOCK_WAIT_MS = 10_000;

/**
 * The full path of the index lock file that made a git command fail, or null
 * when the failure has another cause. `git stash push` does not name the lock,
 * so git is then asked to rewrite its index unchanged, which does name it. The
 * path always comes from git: a linked worktree has its own.
 * @param {string|null} error - the failed command's error text
 * @param {(cmd: string) => Promise<{ ok: boolean, output: string, error: string|null }>} runOnMember
 */
async function heldIndexLock(error, runOnMember) {
    const isLock = (text) => /index\.lock/.test(text || '') && /File\s+exists/i.test(text);
    let text = error;
    if (!isLock(text)) {
        const probe = await runOnMember('git update-index --force-write-index');
        if (probe.ok || !isLock(probe.error)) return null;
        text = probe.error;
    }
    const named = /'(.*index\.lock)'/.exec(text);
    if (named) return named[1];
    const asked = await runOnMember('git rev-parse --path-format=absolute --git-path index.lock');
    return asked.ok ? firstLine(asked.output) : 'index.lock in its git directory';
}

/**
 * Describe a failed fetch of `ref` as a cause + fix pair.
 * @param {{ member: string, ref: string, originUrl: string|null, res: any, unreachable: boolean, isBase: boolean }} p
 */
function describeFetchFailure({ ref, originUrl, res, unreachable, isBase }) {
    const raw = firstLine(res && res.error) || 'unknown error';
    if (unreachable) {
        return {
            cause: `member unreachable while fetching '${ref}' (${raw})`,
            fix: 'bring the member back online (check it with list_members / member status) and relaunch',
        };
    }
    if (res && res.missingRemoteRef && isBase) {
        return {
            cause: `base branch '${ref}' does not exist on origin` + (originUrl ? ' (' + originUrl + ')' : ''),
            fix: `push '${ref}' to origin or pass the correct --base`,
        };
    }
    if (res && res.kind === 'auth') {
        return {
            cause: `fetch of '${ref}' from origin failed authentication (${raw})`,
            fix: "re-provision the member's VCS credential (provision_vcs_auth) and relaunch",
        };
    }
    if (res && res.kind === 'missing-tool') {
        return {
            cause: `'${res.missingTool || 'git'}' was not found on the member`,
            fix: "install git on the member or put it on the member's PATH, then relaunch",
        };
    }
    if (res && res.kind === 'transient') {
        return {
            cause: `fetch of '${ref}' from origin kept failing with a network error (${raw})`,
            fix: "check the member's network access to origin and relaunch",
        };
    }
    return {
        cause: `fetch of '${ref}' from origin failed (${raw})`,
        fix: "run the same fetch on the member to see the full error, resolve it, and relaunch",
    };
}

/**
 * Align every member to the sprint base: check every member's preconditions
 * first (no member is moved unless ALL pass), then preserve uncommitted work in
 * a named stash and check out the sprint branch on each member.
 *
 * @param {{
 *   members: string[],
 *   baseBranch: string,
 *   branch: string,
 *   runGit: (cmd: string, member: string) => Promise<{ ok: boolean, output?: string, error?: string|null, unreachable?: boolean }>,
 *   log?: (msg: string) => void,
 *   maxTransientRetries?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   onAuthFailure?: Function,
 * }} opts
 *   `onAuthFailure` renews a member's VCS credential. The fetches run before
 *   the engine renews any, so an expired one is renewed here, once per member,
 *   and only after a fetch was refused for it (createSignInRetry).
 * @returns {Promise<{ ok: boolean, message: string, aligned: Array<{ member: string, from: string, to: string, startPoint: string|null, reused: boolean, stash: string|null }>, failures?: Array<{ member: string, cause: string, fix: string }> }>}
 */
export async function alignMembersToBase({ members, baseBranch, branch, runGit, log = () => {}, maxTransientRetries = 1, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), onAuthFailure }) {
    if (!Array.isArray(members) || members.length === 0) {
        return { ok: true, message: `${ALIGN_LOG_PREFIX} No members to align.`, aligned: [] };
    }
    if (typeof runGit !== 'function') {
        throw new TypeError('alignMembersToBase: runGit must be a function');
    }

    // Track unreachability per member: runGitStep returns its own result
    // object, so the adapter records the flag here as it passes through.
    const unreachableSeen = new Set();
    const run = async (cmd, member) => {
        let res;
        try {
            res = await runGit(cmd, member);
        } catch (err) {
            res = toAlignCommandResult(undefined, err);
        }
        const out = {
            ok: Boolean(res && res.ok),
            output: res && typeof res.output === 'string' ? res.output : '',
            error: res && res.ok ? null : ((res && res.error) || 'unknown command failure'),
        };
        if (res && !res.ok && res.unreachable) unreachableSeen.add(member);
        return out;
    };
    const stepCommand = (cmd, opts) => run(cmd, opts.member_name);
    const step = (withRenewal, member, cmd, label) => withRenewal(label, () => runGitStep({
        command: stepCommand, member, cmd, label, log, maxTransientRetries,
    }));

    // -----------------------------------------------------------------------
    // Pass 1: preconditions on EVERY member. Read-only commands only.
    // -----------------------------------------------------------------------
    const failures = [];
    const plans = [];
    for (const member of members) {
        const originRes = await run('git remote get-url origin', member);
        if (!originRes.ok) {
            if (unreachableSeen.has(member)) {
                failures.push({
                    member,
                    cause: `member unreachable (${firstLine(originRes.error)})`,
                    fix: 'bring the member back online (check it with list_members / member status) and relaunch',
                });
            } else if (/not a git repository/i.test(originRes.error || '')) {
                failures.push({
                    member,
                    cause: "the member's work folder is not a git repository",
                    fix: "register the member with a work folder that is a clone of the sprint's origin",
                });
            } else {
                failures.push({
                    member,
                    cause: `no 'origin' remote could be read (${firstLine(originRes.error)})`,
                    fix: "if the work folder belongs to the sprint's repository, add its address as the 'origin' remote; otherwise use another member, or make a new clone in a new folder",
                });
            }
            continue;
        }
        const originUrl = firstLine(originRes.output);
        plans.push({ member, originUrl });
    }

    // Differing origins cannot be reconciled: the members would be pushing and
    // pulling different repositories.
    const distinctOrigins = [...new Set(plans.map((p) => p.originUrl))];
    if (distinctOrigins.length > 1) {
        const perMember = plans.map((p) => `${p.member}=${p.originUrl}`).join(', ');
        for (const p of plans) {
            failures.push({
                member: p.member,
                cause: `origin URL '${p.originUrl}' differs from the other members (${perMember})`,
                fix: "for clones of the same repository, write the address of 'origin' the same way on every member; for a clone of another repository, do not change its address: use another member, or make a new clone in a new folder; then relaunch",
            });
        }
    }
    if (failures.length > 0) {
        return { ok: false, message: refusal(failures), aligned: [], failures };
    }

    for (const plan of plans) {
        const { member, originUrl } = plan;

        const withRenewal = createSignInRetry({ member, onAuthFailure, log });
        const baseFetch = await step(withRenewal, member, `git fetch origin ${baseBranch} --quiet`, `Launch alignment: fetch '${baseBranch}' on member '${member}'`);
        if (!baseFetch.ok) {
            failures.push({ member, ...describeFetchFailure({ ref: baseBranch, originUrl, res: baseFetch, unreachable: unreachableSeen.has(member), isBase: true }) });
            continue;
        }

        const branchFetch = await step(withRenewal, member, `git fetch origin ${branch} --quiet`, `Launch alignment: fetch existing '${branch}' (if any) on member '${member}'`);
        if (!branchFetch.ok && !branchFetch.missingRemoteRef) {
            failures.push({ member, ...describeFetchFailure({ ref: branch, originUrl, res: branchFetch, unreachable: unreachableSeen.has(member), isBase: false }) });
            continue;
        }

        const localProbe = await run(`git rev-parse --verify --quiet refs/heads/${branch}`, member);
        const localBranchExists = localProbe.ok;

        let localTipStatus;
        let localSha;
        let remoteSha;
        if (branchFetch.ok && localBranchExists) {
            const localIsAncestor = await run(`git merge-base --is-ancestor ${branch} origin/${branch}`, member);
            const remoteIsAncestor = await run(`git merge-base --is-ancestor origin/${branch} ${branch}`, member);
            if (localIsAncestor.ok) localTipStatus = 'behind-or-equal';
            else if (remoteIsAncestor.ok) localTipStatus = 'ahead';
            else localTipStatus = 'diverged';
            if (localTipStatus === 'diverged') {
                const l = await run(`git rev-parse --short ${branch}`, member);
                const r = await run(`git rev-parse --short origin/${branch}`, member);
                localSha = l.ok ? firstLine(l.output) : undefined;
                remoteSha = r.ok ? firstLine(r.output) : undefined;
            }
        }

        const decision = decideEnsureBranchAction({
            branch,
            baseBranch,
            branchFetchOk: branchFetch.ok,
            branchFetchError: branchFetch.error,
            localBranchExists,
            localTipStatus,
            localSha,
            remoteSha,
        });
        if (decision.action === 'abort') {
            failures.push({
                member,
                cause: decision.message,
                fix: `reconcile the member's local '${branch}' with 'origin/${branch}' (or delete the stale local branch), then relaunch`,
            });
            continue;
        }

        const status = await run('git status --porcelain', member);
        if (!status.ok) {
            failures.push({
                member,
                cause: `could not read the working-tree status (${firstLine(status.error)}), so uncommitted work cannot be preserved safely`,
                fix: "run 'git status' on the member, resolve the error, and relaunch",
            });
            continue;
        }
        const dirty = status.output.trim().length > 0;

        const fromBranch = await run('git rev-parse --abbrev-ref HEAD', member);
        const fromSha = await run('git rev-parse --short HEAD', member);
        const from = `${fromBranch.ok ? firstLine(fromBranch.output) : 'unknown'}@${fromSha.ok ? firstLine(fromSha.output) : 'unknown'}`;

        Object.assign(plan, { decision, dirty, from });
    }
    if (failures.length > 0) {
        return { ok: false, message: refusal(failures), aligned: [], failures };
    }

    // -----------------------------------------------------------------------
    // Pass 2: every precondition passed on every member -- align them.
    // -----------------------------------------------------------------------
    const aligned = [];
    for (const { member, decision, dirty, from } of plans) {
        let stash = null;
        const alreadyAligned = () => aligned.map((a) => a.member).join(', ') || 'none';
        // A git process that was killed while it wrote the index leaves its lock
        // file behind. A live one gets a moment to finish; the file is never
        // deleted here.
        let indexLock = null;
        const runWrite = async (cmd) => {
            const res = await run(cmd, member);
            if (res.ok || unreachableSeen.has(member)) return res;
            const lock = await heldIndexLock(res.error, (c) => run(c, member));
            if (!lock) return res;
            log(`${ALIGN_LOG_PREFIX} member '${member}': the git index is locked by '${lock}'; trying again in ${INDEX_LOCK_WAIT_MS / 1000}s.`);
            await sleep(INDEX_LOCK_WAIT_MS);
            const again = await run(cmd, member);
            if (!again.ok && !unreachableSeen.has(member)) indexLock = await heldIndexLock(again.error, (c) => run(c, member));
            return again;
        };
        const lockRefusal = () => ({
            ok: false,
            aligned,
            message:
                `${ALIGN_LOG_PREFIX} Alignment failed on member '${member}': its git index is locked by the file '${indexLock}', which is ` +
                `still there after ${INDEX_LOCK_WAIT_MS / 1000}s; a git process that was ended early can leave it behind` +
                (stash ? '; its uncommitted work is preserved in stash "' + stash + '"' : '') +
                ' -- fix: make sure that no git process works in that folder on the member, then delete the file and relaunch. ' +
                `Members already aligned: ${alreadyAligned()}.`,
        });
        if (dirty) {
            // An unmerged (conflicted) index makes a plain `git stash push`
            // fail ("needs merge"), so heal it first, exactly as Ensure Sprint
            // Branch does. The heal stashes everything, so a healed member
            // needs no second stash.
            let heal;
            try {
                heal = await healUnmergedIndex({
                    command: async (cmd, opts) => {
                        const r = opts.failSoft ? await run(cmd, opts.member_name) : await runWrite(cmd);
                        if (!r.ok && !opts.failSoft) throw new Error(r.error || 'command failed');
                        return r;
                    },
                    log, member, branch, prefix: ALIGN_LOG_PREFIX, when: 'before launch alignment',
                });
            } catch (err) {
                if (indexLock) return lockRefusal();
                const why = err && err.message ? err.message : String(err);
                return { ok: false, message: `${why} Members already aligned: ${alreadyAligned()}.`, aligned };
            }
            if (heal.healed) {
                stash = heal.stash;
            } else {
                stash = launchAlignStashMessage(branch);
                const stashRes = await runWrite(`git stash push -u -m "${stash}"`);
                if (!stashRes.ok) {
                    if (indexLock) { stash = null; return lockRefusal(); }
                    const message =
                        `${ALIGN_LOG_PREFIX} Alignment failed on member '${member}': could not preserve its uncommitted work in a ` +
                        `named stash (git: ${gitErrorDetail(stashRes.error)}); its working tree was left untouched -- fix: resolve ` +
                        `the error git reported on the member, then relaunch. Members already aligned: ${alreadyAligned()}.`;
                    return { ok: false, message, aligned };
                }
            }
        }
        const checkout = await runWrite(decision.command);
        if (!checkout.ok) {
            if (indexLock) return lockRefusal();
            const stashNote = stash ? '; its uncommitted work is preserved in stash "' + stash + '"' : '';
            const message =
                `${ALIGN_LOG_PREFIX} Alignment failed on member '${member}': '${decision.command}' failed (${firstLine(checkout.error)})` +
                stashNote + ' -- fix: run the same checkout on the member to see ' +
                `the full error, resolve it, and relaunch. Members already aligned: ${aligned.map((a) => a.member).join(', ') || 'none'}.`;
            return { ok: false, message, aligned };
        }
        const toSha = await run('git rev-parse --short HEAD', member);
        const to = `${branch}@${toSha.ok ? firstLine(toSha.output) : 'unknown'}`;
        const via = decision.reused ? 'reused local branch' : `from ${decision.startPoint}`;
        log(
            `${ALIGN_LOG_PREFIX} member '${member}': ${from} -> ${to} (${via})` +
            (stash ? '; uncommitted work preserved in stash "' + stash + '"' : '')
        );
        aligned.push({ member, from, to, startPoint: decision.startPoint || null, reused: Boolean(decision.reused), stash });
    }

    return {
        ok: true,
        message: `${ALIGN_LOG_PREFIX} All ${aligned.length} members aligned to '${branch}' (base '${baseBranch}').`,
        aligned,
    };
}

/**
 * The launch-time topology step bin/cli.mjs runs: in legacy mode with two or
 * more members, align every member to the sprint base first, then run
 * checkMemberTopology against the aligned state. Synced mode and a single
 * member go straight to checkMemberTopology, unchanged.
 *
 * @param {{
 *   members: string[],
 *   mode: 'legacy'|'synced',
 *   baseBranch: string,
 *   branch: string,
 *   runGit: Function,
 *   log?: (msg: string) => void,
 *   getIdentity?: (member: string) => Promise<string>,
 *   getOriginUrl?: (member: string) => Promise<string>,
 *   doltProbe?: (member: string) => Promise<unknown>,
 *   onAuthFailure?: Function,
 * }} opts
 * @returns {Promise<{ ok: boolean, message: string, singleMember?: boolean, alignment?: object }>}
 */
export async function prepareLaunchTopology({ members, mode, baseBranch, branch, runGit, log = () => {}, getIdentity, getOriginUrl, doltProbe, onAuthFailure }) {
    let alignment;
    if (mode === 'legacy' && Array.isArray(members) && members.length > 1) {
        alignment = await alignMembersToBase({ members, baseBranch, branch, runGit, log, onAuthFailure });
        if (!alignment.ok) {
            return { ok: false, singleMember: false, mode, message: alignment.message, alignment };
        }
    }
    const identity = getIdentity || (async (member) => {
        const res = await runGit('git rev-parse HEAD', member);
        if (!res || !res.ok) throw new Error((res && res.error) || 'git rev-parse HEAD failed');
        return res.output;
    });
    const topology = await checkMemberTopology({ members, mode, getIdentity: identity, getOriginUrl, doltProbe });
    return alignment ? { ...topology, alignment } : topology;
}
