// =============================================================================
// fleet-sprint git/dolt SYNC BRACKETS (apra-fleet-3swo.4.1).
//
// This module owns `openSyncBracketCount` -- the clean-state pause-guard
// counter that used to live as a closure variable inside runSprintCycle() in
// runner.js. Owning it here is the point of the extraction: every git/dolt
// sync and every push now runs inside a bracket THIS module opens and closes,
// so a caller cannot forget the bracket and leave the engine reporting
// "safe to pause" while a pull/push is in flight.
//
// EVERY sync/push goes through one of the entry points createGitSync()
// returns:
//   withGitSync()     -- the full dispatch bracket (pre-dispatch G-pull/D-pull,
//                        the dispatch itself, post-dispatch G-push/D-push).
//   syncBeadsBefore() -- a standalone bracketed DoltSync.syncBefore().
//   syncBeadsAfter()  -- a standalone bracketed DoltSync.syncAfter().
//   pushBeadsAfter()  -- a standalone bracketed DoltSync.syncAfter() D-push
//                        (apra-fleet-3swo.4.9 part b -- routes through the
//                        same degrade-by-default/settle-callback surface as
//                        syncBeadsAfter, no longer a bare doltPushAfter()).
//   pushGitAfter()    -- a standalone bracketed syncMemberAfter() G-push.
// runner.js holds NO counter arithmetic and hand-rolls NO bracket of its own.
//
// STATE IS INJECTED, NEVER CAPTURED: withGitSync() and withOpenSyncBracket()
// were nested closures over runSprintCycle()'s `command`, `log`, `validated`,
// `doltPushMutex`, `sprintMutexId`, `agent` and `setPauseGuard`, so the move
// has to pass that state in explicitly. createGitSync(deps) takes it once and
// binds it; withGitSync() itself is exported as a plain function whose first
// argument is that dependency context, so it stays unit-testable without a
// live sprint.
//
// DOLT LITERAL CONSTRAINT (dolt-literal-guard.mjs): this module must call
// dolt-sync.mjs's exported entry points and must NEVER re-inline a
// `bd dolt pull`/`bd dolt push` command string. dolt-sync.mjs is the single
// permitted dolt command surface.
// =============================================================================

import { ApraFleet } from "@apralabs/apra-fleet-client";
import { DoltSync } from "./dolt-sync.mjs";
import { buildSettleCallback } from "./dolt-settle.mjs";
import { PostDispatchSyncError, ConcurrentSyncBracketError, isSupervisorUnreachableFailure } from "./errors.mjs";
import { resolveMemberTarget } from "./member-target.mjs";

// (apra-fleet-3swo.4.9 part a) The shared `exclusiveKey` every CODE-WRITING
// (pushCode:true) withGitSync() bracket opens under. This is the resource
// mutual exclusion actually protects: the shared git branch a G-push lands
// on, not any one member -- two DIFFERENT members' pushCode:true dispatches
// overlapping is exactly as damaging to the fast-forward-by-construction
// invariant as the same member somehow dispatching twice at once. Read-only
// brackets (pushCode:false) and the standalone D-only/G-only helpers never
// pass an exclusiveKey -- their concurrency is either harmless (nothing is
// pushed) or already serialized by a purpose-built mechanism of their own
// (the dolt push mutex), so folding them into this check would only add
// false-positive risk with no corresponding safety gain.
export const CODE_WRITE_BRACKET_KEY = 'code-write';

// (apra-fleet-3swo.4.12) DECIDED: the bracket does NOT record the owning
// STREAK/lane, and the coarse key above plus the cosmetic `label` stays as
// shipped. Recorded here so the question is not re-litigated:
//   - As a finer-grained KEY it would be unsound. The protected resource is
//     the ONE shared sprint branch: `branch` is bound once into
//     createGitSync()'s ctx and every code-writing bracket pushes to it --
//     there is no per-streak branch (runner.js's "streak branch" wording is
//     loose prose for that same sprint branch). Keying by streak would let
//     two streaks' pushCode:true brackets overlap UNDETECTED, i.e. a strict
//     weakening of exactly the fast-forward-by-construction check this key
//     exists to make.
//   - As richer ATTRIBUTION it would be partial and misleading. Streaks are
//     anonymous by the time they reach the dispatch site:
//     groupStreaksFromLaneMetadata() uses `metadata.streak` only to group and
//     sort, then returns Array<Array<bead>> and DISCARDS the lane id, and the
//     selectStreaks() dependency path never has one at all. The other
//     pushCode:true role (harvester) has no streak in any sense. Giving the
//     bracket a real streak identity means changing worklists.mjs's return
//     contract and the runner call sites, not just this module.
//   - Nothing is lost. A ConcurrentSyncBracketError on this key can only mean
//     the globalDoerTurn FIFO gate (runner.js:5121, which serializes ALL doer
//     streak turns globally) has been broken or a new unbracketed code-write
//     path was added; diagnosing that needs the overlapping CALL SITES, which
//     `withGitSync(<member>)` plus the per-streak bead-id log lines already
//     give.

// Backoff for retrying ONLY the post-dispatch sync step of a bracket whose
// dispatch already completed. Short and bounded: this is a git/dolt push round
// trip, not an LLM turn, and letting the failure escape the bracket would
// redispatch the whole turn.
export const POST_DISPATCH_SYNC_RETRY_DELAYS_MS = [0, 5000, 15000];

/** True when the hermetic mock harness has opted into zero-wait backoffs
 *  (APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF=1, set by mock-sprint-harness.mjs).
 *  Production behavior -- real timed sleeps -- is unaffected. */
const mockInstantRetryBackoff = () => process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF === "1";

/**
 * Creates the open-sync-bracket counter and its withOpenSyncBracket() wrapper,
 * registering the clean-state pause guard with the engine when one is wired.
 * The returned object is the ONLY handle to the counter: nothing outside this
 * module can increment or decrement it.
 *
 * @param {{ setPauseGuard?: Function }} deps
 * @returns {{ withOpenSyncBracket: (fn: () => Promise<any>, opts?: { exclusiveKey?: string, label?: string }) => Promise<any>, openBracketCount: () => number }}
 */
