// =============================================================================
// GIT TOPOLOGY -- the fleet's git-side preconditions and primitives
// (apra-fleet-3swo.6.3)
// =============================================================================
//
// Moved VERBATIM out of runner.js. This module owns the three layers the
// orchestrator's git sync sits ON TOP of, none of which are sync brackets
// themselves:
//
//   1. checkMemberTopology() -- the multi-member topology precondition
//      bin/cli.mjs runs BEFORE a sprint starts. Nothing here has run yet when
//      it is called; it decides whether a sprint may start at all.
//   2. classifyGitFailure() / runGitStep() / resolveGitProviderForClassification()
//      -- the ONE git-failure classifier (a thin adapter over
//      VCSModule.classifyFailure()), the single retrying git-command primitive
//      every bracket issues its commands through, and the fail-closed provider
//      lookup that threads a member's own VCS provider into the classifier.
//   3. commandResultToSoftGit() -- the exit-code-based `execute_command` ->
//      soft-git-result adapter the resume-path resync consumes.
//
// WHAT DELIBERATELY STAYED IN runner.js: the sync BRACKETS themselves
// (syncMemberBefore / syncMemberAfter / syncMemberAfterOrdered /
// resyncReacquiredMember). They are this layer's callers, not part of it, and
// they import runGitStep/resolveGitProviderForClassification from here.
//
// resolveGitProviderForClassification is exported ONLY because the brackets
// that still live in runner.js call it. It was module-private before the move
// and is NOT re-exported by runner.js's facade -- it stays reachable only
// through this module.
//
// Dependency-injection stance is unchanged: nothing here does I/O of its own.
// Every git command is issued via an injected command() with an explicit
// `member_name`, and every probe (getIdentity/getOriginUrl/doltProbe) is
// supplied by the caller, so unit tests drive all of it with no live fleet.
// =============================================================================

// classifyGitFailure() delegates to VCSModule -- the ONE place VCS stderr is
// parsed (vcs-module.mjs's own header comment). These two names were imported
// by runner.js for exactly this call before the move.
import { classifyFailure, toGitVerdict, commandBinary } from './vcs-module.mjs';
import { VCS_FAILURE_KINDS, GitSyncError } from './errors.mjs';

// ---------------------------------------------------------------------------
// Multi-member topology precondition
// ---------------------------------------------------------------------------
//
// A sprint stands up under one of two topology contracts, and this function is
// the gate that refuses to start when the fleet does not satisfy the one the
// caller named. Mode selection is EXPLICIT (`opts.mode`), never inferred: an
// unknown mode is a hard refusal, not a silent fallback.
//
// LEGACY (shared-workspace): there is no cross-member sync layer, so every
// member must resolve to the same checkout/DB. The orchestrator's `bd`
// commands run against ITS member's beads DB while each doer's `bd close`
// runs against its own, and the sprint git branch is only meaningful if all
// members share working state. Enforced by comparing an identity signal
// (cli.mjs wires it to `git rev-parse HEAD`) across members. Matching HEADs
// at start is a best-effort heuristic, not a guarantee of ongoing shared
// state: two independent checkouts sitting on the same commit would pass.
//
// SYNCED: the orchestrator-bracketed G-pull/G-push layer reconciles members by
// fast-forward pull/push, so differing HEADs between brackets are EXPECTED and
// a shared workspace is not required. The precondition instead becomes: every
// member reports the SAME `git remote get-url origin` (they push/pull the same
// remote branch) AND passes a `bd dolt pull` probe (their beads DB can sync).
//
// Inject-driven, with no direct I/O of its own, so cli.mjs can wire the probes
// to live fleet commands while tests supply per-member signals directly. A
// single member trivially passes. For 2+ members, a member whose signal cannot
// be obtained is a REFUSAL: shared state cannot be proven, so the sprint must
// not silently continue.
/**
 * @param {{
 *   members: string[],
 *   getIdentity?: (member: string) => Promise<string>,
 *   mode?: 'legacy'|'synced',
 *   getOriginUrl?: (member: string) => Promise<string>,
 *   doltProbe?: (member: string) => Promise<unknown>,
 * }} opts
 * @returns {Promise<{ ok: boolean, singleMember: boolean, mode: string, identities?: Array<object>, probes?: Array<object>, message: string }>}
 */
