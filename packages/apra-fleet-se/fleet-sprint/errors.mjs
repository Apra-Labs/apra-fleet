// apra-fleet-unw.15 -- typed error(s) local to the fleet-sprint runner.
//
// SprintPlanRejectedError is sprint-specific (it is only ever thrown by
// runner.js's Plan phase) so it lives here rather than in
// packages/apra-fleet-workflow/src/workflow/errors.mjs, which is the
// generic, package-wide error taxonomy for agent()/command() failures.
// It still extends WorkflowError so callers that only know about the
// generic taxonomy (e.g. a future top-level sprint-status classifier) can
// catch `WorkflowError` and still see this failure.

import { WorkflowError } from '@apralabs/apra-fleet-workflow';

// ---------------------------------------------------------------------------
// Neutral VCS failure taxonomy (apra-fleet-647.1.3.1)
// ---------------------------------------------------------------------------
//
// The provider-agnostic vocabulary VCSModule.classifyFailure() emits, and the
// ONLY vocabulary downstream code is allowed to branch on. It deliberately
// contains no provider words: a caller decides what to do from `kind` alone,
// never by re-reading raw stderr and never by asking which provider produced
// it. Provider-specific detail (an Azure DevOps 'TF401019', a GitHub HTTP
// status) travels separately in `providerCode` as a DIAGNOSTIC, never as a
// control-flow input.
//
//   AUTH_EXPIRED          The presented credential is missing, stale or
//                         rejected as invalid. RE-PROVISIONING CAN FIX IT --
//                         this is the kind the one-shot provision_vcs_auth
//                         self-heal path exists for.
//   AUTH_DENIED           The identity was understood and refused: the
//                         principal lacks access. Re-minting the SAME
//                         credential cannot fix it; an operator must grant
//                         access.
//   DIVERGED              The remote moved / a non-fast-forward, unmerged or
//                         conflicted state. Never retried blindly -- under the
//                         single-writer stance this is proof the invariant is
//                         already broken.
//   MERGE_CONFLICT        A REFINEMENT of DIVERGED (dolt provider only): a
//                         pull's merge stopped on row conflicts and was
//                         aborted, nothing changed. Collapses to the same
//                         'diverged' verdict everywhere (toDoltVerdict); only
//                         the launch/member-setup D-pull branches on it, to
//                         try the flattened-remote recovery before settle
//                         (see vcs-providers/dolt.mjs).
//   TRANSIENT             A network / server / lock blip. The ONLY kind for
//                         which `retryable` is true.
//   NO_REMOTE             No remote is configured at all -- there is nothing
//                         to push or pull. Benign, not an error condition.
//   EMPTY_REMOTE           A remote IS configured but has never had anything
//                         pushed into it (apra-fleet-647.1.3.2, dolt provider
//                         only today -- Dolt's "no branches found in remote"
//                         Error 1105). Distinct from NO_REMOTE (nothing
//                         configured at all): benign, nothing to reconcile.
//   REMOTE_UNREACHABLE     A configured remote cannot be opened at all (a
//                         deleted directory behind a file:// remote, a dead
//                         path). Distinct from TRANSIENT: retrying cannot
//                         help, the target is gone, not busy.
//   UNSUPPORTED_OPERATION The requested action is not implemented for this
//                         provider. A programming/config error; retrying and
//                         re-authenticating are both pointless.
//   MISSING_TOOL          The command's binary (bd, dolt, git, ...) could not
//                         be found on the member at all: PowerShell's "is not
//                         recognized as the name of a cmdlet", cmd.exe's "is
//                         not recognized as an internal or external command",
//                         POSIX "command not found" / ": not found", exit code
//                         127, spawn ENOENT. Checked BEFORE every provider
//                         rule (GitHub #616). Never retried and never routed
//                         to the credential self-heal -- re-provisioning
//                         cannot install a binary or fix a PATH.
//   UNKNOWN               Explicitly unrecognized. Never retried, never
//                         self-healed -- an unmatched stderr must surface, not
//                         be guessed at.
//
// `retryable` means exactly one thing: SAFE TO RE-RUN THE SAME COMMAND WITH NO
// REMEDIATION FIRST. It is therefore false for AUTH_EXPIRED even though the
// auth self-heal path does retry once -- that retry is only legal AFTER
// re-provisioning, which is remediation. REMOTE_UNREACHABLE is false for the
// same "retrying cannot help" reason.
export const VCS_FAILURE_KINDS = Object.freeze({
    AUTH_EXPIRED: 'AUTH_EXPIRED',
    AUTH_DENIED: 'AUTH_DENIED',
    DIVERGED: 'DIVERGED',
    MERGE_CONFLICT: 'MERGE_CONFLICT',
    TRANSIENT: 'TRANSIENT',
    NO_REMOTE: 'NO_REMOTE',
    EMPTY_REMOTE: 'EMPTY_REMOTE',
    REMOTE_UNREACHABLE: 'REMOTE_UNREACHABLE',
    UNRELATED_HISTORY: 'UNRELATED_HISTORY',
    UNSUPPORTED_OPERATION: 'UNSUPPORTED_OPERATION',
    MISSING_TOOL: 'MISSING_TOOL',
    UNKNOWN: 'UNKNOWN',
});

/** The kinds that are safe to retry with no remediation -- TRANSIENT only.
 *  See the `retryable` note above before adding to this set. */
export const VCS_RETRYABLE_KINDS = Object.freeze(new Set([VCS_FAILURE_KINDS.TRANSIENT]));

/** The kinds that mean "the credential is the problem" (either half of the
 *  AUTH split), for callers that route both to the same remediation. */
export const VCS_AUTH_KINDS = Object.freeze(new Set([
    VCS_FAILURE_KINDS.AUTH_EXPIRED,
    VCS_FAILURE_KINDS.AUTH_DENIED,
]));

/**
 * Thrown when a sprint's Plan phase exhausts its planning rounds (3, per
 * apra-fleet-unw.15) without the plan-reviewer returning an APPROVED
 * verdict. The sprint MUST NEVER proceed to Develop with an unapproved
 * plan -- this error is how that guarantee is enforced: it is not caught
 * anywhere in the Plan phase, so it unwinds runWithContext()'s promise and
 * fails the whole sprint run before any Doer dispatch occurs.
 *
 * @property {string|null} notes - the last plan-reviewer verdict's `notes`
 *   field (or a synthesized message if the reviewer never returned
 *   schema-valid output at all), carried through so a human/CI reading the
 *   failure knows exactly what was wrong with the plan.
 */
export class SprintPlanRejectedError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ notes?: string|null, cycle?: number, planningRounds?: number, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { notes = null, cycle, planningRounds, details, cause } = opts;
        super(message, {
            code: 'SPRINT_PLAN_REJECTED',
            details: { notes, cycle, planningRounds, ...details },
            cause,
        });
        this.notes = notes;
    }
}

/** Stable code of SprintBlockedOnOperatorError. */
export const SPRINT_BLOCKED_ON_OPERATOR_CODE = 'SPRINT_BLOCKED_ON_OPERATOR';
/** The terminalReason a run that ended blocked on an operator is recorded under. */
export const BLOCKED_ON_OPERATOR_TERMINAL_REASON = 'BLOCKED_ON_OPERATOR';

/**
 * Thrown when planning cannot go on until an operator answers a question (the
 * planner reported BLOCKED, or every remaining in-scope bead is held by an
 * open decision gate) and the run has no pause/resume channel to wait on. It
 * is NOT a plan rejection and NOT a crash: an operator answering the decision
 * is exactly what unblocks a relaunch.
 *
 * @property {string|null} question - the operator question
 * @property {string[]} beadIds - the bead(s) the question holds
 * @property {string|null} decisionBeadId - the decision bead filed for it, when one was
 */
export class SprintBlockedOnOperatorError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ question?: string|null, beadIds?: string[], decisionBeadId?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { question = null, beadIds = [], decisionBeadId = null, details, cause } = opts;
        super(message, {
            code: SPRINT_BLOCKED_ON_OPERATOR_CODE,
            details: { question, beadIds, decisionBeadId, ...details },
            cause,
        });
        this.name = 'SprintBlockedOnOperatorError';
        this.question = question;
        this.beadIds = beadIds;
        this.decisionBeadId = decisionBeadId;
    }
}