export function createSyncBrackets({ setPauseGuard } = {}) {
    // (apra-fleet-p2to.4.1) Clean-state pause guard: this is fleet-sprint's OWN
    // pause-awareness -- the engine's cooperative pause primitive
    // (apra-fleet-p2to.1's requestPause()/setPauseGuard()) only ever engages
    // a pending pause at a zero-in-flight-activity boundary that ALSO passes
    // this predicate, so registering it here is what keeps a pause from
    // landing mid-git/mid-dolt-sync (e.g. between a pull and its matching
    // push, or mid-D-push) and leaving the workspace/beads clone in an
    // inconsistent state to resume from. `openSyncBracketCount` counts every
    // currently-open "bracket": withGitSync()'s FULL body (pre-dispatch sync
    // through post-dispatch sync, wrapped as a single bracket below) and
    // every standalone DoltSync.syncBefore()/syncAfter()/doltPushAfter()/
    // syncMemberAfter() call in runner.js that is NOT already nested inside a
    // withGitSync bracket (a
    // nested one is harmless double-counting, never a leak, since
    // withOpenSyncBracket()'s increment/decrement is always paired). The
    // guard itself is trivial and adds NO behavior when no pause is pending
    // -- the engine only ever consults it while a pause is deferred (see
    // FleetWorkflow._guardPermitsPause(), packages/apra-fleet-workflow/src/
    // workflow/index.mjs), so a clean run with setPauseGuard registered but
    // no pause ever requested behaves identically to one with no guard at
    // all. `setPauseGuard` is only present on `context` when this script
    // runs through WorkflowEngine.executeFile() (see that module's
    // _bindPrimitives()) -- guarded so direct/legacy callers of
    // runSprintCycle() that never go through the engine (existing tests)
    // keep working unchanged.
    let openSyncBracketCount = 0;
    if (typeof setPauseGuard === 'function') {
        setPauseGuard(() => openSyncBracketCount === 0);
    }

    // MUTUAL-EXCLUSION TRACKING (apra-fleet-3swo.4.9 part a). Before this, the
    // counter above ONLY counted -- it could not tell a legitimately NESTED
    // pair of brackets (bracket B opens and fully closes while bracket A,
    // opened first, is still open -- harmless, LIFO) apart from a genuine
    // OVERLAP (bracket A closes while a LATER-opened bracket B is still
    // open -- a crossing, non-LIFO close that proves the two never should
    // have been open at the same time). A caller that opts in by passing
    // `exclusiveKey` gets that distinction enforced: brackets sharing a key
    // are tracked on a per-key STACK, so any depth of legitimate nesting for
    // that key is free (push on open, pop on close, never throws as long as
    // closes happen LIFO), and a crossing close throws
    // ConcurrentSyncBracketError naming both the closing bracket and every
    // other bracket sharing the key that is still open. Every bracket that
    // does NOT pass `exclusiveKey` (the default) is completely unaffected --
    // this is opt-in per key, not a global exclusivity rule, because most
    // concurrent brackets in this codebase are LEGITIMATE (different
    // members' D-pushes serialize via their own dolt push mutex, not via
    // this counter) and must never throw.
    const exclusiveStacks = new Map();
    let bracketSeq = 0;

    /**
     * Runs `fn` with the open-sync-bracket counter incremented for its
     * duration, decrementing again on EVERY exit path (success or throw) via
     * `finally` -- never leaves a stale increment behind on an error.
     * @template T
     * @param {() => Promise<T>} fn
     * @param {{ exclusiveKey?: string, label?: string }} [opts] - opt in to
     *   mutual-exclusion tracking for `exclusiveKey`; `label` is cosmetic,
     *   used only in the thrown error's message.
     * @returns {Promise<T>}
     */
    async function withOpenSyncBracket(fn, { exclusiveKey, label } = {}) {
        openSyncBracketCount += 1;
        let token = null;
        if (exclusiveKey !== undefined && exclusiveKey !== null) {
            token = { id: ++bracketSeq, label: label || exclusiveKey };
            const stack = exclusiveStacks.get(exclusiveKey) || [];
            stack.push(token);
            exclusiveStacks.set(exclusiveKey, stack);
        }
        // apra-fleet-3swo.26: captured ONLY so a CROSSING close below can
        // attach it as that error's `cause` -- the overlap is usually a
        // CONSEQUENCE of the bracketed body's own failure, not its cause, so
        // the more diagnosable original error must not be silently discarded
        // in favor of the crossing-close symptom. On a NORMAL (LIFO) close,
        // this plays no part: the `catch` block below immediately re-throws
        // the exact same instance it received (`throw err`), so that path's
        // error identity is unchanged (never wrapped, never replaced).
        let bodyError;
        let bodyThrew = false;
        try {
            return await fn();
        } catch (err) {
            bodyThrew = true;
            bodyError = err;
            throw err;
        } finally {
            openSyncBracketCount -= 1;
            // (apra-fleet-3swo.43) The crossing-close error below is captured
            // rather than thrown immediately, so that a CROSSING close cannot
            // abandon this finally block before the pause-guard poke further
            // down runs. Resolve the stack first (still needed either way to
            // keep exclusiveStacks correct), but defer the throw itself until
            // after the poke.
            let crossingError = null;
            if (token) {
                const stack = exclusiveStacks.get(exclusiveKey) || [];
                const top = stack[stack.length - 1];
                if (top && top.id === token.id) {
                    // Normal case, whatever the nesting depth: we are the
                    // most-recently-opened bracket for this key, so this is
                    // a valid LIFO close.
                    stack.pop();
                    if (stack.length === 0) exclusiveStacks.delete(exclusiveKey);
                } else {
                    // CROSSING close: a bracket that opened AFTER us, sharing
                    // our key, is still open. That is true overlap, not
                    // nesting -- remove ourselves from the stack (wherever we
                    // are in it) and throw (after the poke below), naming
                    // every bracket still open.
                    const idx = stack.findIndex((t) => t.id === token.id);
                    if (idx !== -1) stack.splice(idx, 1);
                    if (stack.length === 0) exclusiveStacks.delete(exclusiveKey);
                    else exclusiveStacks.set(exclusiveKey, stack);
                    const stillOpenLabels = stack.map((t) => t.label);
                    crossingError = new ConcurrentSyncBracketError(
                        `[Sync] mutual-exclusion violation on key '${exclusiveKey}': bracket '${token.label}' closed while ` +
                        `${stack.length} other bracket(s) sharing the same key ${stack.length === 1 ? 'is' : 'are'} still open ` +
                        `(${stillOpenLabels.join(', ')}) -- these OVERLAPPED rather than nested, which breaks the ` +
                        `fast-forward-by-construction invariant this key protects.`,
                        // apra-fleet-3swo.26: `cause` is the bracketed body's
                        // OWN rejection when it threw one (undefined when the
                        // body succeeded, which WorkflowError's constructor
                        // treats as "no cause" -- see errors.mjs), reachable
                        // as `.cause` on the thrown ConcurrentSyncBracketError
                        // per the native Error cause chain, without changing
                        // this class's signature.
                        { exclusiveKey, closingLabel: token.label, stillOpenLabels, cause: bodyThrew ? bodyError : undefined },
                    );
                }
            }
            // (apra-fleet-p2to.4.4.1) Closing the LAST open sync bracket is
            // itself a clean-state boundary a deferred pause may complete at,
            // but the engine only re-checks its pause-engage condition
            // (WorkflowEngine._maybeEngagePause()) at specific trigger points
            // -- requestPause(), an in-flight activity draining to zero, the
            // gate at the next agent()/command() dispatch, or setPauseGuard()
            // itself (which re-checks as a side effect of registering). None
            // of those necessarily fire here: this bracket can close with no
            // further dispatch immediately following. Re-registering the SAME
            // guard predicate is a deliberate poke -- it engages a pause
            // requested while sync brackets were open the instant this guard
            // opens, rather than leaving it stranded until some later
            // dispatch happens to hit the gate.
            //
            // (apra-fleet-3swo.43) The poke check is placed ahead of the
            // `crossingError` throw below so it always RUNS (is evaluated) on
            // a CROSSING close, not just a LIFO one. apra-fleet-3swo.47 proved
            // this is currently inert on the crossing path specifically: a
            // crossing close is only ever entered while another bracket
            // sharing the same exclusiveKey is still open (that is what makes
            // it "crossing" rather than nesting), and that other bracket has
            // not yet decremented -- so openSyncBracketCount is provably >= 1
            // here and the `=== 0` check below is always false at this exact
            // call site (confirmed empirically: setPauseGuard's call trace is
            // identical with and without this hoist). It is kept anyway as
            // defensive hardening -- it costs nothing today and is what keeps
            // this correct if a future change ever decouples the counter from
            // the per-key stack. Do not delete this ordering as dead code.
            if (openSyncBracketCount === 0 && typeof setPauseGuard === 'function') {
                setPauseGuard(() => openSyncBracketCount === 0);
            }
            if (crossingError) throw crossingError;
        }
    }

    return {
        withOpenSyncBracket,
        /** Current number of open sync brackets -- read-only observability. */
        openBracketCount: () => openSyncBracketCount,
    };
}