export async function checkMemberTopology({ members, getIdentity, mode = 'legacy', getOriginUrl, doltProbe }) {
    if (!Array.isArray(members) || members.length === 0) {
        return { ok: false, singleMember: false, mode, identities: [], message: '[Topology] Refusing to start: no members configured.' };
    }

    if (mode !== 'legacy' && mode !== 'synced') {
        return {
            ok: false,
            singleMember: members.length === 1,
            mode,
            message: `[Topology] Refusing to start: unknown topology mode '${mode}'. Mode must be selected explicitly as 'legacy' (shared-workspace, same-HEAD) or 'synced' (orchestrator-bracketed git sync, same-origin + dolt probe).`,
        };
    }

    if (members.length === 1) {
        return {
            ok: true,
            singleMember: true,
            mode,
            identities: [{ member: members[0], signal: null, error: null }],
            message: `[Topology] Single-member ${mode} sprint ('${members[0]}') -- shared-state precondition trivially satisfied (nothing to compare).`,
        };
    }

    // -----------------------------------------------------------------------
    // SYNCED mode: same-origin + dolt-probe precondition. HEADs are ALLOWED to
    // differ -- reconciliation is the sync layer's job.
    // -----------------------------------------------------------------------
    if (mode === 'synced') {
        if (typeof getOriginUrl !== 'function' || typeof doltProbe !== 'function') {
            return {
                ok: false,
                singleMember: false,
                mode,
                message: '[Topology] Refusing to start the synced-mode sprint: getOriginUrl and doltProbe must both be provided so the same-origin and dolt-pull preconditions can be checked.',
            };
        }

        const probes = [];
        for (const member of members) {
            let originUrl = null;
            let originError = null;
            let doltOk = false;
            let doltError = null;
            try {
                const raw = await getOriginUrl(member);
                const url = (typeof raw === 'string' ? raw : String(raw)).trim();
                if (url) originUrl = url; else originError = 'empty origin URL';
            } catch (err) {
                originError = (err && err.message) ? err.message : String(err);
            }
            try {
                await doltProbe(member);
                doltOk = true;
            } catch (err) {
                doltError = (err && err.message) ? err.message : String(err);
            }
            probes.push({ member, originUrl, originError, doltOk, doltError });
        }

        // A member that failed EITHER precondition (origin URL unavailable, or
        // a failing dolt probe) is rejected, naming the member and which
        // precondition failed.
        const failedPrecondition = probes.filter((p) => p.originError !== null || !p.doltOk);
        if (failedPrecondition.length > 0) {
            const detail = failedPrecondition.map((p) => {
                const reasons = [];
                if (p.originError !== null) reasons.push(`origin URL unavailable (${p.originError})`);
                // "dolt pull probe" (not "bd dolt pull") deliberately -- this is
                // prose describing what doltProbe() checks, not a literal
                // command; keeping the exact 'bd dolt pull'/'bd dolt push' tokens
                // out of message text keeps this file clean for the
                // dolt-literal-guard.mjs mechanical scan (apra-fleet-417.2.3),
                // which flags any such literal outside a comment/import as a
                // reintroduced direct dolt command.
                if (!p.doltOk) reasons.push(`dolt pull probe failed (${p.doltError})`);
                return `${p.member}: ${reasons.join('; ')}`;
            }).join(', ');
            return {
                ok: false,
                singleMember: false,
                mode,
                probes,
                message:
                    '[Topology] Refusing to start the synced-mode sprint: one or more members failed a sync precondition -- ' +
                    detail +
                    '. In synced mode every member must report the same origin URL AND pass a dolt-pull sync probe. ' +
                    'See docs/architecture.md "Multi-member topology (fleet-sprint)".',
            };
        }

        // All members pass the dolt probe -- now they must share ONE origin.
        const distinctOrigins = [...new Set(probes.map((p) => p.originUrl))];
        if (distinctOrigins.length > 1) {
            return {
                ok: false,
                singleMember: false,
                mode,
                probes,
                message:
                    '[Topology] Refusing to start the synced-mode sprint: the configured members report DIVERGENT origin URLs, so ' +
                    'they do not push/pull the same remote branch and the git sync layer cannot reconcile them. Per-member origins: ' +
                    probes.map((p) => `${p.member}=${p.originUrl}`).join(', ') +
                    '. Clones of the same repository need the same address of origin, written the same way; for a clone of another repository, do not change its address: use another member, or make a new clone in a new folder. ' +
                    'See docs/architecture.md "Multi-member topology (fleet-sprint)".',
            };
        }

        return {
            ok: true,
            singleMember: false,
            mode,
            probes,
            message: `[Topology] Synced mode: all ${members.length} configured members share origin '${distinctOrigins[0]}' and passed the dolt-pull probe -- differing HEADs are reconciled by the git sync layer.`,
        };
    }

    // -----------------------------------------------------------------------
    // LEGACY mode: shared-workspace same-HEAD identity check.
    // -----------------------------------------------------------------------
    if (typeof getIdentity !== 'function') {
        return {
            ok: false,
            singleMember: false,
            mode,
            message: '[Topology] Refusing to start the legacy-mode sprint: getIdentity must be provided so the same-HEAD precondition can be checked.',
        };
    }

    const identities = [];
    for (const member of members) {
        try {
            const raw = await getIdentity(member);
            const signal = (typeof raw === 'string' ? raw : String(raw)).trim();
            identities.push({ member, signal: signal || null, error: signal ? null : 'empty identity signal' });
        } catch (err) {
            identities.push({ member, signal: null, error: (err && err.message) ? err.message : String(err) });
        }
    }

    const unresolved = identities.filter((i) => i.error !== null);
    if (unresolved.length > 0) {
        return {
            ok: false,
            singleMember: false,
            mode,
            identities,
            message:
                '[Topology] Refusing to start the multi-member sprint: could not obtain an identity signal from every ' +
                'configured member, so a shared-workspace setup cannot be verified. Per-member results: ' +
                identities.map((i) => `${i.member}=${i.error ? `ERROR(${i.error})` : i.signal}`).join(', ') +
                '. The only supported multi-member mode is a verified shared workspace (all members resolve to the same ' +
                'checkout/DB); otherwise run single-member. See docs/architecture.md "Multi-member topology (fleet-sprint)".',
        };
    }

    const distinct = [...new Set(identities.map((i) => i.signal))];
    if (distinct.length > 1) {
        return {
            ok: false,
            singleMember: false,
            mode,
            identities,
            message:
                '[Topology] Refusing to start the multi-member sprint in legacy mode: the configured members disagree on ' +
                'their identity signals (are on differing HEADs) even after launch alignment moved every member to the ' +
                'sprint branch. Members that were merely on other commits are aligned automatically, so a residual ' +
                'difference means a member keeps local-only commits on the sprint branch (reused rather than reset so they ' +
                'are not lost): push or reconcile that member\'s local sprint branch, then relaunch. Per-member signals: ' +
                identities.map((i) => `${i.member}=${i.signal}`).join(', ') +
                '. (Members that are intended to diverge between dispatches belong in --sync mode instead.) ' +
                'See docs/architecture.md "Multi-member topology (fleet-sprint)" for details.',
        };
    }

    return {
        ok: true,
        singleMember: false,
        mode,
        identities,
        message: `[Topology] All ${members.length} configured members share the same identity signal (${distinct[0]}) -- shared-state precondition satisfied.`,
    };
}