/**
 * apra-fleet-unw.17 (A5) -- thrown when the sprint's cycle loop detects N
 * consecutive cycles (default 2, per the pm skill mandate cited in the
 * issue text) with zero net change in the closed-bead count for the
 * sprint's scope. Before this issue, a permanently blocked/orphaned
 * in_progress bead (or a develop/review loop that keeps reopening and
 * re-failing the same bead(s) without ever closing anything new) had no
 * escape hatch other than burning every remaining cycle up to
 * `max_cycles` -- this error aborts loudly and early instead, with the
 * per-cycle closed-count history attached so a human/CI reading the
 * failure can see exactly where progress stopped.
 *
 * Never caught inside runner.js's cycle loop -- it unwinds
 * `runWithContext()`'s promise and fails the whole sprint run, the same
 * way `SprintPlanRejectedError` does for an unapproved plan.
 *
 * @property {number} staleCycles - how many consecutive cycles showed zero progress
 * @property {number[]} closedCountHistory - closed-bead count in scope, per cycle, in order
 * @property {number} [highWaterClosedCount] - N9 (apra-fleet-unw2.7): the
 *   highest closed-bead count observed at any point this sprint (the
 *   high-water mark progress is measured against)
 * @property {string[]} [thrashIds] - N9: bead ids reopened more than the
 *   reopen-thrash threshold this sprint, i.e. the beads most likely
 *   responsible for a close/reopen oscillation stall
 * @property {string[]} [blockerIds] - apra-fleet-mjo: the bead ids still open
 *   at/above goal priority when the stall was declared, i.e. exactly what an
 *   operator must clear. Counts alone cannot answer "blocked on what?".
 *   Also names every bead set aside for the run (doer-BLOCKED and its
 *   dependents), plus the pseudo-id 'deploy' when the deploy is set aside.
 * @property {Record<string, string>} [blockerReasons] - blocker id -> reason
 *   (with first-seen cycle/round) for the set-aside blockers.
 * @property {object[]} [setAside] - the run's set-aside records, rendered as
 *   the "Set aside this run" report section (see ./set-aside.mjs).
 */
export class StalledSprintError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ staleCycles?: number, closedCountHistory?: number[], highWaterClosedCount?: number, thrashIds?: string[], blockerIds?: string[], blockerReasons?: Record<string, string>, setAside?: object[], waited?: object[], cycle?: number,
     *   closedThisRun?: Array<{ id: string, title?: string }>, openAtGoalIds?: string[], deferredAtGoal?: string[], reopenedThenClosed?: string[],
     *   lastReview?: { verdict: string, notes?: string, site?: string, cycle?: unknown }|null, details?: object, cause?: unknown }} [opts]
     *   closedThisRun / openAtGoalIds / deferredAtGoal / reopenedThenClosed /
     *   lastReview: what the [ABORTED] PR body reports about the run's work;
     *   kept in details only when given.
     *   Every other key a caller passes is kept in details as given, so a new
     *   diagnostic at a throw site cannot be lost here.
     */
    constructor(message, opts = {}) {
        const { staleCycles = null, closedCountHistory = [], highWaterClosedCount = null, thrashIds = [], blockerIds = [], blockerReasons = {}, setAside = [], waited = [], cycle, details, cause, ...given } = opts;
        const extra = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined));
        if (waited.length > 0) extra.waited = waited;
        super(message, {
            code: 'SPRINT_STALLED',
            details: { staleCycles, closedCountHistory, highWaterClosedCount, thrashIds, blockerIds, blockerReasons, setAside, cycle, ...extra, ...details },
            cause,
        });
        this.staleCycles = staleCycles;
        this.closedCountHistory = closedCountHistory;
        this.highWaterClosedCount = highWaterClosedCount;
        this.thrashIds = thrashIds;
        this.blockerIds = blockerIds;
        this.blockerReasons = blockerReasons;
        this.setAside = setAside;
        // The run's wait records (./set-aside.mjs collectWaitEntries): the
        // "Waited this run" line of an [ABORTED] PR body.
        this.waited = waited;
    }
}

/**
 * apra-fleet-unw2.6 (N8) -- thrown when the reviewer persistently returns a
 * self-contradictory verdict: `CHANGES_NEEDED` with BOTH `reopenIds` and
 * `newTasks` empty. That combination is schema-legal but semantically
 * meaningless -- `CHANGES_NEEDED` asserts more work is required, yet the
 * verdict names nothing to reopen and proposes no new follow-up work, so
 * there is nothing for the orchestrator to act on. Left unhandled, this
 * "verdict" can never resolve to APPROVED and never produces a reopened/new
 * bead either, so a cycle loop that keeps hitting it makes no closed-bead
 * progress -- which apra-fleet-unw.17's stall-abort bookkeeping cannot tell
 * apart from genuine no-progress, and can misreport an otherwise-finished
 * sprint (every bead already closed) as `StalledSprintError`.
 *
 * The cycle loop retries the review dispatch exactly once when this
 * contradiction is first seen (the reviewer may have been dispatched with
 * stale/incomplete context); if the SAME contradiction repeats on the
 * retry, this error is thrown instead of letting the round silently
 * accumulate toward stall-abort. Never caught inside runner.js's cycle
 * loop -- it unwinds `runWithContext()`'s promise and fails the whole
 * sprint run, the same way `StalledSprintError`/`SprintPlanRejectedError` do.
 *
 * @property {number} cycle - the outer sprint cycle the violation occurred in
 * @property {string|null} notes - the reviewer's own `notes` field from the
 *   contradictory verdict, carried through for a human/CI reading the failure
 */
export class ReviewerContractViolationError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ cycle?: number, notes?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { cycle, notes = null, details, cause } = opts;
        super(message, {
            code: 'REVIEWER_CONTRACT_VIOLATION',
            details: { cycle, notes, ...details },
            cause,
        });
        this.cycle = cycle;
        this.notes = notes;
    }
}

/**
 * apra-fleet-eft.8.1 (Plan Part 3.1/3.3, risk 2) -- thrown when an
 * orchestrator-bracketed git sync (G-pull / G-push) discovers that a member
 * has DIVERGED from the shared sprint branch: a `git merge --ff-only` that
 * could not fast-forward, an unmerged/conflicted `git pull --rebase`, or a
 * `git push` still rejected as non-fast-forward AFTER the single bounded
 * pull-rebase retry.
 *
 * Divergence is the hard, non-retryable failure class in the single-writer
 * token-passing model: because the writer pushes and the next reader pulls,
 * every intra-sprint merge is fast-forward BY CONSTRUCTION, so a non-FF state
 * means the invariant is already broken. It MUST NEVER be auto-resolved or
 * retried blindly -- the whole point of a distinct typed error (vs a generic
 * CommandError) is that the classifier can tell "diverged -> abort" apart from
 * "transient -> retry" and route the two differently.
 *
 * @property {string|null} member - the member whose checkout diverged
 * @property {string|null} gitOutput - the raw git stderr/stdout that proved divergence
 * @property {string|null} operation - which bracket step diverged
 *   ('pull' | 'push' | 'push-rebase')
 */
export class GitDivergedError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, gitOutput?: string|null, operation?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { member = null, gitOutput = null, operation = null, details, cause } = opts;
        super(message, {
            code: 'GIT_DIVERGED',
            details: { member, gitOutput, operation, ...details },
            cause,
        });
        this.member = member;
        this.gitOutput = gitOutput;
        this.operation = operation;
    }
}

/**
 * apra-fleet-eft.8.1 -- thrown when an orchestrator-bracketed git sync
 * (G-pull / G-push) fails for a reason that is NOT divergence and that
 * SURVIVED the bounded transient-retry budget: a transient class failure
 * (network unreachable, an index/ref lock) that kept failing after its
 * allowed retries, or an unclassifiable git failure that must not be retried
 * blindly.
 *
 * This is the counterpart to {@link GitDivergedError}: both extend
 * WorkflowError and both carry the member and raw git output, but they are
 * deliberately distinct types so a caller/test can assert the two failure
 * classifications (transient-retry-exhausted vs diverged-abort) SEPARATELY,
 * which is the crux of risk 2 in the plan.
 *
 * @property {string|null} member - the member whose sync failed
 * @property {string|null} gitOutput - the raw git stderr/stdout of the failure
 */
export class GitSyncError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, gitOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { member = null, gitOutput = null, details, cause } = opts;
        super(message, {
            code: 'GIT_SYNC_FAILED',
            details: { member, gitOutput, ...details },
            cause,
        });
        this.member = member;
        this.gitOutput = gitOutput;
    }
}

/**
 * apra-fleet-eft.9.1 (Plan Part 3.3) -- thrown when an orchestrator-bracketed
 * DOLT sync (D-pull / D-push of the shared beads database) discovers a
 * divergence that the fixed, mechanical conflict policy could NOT close: a
 * `bd dolt pull` that reports a data/merge conflict outside a push-loser's
 * reconcile, or a `bd dolt push` STILL rejected after the single bounded
 * pull-then-repush reconcile.
 *
 * This is the Dolt counterpart of {@link GitDivergedError}. The beads-sync
 * conflict policy is deliberately NOT per-conflict judgment: it is
 * first-successful-pusher-wins, with ours/theirs decided mechanically by which
 * clone is doing the resolving (the push loser reconciles by pulling the
 * winner's state, then re-pushes). A divergence that outlives that one bounded
 * reconcile is a hard, non-retryable failure -- surfacing it as a distinct
 * typed error lets callers/tests tell "diverged -> abort" apart from
 * "transient -> retry", exactly as the git brackets do.
 *
 * @property {string|null} member - the member whose beads clone diverged
 * @property {string|null} doltOutput - the raw `bd dolt` stderr/stdout that proved divergence
 * @property {string|null} operation - which bracket step diverged
 *   ('pull' | 'push' | 'push-reconcile')
 */