// ONE shared bracket wrapping EVERY role-identified agent() dispatch below
// -- planner, plan-reviewer, doer, reviewer, deployer, integ-test-runner,
// harvester. No phase-based exemptions: a deployer or integ-test-runner
// running against a stale checkout/beads clone is exactly as damaging as a
// stale doer/reviewer diff. Bracket order: VCS-auth preflight gate, G-pull,
// D-pull, dispatch, G-push, D-push.
//
// Two orthogonal sync axes, each pulled before and (optionally) pushed
// after:
//   - CODE (git): `pushCode` is true ONLY for the code-writing roles (doer,
//     harvester); every other role is read-side (G-pull before, a no-op
//     G-push after -- see syncMemberAfter's short-circuit).
//   - BEADS (dolt): `pushBeads` is true for every role that MUTATES beads
//     -- planner (creates tasks), doer (closes them), integ-test-runner
//     (closes features / files bugs), harvester (defers issues). The pure
//     read-side roles (reviewer, plan-reviewer, deployer) D-pull before and
//     no-op D-push after. integ-test-runner D-pushes WITHOUT a git push: it
//     never touches code, only beads.
//
// The orchestrator's OWN beads mutations/reads are NOT dispatches and are
// bracketed separately at their own call sites below. Deliberately NOT
// applied to the Streak Assignment call: that dispatch carries no
// `agentType`/persona of its own and is not one of the seven types.
//
// Option flags:
//   - needsVcsAuth: gates the proactive ensureVcsAuthFresh preflight,
//     independently of `pushCode` (apra-fleet-647.1.1.2). Defaults to
//     `pushCode || pushBeads`: a code-writing role always needed it
//     already, and this extends the same proactive preflight to read-side
//     roles whose bracket still D-pushes beads (planner, integ-test-
//     runner, regression-test-runner) -- `bd dolt push` hits the same
//     credential surface as `git push`. Explicitly pass `needsVcsAuth:
//     true` for a bracket that will raise a PR (or otherwise needs a
//     fresh credential) even with pushCode:false and pushBeads:false.
//   - skipPreDispatchSync: the prior attempt failed TERMINALLY with nothing
//     published, so the local G/D workspace is unchanged since that
//     attempt's pull -- skip the pre-dispatch sync entirely.
//   - skipPreDispatchDoltPull: skip only the `bd dolt pull` spawn while
//     still running doltPullBefore's sync.remote pre-gate probe and the
//     G-side pull; for a dispatch whose beads clone was provably just
//     freshened.
//   - resumeOntoRemoteTip: the prior attempt was NOT provably a no-mutation
//     failure (it may have committed and/or pushed), so run the full
//     pre-dispatch sync in syncMemberBefore's resetToRemoteTip mode -- fetch
//     and reset onto the remote tip BEFORE the doer can commit, resuming on
//     published work instead of re-implementing it and diverging. The
//     prior attempt's unpublished commits and uncommitted TRACKED changes
//     are first pinned on a LOCAL, never-pushed
//     fleet-salvage/<branch-slug>/<short sha> side ref (git stash create +
//     git branch -f), without moving the sprint branch or touching
//     untracked files; a salvage failure aborts the bracket with
//     GitSyncError instead of resetting (see salvageBeforeReset). After the
//     reset the salvaged work is re-applied on the fresh tip as staged,
//     uncommitted changes (restoreSalvageAfterReset), the ref kept as a
//     backup; on a restore conflict the checkout is cleaned back to the tip
//     and the outcome's notice tells the retry to restore the ref itself.
//     The outcome reaches dispatchFn as its argument ({ salvageRestore }).
//   skipPreDispatchSync and resumeOntoRemoteTip encode opposite assumptions
//   about whether the prior attempt published anything and MUST never be
//   passed together. Nothing in the code enforces this today.
//
// Post-dispatch: when the dispatch COMPLETED, only the SYNC step is retried
// on failure -- the turn is never re-dispatched. A push failure is
// frequently transient (a racing writer, a momentarily unreachable remote,
// a credential refresh in flight) and re-running the sync costs nothing,
// whereas re-running the LLM turn costs a full dispatch and risks duplicate
// beads/commit mutations. `agent` is threaded to syncMemberAfterOrdered so
// a G-push hitting a real content conflict can attempt exactly one
// agent-with-runbook resolution before failing the streak (a no-op for
// non-code-writing roles; never fires for a plain divergence).
//
// `ctx` is the dependency context createGitSync() binds: the sync-bracket
// handle plus the runSprintCycle state this function used to close over
// lexically (command, log, branch, args, agent, doltPushMutex, sprintId,
// onAuthFailure, resolveMemberProvider, ensureVcsAuthFresh) and the three
// runner.js helpers it calls (syncMemberBefore, syncMemberAfterOrdered,
// isNoMutationDispatchFailure), injected rather than imported so this
// module never has to import runner.js back (a cycle).
export async function withGitSync(ctx, member, pushCode, dispatchFn, { pushBeads = false, needsVcsAuth = pushCode || pushBeads, skipPreDispatchSync = false, skipPreDispatchDoltPull = false, resumeOntoRemoteTip = false } = {}) {
    const {
        brackets, command, log, branch, baseBranch, args, agent, doltPushMutex, sprintId,
        onAuthFailure, resolveMemberProvider, ensureVcsAuthFresh, warnWorkflowsPermissionMissing,
        syncMemberBefore, syncMemberAfterOrdered, isNoMutationDispatchFailure, verifyLinks, ensureLinkBaseline,
    } = ctx;
    // (apra-fleet-p2to.4.1) The WHOLE withGitSync bracket -- pre-dispatch
    // G-pull/D-pull, the dispatch itself, and post-dispatch G-push/D-push
    // -- counts as ONE open sync bracket for the clean-state pause guard
    // above: a pause must never land between, say, a pre-dispatch pull and
    // its matching post-dispatch push, which would leave the workspace/
    // beads clone mid-cycle. It runs through the SAME withOpenSyncBracket()
    // every standalone bracket uses (apra-fleet-3swo.4.1 -- it used to
    // hand-roll its own increment/try/finally copy), whose `finally`
    // guarantees the decrement fires on every exit path (the normal return,
    // or any of the throws below), never leaving a stale increment behind.
    return brackets.withOpenSyncBracket(async () => {
        // What the pre-dispatch sync learned that the dispatch itself must
        // act on, handed to dispatchFn: today only a retry's salvage restore
        // outcome (see restoreSalvageAfterReset), whose notice goes into the
        // retry prompt.
        const bracketInfo = {};
        if (skipPreDispatchSync) {
            log(`[Sync] Skipping pre-dispatch G-pull/D-pull for member '${member}' on a retry after a terminal no-mutation dispatch failure (prior attempt published nothing -- workspace unchanged since the last pull).`);
        } else {
            // Proactively refresh this member's VCS credentials before the
            // G-pull/D-push, gated on `needsVcsAuth` rather than directly on
            // `pushCode`: a code-writing role always needs it (pushCode implies
            // needsVcsAuth by the default above), but so does any read-side
            // role whose bracket still D-pushes beads (planner, integ-test-
            // runner, regression-test-runner) or will raise a PR -- `bd dolt
            // push` shells out to git under the hood and hits the exact same
            // credential surface a `git push` does (apra-fleet-647.1.1.2). A
            // pure read-only role (reviewer, plan-reviewer, deployer -- no
            // push of either kind) passes needsVcsAuth:false (the computed
            // default) and gets no preflight, since it has nothing to
            // preflight for. ensureVcsAuthFresh is itself a no-op when a
            // still-fresh credential is cached, and NEVER throws -- a
            // preflight failure degrades silently and never aborts a
            // dispatch.
            if (needsVcsAuth) {
                log(`[Sync] preflight: member '${member}' needs a fresh VCS credential before this dispatch (pushCode=${pushCode}, pushBeads=${pushBeads}, needsVcsAuth=${needsVcsAuth}).`);
                await ensureVcsAuthFresh(member);
            }
            // (apra-fleet-2wdc.6) Workflows-permission preflight: only a
            // CODE-writing dispatch (pushCode) can ever push a
            // .github/workflows/** change, so this is gated on pushCode
            // specifically -- not needsVcsAuth, which also covers
            // beads-only (D-push) roles that never touch the git branch at
            // all. warnWorkflowsPermissionMissing is undefined for any
            // caller that has not wired createWorkflowsPermissionPreflightCallback
            // (e.g. a pre-existing test's hand-built ctx) -- optional and a
            // no-op in that case, exactly like the other injected callbacks
            // here. Never throws; see that function's own doc comment.
            if (pushCode && typeof warnWorkflowsPermissionMissing === 'function') {
                await warnWorkflowsPermissionMissing(member, branch, baseBranch);
            }
            // restoreSalvage rides with resumeOntoRemoteTip: a retry that
            // resets also gets the salvaged work re-applied on the fresh tip
            // (or, on a restore conflict, a prompt notice naming the ref).
            const preSync = await syncMemberBefore(member, { command, log, branch, onAuthFailure, resetToRemoteTip: resumeOntoRemoteTip, restoreSalvage: resumeOntoRemoteTip, resolveMemberProvider });
            if (preSync && preSync.salvageRestore) bracketInfo.salvageRestore = preSync.salvageRestore;
            // EXPLICITLY FATAL (apra-fleet-417.3.1): a pre-dispatch D-pull that
            // silently degraded would hand the agent a STALE beads clone and
            // let it act on it -- worse than not dispatching at all.
            //
            // Thread this member's REGISTERED shell into dolt-settle
            // (apra-fleet-7dir.16) so a settle triggered for a Windows member
            // whose shell is Git-for-Windows bash gets bash-dialect dolt
            // commands instead of being force-assumed PowerShell.
            // resolveMemberTarget never throws (degrades to { os: 'linux',
            // shell: '' } on any lookup failure), and is a no-op when no
            // callTool is wired (e.g. a mock-sprint scenario with no MCP
            // client), matching this call site's pre-existing behavior.
            const settleTarget = (args && typeof args.callTool === 'function')
                ? await resolveMemberTarget({ fleetApi: new ApraFleet({ callTool: args.callTool }), member, log })
                : { os: 'linux', shell: '' };
            await DoltSync.syncBefore(member, { command, log, skipRefresh: skipPreDispatchDoltPull, onAuthFailure, fatal: true, settle: buildSettleCallback(member, { command, log, shell: settleTarget.shell }) });
        }
        // The teardown is deliberately NOT a `finally`. A throw out of a
        // `finally` replaces the (successful) dispatch result and is
        // indistinguishable, to the caller's retry ladder, from "the dispatch
        // itself failed" -- which would let a pure sync failure trigger a brand
        // new LLM turn over work already committed locally. Splitting the two
        // lets the sync be retried on its own and, if it still fails, surfaced
        // as a typed PostDispatchSyncError no retry caller may answer by
        // redispatching.
        // Link baseline (parent-link-guard.mjs): a beads-pushing agent's
        // clone must have a read the engine compares its pre-push read with,
        // or a link the agent removes is never recorded as deliberate and
        // another clone's pull comparison restores it. The pre-dispatch pull
        // bracket normally sets it; this reads the clone only when that pull
        // was skipped or unbracketed and no earlier read exists. Never throws.
        if (pushBeads && typeof ensureLinkBaseline === 'function') await ensureLinkBaseline(member);
        let dispatchThrew = null;
        let dispatchResult;
        try {
            dispatchResult = await dispatchFn(bracketInfo);
        } catch (err) {
            dispatchThrew = err;
        }
        {
            // On a TERMINAL dispatch failure the agent never delivered a usable
            // result, so there is provably nothing new to publish -- skip the
            // G-push/D-push teardown entirely. This deliberately EXCLUDES
            // every case where the agent DID run and may have committed code/
            // beads that still must be published: max_turns_exhausted and
            // watchdog_timeout dispatch failures, and an AgentOutputError
            // (the LLM answered, only its output was unusable).
            if (dispatchThrew && isNoMutationDispatchFailure(dispatchThrew)) {
                log(`[Sync] Skipping post-dispatch G-push/D-push for member '${member}' after a terminal dispatch failure (nothing to publish): ${dispatchThrew.message}`);
            } else {
                // G-push (code) before D-push (beads) -- see
                // syncMemberAfterOrdered() for the unreachable-close rationale
                // behind that ordering. When the dispatch already threw, the
                // teardown keeps a single-attempt shape: the dispatch error is
                // what surfaces either way, so retrying the sync buys nothing.
                const syncAttemptDelaysMs = dispatchThrew ? [0] : POST_DISPATCH_SYNC_RETRY_DELAYS_MS;
                let syncErr = null;
                for (let attempt = 0; attempt < syncAttemptDelaysMs.length; attempt++) {
                    if (syncAttemptDelaysMs[attempt] > 0) {
                        log(`[Sync] Post-dispatch sync for member '${member}' failed; retrying ONLY the sync step in ${syncAttemptDelaysMs[attempt] / 1000}s (attempt ${attempt + 1}/${syncAttemptDelaysMs.length}) -- the dispatch already completed and must NOT be re-run.`);
                        if (!mockInstantRetryBackoff()) {
                            await new Promise((resolve) => setTimeout(resolve, syncAttemptDelaysMs[attempt]));
                        }
                    }
                    try {
                        await syncMemberAfterOrdered(member, {
                            command, pushCode, pushBeads, log, branch,
                            mutex: doltPushMutex, sprintId, agent, onAuthFailure,
                            resolveMemberProvider, args, verifyLinks,
                        });
                        syncErr = null;
                        break;
                    } catch (err) {
                        syncErr = err;
                    }
                }
                if (syncErr) {
                    // A dispatch error always wins over a sync error: it is the
                    // more fundamental failure.
                    if (dispatchThrew) throw dispatchThrew;
                    throw new PostDispatchSyncError(
                        postDispatchSyncMessage(member, syncErr),
                        { member, dispatchResult, syncAttempts: syncAttemptDelaysMs.length, cause: syncErr },
                    );
                }
            }
        }
        if (dispatchThrew) throw dispatchThrew;
        return dispatchResult;
    }, pushCode ? { exclusiveKey: CODE_WRITE_BRACKET_KEY, label: `withGitSync(${member})` } : undefined);
}