// apra-fleet-647.1.3.2: the git stderr/stdout pattern lists that used to live
// here (GIT_DIVERGED_PATTERNS, GIT_AUTH_PATTERNS, GIT_TRANSIENT_PATTERNS) are
// GONE -- classifyGitFailure() below delegates to VCSModule.classifyFailure(),
// the ONE place VCS stderr is parsed (vcs-module.mjs's own header comment).
// The default 'github' provider chain (GitHubVCS -> GenericGitVCS, see
// ./vcs-providers/github.mjs and ./generic-git.mjs) reproduces every pattern
// that lived in the three deleted lists verbatim -- built for exactly this
// migration in apra-fleet-647.1.3.1 -- so this is a delegation, not a
// behavior change.

/**
 * Classify a failed git command's output into the failure classes the sync
 * brackets route differently. Thin adapter over VCSModule.classifyFailure()
 * + toGitVerdict(), mapping the neutral kind taxonomy onto this module's
 * legacy verdict vocabulary with NO verdict change from the deleted
 * pattern-list classifier.
 *
 * apra-fleet-417.7: `provider` is optional and, when supplied, selects the
 * member's own resolved VCS provider chain (e.g. 'azure-devops',
 * 'bitbucket') instead of the default 'github' chain -- this is what makes
 * azure-devops.mjs's TF401019 and bitbucket.mjs's app-password rules
 * reachable at runtime; they are NOT inherited by the default chain (see
 * vcs-nongithub-auth-selfheal.test.mjs). Omitting it (every call site that
 * cannot resolve a provider) reproduces the prior provider-agnostic default
 * exactly -- NO verdict change for GitHub members or any caller that does
 * not pass one.
 *
 * @param {string} output - the raw git stderr/stdout of the failed command
 * @param {string} [provider] - the member's resolved VCS provider; falls back
 *   to VCSModule's default ('github') chain when omitted/falsy.
 * @returns {'diverged'|'auth'|'transient'|'unknown'}
 */