export class DoltDivergedError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, operation?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { member = null, doltOutput = null, operation = null, details, cause } = opts;
        super(message, {
            code: 'DOLT_DIVERGED',
            details: { member, doltOutput, operation, ...details },
            cause,
        });
        this.member = member;
        this.doltOutput = doltOutput;
        this.operation = operation;
    }
}

/**
 * apra-fleet-eft.9.1 (Plan Part 3.3) -- thrown when an orchestrator-bracketed
 * DOLT sync (D-pull / D-push) fails for a reason that is NOT divergence and
 * that SURVIVED the bounded transient-retry budget: a transient-class failure
 * (network unreachable, a server/lock hiccup) that kept failing after its
 * allowed retries, or an unclassifiable `bd dolt` failure that must not be
 * retried blindly.
 *
 * The Dolt counterpart of {@link GitSyncError}: deliberately a distinct type
 * from {@link DoltDivergedError} so a caller/test can assert the two failure
 * classifications (transient-retry-exhausted vs diverged-abort) SEPARATELY.
 *
 * @property {string|null} member - the member whose beads sync failed
 * @property {string|null} doltOutput - the raw `bd dolt` stderr/stdout of the failure
 */
export class DoltSyncError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { member = null, doltOutput = null, details, cause } = opts;
        super(message, {
            code: 'DOLT_SYNC_FAILED',
            details: { member, doltOutput, ...details },
            cause,
        });
        this.member = member;
        this.doltOutput = doltOutput;
    }
}

/**
 * The failure class a Dolt sync that ended on a VCS CREDENTIAL failure is
 * logged under. Infrastructure, not a review outcome: the remote refused (or
 * could not ask for) the member's git credential, so no read of the shared
 * beads state happened at all.
 */
export const DOLT_CREDENTIAL_FAILURE_CLASS = 'dolt-sync-credentials';

/**
 * The remedy every credential-class Dolt sync failure names. Works for a
 * local member (which has no fleet-provisioned credential to re-mint) and a
 * remote member alike: bd's git runs with terminal prompts and credential
 * manager dialogs disabled, so the credential must answer without prompting.
 */
export const DOLT_CREDENTIAL_REMEDY =
    'Remedy: on that member, configure a git credential for the beads Dolt remote that answers without prompting '
    + '(a stored credential or credential helper -- bd runs git with terminal prompts and credential manager dialogs disabled), '
    + 'or, for a remote member, re-provision its VCS auth with provision_vcs_auth; then re-run.';

/**
 * True when `err` (or an error on its `cause` chain) is a DoltSyncError the
 * sync layer classified as a VCS credential failure (`details.kind === 'auth'`
 * -- including a non-interactive prompt refusal such as "terminal prompts
 * disabled" or "could not read Username"). A divergence is never one: it is a
 * different class (DoltDivergedError), and a non-credential sync failure
 * carries no 'auth' kind.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isDoltCredentialFailure(err) {
    const seen = new Set();
    for (let e = err; e && typeof e === 'object' && !seen.has(e); e = e.cause) {
        seen.add(e);
        if (e instanceof DoltSyncError && e.details && e.details.kind === 'auth') return true;
    }
    return false;
}

/** Stable error code of SupervisorUnreachableError. */
export const SUPERVISOR_UNREACHABLE_CODE = 'SUPERVISOR_UNREACHABLE';

/**
 * The fleet-sprint supervisor's HTTP service (dolt push mutex, child-id
 * allocator) could not be reached: either every connection attempt was
 * refused for the whole wait budget, or the connection failed at the
 * transport level (reset / hang-up). Infrastructure, never a credential
 * failure -- the remedy names the supervisor so the operator does not chase
 * a remote or credential that is fine.
 *
 * @property {string} serviceUrl - the supervisor URL that did not answer
 */
export class SupervisorUnreachableError extends WorkflowError {
    /**
     * @param {string} serviceUrl
     * @param {{ detail?: string, details?: object, cause?: unknown }} [opts]
     */
    constructor(serviceUrl, opts = {}) {
        const { detail, details, cause } = opts;
        super(
            `The fleet-sprint supervisor at ${serviceUrl} is not answering${detail ? ` (${detail})` : ''} -- start it (see the fleet-supervisor skill) and re-run.`,
            { code: SUPERVISOR_UNREACHABLE_CODE, details: { serviceUrl, ...details }, cause },
        );
        this.name = 'SupervisorUnreachableError';
        this.serviceUrl = serviceUrl;
    }
}

/**
 * True when `err` (or an error on its `cause` chain) is a
 * SupervisorUnreachableError.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isSupervisorUnreachableFailure(err) {
    const seen = new Set();
    for (let e = err; e && typeof e === 'object' && !seen.has(e); e = e.cause) {
        seen.add(e);
        if (e instanceof SupervisorUnreachableError) return true;
    }
    return false;
}

/** Stable error code of DoltWindowsSpawnLimitError. */
export const DOLT_WINDOWS_SPAWN_LIMIT_CODE = 'DOLT_WINDOWS_SPAWN_LIMIT';

/**
 * A D-pull/D-push that kept failing because Windows refused to start bd/dolt's
 * git child processes (CreateProcess ERROR_NOT_ENOUGH_MEMORY, the Windows
 * process-creation limit) until its transient retry budget ran out. A
 * DoltSyncError subtype, so every existing DoltSyncError handler (degrade/fatal
 * policy, classifySyncError -> 'transient') still applies; the stable `code`
 * lets a caller tell it apart from a generic sync failure.
 */
export class DoltWindowsSpawnLimitError extends DoltSyncError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: 'transient', cause: 'windows-spawn-limit', ...opts.details } });
        this.name = 'DoltWindowsSpawnLimitError';
        this.code = DOLT_WINDOWS_SPAWN_LIMIT_CODE;
    }
}

/** Stable error code of DoltUnrelatedHistoryError. */
export const DOLT_UNRELATED_HISTORY_CODE = 'DOLT_UNRELATED_HISTORY';

/** The failure kind DoltUnrelatedHistoryError carries in details.kind. */
export const DOLT_UNRELATED_HISTORY_KIND = 'unrelated-history';

/**
 * A D-pull/D-push whose beads clone and the shared remote have NO common
 * ancestor (independent histories: e.g. a clone created with its own `bd init`,
 * or a remote whose history was rewritten). Not an ordinary divergence: a
 * settle (merge) needs a common ancestor, so none is attempted. The raw output
 * is in `doltOutput`; details.kind is 'unrelated-history' and details.operation
 * is 'pull' | 'push'. A DoltSyncError subtype, so every existing DoltSyncError
 * handler still applies -- and it is deliberately NOT a DoltDivergedError, so
 * nothing treats it as a settle-able conflict.
 */
export class DoltUnrelatedHistoryError extends DoltSyncError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: DOLT_UNRELATED_HISTORY_KIND, ...opts.details } });
        this.name = 'DoltUnrelatedHistoryError';
        this.code = DOLT_UNRELATED_HISTORY_CODE;
    }
}

/** Stable error code of BeadsFlattenRecoveryRefusedError. */
export const BEADS_FLATTEN_RECOVERY_REFUSED_CODE = 'BEADS_FLATTEN_RECOVERY_REFUSED';

/** Stable error code of BeadsFlattenRecoveryFailedError. */
export const BEADS_FLATTEN_RECOVERY_FAILED_CODE = 'BEADS_FLATTEN_RECOVERY_FAILED';

/**
 * The automatic recovery of a clone whose shared beads remote shares no
 * history with it (beads-flatten-recovery.mjs) found local work the rewritten
 * remote does not hold, so it REFUSED: the clone was put back exactly as it
 * was and nothing was replayed. `details.localOnly` lists
 * `{ id, kind, reason, localUpdatedAt?, freshUpdatedAt?, items?, unverified? }`
 * (kind: absent | changed | dependency | label | comment | deleted),
 * `details.exportPath` the
 * pre-recovery export of the clone. A DoltSyncError subtype (kind
 * 'unrelated-history'), so every existing DoltSyncError handler applies.
 */
export class BeadsFlattenRecoveryRefusedError extends DoltSyncError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: DOLT_UNRELATED_HISTORY_KIND, ...opts.details } });
        this.name = 'BeadsFlattenRecoveryRefusedError';
        this.code = BEADS_FLATTEN_RECOVERY_REFUSED_CODE;
    }
}