/**
 * The PostDispatchSyncError message. When the sync failed because the
 * fleet-sprint supervisor was unreachable (an infrastructure failure, never a
 * credential one) the remedy names the supervisor; every other failure keeps
 * the credentials/remote remedy.
 * @param {string} member
 * @param {Error} syncErr
 * @returns {string}
 */
export function postDispatchSyncMessage(member, syncErr) {
    const head = `Post-dispatch sync (G-push/D-push) failed for member '${member}' AFTER the dispatch completed successfully: ${syncErr.message}. The dispatch's work is already committed locally -- it must NOT be re-dispatched; `;
    if (isSupervisorUnreachableFailure(syncErr)) {
        return `${head}the fleet-sprint supervisor is not answering -- start it (see the fleet-supervisor skill) and re-run.`;
    }
    return `${head}fix the sync (credentials/remote) and re-run.`;
}

/**
 * Binds the sync-bracket handle and every piece of runSprintCycle state the
 * bracketed helpers need, and returns the sync/push surface runner.js calls.
 * Pass either an existing `brackets` handle (runner.js creates one early, so
 * the pause guard is registered before any dispatch can happen) or a
 * `setPauseGuard` for this factory to create one from.
 */
// `deps.verifyLinks(member)` (optional; runner.js wires
// beadsScope.verifyLinksBeforePush) is threaded to EVERY D-push this module
// issues -- the dispatch bracket's post-dispatch sync and the standalone
// syncBeadsAfter/pushBeadsAfter -- so doltPushAfter can hold invariant H5:
// an in-scope parent-child or blocks link this run did not remove is never
// absent from what a beads push publishes (see parent-link-guard.mjs).
export function createGitSync(deps = {}) {
    const brackets = deps.brackets ?? createSyncBrackets({ setPauseGuard: deps.setPauseGuard });
    const ctx = { ...deps, brackets };
    const { command, log, branch, doltPushMutex, sprintId, onAuthFailure, resolveMemberProvider, syncMemberBefore, syncMemberAfter, verifyLinks } = ctx;
    /**
     * A standalone bracketed G-push through runner.js's syncMemberAfter().
     * This is what closes the Publish-PR git-push hole: that site used to
     * call syncMemberAfter() bare, outside any bracket.
     */
    const pushGitAfter = (memberName, options = {}) => brackets.withOpenSyncBracket(
        () => syncMemberAfter(memberName, { command, log, branch, onAuthFailure, resolveMemberProvider, ...options }),
    );
    // The beads-only helpers below (backlog member D-pull/D-push) bypass
    // withGitSync, so they refresh the member's VCS credential themselves,
    // through the same ensureVcsAuthFresh (same freshness cache) dispatch
    // members use. Optional in a hand-built ctx; never throws.
    const ensureBeadsMemberAuth = async (memberName) => {
        if (typeof ctx.ensureVcsAuthFresh !== 'function') return;
        try { await ctx.ensureVcsAuthFresh(memberName); } catch (err) { log(`[Sync] preflight: ensureVcsAuthFresh failed for beads member '${memberName}' (continuing): ${err && err.message}`); }
    };
    return {
        brackets,
        /** Current number of open sync brackets -- read-only observability. */
        openBracketCount: () => brackets.openBracketCount(),
        /**
         * The generic bracket, for a caller whose sync is not one of the
         * named helpers below -- e.g. a runner.js helper that D-pulls
         * internally and must count as ONE bracket around its whole call.
         * This is the only way to open a bracket from outside this module:
         * the counter itself is unreachable.
         */
        withOpenSyncBracket: (fn, options) => brackets.withOpenSyncBracket(fn, options),
        /** The full dispatch bracket. See withGitSync() above. */
        withGitSync: (memberName, pushCode, dispatchFn, options) => withGitSync(ctx, memberName, pushCode, dispatchFn, options),
        /**
         * A standalone bracketed beads D-pull. `command`/`log` default to the
         * bound sprint state; anything else (fatal, readinessGate, settle) is
         * passed through verbatim.
         */
        syncBeadsBefore: (memberName, options = {}) => brackets.withOpenSyncBracket(
            async () => {
                await ensureBeadsMemberAuth(memberName);
                return DoltSync.syncBefore(memberName, { command, log, onAuthFailure, mutex: doltPushMutex, sprintId, ...options });
            },
        ),
        /**
         * A standalone bracketed beads D-push. `command`/`log` and the
         * cross-member D-push mutex default to the bound sprint state.
         */
        syncBeadsAfter: (memberName, options = {}) => brackets.withOpenSyncBracket(
            async () => {
                await ensureBeadsMemberAuth(memberName);
                return DoltSync.syncAfter(memberName, { command, log, mutex: doltPushMutex, sprintId, onAuthFailure, verifyLinks, ...options });
            },
        ),
        /**
         * A standalone bracketed beads D-push, routed through
         * DoltSync.syncAfter() (apra-fleet-3swo.4.9 part b) exactly like its
         * sibling syncBeadsAfter() above. This is what closes the Final
         * Review findings D-push hole: that site used to call doltPushAfter()
         * bare, outside every bracket, so the pause guard read "safe to
         * pause" with a dolt push in flight (apra-fleet-3swo.4.1). Routing
         * through DoltSync.syncAfter() (rather than calling doltPushAfter()
         * directly the way this function used to) closes a SECOND gap: a
         * bare doltPushAfter() always THROWS on an unresolved failure, which
         * made this call site behave inconsistently with every other
         * orchestrator post-mutation D-push (all of which go through
         * syncBeadsAfter and are deliberately non-fatal -- see dolt-sync.mjs's
         * module header, "The orchestrator's post-mutation D-pushes are
         * deliberately NOT fatal"). Now this site DEGRADES the same way: an
         * unresolved D-push here is logged and recorded
         * (DoltSync.getDegradedSyncRecords()) rather than aborting the
         * sprint, and the next D-push bracket for this member is the queued
         * retry, same as every sibling site. Pass `fatal: true` in `options`
         * to opt back into the old throwing behavior at this call site.
         */
        pushBeadsAfter: (memberName, options = {}) => brackets.withOpenSyncBracket(
            async () => {
                await ensureBeadsMemberAuth(memberName);
                return DoltSync.syncAfter(memberName, { command, log, mutex: doltPushMutex, sprintId, onAuthFailure, verifyLinks, ...options });
            },
        ),
        /**
         * A standalone bracketed G-pull through runner.js's syncMemberBefore()
         * -- the same pull every dispatch bracket opens with, for a caller
         * that must freshen a member's checkout outside a dispatch (the KB
         * write queue G-pulls the kb_maintainer before each batch).
         */
        pullGitBefore: (memberName, options = {}) => brackets.withOpenSyncBracket(
            () => syncMemberBefore(memberName, { command, log, branch, onAuthFailure, resolveMemberProvider, ...options }),
        ),
        /** The standalone bracketed G-push (see pushGitAfter above). */
        pushGitAfter,
        /**
         * The KB bible commit's G-push on the repository's kb_maintainer
         * (kb.mjs commitRound): the same bracketed syncMemberAfter() as
         * pushGitAfter(), under its own name so the sprint branch's
         * Publish-PR push stays the only pushGitAfter() caller.
         */
        pushBibleCommit: (memberName) => pushGitAfter(memberName),
        /**
         * A bracketed `git rebase --abort` on a member, for a caller retrying
         * after a rejected G-push (the KB bible commit). There is no portable
         * probe for "a rebase is in progress" across member shells, so the
         * abort itself is the probe: it fails harmlessly (failSoft) when no
         * rebase is in progress. Resolves true when a rebase was aborted.
         */
        abortRebase: (memberName) => brackets.withOpenSyncBracket(async () => {
            const res = await command('git rebase --abort', {
                member_name: memberName, silent: true, failSoft: true,
                label: `rebase --abort before the bible-commit retry on '${memberName}'`,
            });
            const aborted = !!(res && res.ok);
            if (aborted) log(`[Sync] aborted an in-progress rebase on member '${memberName}' before retrying its bible commit.`);
            return aborted;
        }),
        /**
         * Whether a hard reset onto the remote tip would discard ONLY a local
         * bible commit on this member's checkout: every local-only commit
         * (origin/<branch>..HEAD) touches nothing but `bibleFile` and the
         * working tree has no uncommitted tracked change. The kb_maintainer is
         * usually also a doer, so unrelated unpushed work or edits must never
         * be thrown away by the bible-commit retry. Git strings are built in JS
         * (no shell expansion) so a PowerShell member works. Resolves
         * { safe: true } or { safe: false, reason }; any git failure is unsafe.
         */
        canResetBibleCheckout: async (memberName, bibleFile) => {
            const remoteTip = `origin/${branch}`;
            const status = await command('git status --porcelain --untracked-files=no', {
                member_name: memberName, silent: true, failSoft: true,
                label: `check the working tree before the bible-commit reset on '${memberName}'`,
            });
            if (!status || !status.ok) return { safe: false, reason: 'could not read the working tree status' };
            if (typeof status.output === 'string' && status.output.trim().length > 0) {
                return { safe: false, reason: 'the working tree has uncommitted changes' };
            }
            const log_ = await command(`git log -m --name-only --pretty=format: ${remoteTip}..HEAD`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `list local-only commits before the bible-commit reset on '${memberName}'`,
            });
            if (!log_ || !log_.ok) return { safe: false, reason: `could not list local-only commits against ${remoteTip}` };
            const files = String(log_.output || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const other = files.filter((f) => f !== bibleFile);
            if (other.length > 0) return { safe: false, reason: `unpushed local commits touch ${[...new Set(other)].slice(0, 3).join(', ')}` };
            const count = await command(`git rev-list --count ${remoteTip}..HEAD`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `count local-only commits before the bible-commit reset on '${memberName}'`,
            });
            const n = count && count.ok ? parseInt(String(count.output || '').trim(), 10) : NaN;
            if (!Number.isFinite(n)) return { safe: false, reason: 'could not count local-only commits' };
            if (n > 0 && files.length === 0) return { safe: false, reason: 'unpushed local commits touch no recognizable file' };
            return { safe: true };
        },
        /**
         * Whether every local-only commit (origin/<branch>..HEAD) on the member's
         * checkout touches nothing but `bibleFile`, i.e. a push would publish
         * only bible commit(s). The kb_maintainer is usually also a doer, so a
         * bible push must never carry an unpushed doer commit along. Resolves
         * { onlyBible: true } or { onlyBible: false, reason }; any git failure
         * is { onlyBible: false }. Git strings are built in JS (no shell
         * expansion) so a PowerShell member works.
         */
        unpushedOnlyBible: async (memberName, bibleFile) => {
            if (typeof branch !== 'string' || branch.length === 0) return { onlyBible: false, reason: 'no sprint branch is bound' };
            const remoteTip = `origin/${branch}`;
            const local = await command(`git log -m --name-only --pretty=format: ${remoteTip}..HEAD`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `list local-only commits before the bible push on '${memberName}'`,
            });
            if (!local || !local.ok) return { onlyBible: false, reason: `could not list local-only commits against ${remoteTip}` };
            const files = String(local.output || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const other = files.filter((f) => f !== bibleFile);
            if (other.length > 0) return { onlyBible: false, reason: `unpushed non-bible commits touch ${[...new Set(other)].slice(0, 3).join(', ')}` };
            const count = await command(`git rev-list --count ${remoteTip}..HEAD`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `count local-only commits before the bible push on '${memberName}'`,
            });
            const n = count && count.ok ? parseInt(String(count.output || '').trim(), 10) : NaN;
            if (!Number.isFinite(n)) return { onlyBible: false, reason: 'could not count local-only commits' };
            if (n > 0 && files.length === 0) return { onlyBible: false, reason: 'unpushed local commits touch no recognizable file' };
            return { onlyBible: true };
        },
        /**
         * Whether origin's sprint branch holds the member checkout's bible --
         * asked when kb_bible_commit committed nothing, so a bible commit an
         * earlier round could not push is not mistaken for a published one.
         * Resolves { unpushed: true } when a local-only commit
         * (origin/<branch>..HEAD) touches `bibleFile`, { unpushed: false }
         * when no uncommitted bible change exists and the bible at HEAD equals
         * origin's, and { unpushed: null, reason } otherwise (an uncommitted
         * bible change, a HEAD whose bible differs from origin's with no
         * local-only commit holding it, any git failure). Git strings are
         * built in JS (no shell expansion) so a PowerShell member works.
         */
        bibleUnpushed: async (memberName, bibleFile) => {
            if (typeof branch !== 'string' || branch.length === 0) return { unpushed: null, reason: 'no sprint branch is bound' };
            const remoteTip = `origin/${branch}`;
            const status = await command(`git status --porcelain --untracked-files=all -- ${bibleFile}`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `check for an uncommitted bible change on '${memberName}'`,
            });
            if (!status || !status.ok) return { unpushed: null, reason: 'could not read the working tree status of the bible' };
            if (typeof status.output === 'string' && status.output.trim().length > 0) {
                return { unpushed: null, reason: `${bibleFile} has an uncommitted change that no commit holds` };
            }
            const local = await command(`git log -m --name-only --pretty=format: ${remoteTip}..HEAD`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `list local-only commits for the bible publication check on '${memberName}'`,
            });
            if (!local || !local.ok) return { unpushed: null, reason: `could not list local-only commits against ${remoteTip}` };
            const files = String(local.output || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            if (files.includes(bibleFile)) return { unpushed: true };
            const diff = await command(`git diff --name-only ${remoteTip} HEAD -- ${bibleFile}`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `compare the bible with ${remoteTip} on '${memberName}'`,
            });
            if (!diff || !diff.ok) return { unpushed: null, reason: `could not compare ${bibleFile} with ${remoteTip}` };
            if (typeof diff.output === 'string' && diff.output.trim().length > 0) {
                return { unpushed: null, reason: `${bibleFile} at HEAD differs from ${remoteTip} and no local-only commit holds it` };
            }
            return { unpushed: false };
        },
        /**
         * The branch a member currently has checked out, next to the sprint
         * branch it is expected to be on -- the KB bible commit's guard, so
         * no G-pull, reset, commit or push ever runs on a maintainer that sits
         * on some other branch. The git string is built in JS (no shell
         * expansion) so a PowerShell member works. `branch` is null when it
         * cannot be read; a detached HEAD reads as 'HEAD'.
         * Resolves { branch: string|null, sprintBranch: string|null, unreachable: boolean,
         * error?: string, host?: string }: `unreachable` is true when the command never
         * produced an exit code (so `branch` says nothing about git), false when it ran,
         * including when git itself exited non-zero.
         */
        checkedOutBranch: async (memberName) => {
            const sprintBranch = typeof branch === 'string' && branch ? branch : null;
            let res;
            try {
                res = await command('git rev-parse --abbrev-ref HEAD', {
                    member_name: memberName, silent: true, failSoft: true,
                    label: `read the checked-out branch before the bible commit on '${memberName}'`,
                });
            } catch (err) {
                return { branch: null, sprintBranch, unreachable: true, error: err && err.message ? err.message : String(err) };
            }
            if (!res || !res.ok) {
                const detail = res && (res.error || res.output);
                const error = typeof detail === 'string' && detail.trim() ? detail.trim() : 'the command failed';
                // failSoft folds two different failures into { ok:false, error }.
                // A command that ran and exited non-zero reports
                // "[Command Failed] Exit code N: ..." (N >= 0): the member answered,
                // so it is reached and only its branch is unreadable. Anything else
                // (no exit code: timeout, transport failure, member not started)
                // never reached git, so the member is unreachable.
                const ran = /^\[Command Failed\] Exit code \d+\b/.test(error);
                const out = { branch: null, sprintBranch, unreachable: !ran, error };
                if (res && typeof res.host === 'string' && res.host) out.host = res.host;
                return out;
            }
            const found = typeof res.output === 'string' ? res.output.trim().split(/\r?\n/).pop().trim() : '';
            const out = { branch: found || null, sprintBranch, unreachable: false };
            if (!found) out.error = 'the command ran but its output names no branch';
            return out;
        },
        /**
         * A snapshot of the member's checkout for change detection: the commit
         * HEAD names and whether the work tree has uncommitted changes. Two
         * snapshots around a dispatch tell whether the dispatch produced a
         * commit or a diff. Resolves { tip, dirty } or null when either read
         * fails or does not parse, so a caller treats "unknown" as "may have
         * changed". Git strings are built in JS (no shell expansion).
         */
        branchSnapshot: async (memberName) => {
            const tipRes = await command('git rev-parse --verify HEAD', {
                member_name: memberName, silent: true, failSoft: true,
                label: `read the branch tip on '${memberName}'`,
            });
            const tip = tipRes && tipRes.ok && typeof tipRes.output === 'string' ? tipRes.output.trim().split(/\s+/)[0] : '';
            if (!/^[0-9a-f]{7,64}$/i.test(tip)) return null;
            const stRes = await command('git status --porcelain', {
                member_name: memberName, silent: true, failSoft: true,
                label: `read the work tree state on '${memberName}'`,
            });
            if (!stRes || !stRes.ok || typeof stRes.output !== 'string') return null;
            return { tip, dirty: stRes.output.trim().length > 0 };
        },
        /**
         * The base a KB bible commit records as provenance, resolved on the
         * member's checkout: the sprint's TARGET BASE branch, and the commit
         * the sprint branch forked from it (`git merge-base HEAD
         * origin/<baseBranch>`) -- the base the confirmed entries were
         * verified against. Resolves null when either cannot be determined.
         */
        resolveBibleBase: async (memberName) => {
            const baseBranch = ctx.baseBranch;
            if (typeof baseBranch !== 'string' || baseBranch.length === 0) return null;
            const res = await command(`git merge-base HEAD origin/${baseBranch}`, {
                member_name: memberName, silent: true, failSoft: true,
                label: `resolve the base commit for the bible commit on '${memberName}'`,
            });
            const sha = res && res.ok && typeof res.output === 'string' ? res.output.trim().split(/\s+/)[0] : '';
            return /^[0-9a-f]{7,64}$/i.test(sha) ? { baseBranch, baseCommit: sha } : null;
        },
    };
}