export function classifyGitFailure(output, provider) {
    return toGitVerdict(classifyFailure(output, provider ? { provider } : undefined).kind);
}

/**
 * Run a single git command via the injected command() with failSoft, retrying
 * ONLY transient failures up to `maxTransientRetries` times. A diverged (or
 * unknown) failure is returned immediately, never retried.
 *
 * An optional injected `onAuthFailure` async callback adds a DISTINCT, bounded
 * one-shot self-heal path, deliberately NOT folded into the
 * `maxTransientRetries` loop. When a command fails with an 'auth'
 * classification (see classifyGitFailure) and `onAuthFailure` is provided, it
 * is called EXACTLY ONCE (never in a loop, even if the retry fails with 'auth'
 * again); if it resolves without throwing, the SAME command is retried exactly
 * once more. If `onAuthFailure` throws, or is omitted, the failed result is
 * returned as-is for the caller to turn into its typed
 * GitSyncError/GitDivergedError.
 *
 * apra-fleet-647.1.3.3: an 'unknown' classification (any provider auth/failure
 * text classifyGitFailure could not otherwise recognize) gets the SAME bounded
 * one-shot self-heal + single retry as 'auth', rather than failing immediately
 * -- an unrecognized provider auth string is far more likely to be a stale
 * credential than a genuinely fatal condition, and one bounded self-heal
 * attempt is cheap. This shares the single `authHealAttempted` latch with the
 * 'auth' path, so the self-heal still fires AT MOST ONCE per runGitStep call
 * regardless of whether it was triggered by 'auth' or 'unknown'. A 'diverged'
 * classification is excluded from this and is still returned immediately,
 * never retried -- see the module header's SINGLE-WRITER TOKEN PASSING stance.
 *
 * apra-fleet-417.7: an optional `provider` (the member's own resolved VCS
 * provider, e.g. from VCSModule.resolveProvider()) is threaded straight into
 * classifyGitFailure() so a vendor-specific AUTH rule (azure-devops.mjs's
 * TF401019, bitbucket.mjs's app-password literal) is reachable here, not just
 * from a caller that names the provider directly against classifyFailure().
 * Omitting it (unresolvable/absent provider) falls back to today's default
 * 'github' chain -- no throw, no new failure mode, no verdict change for
 * GitHub members.
 *
 * PERMISSION-SCOPE REFUSALS ARE NEVER SELF-HEALED AND NEVER RETRIED (the
 * AUTH_DENIED/AUTH_EXPIRED split at the self-heal gate). classifyFailure()
 * reports `permissionScope: true` when a provider's own permission-scope rule
 * matched -- the identity was understood and the PRINCIPAL was never granted
 * the permission (GitHub's workflow-file refusal is the motivating case; see
 * vcs-providers/github.mjs). provision_vcs_auth re-mints a credential for the
 * SAME principal with the SAME permission set, so a self-heal there is
 * guaranteed to fail and the retry after it is guaranteed to be refused
 * identically -- every cycle, forever. Such a failure is returned IMMEDIATELY,
 * exactly the way 'diverged' is, with the provider's operator referral
 * appended to `error` so the caller's typed GitSyncError names the member, the
 * refused command (hence its remote/branch), the refused resource and the
 * missing permission.
 *
 * The gate reads the NEUTRAL classification (kind + permissionScope), never a
 * regex over stderr here -- classification stays the single place VCS stderr
 * is interpreted (vcs-module.mjs's header).
 *
 * WHY THE GATE IS "AUTH_DENIED + permissionScope" AND NOT "AUTH_DENIED"
 * ALONE -- a census of every AUTH_DENIED producer in the tree, so this stays
 * a no-regression change rather than a silent verdict flip for the others:
 *   - vcs-providers/github.mjs, the workflow-file refusal: permission-scope.
 *     NEW behavior, and the point of this gate -- no self-heal, no retry.
 *   - vcs-providers/generic-git.mjs, /Permission denied \(publickey\)/ and
 *     /HTTP Basic:\s*Access denied/: UNCHANGED (still self-healed). Both are
 *     reached in practice with git's generic "Authentication failed" tail in
 *     the same stderr, which AUTH_EXPIRED outranks, so the observable path for
 *     them is AUTH_EXPIRED anyway; and a publickey refusal after a credential
 *     was mis-deployed IS sometimes fixed by re-provisioning. Flipping them
 *     would be an unrelated behavior change.
 *   - vcs-providers/generic-git.mjs, /requested URL returned error:\s*403\b/
 *     (git's HTTPS status refusal): self-healed once, deliberately. For a
 *     cached credential an ambiguous 403 is most often a stale or narrowed
 *     repo scope, which a re-provision fixes; a 403 that repeats after the
 *     heal is returned as 'auth' (never retried as transient).
 *   - vcs-providers/azure-devops.mjs, TF401019 and a REST 403: UNCHANGED
 *     (still self-healed). The self-heal is also that provider's ONLY vehicle
 *     for printing its `authRemedy` hint to the operator
 *     (vcs-auth.mjs's createVcsAuthSelfHealCallback), and re-deploying a
 *     stored PAT that simply never reached the member does fix it. Pinned by
 *     test/vcs-nongithub-auth-selfheal.test.mjs and
 *     test/mock-sprint-vcs-selfheal-remedy.test.mjs.
 * No existing AUTH_DENIED producer changes verdict or self-heal treatment;
 * only a provider that OPTS IN via `permissionScope` does.
 *
 * @returns {Promise<{ ok: boolean, output: string, error: string|null, kind?: 'diverged'|'auth'|'transient'|'missing-tool'|'unknown', permissionScope?: boolean, missingTool?: string }>}
 */