/**
 * The automatic recovery of an unrelated-history clone failed on a step
 * (export, rename, bootstrap, ...). Every step after the clone's .beads was
 * moved aside is undone before this is thrown; `details.step` names the
 * failed step and `details.restored` whether the original .beads is back in
 * place. A DoltSyncError subtype (kind 'unrelated-history').
 */
export class BeadsFlattenRecoveryFailedError extends DoltSyncError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: DOLT_UNRELATED_HISTORY_KIND, ...opts.details } });
        this.name = 'BeadsFlattenRecoveryFailedError';
        this.code = BEADS_FLATTEN_RECOVERY_FAILED_CODE;
    }
}

/** Stable error code of DoltLockHeldError. */
export const DOLT_BEADS_LOCK_HELD_CODE = 'DOLT_BEADS_LOCK_HELD';

/**
 * A D-pull/D-push that was still waiting after the lock-holder watchdog fired
 * while a process OTHER than this sync (one that started before the sync
 * attempt did) held a beads lock on the member. Raised in bounded time instead
 * of waiting out the inactivity timeout; `details.holders` lists each holder
 * ({ pid, ageS, lock, commandLine }). A DoltSyncError subtype, so every
 * existing DoltSyncError handler still applies.
 */
export class DoltLockHeldError extends DoltSyncError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: 'lock-held', ...opts.details } });
        this.name = 'DoltLockHeldError';
        this.code = DOLT_BEADS_LOCK_HELD_CODE;
    }
}

/** Stable error code of DoltSyncTimeLimitError. */
export const DOLT_SYNC_TIME_LIMIT_CODE = 'DOLT_SYNC_TIME_LIMIT';

/**
 * A D-pull/D-push that was still running when its total time limit ran out
 * (the heartbeat that keeps a long, silent transfer alive stops at the limit,
 * then the silence timeout ends it). Not retried: the transfer is too large or
 * too slow, and the same transfer would hit the same limit again. details.kind
 * is 'time-limit'; details.limitS / details.elapsedS carry the numbers. A
 * DoltSyncError subtype, so every existing DoltSyncError handler still applies.
 */
export class DoltSyncTimeLimitError extends DoltSyncError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: 'time-limit', ...opts.details } });
        this.name = 'DoltSyncTimeLimitError';
        this.code = DOLT_SYNC_TIME_LIMIT_CODE;
    }
}

/** The failure kind DoltPushRaceError carries in details.kind. */
export const DOLT_PUSH_RACE_KIND = 'remote-race';

/**
 * A D-push that kept losing the race to other writers on the shared remote:
 * every push was rejected non-fast-forward, every reconcile pull in between
 * merged cleanly, the bounded reconcile loop ran out of cycles, and the
 * deterministic settle (when wired) did not recover it. Its message names the
 * race; details.kind is 'remote-race' and details.attempts the number of
 * reconcile cycles run.
 *
 * A DoltDivergedError subtype on purpose: a push that stays rejected after
 * clean pulls cannot be told apart from a wedged clone, so every existing
 * divergence handler (BEADS_SYNC_CONFLICT terminal reason, conflict-dump
 * capture, degraded 'diverged' outcome) still applies, and it keeps the
 * DOLT_DIVERGED code those handlers key on. A caller that wants the finer
 * reason reads `kind` / details.kind.
 */
export class DoltPushRaceError extends DoltDivergedError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, operation?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: DOLT_PUSH_RACE_KIND, ...opts.details } });
        this.name = 'DoltPushRaceError';
        this.kind = DOLT_PUSH_RACE_KIND;
    }
}

/**
 * Thrown by preflightBeadsHealthGate() when the backlog member's beads clone
 * holds local schema migrations bd auto-applied but never published (the
 * pre-dispatch D-pull fails "local changes would be stomped by merge") AND the
 * publish-and-retry heal could not recover. A DoltSyncError subtype, so every
 * existing DoltSyncError handler still applies; the message names the cause
 * and the exact fix commands.
 */
export class UnpublishedSchemaMigrationsError extends DoltSyncError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, doltOutput?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        super(message, { ...opts, details: { kind: 'unpublished-schema-migrations', ...opts.details } });
        this.name = 'UnpublishedSchemaMigrationsError';
    }
}

/**
 * apra-fleet dolt-settle redesign (see fleet-sprint/docs/dolt-sync-redesign.md
 * Part 5) -- thrown by settleDoltConflicts() when a member has no usable,
 * correctly-pinned `dolt` binary and settle's own install/repair ladder
 * (probe -> install -> kill-blocking-process-and-retry -> warn-and-fall-back-
 * to-a-functionally-probed-alternative) could not produce one. This is an
 * ordinary operational/infra failure under the existing degraded/fatal
 * taxonomy -- NOT an escalation tier, exactly the same posture as
 * DoltSyncError for "server wouldn't start". It is deliberately NOT thrown
 * for the "wrong version but a functional fallback was found and passed its
 * preflight" case (Part 5.6) -- that path proceeds with a warning instead;
 * this error is reserved for "no runnable dolt at all" or "unsupported
 * platform/arch with nothing usable already present".
 *
 * @property {string|null} member - the member with no usable dolt binary
 * @property {string|null} probedPath - the path settle probed/attempted to install to
 * @property {string|null} probeOutput - the raw probe/install failure output
 * @property {string|null} repairCommand - the exact manual command an operator can run to fix this
 */
export class DoltBinaryUnavailableError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, probedPath?: string|null, probeOutput?: string|null, repairCommand?: string|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { member = null, probedPath = null, probeOutput = null, repairCommand = null, details, cause } = opts;
        super(message, {
            code: 'DOLT_BINARY_UNAVAILABLE',
            details: { member, probedPath, probeOutput, repairCommand, ...details },
            cause,
        });
        this.member = member;
        this.probedPath = probedPath;
        this.probeOutput = probeOutput;
        this.repairCommand = repairCommand;
    }
}

// ---------------------------------------------------------------------------
// Non-retryable dispatch failures (stabilization Issue 43 / smoke rehearsal)
// ---------------------------------------------------------------------------
//
// An authentication or workspace-trust failure is deterministic: the member's
// credential/trust state does not change between attempts, so every retry
// burns a full dispatch budget to reproduce the identical failure (observed
// live: 5 planner retries x 15-minute interactive timeouts against an
// unauthenticated member = 75 wasted minutes for an error that was terminal
// at second zero). The fleet server already classifies these categories as
// non-retryable (src/utils/prompt-errors.ts isRetryable()); this mirrors
// that judgment on the engine side, keyed off the server's own error-message
// signatures since the message string was, until apra-fleet-391, all that
// crossed the dispatch boundary. execute-prompt.ts now also emits a
// structured `details.reason` ('auth' | 'workspace_not_trusted') on
// AgentDispatchError -- checked FIRST below since it can't be fooled by
// auth-like noise in an unrelated failure's message text; the regex remains
// as a fallback for older/mocked errors that only ever set `.message`.
// The server refuses a dispatch (no LLM call made) when the member's stored
// credential env vars cannot be delivered without a command line: a relay
// member or one with SFTP disabled. Deterministic -- the member's channel does
// not change between attempts -- so it is non-retryable. It is deliberately
// NOT an LLM-auth failure (isAuthDispatchError): the credential is present
// but undeliverable, so provision_llm_auth self-heal cannot fix it; the
// operator must enable SFTP or clear/provide the credential on the member.
export const SECRET_DELIVERY_UNAVAILABLE_REASON = 'secret_delivery_unavailable';
// execute_command refused a {{secret.NAME}} before running anything (missing,
// expired, not shared with the member, deny policy, failed live helper): the
// same call refuses again until the operator changes the secret.
export const SECRET_REFUSED_REASON = 'secret_refused';
export const SECRET_DELIVERY_UNAVAILABLE_REMEDY = 'enable SFTP on the member, or clear its stored credentials (provision_llm_auth with clear_stored_credentials) and provide the credential on the member itself';

// execute_prompt early rejections (dispatched:false) that depend only on the
// request or the member's static configuration, never on timing: every retry
// re-sends the same arguments and is rejected identically. Keyed on the
// structured details.reason only, never on message text.
export const DETERMINISTIC_REJECTION_REASONS = Object.freeze([
    'secret_in_prompt', 'invalid_arguments', 'substitution_failed', 'provider_none', 'agent_file_not_found',
]);

// The work folder's own settings change where the member's LLM CLI sends its
// requests and sign-in, so the server refused the launch (no LLM call). Only a
// person can say whether that is intended; every attempt refuses again.
export const PROJECT_REDIRECTS_MODEL_TRAFFIC_REASON = 'project_redirects_model_traffic';