export async function runGitStep({ command, member, cmd, label, log, maxTransientRetries, onAuthFailure, provider }) {
    let attempt = 0;
    let authHealAttempted = false;
    /** The info the self-heal was invoked with, reported back on a failed retry. */
    let healTrigger = null;
    // eslint-disable-next-line no-constant-condition
    while (true) {
        const res = await command(cmd, { member_name: member, silent: true, failSoft: true, label });
        if (res && res.ok) {
            if (authHealAttempted) log(`[Sync] self-heal recovered: ${label} succeeded for member '${member}' on the retry after re-provisioning credentials.`);
            return res;
        }
        const error = res ? res.error : 'unknown command failure';
        // ONE classification per attempt, read both ways: the neutral kind
        // (for the permission-scope gate) and this module's legacy verdict
        // (for the transient/auth routing below). classifyGitFailure() is
        // exactly toGitVerdict(classifyFailure(...).kind), so the two readings
        // can never disagree -- see that function's own doc comment. The step's
        // own binary is passed so a missing-tool verdict is only ever about it,
        // never about shell-profile noise naming some other binary.
        const classified = classifyFailure(error, provider ? { provider, tool: commandBinary(cmd) } : { tool: commandBinary(cmd) });
        const kind = toGitVerdict(classified.kind);
        if (kind === 'missing-tool') {
            // GitHub #616: a missing binary is never retried and never sent to
            // the credential self-heal -- neither can install it.
            const tool = classified.missingTool || commandBinary(cmd);
            log(`[Sync] ${label} FAILED (missing-tool): '${tool}' was not found on member '${member}' -- install it on that member or put it on that member's PATH. Not retrying and not re-provisioning credentials. Raw: ${error}`);
            return { ok: false, output: res ? res.output : '', error, kind, missingTool: tool, selfHealed: false };
        }
        if (classified.kind === VCS_FAILURE_KINDS.AUTH_DENIED && classified.permissionScope) {
            const referral =
                `[Sync] permission-scope git failure for member '${member}' (${label}): the command "${cmd}" was refused because the ` +
                "member's VCS credential lacks a required permission. Not self-healing and not retrying -- re-provisioning mints the same " +
                `permission set. ${classified.operatorReferral || 'An operator must grant the missing permission before this command can succeed.'}`;
            log(referral);
            return {
                ok: false,
                output: res ? res.output : '',
                error: `${error}\n${referral}`,
                kind,
                permissionScope: true,
            };
        }
        if (kind === 'transient' && attempt < maxTransientRetries) {
            attempt += 1;
            log(`[Sync] transient git failure for member '${member}' (${label}); retry ${attempt}/${maxTransientRetries}: ${error}`);
            continue;
        }
        // A missing remote ref means the branch was never pushed, not a bad
        // credential: re-provisioning cannot fix it. Return it immediately so
        // the caller's own missing-ref handling runs without a wasted
        // self-heal (apra-fleet-ta3).
        if (isMissingRemoteRefError(error)) {
            return { ok: false, output: res ? res.output : '', error, kind, missingRemoteRef: true };
        }
        if ((kind === 'auth' || kind === 'unknown') && typeof onAuthFailure === 'function' && !authHealAttempted) {
            authHealAttempted = true;
            log(`[Sync] ${kind} git failure for member '${member}' (${label}); invoking self-heal (provision_vcs_auth) once before a single bounded retry: ${error}`);
            healTrigger = { member, label, cmd, error, source: 'git', failureKind: kind };
            try {
                await onAuthFailure(healTrigger);
            } catch (healErr) {
                log(`[Sync] self-heal for member '${member}' (${label}) failed; not retrying further: ${healErr.message}`);
                return { ok: false, output: res ? res.output : '', error, kind };
            }
            log(`[Sync] self-heal for member '${member}' (${label}) completed; retrying the failed git command once.`);
            continue;
        }
        if (authHealAttempted) {
            log(`[Sync] self-heal did not recover: ${label} still failed for member '${member}' after re-provisioning credentials.`);
            // Let the self-heal remember this futile heal for the rest of the
            // run, so the next step failing the same way is not re-healed.
            if (typeof onAuthFailure.recordHealOutcome === 'function') {
                try { await onAuthFailure.recordHealOutcome({ ...healTrigger, recovered: false }); }
                catch (recordErr) { log(`[Sync] could not record the failed self-heal for member '${member}': ${recordErr.message}`); }
            }
        }
        return { ok: false, output: res ? res.output : '', error, kind };
    }
}

/**
 * For a plain fetch that runs outside runGitStep: run it, and only when it is
 * refused for the member's credential renew that once through `onAuthFailure`
 * (the engine's self-heal) and run it once more. A fetch that works costs
 * nothing extra; any other failure, and one the renewal cannot repair, comes
 * back exactly as the fetch itself returned or threw it. One instance renews
 * at most once, so make one per member and step.
 * @param {{ member: string, onAuthFailure?: Function, log?: Function }} opts
 * @returns {(cmd: string, attempt: () => Promise<{ ok: boolean, error?: string|null }>) => Promise<any>}
 */
export function createSignInRetry({ member, onAuthFailure, log = () => {} }) {
    let renewed = typeof onAuthFailure !== 'function';
    return async (cmd, attempt) => {
        let outcome;
        let error;
        try {
            const res = await attempt();
            if (!res || res.ok !== false) return res;
            outcome = () => res;
            error = res.error;
        } catch (err) {
            outcome = () => { throw err; };
            error = err && err.message;
        }
        if (renewed) return outcome();
        const { kind, permissionScope } = classifyFailure(error, { tool: 'git' });
        if (permissionScope || toGitVerdict(kind) !== 'auth') return outcome();
        renewed = true;
        try {
            await onAuthFailure({ member, label: cmd, cmd, error, source: 'git', failureKind: 'auth' });
        } catch (healErr) {
            log(`[Sync] self-heal for member '${member}' (${cmd}) failed; not retrying: ${healErr.message}`);
            return outcome();
        }
        return attempt();
    };
}

/**
 * True when `error` is git's exact "the named ref does not exist on the
 * remote" message (`fatal: couldn't find remote ref <branch>`): a branch never
 * pushed to the remote, so there is nothing there to fetch/rebase against.
 * The ONE place that text is matched (apra-fleet-ta3): runGitStep skips the
 * auth self-heal on it, and the sync brackets (member-sync.mjs, which
 * re-exports this) treat it as a benign no-op / retry-directly signal.
 * @param {string} error - the raw git stderr/stdout of a failed command
 * @returns {boolean}
 */
export function isMissingRemoteRefError(error) {
    return /couldn't find remote ref/i.test(error || '');
}

/**
 * Resolve `member`'s VCS provider via an injected `resolveMemberProvider`
 * (see createMemberVcsProviderResolver below) for threading into
 * classifyGitFailure(), failing CLOSED to `undefined` (today's default
 * 'github' chain) on any error or when no resolver was injected -- this must
 * never throw, since a provider-resolution hiccup must never abort a sync
 * bracket that would otherwise succeed on the default chain.
 *
 * @param {((member: string) => Promise<string|undefined>)|undefined} resolveMemberProvider
 * @param {string} member
 * @param {Function} log
 * @returns {Promise<string|undefined>}
 */