// The member's LLM CLI refused the model and the server's own one-shot
// fallback (the first model the CLI lists) found nothing it accepts.
// Deterministic -- the model setting does not change between attempts -- so
// a retry would only repeat the refusal. Fixed by correcting the member's
// model_tiers.
export const INVALID_MODEL_DISPATCH_REASON = 'invalid_model';

const NON_RETRYABLE_DISPATCH_RE = /authentication failed|failed to authenticate|oauth session expired|could not be refreshed|not logged in|workspace not trusted|has not been trusted/i;

/**
 * True when a dispatch error can NEVER be fixed by retrying (auth /
 * workspace-trust failures). Callers must abort their retry loop and surface
 * the error immediately, with remediation left to the operator.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isNonRetryableDispatchError(err) {
    const reason = err?.details?.reason;
    if (reason === 'auth' || reason === 'workspace_not_trusted'
        || reason === 'preflight_auth_missing' || reason === 'preflight_auth_expired'
        || reason === SECRET_DELIVERY_UNAVAILABLE_REASON
        || reason === SECRET_REFUSED_REASON
        || reason === PROJECT_REDIRECTS_MODEL_TRAFFIC_REASON
        || reason === INVALID_MODEL_DISPATCH_REASON
        || DETERMINISTIC_REJECTION_REASONS.includes(reason)) return true;
    return NON_RETRYABLE_DISPATCH_RE.test(String(err?.message ?? ''));
}

// apra-fleet-391: subset of NON_RETRYABLE_DISPATCH_RE that is specifically an
// LLM credential failure (as opposed to workspace-trust, which
// provision_llm_auth cannot fix -- that needs an operator to run `claude
// --dangerously-skip-permissions` or trust the folder interactively).
const AUTH_DISPATCH_RE = /authentication failed|failed to authenticate|oauth session expired|could not be refreshed|not logged in/i;

/**
 * True when a dispatch error is specifically an LLM auth/credential failure
 * (not workspace-trust) -- the subset self-heal via provision_llm_auth can
 * actually fix.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAuthDispatchError(err) {
    const reason = err?.details?.reason;
    if (reason === 'auth' || reason === 'preflight_auth_missing' || reason === 'preflight_auth_expired') return true;
    return AUTH_DISPATCH_RE.test(String(err?.message ?? ''));
}

// apra-fleet-3b8p.1: a failed LLM-auth self-heal is TERMINAL for the dispatch
// ladder that attempted it. The heal (provision_llm_auth) already ran once;
// when it did not confirm working credentials -- the call failed, the member
// is local (only an interactive /login refreshes it), or the server's
// post-deploy auth test failed (reason 'deployed_unverified', e.g. a revoked
// OAuth token) -- no retry, backoff wait or later attempt can succeed, so the
// ladder throws this error at once, naming the member, the cause and the fix.
export const LLM_AUTH_SELF_HEAL_FAILED_CODE = 'LLM_AUTH_SELF_HEAL_FAILED';
export const LLM_AUTH_SELF_HEAL_REMEDY = 'the owner must re-login with /login on the source machine, then re-run provision_llm_auth (or provision an API key)';

/**
 * Thrown by the dispatch retry ladder when an LLM-auth failure's one bounded
 * self-heal did not heal it. Carries the member, the heal's cause (for a
 * failed post-deploy auth test: the server's Auth test line verbatim) and
 * the remedy. The message keeps the original dispatch error text, so a caller
 * reading only `.message` still sees the auth failure itself.
 *
 * @property {string|null} member
 * @property {string|null} roleLabel
 * @property {string|null} reason - the heal outcome's reason (e.g. 'deployed_unverified')
 * @property {string} healCause - why the heal did not heal
 * @property {string} remedy
 */
export class LlmAuthSelfHealFailedError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, roleLabel?: string|null, reason?: string|null, healCause?: string, remedy?: string, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const {
            member = null, roleLabel = null, reason = null,
            healCause = 'provision_llm_auth did not heal the LLM auth failure',
            remedy = LLM_AUTH_SELF_HEAL_REMEDY, details, cause,
        } = opts;
        super(message, {
            code: LLM_AUTH_SELF_HEAL_FAILED_CODE,
            details: { member, roleLabel, healReason: reason, healCause, remedy, ...details },
            cause,
        });
        this.name = 'LlmAuthSelfHealFailedError';
        this.member = member;
        this.roleLabel = roleLabel;
        this.reason = reason;
        this.healCause = healCause;
        this.remedy = remedy;
    }
}

// ---------------------------------------------------------------------------
// apra-fleet-04g.6 -- infrastructure dispatch failures (NOT a test verdict)
// ---------------------------------------------------------------------------
//
// execute-prompt.ts emits these structured `reason`s when the member CLI
// itself failed to deliver a parseable result envelope, as opposed to running
// a task to a real pass/fail conclusion:
//   - 'empty_response'         -- CLI exited 0 but produced no parseable output
//                                 (died silently mid-turn without printing its
//                                 result envelope; observed live cycle C4).
//   - 'dispatch_failed'        -- strategy.execCommand threw, e.g. an
//                                 inactivity timeout kill or an SSH/transport
//                                 failure (observed live cycle C5: a 3600000ms
//                                 inactivity timeout).
//   - 'orphan_recovery_timeout'-- the SSH channel was lost while the CLI was
//                                 still running and it was still alive after
//                                 the recovery window; the pid was killed with
//                                 no result recovered.
//   - 'stalled'                 -- a confirmed stall (no member-side progress
//                                 for the whole stall threshold) killed the
//                                 remote pid and aborted the in-flight dispatch
//                                 (apra-fleet-3c9.1). Like the others, no test
//                                 verdict was ever produced.
//   - 'agent_never_started'     -- the member's session log never appeared at
//                                 its authoritative path within the inactivity
//                                 threshold; the process was killed before it
//                                 ever ran the task.
//   - 'max_total_time'          -- the dispatch ran out of max_total_s (measured
//                                 from the call, setup included) and was
//                                 stopped. Before this reason existed the same
//                                 kill surfaced as 'dispatch_failed'.
//   - 'transport_failure'       -- the fleet tool call itself failed at the
//                                 transport (e.g. the SSH channel to the member
//                                 could not be opened) and the server reported
//                                 it as a bare tool error, not a classified
//                                 execute_prompt result (agent() in the
//                                 workflow engine). No result envelope exists.
//
// For an integ-test-runner dispatch, all of these mean "no test verdict was
// ever produced" -- the run never reported pass or fail. Treating them as a
// genuine passed:false FAIL (the pre-04g.6 behavior) is a false negative: it
// records a test failure that never happened and blocks the sprint's confidence
// check on an infra fault. Callers use this classifier to (a) retry once via a
// session resume and (b) failing that, record the cycle as INCONCLUSIVE rather
// than a test FAIL -- exactly as the part-2 stale-evidence path already does.
const INFRA_DISPATCH_REASONS = new Set(['empty_response', 'dispatch_failed', 'orphan_recovery_timeout', 'stalled', 'agent_never_started', 'max_total_time', 'preflight_offline', 'transport_failure']);

/**
 * True when a dispatch error is an INFRASTRUCTURE failure (the member CLI never
 * delivered a parseable result envelope) rather than a genuine task
 * pass/fail conclusion -- keyed off the server's structured `details.reason`.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isInfraDispatchFailure(err) {
    return INFRA_DISPATCH_REASONS.has(err?.details?.reason);
}

// ---------------------------------------------------------------------------
// apra-fleet-hzeb.4.1 -- usage-limit dispatch classification
// ---------------------------------------------------------------------------
//
// execute_prompt relays a provider's usage-limit signal (e.g. Claude's 429
// classified via detectUsageLimit) as a structured `details.reason ===
// 'usage_limit'` on the AgentDispatchError it throws (src/tools/execute-
// prompt.ts), mirroring the existing `details.reason` classifiers above
// (isInfraDispatchFailure, isNonRetryableDispatchError). This is the ONLY
// vocabulary a caller may key on -- NEVER regex on message text, since a
// usage-limit message is provider-specific prose that can drift or be
// localized (see isInfraDispatchFailure's own header for the same
// discipline).
export const USAGE_LIMIT_DISPATCH_REASON = 'usage_limit';

/**
 * True when a dispatch error is a provider usage-limit hit, keyed off the
 * server's structured `details.reason` -- never on message text.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isUsageLimitDispatchError(err) {
    return err?.details?.reason === USAGE_LIMIT_DISPATCH_REASON;
}

/**
 * The provider's usage-limit signal object (see providers/provider.ts's
 * UsageLimitSignal contract) carried on a usage-limit dispatch error, or
 * `null` when the error carries none (e.g. it is not a usage-limit error at
 * all, or a provider that classified the reason but supplied no signal
 * detail).
 * @param {unknown} err
 * @returns {object|null}
 */
export function usageLimitOf(err) {
    return err?.details?.usageLimit ?? null;
}