export async function resolveGitProviderForClassification(resolveMemberProvider, member, log) {
    if (typeof resolveMemberProvider !== 'function') return undefined;
    try {
        return await resolveMemberProvider(member);
    } catch (err) {
        log(`[Sync] could not resolve member '${member}'s VCS provider for git-failure classification (falling back to the default provider chain, no verdict change for GitHub members): ${err.message}`);
        return undefined;
    }
}

/**
 * (apra-fleet-p2to.4.2) Map an `execute_command` tool result to the SOFT git
 * runner contract resyncReacquiredMember() consumes:
 *   { ok: boolean, stdout?: string, error?: string }
 *
 * `ok` MUST be derived from the command's real EXIT CODE, never from an
 * `isError` flag: the fleet server's `execute_command` tool does NOT set
 * `isError` on a non-zero exit (see src/services/tool-registry.ts wrapTool() --
 * it returns `{ content, structuredContent: { exitCode } }` with no isError,
 * and src/tools/execute-command.ts formats the text as `Exit code: N\n...`).
 * Reading `isError` here would make EVERY git command look successful, which is
 * catastrophic for `git merge-base --is-ancestor` where the whole point is that
 * a NON-zero exit (1 = "not an ancestor") is the meaningful signal: misreading
 * it as ok=true collapses 'ahead'/'diverged' into 'behind-or-equal' and lets
 * resyncReacquiredMember() run `git checkout -B <branch> origin/<branch>`,
 * resetting away committed-but-unpushed work. So: prefer the structured
 * `exitCode`, else parse the `Exit code: N` line out of the text, and only as a
 * last resort (no exit code recoverable at all -- e.g. a transport-level string
 * failure from the tool) fall back to the `isError` flag.
 *
 * @param {any} res - an `execute_command` MCP result (`{ content, structuredContent }`),
 *   a plain string, or `{ isError, ... }`.
 * @returns {{ ok: boolean, stdout: string, error: string|undefined }}
 */
export function commandResultToSoftGit(res) {
    let text = '';
    if (typeof res === 'string') {
        text = res;
    } else if (res && Array.isArray(res.content)) {
        text = res.content
            .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
            .join('\n');
    } else if (res && typeof res.text === 'string') {
        text = res.text;
    }

    let exitCode;
    if (res && res.structuredContent && typeof res.structuredContent.exitCode === 'number') {
        exitCode = res.structuredContent.exitCode;
    } else {
        const m = /Exit code:\s*(-?\d+)/.exec(text);
        if (m) exitCode = Number(m[1]);
    }

    const ok = exitCode !== undefined ? exitCode === 0 : !(res && res.isError);
    return { ok, stdout: text, error: ok ? undefined : (text || 'unknown error') };
}

// ---------------------------------------------------------------------------
// Review diff base
// ---------------------------------------------------------------------------
//
// The reviewer prompts name a diff range. The member's LOCAL base branch is
// never updated by the engine (only origin/<base> is fetched), so on an old
// clone `<base>..<branch>` spans many unrelated commits; and a plain
// `origin/<base>..<branch>` is wrong too once origin/<base> moves during the
// sprint (a two-dot diff shows those base commits reversed). The fork point --
// `git merge-base origin/<base> <branch>` after a fresh fetch of <base> -- is
// the range that shows exactly the sprint's own changes.
//
// Runs on the REVIEWER's member (the checkout the reviewer diffs in), through
// runGitStep so an auth failure gets the same one-shot self-heal. Any failure
// throws: there is deliberately no fallback to the local base branch.

const REVIEW_BASE_SHA_RE = /^[0-9a-f]{40,64}$/i;

/**
 * @param {{ command: Function, member: string, baseBranch: string, branch: string, log?: Function,
 *   onAuthFailure?: Function, resolveMemberProvider?: (member: string) => Promise<string|undefined> }} opts
 * @returns {Promise<string>} the merge-base commit SHA
 */
export async function resolveReviewMergeBase({ command, member, baseBranch, branch, log = () => {}, onAuthFailure, resolveMemberProvider }) {
    if (typeof command !== 'function') throw new Error('resolveReviewMergeBase requires an injected command()');
    if (!member || !baseBranch || !branch) {
        throw new GitSyncError(
            `[Review Base] cannot compute the review diff base: member, base branch and branch are all required (got member='${member}', base='${baseBranch}', branch='${branch}').`,
            { member: member || null },
        );
    }
    const provider = await resolveGitProviderForClassification(resolveMemberProvider, member, log);
    const fetchCmd = `git fetch origin ${baseBranch}`;
    const fetchRes = await runGitStep({
        command, member, cmd: fetchCmd,
        label: `Fetch base branch '${baseBranch}' for the review diff base`,
        log, maxTransientRetries: 1, onAuthFailure, provider,
    });
    if (!fetchRes.ok) {
        throw new GitSyncError(
            `[Review Base] ${fetchCmd} failed on member '${member}', so the review diff base cannot be computed (no fallback to the local '${baseBranch}'): ${fetchRes.error}`,
            { member, gitOutput: fetchRes.error, details: { baseBranch, branch, kind: fetchRes.kind } },
        );
    }
    const mergeBaseCmd = `git merge-base origin/${baseBranch} ${branch}`;
    const mbRes = await runGitStep({
        command, member, cmd: mergeBaseCmd,
        label: `Merge base of origin/${baseBranch} and '${branch}' for the review diff`,
        log, maxTransientRetries: 1, onAuthFailure, provider,
    });
    if (!mbRes.ok) {
        throw new GitSyncError(
            `[Review Base] ${mergeBaseCmd} failed on member '${member}': ${mbRes.error}`,
            { member, gitOutput: mbRes.error, details: { baseBranch, branch, kind: mbRes.kind } },
        );
    }
    const raw = String(mbRes.output ?? '');
    // The last SHA-shaped line: tolerates stderr/profile noise around it.
    const shaLines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => REVIEW_BASE_SHA_RE.test(l));
    const sha = shaLines.length ? shaLines[shaLines.length - 1] : '';
    if (!REVIEW_BASE_SHA_RE.test(sha)) {
        throw new GitSyncError(
            `[Review Base] ${mergeBaseCmd} on member '${member}' did not return a commit SHA (output: ${JSON.stringify(raw)}).`,
            { member, gitOutput: raw, details: { baseBranch, branch } },
        );
    }
    log(`[Review Base] review diff base for '${branch}' on member '${member}': ${sha} (merge-base with origin/${baseBranch}).`);
    return sha;
}

/**
 * Final Review's review diff base: `resolve(member)` (resolveReviewMergeBase
 * bound to the sprint), retried ONCE on a GitSyncError (any other error,
 * e.g. a CancelledError, propagates unchanged). A second failure throws a GitSyncError
 * that says the Final Review was not dispatched, that the sprint's pushed
 * work is untouched, and how to relaunch. Never falls back to a local base.
 *
 * @param {(member: string) => Promise<string>} resolve
 * @param {{ member: string, branch: string, baseBranch: string, log?: Function }} opts
 * @returns {Promise<string>}
 */
export async function resolveFinalReviewMergeBase(resolve, { member, branch, baseBranch, log = () => {} }) {
    try {
        return await resolve(member);
    } catch (first) {
        // Only a git-sync failure is retried and re-worded. Anything else --
        // an operator cancel (CancelledError), a budget stop, a bug --
        // propagates unchanged and is not retried.
        if (!(first instanceof GitSyncError)) throw first;
        log(`[Review Base] Final Review: could not compute the review diff base on member '${member}' (${first.message}) -- retrying once.`);
        try {
            return await resolve(member);
        } catch (second) {
            if (!(second instanceof GitSyncError)) throw second;
            const message =
                `[Review Base] Final Review was NOT dispatched: the review diff base (git merge-base origin/${baseBranch} ${branch}) ` +
                `could not be computed on member '${member}' after one retry, and the review never falls back to the local '${baseBranch}' branch. ` +
                `Cause: ${second && second.message} ` +
                `No work is lost: the sprint's commits are on the remote branch '${branch}' and closed beads stay closed. ` +
                `Fix the fetch on member '${member}', then relaunch the sprint on the same branch '${branch}' with base '${baseBranch}'.`;
            log(message);
            throw new GitSyncError(message, {
                member,
                gitOutput: second && second.gitOutput ? second.gitOutput : null,
                details: { baseBranch, branch, stage: 'final-review-base' },
                cause: second,
            });
        }
    }
}