/**
 * Thrown by the fleet-sprint usage-limit pause/resume controller
 * (apra-fleet-hzeb.4.2, the follow-up to this task) when a dispatch has been
 * paused and re-probed until its budget (USAGE_LIMIT_MAX_WAIT_S /
 * USAGE_LIMIT_MAX_REPROBES in role-policies.mjs) is exhausted with no
 * successful resume. Registered in isTypedAbortError() (abort.mjs) so a
 * give-up routes through finalizeAbort() / an [ABORTED] PR, exactly like
 * every other unrecoverable sprint-abort class in that curated list -- a
 * member permanently rate-limited past every allowed wait/reprobe is exactly
 * as terminal as a stalled sprint or an unmergeable divergence.
 *
 * @property {string|null} member - the member whose dispatch hit the usage limit
 * @property {string|null} roleLabel - the role/label of the dispatch that was paused
 * @property {number|null} firstHitAt - epoch ms of the first usage-limit hit
 * @property {number|null} lastResumeAt - epoch ms of the provider's last reported resumeAt
 * @property {number} reprobes - how many re-probe attempts were made before giving up
 * @property {number} waitedMs - total wall-clock time spent paused across all reprobes
 */
export class UsageLimitWaitExhaustedError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, roleLabel?: string|null, firstHitAt?: number|null, lastResumeAt?: number|null, reprobes?: number, waitedMs?: number, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const {
            member = null, roleLabel = null, firstHitAt = null, lastResumeAt = null,
            reprobes = 0, waitedMs = 0, details, cause,
        } = opts;
        super(message, {
            code: 'USAGE_LIMIT_WAIT_EXHAUSTED',
            details: { member, roleLabel, firstHitAt, lastResumeAt, reprobes, waitedMs, ...details },
            cause,
        });
        this.member = member;
        this.roleLabel = roleLabel;
        this.firstHitAt = firstHitAt;
        this.lastResumeAt = lastResumeAt;
        this.reprobes = reprobes;
        this.waitedMs = waitedMs;
    }
}

// ---------------------------------------------------------------------------
// apra-fleet-eft.75.2 -- sprint-launch machine-local mutex
// ---------------------------------------------------------------------------

/**
 * Thrown by sprint-lock.mjs's acquireSprintLock() when a duplicate `auto-
 * sprint` engine start is attempted for the SAME sprint (branch+members)
 * while another live process holds, or is acquiring, that sprint's lock (so two
 * starts at the same instant may both be refused). Root incident
 * (apra-fleet-eft.75): a duplicate concurrent runner was previously stopped
 * only by an ACCIDENTAL viewer-port-8080 collision (itself trivially avoided
 * with a different --viewer-port) -- this is the explicit, always-on mutex
 * that replaces that accident with a deliberate, named guard. Never caught
 * inside runner.js -- it unwinds main()'s promise and fails the whole sprint
 * launch before any fleet dispatch occurs.
 *
 * @property {string|null} branch
 * @property {string[]|null} members
 * @property {number|null} existingPid - the live pid currently holding the lock (when known)
 */
export class SprintLockHeldError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ branch?: string|null, members?: string[]|null, existingPid?: number|null, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { branch = null, members = null, existingPid = null, details, cause } = opts;
        super(message, {
            code: 'SPRINT_LOCK_HELD',
            details: { branch, members, existingPid, ...details },
            cause,
        });
        this.branch = branch;
        this.members = members;
        this.existingPid = existingPid;
    }
}

/**
 * apra-fleet-9ta.4 -- thrown when the Plan phase exhausts its planning
 * rounds and the LAST round's plan-reviewer verdict was itself synthesized
 * from an infrastructure dispatch failure (schema-repair exhaustion, a
 * dropped transport, etc -- see `dispatchFailed` on the synthesized
 * CHANGES_NEEDED verdict), never a genuine LLM verdict.
 *
 * Before this error existed, that same exhaustion threw
 * SprintPlanRejectedError -- indistinguishable from a REAL plan rejection by
 * the reviewer -- which misdiagnoses "the plan-reviewer's dispatch channel
 * never came back" as "the reviewer looked at the plan and rejected it".
 * The plan was never actually reviewed, so this is a distinct, infra-flavored
 * failure a human/CI should treat as "retry the sprint", not "fix the plan".
 *
 * Deliberately NOT one of isTypedAbortError()'s curated abort classes (see
 * runner.js): a dispatch-channel/transport blip is recoverable by simply
 * re-running the sprint, unlike a genuine stall/budget/reviewer-contract
 * abort or an unmergeable divergence, so it earns a terminal record (via
 * isTerminalSprintFailure()'s blanket WorkflowError match) but not the
 * push + [ABORTED] PR a real abort gets.
 *
 * @property {string|null} notes - the last plan-reviewer verdict's `notes`
 *   field (the synthesized dispatch-failure message), carried through for a
 *   human/CI reading the failure
 */
export class PlanReviewDispatchFailedError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ notes?: string|null, cycle?: number, planningRounds?: number, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { notes = null, cycle, planningRounds, details, cause } = opts;
        super(message, {
            code: 'PLAN_REVIEW_DISPATCH_FAILED',
            details: { notes, cycle, planningRounds, ...details },
            cause,
        });
        this.notes = notes;
    }
}

// ---------------------------------------------------------------------------
// apra-fleet-6z8.3 -- post-dispatch sync failure (NOT a dispatch failure)
// ---------------------------------------------------------------------------

/**
 * Thrown by withGitSync when the agent dispatch COMPLETED successfully but the
 * bracket's post-dispatch sync teardown (G-push / D-push) failed, and retrying
 * just that sync step did not recover it.
 *
 * Why it needs its own type (apra-fleet-6z8, Symptom 2): withGitSync wraps the
 * pre-dispatch pull, the LLM turn, and the post-dispatch sync in ONE bracket,
 * so a DoltSyncError thrown by doltPushGuarded propagated out of the whole
 * bracket. The Planner's PLANNER_DISPATCH_RETRY_DELAYS_MS ladder only saw "the
 * bracket threw" and called dispatchPlannerOnce() again -- redispatching a
 * brand-new Planner LLM turn even though the previous turn's output was already
 * safely committed in the member's local beads clone, purely because an
 * unrelated push step (e.g. missing VCS credentials) failed. Retry callers MUST
 * treat this error as "do not redispatch": the turn already happened.
 *
 * @property {string|null} member - the member whose post-dispatch sync failed
 * @property {unknown} dispatchResult - the COMPLETED dispatch's result, preserved
 *   so a caller that can proceed without the sync still has the turn's output
 * @property {number} syncAttempts - how many times the sync step was attempted
 */
export class PostDispatchSyncError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member?: string|null, dispatchResult?: unknown, syncAttempts?: number, details?: object, cause?: unknown }} [opts]
     */
    constructor(message, opts = {}) {
        const { member = null, dispatchResult = undefined, syncAttempts = 1, details, cause } = opts;
        super(message, {
            code: 'POST_DISPATCH_SYNC_FAILED',
            details: { member, syncAttempts, ...details },
            cause,
        });
        this.member = member;
        this.dispatchResult = dispatchResult;
        this.syncAttempts = syncAttempts;
    }
}

/**
 * True when an error means "a COMPLETED dispatch's post-step sync failed" --
 * i.e. the LLM turn itself already succeeded and re-running it would duplicate
 * real work (duplicate beads writes, duplicate commits). A retry caller must
 * NOT redispatch on this; the sync step has already been retried on its own
 * inside withGitSync (apra-fleet-6z8.3).
 * @param {unknown} err
 * @returns {boolean}
 */
export function isPostDispatchSyncFailure(err) {
    return err instanceof PostDispatchSyncError;
}

// ---------------------------------------------------------------------------
// apra-fleet-p2to.4.2 -- resume could not re-reserve every member
// ---------------------------------------------------------------------------

/**
 * Thrown when a cooperative resume (after a pause released this sprint's member
 * reservations) cannot re-acquire one or more members because another sprint
 * claimed them while this one was paused -- an OWNER-CHECKED re-reserve, so we
 * refuse to silently continue on top of a member some other sprint now owns.
 *
 * The whole point of this error is that it NAMES the unavailable members, so an
 * operator reading the failed resume knows exactly which members to free (or
 * which other sprint to stop) before retrying the resume -- rather than a
 * generic "resume failed" with no actionable detail.
 *
 * @property {string[]} members - the members that could NOT be re-reserved on
 *   resume (each already reserved by a different sprint).
 */
export class MemberReservationResumeError extends WorkflowError {
    /**
     * @param {string[]} unavailableMembers
     * @param {{ details?: object, cause?: unknown }} [opts]
     */
    constructor(unavailableMembers = [], opts = {}) {
        const members = Array.isArray(unavailableMembers) ? unavailableMembers : [];
        const { details, cause } = opts;
        super(
            `[Workflow Error] Resume failed: could not re-reserve ${members.length} member(s) ` +
            `released at pause -- ${members.join(', ')} ` +
            `${members.length === 1 ? 'is' : 'are'} now reserved by another sprint. ` +
            `Free ${members.length === 1 ? 'it' : 'them'} (or stop the other sprint) before resuming.`,
            {
                code: 'MEMBER_RESERVATION_RESUME_FAILED',
                details: { members, ...details },
                cause,
            }
        );
        this.members = members;
    }
}

// ---------------------------------------------------------------------------
// apra-fleet-3swo.4.9 -- sync-bracket mutual-exclusion violation
// ---------------------------------------------------------------------------

/**
 * Thrown by git-sync.mjs's createSyncBrackets() when two brackets sharing the
 * same `exclusiveKey` genuinely OVERLAP rather than nest -- i.e. the bracket
 * that opened FIRST closes while a bracket that opened LATER (for the same
 * key) is still open. Proper nesting (LIFO open/close for the same key) never
 * throws this; only a crossing close does, which is precisely the shape a
 * broken bracket pairing (or a regression in the external serialization gate
 * that is supposed to keep code-writing dispatches sequential, e.g. runner.js
 * 's `globalDoerTurn`) would produce. Every OTHER key stays fully
 * independent: two brackets with different `exclusiveKey`s (or no key at all)
 * may overlap in any order and never trigger this -- that is legitimate,
 * relied-upon concurrency (e.g. multiple members' D-pushes serialized by
 * their own dolt push mutex, not by this counter).
 *
 * @property {string} exclusiveKey - the shared key the two brackets collided on.
 * @property {string} closingLabel - the bracket that was closing when the
 *   violation was detected.
 * @property {string[]} stillOpenLabels - the other bracket(s) sharing this key
 *   that were still open at that moment.
 */
export class ConcurrentSyncBracketError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ exclusiveKey: string, closingLabel: string, stillOpenLabels: string[], details?: object, cause?: unknown }} opts
     */
    constructor(message, opts = {}) {
        const { exclusiveKey, closingLabel, stillOpenLabels = [], details, cause } = opts;
        super(message, {
            code: 'CONCURRENT_SYNC_BRACKET',
            details: { exclusiveKey, closingLabel, stillOpenLabels, ...details },
            cause,
        });
        this.exclusiveKey = exclusiveKey;
        this.closingLabel = closingLabel;
        this.stillOpenLabels = stillOpenLabels;
    }
}

// ---------------------------------------------------------------------------
// Pre-sprint validation refusals
// ---------------------------------------------------------------------------
//
// Every refusal raised by runSprintCycle's pre-sprint validation block, as a
// closed machine-readable vocabulary. Before this existed the block threw bare
// `Error`s whose only discriminator was their prose, so a caller could not
// tell "there is genuinely no ready work" (an operator-facing, often benign
// outcome) from "this backlog member's bd clone cannot see the target beads at
// all" (a sync fault) or "the scope is deadlocked" (a graph fault) without
// substring-matching a human-readable sentence.
//
//   TARGET_NOT_VISIBLE   One or more target issue ids are not present in the
//                        backlog member's own bd clone AT ALL. NOT the
//                        same as those beads being closed: they are invisible
//                        here, usually because they were created/mutated on a
//                        different clone that was never dolt-pushed to the
//                        shared remote. A SYNC fault, fixable by syncing.
//   NOTHING_TO_DO        The scope resolves to zero open/in-progress/blocked/
//                        deferred beads -- every target issue is genuinely
//                        done. Benign: there is no work, not a fault.
//   CYCLE_REPAIR_FAILED  The scope is deadlocked by parent-child + blocks
//                        cycle(s), the precise offending edges were computed,
//                        and the mechanical auto-repair (`bd dep remove`)
//                        ITSELF failed. Distinct from DEADLOCKED: the fix is
//                        known and was attempted, but could not be applied.
//   DEADLOCKED           Not-done beads remain in scope but none are ready,
//                        and the repairable cycle shape does not explain it.
//                        Needs a human to break the dependency deadlock.
//
// NOT in this vocabulary, deliberately: the VERIFY-ONLY sprint path. An empty
// ready set with implementation-complete beads routed to verify PROCEEDS, so
// it is not a refusal and must never raise. Nor is the stale-in-progress
// reclaim a refusal -- it runs BEFORE any of these are raised, precisely
// because an empty `--ready` set can be an artifact of an interrupted run
// rather than an absence of work.
export const PRE_SPRINT_REFUSAL_REASONS = Object.freeze({
    TARGET_NOT_VISIBLE: 'TARGET_NOT_VISIBLE',
    NOTHING_TO_DO: 'NOTHING_TO_DO',
    CYCLE_REPAIR_FAILED: 'CYCLE_REPAIR_FAILED',
    DEADLOCKED: 'DEADLOCKED',
    // GitHub #717: a goal-priority bead is blocked only by verify-routed beads
    // and the Integration Test phase cannot run (no integ-test-playbook.md or
    // no deploy.md), so it can never become ready.
    VERIFY_BLOCKED: 'VERIFY_BLOCKED',
});

/**
 * Thrown when runSprintCycle's pre-sprint validation refuses to start a
 * sprint. Adds a machine-readable `reason` discriminator (one of
 * PRE_SPRINT_REFUSAL_REASONS) to what was previously an untyped `Error`
 * distinguishable only by its prose.
 *
 * The human-readable message is deliberately UNCHANGED from the prose each
 * refusal already emitted -- this adds a type and a discriminator, it does not
 * restyle the operator-facing text.
 *
 * Like the other sprint-fatal errors here it is never caught inside the
 * pre-sprint block, so it unwinds runWithContext()'s promise and fails the run
 * before any dispatch occurs.
 *
 * @property {string} reason - one of PRE_SPRINT_REFUSAL_REASONS
 * @property {string|null} scope - the sprint filter the refusal was raised for
 * @property {string[]} [invisibleTargets] - TARGET_NOT_VISIBLE: the ids missing
 *   from the backlog member's clone
 * @property {Array<{blockedIssue: string, blockedBy: string}>} [cyclePairs] -
 *   CYCLE_REPAIR_FAILED: the parent-child + blocks edge pairs whose removal
 *   was attempted
 * @property {string[]} [deadlockedIds] - DEADLOCKED: the not-done bead ids that
 *   remain in scope with none ready
 */
export class PreSprintValidationError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ reason: string, scope?: string|null, invisibleTargets?: string[], cyclePairs?: Array<{blockedIssue: string, blockedBy: string}>, deadlockedIds?: string[], details?: object, cause?: unknown }} opts
     */
    constructor(message, opts = {}) {
        const { reason, scope = null, invisibleTargets, cyclePairs, deadlockedIds, details, cause } = opts;
        if (!Object.prototype.hasOwnProperty.call(PRE_SPRINT_REFUSAL_REASONS, String(reason))) {
            // A refusal with no recognized discriminator is the exact failure
            // this type exists to prevent, so it fails loudly at construction
            // rather than shipping an untyped refusal wearing a typed name.
            throw new TypeError(
                `PreSprintValidationError requires a reason from PRE_SPRINT_REFUSAL_REASONS ` +
                `(${Object.keys(PRE_SPRINT_REFUSAL_REASONS).join(', ')}); got ${JSON.stringify(reason)}`
            );
        }
        super(message, {
            code: 'PRE_SPRINT_VALIDATION',
            details: { reason, scope, invisibleTargets, cyclePairs, deadlockedIds, ...details },
            cause,
        });
        this.reason = reason;
        this.scope = scope;
        if (invisibleTargets) this.invisibleTargets = invisibleTargets;
        if (cyclePairs) this.cyclePairs = cyclePairs;
        if (deadlockedIds) this.deadlockedIds = deadlockedIds;
    }
}

// ---------------------------------------------------------------------------
// Beads identity (which .beads a member's bd actually resolves to)
// ---------------------------------------------------------------------------

export const BEADS_IDENTITY_FAILURE_REASONS = Object.freeze({
    MISMATCH: 'MISMATCH',
    // The member cannot run bd at all (not installed / not on PATH): every
    // bd a role or the engine runs there would fail mid-sprint, so refuse up
    // front.
    MISSING_TOOL: 'MISSING_TOOL',
    // A beads-reading member had no usable beads database (or no
    // sync.remote) and the preflight could not set one up from the sprint's
    // expected beads remote -- dispatching would hand the role a database
    // that does not hold the sprint's issues, so refuse up front.
    BEADS_SETUP_FAILED: 'BEADS_SETUP_FAILED',
    // A beads-touching member runs a bd (or dolt) outside the engine's pinned
    // major.minor, or one whose version cannot be read. A newer bd migrates
    // the shared beads remote one way on its first bootstrap/pull, locking
    // out every older clone, so refuse before any beads mutation on any
    // member.
    VERSION_MISMATCH: 'VERSION_MISMATCH',
});

/**
 * Thrown by verifyBeadsIdentity (beads-identity-check.mjs) BEFORE any
 * mutating bd command when a member's probed identity (`bd where` / `bd
 * config get sync.remote` / `git remote get-url origin`) DIFFERS from the
 * expected one (the supervisor's expectation, or the backlog member's
 * own identity) on a field that resolved on both sides (reason MISMATCH), or
 * when a member cannot run bd at all -- a bd probe failed because bd is not
 * installed or not on PATH (reason MISSING_TOOL), so every later bd command
 * there would fail too, or (reason BEADS_SETUP_FAILED) when a beads-reading
 * member had no database / no sync.remote and setting it up from the
 * expected remote failed, or (reason VERSION_MISMATCH) when a member's bd or
 * dolt is outside the engine's pinned major.minor (checked on every member
 * before any of the above). Any other probe that fails or cannot be parsed is a
 * logged warning, never this error.
 *
 * A WorkflowError so main()'s terminal record names the reason, but
 * deliberately NOT a typed abort: nothing has been dispatched or mutated, so
 * there is no partial work for finalizeAbort() to push or open a PR for.
 *
 * @property {string} reason - one of BEADS_IDENTITY_FAILURE_REASONS
 * @property {string} member - the member whose identity mismatched
 * @property {Array<{field: string, expected: string, actual: string}>} [mismatches]
 */
export class BeadsIdentityError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ reason: string, member: string, mismatches?: Array<{field: string, expected: string, actual: string}>, details?: object, cause?: unknown }} opts
     */
    constructor(message, opts = {}) {
        const { reason, member, mismatches, details, cause } = opts;
        if (!Object.prototype.hasOwnProperty.call(BEADS_IDENTITY_FAILURE_REASONS, String(reason))) {
            throw new TypeError(
                `BeadsIdentityError requires a reason from BEADS_IDENTITY_FAILURE_REASONS ` +
                `(${Object.keys(BEADS_IDENTITY_FAILURE_REASONS).join(', ')}); got ${JSON.stringify(reason)}`
            );
        }
        super(message, {
            code: 'BEADS_IDENTITY',
            details: { reason, member, mismatches, ...details },
            cause,
        });
        this.reason = reason;
        this.member = member;
        if (mismatches) this.mismatches = mismatches;
    }
}

// ---------------------------------------------------------------------------
// Member permission config (the provider's composed per-folder config)
// ---------------------------------------------------------------------------

/**
 * Thrown by the member permission-config preflight
 * (member-provisioning.mjs createPermissionConfigPreflight) BEFORE any
 * dispatch when a dispatch member's composed per-folder permission config
 * (its provider's permissionConfigPaths(), as reported by member_detail) is
 * missing from its work folder -- a re-clone, `git clean -xdf` or fresh
 * worktree drops it -- and re-composing it with compose_permissions failed or
 * did not bring it back, or it could not be probed at all. Dispatching would
 * hand the role a session whose tool calls (e.g. bd) are refused as
 * "requires approval".
 *
 * Like BeadsIdentityError, a WorkflowError but deliberately NOT a typed
 * abort: nothing has been dispatched, so there is no partial work to push.
 *
 * @property {string} member - the member whose config is missing
 * @property {string[]} files - the missing (or unprobeable) config file(s)
 * @property {string} role - the compose_permissions role the fix names
 */
export class MemberPermissionConfigError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member: string, files?: string[], role?: string, details?: object, cause?: unknown }} opts
     */
    constructor(message, opts = {}) {
        const { member, files = [], role, details, cause } = opts;
        super(message, {
            code: 'MEMBER_PERMISSION_CONFIG',
            details: { member, files, role, ...details },
            cause,
        });
        this.member = member;
        this.files = files;
        this.role = role;
    }
}

// ---------------------------------------------------------------------------
// Agent permission refusals during a dispatch (reason 'permission_denied')
// ---------------------------------------------------------------------------
//
// execute_prompt reports a dispatch whose member CLI refused tool calls for
// lack of a grant as a structured `reason: 'permission_denied'` with a
// `permissionDenied` block ({ actions, denials, suggestedGrants, hint,
// signals }); the workflow layer forwards both onto AgentDispatchError.details.
// It is a MISSING-PERMISSION failure, healed by compose_permissions -- never a
// role outcome. In particular the refusal text must never be fed to a caller
// as a plan-review/review verdict. Keyed on the structured reason only, like
// isUsageLimitDispatchError: never on the provider's prose.
export const PERMISSION_DENIED_DISPATCH_REASON = 'permission_denied';

/**
 * True when a dispatch error is an agent permission refusal.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isPermissionDeniedDispatchError(err) {
    return err?.details?.reason === PERMISSION_DENIED_DISPATCH_REASON;
}

/**
 * The permissionDenied block carried on a permission-refusal dispatch error,
 * normalised to `{ actions: string[], denials: {action, target?,
 * suggestedGrants?}[], suggestedGrants: string[], hint: string,
 * permissionMode?: string, healable?: boolean }`, or null when the error
 * carries none. `healable: false` means the session's permission mode (Claude
 * auto/bypass) makes the refusal a classifier or deny-rule decision that no
 * grant may ever override.
 * @param {unknown} err
 * @returns {{actions: string[], denials: Array<{action: string, target?: string, suggestedGrants?: string[]}>, suggestedGrants: string[], hint: string, permissionMode?: string, healable?: boolean}|null}
 */
export function permissionDeniedOf(err) {
    const d = err?.details?.permissionDenied;
    if (!d || typeof d !== 'object') return null;
    const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    const denials = Array.isArray(d.denials)
        ? d.denials.filter((x) => x && typeof x.action === 'string')
            .map((x) => ({
                action: x.action,
                ...(typeof x.target === 'string' ? { target: x.target } : {}),
                ...(Array.isArray(x.suggestedGrants) ? { suggestedGrants: strings(x.suggestedGrants) } : {}),
            }))
        : [];
    return {
        actions: strings(d.actions),
        denials,
        suggestedGrants: strings(d.suggestedGrants),
        hint: typeof d.hint === 'string' ? d.hint : '',
        ...(typeof d.permissionMode === 'string' ? { permissionMode: d.permissionMode } : {}),
        ...(typeof d.healable === 'boolean' ? { healable: d.healable } : {}),
    };
}

/**
 * Thrown by the dispatch engine (dispatch-role.mjs) when a role's dispatch
 * was refused tool calls and the progressive heal (createPermissionDenialHeal:
 * grant within the member's composed policy, retry, repeat while each heal
 * adds a new grant) can make no further progress. The message names the
 * member, the denied actions and the fix; no plan-review or review round is
 * ever charged for it. It does not end the sprint by itself: a doer streak
 * ended by it is caught and recorded as a failed streak (phases/develop.mjs),
 * so the beads it closed are still reviewed and the run goes on. Thrown from
 * any other role's dispatch it propagates and ends the sprint.
 * When every refused call maps to no grant (details.unmappable), the message
 * says no grant can allow the call and gives no compose_permissions advice.
 *
 * A WorkflowError (so the run records a terminal reason) but deliberately
 * NOT a typed abort, like MemberPermissionConfigError: the fix is a member
 * grant, after which the sprint is simply re-run.
 *
 * @property {string} member - the member whose tool calls were refused
 * @property {string|null} role - the sprint role whose dispatch was refused
 * @property {string[]} actions - the denied actions (e.g. 'Bash "bd show x"')
 * @property {string[]} suggestedGrants - compose_permissions grants that would allow them
 * @property {string[]} rejectedGrants - suggested grants outside the role policy, never auto-added
 * @property {string} step - 'heal' (compose_permissions failed or no heal is wired),
 *   'not_healable' (auto/bypass-mode refusal: classifier or deny rule, never granted),
 *   'no_progress' (refused again after its grant, outside policy, NEVER_AUTO_GRANT, or no
 *   grant maps to the call) or 'cap' (heal limit per member per sprint or per ladder reached)
 */
export class MemberPermissionDeniedError extends WorkflowError {
    /**
     * @param {string} message
     * @param {{ member: string, role?: string|null, actions?: string[], suggestedGrants?: string[], rejectedGrants?: string[], step: string, details?: object, cause?: unknown }} opts
     */
    constructor(message, opts = {}) {
        const { member, role = null, actions = [], suggestedGrants = [], rejectedGrants = [], step, details, cause } = opts;
        super(message, {
            code: 'MEMBER_PERMISSION_DENIED',
            details: { member, role, actions, suggestedGrants, rejectedGrants, step, ...details },
            cause,
        });
        this.member = member;
        this.role = role;
        this.actions = actions;
        this.suggestedGrants = suggestedGrants;
        this.rejectedGrants = rejectedGrants;
        this.step = step;
    }
}
