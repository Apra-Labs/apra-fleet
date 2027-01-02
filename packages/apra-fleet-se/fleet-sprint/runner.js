import fs from 'fs/promises';
import { createHash } from 'crypto';
import { AgentOutputError, AgentDispatchError, FleetTransportError, CommandError, WorkflowError, BudgetExceededError, CancelledError } from '@apralabs/apra-fleet-workflow';
import {
    ROLES, plannerReport, planReviewerVerdict, doerReport, reviewerVerdict, streakAssignment,
    deployerReport, integReport, regressionReport, finalVerdict, harvesterReport, wrapUntrustedBlock,
    withoutSchemaFileMetadata,
} from './contracts.mjs';
import { SprintPlanRejectedError, SprintBlockedOnOperatorError, StalledSprintError, ReviewerContractViolationError, DoltSyncError, GitSyncError,PlanReviewDispatchFailedError, PreSprintValidationError, PRE_SPRINT_REFUSAL_REASONS, isNonRetryableDispatchError, isAuthDispatchError, isInfraDispatchFailure, isPostDispatchSyncFailure } from './errors.mjs';
// The ONLY dolt command surface in fleet-sprint (apra-fleet-417.2.1). Every
// runner.js call site uses the purpose-based entry points on DoltSync
// (apra-fleet-417.2.2); the named primitives are imported here only to be
// re-exported below for the existing unit suites that drive them directly.
import { DoltSync, doltPullBefore, doltPushAfter, preflightBeadsHealthGate, setMemberTargetResolver } from './dolt-sync.mjs';

import { parseUnmergedPaths } from './conflict-ladder.mjs';
// The deterministic dolt conflict settlement callback (docs/dolt-sync-
// redesign.md). It REPLACES the retired Path A -> Path B -> Tier 2 ladder at
// BOTH divergence terminals: the post-dispatch D-push bracket
// (syncMemberAfterOrdered) and the pre-dispatch D-pull / readiness gate, so a
// wedged beads clone self-heals instead of surfacing BEADS_SYNC_CONFLICT or
// hard-aborting the run at its readiness gate.
import { buildSettleCallback } from './dolt-settle.mjs';
import { acquireSprintLock } from './sprint-lock.mjs';
// apra-fleet-3swo.6.9: `capabilities as vcsCapabilities` is no longer imported
// here. Its ONE consumer was the Publish-PR capability gate, which moved with
// the phase into ./phases/publish-pr.mjs (that module imports it directly);
// finalizeAbort's identical gate already imports it in ./abort.mjs. Keeping a
// dead alias behind would have read as "runner.js still makes a VCS capability
// decision", which is exactly what test/vcs-capabilities-table.test.mjs now
// pins at zero.
// apra-fleet-3swo.6.3: `classifyFailure` and `toGitVerdict` are no longer
// imported here. Their ONE call site was classifyGitFailure(), which moved to
// ./git-topology.mjs with the rest of the git-failure classification layer;
// that module imports them from vcs-module.mjs directly. Keeping the names
// here would have been a dead import reading as "runner.js still parses VCS
// stderr", which is exactly what test/vcs-nongithub-auth-selfheal.test.mjs
// pins at zero.
import { buildCreatePrCommand, resolveProvider, parseProviderRepoRef, getVcsProvider } from './vcs-module.mjs';
// apra-fleet-3swo.6.3: the git-topology layer the sync brackets below sit on
// top of -- the pre-sprint multi-member topology precondition, the ONE git
// failure classifier and the retrying git-command primitive every bracket
// issues its commands through, and the exit-code-based soft-git result
// adapter. Moved verbatim out of runner.js; see that module's header for
// where the boundary is drawn.
//
// apra-fleet-3swo.6.10: the brackets that used to sit here on top of it --
// syncMemberBefore/syncMemberAfter/syncMemberAfterOrdered and the resume
// path's resyncReacquiredMember -- have since moved to ./member-sync.mjs, so
// nothing in THIS file calls the git-topology layer any more. These four names
// are imported purely to be re-exported below (bin/cli.mjs and abort.mjs take
// them from runner.js); resolveGitProviderForClassification left with the
// brackets that were its only caller here.
import {
    checkMemberTopology, classifyGitFailure, runGitStep, commandResultToSoftGit,
    resolveReviewMergeBase,
} from './git-topology.mjs';
import { getSeCommands } from './se-os-commands.mjs';
import { resultText, toolErrorText } from './mcp-result.mjs';
import { resolveMemberTarget, resolveMemberOs, clearMemberOsCache, resolveMemberKind } from './member-target.mjs';
import { createMemberCall, buildRemoteCallCommand, MemberCallError, MEMBER_CALL_ARGS_DIR } from './member-call.mjs';
import { createDispatchAccounting } from './dispatch-accounting.mjs';
import { KB_USAGE_ROLES, recordKbUsage, buildKbUsageReport } from './kb-usage.mjs';
import { createKbOffInjection, withoutKbSchemaFields, withKbOffNotice, KB_OFF_LOG_LINE } from './kb-off.mjs';
import { lowerQuality, logLowerQualityWarn } from './lower-quality.mjs';
import { createMemberInitProbe, MEMBER_INIT_LOG_PREFIX, MEMBER_INIT_STATE_NAMESPACE } from './member-init-probe.mjs';
import { createSprintState, sprintScopedFleetApi, resolveSettleShellWith } from './sprint-state.mjs';
// apra-fleet-3swo.6.10: the per-member git/dolt sync brackets, moved verbatim
// out of this file into ./member-sync.mjs (see that module's header for the
// boundary and for why resolveSettleShell travelled with them). The four
// bracket entry points are imported only to be re-exported below, unchanged,
// so no importer of runner.js is edited by the move. resolveSettleShell did NOT
// move: test/sprint-state.test.mjs anchors it to this file by symbol, and six of
// its seven call sites are this file's own orchestrator-side settle brackets, so
// member-sync.mjs imports it back from here.
import {
    syncMemberBefore, syncMemberAfter, syncMemberAfterOrdered, resyncReacquiredMember,
    isMissingRemoteRefError,
} from './member-sync.mjs';
// apra-fleet-3swo.6.12: createMemberSessionGuard, createUnattendedAutoProvisioner,
// createDeployPermissionsProvisioner and stageCommandBodyMemberSide, moved
// verbatim out of this file into ./member-provisioning.mjs (see that module's
// header for the boundary). They are imported only to be re-exported below,
// unchanged, so no importer of runner.js is edited by the move.
// resolveSettleShell did NOT move -- it sat in the middle of this group and is
// module-private composition-root wiring that test/sprint-state.test.mjs
// anchors to this file by symbol -- so member-provisioning.mjs does not import
// it back (none of the four moved symbols call it).
import {
    createMemberSessionGuard, createUnattendedAutoProvisioner,
    createDeployPermissionsProvisioner, stageCommandBodyMemberSide,
    createPermissionConfigPreflight,
    createPermissionDenialHeal, permissionLedgerFolder,
} from './member-provisioning.mjs';
import {
    parseOwnerRepoFromRemoteUrl, parseRepoScopeFromRemoteUrl, vcsCredentialLabelForProvider,
    // raiseVcsPrForMember left this import with the Publish PR phase
    // (apra-fleet-3swo.6.9) -- ./phases/publish-pr.mjs imports it from
    // vcs-auth.mjs directly, and it was never part of runner.js's export
    // facade (test/vcs-auth-extraction-facade.test.mjs pins it as private).
    buildCredentialReadCommand, PR_SKIPPED_NO_MCP_CLIENT,
    createMemberVcsProviderResolver, createVcsAuthSelfHealCallback, createVcsAuthPreflightCallback,
    createWorkflowsPermissionPreflightCallback,
    createLlmAuthSelfHealCallback,
    assertPrMemberProviderMatchesRepo,
} from './vcs-auth.mjs';
import { createAppSignInRenewal } from './app-sign-in-renewal.mjs';
import { validateIssueId, validateBranchName, validateBranchPair, validateArgs, validateGoal, validateMaxCycles, validateBudget, validateDispatchTimeoutS, validateSprintName } from './sprint-args.mjs';
import { verifyBeadsIdentity, createBeadsIdentityProber, ensureBlockedRecomputed, BEADS_READING_ROLES } from './beads-identity-check.mjs';
import { ROLE_BACKLOG, selectBacklogMember, formatBacklogSelection } from './backlog-role.mjs';
import { createKbMaintainerSelector, createMemberDetailResolver, ROLE_KB_MAINTAINER } from './kb-maintainer.mjs';
import { createRoleMemberResolver } from './role-members.mjs';
import { sweepTokenMemories } from './beads-memory-hygiene.mjs';
import { checkBeadsPrefix } from './beads-prefix.mjs';
import {
    buildPlannerPrompt, buildPlanReviewerPrompt, buildStreakAssignmentPrompt, buildDoerPrompt,
    buildReviewerPrompt, buildFinalVerdictPrompt, buildHarvesterPrompt,
} from './prompts.mjs';
import {
    selectStreaks, groupStreaksFromLaneMetadata, SIZE_POINTS, MODEL_WEIGHT, DEFAULT_EFFORT_THRESHOLD,
    computeLaneEffort, streakRequiredTier, streakMinPriority, streakEffortPoints, beadBlocksDependencyIds,
    resolveWorklistTierPolicy, hasContextHeadroomForResume, assignDoerWorklists,
    holdBackByLaneOrder,
} from './worklists.mjs';
import {
    isTypedAbortError, finalizeAbort, persistNewTaskBestEffort, validateNewTask,
    appendRejectedFindingToParentNotes, sanitizeNewTaskTitle, sanitizeNewTaskDescription,
} from './abort.mjs';
import { decideEnsureBranchAction } from './branch-ensure.mjs';
import { settleStoppedRun, sprintPromptMembers, STOP_TEARDOWN_MS } from './sprint-stop.mjs';
// The git/dolt sync brackets: withGitSync (the full dispatch bracket), the
// standalone bracket helpers every other sync/push site here goes through,
// and the openSyncBracketCount clean-state pause-guard counter they share.
// POST_DISPATCH_SYNC_RETRY_DELAYS_MS and the mock instant-backoff switch
// moved with them (apra-fleet-3swo.4.1).
import { createSyncBrackets, createGitSync } from './git-sync.mjs';
// The ONE dispatch engine (apra-fleet-3swo.5.3). It executes a role's ladder
// out of role-policies.mjs's data table; TURN_BASES is imported alongside it
// because the turn-budget constants moved there with the dispatch that
// consumes them, and a few runner-side presentation labels still interpolate
// a resume's doubled budget.
import { dispatchRole, TURN_BASES, secondaryMaxTurns } from './dispatch-role.mjs';
// The policy TABLE the engine executes. runner.js reads it only to state, in a
// log line, the bound the row itself sets -- never to re-implement a ladder.
// USAGE_LIMIT_BUDGET_DEFAULTS is the usage-limit controller's budget row,
// recorded as data in the same table (apra-fleet-hzeb.4.1/.4.2).
import { policyFor, USAGE_LIMIT_BUDGET_DEFAULTS, agentTypeAppliesKbCaptures } from './role-policies.mjs';
// apra-fleet-hzeb.4.2: the usage-limit pause/resume/re-probe controller wired
// into the dispatchRole engine as ctx.onUsageLimit below.
import { createUsageLimitPauseController } from './usage-limit-controller.mjs';
import { createDecisionWait } from './decision-wait.mjs';
import { notifyDecision, prepareDecisionNotify, validateDecisionNotify } from './decision-notify.mjs';
import { classifyRunEnd, createSprintEventSender, createRunWarnings, reportRunEnd } from './sprint-events.mjs';
// apra-fleet-3swo.6.2: the first two of runSprintCycle's twelve phase()
// boundaries, sliced into their own modules under ./phases/. Each takes ONE
// explicit state argument instead of closing over runSprintCycle's locals; the
// call sites below are the only places they are used, and the phase ORDER is
// unchanged -- Ensure Sprint Branch still runs where it ran, Plan still runs
// at the top of every cycle.
import { runEnsureSprintBranchPhase } from './phases/ensure-sprint-branch.mjs';
import { runPlanPhase } from './phases/plan.mjs';
// apra-fleet-3swo.6.7: the next two phase() boundaries, sliced the same way
// -- the in-cycle scoped Replan and one Develop round. Both live INSIDE the
// Develop/Review round loop below, so both take the round's `devRounds`
// already incremented; see each module's header for where its boundary is
// drawn and why the loop control around it stayed here.
import { runReplanPhase } from './phases/replan.mjs';
import { runDevelopPhase, plannedDoerTiers } from './phases/develop.mjs';
// apra-fleet-3swo.6.5: the next two phase() boundaries -- the per-round Review
// and the per-cycle Deploy. Review still runs inside the Develop/Review round
// loop (so it too takes `devRounds` already incremented) and hands back the
// three values it REASSIGNS rather than mutates; Deploy is the body of the
// `if (hasDeploy)` branch below and hands back `deployedThisCycle`. See each
// module's header for where its boundary is drawn and why the probe/else
// around Deploy, and the dashboard/still-open loop control after Review,
// stayed here.
import { runReviewPhase, runReviewCatchUpPhase } from './phases/review.mjs';
import { runDeployPhase, latestDeployFailure, formatDeployFailureReason, formatDeploySetAsideNotes, DEPLOY_RETRY_CYCLE_LIMIT, shouldRetryDeployInCycle, repeatedDeployFailureEnd } from './phases/deploy.mjs';
import { collectSetAsideEntries, evaluateSetAsideStall, formatSetAsideStallMessage, stuckBehindSetAside, collectWaitEntries, closedWorkThisRun, stallSettlementSummary, buildSetAsideCarryOver, buildPlanRejectedCarryOver, formatCarryOverNotes } from './set-aside.mjs';
import { openAtGoalLeafIds, isNoProgressCycle, isWaitingByDesign, noProgressReason, buildNoProgressCarryOver } from './no-progress.mjs';
import { NEEDS_EXTERNAL_EVIDENCE_CYCLE_LIMIT, recordInconclusiveVerifyCycle, stillOpenVerifyIdsForExit, syncDeferredVerifyIds, buildVerifyCarryOver, formatVerifyCarryOverNotes, isReopenGuardEntry } from './verify-carry-over.mjs';
// apra-fleet-3swo.6.8: the next two phase() boundaries -- the per-cycle Integ
// Test and the Re-Review that Cycle Evaluation dispatches when the goal-
// priority count already reads 0 but no review ran this cycle. Integ Test is
// the body of the `if (hasPlaybook && deployedThisCycle)` branch below (its two
// runbook probes, the hoisted `verifySetForIntegTest` declaration and both
// "Skipping Integration Test Phase" else branches stay here) and hands back the
// three values it REASSIGNS; Re-Review is the body of the
// `if (openAtGoal.length === 0 && !reviewedThisCycle)` branch and hands back
// the same three the per-round Review does. See each module's header for where
// its boundary is drawn and why the surrounding `if`/exit-gate stayed here.
import { runIntegTestPhase, applyVerifyGapAccounting, applyReopenedVerifyCloseGuard } from './phases/integ-test.mjs';
// Reviewer-reopen records for the verify-close reopen guard (header of that
// module states the implicated-path rule).
import { recordReviewerReopen, resolvePendingReopenShas, exemptReviewerReopen, reopenGuardScopeReaders } from './verify-reopen-guard.mjs';
import { runReReviewPhase } from './phases/re-review.mjs';
// apra-fleet-3swo.6.6: the next two phase() boundaries -- the sprint's closing
// Final Review and the once-per-sprint Regression Test. Final Review runs from
// its own phase() call to the findings D-push and RETURNS the sprint verdict
// plus the two closing counts the analysis doc renders; the group('Finalization')
// banner around it stays here because it wraps all four Finalization phases.
// Regression Test is the body of the `if (hasRegressionPlaybook)` branch below
// (its probe, the null default and the "Skipping Regression Test Phase" else
// stay here). Their ORDER is a safety property, not a preference: Final Review
// producing finalVerdictResult before Regression Test runs is what makes a
// regression failure unable to perturb the sprint verdict. See each module's
// header for where its boundary is drawn.
import { runFinalReviewPhase } from './phases/final-review.mjs';
import { runRegressionTestPhase } from './phases/regression-test.mjs';
// apra-fleet-3swo.6.9: the LAST two phase() boundaries -- Harvest and Publish
// PR -- which completes the slice: runSprintCycle now contains no inline phase
// body at all. Harvest runs from its own phase() call to the last of its three
// harvest-report log branches; Publish PR runs from its own phase() call to
// where the final endGroup() used to sit and RETURNS `{ pushed }`, from which
// runner.js builds both of runSprintCycle's return objects (the function's
// return value is its own contract, and group('Finalization')/endGroup() wrap
// all four Finalization phases rather than either of these two). Their ORDER
// is load-bearing: the harvester is a code-writing role whose
// docs/README commits must be G-pushed by its own policy
// bracket before Publish PR pushes the branch and raises the PR a human reads.
// See each module's header for where its boundary is drawn.
import { runHarvestPhase } from './phases/harvest.mjs';
import { runPublishPrPhase } from './phases/publish-pr.mjs';
// The dolt-push-mutex/child-id-allocator clients (HTTP + MCP transport) and
// the fleet server's own per-member reservation-ledger client. Moved
// verbatim out of runner.js (apra-fleet-3swo.4.3).
import {
    createHttpDoltPushMutexClient, createHttpChildIdAllocatorClient,
    createMcpDoltPushMutexClient, createMcpChildIdAllocatorClient,
    createMemberReservationClient, sprintIdentity,
} from './coordination.mjs';
// The KB work concern: the per-dispatch kb_query read, kb_captures/kb_promotions vetting and forwarding, and the
// canonical-bible publish. Moved verbatim out of runner.js
// (apra-fleet-3swo.4.4). KB_MAX_KNOWLEDGE_ENTRIES is imported back here so it
// can be re-exported below for existing importers of runner.js.
import {
    KB_MAX_KNOWLEDGE_ENTRIES, KB_PROMOTER_ROLES, KB_MIN_PROMOTE_REASON,
    KB_CAPTURE_TYPES, KB_MAX_PROMOTION_CANDIDATES, vetKbWork, createKbWorkClient,
} from './kb.mjs';
// The KB priming client (kb_session_prime/kb_import warm-up, once per
// sprint) and the prompt-construction helpers (the self-injecting-role
// check, the per-dispatch kb_query FTS terms, and the two "KNOWLEDGE BANK"
// prompt blocks). Moved verbatim out of runner.js into the existing
// kb.mjs (apra-fleet-3swo.6.11) -- kb.mjs already owned the rest of the KB
// surface (createKbWorkClient, vetKbWork, the KB_* limit
// constants), so these five join that single home rather than starting a
// second one.
import {
    createKbPrimingClient, KB_SELF_INJECTING_ROLES, KB_BLOCK_ROLES, kbQueryTerms,
    kbKnowledgeBlock, kbPromotionBlock, kbDemotionBlock,
} from './kb.mjs';
import { createKbInjection } from './kb-injection.mjs';
import { pathsFromText, isPriorityTierToken } from './kb-hints.mjs';
// Beads scope discovery + the shared full-DB snapshot: the single in-memory
// BFS scope rule (now shared by bdListScoped and classifyVerifySet instead of
// duplicated), the `bd list --all --limit 0 --json` snapshot, and the
// command/phase wrappers that implement its invalidation contract. Extracted
// out of runner.js (apra-fleet-3swo.4.6); beads-scope.mjs's header is the
// written-down version of that contract.
import {
    createBeadsScope, classifyVerifySet, hasLiveEvidenceMarker, LIVE_EVIDENCE_LABEL,
    // Parents held out of verify only by below-goal/out-of-scope open children.
    belowGoalVerifyHolds, formatVerifyHolds,
    // apra-fleet-3swo.6.13: parseBdJson/goalPriorityMax/partitionByGoalMembership
    // moved here from runner.js; imported back and re-exported (facade region
    // below) so no importer of runner.js is edited by the move.
    parseBdJson, goalPriorityMax, partitionByGoalMembership,
    // Develop-dispatch goal filter: below-goal ready leaves are excluded
    // unless they block in-goal work or the sprint already worked on them.
    partitionReadyByGoal, formatBelowGoalExclusionLog,
    // Lane metadata on a container is ignored by lane order; logged once per run.
    newIgnoredContainerLaneLogs,
    // Set-aside v2: a waiting bead is held until its prerequisites close.
    unmetPrerequisites,
    // apra-fleet-rp7a.1: the deferred split the Cycle Evaluation completion
    // math and phases/final-review.mjs's closing count BOTH apply, so the two
    // cannot drift apart. See its own doc comment for why 'deferred' -- and
    // only 'deferred' -- stops counting as open work.
    partitionDeferredBeads,
} from './beads-scope.mjs';
// The child-bead allocation and batched-claim command surface: computeChildFloor,
// createChildBeadWithAllocatedId, verifyDoerStreakClosed and claimBeadsBatched.
// Extracted out of runner.js (apra-fleet-3swo.6.13); imported only to be
// re-exported below, unchanged, so no importer of runner.js is edited by the
// move. It imports resolveSettleShell back from this file (module-private
// composition-root wiring anchored here by test/sprint-state.test.mjs).
import {
    computeChildFloor, createChildBeadWithAllocatedId,
    verifyDoerStreakClosed, claimBeadsBatched,
} from './beads-children.mjs';
// The reviewer-verdict bead transitions: the ONE goal-scope-guarded reopen
// path all three verdict sites (per-round reviewer, Final Review, Re-Review)
// now take, the replanIds fold, and the verdict-contract predicate. Extracted
// out of runner.js (apra-fleet-3swo.4.7), which also brought the previously
// UNGUARDED Re-Review site under the same guard as the other two.
//
// apra-fleet-3swo.6.5: `foldReplanIds` is NOT imported here any more. Its only
// caller was the per-round reviewer site, which moved to ./phases/review.mjs
// with the Review phase; that module imports it from this same sibling. Final
// Review and Re-Review use `applyGuardedReopens` but never fold replanIds, so
// keeping the name here would have been a dead import, not a seam.
//
// apra-fleet-3swo.6.8: `applyGuardedReopens` is still imported here, but for
// ONE remaining site -- Final Review's. The Re-Review site moved verbatim into
// ./phases/re-review.mjs, which imports it from this same sibling; the guarded
// verdict path this bead's predecessor established was carried across intact,
// not reimplemented there.
import {
    isReviewerContractViolation, applyGuardedReopens,
    parseIdWithReasonEntry, normalizeReviewerVerdict, REOPEN_FIX_TITLE_PREFIX,
} from './beads-transitions.mjs';
// The verdict/newTask text surface: extractContestedBeadIds, SAFE_TEXT_RE,
// normalizeTierToken and the pending-rejected-newTask resurfacing pipeline
// (trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
// reconcilePendingRejectedNewTasks, buildRejectedNewTaskResurfaceLines).
// Extracted out of runner.js (apra-fleet-3swo.6.14); imported only to be
// re-exported below, unchanged, so no importer of runner.js is edited by the
// move.
import {
    extractContestedBeadIds, SAFE_TEXT_RE, normalizeTierToken,
    trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
    reconcilePendingRejectedNewTasks, buildRejectedNewTaskResurfaceLines,
} from './newtask-text.mjs';
// The PR-body and cost-report text surface: sanitizePrText, buildAnalysisText,
// buildCostAnalysis and computeBranchSlug. Extracted out of runner.js
// (apra-fleet-3swo.6.14); imported only to be re-exported below, unchanged, so
// no importer of runner.js is edited by the move. sanitizePrText depends on
// SAFE_TEXT_RE, which this module imports back from newtask-text.mjs itself
// rather than from this file.
import {
    sanitizePrText, buildAnalysisText, buildCostAnalysis, computeBranchSlug,
} from './sprint-report.mjs';
// The per-role, per-cycle round-resume session registry: DEFAULT_CONTEXT_CEILING
// and createRoundSessionRegistry. Extracted out of runner.js
// (apra-fleet-3swo.6.15); imported only to be re-exported below, unchanged, so
// no importer of runner.js is edited by the move.
import { DEFAULT_CONTEXT_CEILING, createRoundSessionRegistry } from './round-session.mjs';
// GitHub #715: run-scoped bookkeeping of beads THIS sprint's doers were
// dispatched on, so a claim a failed doer of this run left in_progress is
// re-laned in the same sprint (see reclaimInRunOrphanedClaims below).
import { createOrphanClaimTracker } from './orphan-reclaim.mjs';
// The pre-launch stale-claim rule, its fresh-read gate, and the downstream
// beads each reclaim unblocks (see reclaimStaleInProgress below).
import {
    isPreLaunchReclaimCandidate, confirmPreLaunchCandidates, downstreamSuffix,
} from './beads-reachability.mjs';
// GitHub #717: the verify-block deadlock diagnosis -- a bead blocked only by
// verify-routed beads while the Integration Test phase cannot run.
import {
    integCanRun, integBlockCause, findVerifyBlockedBeads, partitionByGoal, buildVerifyBlockDiagnosis,
} from './verify-block.mjs';
import { formatRedBuildIntegSkipReason, redBuildIntegSkipEntry } from './red-build-integ-gate.mjs';
import { resolveTierPolicy, fixedRoleTierTable, roleTierTable, holdTierPolicy, describeTierPolicy } from './tier-policy.mjs';
import { buildTierRouting, parseMemberModelTiers, formatUnservedRefusal, formatDoerTierRefusal, TierEligibilityError } from './tier-eligibility.mjs';
import { holdTierEscalations } from './tier-escalation.mjs';
// The premium-cap gate (after plan approval, before Develop) and the
// decision it raises when two scoped re-plans leave the plan over the cap.
import { runPremiumCapGate, holdPremiumCapBaseline } from './tier-cap.mjs';
import { recordPendingDecision, allRemainingWorkOperatorGated, collectPendingDecisions } from './decisions.mjs';
import {
    withOperatorDecisions, markDecisionsDelivered, refreshDecisionLineage, reopenClosedDecisionSubjects, decisionReopenCommand,
} from './decision-binding.mjs';
// The dispatch-outcome classification surface: isTerminalSprintFailure,
// isNoMutationDispatchFailure and withDispatchWatchdog. Extracted out of
// runner.js (apra-fleet-3swo.6.15); imported only to be re-exported below,
// unchanged, so no importer of runner.js is edited by the move. Kept distinct
// from dispatch-role.mjs -- see that module's header vs. this one's for why.
import {
    isTerminalSprintFailure, isNoMutationDispatchFailure, withDispatchWatchdog,
} from './dispatch-failure.mjs';
// The fatal-diagnostics guard (installFatalDiagnosticsGuard) and the terminal-
// state Dolt-conflict classification helpers (findDoltDivergedCause,
// resolveTerminalReason, captureDoltConflictDump). Extracted out of runner.js
// (apra-fleet-3swo.6.16); main() below still calls installFatalDiagnosticsGuard,
// resolveTerminalReason and captureDoltConflictDump directly, and this import
// is also re-exported below so existing importers of runner.js keep working.
import {
    installFatalDiagnosticsGuard, findDoltDivergedCause, resolveTerminalReason, captureDoltConflictDump,
} from './fatal-diagnostics.mjs';
// KB token keeping and the KB auth heal around each dispatch.
import { createKbAuthKeeper } from './kb-auth-keeper.mjs';
import {
    createTeardownController, createInstanceRecords, makeCommandExec, makeDirectExec, readBaseDeployMd,
    extractTeardownSection, hasCheckLine, teardownLooksRunnable, repoKeyOf, TEARDOWN_MISSING_WARNING,
} from './teardown.mjs';
import {
    ledgerOf, recordPlan, recordDeploy, recordTeardown, recordInteg, recordCommits, parseGitLogLines, newCommits,
} from './cycle-ledger.mjs';
import { decidePlanSkip } from './plan-skip.mjs';

// Re-exported so importers of parseUnmergedPaths from runner.js keep working;
// conflict-ladder.mjs is the single source of truth for its implementation.
export { parseUnmergedPaths };
// Re-exported so importers of the MCP result-text/tool-error-text helpers
// from runner.js keep working; mcp-result.mjs is the single source of truth
// for their implementation (apra-fleet-3swo.2.4).
export { resultText, toolErrorText };
// Re-exported so importers of the member OS/shell registry from runner.js
// keep working; member-target.mjs is the single source of truth for their
// implementation (apra-fleet-3swo.2.5).
export { resolveMemberTarget, resolveMemberOs, clearMemberOsCache };
// Re-exported so importers of the VCS/LLM auth helpers from runner.js keep
// working; vcs-auth.mjs is the single source of truth for their implementation
// (apra-fleet-3swo.3.1). Every symbol this region exported before the move is
// listed here, under its original name.
export {
    parseOwnerRepoFromRemoteUrl, parseRepoScopeFromRemoteUrl, vcsCredentialLabelForProvider,
    buildCredentialReadCommand, createMemberVcsProviderResolver, createVcsAuthSelfHealCallback,
    createVcsAuthPreflightCallback, createLlmAuthSelfHealCallback,
};
// Re-exported so importers of the CLI arg-contract validators from runner.js
// keep working (notably bin/cli.mjs); sprint-args.mjs is the single source of
// truth for their implementation (apra-fleet-3swo.3.3).
export { validateIssueId, validateBranchName, validateBranchPair, validateArgs, validateGoal, validateMaxCycles, validateBudget, validateDispatchTimeoutS, validateSprintName };
// Re-exported so importers of the five previously-exported prompt builders
// from runner.js keep working; prompts.mjs is the single source of truth for
// their implementation (apra-fleet-3swo.3.4). buildPlanReviewerPrompt and
// buildStreakAssignmentPrompt were module-private before the move and are
// imported (not re-exported) purely for this file's own in-runner call sites.
export { buildPlannerPrompt, buildDoerPrompt, buildReviewerPrompt, buildFinalVerdictPrompt, buildHarvesterPrompt };
// Re-exported so importers of the worklist tier policy, effort-budget packing
// and streak-assignment helpers from runner.js keep working; worklists.mjs is
// the single source of truth for their implementation (apra-fleet-3swo.3.5).
// selectStreaks was module-private before the move and is imported (not
// re-exported) purely for this file's own in-runner call sites.
export {
    groupStreaksFromLaneMetadata, SIZE_POINTS, MODEL_WEIGHT, DEFAULT_EFFORT_THRESHOLD,
    computeLaneEffort, streakRequiredTier, streakMinPriority, streakEffortPoints, beadBlocksDependencyIds,
    resolveWorklistTierPolicy, hasContextHeadroomForResume, assignDoerWorklists,
};
// Re-exported so importers of the typed sprint-abort predicate, the
// abort-path PR publish helper and the newTask validation/persistence
// helpers from runner.js keep working; abort.mjs is the single source of
// truth for their implementation (apra-fleet-3swo.3.6).
export {
    isTypedAbortError, finalizeAbort, persistNewTaskBestEffort, validateNewTask,
    appendRejectedFindingToParentNotes, sanitizeNewTaskTitle, sanitizeNewTaskDescription,
};
// Re-exported so importers of the pure Ensure Sprint Branch decision helper
// from runner.js keep working; branch-ensure.mjs is the single source of
// truth for its implementation (apra-fleet-3swo.3.6).
export { decideEnsureBranchAction };
// Re-exported so importers of the dolt-push-mutex/child-id-allocator clients
// and the member-reservation-ledger client from runner.js keep working;
// coordination.mjs is the single source of truth for their implementation
// (apra-fleet-3swo.4.3).
export {
    createHttpDoltPushMutexClient, createHttpChildIdAllocatorClient,
    createMcpDoltPushMutexClient, createMcpChildIdAllocatorClient,
    createMemberReservationClient,
};
// Re-exported so importers of the KB work helpers (kb_query,
// kb_capture/kb_promote vetting+forwarding, the bible commit) from runner.js keep
// working; kb.mjs is the single source of truth for their implementation
// (apra-fleet-3swo.4.4).
export {
    KB_MAX_KNOWLEDGE_ENTRIES, KB_PROMOTER_ROLES, KB_MIN_PROMOTE_REASON,
    KB_CAPTURE_TYPES, KB_MAX_PROMOTION_CANDIDATES, vetKbWork, createKbWorkClient,
};
// Re-exported so importers of the KB priming client and the prompt-
// construction helpers (kbKnowledgeBlock, kbPromotionBlock, kbDemotionBlock,
// kbQueryTerms, KB_SELF_INJECTING_ROLES) from runner.js keep working; kb.mjs
// is the single source of truth for their implementation (apra-fleet-3swo.6.11).
export {
    createKbPrimingClient, KB_SELF_INJECTING_ROLES, KB_BLOCK_ROLES, kbQueryTerms,
    kbKnowledgeBlock, kbPromotionBlock, kbDemotionBlock,
};
// member-call.mjs is the single owner of memberCall/listTools (a MEMBER-scoped
// tool call: local in-process session, or remote/relay via send_files +
// execute_command of `apra-fleet call`). Re-exported on the runner facade.
export { createMemberCall, buildRemoteCallCommand, MemberCallError, MEMBER_CALL_ARGS_DIR };
// Re-exported so importers of the verify-set classifier from runner.js keep
// working; beads-scope.mjs is the single source of truth for its
// implementation, and for the BFS scope-discovery rule it now shares with
// bdListScoped (apra-fleet-3swo.4.6). buildBeadGraph/discoverScope/
// isBeadsMutatingCommand were module-private to the pre-move region and stay
// reachable only from beads-scope.mjs.
export { classifyVerifySet };
// Re-exported so importers of the bd-output parser and goal-priority helpers
// from runner.js keep working; beads-scope.mjs is the single source of truth
// for their implementation (apra-fleet-3swo.6.13).
export { parseBdJson, goalPriorityMax, partitionByGoalMembership };
// Re-exported so importers of the reviewer verdict-contract predicate from
// runner.js keep working; beads-transitions.mjs is the single source of truth
// for it and for the reopen/replan transitions it gates
// (apra-fleet-3swo.4.7).
export { isReviewerContractViolation };
// Re-exported so importers of the git-topology helpers from runner.js keep
// working (bin/cli.mjs takes checkMemberTopology and commandResultToSoftGit
// from here, and abort.mjs takes runGitStep); git-topology.mjs is the single
// source of truth for their implementation (apra-fleet-3swo.6.3). Every
// symbol this region exported before the move is listed here, under its
// original name. resolveGitProviderForClassification is deliberately absent:
// it was module-private to the pre-move region and stays reachable only from
// git-topology.mjs.
export { checkMemberTopology, classifyGitFailure, runGitStep, commandResultToSoftGit };
// Re-exported so importers of the per-member sync brackets from runner.js keep
// working (git-sync.mjs takes syncMemberBefore/syncMemberAfter/
// syncMemberAfterOrdered through injection, abort.mjs and the resume path take
// resyncReacquiredMember, and several unit suites import them straight from
// here); member-sync.mjs is the single source of truth for their
// implementation (apra-fleet-3swo.6.10). Every symbol that region exported
// before the move is listed here, under its original name.
export { syncMemberBefore, syncMemberAfter, syncMemberAfterOrdered, resyncReacquiredMember };
// apra-fleet-ta3.3: the missing-remote-ref predicate factored out of
// syncMemberBefore/syncMemberAfter's inline regexes, re-exported for the
// same reason as its siblings just above -- unit suites (test/git-sync-
// brackets.test.mjs and its sibling test bead, apra-fleet-ta3.4) import it
// straight from runner.js like every other member-sync.mjs symbol.
export { isMissingRemoteRefError };
// Re-exported so importers of the member-provisioning helpers from runner.js
// keep working; member-provisioning.mjs is the single source of truth for
// their implementation (apra-fleet-3swo.6.12). Every symbol that region
// exported before the move is listed here, under its original name.
// resolveSettleShell is deliberately absent from this line: it did not move
// and keeps its own `export async function resolveSettleShell` declaration
// above.
export {
    createMemberSessionGuard, createUnattendedAutoProvisioner,
    createDeployPermissionsProvisioner, stageCommandBodyMemberSide,
};
// Re-exported so importers of the child-bead allocation and batched-claim
// helpers from runner.js keep working; beads-children.mjs is the single
// source of truth for their implementation (apra-fleet-3swo.6.13). Every
// symbol that region exported before the move is listed here, under its
// original name.
export {
    computeChildFloor, createChildBeadWithAllocatedId,
    verifyDoerStreakClosed, claimBeadsBatched,
};
// Re-exported so importers of the verdict/newTask text helpers from runner.js
// keep working; newtask-text.mjs is the single source of truth for their
// implementation (apra-fleet-3swo.6.14). Every symbol that region exported
// before the move is listed here, under its original name.
export {
    extractContestedBeadIds, SAFE_TEXT_RE, normalizeTierToken,
    trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
    reconcilePendingRejectedNewTasks, buildRejectedNewTaskResurfaceLines,
};
// Re-exported so importers of the PR-body and cost-report text helpers from
// runner.js keep working; sprint-report.mjs is the single source of truth for
// their implementation (apra-fleet-3swo.6.14). buildAnalysisText was
// module-private before the move and is imported (not re-exported) purely for
// this file's own Harvest-phase call site.
export { sanitizePrText, buildCostAnalysis, computeBranchSlug };
// Re-exported so importers of the round-resume session registry from
// runner.js keep working; round-session.mjs is the single source of truth for
// their implementation (apra-fleet-3swo.6.15).
export { DEFAULT_CONTEXT_CEILING, createRoundSessionRegistry };
// Re-exported so importers of the dispatch-outcome classification surface
// from runner.js keep working; dispatch-failure.mjs is the single source of
// truth for their implementation (apra-fleet-3swo.6.15).
export { isTerminalSprintFailure, isNoMutationDispatchFailure, withDispatchWatchdog };
// Re-exported so importers of the fatal-diagnostics guard and the terminal-
// state Dolt-conflict classification helpers from runner.js keep working;
// fatal-diagnostics.mjs is the single source of truth for their
// implementation (apra-fleet-3swo.6.16).
export {
    installFatalDiagnosticsGuard, findDoltDivergedCause, resolveTerminalReason, captureDoltConflictDump,
};

// Pure clamp for the per-run dispatch INACTIVITY budget (apra-fleet-25yl.8):
// a run's inactivity timer is never allowed to exceed 1800s even if the run's
// own total budget (dispatch_timeout_s) is larger. Extracted so tests can
// exercise the exact production clamp instead of recomputing it themselves --
// a test that recomputes Math.min(1800, x) inline cannot fail if this clamp
// is ever removed from main().
function resolveDispatchInactivityTimeoutS(dispatchTimeoutS) {
    return Math.min(1800, dispatchTimeoutS);
}
export { resolveDispatchInactivityTimeoutS };

// The members the sprint-branch ensure (and every per-cycle re-ensure) runs
// on: every member of a dispatched git-touching role, plus every selected
// kb_maintainer -- it G-pulls, bible-commits and G-pushes the sprint branch
// even when it holds no dispatched role (selection prefers such a member).
// De-duplicated, roles first. A selector without maintainers() (an injected
// stub) or a repository with no selected maintainer contributes nothing.
// Exported so tests drive the production list, not a re-derivation of it.
// backlogMembers (the backlog role, roleMap.backlog -- formerly the
// orchestrator alias, see backlog-role.mjs): such a member is never added
// through the maintainer path (defence in depth); a dispatch role still
// includes it.
function computeBranchEnsureMembers(getMembersForRole, kbMaintainers, backlogMembers) {
    const backlogSet = new Set(backlogMembers || []);
    const maintainerMembers = [];
    if (kbMaintainers && typeof kbMaintainers.maintainers === 'function') {
        for (const sel of kbMaintainers.maintainers().values()) {
            if (sel && typeof sel.member === 'string' && sel.member && !backlogSet.has(sel.member)) maintainerMembers.push(sel.member);
        }
    }
    return [...new Set([
        ...getMembersForRole(ROLE_DOER),
        ...getMembersForRole(ROLE_REVIEWER),
        ...getMembersForRole('planner'),
        ...getMembersForRole('plan-reviewer'),
        ...getMembersForRole('deployer'),
        ...getMembersForRole('integ-test-runner'),
        ...getMembersForRole('regression-test-runner'),
        ...getMembersForRole('harvester'),
        ...maintainerMembers,
    ])];
}
export { computeBranchEnsureMembers };

// Factory for kbWork.demotionCandidates({ scope: 'sprint' })'s
// sprintChangedFiles callback -- the CUMULATIVE sprint changed-file set, which
// is the FINAL review's scope.
//
// Final review judges the WHOLE sprint diff in one pass, and it is the only
// review offered demotion candidates, so their changed-file scope is the
// cumulative range.
//
// WHY IT IS NOT kbInjection's `diffFiles` either. That one computes the same
// cumulative range but is wired for the reviewer/harvester KB-injection HINT
// context and is deliberately left untouched; it also does no fetch/merge
// first. This pulls before diffing -- a pre-merge tree has not absorbed the
// sprint's latest commits -- and is STATELESS, because a cumulative range has
// nothing to carry between calls.
//
// @param {{
//   command: (cmd: string, opts: { member_name: string, silent?: boolean, failSoft?: boolean }) => Promise<{ ok: boolean, output?: string }>,
//   pullGitBefore: (memberName: string) => Promise<any>,
//   baseBranch: string,
//   branch: string,
//   log?: Function,
// }} opts
// @returns {(memberName: string) => Promise<string[]>}
function createSprintChangedFiles({ command, pullGitBefore, baseBranch, branch, log = () => {} }) {
    return async function sprintChangedFiles(memberName) {
        try {
            await pullGitBefore(memberName);
        } catch (err) {
            log(`[kb-work] could not fetch/fast-forward-merge '${memberName}' before computing the sprint's cumulative changed files (non-fatal): ${err && err.message ? err.message : String(err)}`);
            return [];
        }
        const diffCmd = `git diff --name-only origin/${baseBranch}...${branch}`;
        const diffRes = await command(diffCmd, { member_name: memberName, silent: true, failSoft: true });
        if (!diffRes || !diffRes.ok) {
            log(`[kb-work] WARN: '${diffCmd}' failed on '${memberName}' -- no changed files for the final review's demotion candidates${failedCommandDetail(diffRes)}`);
            return [];
        }
        return String(diffRes.output || '').split('\n').map((l) => l.trim()).filter(Boolean);
    };
}
export { createSprintChangedFiles };

// Every member-bound git command with a `<ref>:<path>` argument goes through
// here: Git Bash (MSYS) would rewrite `origin/main:.fleet/x.json` into
// `origin\main;.fleet\x.json`, so the member's SE builder decides
// (gitRefPathCommand). No resolver (unit-test seam): the bare command.
async function gitRefPathCmd(memberShell, memberName, gitCommand) {
    if (typeof memberShell !== 'function') return gitCommand;
    return (await memberShell(memberName)).gitRefPathCommand(gitCommand);
}

// The member record ({id, name, type}) a member-init record resolved, or null.
function memberInitRecord(records, name) {
    const r = Array.isArray(records) ? records.find((x) => x && x.member === name) : null;
    return r && typeof r.memberId === 'string' && r.memberId ? { id: r.memberId, name, type: r.type || undefined } : null;
}

// Factory for kbWork.demotionCandidates()'s branchWithdrawals callback: the
// entries an EARLIER final review on this sprint branch withdrew, so a
// relaunched sprint's final review can hold (restore) one. A withdrawal is a
// tombstone {id, reason: "withdrawn", note, evidence_files} in the committed
// bible's `demotions` array; the entry itself has left `entries`, so the
// checkout bible view no longer offers it. "This branch added it" means the
// sprint branch's bible (HEAD) carries the tombstone and the base branch's
// does not -- a tombstone merged from the base is history, not this branch's
// to restore. The candidate row is the base bible's entry when it has one,
// else one built from the tombstone.
//
// Both reads are plain `git show <ref>:<bible>` on the maintainer (whose
// checkout the candidate read has just fetched and fast-forwarded). No bible
// on the branch, an unreadable one, or no withdrawn tombstone: nothing.
// A base without a bible (or an unreadable one) counts as no tombstones.
//
// `.read(memberName)` on the returned function is the same read for the
// demotion offer and the PR body's "KB changes on merge" section, which must
// tell "nothing carried" from "could not read": it answers
// { ok, rows, error }. When the HEAD read fails or is unparseable, `git ls-tree --name-only HEAD -- <bible>` with
// empty output means the branch has no bible (nothing carried); anything
// else is ok:false.
//
// @param {{
//   command: (cmd: string, opts: { member_name: string, silent?: boolean, failSoft?: boolean }) => Promise<{ ok: boolean, output?: string }>,
//   baseBranch: string,
//   bibleFile?: string,
//   log?: Function,
//   memberShell?: (memberName: string) => Promise<{ gitRefPathCommand: (cmd: string) => string }>,
// }} opts
// @returns {(memberName: string) => Promise<object[]>}
function createBranchWithdrawnEntries({ command, baseBranch, bibleFile = '.fleet/kb-canonical.json', log = () => {}, memberShell }) {
    const parseDoc = (res) => {
        if (!res || !res.ok) return null;
        try {
            const doc = JSON.parse(String(res.output || ''));
            return (doc && typeof doc === 'object' && !Array.isArray(doc)) ? doc : null;
        } catch {
            return null;
        }
    };
    const withdrawnOf = (doc) => (doc && Array.isArray(doc.demotions) ? doc.demotions : [])
        .filter((t) => t && typeof t.id === 'string' && t.id && t.reason === 'withdrawn');
    // One maintainer's rows: { ok, rows, error }. `strict` tells a failed
    // HEAD read from a branch with no bible (see .read below).
    async function readCarried(memberName, strict) {
        const headCmd = await gitRefPathCmd(memberShell, memberName, `git show HEAD:${bibleFile}`);
        const headRes = await command(headCmd, { member_name: memberName, silent: true, failSoft: true });
        const head = parseDoc(headRes);
        if (!head && strict) {
            const lsCmd = `git ls-tree --name-only HEAD -- ${bibleFile}`;
            const ls = await command(lsCmd, { member_name: memberName, silent: true, failSoft: true });
            if (ls && ls.ok && String(ls.output || '').trim() === '') return { ok: true, rows: [] };
            const why = (headRes && headRes.ok) ? 'not a readable bible' : `failed${failedCommandDetail(headRes)}`;
            return { ok: false, rows: [], error: `'${headCmd}' on '${memberName}': ${why}` };
        }
        const tombstones = withdrawnOf(head);
        if (tombstones.length === 0) return { ok: true, rows: [] };
        const baseCmd = await gitRefPathCmd(memberShell, memberName, `git show origin/${baseBranch}:${bibleFile}`);
        const baseRes = await command(baseCmd, { member_name: memberName, silent: true, failSoft: true });
        const base = parseDoc(baseRes);
        if (!base) log(`[kb-work] no readable bible from '${baseCmd}' on '${memberName}' -- every withdrawn tombstone on the sprint branch counts as this branch's own`);
        const baseTombstones = new Set(withdrawnOf(base).map((t) => t.id));
        const baseEntries = new Map((base && Array.isArray(base.entries) ? base.entries : [])
            .filter((e) => e && typeof e.id === 'string').map((e) => [e.id, e]));
        const out = [];
        for (const t of tombstones) {
            if (baseTombstones.has(t.id)) continue;
            const e = baseEntries.get(t.id);
            out.push({
                id: t.id,
                type: (e && typeof e.type === 'string') ? e.type : 'knowledge',
                confidence: 'CONFIRMED',
                title: (e && typeof e.title === 'string') ? e.title : `withdrawn entry ${t.id}`,
                summary: (e && typeof e.summary === 'string') ? e.summary : (typeof t.note === 'string' ? t.note : ''),
                source_files: (e && Array.isArray(e.source_files)) ? e.source_files
                    : (Array.isArray(t.evidence_files) ? t.evidence_files : []),
                // For the PR body (.read only): the base entry's own title
                // ('' without one) and the tombstone's note.
                ...(strict ? {
                    base_title: (e && typeof e.title === 'string') ? e.title : '',
                    tombstone_note: typeof t.note === 'string' ? t.note : '',
                } : {}),
            });
        }
        return { ok: true, rows: out };
    }
    const branchWithdrawnEntries = async (memberName) => (await readCarried(memberName, false)).rows;
    branchWithdrawnEntries.read = (memberName) => readCarried(memberName, true);
    return branchWithdrawnEntries;
}
export { createBranchWithdrawnEntries };

// Factory for kbWork's baseBibleIds callback: the entry ids the bible carries
// at a commit (a plain `git show <commit>:<bible>` on the maintainer). A
// missing bible is an empty set; an unreadable one is null.
function createBaseBibleIds({ command, bibleFile = '.fleet/kb-canonical.json', memberShell }) {
    return async (memberName, baseCommit) => {
        if (typeof baseCommit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(baseCommit)) return null;
        const ls = await command(`git ls-tree --name-only ${baseCommit} -- ${bibleFile}`, { member_name: memberName, silent: true, failSoft: true });
        if (!ls || !ls.ok) return null;
        if (String(ls.output || '').trim() === '') return new Set();
        const res = await command(await gitRefPathCmd(memberShell, memberName, `git show ${baseCommit}:${bibleFile}`), { member_name: memberName, silent: true, failSoft: true });
        if (!res || !res.ok) return null;
        try {
            const doc = JSON.parse(String(res.output || ''));
            return new Set((doc && Array.isArray(doc.entries) ? doc.entries : []).filter((e) => e && typeof e.id === 'string').map((e) => e.id));
        } catch {
            return null;
        }
    };
}
export { createBaseBibleIds };

// Factory for kbWork's bibleEntriesById callback: the entries the sprint
// branch's committed bible (`git show HEAD:<bible>` on the maintainer, which
// the candidate read has just fast-forwarded) carries for the given ids, as
// candidate rows. A bible entry is CONFIRMED by definition. No bible on the
// branch: no rows; an unreadable one: ok:false.
function createBibleEntriesById({ command, bibleFile = '.fleet/kb-canonical.json', memberShell }) {
    return async (memberName, ids) => {
        const want = new Set(Array.isArray(ids) ? ids : []);
        const cmd = await gitRefPathCmd(memberShell, memberName, `git show HEAD:${bibleFile}`);
        const res = await command(cmd, { member_name: memberName, silent: true, failSoft: true });
        if (!res || !res.ok) {
            const ls = await command(`git ls-tree --name-only HEAD -- ${bibleFile}`, { member_name: memberName, silent: true, failSoft: true });
            if (ls && ls.ok && String(ls.output || '').trim() === '') return { ok: true, rows: [] };
            return { ok: false, rows: [], error: `'${cmd}' on '${memberName}' failed${failedCommandDetail(res)}` };
        }
        let doc;
        try {
            doc = JSON.parse(String(res.output || ''));
        } catch {
            return { ok: false, rows: [], error: `'${cmd}' on '${memberName}': not a readable bible` };
        }
        const rows = (doc && Array.isArray(doc.entries) ? doc.entries : [])
            .filter((e) => e && typeof e.id === 'string' && want.has(e.id))
            .map((e) => ({ ...e, confidence: typeof e.confidence === 'string' ? e.confidence : 'CONFIRMED' }));
        return { ok: true, rows };
    };
}
export { createBibleEntriesById };

// The PR body's "KB changes on merge" report at publish and at abort:
// kbWork.kbChangesOnMerge() (this run's verdicts plus the withdrawn tombstones
// the branch carries), else kbChangesReport() for a kbWork without it. A throw
// still yields a report that says the branch could not be read -- never a
// silently missing section.
async function kbChangesForPrBody(kbWork, log = () => {}) {
    if (!kbWork) return null;
    if (typeof kbWork.kbChangesOnMerge === 'function') {
        try {
            return await kbWork.kbChangesOnMerge();
        } catch (err) {
            log(`[kb-work] WARN: the KB changes report for the PR body failed (${err && err.message ? err.message : String(err)}) -- the section says the branch tombstones could not be read`);
            const base = typeof kbWork.kbChangesReport === 'function' ? kbWork.kbChangesReport() : null;
            return { withdrawn: [], notRecorded: [], noVerdict: [], kept: 0, restored: 0, refused: [], notPushed: [], ...(base || {}),
                unreadable: [{ repo: '', member: '', error: err && err.message ? err.message : String(err) }] };
        }
    }
    return typeof kbWork.kbChangesReport === 'function' ? kbWork.kbChangesReport() : null;
}
export { kbChangesForPrBody };

// Factory for kbWork.promotionCandidates()'s D6 in-sprint ping-pong guard:
// the CURRENT sha256 of a bounded set of files, read on a member's own
// checkout. kb.mjs has no shell/fs access of its own (every kb_* call there
// goes through memberCall, never a shell) and this is the one disk fact no
// kb_* tool answers -- demoted_basis_hashes (surfaced on an INFERRED entry's
// kb_query row once it has ever been demoted) is a snapshot taken AT DEMOTE
// TIME, not a live one, so telling "basis unchanged" from "basis moved on"
// needs a fresh read of the SAME files right now.
//
// MUST hash the SAME way SqliteProvider's demoteBasisHashes does -- plain
// sha256 of the raw bytes, never `git hash-object` (which normalizes line
// endings and therefore would not reliably equal a plain sha256 of the same
// content) -- or the two sides of kb.mjs's comparison would silently never
// match. Run through a disposable `node -e` script rather than a shell
// pipeline. The file list is KB-supplied text, so it is NEVER interpolated
// into the command string: it travels as one base64 argv token (alphabet
// A-Za-z0-9+/=, inert in POSIX shells, PowerShell and cmd.exe) and the fixed
// script, which carries no `$`, backticks or double quotes, decodes it --
// the same recipe as stageCommandBodyMemberSide in member-provisioning.mjs.
// A JSON.stringify'd list inside a double-quoted shell string is NOT safe:
// POSIX shells still expand `$(...)` and backticks inside double quotes.
//
// A missing or unreadable file is simply absent from the result (never a
// fabricated hash); a failed command, or output that is not the JSON object
// this script prints, degrades to {} with a WARN naming the member -- the caller's "never falsely
// suppress" rule then leaves every candidate offered, exactly as it does for
// an unparseable demoted_basis_hashes snapshot.
//
// @param {{
//   command: (cmd: string, opts: { member_name: string, silent?: boolean, failSoft?: boolean }) => Promise<{ ok: boolean, output?: string }>,
//   log?: Function,
// }} opts
// @returns {(memberName: string, files: string[]) => Promise<Record<string, string>>}
const CURRENT_FILE_HASHES_SCRIPT =
    "const fs=require('fs'),crypto=require('crypto');" +
    "const files=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));" +
    "const out={};" +
    "for (const f of files) { try { out[f]=crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch (e) {} }" +
    "process.stdout.write(JSON.stringify(out));";
// How a WARN line names the hashing command: the full string carries the whole
// script plus a base64 file list, which would bury the message.
const CURRENT_FILE_HASHES_LABEL = 'node -e <current-file-hashes script> <base64 file list>';
const FAILED_OUTPUT_MAX_CHARS = 300;

// ": <the command's output, capped at FAILED_OUTPUT_MAX_CHARS>", or "" when it
// printed nothing -- the reason a WARN line quotes for a failed member command.
function failedCommandDetail(res) {
    const out = res && typeof res.output === 'string' ? res.output.trim() : '';
    if (!out) return '';
    return `: ${out.length > FAILED_OUTPUT_MAX_CHARS ? `${out.slice(0, FAILED_OUTPUT_MAX_CHARS)}...` : out}`;
}

function createCurrentFileHashes({ command, log = () => {} }) {
    return async function currentFileHashes(memberName, files) {
        const list = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f.length > 0) : [];
        if (list.length === 0) return {};
        const filesB64 = Buffer.from(JSON.stringify(list), 'utf-8').toString('base64');
        let res;
        try {
            res = await command(`node -e "${CURRENT_FILE_HASHES_SCRIPT}" "${filesB64}"`, { member_name: memberName, silent: true, failSoft: true });
        } catch (err) {
            log(`[kb-work] could not re-hash ${list.length} file(s) on '${memberName}' for the in-sprint ping-pong guard (non-fatal): ${err && err.message ? err.message : String(err)}`);
            return {};
        }
        // A member without a working `node` lands here on every call, which
        // disables the guard -- so say so, every time.
        if (!res || !res.ok) {
            log(`[kb-work] WARN: '${CURRENT_FILE_HASHES_LABEL}' failed on '${memberName}' -- the in-sprint ping-pong guard has no current hashes for ${list.length} file(s) and suppresses nothing${failedCommandDetail(res)}`);
            return {};
        }
        let parsed;
        try {
            parsed = JSON.parse(String(res.output || '{}'));
        } catch (err) {
            log(`[kb-work] WARN: '${CURRENT_FILE_HASHES_LABEL}' on '${memberName}' printed output that is not JSON (${err.message}) -- the in-sprint ping-pong guard has no current hashes for ${list.length} file(s) and suppresses nothing${failedCommandDetail(res)}`);
            return {};
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            log(`[kb-work] WARN: '${CURRENT_FILE_HASHES_LABEL}' on '${memberName}' printed JSON that is not a file -> hash object -- the in-sprint ping-pong guard suppresses nothing${failedCommandDetail(res)}`);
            return {};
        }
        return parsed;
    };
}
export { createCurrentFileHashes };

// ---------------------------------------------------------------------------
// Canonical role-name constants for the Develop/Review loop
// ---------------------------------------------------------------------------
//
// Role names must come from `contracts.ROLES` (the single canonical, lowercase
// role enum) rather than string literals: roleConst() throws at module-load
// time if a name is not a member of that enum, so a rename or casing/typo
// mismatch cannot silently collapse a role's member pool at runtime.
function roleConst(name) {
    if (!ROLES.includes(name)) {
        throw new Error(`[Role Contract] '${name}' is not a member of contracts.ROLES: ${ROLES.join(', ')}`);
    }
    return name;
}
const ROLE_DOER = roleConst('doer');
const ROLE_REVIEWER = roleConst('reviewer');

// ---------------------------------------------------------------------------
// 'backlog' pseudo-role
// ---------------------------------------------------------------------------
//
// 'backlog' (formerly 'orchestrator', see backlog-role.mjs) is deliberately NOT a member of `contracts.ROLES` and must
// never be added to it: that enum is vendored (it mirrors the `name:`
// frontmatter of packages/apra-fleet-se/apra-pm/agents/*.md 1:1) and this repo
// must not diverge from it. 'orchestrator' has no agent definition, no
// input/output schema, and is never passed to `agent()` -- it is never
// dispatched as a fleet agent at all. It is an APPLICATION-LEVEL pseudo-role:
// a `roleMap` key pinning which physical fleet member the orchestrating
// PROCESS ITSELF (this file, issuing `bd`/`git` commands directly) acts as.
// Being non-vendored, it must not be passed through `roleConst()`/`ROLES`
// membership checks (that would throw), and must never be used as a key into
// a `bd show`-derived model-metadata lookup or any vendored schema table.
// Always reference it via this constant (the canonical lowercase form) rather
// than a literal, so a roleMap author's lowercase key is always honored.

// ---------------------------------------------------------------------------
// Fixed-role tier defaults
// ---------------------------------------------------------------------------
//
// Doer dispatches price themselves off the PER-BEAD model tier the planner
// records in beads metadata (see the streak model resolution near the
// Develop/Review loop below). The other roles this runner dispatches each run
// once per cycle/run and have no bead of their own to read a tier from, so
// they use a FIXED tier chosen for the nature of the work. Passing no `model`
// is not an option: FleetWorkflow would fall back to a 'default' bucket that
// matches no entry in pricing.mjs and is therefore never priced.
//   planner            -> 'premium'  (drafts/redrafts the whole task DAG; highest-stakes single dispatch of a cycle)
//   plan-reviewer      -> 'premium'  (adversarial DAG review; vendor contract treats reviewer-class work as premium-tier)
//   reviewer           -> 'premium'  (both per-round AND final review; vendor contract: "always use model: premium")
//   deployer           -> 'standard' (mostly mechanical: follow deploy.md)
//   integ-test-runner  -> 'standard' (mostly mechanical: follow integ-test-playbook.md)
//   regression-test-runner -> 'standard' (mostly mechanical: follow regression-test-playbook.md)
//   harvester          -> 'standard' (docs synthesis, not code-critical)
//   streakAssignment   -> 'cheap'    (this runner's own "group these ready bead ids" call: a small,
//                                     fully-specified classification task; it borrows the planner
//                                     MEMBER for routing convenience, not the planner tier)
// These tier keywords ('cheap' | 'standard' | 'premium') are resolved to a
// concrete model PER MEMBER, server-side, by execute-prompt.ts's
// resolveModelForTier() (via each member's registered model_tiers). That is
// what makes a mixed-provider fleet work: a fixed 'premium' dispatch resolves
// to whatever each target member's own premium tier is configured to, instead
// of a provider-specific model literal being passed verbatim to a member where
// it means nothing. Real per-member cost lookup (rather than a tier-band
// estimate) is available via the get_member_model_pricing MCP tool; see
// pricing.mjs.
// The table itself now lives in ./tier-policy.mjs: the quality preset is the
// policy that reproduces exactly the tiers listed above, so the runner derives
// its fixed-role table from it (no runtime change). Exported for the test
// harness, which pins dispatches against this resolved value.
const FIXED_ROLE_TIER = fixedRoleTierTable(resolveTierPolicy('quality'));
export { FIXED_ROLE_TIER };

export const meta = { name: 'fleet-sprint-runner' };

// apra-fleet-3swo.6.13: parseBdJson, goalPriorityMax and
// partitionByGoalMembership moved verbatim to ./beads-scope.mjs, alongside
// this module's other bd-output consumers (buildBeadGraph, discoverScope,
// classifyVerifySet, createBeadsScope). Imported back and re-exported below
// (facade region) so no importer of runner.js is edited by the move.

// Every status that means "not yet done" for exit-condition purposes --
// deliberately NOT `--ready`, which only reflects "dispatchable right now" and
// silently excludes blocked and orphaned in_progress beads, so an empty
// `--ready` list must never be read as "the sprint is done".
//
// 'deferred' IS listed here and MUST stay listed: this constant is the `bd
// list --status=` QUERY, and the deferred beads have to be fetched before
// anything can decide what to do with them -- including naming them in the
// exit/summary text (apra-fleet-rp7a.1).
//
// What changed in apra-fleet-rp7a.1 is what the COMPLETION/STALL consumers do
// with a deferred bead once it comes back: they drop it from the open-at-goal
// set via partitionDeferredBeads() (beads-scope.mjs), because a deferred bead
// is never offered by `bd --ready` and so can never be dispatched, which made
// the completion check unsatisfiable and pinned the stall detector's
// high-water mark. 'blocked' and 'in_progress' are NOT affected -- they still
// count as open, which is the whole point of not using `--ready` here. Any
// consumer that needs the literal "not closed" set (the stale-in_progress
// reclaim reads below, pre-sprint validation) keeps using this list as-is.
// The value is quoted, not a bare comma list: on Windows commands dispatch via
// `spawn(command, { shell: 'powershell.exe' })`, and PowerShell's parser treats
// an unquoted comma-separated value as an array literal, re-stringifying it
// space-joined ($OFS) so `bd` receives an invalid status. The quotes MUST be
// double, not single: the same string also reaches `bd` through
// `child_process.exec()` under cmd.exe, which has no single-quote quoting and
// would pass them literally into argv. Double quotes are stripped as real
// quoting by PowerShell and cmd.exe alike, and are a harmless no-op under POSIX
// shells.
const NOT_DONE_STATUS_LIST = ['open', 'in_progress', 'blocked', 'deferred'];
const NOT_DONE_STATUSES = `"${NOT_DONE_STATUS_LIST.join(',')}"`;
// The same statuses as a Set, for filtering already-fetched bead records.
const NOT_DONE_STATUS_SET = new Set(NOT_DONE_STATUS_LIST);

// ---------------------------------------------------------------------------
// Git sync brackets: G-pull / G-push -- MOVED to ./member-sync.mjs
// ---------------------------------------------------------------------------
//
// apra-fleet-3swo.6.10: syncMemberBefore, syncMemberAfter,
// syncMemberAfterOrdered and the resume path's resyncReacquiredMember moved
// verbatim to ./member-sync.mjs, together with the single-writer-token-passing
// stance that governs them. All four are re-exported by the facade region
// above, so nothing that imported them from runner.js had to change. Do NOT
// re-inline a bracket here: add it to member-sync.mjs, which is registered in
// guarded-modules.mjs and is therefore the file unbracketed-push-guard.mjs
// resolves syncMemberAfterOrdered's sanctioned-wrapper range inside.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Dolt sync brackets: D-pull / D-push -- MOVED to ./dolt-sync.mjs
// ---------------------------------------------------------------------------
//
// apra-fleet-417.2.1: every `bd dolt pull` / `bd dolt push` spawn, its failure
// classification, its retry/auth self-heal, its sync.remote gating and its
// conflict handling now live in ONE module -- ./dolt-sync.mjs -- which is the
// only permitted dolt command surface in fleet-sprint. Do NOT re-inline a
// `bd dolt ...` command here or anywhere else: add to DoltSync instead.
//
// runner.js calls the purpose-based entry points DoltSync.syncBefore() /
// DoltSync.syncAfter() / DoltSync.status() at every call site (apra-fleet-
// 417.2.2 migrated the last direct doltPullBefore()/doltPushAfter() callers).
// The lower-level primitives are re-exported below UNCHANGED so the existing
// unit suites (which import them directly from runner.js) keep working; they
// are IMPLEMENTATION DETAIL of the purpose-based API, not a second supported
// call surface for new code.
//
// apra-fleet-417.3.1 -- DEGRADED BY DEFAULT. DoltSync.syncBefore/syncAfter now
// return a structured outcome and do NOT throw on an unresolved sync failure;
// they log loudly, record the failure (DoltSync.getDegradedSyncRecords()) and
// let the sprint continue, because a beads-sync hiccup during concurrent
// multi-agent pushing is a NORMAL condition and must not fail an otherwise
// healthy sprint. Every call site below that must STILL hard-abort says so
// explicitly with `fatal: true`, and only these four classes do:
//   - the post-dispatch sync bracket (syncMemberAfterOrdered): a degraded
//     D-push there would advertise an unreachable close;
//   - the pre-dispatch D-pull: a degraded pull hands the agent a stale clone;
//   - the orchestrator's read-freshness D-pulls before streak verification,
//     cycle-evaluation counts and final-review counts: a stale read misreports
//     every remote member's work as unfinished;
//   - the pre-flight beads-health gate (`readinessGate: true`, the
//     apra-fleet-417.5 rename of `healthGate`, which implies fatal): its
//     entire purpose is to stop the run before anything mutates.
// The orchestrator's post-mutation D-pushes are deliberately NOT fatal: those
// beads writes are already committed in the orchestrator's local clone, so an
// unresolved push is a publication delay, not data loss, and the next D-push
// bracket is its queued retry.
export {
    extractDoltRemoteUrl,
    classifyDoltFailure,
    isMemberSyncRemoteConfigured,
    doltPullBefore,
    extractConflictingTables,
    preflightBeadsHealthGate,
    doltPushAfter,
} from './dolt-sync.mjs';

/**
 * Resolve a member's registered shell for a buildSettleCallback call site,
 * guarded on the presence of a callTool the same way the original
 * pre-dispatch wiring at runSprintCycle's dispatch bracket is (apra-
 * fleet-7dir.16) -- so a mock-sprint scenario with no MCP client wired keeps
 * its pre-shell-aware default ('', PowerShell dialect on Windows) instead of
 * throwing or hanging on a fleetApi call that has nothing to answer it.
 * Shared by every remaining buildSettleCallback call site so each one does
 * not have to re-implement the guard (apra-fleet-7dir.24).
 *
 * apra-fleet-3swo.6.1: this no longer builds a fleet client of its own. It
 * used to run `new ApraFleet({ callTool: args.callTool })` on EVERY call, at
 * seven call sites, several of them per dispatch. The client is now
 * sprint-scoped state (fleet-sprint/sprint-state.mjs), resolved once per
 * sprint:
 *   1. `sprintState` -- the object runSprintCycle creates once at sprint start
 *      and threads down. Every in-cycle call site passes it.
 *   2. `args.callTool` alone -- the fallback for the call sites reached from
 *      OUTSIDE runSprintCycle's closure (syncMemberAfterOrdered, called by
 *      git-sync.mjs's withGitSync teardown, which is handed `args` and no
 *      sprint state). sprintScopedFleetApi memoizes per callTool identity, so
 *      this path shares the sprint's single client rather than building one
 *      per call.
 *   3. neither -- the empty string, the pre-shell-aware default (see above).
 *
 * The resolved { os, shell } itself is deliberately NOT memoized here or in
 * sprint state: member-target.mjs owns that cache and does not cache its
 * degrade, so a transiently-unreachable member is re-resolved next call
 * (apra-fleet-ot2z.13). See sprint-state.mjs's header.
 *
 * @param {{ args?: { callTool?: Function }, member: string, log?: Function, sprintState?: object }} opts
 * @returns {Promise<string>}
 */
// apra-fleet-3swo.6.10: exported (it was module-private) so ./member-sync.mjs's
// syncMemberAfterOrdered can reach it. It stays HERE rather than moving with the
// bracket because test/sprint-state.test.mjs anchors it to runner.js by symbol
// and six of its seven call sites are this file's own settle brackets.
export async function resolveSettleShell({ args, member, log = () => {}, sprintState }) {
    if (sprintState) return sprintState.resolveSettleShell({ member, log });
    if (!(args && typeof args.callTool === 'function')) return '';
    return resolveSettleShellWith({
        fleetApi: sprintScopedFleetApi({ callTool: args.callTool, log }),
        member,
        log,
    });
}

// apra-fleet-3swo.6.13: computeChildFloor, createChildBeadWithAllocatedId,
// verifyDoerStreakClosed and claimBeadsBatched -- the child-bead allocation
// and batched-claim command surface -- moved verbatim to ./beads-children.mjs.
// Imported back and re-exported below (facade region) so no importer of
// runner.js is edited by the move. resolveSettleShell (above) did NOT move;
// beads-children.mjs imports it back from here, the same back-import pattern
// member-sync.mjs already uses.

// ---------------------------------------------------------------------------
// Plan phase prompt builder
// ---------------------------------------------------------------------------
//
// Builds a self-contained planner prompt per the vendored
// apra-pm/agents/planner.md contract: the planner has no memory of this
// conversation, so every fact it needs (which sprint root issue(s) are in
// scope, the goal priority, the requirements file content, and -- for a
// re-planning cycle -- explicit "gaps only" framing) must be spelled out in
// the prompt text rather than assumed.
//
// Model-tier convention: planner.md Step 3 is the authoritative source and
// makes beads *metadata* set at creation time (`bd create ... --metadata
// '{"model": "<tier>"}'`) the ONLY location the model tier is recorded --
// never `--notes` or a METADATA-section comment. Every consumer (the
// plan-reviewer, and the orchestrator that dispatches doers) reads it back
// from that same field, so this prompt's instruction MUST stay aligned with
// planner.md Step 3.
// classifyVerifySet lives in beads-scope.mjs (apra-fleet-3swo.4.6) so it and
// bdListScoped share ONE BFS scope-discovery implementation instead of the two
// independent copies they used to carry; it is re-exported from this file
// above.

// ---------------------------------------------------------------------------
// Develop/Review loop prompt builders + pure helpers
// ---------------------------------------------------------------------------

// DEFAULT_CONTEXT_CEILING and createRoundSessionRegistry live in
// round-session.mjs (apra-fleet-3swo.6.15) -- the round-resume session
// registry driving "round resume" across a cycle's approval loop; both are
// re-exported from this file above.

/**
 * Builds the self-contained reviewer dispatch prompt. The reviewer is
 * dispatched without resume and so has no memory of this run: the exact bead
 * ids just worked, their full `bd show` detail (acceptance criteria), the diff
 * range, and the sprint goal priority are all spelled out rather than assumed.
 *
 * CRITICAL: explicitly, redundantly forbids the reviewer from mutating
 * beads itself. agents/reviewer.md's own prose (Step 5, Rules) already
 * states this same prohibition -- prose and dispatch prompt agree today --
 * but the schema alone doesn't stop the reviewer from shelling out `bd`
 * commands on the member side regardless of what either document says, so
 * the prohibition is stated here too as defense in depth, not because of
 * any known prose/code divergence.
 * apra-fleet-s6d: `beadIds` may legitimately be EMPTY. The Cycle Evaluation
 * re-review asks a scope-wide question ("no goal-priority beads are open --
 * is the sprint actually done?"), so it has no bead ids to name. Rendering
 * the per-bead framing anyway produced the literal dangling sentence
 * "...for the following bead id(s): ." plus a SPRINT SCOPE block ordering the
 * reviewer to judge "ONLY against the named bead id(s) above" -- against an
 * empty set. The reviewer answered honestly (CHANGES_NEEDED with nothing to
 * reopen and nothing to create), which is exactly what
 * isReviewerContractViolation flags; the retry re-sent the identical
 * incoherent prompt, so the sprint aborted on ReviewerContractViolationError.
 * The empty case therefore gets its own coherent scope-wide framing.
 *
 * @param {{ beadIds: string[], acceptanceCriteriaJson: string, baseBranch: string, branch: string, goal?: string, kbCandidates?: object[] }} opts
 * @returns {string}
 */

// isReviewerContractViolation lives in beads-transitions.mjs
// (apra-fleet-3swo.4.7) alongside the reopen/replan transitions that consume
// the same verdict contract; it is re-exported from this file above.

// isTerminalSprintFailure, isNoMutationDispatchFailure and
// withDispatchWatchdog -- the dispatch-outcome classification surface -- live
// in dispatch-failure.mjs (apra-fleet-3swo.6.15), kept distinct from
// dispatch-role.mjs (the engine that PERFORMS a dispatch) because these three
// classify or bound the OUTCOME of one instead. All three are re-exported
// from this file above.

// WHY THIS FUNCTION IS STILL LARGE, AND WHY ITS PRELUDE WAS NOT SLICED
// (apra-fleet-3swo.6.17). Everything from this header down to the first
// `await run*Phase(...)` call -- the closure prelude -- is DELIBERATELY kept
// here as composition-root wiring, rather than extracted into a per-cycle
// context module. The decision, the measurements behind it, the two rejected
// options, and the concrete conditions that would REOPEN the question are
// recorded in docs/run-sprint-cycle-prelude-decision.md. That note also
// retires the epic's old "~700-line runner.js" aspiration: even extracting
// every named inner closure below leaves this file far above it, so size is
// now reported as an observation and the real gates are the two mechanical
// ones (no phase body lives here; the facade re-exports everything). Read
// that note before proposing an extraction of anything in the prelude.
async function runSprintCycle(context) {
    const { agent: agentRaw, command: rawCommand, parallel, log, phase: rawPhase, group, endGroup, publishState, args, budget, setPauseGuard } = context;
    // apra-fleet-hzeb.3/.4.2: the engine's script-facing cooperative pause/
    // resume primitives, used by the usage-limit controller below. Absent for
    // direct/legacy runSprintCycle() callers that never go through
    // WorkflowEngine.executeFile() (the same shape as setPauseGuard above); the
    // controller is only wired when BOTH are present, so those callers keep the
    // pre-feature behaviour (a usage-limit error falls through the retry ladder).
    const { requestPause, requestResume } = context;
    // The engine's run stop signal (absent for direct/legacy callers): lets
    // the decision wait see an operator stop while it holds the run parked
    // with nothing dispatched.
    const stopSignal = typeof context.stopSignal === 'function' ? context.stopSignal : undefined;

    // Validate BEFORE any agent()/command() dispatch: a rejected/malformed arg
    // must result in zero fleet dispatches. This must happen early so the
    // validated result is available to setup code that builds callbacks below.
    const validated = validateArgs(args);
    // The run holds its launch tier policy on the run context: a resume over
    // the same context reads the held policy, not the current default/args.
    const tierPolicy = holdTierPolicy(context, validated.tierPolicy);
    log(describeTierPolicy(tierPolicy, validated.tierOverrides));

    // (apra-fleet-p2to.4.1 / apra-fleet-3swo.4.1) Clean-state pause guard.
    // The openSyncBracketCount counter, its withOpenSyncBracket() wrapper and
    // this setPauseGuard registration all live in git-sync.mjs now, so this
    // file holds NO counter arithmetic and hand-rolls NO bracket of its own --
    // a sync or push site here cannot forget one. Created HERE, at the same
    // point in runSprintCycle() the counter was always declared, so the guard
    // is registered with the engine before any dispatch can happen. See
    // createSyncBrackets() in git-sync.mjs for the full rationale: why the
    // guard exists, why it costs nothing when no pause is pending, and why
    // `setPauseGuard` is optional (direct/legacy callers of runSprintCycle()
    // that never go through WorkflowEngine.executeFile() supply none).
    const syncBrackets = createSyncBrackets({ setPauseGuard });

    // The shared full-DB beads snapshot, the two choke points that keep it
    // correct, and the scope-discovery BFS all live in beads-scope.mjs now
    // (apra-fleet-3swo.4.6) -- see that module's header for the FULL snapshot
    // invalidation contract (invalidated at every phase boundary, at every
    // beads-mutating command through this wrapper, and explicitly after every
    // successful planner dispatch) and for the three read sites that
    // deliberately bypass the snapshot.
    //
    // Both wrappers are installed HERE, before any other statement in this
    // function uses either name, so every direct `command(...)`/`phase(...)`
    // call below -- and every helper (doltPullBefore, persistNewTaskBestEffort,
    // withGitSync, ...) that receives `command` via an options object built
    // from this closure variable -- transparently goes through the wrapped
    // version.
    const beadsScope = createBeadsScope({
        targetIssues: validated.targetIssues,
        assignee: validated.assignee,
        parseBdJson,
        // A getter, not a value: `backlogMember` is resolved from the
        // role->member mapping further down this function, but this client
        // has to exist BEFORE `command` does. No beads read can happen in
        // between, so the getter is always called on a resolved value.
        getBacklogMember: () => backlogMember,
        // The parent-link guard's ERROR lines (a vanished parent-child link
        // restored, or a restore that failed) go to the sprint log.
        log,
    });
    const { invalidateAllBeadsCache, fetchAllBeadsShared, bdListScoped, decomposedParentIds, readyLeafBeads } = beadsScope;
    const command = beadsScope.wrapCommand(rawCommand, {
        // DoltSync memoizes each member's `bd config get sync.remote` answer
        // for the process lifetime (it was being re-spawned 90-160 times per
        // sprint for a value that never changes mid-run). This is the
        // invalidation seam: the handful of commands that CAN rewire a
        // member's remote (`bd config set`, `bd dolt remote`, `bd init`,
        // `bd bootstrap`) drop that member's memo here, at the one wrapper
        // every orchestrator-side member command passes through.
        // Non-matching commands are a cheap regex test. This seam only sees
        // the ORCHESTRATOR's own commands; an agent's commands on the member
        // are covered by the agent() wrapper below
        // (DoltSync.noteMemberDispatchCompleted), which marks the member for
        // a lazy re-check rather than dropping anything.
        onCommand: (trimmed, opts) => {
            const memberName = opts && opts.member_name;
            if (memberName) DoltSync.noteMemberCommand(memberName, trimmed);
        },
    });
    const phase = beadsScope.wrapPhase(rawPhase);

    // The sprint identity (coordination.mjs sprintIdentity): the run id when
    // the launcher gave one, else the branch. It must equal the holder id the
    // launcher reserved members under (bin/cli.mjs), or every dispatch is
    // refused as coming from another sprint.
    const sprintMutexId = sprintIdentity({
        runId: (args && typeof args.run_id === 'string') ? args.run_id : null,
        branch: (args && args.branch) ? String(args.branch) : null,
    });

    // Every agent() dispatch carries sprint_id -- the same opaque sprint-identity
    // token members are reserved under (bin/cli.mjs) -- so the server can
    // serialize cross-sprint member access and recognize a dispatch as coming
    // from the reservation's OWNING sprint, even when it dispatches through a
    // shared fleet HTTP singleton with no per-sprint identity of its own. One
    // wrapper covers every call site in this file; an explicit `sprint_id` in an
    // individual call's opts wins via the spread order. In a KB-off sprint
    // (launch option kb=off) every dispatch also carries kb_off: true, so the
    // fleet server serves the dispatched member sessions no kb_* tool for the
    // duration of the dispatch (src/services/kb-off-members.ts).
    //
    // KB audit follow-up: this wrapper is also where the KNOWLEDGE BANK block
    // reaches the roles whose prompt builders do not place it themselves.
    //
    // Every one of the ten role contracts carries a Step 0 telling it to call
    // kb_session_prime, and on a member dispatch NONE of them can (the fleet MCP
    // server is disabled there) -- so the engine has to hand the knowledge over
    // as prompt text. buildDoerPrompt / buildReviewerPrompt / buildFinalVerdict-
    // Prompt already do that at a position that matters (the reviewer's block
    // must precede its promotion candidates), so those roles are excluded here
    // and handled there. Everyone else -- planner, plan-reviewer, deployer, the
    // two test runners, harvester -- got nothing at all until now, which is
    // exactly the population most likely to benefit from a `runbook` entry.
    //
    // DoltSync dispatch seam (dolt sync budget review rounds 3-4): this
    // wrapper is also the ONE place every dispatch to a member settles, so it
    // is where DoltSync learns that an agent has run on the member. A
    // dispatched agent runs its `bd` commands in its own session -- never
    // through the command() wrapper above, whose noteMemberCommand() seam
    // therefore cannot see an agent-side `bd config set sync.remote`. The
    // seam MARKS the member (dispatched-since-verified); it drops neither the
    // sync.remote memo nor the remote-tip fingerprint. DoltSync re-reads the
    // member's sync.remote lazily, only at the moment a D-pull would be
    // SKIPPED on that fingerprint (round 3's unconditional wipe emptied the
    // fingerprint before every dispatch bracket and defeated the memo; see
    // DoltSync.noteMemberDispatchCompleted for the per-event reasoning). It
    // fires in a `finally`, so it precedes the post-dispatch D-push bracket
    // in withGitSync (which awaits this promise before syncing) on success
    // AND on failure, and covers the dispatches outside withGitSync too
    // (Streak Assignment).
    // Assigned once kbPriming exists (below); until then (no dispatch can run
    // before it) a pass-through.
    let dispatchAccounting = { around: (_info, fn) => fn() };
    // Launch-time tier routing (tier-eligibility.mjs), built once the role ->
    // member mapping is resolved below. Until then (no dispatch runs before
    // it) and when no assigned member declares model_tiers, every request
    // passes through unchanged.
    let tierRouting = null;
    // Doer-tier WARNs already logged (checked once per cycle after planning).
    const loggedDoerTierWarnings = new Set();
    // Unserved-dispatch WARNs already logged (tierFallback=fail only).
    const loggedUnservedDispatchWarnings = new Set();
    // KNOWLEDGE BANK injection (kb-injection.mjs), bound once kbWork exists
    // below; sprint-level hint sources the dispatch wrapper falls back to.
    let kbInjection = null;
    const kbSprintContext = { goals: [], beadTitles: [], closedBeadTitles: [], beadIds: [], testFiles: [] };
    // bead id -> bead, refreshed with the sprint tree; the reviewer's hint
    // sources (titles of the beads under review) are read from it.
    let kbBeadIndex = new Map();
    // Bound below, next to onLlmAuthFailure (kb-auth-keeper.mjs).
    let kbAuthKeeper = null;
    const withoutWatchdogLease = ({ watchdogLease: _lease, ...rest }) => rest;
    const kbBeadTitles = (ids) => (Array.isArray(ids) ? ids : []).map((id) => kbBeadIndex.get(id)?.title).filter((t) => typeof t === 'string' && t);
    const agent = async (prompt, opts = {}) => {
        // dispatch-role's watchdog lease is for the KB auth keeper only, never a dispatch option.
        const { watchdogLease } = opts;
        if (watchdogLease !== undefined) opts = withoutWatchdogLease(opts);
        // tier_context is engine-internal (bead ids, tierReason, escalations
        // for the tier log line); it never reaches the workflow agent.
        const { tier_context: tierContext, ...optsRest } = opts;
        // KB-off sprint: every dispatch carries execute_prompt kb_off: true
        // (an explicit kb_off in a call site's opts wins).
        // Its prompts also open with the KB-off notice the role agent
        // definitions gate their knowledge-bank steps on.
        opts = validated.kb === 'off' ? { kb_off: true, ...optsRest } : optsRest;
        let finalPrompt = withKbOffNotice(validated.kb === 'off', prompt);
        if (opts.agentType && KB_BLOCK_ROLES.has(opts.agentType)
            && !KB_SELF_INJECTING_ROLES.has(opts.agentType) && opts.member_name) {
            // Only planner and plan-reviewer reach here (KB_BLOCK_ROLES minus
            // the self-injecting doer/reviewer); every other persona gets no
            // block and no KB read. The block is fetched from the
            // repository's kb_maintainer (kb-injection.mjs). Only promise the
            // kb_captures channel to a persona whose returned captures the
            // engine actually applies.
            const captureChannel = agentTypeAppliesKbCaptures(opts.agentType);
            const [block] = kbInjection
                ? await kbInjection.blockFor({
                    role: opts.agentType,
                    member: opts.member_name,
                    context: { ...kbSprintContext, ...(opts.kbContext || {}) },
                    captureChannel,
                })
                : kbKnowledgeBlock(kbPriming.knowledgeOf(opts.member_name), { captureChannel });
            if (block) finalPrompt = finalPrompt + '\n\n' + block;
        }
        return withKbDispatchLifecycle(opts.member_name, async () => {
            try {
                // Per-dispatch kb_* and code_* counts: session_stats snapshots of the
                // dispatched member immediately before and after (best-effort;
                // an unreadable count is recorded as unknown, never 0).
                // onResolvedTier captures execute_prompt's resolved_tier and
                // resolved_model for the per-dispatch tier log line.
                let resolvedTierInfo = null;
                opts.onResolvedTier = (r) => { resolvedTierInfo = r; };
                // Tier eligibility: the dispatch asks the member for the tier
                // it serves under tierFallback; the [tier] line shows both.
                // A dispatch naming no tier runs at the member default,
                // standard, so that is the tier checked.
                const requestedTier = opts.model;
                let effectiveTier = requestedTier;
                if (tierRouting && tierRouting.active && opts.member_name) {
                    const checkedTier = requestedTier === undefined ? 'standard' : requestedTier;
                    const eff = tierRouting.effectiveTier(opts.member_name, checkedTier);
                    if (requestedTier === undefined ? eff !== 'standard' : eff !== requestedTier) {
                        effectiveTier = eff;
                        opts = { ...opts, model: eff };
                    }
                    // Under fail: loud (once per role+member+tier) when a
                    // dispatch the routing checks did not cover runs unserved.
                    const unservedWarn = tierRouting.unservedDispatchWarning(opts.member_name, checkedTier, opts.agentType);
                    if (unservedWarn && !loggedUnservedDispatchWarnings.has(unservedWarn)) {
                        loggedUnservedDispatchWarnings.add(unservedWarn);
                        log(unservedWarn);
                    }
                }
                return await dispatchAccounting.around(
                    {
                        memberName: opts.member_name,
                        role: opts.agentType,
                        label: opts.label,
                        requestedTier,
                        effectiveTier,
                        tierContext,
                        resolved: () => resolvedTierInfo,
                    },
                    () => (kbAuthKeeper
                        ? kbAuthKeeper.dispatch({ member: opts.member_name, prompt: finalPrompt, opts: { sprint_id: sprintMutexId, ...opts, watchdogLease }, run: agentRaw })
                        : agentRaw(finalPrompt, { sprint_id: sprintMutexId, ...opts })),
                );
            } finally {
                if (opts.member_name) DoltSync.noteMemberDispatchCompleted(opts.member_name);
            }
        });
    };

    // KB write queue dispatch lifecycle (kb.mjs createKbWorkClient): bound
    // once kbWork exists below. A member is BUSY for the whole of every
    // dispatch -- the agent() call here and, through the withGitSync alias,
    // its entire sync bracket -- so a KB write for a repository it maintains
    // is never applied during one; the end of its last open dispatch applies
    // what queued up behind it. The hooks never throw (kbWork logs and keeps
    // writes queued instead), so they cannot replace a dispatch's own result.
    let kbDispatchHooks = null;
    async function withKbDispatchLifecycle(memberName, fn) {
        const hooks = memberName ? kbDispatchHooks : null;
        if (hooks) await hooks.started(memberName);
        try {
            return await fn();
        } finally {
            if (hooks) await hooks.ended(memberName);
        }
    }

    // The global dolt push mutex client. Every D-push below serializes through
    // it so two sprints never push at the same time. Four sources, in
    // precedence:
    //   1. `context.doltPushMutex` -- an explicitly-injected client (tests wire
    //      an in-process one here to prove the bracket serializes without HTTP).
    //   2. `args.serviceUrl` present -- an HTTP-backed client acquiring against
    //      the always-on supervisor's mutex routes, so two independently-
    //      detached sprint children serialize through one supervisor.
    //   3. `args.callTool` present -- the SUPERVISOR-LESS path: a standalone /
    //      detached-binary launch has no supervisor to reach but always holds a
    //      connected MCP client to the shared fleet HTTP singleton, so that
    //      server's own `dolt_push_mutex` tool coordinates the topology.
    //   4. none of the above -- a no-op client: a lone sprint has, by
    //      definition, no second sprint to conflict with, so the push is
    //      unguarded and the D-push call sites stay uniform (they always
    //      acquire/release; only the wiring differs). This is a real
    //      DEGRADATION whenever a second sprint could exist, so it is logged
    //      rather than taken silently.
    const doltPushMutex = context.doltPushMutex ?? (() => {
        if (args && args.serviceUrl) {
            return createHttpDoltPushMutexClient({ serviceUrl: args.serviceUrl, sprintId: sprintMutexId, log });
        }
        if (args && typeof args.callTool === 'function') {
            log(`[dolt-mutex] no supervisor serviceUrl; coordinating the global push mutex through the fleet MCP server's dolt_push_mutex tool (sprint '${sprintMutexId}').`);
            return createMcpDoltPushMutexClient({ callTool: args.callTool, sprintId: sprintMutexId, log });
        }
        log('[dolt-mutex] DEGRADED: no supervisor serviceUrl and no fleet MCP connection -- falling back to an UNGUARDED no-op push mutex. Concurrent sprints could push dolt at the same time and hard-conflict (PoC constraints C.2/C.3).');
        return {
            async acquire() { return { token: null }; },
            async release() { return true; },
        };
    })();

    // The global child-id allocator client. Every reviewer-proposed newTask
    // create below mints its id through it so two sprints creating children
    // under the SAME parent never derive the same child id. Same four-source
    // precedence as the push mutex above:
    //   1. `context.idAllocator` -- an explicitly-injected client (tests wire an
    //      in-process one to prove the create path allocates without HTTP).
    //   2. `args.serviceUrl` present -- an HTTP-backed client allocating and
    //      confirming against the supervisor's allocator routes, so two
    //      detached sprint children serialize id minting through one authority.
    //   3. `args.callTool` present -- the SUPERVISOR-LESS path: the fleet
    //      server's own `child_id_allocator` tool, over the MCP connection
    //      every standalone launch already holds.
    //   4. none of the above -- a no-op client: a lone sprint has no second
    //      sprint that could mint a colliding id, so bd derives the id itself
    //      (childId null -> no `--id` flag) and the create call sites stay
    //      uniform. Logged, not silent: a real degradation whenever a second
    //      sprint could exist.
    const childIdAllocator = context.idAllocator ?? (() => {
        if (args && args.serviceUrl) {
            return createHttpChildIdAllocatorClient({ serviceUrl: args.serviceUrl, sprintId: sprintMutexId, log });
        }
        if (args && typeof args.callTool === 'function') {
            log(`[id-allocator] no supervisor serviceUrl; minting child ids through the fleet MCP server's child_id_allocator tool (sprint '${sprintMutexId}').`);
            return createMcpChildIdAllocatorClient({ callTool: args.callTool, sprintId: sprintMutexId, log });
        }
        log('[id-allocator] DEGRADED: no supervisor serviceUrl and no fleet MCP connection -- falling back to a no-op allocator; bd derives child ids locally, so two concurrent sprints under the same parent could mint the SAME child id (PoC constraint C.4).');
        return {
            async allocate() { return { childId: null, token: null }; },
            async confirm() { return true; },
            async release() { return true; },
        };
    })();

    // (apra-fleet-3swo.6.1) THE sprint's resolved state, created exactly ONCE
    // here at sprint start and threaded from this point down -- never rebuilt
    // per phase, per cycle or per call site. It owns two things that used to
    // be re-derived at their point of use:
    //   - the sprint-scoped fleet client every settle-shell resolution shares
    //     (resolveSettleShell used to build a fresh ApraFleet per call, at
    //     seven call sites);
    //   - the per-member VCS provider resolver, RELOCATED here from the
    //     construction site a few statements below (it was already built once
    //     per sprint and already carried its own per-member cache, so this is
    //     a relocation, not new caching) so the phase modules Phase 4 slices
    //     out of this function receive it through sprint state instead of
    //     closing over a local.
    // See sprint-state.mjs's header for what it deliberately does NOT cache
    // (the resolved { os, shell }, whose degrade must stay re-resolvable).
    const sprintState = createSprintState({
        callTool: (args && typeof args.callTool === 'function') ? args.callTool : undefined,
        log,
        publishState: typeof publishState === 'function' ? publishState : undefined,
        // main()'s list, which outlives this function when it throws.
        warnings: context.runWarnings,
    });
    // One-step tier escalations (tier-escalation.mjs), held on the run
    // context like the tier policy so a resume never escalates a bead twice.
    sprintState.tierEscalations = holdTierEscalations(context);

    // Every `bd dolt pull`/`bd dolt push` DoltSync issues is built per member
    // OS/shell (a Windows member runs bd with a bounded GOMAXPROCS). Install
    // the sprint's cached member_detail-backed resolver once, here; with no
    // fleet client the resolver is cleared and members are treated as POSIX.
    setMemberTargetResolver(sprintState.fleetApi
        // A failed lookup leaves the OS unknown (bare bd sync commands), never
        // a guessed POSIX shell: the sync's POSIX form is a NAME=value prefix
        // a PowerShell member cannot run.
        ? (member) => resolveMemberTarget({ fleetApi: sprintState.fleetApi, member, log, unresolved: { os: '', shell: '' } })
        : null);

    // Guards every resume re-dispatch below against spawning a second
    // concurrent session on top of a prior one that is presumed dead/timed out
    // but may still be alive (see createMemberSessionGuard's doc comment).
    // There is no supervisor-HTTP source here: `stop_prompt` lives on the fleet
    // MCP server every launch path already connects to.
    //   1. `context.memberSessionGuard` -- an explicitly-injected guard (tests
    //      wire an in-process one to prove the pre-resume kill fires without a
    //      live fleet server).
    //   2. `args.callTool` -- bin/cli.mjs's already-connected
    //      `mcpClient.callTool`, so a resume can call `stop_prompt`.
    //   3. neither -- a no-op guard: nothing to call `stop_prompt` against, so
    //      every resume proceeds unguarded.
    const memberSessionGuard = context.memberSessionGuard ?? createMemberSessionGuard({
        callTool: (args && typeof args.callTool === 'function') ? args.callTool : undefined,
        log,
    });

    // The REACTIVE git/dolt credential self-heal callback every withGitSync
    // bracket passes to syncMemberBefore/doltPullBefore (G-pull/D-pull) and
    // syncMemberAfterOrdered (G-push/D-push) as `onAuthFailure`. Same
    // precedence shape as memberSessionGuard above:
    //   1. `context.onAuthFailure` -- an explicitly-injected callback (tests
    //      wire an in-process one to prove the self-heal fires without a live
    //      fleet server).
    //   2. `args.callTool` -- the real provision_vcs_auth self-heal via
    //      createVcsAuthSelfHealCallback (packages/apra-fleet-client).
    //   3. neither -- undefined: an 'auth'-classified git/dolt failure falls
    //      straight through to the GitSyncError/DoltSyncError throw. Every
    //      dispatch site therefore guards with `typeof onAuthFailure ===
    //      'function'`.
    const onAuthFailure = context.onAuthFailure ?? (
        (args && typeof args.callTool === 'function')
            ? createVcsAuthSelfHealCallback({ callTool: args.callTool, command, log, azdevopsPatSecretName: validated.azdevopsPatSecretName })
            : undefined
    );

    // apra-fleet-417.7: the member-provider resolver every withGitSync bracket
    // passes to syncMemberBefore (G-pull) and syncMemberAfterOrdered (G-push)
    // as `resolveMemberProvider`, so a git failure classifies via that
    // member's OWN resolved VCS provider chain instead of always falling back
    // to the default 'github' chain -- what makes azure-devops.mjs's
    // TF401019 and bitbucket.mjs's app-password AUTH rules reachable at
    // runtime. Same precedence shape as onAuthFailure above:
    //   1. `context.resolveMemberVcsProvider` -- an explicitly-injected
    //      resolver. NOT reachable through the production entry point:
    //      every real caller (bin/cli.mjs, and every mock-sprint scenario)
    //      drives this file via `WorkflowEngine.executeFile()`, whose
    //      `runWithContext()` always builds `context` as `{
    //      ...this._bindPrimitives(), args, budget }` (apra-fleet-workflow/
    //      src/workflow/index.mjs) -- there is no key through which an
    //      `executeFile()` caller can set `context.resolveMemberVcsProvider`
    //      (or its onAuthFailure/memberSessionGuard/ensureVcsAuthFresh/
    //      onLlmAuthFailure siblings above/below). This tier only exists for
    //      a direct `main()`/`runSprintCycle()` call built by hand (e.g. via
    //      `FleetWorkflow.createContext()`), which nothing in this codebase
    //      does today (apra-fleet-417.9) -- kept for parity with its
    //      siblings' shape, not because it is exercised.
    //   2. `sprintState.resolveMemberProvider` -- the real
    //      VCSModule.resolveProvider() lookup via
    //      createMemberVcsProviderResolver, which sprint-state.mjs now
    //      constructs (apra-fleet-3swo.6.1 RELOCATED the construction out of
    //      this statement; the resolver is still built exactly once per
    //      sprint, still carries its own per-member cache, and is undefined
    //      when no `args.callTool` is wired -- the behavior here is
    //      unchanged). THIS is the tier every real caller and every
    //      mock-sprint scenario reaches (see
    //      mock-sprint-member-vcs-provider-threading.test.mjs, apra-fleet-
    //      417.9, for end-to-end coverage of a non-GitHub member's G-push
    //      auth failure classifying via this exact wiring).
    //   3. neither -- undefined: every runGitStep call below falls back to
    //      the default 'github' chain, exactly as before this bead.
    const resolveMemberVcsProvider = context.resolveMemberVcsProvider ?? sprintState.resolveMemberProvider;

    // The PROACTIVE counterpart to onAuthFailure above. Unlike onAuthFailure,
    // this defaults to a callable async no-op rather than undefined, so
    // withGitSync's pre-dispatch bracket can call it unconditionally (gated
    // only on `pushCode`, never on whether it was wired).
    //   1. `context.ensureVcsAuthFresh` -- an explicitly-injected callback
    //      (tests wire an in-process one to prove the preflight fires/skips
    //      without a live fleet server).
    //   2. `args.callTool` -- createVcsAuthPreflightCallback (this file).
    //   3. neither -- a no-op: no proactive provision_vcs_auth call is ever
    //      made and the reactive onAuthFailure self-heal is the only
    //      auth-recovery path.
    const ensureVcsAuthFresh = context.ensureVcsAuthFresh ?? (
        (args && typeof args.callTool === 'function')
            ? createVcsAuthPreflightCallback({ callTool: args.callTool, command, log, azdevopsPatSecretName: validated.azdevopsPatSecretName })
            : async (member) => {
                log(`[Sync] preflight: provision_vcs_auth skipped for member '${member}': no callTool wired -- no proactive preflight (the reactive self-heal is the only auth recovery).`);
            }
    );

    // Sync-step "does this push touch .github/workflows without the
    // 'workflows' permission?" preflight (apra-fleet-2wdc.6). Same
    // three-way precedence shape as ensureVcsAuthFresh just above:
    //   1. `context.warnWorkflowsPermissionMissing` -- an explicitly-injected
    //      callback (tests wire an in-process one to prove the warning
    //      fires/skips without a live fleet server).
    //   2. `args.callTool` -- createWorkflowsPermissionPreflightCallback
    //      (vcs-auth.mjs).
    //   3. neither -- a no-op: withGitSync's pushCode-gated call site
    //      guards on `typeof warnWorkflowsPermissionMissing === 'function'`
    //      already, but this keeps the shape identical to every other
    //      optional callback bound here.
    const warnWorkflowsPermissionMissing = context.warnWorkflowsPermissionMissing ?? (
        (args && typeof args.callTool === 'function')
            ? createWorkflowsPermissionPreflightCallback({ callTool: args.callTool, command, log })
            : async () => {}
    );

    // LLM-auth counterpart to onAuthFailure above, same precedence shape.
    // Dispatch-site catch handlers call this (via isAuthDispatchError(err))
    // before deciding whether to retry an otherwise non-retryable dispatch
    // failure; it resolves { healed: true } ("retry once") or { healed: false,
    // reason, cause, remedy } -- terminal: the ladder throws
    // LlmAuthSelfHealFailedError with no further attempt.
    const onLlmAuthFailure = context.onLlmAuthFailure ?? (
        (args && typeof args.callTool === 'function')
            ? createLlmAuthSelfHealCallback({ callTool: args.callTool, log })
            : undefined
    );

    // KB counterpart of the two self-heals above (kb-auth-keeper.mjs): keeps
    // each member's KB token fresh around its dispatches and heals, then
    // resumes once, a dispatch whose toolErrors show E-KB-HTTP-AUTH. Read by
    // the agent() wrapper above, which no dispatch reaches before this line.
    // Same precedence shape: context.kbAuthKeeper, else args.callTool, else
    // none (dispatches run as before). A sprint with KB off gets no keeper at
    // all: no token is minted or pushed to any member.
    kbAuthKeeper = validated.kb === 'off' ? null : context.kbAuthKeeper ?? (
        (args && typeof args.callTool === 'function')
            ? createKbAuthKeeper({ callTool: args.callTool, log })
            : null
    );

    // Provisions a member unattended='auto' right before its deployer /
    // integ-test-runner / regression-test-runner dispatch, so those
    // real-command/real-suite roles never stall on an interactive permission
    // prompt. See createUnattendedAutoProvisioner's doc comment for why this
    // is one-way (never reverted) and safe in a single-member sprint.
    //   1. `context.ensureUnattendedAuto` -- an explicitly-injected function
    //      (tests wire an in-process one to prove the call site fires
    //      without a live fleet server).
    //   2. `args.callTool` -- the real update_member call via
    //      createUnattendedAutoProvisioner (this file).
    //   3. neither -- a no-op: no provisioning call is made and the member
    //      dispatches under whatever permission mode it already has.
    const ensureUnattendedAuto = context.ensureUnattendedAuto ?? (
        (args && typeof args.callTool === 'function')
            ? createUnattendedAutoProvisioner({ callTool: args.callTool, log })
            : async () => {}
    );

    // The per-dispatch HARD elapsed-time ceiling (max_total_s). The integ-test
    // dispatch alone gets a 2x ceiling.
    const DISPATCH_TIMEOUT_S = validated.dispatchTimeoutS;
    const INTEG_MAX_TOTAL_S = DISPATCH_TIMEOUT_S * 2;
    // Hoisted here with its siblings (apra-fleet-3swo.5.7): role-policies.mjs
    // records a dispatch's budgets by the NAME of the runner constant that
    // supplies them, so every named budget must exist by the time dispatchCtx
    // is built. Same shape as the integ ceiling -- keep the shorter INACTIVITY
    // timer (a genuinely hung runner still dies) while giving the HARD
    // elapsed-time ceiling real headroom, since a max_total_s kill surfaces as
    // a plain AgentDispatchError that the max_turns resume ladder cannot catch.
    const REGRESSION_TEST_MAX_TOTAL_S = DISPATCH_TIMEOUT_S * 3;
    // The dispatch INACTIVITY budget (timeout_s): distinct from the HARD
    // elapsed-time ceiling above (apra-fleet-25yl.1.5). A silent-until-done
    // dispatch is killed after this many seconds with no observed progress,
    // independent of how long the run's own total budget allows it to run.
    // Clamped to the run's own DISPATCH_TIMEOUT_S so a run launched with a
    // smaller total budget (e.g. dispatch_timeout_s=300) never ends up with
    // an inactivity budget longer than its own total -- that combination is
    // incoherent even though the arg contract permits requesting it. Pulled
    // out into resolveDispatchInactivityTimeoutS (exported below) so a test
    // can assert the clamp against the real production logic instead of
    // reimplementing it (apra-fleet-25yl.8).
    const DISPATCH_INACTIVITY_TIMEOUT_S = resolveDispatchInactivityTimeoutS(DISPATCH_TIMEOUT_S);

    // Apply the optional `budget` arg ceiling to THIS run's budget object.
    // Setting it here, before any dispatch, is what makes the ceiling
    // enforceable for the whole run: agent() checks `budget.remaining() <= 0`
    // before every dispatch, but a `budget.total` left null means unlimited.
    if (validated.budget !== undefined) {
        budget.total = validated.budget;
    }

    // apra-fleet-5co8.37: this sprint's own reservation identity, handed to
    // the deployer so deploy.md's active-sprints gate can tell this sprint's
    // OWN ledger entry (a sprint is always reserved while it runs, so the
    // entry is ALWAYS there) from a genuinely foreign one. Without it the
    // gate stopped on every deploy and no sprint could deploy its own work.
    // The gate keys on the literal sentence "Your dispatching sprint's own
    // supervisor reservation id (sprintId): <id>" in the prompt -- keep that
    // phrase verbatim. `sprintSelfId` is the SAME string the supervisor keys
    // the reservation by: the forwarded --run-id, or the branch name for a
    // direct/standalone launch (bin/cli.mjs reserves under the branch name
    // in that case).
    //
    // The integ-test-runner (per cycle) and regression-test-runner (after
    // the cycle loop, hence the function-scope declaration) prompts carry
    // the same line: a target repo whose deploy.md stands up an isolated
    // test instance per sprint can key that instance's location on the
    // sprintId, so a later, separately dispatched phase finds and tears
    // down the SAME instance without any output plumbing through here.
    // What (if anything) to do with the id is the target repo's own
    // runbook/playbook's business -- nothing target-specific lives here.
    const sprintSelfId = validated.runId || validated.branch;
    const sprintSelfIdLine = `Your dispatching sprint's own supervisor reservation id (sprintId): ${sprintSelfId}`;

    let cycle = 1;
    const MAX_CYCLES = validated.maxCycles;
    // The cycle loop's ceiling. A decision answered at Cycle Evaluation of the
    // last allowed cycle (a "late" answer) raises it by one cycle -- when the
    // run's budget allows -- so the released bead is still dispatched; see
    // handleLateDecisionAnswers(). Starts at MAX_CYCLES.
    let effectiveMaxCycles = MAX_CYCLES;
    // Answers applied at the last cycle's evaluation, not yet resolved into an
    // extra cycle or a report; and the beads reported released too late.
    let lateDecisionAnswers = [];
    const lateUnworkedReports = [];

    // Per-(role, cycle) session registry: a role's session is resumed across
    // ROUNDS within one cycle via an explicit session id, but NEVER across
    // cycles (fresh eyes), and falls back to a fresh session on a prior-round
    // dispatch error/timeout or near the context ceiling. The session id comes
    // from execute_prompt's structuredContent.sessionId, captured via agent()'s
    // onSessionId callback; a provider that does not support resume returns
    // none, so nothing is recorded and the next round is fresh -- a capability
    // signal, not a provider-name check. See createRoundSessionRegistry.
    const roundSessions = createRoundSessionRegistry({ log });

    const targetIssues = validated.targetIssues;
    // Display-only label for error/diagnostic text -- NEVER fed to an actual
    // `bd` invocation (bdListScoped below builds scope structurally, via an
    // in-memory BFS over `bd list --all`, not via a `bd list --parent` call).
    // `--parent` is only an accurate description of that BFS for the
    // single-target case (one root + all its descendants); for 2+ target
    // ids with no shared parent -- e.g. a flat batch of independent leaf
    // beads -- comma-joining them after a single `--parent` flag misdescribes
    // the scope as "all these ids are children of one parent" (they are not)
    // and, worse, LOOKS like a real, directly-runnable `bd` invocation that a
    // human debugging a "Nothing to do" failure will paste verbatim -- `bd
    // list --parent <id1>,<id2>,...` does not do a multi-root union; `bd`
    // treats a comma-joined value as one (nonexistent) parent id and returns
    // `[]`, which reads as "confirms the sprint's own finding" and sends
    // debugging in exactly the wrong direction (this shape was mistaken for
    // the root cause of a real "Nothing to do" incident before this comment
    // was added -- see the multi-id flat-leaf-scope bug writeup).
    const sprintFilter = targetIssues.length === 0
        ? ''
        : targetIssues.length === 1
            ? `--parent ${targetIssues[0]}`
            : `sprint targets (each root + its descendants): ${targetIssues.join(', ')}`;

    // Member mapping resolution
    const physicalMembers = validated.members;

    // apra-fleet-e28: prime each member's own project KB before any dispatch, so
    // the Step 0 Knowledge Bank block in every role contract has something warm
    // to read. This engine had no KB priming at all -- it lived only in the
    // Claude workflow copy. Best-effort: a cold KB never fails a sprint.
    //
    // Every member-targeted kb_* call runs AS that member (memberCall: a
    // member-scoped session, so the KB resolves the member's own work folder;
    // no kb_* tool takes a repo/scope argument). The orchestrator's callTool
    // is only used for member_detail. context.memberCall is a test seam.
    // Built lazily, on the first kb call, so a sprint that never reaches one
    // constructs nothing extra.
    let memberCaller = context.memberCall ?? null;
    const canMemberCall = !!memberCaller || !!(args && typeof args.callTool === 'function');
    // KB switch for this sprint (launch option kb). Off: every KB client below
    // is built without a member channel, so it is inert -- no kb_* call, no
    // priming, no candidate read, no KB write, no bible commit -- the injection
    // is a stub that adds no block, and the role output schemas lose their kb_*
    // fields. Non-KB member calls (code index, session stats) are unaffected.
    const kbOff = validated.kb === 'off';
    if (kbOff) log(KB_OFF_LOG_LINE);
    const memberCallFn = canMemberCall
        ? (member, tool, toolArgs, callOpts) => {
            memberCaller ??= createMemberCall({ fleetApi: sprintScopedFleetApi({ callTool: args.callTool, log }), log });
            // callOpts carries the kb_maintainer grant (kb.mjs passes it only
            // when calling as a repository's kb_maintainer).
            return callOpts === undefined
                ? memberCaller.memberCall(member, tool, toolArgs)
                : memberCaller.memberCall(member, tool, toolArgs, callOpts);
        }
        : undefined;
    const kbMemberCall = kbOff ? undefined : memberCallFn;
    // One beads-identity prober per run, shared by kb_maintainer selection
    // (which reads each member's origin remote from it) and the beads identity
    // precondition below: each member's probes run once, never twice.
    const beadsIdentityProber = createBeadsIdentityProber({ command });

    // kb_maintainer selection: one member per repository receives every KB
    // write for that repository (kb-maintainer.mjs). Computed once here --
    // after members are resolved, before any KB priming -- logged one line
    // per repository, and stored on the sprint context (context.kbMaintainers,
    // also the test seam) for the write-routing step and later phases. Only
    // members member_detail resolves to an id are probed, so a sprint without
    // member access issues no extra command.
    const kbMaintainers = context.kbMaintainers ?? createKbMaintainerSelector({
        members: physicalMembers,
        roleMap: validated.roleMap,
        resolveMember: (kbMemberCall && args && typeof args.callTool === 'function') ? createMemberDetailResolver(args.callTool) : undefined,
        probeOrigin: async (member) => (await beadsIdentityProber.probe(member)).identity.repoRemote,
        probeMember: kbMemberCall ? (record) => kbMemberCall(record, 'kb_stats', {}) : undefined,
        log,
    });
    await kbMaintainers.selectAll();
    context.kbMaintainers = kbMaintainers;

    // Per-member sprint-init probe (member-init-probe.mjs): once per member,
    // after kb_maintainer selection and before KB priming and the first
    // dispatch -- start-if-down (remote), the MEMBER tools/list check plus a
    // recorded fleetMcp refresh, the CONFIRMED count and the code index first
    // tick. Every kb_*/code_* call goes through the same memberCall the KB work
    // uses; the orchestrator callTool only reads member_detail. Never blocks:
    // a probe that throws leaves every member unverified and the sprint goes
    // on. Records land in sprint state (sprintState.memberInit), on the
    // context (context.memberInit) and in the published viewer state. The
    // KNOWLEDGE BANK injection does not read them: it is on for every member.
    // context.memberInitProbe is the test seam.
    const memberToolsList = canMemberCall
        ? (member) => {
            memberCaller ??= createMemberCall({ fleetApi: sprintScopedFleetApi({ callTool: args.callTool, log }), log });
            if (typeof memberCaller.listTools !== 'function') throw new Error('member session channel has no listTools');
            return memberCaller.listTools(member);
        }
        : undefined;
    // The KB clients' listTools: absent when the KB is off.
    const kbListTools = kbOff ? undefined : memberToolsList;
    // The member-call --kb-maintainer capability verdict (cached per member on
    // the same memberCaller the KB writes use): member-init warns about a
    // remote kb_maintainer whose install cannot open the grant.
    const kbMaintainerCapability = canMemberCall && !kbOff
        ? (member) => {
            memberCaller ??= createMemberCall({ fleetApi: sprintScopedFleetApi({ callTool: args.callTool, log }), log });
            return typeof memberCaller.kbMaintainerCapability === 'function' ? memberCaller.kbMaintainerCapability(member) : 'inconclusive';
        }
        : undefined;
    const memberInitProbe = context.memberInitProbe ?? createMemberInitProbe({
        members: physicalMembers,
        roleMap: validated.roleMap,
        callTool: (args && typeof args.callTool === 'function') ? args.callTool : undefined,
        memberCall: memberCallFn,
        kbOff,
        listTools: memberToolsList,
        fleetApi: sprintState.fleetApi,
        kbMaintainers: () => context.kbMaintainers,
        kbMaintainerCapability,
        log,
    });
    let memberInitRecords = [];
    try {
        const probed = await memberInitProbe.probeAll();
        memberInitRecords = Array.isArray(probed) ? probed : [];
    } catch (err) {
        log(`${MEMBER_INIT_LOG_PREFIX} WARN probe failed (non-fatal; every member is treated as unverified): ${err && err.message ? err.message : err}`);
    }
    sprintState.memberInit.splice(0, sprintState.memberInit.length, ...memberInitRecords);
    context.memberInit = sprintState.memberInit;
    // Banner WARN at init (the per-member WARN lines come from the probe).
    logLowerQualityWarn(log, MEMBER_INIT_LOG_PREFIX, sprintState.memberInit, 'init');
    if (typeof publishState === 'function') {
        try {
            publishState(MEMBER_INIT_STATE_NAMESPACE, { members: sprintState.memberInit.slice(), banner: lowerQuality(sprintState.memberInit).banner });
        } catch (err) {
            log(`${MEMBER_INIT_LOG_PREFIX} could not publish the init records (non-fatal): ${err && err.message ? err.message : err}`);
        }
    }

    const kbPriming = context.kbPriming ?? createKbPrimingClient({
        callTool: (args && typeof args.callTool === 'function') ? args.callTool : undefined,
        memberCall: kbMemberCall,
        members: physicalMembers,
        // Knowledge is primed from each repository's kb_maintainer (selected
        // above); its bible import reads the base branch's committed bible.
        maintainers: () => context.kbMaintainers,
        baseBranch: validated.baseBranch,
        // A remote maintainer's kb_import must advertise `ref` (version gate).
        listTools: kbListTools,
        log,
        addWarning: sprintState.warnings.add,
    });
    await kbPriming.primeAll();

    // Per-dispatch kb_* and code_* call accounting (dispatch-accounting.mjs),
    // used by the agent() wrapper above. Reads session_stats AS the member
    // through the same memberCall the kb work uses (engine-origin, so the
    // reads themselves are not counted); records land in sprint state and
    // are published to the viewer. context.dispatchAccounting is a test seam.
    dispatchAccounting = context.dispatchAccounting ?? createDispatchAccounting({
        memberCall: memberCallFn,
        // KB-off: priming is inert and resolves no member, so the record comes
        // from member-init (its member_detail id), or every count is unknown.
        memberOf: (name) => (typeof kbPriming.memberOf === 'function' ? kbPriming.memberOf(name) : null)
            ?? (kbOff ? memberInitRecord(sprintState.memberInit, name) : null),
        getMemberInit: (name) => sprintState.memberInit.find((r) => r && r.member === name) || null,
        store: sprintState.dispatchToolCalls,
        publishState,
        log,
        kbOff,
    });

    // The role output schemas are shared with apra-pm, so every role dispatched
    // below is now asked for kb_captures (and the reviewer for kb_promotions).
    // This is the consumer: without it those fields would be gathered and
    // silently dropped. Unlike apra-pm's workflow script, this engine can call
    // tools itself, so the kb_capture/kb_promote calls are made directly.
    //
    // Every KB WRITE is routed through the producing member's repository
    // kb_maintainer (kbMaintainers above), never the producing member itself
    // and never the orchestrator's own session: queued per repository, G-pulled
    // on the maintainer before each batch (gitSync.pullGitBefore -- the same
    // syncMemberBefore every dispatch bracket opens with), and held while the
    // maintainer is mid-dispatch (dispatchStarted/dispatchEnded below).
    // gitSync is bound further down; the G-pull closure resolves it lazily,
    // and no KB write can be applied before the first dispatch completes.
    // THE SPRINT's CUMULATIVE changed-file set, for the FINAL review's
    // demotion-candidate read (the only review offered demotion candidates):
    // the whole baseBranch...branch diff. gitSync.pullGitBefore is bound
    // lazily -- gitSync is defined further down in this function, and this is
    // not CALLED until long after that assignment runs.
    const sprintChangedFiles = context.sprintChangedFiles ?? createSprintChangedFiles({
        command,
        pullGitBefore: (memberName) => gitSync.pullGitBefore(memberName),
        baseBranch: validated.baseBranch,
        branch: validated.branch,
        log,
    });
    // Entries an earlier final review on this branch withdrew (a relaunch's
    // final review can hold -- restore -- one). See createBranchWithdrawnEntries.
    // The maintainer's SE builder for the bible reads' `<ref>:<path>` commands
    // (a gitbash member needs MSYS_NO_PATHCONV=1). An unresolved member stays
    // POSIX: the bare command, byte-identical to before (no fleet client: no lookup).
    const bibleReadShell = sprintState.fleetApi
        ? async (member) => getSeCommands(await resolveMemberTarget({ fleetApi: sprintState.fleetApi, member, log }))
        : undefined;
    const branchWithdrawals = context.branchWithdrawals ?? createBranchWithdrawnEntries({
        command,
        baseBranch: validated.baseBranch,
        log,
        memberShell: bibleReadShell,
    });
    const currentFileHashes = context.currentFileHashes ?? createCurrentFileHashes({ command, log });
    const kbWork = context.kbWork ?? createKbWorkClient({
        addWarning: sprintState.warnings.add,
        memberCall: kbMemberCall,
        maintainers: () => context.kbMaintainers,
        gPull: (maintainerName, options) => gitSync.pullGitBefore(maintainerName, options),
        sprintChangedFiles,
        // Entries a doer or reviewer reported wrong (kb_wrong): offered to the
        // final review's demotion block and first in the harvest review, never
        // demoted by the engine itself.
        reportedWrong: () => sprintState.kbUsage.wrongEntries(),
        // Feature detection for merge-carried withdrawals on the maintainer,
        // local or remote: its session must list kb_capabilities (whose
        // routes must then include `withdraw`).
        listTools: kbListTools,
        branchWithdrawals,
        baseBibleIds: context.baseBibleIds ?? createBaseBibleIds({ command, memberShell: bibleReadShell }),
        bibleEntriesById: context.bibleEntriesById ?? createBibleEntriesById({ command, memberShell: bibleReadShell }),
        // D6 in-sprint ping-pong guard (promotionCandidates): re-hash a
        // candidate's cited files on demand to tell "basis unchanged since
        // the demotion" from "basis moved on" -- see createCurrentFileHashes.
        currentFileHashes,
        // The review-round bible commit (kbWork.commitRound): G-push, the
        // retry's rebase --abort, and the base branch/commit recorded as the
        // bible's provenance -- all on the maintainer, all bracketed.
        gPush: (maintainerName) => gitSync.pushBibleCommit(maintainerName),
        abortRebase: (maintainerName) => gitSync.abortRebase(maintainerName),
        bibleBase: (maintainerName) => gitSync.resolveBibleBase(maintainerName),
        canResetCheckout: (maintainerName, bibleFile) => gitSync.canResetBibleCheckout(maintainerName, bibleFile),
        // The bible-commit branch guard: no G-pull, reset, commit or push on a
        // maintainer whose checkout is not the sprint branch.
        checkedOutBranch: (maintainerName) => gitSync.checkedOutBranch(maintainerName),
        // A bible push must publish only bible commit(s), never a doer's
        // unpushed commit underneath them.
        unpushedOnlyBible: (maintainerName, bibleFile) => gitSync.unpushedOnlyBible(maintainerName, bibleFile),
        // After a kb_bible_commit that committed nothing: does origin hold the
        // bible, or is an earlier round's bible commit still unpushed?
        bibleUnpushed: (maintainerName, bibleFile) => gitSync.bibleUnpushed(maintainerName, bibleFile),
        // Promotion candidates are limited to entries created since the
        // sprint started -- the sprint state's one start stamp.
        sprintStartMs: () => sprintState.startedAtMs,
        // Reviewer demotion loop switch ('on' default, 'off'): sprint arg kb_demotion_loop.
        demotionLoop: validated.kbDemotionLoop,
        // The per-offering record lives in the run context, so a client
        // rebuilt on a resume keeps what was offered and judged.
        offeringRecord: (context.kbOfferingRecord ??= new Map()),
        log,
    });
    // Stored on the sprint context (like kbMaintainers) so the terminal-abort
    // handler can seal the bible commit: an aborted sprint commits nothing
    // further to the bible.
    context.kbWork = kbWork;
    // Read by main()'s abort path: the reopens applied so far, for the [ABORTED] PR body.
    context.reopenLog = sprintState.reopenLog;
    // Engine-side KNOWLEDGE BANK injection: applied to every dispatched member
    // (the maintainer is the knowledge source; a member's own KB is not primed).
    if (typeof validated.goal === 'string' && validated.goal.trim() && !isPriorityTierToken(validated.goal.trim())) {
        kbSprintContext.goals = [validated.goal.trim()];
    }
    kbInjection = context.kbInjection ?? (kbOff ? createKbOffInjection() : createKbInjection({
        kbWork,
        // Deploy targets: the file paths named in the runbook the role follows
        // (deploy.md for the deployer, the playbooks for the test runners).
        deployTargets: async (memberName, role) => {
            const file = role === 'deployer' ? 'deploy.md'
                : role === 'integ-test-runner' ? 'integ-test-playbook.md' : 'regression-test-playbook.md';
            const res = await command(
                `node -e "try{console.log(require('fs').readFileSync('${file}','utf8').slice(0,20000))}catch(e){}"`,
                { member_name: memberName, silent: true, failSoft: true, label: `Read '${file}' for KB hints` },
            );
            if (!res || !res.ok) return [];
            return pathsFromText([String(res.output || '')]);
        },
        diffFiles: async (memberName) => {
            const res = await command(`git diff --name-only origin/${validated.baseBranch}...${validated.branch}`, { member_name: memberName, silent: true, failSoft: true });
            if (!res || !res.ok) return [];
            return String(res.output || '').split('\n').map((l) => l.trim()).filter(Boolean);
        },
        log,
    }));
    // Dispatch lifecycle for the KB write queue: a member is busy from the
    // moment its dispatch bracket opens until it closes, and writes queued for
    // a repository it maintains are applied when it goes idle. Both hooks are
    // optional on an injected kbWork stub.
    kbDispatchHooks = {
        started: (memberName) => (typeof kbWork.dispatchStarted === 'function' ? kbWork.dispatchStarted(memberName) : undefined),
        ended: (memberName) => (typeof kbWork.dispatchEnded === 'function' ? kbWork.dispatchEnded(memberName) : undefined),
    };
    // Role -> member resolution (role-members.mjs), shared with the
    // supervisor's launch preflight so both agree on who serves a role.
    const {
        backlogRoleMapMembers, getMemberForRole, getMembersForRole,
    } = createRoleMemberResolver({ members: physicalMembers, roleMap: validated.roleMap });

    // Uses the canonical ROLE_BACKLOG constant, not a literal -- see its
    // doc comment for why 'orchestrator' is an application-level pseudo-role
    // deliberately outside contracts.ROLES.
    //
    // An unmapped backlog does NOT fail the launch: the shared selector
    // (backlog-role.mjs, also used by bin/cli.mjs) auto-selects a member and
    // the choice is reported loudly below.
    const backlogSelection = selectBacklogMember({ roleMap: validated.roleMap, members: physicalMembers });
    const backlogMember = backlogSelection.member;
    const backlogSelectionLine = formatBacklogSelection(backlogSelection);
    if (backlogSelectionLine) log(backlogSelectionLine);

    // Deprecated-alias warnings (deprecated orchestrator key -> backlog),
    // collected by validateArgs() and/or forwarded by bin/cli.mjs.
    for (const w of (validated.roleMapWarnings || [])) log(`[role-map] WARNING: ${w}`);

    // Tier eligibility, decided once here from each member's DECLARED
    // model_tiers (never from load): which tiers each role's members serve
    // and where an unserved tier runs under tierFallback. A WARN per role+tier
    // fallback; tierFallback=fail refuses the launch before any dispatch.
    // `context.memberModelTiers` (a Map) is the test seam; otherwise one
    // list_members read through the fleet connection.
    {
        let memberTiers = context.memberModelTiers instanceof Map ? context.memberModelTiers : null;
        if (!memberTiers && args && typeof args.callTool === 'function') {
            let parsed;
            try {
                parsed = parseMemberModelTiers(await args.callTool('list_members', { format: 'json' }));
            } catch (err) {
                parsed = { ok: false, error: err && err.message ? err.message : String(err) };
            }
            if (parsed.ok) memberTiers = parsed.tiers;
            else if (tierPolicy.tierFallback === 'fail') {
                // fail promises no tier runs unserved; unread tiers cannot keep it.
                const message = `[tier-routing] launch refused (tierFallback=fail): could not read member tiers (${parsed.error}). ` +
                    'Fix the fleet connection, or relaunch with tierOverrides {"tierFallback": "up"} (or "down") to run without tier routing.';
                log(message);
                throw new TierEligibilityError(message);
            } else {
                // Loud, and kept for the sprint summary.
                sprintState.tierRoutingDisabled = parsed.error;
                log(`[tier-routing] WARN: tier routing disabled: could not read member tiers (${parsed.error}); every member is treated as serving every tier this run.`);
            }
        }
        const routing = buildTierRouting({
            policy: tierPolicy,
            membersForRole: (role) => (role === ROLE_DOER ? getMembersForRole(ROLE_DOER) : [getMemberForRole(role)]),
            memberTiers,
        });
        if (routing.unserved.length > 0) {
            const message = formatUnservedRefusal(routing.unserved);
            log(message);
            throw new TierEligibilityError(message, { unserved: routing.unserved });
        }
        for (const w of routing.warnings) log(w);
        tierRouting = routing;
        // Escalation only raises a bead to a tier some doer serves
        // (tier-escalation.mjs servedTiers).
        sprintState.doerServedTiers = routing.doerServedTiers();
    }

    // Beads identity precondition: prove which .beads every member's bd
    // resolves to BEFORE the first mutating bd command (the earliest bd
    // dispatch is the beads-health gate further down). Probes the
    // orchestrator first, then every other physical member, and throws
    // BeadsIdentityError on a mismatch against `args.expect_beads` (or,
    // absent that, the orchestrator's own identity). A probe that fails or
    // resolves nothing is a logged `[beads-identity] WARNING:` (with the
    // fix) and that field is left out of the comparison -- only a proven
    // mismatch, or bd itself missing on a member, is fatal.
    // Sits here rather than next to wrapCommand() above because the
    // backlog member is only resolved at this point; nothing between
    // the two spots issues a command(). `context.verifyBeadsIdentity` is the
    // test-harness seam (same shape as the other injected preconditions);
    // there is deliberately no CLI flag to skip it.
    //
    // A member that a beads-reading role is dispatched to and that has no
    // beads database (or no sync.remote while the expectation names one) is
    // set up HERE, before any dispatch, from the expected beads remote -- its
    // VCS credential ensured first -- and re-verified; failing that, the
    // sprint stops with BEADS_SETUP_FAILED. The set-up commands go through
    // command() above, so noteMemberCommand() sees them.
    // Member-bound SE command builder per member OS/shell, shared by the two
    // member preflights below.
    const memberSeCommands = async (member) => getSeCommands(await resolveMemberTarget({
        fleetApi: (args && typeof args.callTool === 'function') ? sprintScopedFleetApi({ callTool: args.callTool, log }) : undefined,
        member,
        log,
    }));
    const beadsSetupMembers = [...new Set([
        backlogMember,
        ...BEADS_READING_ROLES.flatMap((role) => getMembersForRole(role) || []),
    ])];
    await (context.verifyBeadsIdentity ?? verifyBeadsIdentity)({
        command,
        log,
        publishState,
        backlogMember,
        members: physicalMembers,
        expected: validated.expectBeads ?? null,
        prober: beadsIdentityProber,
        setupMembers: beadsSetupMembers,
        // bd/dolt version pin on every member above, before any set-up or
        // D-pull: a newer-minor bd would migrate the shared beads remote.
        checkToolVersions: true,
        ensureVcsAuth: ensureVcsAuthFresh,
        // The set-up's beads pull goes through DoltSync with the same
        // reactive VCS-auth self-heal every D-pull bracket gets.
        onAuthFailure,
        // Built per member OS/shell (member_detail via resolveMemberTarget,
        // which degrades to POSIX and logs when the member cannot be resolved).
        memberShell: memberSeCommands,
        // The launch pull settles a diverged clone the same way the first
        // pre-dispatch pull does (git-sync.mjs), so it never stops the launch.
        settleFor: async (member) => buildSettleCallback(member, { command, log, shell: await resolveSettleShell({ args, member, log, sprintState }) }),
    });

    // Member permission-config preflight: every dispatch member's composed
    // per-folder config (its provider's permissionConfigPaths, reported by
    // member_detail) must be in its work folder before any dispatch. A
    // re-clone / `git clean -xdf` / fresh worktree drops it while member init
    // still reports OK, and the role's tool calls (bd included) are then
    // refused as "requires approval". Missing -> one compose_permissions call
    // for the member's role and a re-probe; still missing or compose failing
    // -> MemberPermissionConfigError naming member, file and fix. Present
    // configs are untouched. Same three-way precedence as
    // ensureDeployPermissions below: an injected
    // `context.verifyPermissionConfigs` (tests), else the real
    // compose_permissions-backed check from `args.callTool`, else a no-op when
    // there is no fleet connection to compose through.
    const permissionConfigMembers = new Map();
    for (const role of ROLES) {
        for (const m of (getMembersForRole(role) || [])) {
            if (!m) continue;
            if (!permissionConfigMembers.has(m)) permissionConfigMembers.set(m, []);
            const roles = permissionConfigMembers.get(m);
            if (!roles.includes(role)) roles.push(role);
        }
    }
    // Per-member compose_permissions ledger folder (project_folder): grants
    // the permission heal adds are recorded there, and every proactive compose
    // of the member passes it, so the next sprint keeps them.
    const ledgerFolderFor = (m) => permissionLedgerFolder(m, args && args.permissionLedgerDir);
    const verifyPermissionConfigs = context.verifyPermissionConfigs ?? (
        (args && typeof args.callTool === 'function')
            ? createPermissionConfigPreflight({ callTool: args.callTool, command, log, memberShell: memberSeCommands, ledgerFolderFor })
            : async () => ({ composed: [] })
    );
    await verifyPermissionConfigs(permissionConfigMembers);

    // Mid-sprint counterpart of the preflight above: a dispatch whose member
    // CLI refused tool calls for lack of a grant (execute_prompt reason
    // 'permission_denied') is healed PROGRESSIVELY by the dispatch engine
    // through this hook -- each refusal gets the missing grant within the
    // member's composed policy and a retry, until no progress is possible;
    // see createPermissionDenialHeal. Same precedence: an injected
    // `context.onPermissionDenied` (tests), else the real compose_permissions
    // heal from `args.callTool`, else none (the engine then fails the sprint
    // on the first refusal, naming member, actions and fix).
    const onPermissionDenied = context.onPermissionDenied ?? (
        (args && typeof args.callTool === 'function')
            ? createPermissionDenialHeal({
                callTool: args.callTool,
                log,
                memberRoles: (m) => permissionConfigMembers.get(m) || [],
                ledgerFolderFor,
            })
            : undefined
    );

    // Self-heals deploy.md's declared Permissions onto the deployer /
    // integ-test-runner / regression-test-runner member before each of
    // those dispatches -- see createDeployPermissionsProvisioner's doc
    // comment. Same three-way precedence shape as ensureUnattendedAuto
    // above: an explicitly-injected `context.ensureDeployPermissions` (for
    // tests), else the real compose_permissions-backed provisioner built
    // from `args.callTool`, else a no-op when neither is available.
    const ensureDeployPermissions = context.ensureDeployPermissions ?? (
        (args && typeof args.callTool === 'function')
            ? createDeployPermissionsProvisioner({ callTool: args.callTool, command, log })
            : async () => {}
    );

    // ONE shared bracket wrapping EVERY role-identified agent() dispatch
    // below, plus every standalone sync/push site in this file. The bracket
    // implementation -- withGitSync, the standalone bracket helpers and the
    // openSyncBracketCount counter they all share -- lives in git-sync.mjs
    // (apra-fleet-3swo.4.1). See that module for the full Plan 3.3
    // insertion-point table and the pushCode/pushBeads axis rationale.
    //
    // Everything the bracket used to close over lexically is injected here
    // once. git-sync.mjs deliberately never imports runner.js back, so this
    // file's own sync helpers (syncMemberBefore, syncMemberAfter,
    // syncMemberAfterOrdered) and isNoMutationDispatchFailure are passed in
    // rather than imported -- importing them there would be a module cycle.
    const gitSync = createGitSync({
        brackets: syncBrackets,
        command, log, branch: validated.branch, baseBranch: validated.baseBranch, args, agent,
        doltPushMutex, sprintId: sprintMutexId,
        onAuthFailure, resolveMemberProvider: resolveMemberVcsProvider, ensureVcsAuthFresh,
        warnWorkflowsPermissionMissing,
        syncMemberBefore, syncMemberAfter, syncMemberAfterOrdered, isNoMutationDispatchFailure,
        // Verify-before-push (invariant H5, parent-link-guard.mjs): every
        // D-push restores links a reconcile pull dropped before re-pushing.
        verifyLinks: (member) => beadsScope.verifyLinksBeforePush(member),
        // Link baseline before a beads-pushing agent edits its clone (see
        // beadsScope.ensureLinkBaseline): no command when one already exists.
        ensureLinkBaseline: (member) => beadsScope.ensureLinkBaseline(member),
    });
    // Local alias so this file's dispatch brackets keep their existing shape:
    // withGitSync member, pushCode, dispatch thunk, options.
    // The KB write queue sees the whole bracket (G-pull, dispatch, G-push) as
    // the member being busy -- see kbDispatchHooks.
    const withGitSync = (member, pushCode, dispatchFn, options) => withKbDispatchLifecycle(
        member,
        () => gitSync.withGitSync(member, pushCode, dispatchFn, options),
    );

    // --- usage-limit pause/resume controller (apra-fleet-hzeb.4.2) -----------
    // The budgets the controller reads: role-policies.mjs's frozen defaults,
    // with the two CLI-overridable values (usage_limit_max_wait_s /
    // usage_limit_max_reprobes) applied when provided. Kept alongside the
    // dispatch budgets, per USAGE_LIMIT_BUDGET_DEFAULTS' own wiring note.
    const usageLimitBudgets = {
        ...USAGE_LIMIT_BUDGET_DEFAULTS,
        ...(validated.usageLimitMaxWaitS !== undefined ? { USAGE_LIMIT_MAX_WAIT_S: validated.usageLimitMaxWaitS } : {}),
        ...(validated.usageLimitMaxReprobes !== undefined ? { USAGE_LIMIT_MAX_REPROBES: validated.usageLimitMaxReprobes } : {}),
    };
    // Only wired when the engine's cooperative pause/resume primitives are
    // present (they are absent for direct/legacy runSprintCycle() callers).
    // dispatch-role.mjs guards on `typeof ctx.onUsageLimit === 'function'`, so
    // leaving it undefined preserves the pre-feature retry-ladder behaviour.
    const onUsageLimit = (typeof requestPause === 'function' && typeof requestResume === 'function')
        ? createUsageLimitPauseController({
            requestPause,
            requestResume,
            agent,
            log,
            budgets: usageLimitBudgets,
        })
        : undefined;

    // NEEDS-DECISION wait (./decision-wait.mjs): when the run would stall
    // with a decision still pending, it parks once through the same
    // cooperative pause instead of throwing StalledSprintError (members stay
    // reserved and idle) and resumes once an answer is available. Only wired with the engine's pause/resume
    // primitives (absent for direct/legacy runSprintCycle() callers, which
    // keep the stall). recordDecisionAnswer is exposed on sprintState for an
    // in-process answer route.
    const decisionWait = (typeof requestPause === 'function' && typeof requestResume === 'function')
        ? createDecisionWait({
            sprintState,
            requestPause,
            requestResume,
            command,
            member: backlogMember,
            pullBeads: (m) => gitSync.syncBeadsBefore(m),
            pushBeads: (m) => gitSync.syncBeadsAfter(m, { pushBeads: true }),
            publishState: typeof publishState === 'function' ? publishState : undefined,
            log,
            ...(stopSignal ? { stopSignal } : {}),
        })
        : null;
    if (decisionWait) sprintState.recordDecisionAnswer = decisionWait.recordDecisionAnswer;
    // A duplicate request merged into a pending decision re-publishes the
    // decisions namespace so the banner lists it (decisions.mjs).
    if (decisionWait) sprintState.republishDecisions = () => decisionWait.publish();
    // The sprint roots: an answer on one never counts as already settling a
    // question on a bead below it (decision-binding.mjs reasksDecision).
    sprintState.decisionRootIds = new Set((targetIssues || []).map(String));
    // Operator notification (message + email, once per decision, never fatal).
    // Targets are resolved ONCE here at launch (default message target: the
    // operator's orchestrating session); a channel with no target is logged
    // once now, not once per decision.
    // The message target is also checked once here (a read-only probe):
    // when no channel-capable session holds it, one launch line names the
    // remedy and later decisions log one short line each.
    const notifyFleetApi = (args && typeof args.callTool === 'function') ? sprintScopedFleetApi({ callTool: args.callTool, log }) : null;
    const notifyConfig = await prepareDecisionNotify({ config: validated.decisionNotify, fleetApi: notifyFleetApi, log });
    sprintState.notifyDecision = async (record) => {
        // Publish first (the banner shows the decision at once), notify, then
        // publish again so the per-channel outcome shows.
        if (decisionWait) decisionWait.publish();
        await notifyDecision({
            decision: record,
            config: notifyConfig,
            fleetApi: notifyFleetApi,
            log,
        });
        if (decisionWait) decisionWait.publish();
    };

    // --- dispatchRole engine context (apra-fleet-3swo.5.3) -------------------
    // Every runner-side primitive fleet-sprint/dispatch-role.mjs needs to run
    // a role's ladder out of role-policies.mjs's data table. INJECTED, never
    // imported: all of these are per-run closures over this function's state,
    // and dispatch-role.mjs importing runner.js back would be a module cycle
    // (same discipline as createGitSync above).
    //
    // Budgets and schemas arrive as NAMED maps because role-policies.mjs
    // records them symbolically -- 'DISPATCH_TIMEOUT_S', 'planReviewerVerdict'
    // -- rather than as values: the timeout comes from the validated CLI args
    // per run, and the table must stay free of runner/contract imports so it
    // can be consumed by an engine rather than by a scanner.
    const dispatchCtx = {
        agent,
        // Operator decisions are binding on every later role
        // (decision-binding.mjs): dispatchRole appends the 'Operator
        // decisions' block to a decision-aware role's prompt when a decision
        // touches its scope; with no decision the prompt is unchanged.
        decorateRolePrompt: (role, prompt, { beadIds } = {}) => withOperatorDecisions(prompt, { sprintState, role, beadIds }),
        // A dispatch that carried the answers and succeeded settles its beads
        // against them (decision-binding.mjs markDecisionsDelivered).
        onDecisionsDelivered: (role, { beadIds } = {}) => markDecisionsDelivered(sprintState, role, beadIds),
        withGitSync,
        withDispatchWatchdog,
        log,
        getMemberForRole,
        memberSessionGuard,
        onLlmAuthFailure,
        // The KB auth keeper's pre-dispatch work (KB config, member type, the
        // token push), run before the watchdog race starts so it never eats the
        // dispatch's watchdog grace.
        beforeAgentDispatch: (info) => (kbAuthKeeper ? kbAuthKeeper.prepare(info) : undefined),
        // 'local' | 'remote' for a member: picks the right LLM-auth fix wording.
        memberKind: (member) => resolveMemberKind({
            fleetApi: (args && typeof args.callTool === 'function') ? sprintScopedFleetApi({ callTool: args.callTool, log }) : undefined,
            member,
            log,
        }),
        // apra-fleet-hzeb.4.2: the usage-limit pause/resume/re-probe hook the
        // engine arms for a role whose retry.usageLimitPause is set.
        onUsageLimit,
        // The one bounded heal for a 'permission_denied' dispatch.
        onPermissionDenied,
        // The run's fixed-role tiers, from its resolved tier policy (quality
        // reproduces FIXED_ROLE_TIER exactly). The per-round reviewer passes
        // its round tier per dispatch (dispatchReview's roundTier).
        fixedRoleTier: roleTierTable(tierPolicy),
        budgets: {
            DISPATCH_TIMEOUT_S,
            DISPATCH_INACTIVITY_TIMEOUT_S,
            INTEG_MAX_TOTAL_S,
            REGRESSION_TEST_MAX_TOTAL_S,
            ...usageLimitBudgets,
        },
        schemas: withoutSchemaFileMetadata(withoutKbSchemaFields(kbOff, {
            plannerReport,
            planReviewerVerdict,
            streakAssignment,
            harvesterReport,
            deployerReport,
            regressionReport,
            integReport,
            finalVerdict,
            reviewerVerdict,
            doerReport,
        })),
        isNoMutationDispatchFailure,
        invalidateAllBeadsCache,
        // The named steps role-policies.mjs records for a row, implemented
        // once here rather than per role: each is resolved from the POLICY the
        // engine is executing (its persona, the member it already resolved),
        // so adding a role that records the same step needs no new wiring.
        steps: {
            // The report's kb_captures/kb_promotions, executed through the same
            // kbWork path every capturing role uses. The persona names the KB
            // role and the engine hands back the member it dispatched, so this
            // one implementation serves the harvester, the doer, the per-round
            // reviewer and the final review alike.
            'kb-apply': async ({ policy, value, member, opts }) => {
                // `member` is the member the engine dispatched: it names the
                // repository the writes belong to, and kbWork routes them to
                // that repository's kb_maintainer.
                await kbWork.apply(policy.agentType, member, value);
                // One [kb-usage] line per doer/reviewer dispatch, and the
                // per-entry counts behind it (kb-usage.mjs). Telemetry only:
                // it never fails the dispatch and never calls a KB write.
                if (KB_USAGE_ROLES.has(policy.agentType)) {
                    recordKbUsage({ sprintState, policy, value, member, opts });
                }
            },
            // deploy.md's active-sprints gate stops for a FOREIGN reservation,
            // so a deployer prompt that does not state this sprint's OWN
            // reservation id makes the deploy treat the sprint as a stranger
            // and refuse to proceed. Verified here rather than assumed: the
            // prompt is assembled from several pieces, and a silent drop
            // manifests only as a mysteriously stalled deploy.
            // A CHANGES_NEEDED verdict with both reopenIds and newTasks empty
            // is self-contradictory: there is nothing for the orchestrator to
            // act on, so it can only accumulate toward stall-abort. Rejecting
            // it here (rather than at the call site) is what lets
            // retry.retryOnInvalidResult spend the ladder's OWN remaining
            // attempt on a fresh review. A verdict the engine itself
            // fabricated is exempt -- it is marked dispatchFailed and stands
            // for an infrastructure failure, not the reviewer contradicting
            // itself.
            // Claim once per streak turn, INSIDE the bracket so the claim is
            // made against the remote state the pre-dispatch D-pull just
            // brought in (role-policies.mjs's PRE_DISPATCH_STEPS_IN_BRACKET).
            // The streak's bead list is per-dispatch runner state, so the row
            // names the step and the call site supplies the work -- the same
            // discipline as a policy naming a member by binding.
            'claim-beads-batched': async ({ opts }) => {
                if (typeof opts.claimBeads !== 'function') {
                    throw new Error(
                        "dispatch: the 'claim-beads-batched' step needs opts.claimBeads -- the streak's bead list " +
                        'is per-dispatch runner state the engine cannot know.'
                    );
                }
                await opts.claimBeads();
            },
            // Never trust a doer's own success claim: verify via `bd show` that
            // the assigned beads really closed. Recorded in TWO placements, and
            // the placement decides what it means. As a preDispatch step on the
            // RESUME it is a SHORT-CIRCUIT: a turn-exhausted streak whose beads
            // are all already closed is a success that merely missed its VERIFY
            // checkpoint, and resuming it would spend a dispatch on a session
            // with nothing left to do. As a postResult step it is the
            // attribution input the caller reads back off `stepResults`.
            'verify-streak-closed': async ({ phase, opts }) => {
                if (typeof opts.verifyStreakClosed !== 'function') {
                    throw new Error(
                        "dispatch: the 'verify-streak-closed' step needs opts.verifyStreakClosed -- the streak's " +
                        'bead list is per-dispatch runner state the engine cannot know.'
                    );
                }
                const unclosed = await opts.verifyStreakClosed(phase);
                if (phase !== 'preDispatch') return unclosed;
                return unclosed.length === 0 ? { shortCircuit: true, value: null } : undefined;
            },
            'reviewer-contract-guard': ({ value }) => {
                if (!isReviewerContractViolation(value)) return undefined;
                return {
                    rejected: true,
                    // Worded so the engine's own "result rejected (<reason>)"
                    // line still names this as a contract violation: that
                    // phrase is what an operator scans the log for.
                    reason: 'contract violation: CHANGES_NEEDED with empty reopenIds AND empty newTasks -- nothing for the orchestrator to act on',
                };
            },
            'sprint-self-id-in-prompt': ({ opts }) => {
                if (typeof opts.prompt === 'string' && opts.prompt.includes(sprintSelfId)) return;
                throw new Error(
                    "dispatch: the deploy prompt does not state this sprint's own reservation id " +
                    `(${sprintSelfId}) -- deploy.md's active-sprints gate would treat this sprint's own ` +
                    'reservation as a foreign one and stop.'
                );
            },
        },
    };

    // Scope discovery (`bdListScoped`) and the shared full-DB fetch
    // (`fetchAllBeadsShared`) are provided by the beads-scope.mjs client
    // destructured at the top of this function, alongside the `command`/
    // `phase` wrappers that invalidate its snapshot. See that module for the
    // in-memory BFS scope rule (`bd list --parent` cannot express it: it takes
    // one id per invocation and is single-level only) and for the snapshot
    // invalidation contract.

    // decomposedParentIds() / readyLeafBeads() come from the beads-scope
    // client (destructured above). A decomposed bead (any scope member that is
    // someone's `--parent`, children of ANY status) is never seeded to a doer
    // even when bd's own `--ready` reports it -- the check is STRUCTURAL, not
    // an issue_type check (GRAPH-SEMANTICS.md). A bead stays a parent even if
    // a beads merge later drops its parent-child links; it stops being one only
    // when its children are deleted or moved to another parent (see
    // parent-link-guard.mjs).

    // Bead ids the PRE-LAUNCH rule (reclaimStaleInProgress below) must never
    // touch again this run: every id it has already reclaimed, and every id a
    // doer of this run was dispatched on (added after each Develop round).
    // From then on any claim of that bead is this run's own (or a later
    // actor's), and only the in-run tracker (reclaimInRunOrphanedClaims) may
    // re-lane it, under its own rules (claimed-elsewhere, completed work, its
    // re-dispatch cap). started_at cannot draw that line: bd keeps a bead's
    // FIRST claim stamp on every re-claim, so this run's own claim of a bead
    // that was stale at launch still reads as predating the launch. Also
    // bounds the pre-launch rule to one reclaim per bead per sprint.
    const preLaunchSettledIds = new Set();
    // Read once, on the FIRST call to reclaimStaleInProgress (the pre-sprint
    // one), from the sprint state's start stamp (createSprintState) -- the
    // same instant the KB promotion-candidate window starts at, so the sprint
    // has one start time, not two. Declared here (not at the capture site) so its
    // TDZ covers every call to reclaimStaleInProgress, including the
    // pre-sprint one.
    let sprintLaunchTime = null;

    /**
     * Reclaims 'in_progress' beads that are safe to redispatch to 'open':
     * no unmet `blocks` dependencies (nothing left to wait on), claimed
     * BEFORE this sprint incarnation's own launch time, and not in
     * preLaunchSettledIds (never reclaimed or dispatched by this run). So this
     * sprint's own work is never touched here -- a claim a failed doer of
     * THIS run left behind is reclaimed separately, by
     * reclaimInRunOrphanedClaims -- and each bead is reclaimed by this rule
     * at most once per sprint. A bead with no parseable `started_at` is
     * treated as predating this sprint (`bd update --claim` stamps
     * `started_at` on a first claim, so an absent value can only mean
     * orphaned state from something else, e.g. a bare `--status
     * in_progress`).
     *
     * THE WRITE. `bd update <id> --status open --assignee= --force
     * --if-status in_progress`, the same write reclaimInRunOrphanedClaims
     * uses: the stale assignee is cleared because a different actor's `bd
     * update --claim` refuses a bead another actor still holds (`--force` is
     * bd's documented override for that abandoned-claim case), and
     * `--if-status in_progress` makes bd refuse the write if the bead
     * changed since it was read (logged, left as is).
     *
     * `freshRead`: set when `notDoneBeads` came from the cached snapshot,
     * which can lag a cycle behind agent-made closes. The candidates are then
     * re-read with `bd show`, and only those a fresh read still shows
     * in_progress under the same assignee are written. Callers passing a
     * fresh `bd list` need no second read.
     *
     * Call sites: pre-sprint ONCE whether or not other work is ready (a stale
     * claim hides its whole `blocks` chain from `bd ready` even while
     * unrelated work is ready -- see the pre-sprint stale-claim check), and
     * per cycle only when the ready set is otherwise empty.
     *
     * KNOWN LIMIT -- this rule cannot tell an abandoned claim from a live one.
     * "Claimed before this launch" is all it knows. A bead's assignee is a bd
     * actor name, and the engine has no map from an actor to a live sprint
     * or a working human (member reservations are keyed by member, not by bd
     * actor), so no liveness gate is possible here. Specifically, it WILL
     * reopen and clear the assignee of: (a) a claim held by an
     * earlier-launched sprint that is still running, if that bead is inside
     * this sprint's scope -- only the supervisor's issue-scope overlap guard
     * prevents that, so two sprints launched directly from the CLI over
     * overlapping scope (bypassing the supervisor) can both work such a bead;
     * (b) a bead a human claimed before the launch and is still working.
     * Because the pre-sprint call is unconditional, this applies to every
     * launch, not only one with nothing ready. Each such bead is reclaimed at
     * most once per sprint (preLaunchSettledIds) and every reclaim is logged
     * with the bead id.
     *
     * Each reclaim log names the downstream beads (its `blocks` dependents)
     * the reclaim puts back on the path to ready.
     * @param {{ notDoneBeads: object[], reasonTag: string, freshRead?: boolean }} opts
     * @returns {Promise<{ reclaimedIds: string[] }>}
     */
    async function reclaimStaleInProgress({ notDoneBeads, reasonTag, freshRead = false }) {
        if (sprintLaunchTime === null) sprintLaunchTime = sprintState.startedAtMs;
        const notDoneIds = new Set(notDoneBeads.map((b) => b.id));
        let candidates = notDoneBeads.filter((b) => isPreLaunchReclaimCandidate(b, {
            notDoneIds, sprintLaunchTime, settledIds: preLaunchSettledIds,
        }));

        const reclaimedIds = [];
        if (candidates.length === 0) return { reclaimedIds };

        if (freshRead) {
            const ids = candidates.map((b) => b.id);
            const showLabel = `bd show ${ids.join(' ')} --json`;
            const fresh = parseBdJson(await command(showLabel, { member_name: backlogMember, silent: true }), showLabel);
            const { confirmed, rejected } = confirmPreLaunchCandidates(candidates, fresh);
            for (const r of rejected) {
                log(`${reasonTag}: ${r.id} looked stuck 'in_progress' with a pre-launch claim in the cached snapshot, but ${r.reason} -- not reclaiming it.`);
            }
            candidates = confirmed;
        }

        for (const bead of candidates) {
            try {
                await command(`bd update ${bead.id} --status open --assignee= --force --if-status in_progress`, { member_name: backlogMember, silent: true });
            } catch (err) {
                log(`${reasonTag}: reclaiming ${bead.id} was refused (${err.message}) -- leaving it as it is.`);
                continue;
            }
            preLaunchSettledIds.add(bead.id);
            log(`${reasonTag}: ${bead.id} is stuck 'in_progress' (started_at=${bead.started_at || 'n/a'}, assignee=${bead.assignee || 'none'}) with no unmet blockers and predates this sprint's launch -- ${freshRead ? 'confirmed by a fresh read and ' : ''}reclaimed to 'open' with its assignee cleared so the sprint can dispatch it (once per sprint; any later claim of it is this run's own).${downstreamSuffix(notDoneBeads, bead.id)}`);
            reclaimedIds.push(bead.id);
        }
        return { reclaimedIds };
    }

    /**
     * GitHub #715: re-lanes beads a failed doer of THIS run left
     * 'in_progress'. reclaimStaleInProgress() above cannot: it only reclaims
     * claims older than the sprint launch, so a doer of this run that claimed
     * a bead and then died, exhausted its resumes or returned BLOCKED left the
     * bead -- and its whole `blocks` chain -- hidden from `bd ready` for the
     * rest of the sprint, which then ended FAIL through the stall net.
     *
     * Called at the top of every cycle, before Plan. Costs NOTHING on the
     * common path: with no failed doer dispatch on record it returns before
     * any bd call. Otherwise, per candidate (./orphan-reclaim.mjs decides who
     * is one, from each bead's latest streak outcome):
     *
     *   1. FRESH READ. The cached snapshot only pre-filters; it can lag a full
     *      cycle (see beads-scope.mjs), so it never authorizes a write. The
     *      orchestrator's beads clone is D-pulled (a remote doer closes in its
     *      OWN clone) and the candidates are re-read with `bd show`. Only a
     *      bead that is STILL in_progress proceeds; one found closed is
     *      dropped from the record and never reopened.
     *   2. LIVENESS. A returned dispatch does not prove the doer session is
     *      dead (a stalled-but-alive session can outlive its dispatch), so the
     *      failed streak's doer session is STOPPED (memberSessionGuard
     *      .killIfAlive) before its bead is re-laned. Chosen over skipping
     *      reclaim for may-still-be-running failures: skipping would leave
     *      exactly those beads stuck, which is the bug.
     *   3. GUARDED WRITE. `--if-status in_progress` makes the write itself
     *      refuse a bead that closed after the fresh read (bd exits non-zero,
     *      logged, nothing changes). The stale assignee is cleared because a
     *      different doer's `bd update --claim` refuses a bead another actor
     *      still holds; `--force` is bd's documented override for exactly this
     *      abandoned-claim case.
     *
     * Claims another sprint holds are identified by the structured
     * all-beads-already-claimed failure reason on the streak outcome and are
     * never touched. A reclaimed id leaves the record and only returns when a
     * doer of this run is dispatched on it again, so a later claim of the same
     * bead by another actor is never reset. NOT a concurrency guarantee: with
     * no engine-side claim (no assignee configured) a concurrent sprint that
     * claimed the bead between this sprint's ready read and its own doer's
     * claim is indistinguishable from this run's doer here; as for the
     * pre-launch rule, only the supervisor's issue-scope overlap guard keeps
     * two sprints off the same beads. Each bead is re-laned at most
     * ORPHAN_RECLAIM_LIMIT times; a bead past the cap stays in_progress and is
     * named in the final sprint notes.
     *
     * Introduces no launch timestamp of its own: in-run orphans are found by
     * this run's own dispatch record, and the sprint keeps the single launch
     * time sprintState.startedAtMs (read only by reclaimStaleInProgress).
     * @param {{ reasonTag: string }} opts
     * @returns {Promise<string[]>} the reclaimed bead ids
     */
    async function reclaimInRunOrphanedClaims({ reasonTag }) {
        if (!orphanClaims.hasFailed()) return [];
        const snapshotBeads = await fetchAllBeadsShared();
        const { candidates, newlyCappedIds } = orphanClaims.candidates(snapshotBeads);
        if (newlyCappedIds.length > 0) {
            log(`${reasonTag}: ${newlyCappedIds.length} bead(s) a failed doer of this run left 'in_progress' already hit the re-dispatch cap (limit ${orphanClaims.limit}) and are left as they are -- needs human investigation: ${newlyCappedIds.join(', ')}.`);
        }
        if (candidates.length === 0) return [];

        const settleShell = await resolveSettleShell({ args, member: backlogMember, log, sprintState });
        await gitSync.syncBeadsBefore(backlogMember, { fatal: true, settle: buildSettleCallback(backlogMember, { command, log, shell: settleShell }) });
        const ids = candidates.map((c) => c.id);
        const showLabel = `bd show ${ids.join(' ')} --json`;
        const fresh = parseBdJson(await command(showLabel, { member_name: backlogMember, silent: true }), showLabel);
        const freshStatusById = new Map((Array.isArray(fresh) ? fresh : []).map((b) => [b.id, b.status]));

        const confirmed = [];
        for (const c of candidates) {
            const status = freshStatusById.get(c.id);
            if (status === 'in_progress') {
                confirmed.push(c);
                continue;
            }
            if (status === 'closed') orphanClaims.forget(c.id);
            log(`${reasonTag}: ${c.id} looked orphaned 'in_progress' in the cached snapshot but a fresh read shows '${status || 'unknown'}' -- not reclaiming it.`);
        }
        if (confirmed.length === 0) return [];

        const doerMembers = [...new Set(confirmed.map((c) => c.doerMember).filter(Boolean))];
        for (const member of doerMembers) {
            log(`${reasonTag}: stopping any still-running session on doer member '${member}' before re-laning the bead(s) its failed streak left 'in_progress'.`);
            await memberSessionGuard.killIfAlive(member);
        }

        const reclaimedIds = [];
        for (const c of confirmed) {
            try {
                await command(`bd update ${c.id} --status open --assignee= --force --if-status in_progress`, { member_name: backlogMember, silent: true });
            } catch (err) {
                log(`${reasonTag}: re-laning ${c.id} was refused (${err.message}) -- leaving it as it is.`);
                continue;
            }
            const attempt = orphanClaims.markReclaimed(c.id);
            log(`${reasonTag}: ${c.id} was left 'in_progress' by a failed doer streak of this run (member '${c.doerMember || 'unknown'}') -- confirmed by a fresh read and reclaimed to 'open' so it is dispatched again this sprint (attempt ${attempt}/${orphanClaims.limit}).${downstreamSuffix(snapshotBeads, c.id)}`);
            reclaimedIds.push(c.id);
        }
        return reclaimedIds;
    }

    /**
     * The review diff base SHA for `member` (see resolveReviewMergeBase in
     * git-topology.mjs). Shared by the per-round reviewer and Final Review.
     * @param {string} member
     * @returns {Promise<string>}
     */
    function reviewMergeBaseFor(member) {
        return resolveReviewMergeBase({
            command, member, baseBranch: validated.baseBranch, branch: validated.branch,
            log, onAuthFailure, resolveMemberProvider: resolveMemberVcsProvider,
        });
    }

    /**
     * The degraded verdict for a review round whose diff base could not be
     * computed: the reviewer policy's own synthesized-verdict degrade (same
     * shape, note template and dispatchFailed marker),
     * applied without dispatching the reviewer.
     * @param {Error} err
     */
    function degradedReviewForReviewBase(err) {
        const reviewerPolicy = policyFor('reviewer');
        const d = reviewerPolicy.degrade;
        log(
            `Reviewer: review diff base failed, degrading (${d.kind}) -- the reviewer was NOT dispatched this round ` +
            `and no fallback to the local '${validated.baseBranch}' branch was used: ${err.message}`
        );
        const note = d.noteTemplates.dispatch.replace(/\{(message|name)\}/g, (_, f) => (f === 'name' ? err.name : err.message));
        return { ...d.synthesized, [d.notesField]: note, ...(d.marker ? { [d.marker]: true } : {}) };
    }

    // The previous review round's verdict and the cycle it belongs to; only
    // used when the next dispatch is in the same cycle.
    let priorReviewFindings = null;

    /**
     * Dispatches one reviewer round and returns its schema-validated verdict.
     * Shared by the per-round Develop/Review dispatch and the Cycle Evaluation
     * re-review so both apply the same contract rule: a `CHANGES_NEEDED`
     * verdict with empty `reopenIds` AND empty `newTasks` is schema-legal but
     * self-contradictory (nothing for the orchestrator to act on). The SAME
     * dispatch is retried once; if the contradiction repeats this throws
     * `ReviewerContractViolationError` rather than returning a verdict that
     * would silently accumulate toward stall-abort as legitimate no-progress.
     * @param {{ beadIds: string[], acceptanceCriteriaJson: string }} opts
     * @returns {Promise<{ verdict: string, notes: string, reopenIds: string[], reopenReasons: Record<string, string>, reopenRefused: string[], replanIds?: string[], newTasks: object[] }>}
     */
    // roundTier: the per-round review's tier (tier-policy.mjs roleTier
    // 'reviewer-round'); absent = the dispatch context's 'reviewer' tier, the
    // final review's (a scope-wide re-review).
    async function dispatchReview({ beadIds, acceptanceCriteriaJson, roundTier }) {
        const reviewerPool = getMembersForRole(ROLE_REVIEWER);
        // The diff range the reviewer is told to use: the fork point of the
        // sprint branch from a freshly fetched origin/<base>, computed on the
        // reviewer's own member. Throws (fails the review loudly) rather than
        // ever falling back to the member's possibly stale local base branch.
        //
        // A GitSyncError here (fetch/merge-base failed after runGitStep's own
        // retry and auth self-heal) degrades the ROUND exactly like the
        // reviewer ladder's own read-side sync failure does: the reviewer is
        // NOT dispatched (never with a wrong range), the round is recorded as a
        // synthesized CHANGES_NEEDED marked dispatchFailed (counts toward the
        // stall budget, not a contract violation), and its session is not
        // resumed by the next round. Anything else still propagates.
        let mergeBaseSha;
        try {
            mergeBaseSha = await reviewMergeBaseFor(reviewerPool[0]);
        } catch (err) {
            if (!(err instanceof GitSyncError)) throw err;
            return normalizeReviewerVerdict(degradedReviewForReviewBase(err), { log });
        }
        // apra-fleet-0ef: fetch the INFERRED entries this reviewer may promote
        // and hand them to it in the prompt. The list is the reviewer's only
        // source of promotable ids: without it `kb_promotions` comes back empty
        // every round. Read from the reviewer's
        // repository kb_maintainer -- the session every KB write is routed to,
        // so the one holding this sprint's captures -- and best-effort: a
        // cold KB must not fail the review.
        const kbCandidates = await kbWork.promotionCandidates(reviewerPool[0]);
        // Re-verification rows (reverify: true) are logged by kbWork itself.
        const kbInferredCount = kbCandidates.filter((e) => !(e && e.reverify === true)).length;
        if (kbInferredCount > 0) {
            log(`[kb-work] offering ${kbInferredCount} INFERRED entr(ies) to the reviewer for promotion.`);
        }
        // No demotion candidates here: they are offered at the FINAL review
        // only (see phases/final-review.mjs and kbWork.demotionCandidates).
        // What the KB knows about the beads UNDER REVIEW, not just whatever the
        // sprint-start prime happened to surface. Falls back to the primed set
        // when the query returns nothing (a KB with no matching rows yet).
        const reviewerKbBlock = await kbInjection.blockFor({
            role: ROLE_REVIEWER,
            member: reviewerPool[0],
            context: { ...kbSprintContext, beadIds, beadTitles: kbBeadTitles(beadIds) },
            captureChannel: true,
        });
        // A full-cycle review can genuinely exhaust the fleet's default turn
        // budget, and a fresh retry deterministically hits the same wall. Make
        // the budget explicit and, on max_turns exhaustion, RESUME the same
        // session at a doubled budget: the session already holds the full
        // review context, so a continue-nudge finishes the job instead of
        // restarting it.
        // apra-fleet-3swo.5.7: the per-round reviewer ladder -- its dispatch,
        // its read-side git-sync bracket, its max_turns-exhaustion resume at
        // doubled turns, its two-attempt budget, its auth self-heal, its
        // CHANGES_NEEDED degrade and its contract-violation retry -- is now the
        // 'reviewer' row of fleet-sprint/role-policies.mjs.
        //
        // TWO things about this ladder are worth naming, because both are
        // recorded as data rather than written out here:
        //
        //  1. The reviewer routes to the reviewer POOL HEAD, not to the
        //     reviewer ROLE member the final review uses. That is a
        //     'pool-head'-kind member, which the engine cannot resolve on its
        //     own -- it arrives as the `reviewerPool[0]` binding below.
        //
        //  2. The contract guard shares the ladder's attempt budget. A
        //     CHANGES_NEEDED verdict with both reopenIds and newTasks empty is
        //     self-contradictory (nothing for the orchestrator to act on) and
        //     must never be treated as an ordinary "more work needed" round.
        //     It is a postResult STEP that rejects the result, and
        //     retry.retryOnInvalidResult is what spends a second whole review
        //     on it rather than a nudge -- a verdict that contradicts itself
        //     cannot be repaired in place. Once the budget is spent the caller
        //     gets a ReviewerContractViolationError, never a fabricated verdict.
        const reviewOutcome = await dispatchRole(dispatchCtx, 'reviewer', {
            // The beads under review, for the per-dispatch [kb-usage] line.
            usageBeadIds: Array.isArray(beadIds) ? beadIds : [],
            prompt: buildReviewerPrompt({
                beadIds,
                acceptanceCriteriaJson,
                baseBranch: validated.baseBranch,
                branch: validated.branch,
                mergeBaseSha,
                goal: validated.goal,
                kbCandidates,
                kbBlock: reviewerKbBlock,
                priorRoundFindings: priorReviewFindings && priorReviewFindings.cycle === cycle
                    ? priorReviewFindings.verdict : undefined,
            }),
            // Restate the review scope: a resumed dispatch replaces the
            // delivered prompt artifact, so the scope must be repeated inline.
            resumePrompt:
                'Continue your review exactly where you left off in this same session -- do not restart or re-read the diff from scratch. ' +
                // apra-fleet-s6d: same empty-beadIds case as buildReviewerPrompt
                // -- a scope-wide re-review has no ids to restate, and "bead
                // id(s) under review  on branch..." reads as a dropped value.
                `Your scope, restated so a resumed dispatch never loses it: `
                + (Array.isArray(beadIds) && beadIds.length > 0
                    ? `bead id(s) under review ${beadIds.join(', ')} `
                    : `the entire sprint scope (no individual bead ids -- you are judging whether the sprint as a whole is complete) `)
                + `on branch ${validated.branch}, diff range ${mergeBaseSha}..${validated.branch} (use exactly this range for git diff and git log). ` +
                'Finish evaluating the remaining acceptance criteria and return your final verdict now.',
            roleLabel: 'Reviewer',
            resumeLabel: `Review (resume, max_turns=${secondaryMaxTurns('reviewer')})`,
            // The reviewer pool head is a runner-local value; the policy names
            // it by binding and the engine resolves it from here.
            bindings: { 'reviewerPool[0]': reviewerPool[0], ...(roundTier ? { fixedTier: roundTier } : {}) },
            // Every review round is a FRESH session (the policy's resumeArg is
            // fresh-session): resuming the prior round's session started rounds
            // 2-3 at 200k+ tokens of context. The prior round's findings reach
            // this fresh session through `priorRoundFindings` in the prompt.
            // The max_turns-exhaustion resume still continues the exhausted
            // dispatch's OWN session by explicit id (`resume: "<sessionId>"`,
            // never `resume: true`) -- an in-dispatch continuation.
            onResultRejected: (reason) => new ReviewerContractViolationError(
                `Reviewer returned CHANGES_NEEDED with empty reopenIds AND empty newTasks twice in a ` +
                `row (cycle ${cycle}) -- a self-contradictory verdict with nothing for the ` +
                `orchestrator to act on. Refusing to let this silently accumulate toward stall-abort.`,
                { cycle, notes: reason }
            ),
        });
        // Deliberately NO log() dump of the verdict here. Every path that
        // reaches this line already produced an activity row with the identical
        // content: agent() emits the schema-validated output verbatim on the
        // standard AGENT row (src/viewer/index.mjs), and each failure fallback
        // logs next to where the verdict is built. A second log() would render a
        // duplicate row. The same rule holds at every post-dispatch site in this
        // file, so every agent dispatch renders uniformly through its one AGENT
        // row.
        //
        // A degraded round counts toward the bounded stall-abort budget like
        // every other role's dispatch failure -- it is NOT a reviewer contract
        // violation, which is what the dispatchFailed marker records.
        // The round's confirmations go to the bible on each repository's
        // kb_maintainer: G-pull, kb_bible_commit, G-push. Covers both callers
        // (the per-round review and the scope-wide re-review); a round with
        // no confirmations makes no call. Never throws.
        if (typeof kbWork.commitRound === 'function') await kbWork.commitRound(`review C${cycle}`);
        // Remember this round's verdict (a genuine one only -- a degraded
        // dispatch-failure carries no findings) for the next round of THIS
        // cycle's fresh reviewer prompt.
        // The verdict boundary: reopenIds entries arrive as bead id strings
        // (one-release compatibility) or {id, reason} objects. Normalize them
        // ONCE here, for the per-round review and the Re-Review alike, so
        // every downstream consumer (contract checks, foldReplanIds, the
        // NEEDS-DECISION reopen entry, below-goal accounting, per-bead
        // feedback, the prior-round prompt render) sees plain string ids,
        // with each id's reason in the parallel reopenReasons map. A refused
        // entry is logged SKIPPED here and never reopened.
        const reviewValue = normalizeReviewerVerdict(reviewOutcome.value, { log });
        if (reviewValue && !reviewValue.dispatchFailed) {
            priorReviewFindings = { cycle, verdict: reviewValue };
        }
        return reviewValue;
    }

    // The sprint branch must be git-ensured on EVERY member that will operate
    // on it, not just the orchestrator: doers round-robin across the doer pool,
    // the reviewer runs from the reviewer pool, and every other role dispatched
    // through withGitSync's shared bracket (planner, plan-reviewer, deployer,
    // integ-test-runner, regression-test-runner, harvester -- see that bracket's
    // own doc comment a few hundred lines up) gets a pre-dispatch G-pull that
    // ASSUMES the correct branch is already checked out. On a real multi-member
    // fleet each role can resolve to its own independent checkout, so ensure on
    // the union of every role's member pool before the first doer round -- not
    // just doer/reviewer.
    //
    // Without this, a role pinned via roleMap to a member that was never
    // branch-ensured (e.g. deployer isolated onto its own machine, per the
    // fleet-supervisor skill's own recommended layout) can pass its G-pull's
    // `git merge --ff-only origin/<branch>` silently: a fast-forward merge does
    // not care what branch HEAD is currently on, only that HEAD is an ancestor
    // of the fetched tip. If that member happens to be sitting on a branch
    // (e.g. main) that is still fast-forward-compatible with the sprint branch,
    // the merge succeeds and silently advances THAT branch's pointer instead of
    // checking out/creating a correctly-named local branch -- the deploy/test
    // dispatch still gets the right code, but the member's local branch bookkeeping
    // ends up mislabeled. See apra-fleet-ivxi/u1qw/69pp sprint run
    // (fleet-sprint/ivxi-u1qw-69pp), where fleet-win-deploy's local `main`
    // silently absorbed the sprint branch's commits this way.
    //
    // SUPPORTED-TOPOLOGY NOTE: there is no cross-member bd/git sync layer here.
    // Every `bd` command below runs against the backlog member's beads DB
    // and a doer's own `bd close` runs against its member's DB, which only
    // coheres when all members share one workspace/DB (or there is a single
    // member). bin/cli.mjs enforces that via checkMemberTopology() before the
    // sprint starts; this ensure-everywhere is the git half of the same "every
    // member starts from the same state" guarantee. See docs/architecture.md
    // "Multi-member topology (fleet-sprint)".
    // apra-fleet: backlogMember is deliberately NOT included here -- the
    // orchestrator role issues only bd/Dolt commands (never git), and a
    // shared/unreservable backlog member used across concurrent sprints
    // cannot be checked out onto N different branches at once. If an operator
    // explicitly role-maps a dispatch member (doer/reviewer/planner/etc.) as
    // orchestrator too, that member is still included below via its dispatch
    // role, so the ensure-everywhere guarantee is unaffected for that case.
    const branchEnsureMembers = computeBranchEnsureMembers(getMembersForRole, context.kbMaintainers, backlogRoleMapMembers);

    // Read the requirementsFile (if any) once, up front, so its content can
    // be threaded into every Plan-phase planner prompt.
    // A missing/unreadable file is a warning, not a fatal error -- the
    // planner prompt notes the omission and the sprint proceeds without it.
    let requirementsContent = null;
    if (validated.requirementsFile) {
        try {
            requirementsContent = await fs.readFile(validated.requirementsFile, 'utf-8');
        } catch (err) {
            log(`Warning: could not read requirementsFile '${validated.requirementsFile}': ${err.message}`);
            requirementsContent = null;
        }
    }

    // Pre-flight beads-health gate: runs the D-pull probe BEFORE any setup
    // mutation (the branch-ensure loop's fetch/checkout just below), so a
    // diverged orchestrator beads clone is caught and reported -- naming the
    // workspace path, conflicting table(s), and remediation -- while the sprint
    // has still mutated nothing. This is the first fleet dispatch of the run.
    // Routed through the single dolt-sync module (apra-fleet-417.2.1):
    // readinessGate (apra-fleet-417.5 rename of healthGate) selects the
    // pre-flight variant of the BEFORE bracket.
    // Thread the backlog member's REGISTERED shell into dolt-settle,
    // guarded on args.callTool the same way the pre-dispatch bracket is
    // (apra-fleet-7dir.24).
    // Provider match: the backlog member raises the PR (and its credential is
    // what any setup self-heal would mint), so a member registered for a
    // provider other than the one serving the sprint repository fails HERE,
    // naming both, before any dispatch could mint the wrong provider's
    // credential. The origin is read on the same git-capable member Publish
    // PR reads it on. Needs the fleet API (args.callTool) for the registry.
    await assertPrMemberProviderMatchesRepo({
        callTool: args && args.callTool,
        command,
        member: backlogMember,
        remoteMember: getMemberForRole('harvester'),
        log,
    });

    const preflightSettleShell = await resolveSettleShell({ args, member: backlogMember, log, sprintState });
    // flattenRecovery: a clone whose beads remote was flattened (no common
    // ancestor) is re-bootstrapped here, loudly, keeping a backup -- or the
    // launch is refused when the clone holds unpushed work
    // (beads-flatten-recovery.mjs). Commands built per member OS/shell.
    await gitSync.syncBeadsBefore(backlogMember, { readinessGate: true, flattenRecovery: memberSeCommands, settle: buildSettleCallback(backlogMember, { command, log, shell: preflightSettleShell }) });

    // One-time is_blocked repair on every beads-reading clone, now that all of
    // them are set up and pulled: a bd 1.3 schema migration can mark unblocked
    // beads blocked, hiding them from `bd ready`. Marker-recorded per clone,
    // a failure only warns (see ensureBlockedRecomputed).
    await (context.ensureBlockedRecomputed ?? ensureBlockedRecomputed)({ command, members: beadsSetupMembers, memberShell: memberSeCommands, log });

    // =======================
    // 0. Git Setup: ensure the sprint branch exists off base_branch
    // =======================
    // First GIT dispatch of the run -- runs before any bd/agent activity so
    // the whole sprint develops on `branch`, branched from `base_branch`.
    // The phase body lives in ./phases/ensure-sprint-branch.mjs
    // (apra-fleet-3swo.6.2), which receives its state explicitly instead of
    // closing over the locals above.
    await runEnsureSprintBranchPhase({
        command, log, group, phase, endGroup, publishState,
        branchEnsureMembers, validated,
        onAuthFailure: args && typeof args.callTool === 'function'
            ? createAppSignInRenewal({ callTool: args.callTool, command, log })
            : undefined,
    });

    // NON-DESTRUCTIVE re-ensure of the sprint branch on every member: an agent
    // on any member can check something else out between cycles, so the "every
    // member is on the sprint branch" invariant has to be re-asserted rather
    // than assumed. Deliberately a plain `git checkout <branch>`, NOT the
    // initial `checkout -B <branch> origin/<base>`: once doers have committed
    // sprint work, resetting to base would discard it. failSoft, so a member
    // that cannot re-checkout never kills the sprint. A truly divergent
    // multi-member fleet is refused up front by checkMemberTopology() in
    // bin/cli.mjs, which is what makes this cheap guard sufficient.
    async function reEnsureBranchOnMembers() {
        for (const member of branchEnsureMembers) {
            await command(
                `git checkout ${validated.branch}`,
                {
                    member_name: member,
                    silent: true,
                    failSoft: true,
                    label: `Re-ensure sprint branch '${validated.branch}' checked out on member '${member}'`,
                }
            );
        }
    }

    // Keeps the dashboard UI updated with real bd data. publishState carries
    // sprintTasks only -- everything under this sprint's target scope,
    // re-fetched fresh every call, so beads added mid-run appear on the next
    // refresh with no separate wiring. The per-sprint fleet-sprint viewer
    // shows sprint progress only; project-wide backlog exploration is the
    // supervisor UX's job, not this one's (apra-fleet-eft.89.2). A failed
    // sprint-tree query returns early and publishes nothing at all this
    // round.
    async function updateDashboard() {
        let sprintTasks = [];
        // When the sprint-tree bd fetch completed -- carried in the beads
        // payload so the viewer's progress summary reports data age, not
        // render/publish time.
        let fetchedAt = null;
        try {
            // The no-args path is required here: any non-empty rest args route
            // through a second `bd list` query, and plain `bd list` defaults to
            // open/in_progress only, so CLOSED beads would never reach the
            // dashboard's sprint tree. No-args returns the shared `bd list
            // --all` fetch filtered to scope -- every status, one query fewer.
            sprintTasks = await bdListScoped('');
            fetchedAt = new Date().toISOString();
            // Sprint-level KB hint sources for the roles whose dispatch does
            // not name its own beads (planner, deployer, test runners, ...).
            kbSprintContext.beadTitles = sprintTasks.filter((t) => t && typeof t.title === 'string').map((t) => t.title);
            kbSprintContext.closedBeadTitles = sprintTasks.filter((t) => t && t.status === 'closed' && typeof t.title === 'string').map((t) => t.title);
            kbSprintContext.beadIds = sprintTasks.filter((t) => t && typeof t.id === 'string').map((t) => t.id);
            kbSprintContext.testFiles = pathsFromText(sprintTasks.map((t) => t && t.description)).filter((p) => /test|spec/i.test(p));
            kbBeadIndex = new Map(sprintTasks.filter((t) => t && t.id).map((t) => [t.id, t]));
            // A bead whose stored `status` is 'open' but which is NOT in the
            // scope's `--ready` set is blocked. The viewer only sees stored
            // status, so without this flag a deadlocked bead renders
            // identically to a genuinely-ready one. Reuses `--ready` -- the
            // same signal dispatch decisions are based on -- rather than
            // introducing a second source of truth.
            try {
                const readyIds = new Set((await bdListScoped('--ready --json')).map((b) => b.id));
                sprintTasks = sprintTasks.map((t) => ({ ...t, ready: readyIds.has(t.id) }));
            } catch (e) {
                log(`updateDashboard: failed to compute ready/blocked badge data (non-fatal, status badges fall back to stored status): ${e.message}`);
            }
        } catch (e) {
            // Best-effort dashboard sync must never abort the sprint over a
            // transient blip, so this does not rethrow -- but it must be
            // LOGGED, or a stale/empty Beads Tasks panel is indistinguishable
            // from "just how it looks" for the whole round.
            log(`updateDashboard: failed to refresh sprint-tree panel (non-fatal, will retry next update): ${e.message}`);
            return; // sprintTasks fetch failed -- nothing to publish this round
        }

        if (typeof publishState === 'function') {
            // apra-fleet-eft.52.1.3: split the scoped tree into Sprint vs
            // Backlog SERVER-SIDE by goal membership (goal-priority band + a
            // blocks-edge exception for below-goal items wired to in-goal
            // ones). Each task carries a `placement` flag the viewer consumes
            // verbatim -- placement is never a browser-side CSS/priority
            // guess. `backlogTasks` is only added to the payload when a
            // below-goal item actually exists in scope, so a sprint whose
            // whole tree is in-goal keeps publishing sprintTasks alone (the
            // viewer/detailLookup both tolerate a missing backlogTasks key).
            const { sprintTasks: sprintPlaced, backlogTasks } = partitionByGoalMembership(sprintTasks, validated.goal);
            const payload = { sprintTasks: sprintPlaced };
            if (backlogTasks.length > 0) payload.backlogTasks = backlogTasks;
            // apra-fleet-x8r.4: plumbs the SAME two axes runner.js's own
            // completion gate (~line 8134: bdListScoped(--priority-max=
            // goalMax) MINUS decomposedParentIds()) filters on, so the
            // viewer's computeSprintProgress() required/closed counts match
            // what actually gates sprint exit -- never re-derived
            // client-side. Not `const goalMax` from the outer closure: this
            // function's FIRST call happens before that `const` initializes
            // (TDZ), so the numeric max is derived fresh here instead, from
            // the same pure goalPriorityMax() helper.
            payload.goalMax = Number(goalPriorityMax(validated.goal).slice(1));
            // sprintTasks is already this cycle's `bdListScoped('')` result
            // (any status, full scope) -- decomposedParentIds() re-derives
            // from that same no-args query, so building the set directly off
            // sprintTasks here is identical output with no extra `bd` call.
            payload.decomposedParentIds = [...new Set(
                sprintTasks.filter((b) => b && b.parent).map((b) => b.parent)
            )];
            payload.fetchedAt = fetchedAt;
            publishState('beads', payload);
        }
    }

    // Platform-agnostic existence probe, standing in for a first-class
    // fileExists fleet API. One `node -e` invocation with plain, non-nested
    // single-quoted JS literals inside a double-quoted shell argument (no
    // escaped-quote-inside-quote traps). failSoft, so a probe failure can never
    // throw and kill the sprint -- it just means "skip the dependent phase".
    // Runs on `member` -- the role member about to consume the probed file --
    // never on backlogMember: a shared/unreservable backlog member
    // carries no git checkout to probe.
    // Detailed variant: distinguishes "probe says absent" from "the probe
    // command itself failed" so a caller that must fail closed can tell them
    // apart. `exists` is false in both non-found cases.
    async function probeFileExistsDetailed(filename, member) {
        const res = await command(
            `node -e "console.log(require('fs').existsSync('${filename}') ? 'found' : 'not found')"`,
            { member_name: member, silent: true, label: `Probe for '${filename}'`, failSoft: true }
        );
        if (!res.ok) {
            log(`Probe for '${filename}' failed (treating as not-found, skipping the dependent phase): ${res.error}`);
            return { exists: false, failed: true, error: String(res.error || 'probe command failed') };
        }
        return { exists: res.output.trim() === 'found', failed: false, error: null };
    }
    async function probeFileExists(filename, member) {
        return (await probeFileExistsDetailed(filename, member)).exists;
    }

    // Defense in depth: the pre-sprint health gate above already pulled this
    // clone, but a stale orchestrator clone here would misreport every remote
    // doer's work, so pull again immediately before the verification read.
    // DoltSync.syncBefore() is a benign no-op when the clone is current and
    // when no dolt remote is configured at all.
    // Thread the backlog member's REGISTERED shell into dolt-settle,
    // guarded on args.callTool the same way the pre-dispatch bracket is
    // (apra-fleet-7dir.24).
    const verifyReadSettleShell = await resolveSettleShell({ args, member: backlogMember, log, sprintState });
    await gitSync.syncBeadsBefore(backlogMember, { fatal: true, settle: buildSettleCallback(backlogMember, { command, log, shell: verifyReadSettleShell }) });

    // Beads memory hygiene: forget token-usage memories (and retired keys)
    // before any dispatch, so `bd prime` never injects them into a session.
    // Sprint start only; one non-fatal bracketed push when anything was
    // forgotten; never throws. `context.sweepTokenMemories` is the test seam.
    await (context.sweepTokenMemories ?? sweepTokenMemories)({
        command,
        log,
        member: backlogMember,
        pushBeads: () => gitSync.syncBeadsAfter(backlogMember, { pushBeads: true }),
    });

    await updateDashboard();

    // Target visibility, checked UNCONDITIONALLY before any dispatch or bead
    // mutation: a target id that is not visible to the backlog member's bd
    // clone at all is a different problem from beads being closed/done, and one
    // valid id plus one bad id must not run a full sprint on the valid one.
    // Reuses the shared project-wide snapshot (cached; no extra bd call).
    {
        const knownTargetIds = new Set((await fetchAllBeadsShared()).map((b) => b.id));
        const invisibleTargets = targetIssues.filter((id) => !knownTargetIds.has(id));
        if (invisibleTargets.length > 0) {
            throw new PreSprintValidationError(
                `Pre-sprint validation failed: ${invisibleTargets.length} of ${targetIssues.length} target issue id(s) ` +
                `are not visible to the backlog member ('${backlogMember}')'s bd clone at all: ` +
                `${invisibleTargets.join(', ')}. This is NOT the same as those beads being closed/done -- it usually ` +
                `means they were created/updated on a different clone that was never synced to the shared Dolt remote ` +
                `(dolt-push it there first), the id is misspelled or carries the wrong prefix, or this member's clone has not picked them up yet. Scope: '${sprintFilter}'.`,
                {
                    reason: PRE_SPRINT_REFUSAL_REASONS.TARGET_NOT_VISIBLE,
                    scope: sprintFilter,
                    invisibleTargets,
                }
            );
        }
    }

    // The beads database's configured issue prefix must match the targets'
    // ids, or bd refuses every follow-up child created under them (the
    // review's findings then land in notes, silently). Repairs the one safe,
    // config-only case; warns on anything else. Never throws.
    // `context.checkBeadsPrefix` is the test seam.
    await (context.checkBeadsPrefix ?? checkBeadsPrefix)({
        command,
        member: backlogMember,
        targetIds: targetIssues,
        log,
        pushBeads: () => gitSync.syncBeadsAfter(backlogMember, { pushBeads: true }),
    });

    // readyLeafBeads(), not raw bdListScoped('--ready --json'): bd's own
    // `--ready` reports a decomposed childful target (e.g. this sprint's own
    // --issue target once it has children) as ready too, which would make
    // this pre-sprint gate never see an empty ready-set for the extremely
    // common case of "open childful target, no blockers" -- silently
    // disabling the stale-in_progress reclaim, the parent-child+blocks
    // deadlock detector/auto-repair, and the "nothing to do" hard-fail below.
    let initialBeads = await readyLeafBeads();

    // apra-fleet-jfo: a sprint whose scope has zero ready leaf work can still
    // be legitimate -- a pure-verify sprint aimed at an already-implemented
    // parent (or a target bead that is itself all-children-closed). Computed
    // once here and reused below so the "nothing to do" diagnostics never
    // misreport this as a deadlock.
    let preSprintVerifyIds = initialBeads.length === 0
        ? classifyVerifySet(await fetchAllBeadsShared(), targetIssues).verifyIds
        : [];
    if (preSprintVerifyIds.length > 0) {
        log(`Pre-sprint validation: no ready leaf beads, but ${preSprintVerifyIds.length} bead(s) are implementation-complete and routed to verify: ${preSprintVerifyIds.join(', ')}. Proceeding as a verify-only sprint.`);
    }

    // GitHub #715: pre-sprint stale-claim check, run ONCE whether or not other
    // work is ready. A bead left in_progress by an earlier run is invisible to
    // `bd ready`, and so is every bead blocked on it -- unrelated ready work
    // must not hide that whole chain for the entire sprint. The empty-ready
    // case runs the same reclaim inside the refusal block below (from a fresh
    // `bd list` it needs there anyway), so this covers every other case.
    // Pre-filters on the shared snapshot readyLeafBeads() just cached -- no
    // bd call at all unless a candidate exists -- then confirms each
    // candidate with a fresh `bd show` before writing (freshRead), because
    // the snapshot alone never authorizes a write. Same pre-launch rule and
    // concurrency caveat as reclaimStaleInProgress' doc comment.
    if (initialBeads.length > 0 || preSprintVerifyIds.length > 0) {
        const notDoneFromSnapshot = (await bdListScoped(''))
            .filter((b) => NOT_DONE_STATUS_SET.has(b.status))
            .filter((b) => !validated.assignee || b.assignee === validated.assignee);
        const { reclaimedIds: preSprintStaleReclaimedIds } = await reclaimStaleInProgress({
            notDoneBeads: notDoneFromSnapshot,
            reasonTag: 'Pre-sprint self-heal',
            freshRead: true,
        });
        if (preSprintStaleReclaimedIds.length > 0) {
            initialBeads = await readyLeafBeads();
        }
    }

    if (initialBeads.length === 0 && preSprintVerifyIds.length === 0) {
        // An empty `--ready` set is not by itself "nothing left to do": real
        // unblocked work can be deadlocked on a bead stuck in a stale
        // 'in_progress' state left by an interrupted run that never reached `bd
        // close`. `bd --ready` excludes non-'open' beads, so it cannot tell
        // "orphaned" from "actively being worked" -- but a bead whose 'blocks'
        // dependencies are ALL closed has nothing left to wait on, so its
        // status is the only thing blocking it. Reclaim exactly that case to
        // 'open' rather than requiring a manual `bd update`.
        const notDoneBeads = await bdListScoped(`--status=${NOT_DONE_STATUSES} --json`);
        const notDoneIds = new Set(notDoneBeads.map((b) => b.id));

        const unmetBlockers = (bead) => (bead.dependencies || [])
            .filter((d) => d.type === 'blocks' && notDoneIds.has(d.depends_on_id))
            .map((d) => d.depends_on_id);

        const { reclaimedIds: preSprintReclaimedIds } = await reclaimStaleInProgress({
            notDoneBeads,
            reasonTag: 'Pre-sprint self-heal',
        });
        if (preSprintReclaimedIds.length > 0) {
            initialBeads = await readyLeafBeads();
        }

        if (initialBeads.length === 0) {
            if (notDoneBeads.length === 0) {
                throw new PreSprintValidationError(
                    `Pre-sprint validation failed: No open/in-progress/blocked/deferred beads found for scope '${sprintFilter}'. Nothing to do.`,
                    { reason: PRE_SPRINT_REFUSAL_REASONS.NOTHING_TO_DO, scope: sprintFilter }
                );
            }

            // A specific deadlock shape: a `parent-child` edge one way plus a
            // `blocks` edge the other way between the SAME two beads (see
            // packages/apra-fleet-se/apra-pm/agents/_shared/GRAPH-SEMANTICS.md).
            // `bd dep cycles` does not detect it -- it does not walk
            // parent-child edges -- so it reads as "everything blocked" with no
            // actionable diagnosis. Check for it here, scoped to this sprint's
            // own not-done beads, before the generic deadlock message below.
            const byId = new Map(notDoneBeads.map((b) => [b.id, b]));
            const cyclePairs = [];
            for (const bead of notDoneBeads) {
                for (const dep of bead.dependencies || []) {
                    if (dep.type !== 'blocks') continue;
                    const other = byId.get(dep.depends_on_id);
                    const isParentChildPair = bead.parent === dep.depends_on_id
                        || (other && other.parent === bead.id);
                    if (isParentChildPair) {
                        cyclePairs.push({ blockedIssue: bead.id, blockedBy: dep.depends_on_id });
                    }
                }
            }
            if (cyclePairs.length > 0) {
                const fixCommands = cyclePairs.map((p) => `  bd dep remove ${p.blockedIssue} ${p.blockedBy}`);
                const cycleMessage =
                    `Pre-sprint validation failed: scope '${sprintFilter}' is deadlocked by ${cyclePairs.length} ` +
                    `parent-child + blocks cycle(s) (a bead has a 'blocks' dependency on its own --parent ` +
                    `ancestor/descendant, which fully blocks both beads even though 'bd dep cycles' will not ` +
                    `flag it). Fix by removing the offending 'blocks' edge(s):\n${fixCommands.join('\n')}`;

                // This shape is mechanically repairable -- the block above
                // already computed the precise edge(s) to remove -- so
                // auto-repair (one pass, no loop, no Planner dispatch) instead
                // of only throwing a diagnosis. A failed repair falls back to
                // the throw; it is never silently swallowed.
                try {
                    for (const pair of cyclePairs) {
                        await command(`bd dep remove ${pair.blockedIssue} ${pair.blockedBy}`, { member_name: backlogMember, silent: true });
                        log(`Pre-sprint auto-repair: removed the 'blocks' edge between ${pair.blockedIssue} and ${pair.blockedBy} (parent-child + blocks cycle) -- auto-removed via bd dep remove.`);
                    }
                } catch (repairErr) {
                    throw new PreSprintValidationError(
                        `${cycleMessage}\n\n(Auto-repair attempt itself failed: ${repairErr.message})`,
                        {
                            reason: PRE_SPRINT_REFUSAL_REASONS.CYCLE_REPAIR_FAILED,
                            scope: sprintFilter,
                            cyclePairs,
                            cause: repairErr,
                        }
                    );
                }

                initialBeads = await readyLeafBeads();
                // Repair didn't unblock anything further -- one pass only, so
                // fall through to the existing generic deadlock diagnostics
                // below (do not loop, do not repair twice) when still empty.
                // Otherwise the sprint continues normally with the now-ready
                // beads, skipping the generic diagnostics entirely.
            }

            if (initialBeads.length === 0) {
                // apra-fleet-pel2: the verify routing above came from the
                // run's cached snapshot, which another process's `bd close`
                // never invalidates; the fresh notDoneBeads read can already
                // see those closes (e.g. a concurrent sprint closing the last
                // child of a shared parent). Re-classify on a snapshot taken
                // after that read so routing and readiness agree before
                // calling this a deadlock.
                invalidateAllBeadsCache();
                preSprintVerifyIds = classifyVerifySet(await fetchAllBeadsShared(), targetIssues).verifyIds;
                if (preSprintVerifyIds.length > 0) {
                    log(`Pre-sprint validation: no ready leaf beads, but ${preSprintVerifyIds.length} bead(s) are implementation-complete and routed to verify: ${preSprintVerifyIds.join(', ')}. Proceeding as a verify-only sprint.`);
                }
            }

            if (initialBeads.length === 0 && preSprintVerifyIds.length === 0) {
                const diagnostics = notDoneBeads.map((b) => {
                    const blockers = unmetBlockers(b);
                    return blockers.length > 0
                        ? `  - ${b.id} [${b.status}] -- blocked by: ${blockers.join(', ')}`
                        : `  - ${b.id} [${b.status}] -- unblocked but status excludes it from --ready`;
                });
                throw new PreSprintValidationError(
                    `Pre-sprint validation failed: No ready beads found for scope '${sprintFilter}', and ${notDoneBeads.length} ` +
                    `not-done bead(s) remain deadlocked:\n${diagnostics.join('\n')}`,
                    {
                        reason: PRE_SPRINT_REFUSAL_REASONS.DEADLOCKED,
                        scope: sprintFilter,
                        deadlockedIds: notDoneBeads.map((b) => b.id),
                    }
                );
            }
        }
    }

    // GitHub #717: a bead whose only unmet `blocks` dependencies are
    // verify-routed beads (all children closed; only the Integration Test
    // phase closes them) can never become ready while that phase cannot run
    // -- no integ-test-playbook.md or no deploy.md. Runs AFTER the pre-sprint
    // stale-claim reclaim above, from the shared snapshot those reads already
    // fetched (no extra bd call on the common path); the two runbook probes
    // run only when the shape exists. A goal-priority bead in that shape stops
    // the sprint here, before any cycle is paid for, with a diagnosis naming
    // the bead, its blockers and the exact fix; a below-goal one only warns.
    // Diagnose only: the DAG is never rewritten.
    {
        const allForVerifyBlock = await fetchAllBeadsShared();
        const { verifyIds: verifyIdsForBlockCheck } = classifyVerifySet(allForVerifyBlock, targetIssues);
        const blockedByVerify = findVerifyBlockedBeads(await bdListScoped(''), allForVerifyBlock, verifyIdsForBlockCheck);
        if (blockedByVerify.length > 0) {
            const hasDeployPreSprint = await probeFileExists('deploy.md', getMemberForRole('deployer'));
            const hasPlaybookPreSprint = await probeFileExists('integ-test-playbook.md', getMemberForRole('integ-test-runner'));
            const cause = integBlockCause({ hasPlaybook: hasPlaybookPreSprint, hasDeploy: hasDeployPreSprint });
            if (cause) {
                const { atGoal, belowGoal } = partitionByGoal(blockedByVerify, goalPriorityMax(validated.goal));
                if (belowGoal.length > 0) {
                    log(`Pre-sprint validation: WARNING -- ${buildVerifyBlockDiagnosis({ blocked: belowGoal, cause })} These bead(s) are below goal priority ${validated.goal}, so the sprint is not stopped for them.`);
                }
                if (atGoal.length > 0) {
                    throw new PreSprintValidationError(
                        `Pre-sprint validation failed: ${buildVerifyBlockDiagnosis({ blocked: atGoal, cause })}`,
                        {
                            reason: PRE_SPRINT_REFUSAL_REASONS.VERIFY_BLOCKED,
                            scope: sprintFilter,
                            details: { cause, blocked: atGoal },
                        }
                    );
                }
            }
        }
    }

    // =======================
    // Goal-priority exit condition + stall-abort bookkeeping
    // =======================
    //
    // `goalMax` is the worst ('Pn' with the highest n) priority tier named in
    // the sprint's `goal`. The real completion check below is "zero
    // NOT_DONE_STATUSES beads in scope at or above (numerically <=) this
    // priority", NOT "bd list --ready returned []".
    const goalMax = goalPriorityMax(validated.goal);

    // Every bead id this sprint has handed to a doer (dispatched; a doer's
    // close is a subset). The reviewer-reopen goal-scope guard never defers a
    // bead in this set -- the sprint's own commits for it are on the branch,
    // so a reopen of it is the sprint repairing its own work (see
    // isDeferredScopeReopen in beads-transitions.mjs). Passed explicitly to
    // every verdict site: Review, Re-Review and Final Review.
    const workedOnBeadIds = new Set();

    // GitHub #715: the run-scoped "dispatched to a doer this run" record, by
    // each bead's LATEST streak outcome. See ./orphan-reclaim.mjs for the
    // rules and reclaimInRunOrphanedClaims() for the fresh-read/stop/write.
    const orphanClaims = createOrphanClaimTracker();

    // The develop loop's ready set: readyLeafBeads() minus below-goal beads
    // that neither (transitively) block an open in-goal bead nor were already
    // dispatched by this sprint (see partitionReadyByGoal in beads-scope.mjs).
    // Used by every Develop/Review-loop readiness read -- the per-cycle seed,
    // the per-round streak input and the round-loop "still open" check -- so
    // an excluded bead can neither be dispatched nor keep the loop spinning.
    // The completion gate needs no change: it already counts only beads at or
    // above goal priority, so an excluded bead never holds the sprint open.
    // Pre-sprint validation keeps the unfiltered readyLeafBeads(): its
    // deadlock diagnosis is about the graph, not about goal membership.
    //
    // Set-aside v2 (all in-memory over the same scope read, no extra bd call):
    //   - a bead that WAITS after a BLOCKED report (sprintState.waitingIds)
    //     is held while any prerequisite of it is still open;
    //   - lane order is a prerequisite: a laned bead whose lower-order
    //     lane-mate is open and not itself dispatchable this round is held
    //     (holdBackByLaneOrder). Set-aside and publish-blocked beads stay in
    //     the returned list (phases/develop.mjs excludes them and the
    //     start-of-round check reads them) but never count as "ahead" of a
    //     lane-mate.
    // A hold line is logged whenever it changes.
    const loggedBelowGoalExclusions = new Set();
    // Containers whose ignored lane metadata was already logged this run.
    const loggedIgnoredLaneContainers = new Set();
    let lastDispatchHoldLog = '';
    async function dispatchableReadyLeafBeads() {
        const [ready, scopeAll] = await Promise.all([readyLeafBeads(), bdListScoped('')]);
        const setAsideMap = sprintState.doctorBlockedIds instanceof Map ? sprintState.doctorBlockedIds : new Map();
        const waitingMap = sprintState.waitingIds instanceof Map ? sprintState.waitingIds : new Map();
        const permissionBlocked = sprintState.permissionScopeBlockedBeads instanceof Map ? sprintState.permissionScopeBlockedBeads : new Map();
        const holdLines = [];
        const { dispatchable, excluded } = partitionReadyByGoal(ready, scopeAll, validated.goal, { workedOnIds: workedOnBeadIds });
        const fresh = excluded.filter((e) => !loggedBelowGoalExclusions.has(e.id));
        if (fresh.length > 0) {
            for (const e of fresh) loggedBelowGoalExclusions.add(e.id);
            log(formatBelowGoalExclusionLog(fresh, validated.goal));
        }
        for (const line of newIgnoredContainerLaneLogs(scopeAll, loggedIgnoredLaneContainers)) log(line);
        let candidates = dispatchable;
        if (waitingMap.size > 0) {
            const stillWaiting = [];
            candidates = dispatchable.filter((b) => {
                if (!waitingMap.has(b.id)) return true;
                const on = unmetPrerequisites(b, { scopeBeads: scopeAll }).inScope;
                if (on.length === 0) return true;
                stillWaiting.push(`${b.id} waiting on ${on.join(', ')}`);
                return false;
            });
            if (stillWaiting.length > 0) holdLines.push(`WAITING ${stillWaiting.join('; ')} (reported BLOCKED while a prerequisite was open)`);
        }
        const isAside = (b) => setAsideMap.has(b.id) || permissionBlocked.has(b.id);
        const { dispatchable: laneOk, held } = holdBackByLaneOrder(candidates.filter((b) => !isAside(b)), scopeAll);
        if (held.length > 0) {
            holdLines.push(`HELD by lane order ${held.map((h) => `${h.id} (after ${h.on.join(', ')})`).join('; ')} -- ` +
                'a lower-order lane-mate is still open and not dispatchable this round');
        }
        if (holdLines.length > 0) {
            const line = `Develop dispatch: ${holdLines.join('. ')}.`;
            if (line !== lastDispatchHoldLog) { lastDispatchHoldLog = line; log(line); }
        }
        if (held.length === 0) return candidates;
        const keep = new Set([...laneOk, ...candidates.filter(isAside)].map((b) => b.id));
        return candidates.filter((b) => keep.has(b.id));
    }

    // Stall detection: abort with a typed StalledSprintError after two
    // consecutive cycles that made no forward progress, rather than burning
    // every remaining cycle on a develop/review loop that keeps reopening and
    // re-failing the same bead(s).
    //
    // Progress is a HIGH-WATER MARK on the closed count, not a cycle-over-cycle
    // delta. A delta check is defeated by an oscillation (close a bead, reopen
    // it, close it again) whose closed-count sequence is 5,4,5,4,...: every
    // cycle differs from the one before, so the check never trips. Requiring a
    // cycle to exceed every prior cycle flags that correctly after
    // STALL_CYCLE_LIMIT non-record cycles.
    const STALL_CYCLE_LIMIT = 2;
    let staleCycles = 0;
    let highWaterClosedCount = 0;
    const closedCountHistory = [];

    // Per-bead reopen counts across the whole sprint. A bead reopened more than
    // REOPEN_THRASH_LIMIT times is flagged as thrashing -- the develop/review
    // loop is oscillating on that specific bead -- and its id is surfaced in
    // the StalledSprintError so a human sees WHICH beads are thrashing, not
    // just that the sprint stalled.
    const REOPEN_THRASH_LIMIT = 3;
    const reopenCounts = new Map();
    // Reviewer reopens with the commit the reviewer judged, for the verify
    // close reopen guard (./verify-reopen-guard.mjs): id -> { sha, reason,
    // site, ... }. Only a reopen carrying a reviewer finding (`info.site`) is
    // recorded; the sha is read by resolveReopenShas() right after the review
    // phase returns, before any later Develop round can commit.
    const reopenRecords = new Map();
    // Beads the reopen guard escalated to a NEEDS-DECISION (kept out of
    // Integration Test while that decision holds them aside).
    const reopenGuardDecisionIds = new Set();
    // Beads whose reopen-guard decision the operator already answered: never
    // asked again (see the guard call at Cycle Evaluation).
    const reopenGuardAnsweredIds = new Set();
    async function resolveReopenShas() {
        if (![...reopenRecords.values()].some((r) => r && r.pending)) return;
        const unresolved = await resolvePendingReopenShas(reopenRecords, async (member) => {
            if (!member) return null;
            const snap = await gitSync.branchSnapshot(member);
            return snap ? snap.tip : null;
        });
        if (unresolved.length > 0) {
            log(`WARN: Reopen guard could not read the reviewed commit for reopened bead(s) ${unresolved.join(', ')}; a later Integration Test close of them cannot be checked for new work.`);
        }
    }
    function recordReopen(id, info = {}) {
        reopenCounts.set(id, (reopenCounts.get(id) ?? 0) + 1);
        if (info && info.site) {
            recordReviewerReopen(reopenRecords, id, {
                reason: info.reason, site: info.site, cycle: info.cycle,
                member: getMembersForRole(ROLE_REVIEWER)[0] ?? null,
            });
        }
        // A reopened bead's earlier review covered a close that no longer
        // stands: drop it from the review-scope ledger so a LATER close the
        // sprint never reviewed in a round (e.g. a failed streak whose close
        // landed late) is caught up exactly once more.
        if (sprintState && sprintState.reviewedScopeIds instanceof Set) sprintState.reviewedScopeIds.delete(String(id));
    }
    function exemptReopen(id, why) {
        exemptReviewerReopen(reopenRecords, id, why);
    }
    function thrashingBeadIds() {
        return [...reopenCounts.entries()]
            .filter(([, count]) => count > REOPEN_THRASH_LIMIT)
            .map(([id]) => id);
    }

    // apra-fleet-jfo: every bead id ever classified into the verify set this
    // sprint, monotone (added at classification, never removed -- even after
    // a bounce or eventual closure). Feeds the stall-detector's progress
    // score below: a bead cannot re-earn classification credit by
    // oscillating in and out of eligibility.
    const verifyEverIds = new Set();

    // Applies the decision answers recorded while the run was running
    // (decision-wait.mjs recordDecisionAnswer only queues them). The bd writes
    // and the beads push happen INSIDE one sync bracket, after its pull, under
    // the same dolt mutex as every other phase's pull/push -- never as a
    // free-standing push. No bracket and no command when nothing is queued.
    async function applyRecordedDecisionAnswers() {
        if (!decisionWait || !decisionWait.hasQueuedAnswers()) return [];
        const settleShell = await resolveSettleShell({ args, member: backlogMember, log, sprintState });
        return gitSync.withOpenSyncBracket(async () => {
            await gitSync.syncBeadsBefore(backlogMember, { fatal: true, settle: buildSettleCallback(backlogMember, { command, log, shell: settleShell }) });
            return decisionWait.applyRecordedAnswers();
        });
    }

    // Whether the run's cost budget leaves room to dispatch more work.
    function budgetAllowsMoreWork() {
        try {
            return !(budget && typeof budget.remaining === 'function' && budget.remaining() <= 0);
        } catch { return true; }
    }

    // Called at the end of a cycle. A decision answered at the evaluation of the
    // last allowed cycle grants exactly ONE extra cycle (per late answer batch)
    // when the budget allows, so the released bead is dispatched; otherwise the
    // unworked released bead and its decision are named in the log and in the
    // final verdict notes.
    function handleLateDecisionAnswers() {
        if (lateDecisionAnswers.length === 0) return;
        const batch = lateDecisionAnswers;
        lateDecisionAnswers = [];
        const named = batch.map((a) => `${(a.released && a.released.length ? a.released : [a.beadId]).join(', ')} (decision ${a.decisionId})`).join('; ');
        if (cycle >= effectiveMaxCycles && budgetAllowsMoreWork()) {
            effectiveMaxCycles = cycle + 1;
            log(`Cycle ${cycle}: decision answered at the last allowed cycle (maxCycles ${MAX_CYCLES}); granting one extra cycle (${cycle + 1}) so the released bead(s) are dispatched: ${named}.`);
            return;
        }
        const why = budgetAllowsMoreWork() ? `maxCycles ${MAX_CYCLES} reached` : 'the budget is exhausted';
        const line = `Decision answered too late to be worked: released bead(s) ${named} were not dispatched in this run (${why}). Re-run the sprint to work them.`;
        lateUnworkedReports.push(line);
        log(line);
    }

    // Immediate set-aside stall (see ./set-aside.mjs). When nothing is ready
    // and every open in-scope bead at goal priority is set aside for this run
    // -- doer-BLOCKED (sprintState.doctorBlockedIds) or, while the deploy is
    // set aside (sprintState.deploySetAside), bound to Integration Test -- no
    // further round or cycle can make progress, so throw StalledSprintError
    // now instead of after STALL_CYCLE_LIMIT empty cycles. A no-op (no bd
    // call at all) unless something was set aside this run. `openAtGoal` and
    // `closedIds` may be passed in when the caller already read them (Cycle
    // Evaluation); otherwise they are read fresh here. `runbooks`
    // ({ hasDeploy, hasPlaybook }) may likewise be passed in; otherwise the
    // two runbooks are probed here when the deploy is not set aside.
    //
    // An open verify-routed parent (every child closed, the parent itself
    // waiting on Integration Test) is neither set aside nor waiting on a
    // set-aside deploy while Integration Test can still run (deploy.md and
    // integ-test-playbook.md present, deploy not set aside): Deploy and
    // Integration Test later in this cycle can still close it, so it counts
    // as open work that keeps the run going. Without the runbooks it cannot
    // be verified at all; the existing "cannot verify" exit owns that case.
    //
    // A pending operator decision turns the stall into a resumable pause
    // (./decision-wait.mjs): when the stall would be thrown and any decision
    // is still pending -- even if other set-aside reasons are mixed in, since
    // the answer may unblock work -- the run waits in state
    // 'paused-awaiting-decision' until at least one decision is answered,
    // releases the answered bead(s), resets the no-progress counter (an answer
    // is progress), and returns true so the caller re-reads the ready set.
    // Returns false when there is no stall. When there is one and no decision
    // is pending: if at least one bead this run dispatched (workedOnBeadIds)
    // or routed to verify (verifyEverIds) is closed, returns
    // { carryOver } (./set-aside.mjs buildSetAsideCarryOver) so the caller
    // keeps that work -- Cycle Evaluation exits to Finalization with the
    // carry-over, the start of a Develop round only ends the Develop loop;
    // with zero beads closed this run it throws StalledSprintError naming the
    // blockers. A decision whose decision bead could not be filed does not
    // count as pending here (nothing can answer it in-run); the stall error
    // names it with its full question.
    async function throwIfSetAsideStall({ where, cycle, openAtGoal = null, closedIds = null, runbooks = null, queueLateAnswers = false }) {
        const doctorBlockedIds = sprintState.doctorBlockedIds instanceof Map ? sprintState.doctorBlockedIds : new Map();
        const deploySetAside = sprintState.deploySetAside || null;
        const permissionBlockedIds = sprintState.permissionScopeBlockedBeads instanceof Map ? sprintState.permissionScopeBlockedBeads : new Map();
        // A bead deferred during the run (a plan-cap deferral, or one seen
        // deferred at goal priority) is never dispatched, yet lane order and
        // 'blocks' edges still hold its successors behind it -- so it can hold
        // the run on its own, and the check must not be skipped then.
        if (doctorBlockedIds.size === 0 && !deploySetAside && permissionBlockedIds.size === 0
            && deferredEverIds.size === 0 && planCapDeferredEverIds.size === 0) return false;
        let scopeAll = null;
        let open = openAtGoal;
        if (!open) {
            const [raw, parentIds] = await Promise.all([
                bdListScoped(`--status=${NOT_DONE_STATUSES} --priority-max=${goalMax} --json`),
                decomposedParentIds(),
            ]);
            open = partitionDeferredBeads(raw.filter((b) => !parentIds.has(b.id))).active;
        }
        let integBoundIds = [];
        let verifyBlockedIds = [];
        if (deploySetAside) {
            // Beads that can only close through Integration Test: verify-routed
            // parents (classified fresh -- a parent whose last child closed this
            // cycle is not in verifyEverIds yet) plus beads blocked only by them.
            invalidateAllBeadsCache();
            const allBeads = await fetchAllBeadsShared();
            const closed = closedIds || new Set(allBeads.filter((b) => b.status === 'closed').map((b) => b.id));
            const fresh = classifyVerifySet(allBeads, targetIssues).verifyIds;
            integBoundIds = [...new Set([...fresh, ...[...verifyEverIds].filter((id) => !closed.has(id))])];
            // The full snapshot (not closed-id stubs): the ancestor walk needs
            // parent links and ancestor edges; `closed` stays authoritative.
            verifyBlockedIds = findVerifyBlockedBeads(open, allBeads, integBoundIds, { closedIds: closed }).map((b) => b.id);
        } else {
            const { hasDeploy, hasPlaybook } = runbooks || await (async () => {
                const deployMd = await probeFileExists('deploy.md', getMemberForRole('deployer'));
                const playbook = deployMd && await probeFileExists('integ-test-playbook.md', getMemberForRole('integ-test-runner'));
                return { hasDeploy: deployMd, hasPlaybook: playbook };
            })();
            if (hasDeploy && hasPlaybook) {
                // Open verify-routed parents become uncovered candidates:
                // with the deploy not set aside, evaluateSetAsideStall never
                // treats an integ-bound id as covered.
                invalidateAllBeadsCache();
                const allBeads = await fetchAllBeadsShared();
                const closed = closedIds || new Set(allBeads.filter((b) => b.status === 'closed').map((b) => b.id));
                integBoundIds = classifyVerifySet(allBeads, targetIssues).verifyIds.filter((id) => !closed.has(id));
            }
        }
        // Set-aside v2: an open bead that is not set aside but can only run
        // after a prerequisite that cannot close in this run (set aside,
        // publish blocked by a permission-scope push failure, deferred,
        // itself stuck, or -- for a bead waiting after a BLOCKED report --
        // outside the scope) is stuck too, with a reason naming that
        // prerequisite and why. Computed only when some open bead is
        // otherwise uncovered, from the same in-memory scope read.
        let stuckIds = new Map();
        if (open.some((b) => !doctorBlockedIds.has(b.id) && !permissionBlockedIds.has(b.id))) {
            if (!scopeAll) scopeAll = await bdListScoped('');
            const allBeads = await fetchAllBeadsShared();
            stuckIds = stuckBehindSetAside({
                scopeBeads: scopeAll, allBeads, doctorBlockedIds, permissionBlockedIds,
                waitingIds: sprintState.waitingIds instanceof Map ? sprintState.waitingIds : new Map(),
            });
        }
        const stall = evaluateSetAsideStall({
            openIds: open.map((b) => b.id), integBoundIds, verifyBlockedIds, doctorBlockedIds, deploySetAside, stuckIds, permissionBlockedIds,
        });
        if (!stall) return false;
        if (decisionWait && decisionWait.hasPending()) {
            const answers = await decisionWait.awaitAnswer({ where, cycle });
            staleCycles = 0;
            // Answered at the end of the last allowed cycle: the loop would
            // end before the released bead is dispatched.
            // Only a wait at Cycle Evaluation is late: a wait at the start of a
            // Develop round dispatches the released bead in the same cycle.
            if (queueLateAnswers && cycle >= effectiveMaxCycles && Array.isArray(answers)) lateDecisionAnswers.push(...answers);
            return true;
        }
        const unfiledDecisions = decisionWait ? decisionWait.unfiled() : [];
        if (unfiledDecisions.length > 0) {
            // A pending decision whose decision bead could not be filed has
            // no answer path in this run, so it cannot hold a pause open.
            log(
                `Not pausing for ${unfiledDecisions.length} pending decision(s) whose decision bead could NOT be filed ` +
                `(no bd human respond path): ${unfiledDecisions.map((d) => `${d.beadId} -- ${d.question}`).join('; ')}`,
            );
        }
        // Work this run already closed is never thrown away by a set-aside
        // stall: the set-aside beads become a carry-over instead.
        if (workedOnBeadIds.size > 0 || verifyEverIds.size > 0) {
            const closedNow = closedIds || new Set((await bdListScoped('--status=closed --json --brief')).map((b) => b.id));
            const closedThisRun = closedWorkThisRun({ workedOnIds: workedOnBeadIds, verifyEverIds, closedIds: closedNow });
            if (closedThisRun.length > 0) {
                return { carryOver: buildSetAsideCarryOver(stall, { where, cycle, closedIds: closedThisRun }) };
            }
        }
        const message = formatSetAsideStallMessage(stall, { where, scope: sprintFilter });
        log(message);
        throw new StalledSprintError(message, {
            staleCycles, closedCountHistory, highWaterClosedCount,
            thrashIds: thrashingBeadIds(),
            blockerIds: stall.blockerIds,
            blockerReasons: stall.blockerReasons,
            setAside: stall.entries,
            waited: collectWaitEntries(sprintState),
            cycle,
            details: { setAsideStall: true, where },
        });
    }

    // A SprintPlanRejectedError (from the Plan phase, or from the empty-ready
    // check after a plan-cap deferral) would abort a sprint that already
    // closed work, throwing that work's Final Review, Regression, Harvest and
    // Publish away. When at least one bead this run dispatched or routed to
    // verify is closed, return a carry-over (./set-aside.mjs
    // buildPlanRejectedCarryOver) naming each contested bead with the
    // plan-reviewer finding instead; the caller exits the cycle loop to
    // Finalization and Final Review forces FAIL while an at/above-goal bead is
    // carried over. With nothing closed this run, returns null and the caller
    // rethrows. The contested beads are the error's details.contestedIds; when
    // the verdict named none (e.g. a plan with no task in it), every open
    // at/above-goal in-scope leaf bead is carried over instead.
    async function planRejectedCarryOver(err, { where, cycle }) {
        if (workedOnBeadIds.size === 0 && verifyEverIds.size === 0) return null;
        const closedNow = new Set((await bdListScoped('--status=closed --json --brief')).map((b) => b.id));
        const closedThisRun = closedWorkThisRun({ workedOnIds: workedOnBeadIds, verifyEverIds, closedIds: closedNow });
        if (closedThisRun.length === 0) return null;
        const details = (err && err.details) || {};
        const [rawAtGoal, parentIds] = await Promise.all([
            bdListScoped(`--status=${NOT_DONE_STATUSES} --priority-max=${goalMax} --json`),
            decomposedParentIds(),
        ]);
        const atGoalIds = rawAtGoal.map((b) => String(b.id));
        let contestedIds = Array.isArray(details.contestedIds) ? details.contestedIds.filter((id) => typeof id === 'string' && id) : [];
        if (contestedIds.length === 0) {
            contestedIds = partitionDeferredBeads(rawAtGoal.filter((b) => !parentIds.has(b.id))).active.map((b) => String(b.id)).sort();
        }
        return buildPlanRejectedCarryOver({
            where, cycle,
            planningRounds: details.planningRounds,
            closedIds: closedThisRun,
            contestedIds,
            verdictNotes: details.notes ?? err.notes ?? null,
            findings: details.findings || null,
            atGoalIds,
        });
    }

    // apra-fleet-rp7a.1: every bead id ever seen DEFERRED at/above goal
    // priority during Cycle Evaluation, monotone for the same reason
    // verifyEverIds is. These beads are excluded from the completion/stall
    // math (the dispatcher can never offer a deferred bead), so the ONLY
    // record a human gets that they were skipped is the exit/stall/summary
    // text this set feeds -- it must not be possible for an id to fall out of
    // it because a later cycle happened to read a different status.
    const deferredEverIds = new Set();
    // Every bead the Plan phase deferred per plan-cap exhaustion this run, at
    // any priority: such a bead can hold an in-goal lane-mate behind it, so
    // throwIfSetAsideStall must look for beads stuck behind it.
    const planCapDeferredEverIds = new Set();

    // apra-fleet-66u.2: separate two different facts the stall-abort message
    // used to conflate -- "closed count did not increase across N cycles"
    // (a progress fact) versus "verify-routed beads were dispatched to Integ
    // Test N times and produced ZERO closures" (a verifier fact). Only the
    // second condition licenses the "the verifier may be failing" wording.
    // verifyDispatchAttempts counts cycles where Integ Test was actually
    // handed a non-empty verify set; verifyDispatchClosures counts how many
    // of those cycles closed at least one of the beads it was handed (set at
    // Cycle Evaluation, once `stillOpenVerifyIds` -- computed on live,
    // correctly-scoped state per apra-fleet-66u.1's fix -- is available).
    let verifyDispatchAttempts = 0;
    let verifyDispatchClosures = 0;

    // apra-fleet-jfo D6: per-parent count of verify-fail bounces this sprint
    // (a gap bug filed under the parent, making it ineligible again). Capped
    // at VERIFY_GAP_LIMIT -- a parent that keeps failing verification is
    // deferred rather than bounced forever.
    const VERIFY_GAP_LIMIT = 2;
    const verifyGapCounts = new Map();

    // Verify-routed beads the exit gate stops waiting for
    // (./verify-carry-over.mjs). inconclusiveVerifyCounts is the engine's own
    // per-bead count of consecutive Integration Test cycles that left the bead
    // open with no gap bug; at NEEDS_EXTERNAL_EVIDENCE_CYCLE_LIMIT the bead
    // moves into needsEvidenceVerifyIds (id -> { reason, cycles }), is not
    // dispatched to verify again and no longer holds the exit; Final Review
    // forces FAIL and names it (at/above goal priority only; a below-goal one
    // is named without forcing FAIL). deferredVerifyIds (id -> reason, or
    // { reason, bounceCap: true } for the bounce cap) holds verify-routed
    // beads deferred during the run (the bounce cap, or seen deferred at
    // Route), which can never be dispatched again: dropped from the exit gate
    // and named as a deferred carry-over. None of them is closed.
    const inconclusiveVerifyCounts = new Map();
    const needsEvidenceVerifyIds = new Map();
    const deferredVerifyIds = new Map();

    // Deploy/Integration failure evidence, threaded into the Final Review's
    // evidence-based prompt below -- never silently swallowed.
    const deployFailures = [];
    const integFailures = [];
    // cycle -> bug ids that cycle's Integration Test reported filing (passed
    // or not); the next cycle's plan-skip decision keeps Plan for them.
    const integBugsByCycle = new Map();
    // apra-fleet-b4g.102.1: the LATEST cycle's deploy outcome ({cycle, notes}
    // when deploy.md exists and that cycle's deploy failed, else null), and
    // how many consecutive cycles ended otherwise-satisfied but deploy-blocked.
    // Cycle Evaluation never exits as satisfied while lastDeployFailure is
    // set, and Final Review forces FAIL if it is still set when the loop ends
    // (see the deploy-failure verdict gate in ./phases/deploy.mjs).
    let lastDeployFailure = null;
    let deployBlockedCycles = 0;
    // GitHub #717: set (to the named diagnosis) when the cycle loop exits on a
    // verify-block deadlock; Final Review then forces the verdict to FAIL.
    let verifyBlockDiagnosis = null;
    // Set (to ./set-aside.mjs buildSetAsideCarryOver's result) when Cycle
    // Evaluation exits the cycle loop on a set-aside stall after this run
    // closed work, or to buildPlanRejectedCarryOver's result when the Plan
    // phase ends unapproved after this run closed work; Final Review then
    // forces FAIL while an at/above-goal bead is carried over and names every
    // carried-over item in the verdict notes.
    let carryOverExit = null;

    // apra-fleet-nwh.1: integ-test-runner's own tracked spend, broken out of
    // the harvester's cost block so it is never silently folded into
    // "overhead" -- often the single longest/most expensive phase (a full
    // playbook run against a real sandbox). `budget` (destructured from
    // `context` above) exposes only a running total via spent(), not a
    // per-role breakdown, so this is derived here as a before/after delta
    // around each Integ Test phase dispatch (see the Integ Test Phase block
    // below) and fed into buildCostAnalysis() at Harvest time.
    // integTestRunnerDispatchCount stays 0 when the phase never dispatches
    // this run (no playbook, or deploy never succeeded), so buildCostAnalysis
    // can report that honestly instead of a fabricated/omitted line.
    let integTestRunnerSpend = 0;
    let integTestRunnerDispatchCount = 0;

    // Reviewer newTasks rejected by validateNewTask() before ever reaching
    // `command()`, threaded into the Final Review prompt so a rejection is
    // visible to a human rather than silently dropped. Rejection is non-fatal.
    // This is a cumulative AUDIT TRAIL -- every rejection ever seen this run,
    // never cleared -- distinct from pendingRejectedNewTasks below.
    const rejectedNewTasks = [];

    // The CURRENT set of not-yet-resubmitted rejected newTasks, resurfaced
    // verbatim into the next planning dispatch (buildPlannerPrompt's
    // rejectedNewTasksToResubmit) instead of dead-ending in root-bead notes.
    // Reassigned, never mutated in place, via the pure
    // trackRejectedNewTaskForResurfacing()/clearResubmittedNewTask() helpers.
    // Unlike `rejectedNewTasks`, an entry is DROPPED once resubmitted: it must
    // not accumulate forever.
    let pendingRejectedNewTasks = [];

    // The last Develop/Review loop's reviewer verdict for this cycle.
    // Goal-priority completion requires BOTH zero open goal-priority beads AND
    // an APPROVED last verdict -- a cycle whose ready-bead list emptied out
    // while the last review round was still CHANGES_NEEDED is not done.
    //
    // Both MUST be reset at the top of every cycle: an APPROVED verdict from
    // one cycle must never read as approved in the next, whose Develop/Review
    // loop may have been skipped entirely (no ready beads -> no fresh review).
    // `reviewedThisCycle` records whether a review genuinely ran THIS cycle, so
    // Cycle Evaluation can tell a fresh APPROVED from a stale one and dispatch
    // a re-review before trusting the latter.
    let lastReviewVerdict = null;
    let reviewedThisCycle = false;
    // Set (to the skipped ids) when this cycle's last review returned
    // CHANGES_NEEDED whose every reopenId the goal-scope guard skipped as
    // below goal, with nothing in-goal left behind
    // (./beads-transitions.mjs belowGoalOnlyReopenIds): that verdict counts
    // as APPROVED for the exit decision. Reset per cycle with the verdict.
    let reviewBelowGoalOnlyIds = null;
    // Ids this cycle's Re-Review reopened (reset per cycle).
    let reReviewReopenedIds = [];
    // Run-scoped: below-goal reopen ids such a verdict skipped at the exit,
    // named as carry-over in the verdict notes and the run result.
    const belowGoalCarryOverIds = new Set();

    // No-progress detection (./no-progress.mjs): the open at-goal leaf ids seen
    // at the previous cycle's start, and whether that cycle ran any Develop
    // round (so may have committed).
    let previousCycleSnapshot = null;
    let developRanThisCycle = false;
    const goalMaxNum = Number(String(goalMax).replace(/^P/i, ''));

    // RUN-scoped and sticky -- deliberately NOT reset per cycle (see
    // ./red-build-integ-gate.mjs): true while the last review that genuinely
    // ran reported the build/tests failing. Gates the Integration Test
    // dispatch below; a cycle that runs no review carries it unchanged.
    let lastBuildFailing = false;
    // The latest cycle whose Integration Test was skipped for a red build
    // ({cycle}); cleared when Integration Test later runs (which it only does
    // once a later review reported the build green). Non-null at Final Review
    // forces the sprint verdict to FAIL.
    let redBuildIntegSkip = null;

    // deploy.md's Teardown, run by the engine (./teardown.mjs). The text is
    // deploy.md at the tip of origin/<base> as read NOW, frozen for the whole
    // sprint -- never the sprint branch, so no doer change alters which command
    // lines the engine runs (the scripts those lines call are the checkout's
    // own, so a doer's edit to them does run). One controller holds every placement: per cycle after
    // deploy + integration test, before every deploy when an instance record
    // is still there, at the end of the cycle loop, and in main() for an
    // abort or a stop. A target without a Teardown only gets the warning.
    // deploy.md absent at the base commit (it may exist only on the sprint
    // branch): warned once, at the first deploy dispatch.
    let teardownBaseDeployAbsent = false;
    let teardownBaseAbsentWarned = false;
    const teardownCtl = await setUpTeardown();
    context.teardownCtl = teardownCtl;
    const teardownMembers = () => [...new Set([getMemberForRole('deployer')].filter(Boolean))];
    // Commits already attributed to an earlier cycle of the per-cycle record.
    const ledgerSeenCommits = new Set();

    function runStopped() {
        return !!(stopSignal && stopSignal() && stopSignal().aborted);
    }

    // seedOnly (sprint start): the commits a relaunched sprint's branch
    // already carries are marked seen, so cycle 1 lists only its own work.
    async function recordCycleCommits(cycleNo, { seedOnly = false } = {}) {
        try {
            const member = getMemberForRole(ROLE_REVIEWER);
            const res = await command(`git log --format=%h%x09%s -n 50 origin/${validated.baseBranch}..HEAD`, {
                member_name: member, silent: true, failSoft: true, label: `Commits on the branch after C${cycleNo}`,
            });
            if (seedOnly) { if (res && res.ok) newCommits(parseGitLogLines(res.output), ledgerSeenCommits); return; }
            if (!res || !res.ok) { recordCommits(sprintState, cycleNo, null); return; }
            recordCommits(sprintState, cycleNo, newCommits(parseGitLogLines(res.output), ledgerSeenCommits));
        } catch (err) {
            if (runStopped()) throw err;
            if (!seedOnly) recordCommits(sprintState, cycleNo, null);
        }
    }
    await recordCycleCommits(0, { seedOnly: true });

    async function setUpTeardown() {
        const deployer = getMemberForRole('deployer');
        const exec = makeCommandExec(command);
        let base = { sha: null, sectionText: null };
        let gitRefPath = (c) => c;
        let repoKey = null;
        try {
            const seCmds = await memberSeCommands(deployer);
            gitRefPath = seCmds.gitRefPathCommand.bind(seCmds);
            // Records are tied to this repository: a record another target
            // left on the same member is never read or acted on.
            const origin = await exec({ member: deployer, command: 'git remote get-url origin', label: 'Teardown: repository' });
            repoKey = origin && origin.ok ? repoKeyOf(origin.output) : null;
            const read = await (context.readBaseDeployMd ?? readBaseDeployMd)({ exec, member: deployer, baseBranch: validated.baseBranch, gitRefPath });
            if (!read.ok) {
                base = { ...base, unread: true };
                log(`[teardown] WARNING: deploy.md could not be read at origin/${validated.baseBranch} (${read.error}); the engine runs no deploy.md Teardown this sprint (an instance record an earlier sprint left is still torn down).`);
            } else if (read.absent) {
                teardownBaseDeployAbsent = true;
            } else if (!read.absent) {
                const sectionText = extractTeardownSection(read.text);
                base = { sha: read.sha, sectionText, checkLine: hasCheckLine(read.text) };
                if (sectionText === null) log(`[teardown] WARNING: ${TEARDOWN_MISSING_WARNING}`);
                else if (teardownLooksRunnable(sectionText)) log(`[teardown] deploy.md's Teardown read at ${read.sha} (origin/${validated.baseBranch}).`);
            }
        } catch (err) {
            base = { ...base, unread: true };
            log(`[teardown] WARNING: reading deploy.md's Teardown at origin/${validated.baseBranch} failed (${err && err.message ? err.message : String(err)}); the engine runs no deploy.md Teardown this sprint.`);
        }
        const fleetApi = (args && typeof args.callTool === 'function') ? sprintScopedFleetApi({ callTool: args.callTool, log }) : undefined;
        const ctl = createTeardownController({
            sprintId: sprintSelfId,
            repoKey,
            base,
            baseBranch: validated.baseBranch,
            gitRefPath,
            exec,
            directExec: (args && typeof args.callTool === 'function') ? makeDirectExec(args.callTool) : null,
            resolveTarget: context.resolveTeardownTarget
                ?? ((member) => resolveMemberTarget({ fleetApi, member, log, unresolved: { os: '', shell: '' } })),
            records: context.teardownRecords ?? createInstanceRecords({ log }),
            log,
            publish: (state) => { if (typeof publishState === 'function') publishState('teardown', state); },
            isStopped: runStopped,
        });
        // A record an earlier sprint left on the deployer's member (crash,
        // kill, reboot): its teardown runs before this sprint deploys.
        if (deployer) {
            // Settles the deployer's shell: the engine tears down only where a
            // block of the Teardown fits it (else a loud warning).
            if (await ctl.prepare(deployer)) log(`[teardown] the engine runs deploy.md's Teardown on ${deployer} after every integration test.`);
            for (const ev of await ctl.recoverLeftover({ member: deployer })) recordTeardown(sprintState, 0, ev);
        }
        return ctl;
    }

    while (cycle <= effectiveMaxCycles) {
        group(`Sprint Cycle ${cycle}`);

        // Answers recorded since the last bracket are applied (and pushed) now,
        // inside a sync bracket, before this cycle reads the ready set.
        await applyRecordedDecisionAnswers();

        // Reset per-cycle review state -- a verdict is only ever trustworthy
        // for the cycle that actually produced it.
        lastReviewVerdict = null;
        reviewedThisCycle = false;
        reviewBelowGoalOnlyIds = null;
        reReviewReopenedIds = [];

        // After the first cycle, re-ensure (non-destructively) that every
        // member is still on the sprint branch before this cycle's doers run.
        // See reEnsureBranchOnMembers() above for why this never resets.
        if (cycle > 1) {
            await reEnsureBranchOnMembers();
        }

        // =======================
        // apra-fleet-jfo: Route -- classify verify-set beads BEFORE Plan
        // =======================
        // A bead whose every child is closed is implementation-complete and
        // must not be re-planned/re-decomposed -- it needs real integration-
        // test verification, not another Plan/Develop pass. Recomputed fresh
        // every cycle (no persisted list); classification itself counts as
        // sprint progress (see the stall-detector high-water-mark change
        // below), which is the actual fix for tonight's false-stall bug.
        // Operator decisions answered this run (decision-binding.mjs): a
        // closed subject or in-scope ancestor no successful dispatch carried
        // the answer to is reopened (once per decision, through the same
        // goal-scope guard as every verdict reopen) so the rework the answer
        // may require is plannable, instead of deadlocking behind it.
        if (sprintState.answeredDecisions instanceof Map && sprintState.answeredDecisions.size > 0) {
            const decisionSnapshot = await fetchAllBeadsShared();
            refreshDecisionLineage(sprintState, decisionSnapshot);
            const decisionScopeIds = new Set(beadsScope.scopedFromSnapshot(decisionSnapshot).map((b) => String(b.id)));
            const reopenedForDecisions = await gitSync.withOpenSyncBracket(() => reopenClosedDecisionSubjects({
                sprintState, beads: decisionSnapshot, scopeIds: decisionScopeIds, command, member: backlogMember, log,
                reopen: (entries) => applyGuardedReopens({
                    entries, bdListScoped, goalMax, goal: validated.goal, log, command,
                    member: backlogMember,
                    workedOnIds: workedOnBeadIds,
                    logPrefix: 'Operator decision reopen',
                    parseEntry: parseIdWithReasonEntry,
                    buildReopenCommand: decisionReopenCommand,
                    onReopened: ({ id, reason }) => log(`Operator decision reopen: reopened ${id} -- ${reason}`),
                    onEntryError: ({ id }, err) => log(`Operator decision reopen FAILED (non-fatal) for '${id}': ${err.message}`),
                }),
            }));
            if (reopenedForDecisions.length > 0) {
                await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
                invalidateAllBeadsCache();
            }
        }
        const routeBeads = await fetchAllBeadsShared();
        refreshDecisionLineage(sprintState, routeBeads);
        const { verifyIds: verifySetThisCycle, ineligible: routeIneligible } = classifyVerifySet(routeBeads, targetIssues);
        for (const id of verifySetThisCycle) verifyEverIds.add(id);
        // Rule 4 (any open child holds a parent out of verify) is kept, but a
        // hold made ONLY by below-goal or out-of-scope children never blocks
        // the exit gate, so name it here or the parent ends the run silently
        // unverified.
        const routeVerifyHolds = belowGoalVerifyHolds(routeIneligible, goalMax);
        if (routeVerifyHolds.length > 0) {
            log(`Route C${cycle}: ${routeVerifyHolds.length} parent(s) held out of verify only by open child(ren) below goal ${validated.goal} or out of scope: ${formatVerifyHolds(routeVerifyHolds)}`);
        }
        // A verify-routed bead deferred by anyone since the last Route can
        // never be dispatched again: record it from the same snapshot (no
        // extra bd call) so the exit gate stops waiting on it.
        syncDeferredVerifyIds(deferredVerifyIds, { beads: routeBeads, verifyEverIds });
        if (verifySetThisCycle.length > 0) {
            log(`Route C${cycle}: ${verifySetThisCycle.length} bead(s) implementation-complete, routed to verify (excluded from Plan/Develop): ${verifySetThisCycle.join(', ')}`);
        }

        // GitHub #715: re-lane beads a failed doer of THIS run left
        // in_progress, before Plan and before readiness is computed, so they
        // (and the beads they block) are dispatchable again this cycle. No bd
        // call at all unless a doer streak of this run failed.
        await reclaimInRunOrphanedClaims({ reasonTag: `Cycle ${cycle} in-run reclaim` });

        // From here the sprint has started work: a failure is no longer an
        // init failure (see markInitFailure / main()).
        context.sprintWorkStarted = true;
        // apra-fleet-zrjl.1: remember the open at-goal set this cycle started
        // with (after Route); the cycle's evaluation compares it with the end
        // state to detect a no-progress cycle (./no-progress.mjs).
        {
            const scopeNow = beadsScope.scopedFromSnapshot(routeBeads);
            previousCycleSnapshot = { openAtGoalIds: openAtGoalLeafIds(scopeNow, { goalMax: goalMaxNum, verifyIds: verifyEverIds }) };
            developRanThisCycle = false;
        }

        // =======================
        // 1. Planning Loop
        // =======================
        // The phase body lives in ./phases/plan.mjs (apra-fleet-3swo.6.2),
        // which receives this cycle's state explicitly instead of closing over
        // the locals here. It hands back the three values "2. Execution Prep"
        // below still reads (planCapDeferredIds / lastVerdict / planningRounds)
        // plus the pendingRejectedNewTasks list it reassigns -- the one mutable
        // local that used to be shared through the closure.
        //
        // A plan the plan-reviewer never approved throws
        // SprintPlanRejectedError; after this run closed work that becomes a
        // carry-over exit to Finalization instead (planRejectedCarryOver).
        // PlanReviewDispatchFailedError is a different class and always
        // propagates.
        // Skip gate: when every open in-scope bead is held by an open operator
        // decision gate, a planner can only come back BLOCKED, so none is
        // dispatched. Pause for the answer; with no pause channel (or nothing
        // this run can wait on) end with the typed blocked-on-operator outcome.
        // Reads Route's snapshot from this cycle: no extra bd call. The in-run
        // reclaim between Route and here invalidates the shared cache, but it
        // only moves in_progress beads back to open, which this gate treats
        // the same (neither is closed), and changes no labels or edges.
        {
            const gate = allRemainingWorkOperatorGated(beadsScope.scopedFromSnapshot(routeBeads), sprintState, routeBeads);
            if (gate.gated) {
                log(`[fleet-sprint] Plan C${cycle} skipped: all remaining work waits on operator decisions [${gate.heldIds.join(', ')}].`);
                if (decisionWait && decisionWait.hasPending()) {
                    const answers = await decisionWait.awaitAnswer({ where: `Plan C${cycle} (skipped)`, cycle });
                    if (!Array.isArray(answers) || answers.length === 0) {
                        throw new SprintBlockedOnOperatorError(
                            `Cycle ${cycle}: all remaining work waits on operator decisions and none was answered; answer the decision(s) and relaunch the sprint.`,
                            { beadIds: gate.heldIds, decisionBeadId: (collectPendingDecisions(sprintState)[0] || {}).decisionBeadId || null, details: { cycle } },
                        );
                    }
                } else {
                    const pendingRecord = collectPendingDecisions(sprintState)[0] || null;
                    throw new SprintBlockedOnOperatorError(
                        `Cycle ${cycle}: all remaining work waits on operator decisions [${gate.heldIds.join(', ')}] and this run ` +
                        `${decisionWait ? 'has no filed decision it can wait on' : 'has no pause/resume channel'}; answer the decision(s) and relaunch the sprint.`,
                        {
                            question: pendingRecord ? pendingRecord.question : null,
                            beadIds: gate.heldIds,
                            decisionBeadId: pendingRecord ? pendingRecord.decisionBeadId || null : (gate.gateIds[0] || null),
                            details: { cycle },
                        },
                    );
                }
            }
        }
        // Nothing to plan (./plan-skip.mjs): every open bead in scope is
        // verify-routed this cycle, so planner and plan-reviewer are skipped.
        // Decided on Route's snapshot; a skip is confirmed on a fresh read, so
        // a bead a role filed after that snapshot was cached keeps Plan.
        const planSkipInputs = {
            targetIssues, verifyIds: verifySetThisCycle, cycle,
            requirementsContent, pendingRejectedNewTasks,
            // Any operator answer this run may need rework planned: keep Plan.
            reworkLiftIds: (sprintState.answeredDecisions instanceof Map && sprintState.answeredDecisions.size > 0) ? ['answered-decision'] : [],
            filedLastCycleIds: [...new Set([
                ...(integBugsByCycle.get(cycle - 1) || []),
                ...integFailures.filter((f) => f && f.cycle === cycle - 1).flatMap((f) => (Array.isArray(f.bugsFiled) ? f.bugsFiled : [])),
            ])],
        };
        const planSkip = await decidePlanSkip({
            snapshot: routeBeads, ...planSkipInputs,
            refetch: async () => { invalidateAllBeadsCache(); return fetchAllBeadsShared(); },
        });
        let planOutcome;
        if (planSkip.skip) {
            log(`Plan C${cycle} skipped: nothing to plan -- ${planSkip.reason}.`);
            recordPlan(sprintState, cycle, 'skipped (nothing to plan)');
            planOutcome = { planCapDeferredIds: [], lastVerdict: null, planningRounds: 0, pendingRejectedNewTasks };
        } else try {
            planOutcome = await runPlanPhase({
                phase, log, command, dispatchCtx,
                cycle, validated, targetIssues, requirementsContent,
                backlogMember, getMemberForRole,
                sprintState, gitSync, args,
                verifySetThisCycle, roundSessions, pendingRejectedNewTasks,
                resolveSettleShell,
                parseBdJson,
                extractContestedBeadIds,
                reconcilePendingRejectedNewTasks,
                stageCommandBodyMemberSide,
                updateDashboard,
                bdListScoped,
                tierPolicy,
                decisionWait,
                fetchAllBeads: fetchAllBeadsShared,
            });
        } catch (err) {
            if (!(err instanceof SprintPlanRejectedError)) throw err;
            const planCarryOver = await planRejectedCarryOver(err, { where: `Plan C${cycle}`, cycle });
            if (!planCarryOver) throw err;
            recordPlan(sprintState, cycle, 'plan review rejected every round; the sprint went on to its end phases');
            carryOverExit = planCarryOver;
            log(`Cycle ${cycle}: ${formatCarryOverNotes(carryOverExit)} Exiting cycle loop to Finalization${carryOverExit.atGoalIds.length > 0 ? '; the sprint verdict will be FAIL' : ''}.`);
            endGroup();
            break;
        }
        pendingRejectedNewTasks = planOutcome.pendingRejectedNewTasks;
        const { planCapDeferredIds, lastVerdict, planningRounds } = planOutcome;
        if (!planSkip.skip) recordPlan(sprintState, cycle, `plan review ${lastVerdict && lastVerdict.verdict ? lastVerdict.verdict : '(none)'} after ${planningRounds} round(s)`);
        // Beads the planner just created (rework tasks especially) join the
        // lineage of the operator decisions they fall under, so their doer and
        // reviewer dispatches carry the binding answer (decision-binding.mjs).
        if ((sprintState.answeredDecisions instanceof Map && sprintState.answeredDecisions.size > 0)
            || (sprintState.pendingDecisions instanceof Map && sprintState.pendingDecisions.size > 0)) {
            invalidateAllBeadsCache();
            refreshDecisionLineage(sprintState, await fetchAllBeadsShared());
        }
        for (const id of planCapDeferredIds) planCapDeferredEverIds.add(id);

        // =======================
        // 1b. Premium-cap gate (tier-cap.mjs)
        // =======================
        // After plan approval and before this cycle's first Develop round:
        // count the planner-marked premium task beads against the held tier
        // policy's premiumCapPct. Over the cap: at most two scoped re-plans per
        // sprint (sprintState.premiumCap), then one operator decision that holds
        // Develop until answered. The engine never rewrites a bead's model
        // metadata. quality (no cap) is a no-op with no command and no log.
        await runPremiumCapGate({
            policy: tierPolicy,
            sprintState,
            cycle,
            log,
            // Beads already closed when this run started never count; held on
            // the run context so a resume keeps the original baseline.
            baseline: holdPremiumCapBaseline(context),
            listScope: () => bdListScoped(''),
            replan: async ({ count, attempt, maxReplans }) => runReplanPhase({
                phase, log, dispatchCtx,
                cycle, validated, targetIssues, requirementsContent,
                backlogMember,
                gitSync, updateDashboard,
                verifySetThisCycle, pendingRejectedNewTasks,
                devRounds: 0, eligibleReplan: [], replanIds: new Set(), replannedThisCycle: new Set(), perBeadFeedback: new Map(),
                command, sprintState, bdListScoped, extractContestedBeadIds,
                tierPolicy,
                premiumCap: {
                    // Only the OPEN premium beads can still move to a lower tier.
                    premiumIds: count.openPremiumIds, mustMove: count.mustMove, capPct: count.capPct,
                    allowed: count.allowed, total: count.total, attempt, maxReplans,
                },
            }),
            raiseDecision: async ({ count, decision }) => {
                const scopeBeads = await bdListScoped('');
                const record = await gitSync.withOpenSyncBracket(() => recordPendingDecision({
                    sprintState, decision, raisedBy: 'the premium-cap gate', cycle, round: null,
                    command, member: backlogMember, scopeBeads, log,
                }));
                // Every premium bead waits on the same decision: set aside
                // under its decisionId, so the answer releases them together.
                if (record) {
                    for (const id of count.openPremiumIds) {
                        if (sprintState.doctorBlockedIds.has(id)) continue;
                        sprintState.doctorBlockedIds.set(id, {
                            kind: 'dependent', blockedBy: record.beadId,
                            reason: `premium bead held with '${record.beadId}' by the premium-cap operator decision${record.decisionBeadId ? ` (${record.decisionBeadId})` : ''}`,
                            decisionId: record.decisionId, cycle, round: null,
                        });
                    }
                    await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
                }
                return record;
            },
            awaitDecision: async ({ record }) => {
                if (!record) return;
                if (decisionWait && decisionWait.hasPending()) {
                    await decisionWait.awaitAnswer({ where: `premium-cap gate C${cycle}`, cycle });
                    return;
                }
                log(`[tier-cap] C${cycle}: the premium-cap decision ${record.decisionId} cannot hold the run here ` +
                    `(${decisionWait ? 'its decision bead could not be filed' : 'this run has no pause/resume channel'}); ` +
                    'its premium bead(s) stay set aside and Develop runs the rest of the plan.');
            },
        });

        // =======================
        // 1c. Doer tier eligibility (tier-eligibility.mjs)
        // =======================
        // Run before EVERY Develop round (the plan, reviewer newTasks and
        // re-plans can change the open beads): check the tiers the open task
        // beads run at against the doers' declared tiers. Under up/down a
        // WARN once per tier in use that falls back; under fail the sprint
        // stops there, before that round's doer dispatch, naming each tier,
        // its beads and the doers' tiers.
        const checkPlannedDoerTiers = async () => {
            if (!tierRouting || !tierRouting.active) return;
            const [scopeAll, parentIds, liveLeafIds] = await Promise.all([
                bdListScoped(''), decomposedParentIds(), beadsScope.liveEvidenceLeafIds(),
            ]);
            const targets = new Set(targetIssues);
            // The tier each bead runs at, by Develop's own lane/segment rule
            // (a [test] bead rides its lane's tier).
            const planned = plannedDoerTiers({
                beads: scopeAll
                    .filter((b) => b.status !== 'closed' && !parentIds.has(b.id) && !liveLeafIds.has(b.id))
                    .filter((b) => targets.has(b.id) || !b.issue_type || b.issue_type === 'task'),
                tierPolicy,
                escalations: sprintState.tierEscalations,
                normalizeTierToken,
            });
            const doerCheck = tierRouting.checkDoerTiers(planned);
            if (doerCheck.unserved.length > 0) {
                const message = formatDoerTierRefusal(doerCheck.unserved, tierRouting.doerServedSummary());
                log(message);
                throw new TierEligibilityError(message, { unserved: doerCheck.unserved });
            }
            for (const w of doerCheck.warnings) {
                if (loggedDoerTierWarnings.has(w)) continue;
                loggedDoerTierWarnings.add(w);
                log(w);
            }
        };

        // =======================
        // 2. Execution Prep
        // =======================
        // `bd list --ready --json` does not guarantee a stable ordering: it
        // returns beads by `created_at` descending, but `created_at` has only
        // 1-second resolution, so beads created within the same second tie with
        // no reproducible tie-break. Bead `id` is not a safe sort key either --
        // it carries a random per-scratch-dir suffix. `title` is the only field
        // both guaranteed present and stable across runs, so it orders here
        // (with `id` as a final tie-break for identical titles). Without this,
        // dispatch order -- and which physical doer member each streak
        // round-robins to -- would vary between two otherwise-identical runs.
        //
        // The type filter mirrors, engine-side, the doer contract's "only claim
        // issue_type=task" rule at SEEDING time: a non-task bead handed to a
        // doer produces a deterministic contract-mandated refusal, so paying a
        // full LLM dispatch to hear it back is pure token waste. It touches
        // neither readiness semantics nor readyLeafBeads()'s structural parent
        // guard. Childless non-task beads stay in scope for the PLANNER, whose
        // contract decomposes them into task children; they just never reach a
        // doer streak directly.
        //
        // EXEMPTION -- target issues: a childless leaf TARGET is seeded into
        // scope whatever its recorded type, because if planning leaves it
        // childless, direct dispatch is the sprint's only path to it. The
        // filter exists to stop NON-target parents/bugs from wasting doer
        // dispatches, never to make a sprint's own target unreachable.
        const targetIssueSet = new Set(targetIssues);
        let readyBeads = (await dispatchableReadyLeafBeads())
            .filter((b) => targetIssueSet.has(b.id) || !b.issue_type || b.issue_type === 'task')
            .slice().sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));

        // Per-cycle self-heal (not just pre-sprint, see reclaimStaleInProgress's
        // doc comment): only when THIS cycle's ready set is otherwise empty --
        // mirrors the pre-sprint gate exactly, and keeps the common case (real
        // ready work every cycle) issuing zero extra `bd` calls, unlike an
        // unconditional per-cycle check. Reclaim any bead orphaned in_progress
        // since before this sprint launched, then recompute readiness, so a
        // claim orphaned mid-run (or reused from a prior aborted incarnation on
        // relaunch) self-heals on the very next cycle instead of silently
        // blocking every cycle after it for the rest of the sprint.
        if (readyBeads.length === 0) {
            const notDoneBeadsThisCycle = await bdListScoped(`--status=${NOT_DONE_STATUSES} --json`);
            const { reclaimedIds: cycleReclaimedIds } = await reclaimStaleInProgress({
                notDoneBeads: notDoneBeadsThisCycle,
                reasonTag: `Cycle ${cycle} self-heal`,
            });
            if (cycleReclaimedIds.length > 0) {
                log(`Cycle ${cycle} self-heal: reclaimed ${cycleReclaimedIds.length} orphaned bead(s), re-checking readiness: ${cycleReclaimedIds.join(', ')}.`);
                readyBeads = (await dispatchableReadyLeafBeads())
                    .filter((b) => targetIssueSet.has(b.id) || !b.issue_type || b.issue_type === 'task')
                    .slice().sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
            }
        }

        // The second plan-cap-deferral abort condition: deferring the contested
        // beads must never silently leave nothing dispatchable. An empty
        // readyBeads list is not normally an abort signal (Cycle Evaluation
        // decides completion), but immediately after a deferral it means the
        // approved remainder was empty all along, which is the same failure as
        // a whole-plan-contested exhaustion.
        // After this run closed work it is a carry-over exit naming the
        // deferred beads instead (planRejectedCarryOver).
        if (planCapDeferredIds.length > 0 && readyBeads.length === 0) {
            const rejected = new SprintPlanRejectedError(
                `Plan phase for cycle ${cycle}: after deferring contested bead(s) ` +
                `[${planCapDeferredIds.join(', ')}] per plan-cap exhaustion, the resulting ready set is empty. ` +
                'Refusing to proceed to Develop with nothing dispatchable.',
                {
                    notes: lastVerdict ? lastVerdict.notes : null,
                    cycle,
                    planningRounds,
                    details: {
                        contestedIds: planCapDeferredIds,
                        findings: lastVerdict && Array.isArray(lastVerdict.findings) ? lastVerdict.findings : null,
                    },
                }
            );
            const deferralCarryOver = await planRejectedCarryOver(rejected, { where: `Plan C${cycle} (after plan-cap deferral)`, cycle });
            if (!deferralCarryOver) throw rejected;
            carryOverExit = deferralCarryOver;
            log(`Cycle ${cycle}: ${formatCarryOverNotes(carryOverExit)} Exiting cycle loop to Finalization${carryOverExit.atGoalIds.length > 0 ? '; the sprint verdict will be FAIL' : ''}.`);
            endGroup();
            break;
        }

        // An empty `--ready` list is NOT, by itself, evidence the sprint
        // is complete -- it only means there's nothing dispatchable to a
        // doer THIS cycle (e.g. everything is currently blocked or
        // in_progress). The real completion decision happens in the Cycle
        // Evaluation section below, using the goal-priority `--status`
        // check. Here we simply skip the Develop/Review loop for this cycle
        // when there's nothing ready, and still run Deploy/Integration +
        // Cycle Evaluation so a permanently-blocked bead is surfaced by the
        // stall-abort / final-verdict evidence rather than by this loop
        // silently `break`-ing out and being mistaken for success.
        // Whether this cycle left nothing a doer could still work: no ready
        // bead at all, or the Develop/Review loop ended with none open. Read
        // by the in-cycle deploy retry below.
        let nothingLeftToDevelop = readyBeads.length === 0;
        if (readyBeads.length === 0) {
            log('No ready beads to dispatch this cycle (may be blocked/in_progress work remaining) -- skipping Develop/Review loop for this cycle.');
        } else {
        developRanThisCycle = true;
        // =======================
        // 3. Develop & Review Loop
        // =======================
        //
        // Every agent() dispatch below is consumed by the orchestrator -- no
        // result is ever logged-and-discarded. `doerPool` contains every
        // configured member, and each doer branch round-robins across the full
        // pool rather than collapsing onto one member.
        let devRounds = 0;
        let lastStillOpenCount = 0;  // Track for round-cap detection at loop exit

        // beadId -> reviewer feedback text for the NEXT round, populated only
        // for beads actually named in a CHANGES_NEEDED verdict's `reopenIds`:
        // per-bead routing, not a blanket broadcast of the whole verdict to
        // every doer.
        const perBeadFeedback = new Map();

        // Union of every bead id a reviewer verdict THIS cycle flagged via the
        // optional `replanIds` field: the bead was reopened, but its ACCEPTANCE
        // CRITERIA are themselves defective and can only be corrected by a
        // planner, not by re-development. Scoped to the cycle -- a defect
        // flagged here is re-scoped by this cycle's own handoff and must not
        // leak into the next. Populated after each round's reopenIds are
        // applied; consulted at the top of the next iteration.
        const replanIds = new Set();

        // Loop guard for the in-cycle scoped replan: bead ids that have ALREADY
        // been through one scoped planner+plan-review pass THIS cycle. Enforces
        // max one scoped replan per bead per cycle -- a bead flagged a second
        // time is refused at the reviewer fold-in below rather than re-planned,
        // so a defective bead can never ping-pong replan<->develop endlessly
        // within a cycle. Scoped to the cycle, like replanIds.
        const replannedThisCycle = new Set();

        const doerPool = getMembersForRole(ROLE_DOER);

        while (devRounds < 3) {
            // Answers recorded while the previous round ran are applied (and
            // pushed) now, inside a sync bracket, so the released bead is in
            // this round's ready set instead of waiting for the next cycle.
            await applyRecordedDecisionAnswers();

            // Same stable ordering and doer-dispatchability filter as
            // `readyBeads` above, and both must apply HERE too: this in-loop
            // list is the one that actually feeds the streak-assignment prompt
            // and the doerPool round-robin index. A bug/feature bead created
            // after the plan phase (a reviewer newTask, an out-of-band filing)
            // would otherwise land in a doer streak and burn a dispatch on a
            // contract-bound refusal. Same target-issue exemption as above.
            const currentReadyAll = (await dispatchableReadyLeafBeads())
                .filter((b) => targetIssueSet.has(b.id) || !b.issue_type || b.issue_type === 'task')
                .slice().sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));

            if (currentReadyAll.length === 0) break;

            // Start-of-round set-aside check: when every still-ready bead is set
            // aside for this run (doer-BLOCKED or a dependent of one, or publish
            // blocked by a permission-scope push failure), stall now
            // if nothing else open can progress; otherwise skip the remaining
            // rounds (nothing here is dispatchable) and go on to Cycle
            // Evaluation. Mixed rounds are passed through unchanged --
            // ./phases/develop.mjs excludes the set-aside beads itself.
            const roundSetAside = sprintState.doctorBlockedIds instanceof Map ? sprintState.doctorBlockedIds : new Map();
            const roundPublishBlocked = sprintState.permissionScopeBlockedBeads instanceof Map ? sprintState.permissionScopeBlockedBeads : new Map();
            if ((roundSetAside.size > 0 || roundPublishBlocked.size > 0)
                && currentReadyAll.every((b) => roundSetAside.has(b.id) || roundPublishBlocked.has(b.id))) {
                // true: an operator answered a pending decision while the run
                // was paused -- re-read the ready set (the released bead is
                // in it again) and dispatch this round.
                const roundStall = await throwIfSetAsideStall({ where: `start of Develop C${cycle} R${devRounds + 1}`, cycle });
                if (roundStall === true) continue;
                // A set-aside stall after this run closed work never finishes
                // the run here: it only ends the Develop loop, so Deploy and
                // Integration Test still run for the work closed earlier in
                // the cycle. Cycle Evaluation re-checks and owns the exit to
                // Finalization (the carry-over).
                if (roundStall && roundStall.carryOver) {
                    log(
                        `Develop C${cycle} R${devRounds + 1}: every open in-scope bead is set aside for this run, but this run ` +
                        `already closed work (${roundStall.carryOver.closedIds.join(', ')}) -- ending the Develop loop; ` +
                        'Deploy and Integration Test still run this cycle.'
                    );
                    break;
                }
                log(
                    `Develop C${cycle} R${devRounds + 1}: every still-ready bead is set aside for this run ` +
                    `(${currentReadyAll.map((b) => b.id).join(', ')}) -- skipping the remaining develop/review rounds this cycle.`
                );
                break;
            }

            // In-cycle SCOPED replan, taken on a bead's FIRST replan flag: when
            // a reviewer flags a still-ready bead via `replanIds` -- its
            // acceptance criteria are defective and cannot be satisfied by
            // re-development -- dispatch a scoped planner pass over exactly
            // those beads' subtree plus a scoped plan-review of the result,
            // within this same cycle, then resume develop rounds so the amended
            // bead is re-dispatched to a doer now rather than waiting on the
            // next cycle's full planner. `replannedThisCycle` makes this fire at
            // most once per bead per cycle: a second flag is refused at the
            // reviewer fold-in and falls through to the exclude/break
            // short-circuit below instead. A scoped replan pass consumes one
            // develop round, so a replan<->develop ping-pong cannot outrun the
            // round cap.
            const eligibleReplan = currentReadyAll.filter((b) => replanIds.has(b.id) && !replannedThisCycle.has(b.id));
            if (eligibleReplan.length > 0) {
                // The phase body lives in ./phases/replan.mjs
                // (apra-fleet-3swo.6.7), which receives this round's state
                // explicitly instead of closing over the loop locals here. It
                // returns nothing: its only outputs are in-place mutations of
                // the `replanIds`/`replannedThisCycle` Sets passed to it, which
                // the next iteration of this loop reads back off these same
                // bindings. The eligibility filter above, the `devRounds`
                // increment (a replan pass CONSUMES one develop round, which is
                // what stops a replan<->develop ping-pong outrunning the round
                // cap) and the `continue` below stay here: the first decides
                // whether the phase runs at all and the last is loop control.
                devRounds++;
                await runReplanPhase({
                    phase, log, dispatchCtx,
                    cycle, validated, targetIssues, requirementsContent,
                    backlogMember,
                    gitSync, updateDashboard,
                    verifySetThisCycle, pendingRejectedNewTasks,
                    devRounds, eligibleReplan, replanIds, replannedThisCycle, perBeadFeedback,
                    command, sprintState, bdListScoped, extractContestedBeadIds,
                    tierPolicy,
                });
                continue;
            }

            // Replan short-circuit for beads whose scoped replan did not land.
            // Re-dispatching a replan-flagged bead to a doer is a predictably
            // wasted round: it is reopened, but its acceptance criteria are
            // defective. If EVERY still-ready bead this round is flagged, skip
            // all further develop/review rounds this cycle and let Cycle Eval
            // hand off to the next cycle's planner, which re-reads bead comments
            // and can re-scope. A MIX still runs a round with only the flagged
            // beads excluded from streak assignment, so real dev work is never
            // blocked on a defect in an unrelated bead's criteria. An empty
            // `replanIds` makes this a no-op.
            const currentReady = currentReadyAll.filter((b) => !replanIds.has(b.id));
            if (currentReady.length === 0) {
                log(
                    `[fleet-sprint] replan short-circuit: all ${currentReadyAll.length} still-ready bead(s) this cycle ` +
                    `are replan-flagged (${currentReadyAll.map((b) => b.id).join(', ')}) -- their acceptance criteria ` +
                    `need planner correction, not re-development. Skipping remaining develop/review rounds this cycle ` +
                    `and proceeding to Cycle Eval.`
                );
                break;
            }
            if (currentReady.length < currentReadyAll.length) {
                const excludedIds = currentReadyAll.filter((b) => replanIds.has(b.id)).map((b) => b.id);
                log(
                    `[fleet-sprint] replan short-circuit: excluding replan-flagged bead(s) ${excludedIds.join(', ')} from ` +
                    `this round's streak assignment (acceptance criteria defect flagged by reviewer; will be re-scoped ` +
                    `by the next cycle's planner) -- the remaining ${currentReady.length} bead(s) still run this round.`
                );
            }

            devRounds++;
            // =======================
            // 3a. Develop round
            // =======================
            // The phase body lives in ./phases/develop.mjs (apra-fleet-3swo.6.7),
            // which receives this round's state explicitly instead of closing
            // over the loop locals here. `devRounds` is incremented HERE, next
            // to the loop counter it belongs to, and handed over only to build
            // the round label. It hands back the two values the Review phase
            // below reads: this round's per-streak attribution and the stable
            // (title, id) sort key that keeps Review's evidence command and
            // reviewer prompt free of doer-completion-order drift.
            await checkPlannedDoerTiers();
            const { streakOutcomes, readyTitleById } = await runDevelopPhase({
                phase, log, command, parallel, dispatchCtx,
                cycle, validated, args, backlogMember,
                sprintState, gitSync, updateDashboard,
                kbPriming, kbWork, kbInjection, kbSprintContext,
                devRounds, currentReady, doerPool, perBeadFeedback,
                bdListScoped,
                fetchAllBeadsShared,
                claimBeadsBatched,
                verifyDoerStreakClosed,
                normalizeTierToken,
                kbQueryTerms,
                tierPolicy,
                tierRouting,
            });
            for (const o of streakOutcomes) {
                for (const id of (o.beadIds || [])) workedOnBeadIds.add(id);
            }
            orphanClaims.recordOutcomes(streakOutcomes);
            // Dispatched by this run: the pre-launch rule never touches these
            // again (see preLaunchSettledIds).
            for (const o of streakOutcomes) {
                for (const id of (o.beadIds || [])) preLaunchSettledIds.add(id);
            }

            // --- Review: self-contained, schema-validated, orchestrator-applied ---
            // The phase body lives in ./phases/review.mjs
            // (apra-fleet-3swo.6.5), which receives this round's state
            // explicitly instead of closing over the loop locals here. It is
            // handed the two values the Develop phase above just returned --
            // this round's per-streak attribution and the stable (title, id)
            // sort key -- and it mutates `replanIds`, `replannedThisCycle`,
            // `perBeadFeedback` and `rejectedNewTasks` in place exactly as the
            // closure did. Only the three genuinely REASSIGNED values travel
            // back through this destructuring assignment; on the round where
            // every streak failed (empty review scope) they come back
            // unchanged, which is why no `if` is needed here.
            ({ lastReviewVerdict, reviewedThisCycle, pendingRejectedNewTasks, lastBuildFailing, belowGoalOnlySkippedIds: reviewBelowGoalOnlyIds } = await runReviewPhase({
                phase, log, command,
                cycle, validated, targetIssues, backlogMember,
                gitSync, sprintState,
                replanIds, replannedThisCycle, perBeadFeedback, rejectedNewTasks,
                devRounds, streakOutcomes, readyTitleById,
                lastReviewVerdict, reviewedThisCycle, pendingRejectedNewTasks, lastBuildFailing,
                belowGoalOnlySkippedIds: reviewBelowGoalOnlyIds,
                dispatchReview, bdListScoped, goalMax, recordReopen, exemptReopen,
                workedOnIds: workedOnBeadIds,
                childIdAllocator, sprintMutexId,
                computeChildFloor, createChildBeadWithAllocatedId,
                trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
                tierPolicy,
            }));
            await resolveReopenShas();

            await updateDashboard();

            // readyLeafBeads(), not raw bdListScoped('--ready --json'): a
            // childful --issue target that is still "ready" per bd's own
            // definition (e.g. before its children exist yet, or between
            // children closing and the next Route step routing it to verify)
            // must not read as "work still pending" here -- it is never a
            // dispatchable leaf, so it must not keep this loop from
            // organically completing (apra-fleet-66u.1/66u.2 rework).
            const stillOpen = await dispatchableReadyLeafBeads();
            lastStillOpenCount = stillOpen.length;  // Track for post-loop round-cap detection

            if (stillOpen.length === 0) {
                log('All beads processed this cycle -- cycle organically complete.');
                nothingLeftToDevelop = true;
                break;
            } else {
                log(`System found ${stillOpen.length} beads still open/ready. Looping back to develop.`);
            }
        }

        // Check if we exited due to round cap (devRounds === 3) with work still pending
        if (devRounds === 3 && lastStillOpenCount > 0) {
            log(`Develop/Review round cap (3) reached this cycle with ${lastStillOpenCount} bead(s) still open/reopened -- deferring to next cycle.`);
        }
        } // end Develop & Review loop (skipped when readyBeads.length === 0)

        // =======================
        // 4. Deploy & Integration
        // =======================
        //
        // Runbook probes: a single platform-agnostic probe helper, dispatched
        // via `command(..., { failSoft: true })`. A probe failure (transient
        // error, portability quirk on a given member, etc.) SKIPS the dependent
        // phase with a logged warning -- it must never throw and kill the
        // sprint.
        // The deploy.md probe fails CLOSED: a probe command failure (not a
        // clean "not found") must not read as "no deploy.md", or it would
        // clear lastDeployFailure/deployBlockedCycles and hide an earlier
        // deploy failure or set-aside from both satisfied-exit gates and the
        // Final Review verdict gate. It records this cycle's deploy failure.
        const deployProbe = await probeFileExistsDetailed('deploy.md', getMemberForRole('deployer'));
        const hasDeploy = deployProbe.exists || deployProbe.failed;
        const hasPlaybook = await probeFileExists('integ-test-playbook.md', getMemberForRole('integ-test-runner'));

        let deployedThisCycle = false;
        // Teardown bookkeeping for this cycle (see the finally below).
        const deployerMember = getMemberForRole('deployer');
        let deployDispatchedThisCycle = false;
        let deployRetriedThisCycle = false;
        // The last deploy attempt got no report from the deployer (an outage, a
        // timeout): no deploy result, so it neither retries here nor ends the sprint.
        let deployUnreported = false;
        let integRanThisCycle = false;
        let teardownAfterLastDeploy = true;
        // Whether the engine tears down after this cycle's deploy (the
        // deployer's shell has a Teardown block): drives the role prompts.
        let engineTeardownThisCycle = false;
        // apra-fleet-66u.2: declared here, OUTSIDE the `if (hasPlaybook &&
        // deployedThisCycle)` block below, so Cycle Evaluation's
        // verifyDispatchAttempts/verifyDispatchClosures tracking can see it
        // regardless of whether Integ Test actually ran this cycle -- an
        // in-block `let` is unreachable once that block's scope ends, which
        // is exactly what threw a ReferenceError here before this hoist.
        // Defaults to empty so a cycle where Integ Test never dispatched (no
        // playbook, or Deploy failed) correctly counts as "no verify
        // dispatch attempt", not a crash.
        let verifySetForIntegTest = [];
        // This cycle's per-verify-bead integ outcome (phases/integ-test.mjs),
        // null when Integration Test did not run.
        let integVerifyOutcome = null;
        // Deploy + Integration Test run inside this try: its finally runs
        // deploy.md's Teardown whenever a deploy was dispatched this cycle --
        // after the test passed, failed or was skipped, and after a deploy
        // that failed half way -- never between deploy and test.
        try {
        if (deployProbe.failed) {
            deployFailures.push({ cycle, notes: `deploy.md probe failed, deploy status unknown (fail closed): ${deployProbe.error}` });
        }

        // Deploy set aside for the run (a Permissions pre-step failure in an
        // earlier cycle -- see DEPLOY SET-ASIDE in ./phases/deploy.mjs): never
        // dispatch the deployer again; this cycle's deploy counts as failed.
        const deploySetAside = sprintState.deploySetAside || null;
        if (deployProbe.failed) {
            log(`Skipping Deploy Phase C${cycle}: the deploy.md probe failed (${deployProbe.error}); counting this cycle's deploy as failed. Skipping Integration Test phase.`);
            recordDeploy(sprintState, cycle, { ok: false, blocked: true, notes: `the deploy.md probe failed (${deployProbe.error}); counted as failed` });
        } else if (hasDeploy && deploySetAside) {
            log(`Skipping Deploy Phase C${cycle}: ${formatDeploySetAsideNotes(deploySetAside)}. Skipping Integration Test phase.`);
            recordDeploy(sprintState, cycle, { ok: false, blocked: true, notes: `set aside for the run: ${formatDeploySetAsideNotes(deploySetAside)}` });
        } else if (hasDeploy) {
            // The phase body lives in ./phases/deploy.mjs
            // (apra-fleet-3swo.6.5), which receives its state explicitly
            // instead of closing over runSprintCycle's locals. The
            // `probeFileExists('deploy.md')` probe above and the `else` branch
            // below stay here: the probe is what decides whether this phase
            // runs at all, and the flag it produces is read much later by
            // Cycle Evaluation. A failure is pushed onto `deployFailures` in
            // place, exactly as the closure did; `deployedThisCycle` is the one
            // value that is reassigned, so it comes back as a return value.
            //
            // Each attempt is preceded by teardownCtl.beforeDeploy: an
            // instance record still there (an earlier teardown failed, or an
            // earlier sprint crashed) is torn down first, and a teardown that
            // fails again means this deploy is not started.
            const runDeployAttempt = async () => {
                const pre = await teardownCtl.beforeDeploy({ member: deployerMember, cycle });
                for (const ev of pre.events) recordTeardown(sprintState, cycle, ev);
                if (!pre.proceed) {
                    deployFailures.push({ cycle, notes: pre.reason });
                    recordDeploy(sprintState, cycle, { ok: false, notes: pre.reason, blocked: true });
                    log(`Deploy C${cycle} NOT started: ${pre.reason} Skipping Integration Test phase.`);
                    return false;
                }
                if (teardownBaseDeployAbsent && !teardownBaseAbsentWarned) {
                    teardownBaseAbsentWarned = true;
                    log(`[teardown] WARNING: deploy.md is not on the base branch origin/${validated.baseBranch}, so the engine runs no Teardown this sprint; instances this sprint's deploys start are left running. Merge deploy.md with a Teardown section to the base branch.`);
                }
                deployDispatchedThisCycle = true;
                teardownAfterLastDeploy = false;
                engineTeardownThisCycle = !!pre.engineTeardown;
                ({ deployedThisCycle, unreported: deployUnreported } = await runDeployPhase({
                    phase, log, dispatchCtx,
                    cycle, sprintSelfIdLine,
                    getMemberForRole, ensureUnattendedAuto, ensureDeployPermissions,
                    sprintState,
                    deployFailures, deployedThisCycle,
                    engineTeardown: engineTeardownThisCycle,
                }));
                const failure = latestDeployFailure({ hasDeploy: true, deployedThisCycle, cycle, deployFailures });
                recordDeploy(sprintState, cycle, { ok: deployedThisCycle, notes: failure ? failure.notes : null, unreported: deployUnreported });
                return true;
            };
            const dispatched = await runDeployAttempt();
            // A failed deploy with nothing left to develop: after a verified
            // teardown, deploy (and test) once more in this same cycle instead
            // of paying a whole new cycle for it. Never without a teardown that
            // passed (the old instance would make the retry fail the same way),
            // never for a deploy set aside for the run.
            if (dispatched && shouldRetryDeployInCycle({
                deployedThisCycle, nothingLeftToDevelop,
                deploySetAside: sprintState.deploySetAside || null,
                teardownRunnable: engineTeardownThisCycle,
                unreported: deployUnreported,
                stopped: runStopped(),
            })) {
                teardownAfterLastDeploy = true;
                const td = await teardownCtl.afterDeploy({ member: deployerMember, cycle, when: 'after the failed deploy' });
                if (td) recordTeardown(sprintState, cycle, td);
                if (td && td.status === 'verified') {
                    log(`Deploy C${cycle} failed with nothing left to develop; the teardown passed, so the deploy runs once more in this cycle.`);
                    deployRetriedThisCycle = await runDeployAttempt();
                } else {
                    log(`Deploy C${cycle} failed with nothing left to develop; it is not retried in this cycle because the teardown did not pass.`);
                }
            }
        } else {
            log('Skipping Deploy Phase (no deploy.md found, or the probe itself failed -- see prior log line)');
        }
        lastDeployFailure = latestDeployFailure({ hasDeploy, deployedThisCycle, cycle, deployFailures, deploySetAside });
        if (!lastDeployFailure) deployBlockedCycles = 0;

        if (hasPlaybook && deployedThisCycle && lastBuildFailing) {
            // The last review that ran reported the build/tests failing and no
            // later review has reported them passing: Integration Test is not
            // dispatched against a red branch (it would run a subset of tests
            // and could close verify-set beads the red suite covers). Recorded
            // in integFailures so Final Review and the sprint report see it.
            log(formatRedBuildIntegSkipReason(cycle));
            integFailures.push(redBuildIntegSkipEntry(cycle));
            recordInteg(sprintState, cycle, { ran: false, notes: 'skipped: the last review reported the build or tests failing' });
            redBuildIntegSkip = { cycle };
        } else if (hasPlaybook && deployedThisCycle) {
            redBuildIntegSkip = null;
            // The phase body lives in ./phases/integ-test.mjs
            // (apra-fleet-3swo.6.8), which receives its state explicitly
            // instead of closing over runSprintCycle's locals. The two
            // probeFileExists() runbook probes above, the hoisted
            // `let verifySetForIntegTest = []` and both "Skipping Integration
            // Test Phase" else branches below all stay here: the probes decide
            // whether this phase runs at all, and the verify set they feed is
            // read by Cycle Evaluation whether or not it ran. integFailures and
            // verifyEverIds are mutated in place exactly as the closure did;
            // the three genuinely reassigned values come back. The verify
            // bounce cap on the gap bugs it filed runs at Cycle Evaluation,
            // after the backlog D-pull (applyVerifyGapAccounting below).
            const integFailuresBefore = integFailures.length;
            integRanThisCycle = true;
            ({ verifySetForIntegTest, integTestRunnerDispatchCount, integTestRunnerSpend, integVerifyOutcome } = await runIntegTestPhase({
                phase, log, dispatchCtx,
                cycle, targetIssues, sprintSelfIdLine,
                budget,
                integFailures, verifyEverIds,
                verifySetForIntegTest, integTestRunnerDispatchCount, integTestRunnerSpend,
                getMemberForRole, ensureUnattendedAuto, ensureDeployPermissions,
                bdListScoped, fetchAllBeadsShared, updateDashboard,
                excludedVerifyIds: new Set([
                    ...needsEvidenceVerifyIds.keys(),
                    // Held by the verify reopen guard at the verify-gap cap:
                    // a reopened-unchanged carry-over, or a NEEDS-DECISION
                    // still set aside.
                    ...[...deferredVerifyIds].filter(([, v]) => isReopenGuardEntry(v)).map(([id]) => id),
                    ...[...reopenGuardDecisionIds].filter((id) => sprintState.doctorBlockedIds instanceof Map && sprintState.doctorBlockedIds.has(id)),
                ]),
                engineTeardown: engineTeardownThisCycle,
            }));
            if (integVerifyOutcome && Array.isArray(integVerifyOutcome.bugsFiled)) integBugsByCycle.set(cycle, integVerifyOutcome.bugsFiled);
            const newIntegFailure = integFailures.length > integFailuresBefore ? integFailures[integFailures.length - 1] : null;
            recordInteg(sprintState, cycle, {
                ran: true, ok: !newIntegFailure, inconclusive: !!(newIntegFailure && newIntegFailure.inconclusive),
                notes: newIntegFailure ? newIntegFailure.notes : null,
            });
        } else if (hasPlaybook && !deployedThisCycle) {
            log('Skipping Integration Test Phase (deploy did not succeed this cycle, or no deploy.md was present to attempt)');
            recordInteg(sprintState, cycle, { ran: false, notes: 'skipped: no successful deploy this cycle' });
        } else {
            log('Skipping Integration Test Phase (no playbook found, or the probe itself failed -- see prior log line)');
            recordInteg(sprintState, cycle, { ran: false, notes: 'skipped: no integ-test-playbook.md, or its probe failed' });
        }
        } finally {
            // Never after a stop: the deployer's or test runner's prompt may
            // still be running then; main() runs the teardown once the
            // sprint's prompts have ended.
            if (deployDispatchedThisCycle && !teardownAfterLastDeploy && !runStopped()) {
                try {
                    teardownAfterLastDeploy = true;
                    const when = !deployedThisCycle ? 'after the failed deploy' : integRanThisCycle ? 'after integration test' : 'after the deploy (no integration test ran)';
                    const td = await teardownCtl.afterDeploy({ member: deployerMember, cycle, when, keepRecord: deployUnreported });
                    if (td) recordTeardown(sprintState, cycle, td);
                } catch (err) {
                    log(`[teardown] WARNING: the teardown after this cycle's deploy could not run: ${err && err.message ? err.message : String(err)}`);
                }
            }
        }
        // The commits first seen on the branch this cycle, for the per-cycle
        // record of the Final Review (one read-only git log on the reviewer's
        // member, which pulled the branch for this cycle's review).
        await recordCycleCommits(cycle);

        // =======================
        // 5. Cycle Evaluation: goal-priority exit + stall-abort
        // =======================
        //
        // Real completion is "zero NOT_DONE_STATUSES beads in scope at or
        // above the goal priority AND the last reviewer verdict this cycle
        // was APPROVED" -- deliberately NOT `bd list --ready == []`, which
        // reads a permanently-blocked or orphaned in_progress bead as
        // success. See goalPriorityMax()/NOT_DONE_STATUSES above.
        //
        // D-pull the orchestrator's beads clone BEFORE the cycle-evaluation
        // counts so the completion/stall math reads the current cross-member
        // beads state (every member's D-pushed closes) rather than the
        // orchestrator's stale local copy.
        // Thread the backlog member's REGISTERED shell into dolt-settle,
        // guarded on args.callTool the same way the pre-dispatch bracket is
        // (apra-fleet-7dir.24).
        const cycleEvalSettleShell = await resolveSettleShell({ args, member: backlogMember, log, sprintState });
        await gitSync.syncBeadsBefore(backlogMember, { fatal: true, settle: buildSettleCallback(backlogMember, { command, log, shell: cycleEvalSettleShell }) });
        // Verify-fail bounce cap on this cycle's gap bugs, run HERE -- after
        // the backlog D-pull just above and before any exit-gate math -- not
        // inside the Integ Test phase: the integ runner files and D-pushes its
        // gap bugs from its own member, so the backlog clone can resolve their
        // parents only once it has pulled. Reuses this pull (no extra D-pull).
        // It feeds verifyGapCounts, deferredVerifyIds (the exit gate) and
        // integVerifyOutcome.gapParentIds (the needs-external-evidence reset);
        // a lookup that still misses is a WARN plus an integFailures entry.
        if (integVerifyOutcome) {
            const { gapParentIds } = await applyVerifyGapAccounting({
                log, command, cycle, backlogMember,
                bugsFiled: integVerifyOutcome.bugsFiled,
                namedGaps: integVerifyOutcome.namedGaps,
                verifySetIds: integVerifyOutcome.dispatchedIds,
                verifyGapCounts, integFailures, deferredVerifyIds,
                parseBdJson, VERIFY_GAP_LIMIT,
            });
            integVerifyOutcome.gapParentIds = gapParentIds;
            // The reopen guard (./verify-reopen-guard.mjs): a reviewer-reopened
            // bead this dispatch closed again with no commit on a non-metadata
            // path since the reopen is reopened here, BEFORE the closed list
            // below is read, so it is never counted as verified. A refusal is
            // a verdict, so it also resets the needs-external-evidence count.
            // It runs even after an infra-inconclusive dispatch: a close the
            // runner made before its envelope was lost is still a close.
            {
                // An answered reopen-guard decision is binding and is never
                // asked again. The answer is free text the engine does not
                // interpret, so the guard keeps checking the bead: an operator
                // who accepts it closes it (no Integration Test close to
                // refuse); a later refusal on unchanged code goes straight to
                // the reopened-unchanged carry-over instead of a new decision.
                for (const id of [...reopenGuardDecisionIds]) {
                    if (sprintState.doctorBlockedIds instanceof Map && sprintState.doctorBlockedIds.has(id)) continue;
                    reopenGuardDecisionIds.delete(id);
                    reopenGuardAnsweredIds.add(id);
                }
                const guard = await applyReopenedVerifyCloseGuard({
                    log, command, cycle, backlogMember,
                    integMember: getMemberForRole('integ-test-runner'),
                    dispatchedIds: integVerifyOutcome.dispatchedIds,
                    reopenRecords, verifyGapCounts, integFailures, deferredVerifyIds,
                    parseBdJson, VERIFY_GAP_LIMIT,
                    answeredIds: reopenGuardAnsweredIds,
                    ...reopenGuardScopeReaders({
                        bdListScoped, workedOnIds: workedOnBeadIds,
                        liveEvidenceLabel: LIVE_EVIDENCE_LABEL, fixTitlePrefix: REOPEN_FIX_TITLE_PREFIX,
                    }),
                    raiseDecision: decisionWait ? async ({ id, record, gapCount }) => {
                        const scopeBeads = await bdListScoped('');
                        const recorded = await gitSync.withOpenSyncBracket(() => recordPendingDecision({
                            sprintState,
                            decision: {
                                beadId: id,
                                question:
                                    `A reviewer reopened ${id} at commit ${record.sha}${record.site ? ` (${record.site})` : ''}, and Integration Test ` +
                                    `has closed it again ${gapCount} time(s) with no commit since then on any non-metadata path, so the engine ` +
                                    `refused each close. Reviewer finding: ${record.reason || '(none recorded)'}. How should this bead proceed?`,
                                options: [
                                    { id: 'a', text: 'The reviewer finding stands: keep the bead open for new implementation work (file or reopen the fix task) before it is verified again.' },
                                    { id: 'b', text: 'The finding is resolved without a code change: close the bead yourself, citing the evidence, and the engine leaves it closed.' },
                                ],
                                recommendation: 'a, because the build the reviewer rejected has not changed on any non-metadata path.',
                            },
                            raisedBy: 'the verify reopen guard', cycle, round: null,
                            command, member: backlogMember, scopeBeads, log,
                        }));
                        if (recorded) await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
                        return recorded;
                    } : null,
                });
                for (const e of guard.escalated) if (e.via === 'decision') reopenGuardDecisionIds.add(e.id);
                if (guard.refusedIds.length > 0) {
                    integVerifyOutcome.gapParentIds = [...new Set([...integVerifyOutcome.gapParentIds, ...guard.refusedIds])];
                    await gitSync.syncBeadsAfter(backlogMember, { pushBeads: true });
                }
            }
        }
        // A decomposed parent (any bead that is itself someone's --parent,
        // including a childful --issue target) is excluded here the same way
        // readyLeafBeads() excludes it from dispatch: its own "done" status
        // comes from its children/verify-closure, never from being an
        // undispatchable leaf sitting open at goal priority forever. Whether
        // it must still close before the sprint may exit is owned entirely by
        // the separate stillOpenVerifyIds/verifyEverIds mechanism below, which
        // is scope- and structure-independent and does not have this blind
        // spot for the child-not-yet-verify-routed case in between.
        const [openAtGoalRaw, openAtGoalParentIds] = await Promise.all([
            bdListScoped(`--status=${NOT_DONE_STATUSES} --priority-max=${goalMax} --json`),
            decomposedParentIds(),
        ]);
        // apra-fleet-rp7a.1: a DEFERRED bead is dropped here for the same
        // reason a decomposed parent is -- the dispatcher can never offer it,
        // so leaving it in the open-at-goal set makes the completion check
        // unsatisfiable and freezes the stall detector's high-water mark. The
        // two filters are deliberately applied in this order and kept
        // separate: the decomposed-parent filter is about STRUCTURE (a parent
        // closes via its children), the deferred filter is about DISPATCH
        // ELIGIBILITY (see partitionDeferredBeads in ./beads-scope.mjs, which
        // phases/final-review.mjs applies to its closing count too). Only
        // 'deferred' changes meaning: a blocked or orphaned in_progress bead
        // still counts as open, exactly as NOT_DONE_STATUSES intends.
        // A verify-routed verification-only leaf (LIVE_EVIDENCE_LABEL in
        // ./beads-scope.mjs) is dropped too, for the same reason as a
        // verify-routed parent: only Integration Test closes it, and the
        // stillOpenVerifyIds gate below owns whether the exit waits for it
        // (so a needs-external-evidence carry-over releases it). A marked leaf
        // that was never verify-routed keeps holding the exit.
        const { active: openAtGoal, deferredIds: deferredAtGoalIds } =
            partitionDeferredBeads(openAtGoalRaw.filter((b) => !openAtGoalParentIds.has(b.id)
                && !(verifyEverIds.has(b.id) && hasLiveEvidenceMarker(b))));
        // Monotone across the sprint, like verifyEverIds: a bead that was
        // deferred in an earlier cycle and then reopened must still be named
        // in the closing text as something a human was asked to look at, and
        // a bead cannot drop out of the record by oscillating.
        for (const id of deferredAtGoalIds) deferredEverIds.add(id);
        // Named, never silently dropped -- a bead disappearing from the
        // completion math with no trace is the failure mode this filter exists
        // to fix. Every terminal path out of this loop enumerates them: the
        // per-cycle "Cycle N evaluation" line below (loop continues), the
        // goal-priority exit line (loop completes), the StalledSprintError
        // message (loop aborts), and the Final Review evidence + sprint
        // analysis document (phases/final-review.mjs, sprint-report.mjs).

        // Stall detection: track the closed-bead count for the WHOLE sprint
        // scope (not just goal-priority) so zero forward progress on ANY bead
        // is caught. `closedBeadsNow` is a genuinely fresh, correctly-scoped
        // `bd list --status=closed` read (bdListScoped always issues a real
        // command when a filter is passed) -- reused below instead of
        // fetchAllBeadsShared()'s snapshot, which is NOT refreshed by this
        // (or any other) bdListScoped call and can be stale by a full cycle
        // in a topology with no dolt sync remote (doltPullBefore/After are
        // both benign no-ops there, so nothing invalidates it): the integ
        // runner's own `bd close` happens inside an agent() dispatch, never
        // through the cache-invalidating command() wrapper.
        const closedBeadsNow = await bdListScoped('--status=closed --json --brief');
        const closedIdsNow = new Set(closedBeadsNow.map((b) => b.id));
        const closedCount = closedBeadsNow.length;
        closedCountHistory.push(closedCount);

        // apra-fleet-66u.2: track whether THIS cycle's Integ Test dispatch (if
        // any verify-routed beads were handed to it) actually closed any of
        // them, on the same live, correctly-scoped state closedCount above
        // just read. Feeds the stall-abort message below: "the verifier may
        // be failing" is only warranted when it NEVER once closed anything it
        // was asked to verify, not merely when the sprint later stalls for an
        // unrelated reason.
        if (verifySetForIntegTest.length > 0) {
            verifyDispatchAttempts++;
            const closedThisDispatch = verifySetForIntegTest.some((id) => closedIdsNow.has(id));
            if (closedThisDispatch) verifyDispatchClosures++;
        }

        // apra-fleet-jfo: a bead classified into the verify set this cycle is
        // real progress too -- it was implementation-complete work correctly
        // excluded from Plan/Develop, now awaiting real integration-test
        // verification (which cannot happen until IntegTest actually runs).
        // Without this, a cycle that closes every leaf bead under several
        // parents -- but closes none of the parents themselves, since only
        // IntegTest may do that -- reads as zero progress and stalls the
        // sprint, exactly what happened live 2026-08-02 on apra-fleet-l7n and
        // apra-fleet-2sn. `verifyEverIds` is monotone (only ever grows), so a
        // bead cannot re-earn credit by oscillating in and out of
        // eligibility -- the high-water-mark oscillation-proofing survives.
        // Engine-derived needs-external-evidence count (./verify-carry-over.mjs),
        // on the same live closed list: a verify-routed bead Integration Test
        // was handed, that is still open after it and has no gap bug filed
        // under it, was inconclusive this cycle. An infra dispatch failure
        // produced no verdict, so it neither counts nor resets.
        if (integVerifyOutcome && !integVerifyOutcome.inconclusive && integVerifyOutcome.dispatchedIds.length > 0) {
            const tripped = recordInconclusiveVerifyCycle(inconclusiveVerifyCounts, {
                dispatchedIds: integVerifyOutcome.dispatchedIds,
                closedIds: closedIdsNow,
                gapParentIds: integVerifyOutcome.gapParentIds,
                limit: NEEDS_EXTERNAL_EVIDENCE_CYCLE_LIMIT,
            });
            for (const id of tripped) {
                const reason = integVerifyOutcome.leftOpenReasons.get(id) || integVerifyOutcome.summary || '';
                needsEvidenceVerifyIds.set(id, { reason, cycles: inconclusiveVerifyCounts.get(id) });
                log(
                    `Cycle ${cycle}: ${id} was left open by Integration Test with no gap bug filed on ` +
                    `${inconclusiveVerifyCounts.get(id)} consecutive cycle(s) (limit ${NEEDS_EXTERNAL_EVIDENCE_CYCLE_LIMIT}) -- ` +
                    'carried over as needs-external-evidence: not dispatched to verify again and no longer holding the exit; ' +
                    `the sprint verdict will be FAIL.${reason ? ` Integ runner: ${reason}` : ''}`
                );
            }
        }

        // A verify-routed verification-only leaf (LIVE_EVIDENCE_LABEL) has no
        // closure path but Integration Test. When this run has no
        // integ-test-playbook.md or no deploy.md it can never be verified
        // here, so it is carried over now as needs-external-evidence with that
        // typed cause (forcing FAIL and naming it), instead of holding the
        // exit until the stall net fires. A failed deploy is not such a cause:
        // the deploy-retry path owns it.
        const runbookCause = integBlockCause({ hasPlaybook, hasDeploy });
        if (runbookCause && verifyEverIds.size > 0) {
            // From this cycle's Route snapshot: no extra bd call.
            const routeParentIds = new Set(routeBeads.filter((b) => b && b.parent).map((b) => b.parent));
            const liveLeafIds = new Set(routeBeads.filter((b) => hasLiveEvidenceMarker(b) && !routeParentIds.has(b.id)).map((b) => b.id));
            for (const id of verifyEverIds) {
                if (closedIdsNow.has(id) || needsEvidenceVerifyIds.has(id) || deferredVerifyIds.has(id) || !liveLeafIds.has(id)) continue;
                needsEvidenceVerifyIds.set(id, { reason: '', cycles: 0, unverifiableCause: runbookCause });
                log(
                    `Cycle ${cycle}: ${id} is a verification-only bead (${LIVE_EVIDENCE_LABEL}) and the Integration Test phase ` +
                    `cannot run in this run (${runbookCause}) -- carried over as needs-external-evidence: not waited on, ` +
                    'the sprint verdict will be FAIL.'
                );
            }
        }

        // A needs-external-evidence carry-over is progress in the same sense
        // a verify routing is (monotone, only ever grows): the bead was
        // resolved for this run, so the cycle that carries it over is not a
        // stale cycle.
        const progressScore = closedCount + verifyEverIds.size + needsEvidenceVerifyIds.size;
        // High-water-mark progress. A cycle only counts as progress when it sets
        // a NEW all-time high for this sprint -- returning to a previously-seen
        // value (even one different from the immediately prior cycle, e.g.
        // 5,4,5,4,...) is not progress.
        if (progressScore > highWaterClosedCount) {
            highWaterClosedCount = progressScore;
            staleCycles = 0;
        } else {
            staleCycles++;
        }

        // Immediate set-aside stall, checked BEFORE the STALL_CYCLE_LIMIT
        // stall and the deploy-blocked retry exit below, so neither can delay
        // it: everything left is set aside, so no later cycle can progress.
        // With work closed this run that is a carry-over, not an abort: exit
        // the cycle loop to Finalization (Final Review, Regression, Harvest,
        // Publish PR) with the set-aside beads named, like the verify-block
        // exit below; Final Review forces the verdict to FAIL.
        const cycleStall = await throwIfSetAsideStall({
            where: `Cycle ${cycle} evaluation`, cycle, openAtGoal, closedIds: closedIdsNow,
            runbooks: { hasDeploy, hasPlaybook }, queueLateAnswers: true,
        });
        if (cycleStall && cycleStall.carryOver) {
            carryOverExit = cycleStall.carryOver;
            log(`Cycle ${cycle}: ${formatCarryOverNotes(carryOverExit)} Exiting cycle loop to Finalization${carryOverExit.atGoalIds.length > 0 ? '; the sprint verdict will be FAIL' : ''}.`);
            endGroup();
            break;
        }

        // End rule (repeatedDeployFailureEnd): the deploy failed twice in
        // this cycle with nothing left to develop -- end as not passed now,
        // naming the deploy failure; Final Review's deploy-failure gate forces
        // FAIL and the branch keeps its work.
        const deployFailureEnd = repeatedDeployFailureEnd({
            deployRetriedThisCycle, lastDeployFailure, nothingLeftToDevelop, unreported: deployUnreported,
            developableOpenIds: openAtGoal.map((b) => b.id).filter((id) => !verifySetThisCycle.includes(id)),
        });
        if (deployFailureEnd) {
            log(`Cycle ${cycle}: ending the sprint as not passed -- ${deployFailureEnd.reason} The work stays on its branch.`);
            endGroup();
            break;
        }

        // apra-fleet-zrjl.1: no-progress cycle. The cycle started with the open
        // at-goal set in `previousCycleSnapshot` and, with the state now fresh,
        // can neither develop (no Develop round ran, nothing ready), nor
        // verify (no verify-routed bead was eligible for Integration Test),
        // and changed nothing in scope. The next cycle would start from this
        // very state, so end the loop here with a typed carry-over instead of
        // repeating Plan/Review/Integ. Evaluated before the stall detector
        // below so the run ends with Final Review rather than an abort. Not
        // while a failed deploy is being re-attempted or an operator decision
        // is pending or answered but not yet applied (an answer is applied at
        // the next Develop round and releases its beads): those cycles wait
        // by design.
        {
            const waitingByDesign = isWaitingByDesign({
                lastDeployFailure, pendingDecisionCount: collectPendingDecisions(sprintState).length, decisionWait,
            });
            const eligibleVerifyIds = verifySetThisCycle.filter((id) => !needsEvidenceVerifyIds.has(id) && !deferredVerifyIds.has(id));
            const currentSnapshot = { openAtGoalIds: openAtGoal.map((b) => String(b.id)).sort() };
            const unverifiedVerifyIds = stillOpenVerifyIdsForExit({
                verifyEverIds, closedIds: closedIdsNow, needsEvidence: needsEvidenceVerifyIds, deferred: deferredVerifyIds,
            });
            const noProgress = !waitingByDesign && await isNoProgressCycle({
                cycle, previous: previousCycleSnapshot, current: currentSnapshot,
                developRanLastCycle: developRanThisCycle, eligibleVerifyIds, unverifiedVerifyIds,
                readyAtGoalCount: async () => (await dispatchableReadyLeafBeads())
                    .filter((b) => targetIssueSet.has(b.id) || !b.issue_type || b.issue_type === 'task').length,
            });
            if (noProgress) {
                const scopeNow = await bdListScoped('--json');
                const rowById = new Map(scopeNow.map((b) => [String(b.id), b]));
                const blockingIds = [...new Set([...currentSnapshot.openAtGoalIds, ...unverifiedVerifyIds])].sort();
                const reasons = {};
                for (const id of blockingIds) reasons[id] = noProgressReason(rowById.get(id) || { id }, scopeNow, { verifyRouted: verifyEverIds.has(id) });
                carryOverExit = buildNoProgressCarryOver({
                    cycle, blockingIds, reasons, atGoalIds: blockingIds, closedIds: closedWorkThisRun({ workedOnIds: workedOnBeadIds, verifyEverIds, closedIds: closedIdsNow }),
                });
                log(`Cycle ${cycle}: ${formatCarryOverNotes(carryOverExit)} Exiting cycle loop to Finalization; the sprint verdict will be FAIL.`);
                endGroup();
                break;
            }
        }

        // apra-fleet-b4g.102.1: a cycle spent re-attempting a failed deploy
        // after the work itself was already satisfied is not a stall -- it is
        // bounded separately (DEPLOY_RETRY_CYCLE_LIMIT and maxCycles) by the
        // deploy-blocked exit below, which ends the sprint with a FAIL naming
        // the deploy failure instead of a SPRINT_STALLED abort that would not.
        const waitingOnDeployRetry = deployBlockedCycles > 0 && lastDeployFailure !== null && openAtGoal.length === 0;
        if (staleCycles >= STALL_CYCLE_LIMIT && !waitingOnDeployRetry) {
            const thrashIds = thrashingBeadIds();
            // apra-fleet-mjo: counts alone ("history: [9, 14, 14, 14]") do not
            // tell an operator WHAT is holding the sprint open, which is
            // precisely what they need to intervene. Name the blocking beads.
            // apra-fleet-rp7a.1: `openAtGoal` is already deferred-filtered
            // above, so a deferred bead can never appear here -- naming one as
            // a "blocker" told an operator to go unblock something the
            // dispatcher was never going to offer in the first place. They are
            // reported separately, as skipped scope, by deferredStallSuffix.
            // Beads set aside for this run (doer-BLOCKED and their dependents)
            // are named too, even below goal priority, unless already closed.
            const setAsideOpenIds = sprintState.doctorBlockedIds instanceof Map
                ? [...sprintState.doctorBlockedIds.keys()].filter((id) => !closedIdsNow.has(id))
                : [];
            const openAtGoalIds = openAtGoal.map((b) => b.id);
            const blockerIds = [...new Set([...openAtGoalIds, ...setAsideOpenIds])];
            const setAsideOnlyIds = setAsideOpenIds.filter((id) => !openAtGoalIds.includes(id));
            // "The stall is in closing out the sprint, not in the work itself"
            // only when nothing at goal is open OR deferred, no bead was
            // reopened by a reviewer and then closed again, and the last
            // Review/Re-Review did not ask for changes; otherwise those are
            // named (stallSettlementSummary).
            const deferredAtGoalOpenIds = [...deferredEverIds].filter((id) => !closedIdsNow.has(id));
            const reopenedThenClosedIds = [...reopenCounts.keys()].filter((id) => closedIdsNow.has(id)).sort();
            const lastReview = sprintState.lastReview && typeof sprintState.lastReview === 'object' ? sprintState.lastReview : null;
            const closedThisRunIds = closedWorkThisRun({ workedOnIds: workedOnBeadIds, verifyEverIds, closedIds: closedIdsNow });
            const closedTitleById = new Map(closedBeadsNow.filter((b) => b && typeof b.title === 'string').map((b) => [b.id, b.title]));
            const settlement = stallSettlementSummary({
                openAtGoalIds, goalMax, deferredAtGoalIds: deferredAtGoalOpenIds, reopenedThenClosedIds, lastReview,
            });
            const blockerSuffix = settlement.suffix +
                (setAsideOnlyIds.length > 0 ? ` Also set aside for this run (doer-BLOCKED or a dependent of one): [${setAsideOnlyIds.join(', ')}].` : '');
            const deferredStallIds = [...deferredEverIds];
            const deferredStallSuffix = deferredStallIds.length > 0
                ? ` Not counted as blockers (deferred, therefore never dispatchable): [${deferredStallIds.join(', ')}].`
                : '';
            const thrashSuffix = thrashIds.length > 0
                ? ` Reopen-thrash detected on bead(s) [${thrashIds.join(', ')}] (reopened more than ${REOPEN_THRASH_LIMIT} times) -- ` +
                  `likely cause of the oscillation.`
                : '';
            // apra-fleet-66u.2: report only the STILL-open verify-routed
            // beads (verifyEverIds is monotone and never drops an id once
            // closed, so dumping it directly names beads that may have
            // closed cycles ago -- the exact wording that shipped in the
            // real 2026-08-02 incident, which named apra-fleet-33c/jfo/gd0 as
            // "never closed" when all three had closed back in Cycle 1). And
            // only claim "the verifier may be failing" when Integ Test
            // dispatches actually happened against a verify set and NEVER
            // once closed anything -- if it closed something at some point,
            // the stall has some other cause and the verifier-blame wording
            // is actively misleading.
            let verifySuffix = '';
            if (verifyEverIds.size > 0) {
                const stillOpenVerifyIdsForAbort = [...verifyEverIds].filter((id) => !closedIdsNow.has(id));
                if (stillOpenVerifyIdsForAbort.length > 0) {
                    verifySuffix = (verifyDispatchAttempts > 0 && verifyDispatchClosures === 0)
                        ? ` ${stillOpenVerifyIdsForAbort.length} bead(s) were routed to verify this sprint but never closed -- the ` +
                          `verifier may be failing rather than the sprint being genuinely out of work: ${stillOpenVerifyIdsForAbort.join(', ')}.`
                        : ` ${stillOpenVerifyIdsForAbort.length} verify-routed bead(s) remain unclosed: ${stillOpenVerifyIdsForAbort.join(', ')}.`;
                }
            }
            throw new StalledSprintError(
                `Sprint stalled: ${staleCycles} consecutive cycle(s) made no new high-water-mark progress ` +
                `(closed beads + verify-routed beads) in scope '${sprintFilter}'. Closed-count history: ` +
                `[${closedCountHistory.join(', ')}] (high-water mark on progress score: ${highWaterClosedCount}).` +
                blockerSuffix + deferredStallSuffix + thrashSuffix + verifySuffix +
                ` Aborting rather than burning the remaining cycles.`,
                {
                    staleCycles, closedCountHistory, highWaterClosedCount, blockerIds, deferredIds: deferredStallIds, thrashIds, reopenCounts: Object.fromEntries(reopenCounts), verifyEverIds: [...verifyEverIds], cycle, setAside: collectSetAsideEntries(sprintState), waited: collectWaitEntries(sprintState),
                    // For the [ABORTED] PR body: the work closed this run, what is
                    // still open or deferred at goal, and the last review.
                    closedThisRun: closedThisRunIds.map((id) => (closedTitleById.has(id) ? { id, title: closedTitleById.get(id) } : { id })),
                    openAtGoalIds,
                    deferredAtGoal: deferredAtGoalOpenIds,
                    reopenedThenClosed: reopenedThenClosedIds,
                    lastReview: lastReview ? { verdict: lastReview.verdict, notes: lastReview.notes ?? '', site: lastReview.site, cycle: lastReview.cycle } : null,
                }
            );
        }

        // apra-fleet-jfo D5: if the ONLY open-at-goal beads remaining are
        // verify-routed and the Integration Test phase cannot run to verify
        // them, no further cycle can make progress by construction -- exit to
        // Finalization directly rather than let the stall net eventually
        // convert "finished but unverifiable" into an ABORT. GitHub #717: keyed
        // on the one integCanRun predicate (playbook AND deploy.md AND the
        // deploy did not fail this cycle), not on the playbook alone.
        const integCanRunThisCycle = integCanRun({ hasPlaybook, hasDeploy, deployAttempted: hasDeploy, deployedThisCycle });
        if (!integCanRunThisCycle && openAtGoal.length > 0 && openAtGoal.every((b) => verifyEverIds.has(b.id))) {
            log(`Cycle ${cycle}: all ${openAtGoal.length} remaining open-at-goal bead(s) are verify-routed (${openAtGoal.map((b) => b.id).join(', ')}) and the Integration Test phase cannot run to verify them (it needs integ-test-playbook.md, deploy.md and a successful deploy) -- exiting cycle loop, cannot make further progress by construction.`);
            endGroup();
            break;
        }

        // GitHub #717, mid-run: the same deadlock the pre-sprint check stops,
        // arising while the sprint runs (a blocker's last child closed, or the
        // deploy failed). When the Integration Test phase cannot run this cycle
        // and every remaining open-at-goal bead is verify-routed or blocked
        // ONLY by verify-routed beads, no cycle can progress: exit with the
        // named diagnosis, and Final Review forces the verdict to FAIL. Read
        // from this cycle's own fresh closed list and verify set -- no extra
        // bd call.
        if (!integCanRunThisCycle && openAtGoal.length > 0) {
            // routeBeads (this cycle's Route snapshot, no extra bd call) carries
            // the parent links and ancestor edges the inherited-edge walk
            // needs; closedIdsNow stays the authoritative closed set.
            const blockedAtGoal = findVerifyBlockedBeads(openAtGoal, routeBeads, verifySetThisCycle, { closedIds: closedIdsNow });
            const blockedAtGoalIds = new Set(blockedAtGoal.map((b) => b.id));
            if (blockedAtGoal.length > 0 && openAtGoal.every((b) => verifyEverIds.has(b.id) || blockedAtGoalIds.has(b.id))) {
                verifyBlockDiagnosis = buildVerifyBlockDiagnosis({
                    blocked: blockedAtGoal,
                    cause: integBlockCause({ hasPlaybook, hasDeploy, deployAttempted: hasDeploy, deployedThisCycle }),
                    deployNotes: lastDeployFailure && lastDeployFailure.notes ? lastDeployFailure.notes : null,
                });
                log(`Cycle ${cycle}: ${verifyBlockDiagnosis} Exiting cycle loop; the sprint verdict will be FAIL.`);
                endGroup();
                break;
            }
        }

        // The exit decision below must never rely on a verdict from an EARLIER
        // cycle. `lastReviewVerdict` is reset to null at the top of every cycle
        // and only set when a review genuinely ran THIS cycle
        // (`reviewedThisCycle`). If the goal-priority bead count already reads 0
        // but no review ran this cycle (e.g. the Develop/Review loop was skipped
        // because there were no ready beads), dispatch one fresh review of the
        // CURRENT state here, before ever deciding to exit -- rather than either
        // silently exiting on a stale verdict nothing this cycle backs, or
        // looping forever with no way to confirm completion.
        // A verdict never stands for a tip it did not see: commits pushed by a
        // failed streak that no Review covered (sprintState.unreviewedTipMove)
        // make the cycle count as unreviewed here too.
        if (openAtGoal.length === 0 && (!reviewedThisCycle || sprintState.unreviewedTipMove)) {
            // The phase body lives in ./phases/re-review.mjs
            // (apra-fleet-3swo.6.8), which receives its state explicitly
            // instead of closing over runSprintCycle's locals. The `if` above
            // stays here: it is built from Cycle Evaluation's own freshly-read
            // counts, and the stillOpenVerifyIds exit gate below belongs to
            // Cycle Evaluation, not to this phase. rejectedNewTasks is pushed
            // to in place exactly as the closure did; the three genuinely
            // reassigned values come back.
            ({ lastReviewVerdict, reviewedThisCycle, pendingRejectedNewTasks, lastBuildFailing, belowGoalOnlySkippedIds: reviewBelowGoalOnlyIds, reopenedIds: reReviewReopenedIds } = await runReReviewPhase({
                phase, log, command,
                cycle, validated, targetIssues, backlogMember,
                gitSync, sprintState,
                rejectedNewTasks,
                lastReviewVerdict, reviewedThisCycle, pendingRejectedNewTasks, lastBuildFailing,
                belowGoalOnlySkippedIds: reviewBelowGoalOnlyIds,
                dispatchReview, bdListScoped, goalMax, recordReopen,
                workedOnIds: workedOnBeadIds,
                childIdAllocator, sprintMutexId,
                computeChildFloor, createChildBeadWithAllocatedId,
                trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
            }));
            await resolveReopenShas();
            sprintState.unreviewedTipMove = false;
        }

        // apra-fleet-jfo.2: verify-routed beads are decomposed parents, so
        // `openAtGoal` above (post-filtered via decomposedParentIds()) never
        // includes them no matter their status -- a cycle where Deploy fails
        // (skipping IntegTest entirely, so no verify-routed bead ever gets a
        // chance to close) can therefore still read `openAtGoal.length === 0`
        // and exit here with those beads never actually re-verified. Check
        // their live status independently before allowing the count-based
        // exit to fire. Guarded on `verifyEverIds.size > 0` so a sprint that
        // never routed any bead to verify (the common case) pays no extra
        // `bd list` dispatch here at all. Uses a fresh scoped closed-list
        // (apra-fleet-66u.2), not fetchAllBeadsShared()'s cache, which can be
        // stale here for the same reason noted at the closedBeadsNow read
        // above -- this check runs after the Re-Review block may have pushed
        // further mutations this cycle.
        // Carried-over verify ids (needs external evidence, or deferred during
        // the run) are not waited on: no cycle can close them
        // (./verify-carry-over.mjs).
        let stillOpenVerifyIds = [];
        if (verifyEverIds.size > 0) {
            const closedIdsForExitCheck = new Set((await bdListScoped('--status=closed --json --brief')).map((b) => b.id));
            stillOpenVerifyIds = stillOpenVerifyIdsForExit({
                verifyEverIds, closedIds: closedIdsForExitCheck,
                needsEvidence: needsEvidenceVerifyIds, deferred: deferredVerifyIds,
            });
        }

        // apra-fleet-rp7a.2: independent escape hatch, alongside (not instead
        // of) the goal-priority exit just below -- for the case that
        // motivated this task: the sprint's root/target bead(s) are ALREADY
        // CLOSED (e.g. force-closed by integ-test-runner) but
        // `lastReviewVerdict` can never become 'APPROVED' again because there
        // is nothing left in scope to review (Re-Review's own assignedBeadIds
        // empty-guard skips its dispatch entirely when nothing was reassigned
        // this round -- see phases/review.mjs), so the count-based exit just
        // below can never fire and the loop grinds cycle after cycle until
        // stall detection (mis)reads the standstill as SPRINT_STALLED, even
        // though the sprint's own scope is provably done. Placed HERE --
        // AFTER the Re-Review dispatch above already had its fair chance to
        // run this cycle -- so a genuinely fresh re-review is never skipped
        // just because the root happens to close in the same cycle it would
        // have run (pinned by mock-sprint-exit-stale-approval.test.mjs's
        // "stale APPROVED verdict" regression: a root that closes via a
        // Deploy-phase side effect must still get its Re-Review chance before
        // any exit). Reads `closedIdsNow` -- the SAME live, freshly-scoped
        // `--status=closed` read stall detection above already issued
        // (bdListScoped(), not a new bd list call) -- which already reflects
        // this cycle's Deploy/IntegTest closes (both run before this section)
        // and is unaffected by Re-Review, which never itself closes beads.
        // Guarded on `targetIssues.length > 0`: a sprint with no configured
        // root (the whole-DB fallback, empty `sprintFilter`) has no "root
        // bead" to check and always falls through to the existing
        // goal-priority/stall logic. A root bead that is still
        // open/in_progress/blocked can never satisfy `.every()` here, so this
        // never fires for that case and every gate above/below runs exactly
        // as before.
        // apra-fleet-b4g.102.1: neither "satisfied" exit below may fire while
        // the LATEST cycle's deploy failed (Integration Test was skipped, so
        // nothing verified the deployed build). Re-attempt the deploy in
        // another cycle while the budget allows; otherwise exit to the finish
        // phases, where Final Review forces a FAIL that names the failure. A
        // sprint with no deploy.md never sets lastDeployFailure.
        // closedIdsNow predates this cycle's Re-Review: a root it reopened is open now.
        const rootsAllClosed = targetIssues.length > 0 && targetIssues.every((id) => closedIdsNow.has(id) && !reReviewReopenedIds.includes(id));
        // A CHANGES_NEEDED whose only reopenIds were skipped as below goal
        // (nothing in-goal left behind) is APPROVED for this decision: the
        // next cycle could only repeat it until a stall.
        const reviewApprovedForExit = lastReviewVerdict === 'APPROVED' ||
            (lastReviewVerdict === 'CHANGES_NEEDED' && Array.isArray(reviewBelowGoalOnlyIds) && reviewBelowGoalOnlyIds.length > 0);
        const goalSatisfied = openAtGoal.length === 0 && reviewApprovedForExit && stillOpenVerifyIds.length === 0;
        if (goalSatisfied && lastReviewVerdict !== 'APPROVED') {
            for (const id of reviewBelowGoalOnlyIds) belowGoalCarryOverIds.add(id);
        }
        if ((rootsAllClosed || goalSatisfied) && lastDeployFailure) {
            const which = rootsAllClosed ? 'every configured sprint root/target bead is closed' : `goal priority ${validated.goal} (<=${goalMax}) is otherwise satisfied`;
            // A deploy set aside for the run is never re-dispatched, so a
            // retry cycle could only spin (Plan, Re-Review) waiting on a
            // deploy that will not run: exit to the finish phases now. The
            // set-aside deploy is reported in the result and its "Set aside
            // this run" section, and the deploy-failure verdict gate forces
            // FAIL.
            if (sprintState.deploySetAside) {
                log(`Cycle ${cycle}: ${which}, but NOT exiting as satisfied -- ${formatDeploySetAsideNotes(sprintState.deploySetAside)}. No deploy retry is possible this run; exiting cycle loop, the sprint verdict will be FAIL.`);
                endGroup();
                break;
            }
            deployBlockedCycles++;
            if (cycle < MAX_CYCLES && deployBlockedCycles < DEPLOY_RETRY_CYCLE_LIMIT) {
                log(`Cycle ${cycle}: ${which}, but NOT exiting as satisfied -- ${formatDeployFailureReason(lastDeployFailure)}. Re-attempting deploy next cycle (deploy-blocked cycle ${deployBlockedCycles} of at most ${DEPLOY_RETRY_CYCLE_LIMIT}).`);
                cycle++;
                endGroup();
                continue;
            }
            log(`Cycle ${cycle}: ${which}, but the deploy re-attempt budget is exhausted (${deployBlockedCycles} consecutive deploy-blocked cycle(s), maxCycles ${MAX_CYCLES}) -- ${formatDeployFailureReason(lastDeployFailure)}. Exiting cycle loop; the sprint verdict will be FAIL.`);
            endGroup();
            break;
        }

        if (rootsAllClosed) {
            log(`Cycle ${cycle}: every configured sprint root/target bead is already closed (${targetIssues.join(', ')}) -- no further cycle can make progress. Exiting cycle loop straight into the finish phases.`);
            endGroup();
            break;
        }

        if (goalSatisfied) {
            // apra-fleet-rp7a.1: the deferred enumeration rides on the EXIT
            // line specifically, because this is the line that says the sprint
            // is finished -- a scope whose only remaining not-done beads were
            // deferred now exits here (PASS) instead of spinning to
            // SPRINT_STALLED, and a human reading "satisfied" must be able to
            // see, in the same sentence, exactly what was skipped to get there.
            const deferredExitIds = [...deferredEverIds];
            const verifyCarryOverAtExit = buildVerifyCarryOver({ needsEvidence: needsEvidenceVerifyIds, deferred: deferredVerifyIds, closedIds: closedIdsNow });
            if (verifyCarryOverAtExit) log(`Cycle ${cycle}: ${formatVerifyCarryOverNotes(verifyCarryOverAtExit)}`);
            log(
                (lastReviewVerdict === 'APPROVED'
                    ? `Goal priority ${validated.goal} (<=${goalMax}) satisfied: 0 open bead(s) in scope and last reviewer verdict was APPROVED. Exiting cycle loop.`
                    : `Goal priority ${validated.goal} (<=${goalMax}) satisfied: 0 open bead(s) in scope and the last reviewer verdict was CHANGES_NEEDED naming only below-goal reopenIds, all skipped -- treated as APPROVED. Exiting cycle loop. Carried over (below goal ${validated.goal}, not reopened): ${reviewBelowGoalOnlyIds.join(', ')}.`) +
                (deferredExitIds.length > 0
                    ? ` ${deferredExitIds.length} bead(s) were treated as out of scope because they are DEFERRED (never dispatchable, so no cycle could advance them): ${deferredExitIds.join(', ')}. Reopen them and re-run the sprint if that was not intended.`
                    : '')
            );
            endGroup();
            break;
        }

        log(
            `Cycle ${cycle} evaluation: ${openAtGoal.length} bead(s) still open at/above goal priority ${goalMax}, ` +
            `last reviewer verdict: ${lastReviewVerdict ?? '(none this cycle)'}` +
            (deferredAtGoalIds.length > 0
                ? `, ${deferredAtGoalIds.length} deferred bead(s) excluded from that count (${deferredAtGoalIds.join(', ')})`
                : '') +
            (stillOpenVerifyIds.length > 0
                ? `, ${stillOpenVerifyIds.length} verify-routed bead(s) still open and unverified ` +
                  `(${stillOpenVerifyIds.join(', ')}) -- not exiting on goal-priority count alone until these ` +
                  `close or a future cycle's IntegTest genuinely attempts them`
                : '') +
            `. Continuing.`
        );

        handleLateDecisionAnswers();
        cycle++;
        endGroup();
    }

    // An answer recorded after the last cycle's bracket never reached a cycle.
    if (decisionWait && decisionWait.hasQueuedAnswers()) {
        const line = 'Decision answer(s) recorded too late to be applied in this run (the cycle loop had ended); the decision(s) stay pending. Re-run the sprint to work the released bead(s).';
        lateUnworkedReports.push(line);
        log(line);
    }

    // When the loop exits because `cycle` exceeded MAX_CYCLES (rather than via
    // an early `break`), `cycle` is MAX_CYCLES + 1 at this point; the labels
    // below must report the last cycle actually run.
    const finalCycleLabel = Math.min(cycle, effectiveMaxCycles);

    // Sprint end, before Final Review: a deploy whose teardown has not run
    // yet (normally none -- every cycle tears down after its test) is torn
    // down now, so the result reaches the review, the PR body and the report.
    try {
        for (const ev of await teardownCtl.atEnd({ members: teardownMembers(), cycle: finalCycleLabel })) {
            recordTeardown(sprintState, finalCycleLabel, ev);
        }
    } catch (err) {
        if (runStopped()) throw err;
        log(`[teardown] WARNING: the end-of-sprint teardown could not run: ${err && err.message ? err.message : String(err)}`);
    }

    // =======================
    // 6. Finalization: the evidence-based final verdict drives the return value
    // =======================
    group('Finalization');
    // The phase body lives in ./phases/final-review.mjs (apra-fleet-3swo.6.6),
    // which receives its state explicitly instead of closing over
    // runSprintCycle's locals. The group('Finalization') banner above stays
    // here: it wraps Finalization as a WHOLE -- this phase, Regression Test,
    // Harvest and Publish PR -- not this phase alone. rejectedNewTasks is
    // pushed to in place exactly as the closure did; the sprint verdict and the
    // two closing counts the analysis doc renders come back. The Regression
    // Test phase call site below is placed AFTER this line by
    // test/regression-phase-never-gates.test.mjs's ordering pin, not because
    // returning finalVerdictResult here enforces it -- phases/regression-test.mjs
    // never names finalVerdictResult, so a hoist above this line would not
    // throw (apra-fleet-3swo.38). This return documents the intended order for
    // a reader; the test pin plus the A/B mock sprint in
    // mock-sprint-regression-failure-never-gates.test.mjs are what actually
    // hold the line.
    //
    // The catch-up review (./phases/review.mjs runReviewCatchUpPhase) runs
    // INSIDE Final Review, right after its D-pull and fresh closed-list read,
    // through this closure: a bead this sprint dispatched that is closed now
    // but never entered any review round's scope (a FAILED streak whose close
    // landed later, or a close behind a failed publish) is reviewed there --
    // or reopened when no review can run -- before the final verdict is
    // dispatched. Reusing that read means a sprint with nothing to catch up
    // issues no extra command.
    const reviewCatchUp = async ({ closedIds, titleById }) => {
        const out = await runReviewCatchUpPhase({
            phase, log, command,
            cycle: finalCycleLabel, validated, targetIssues, backlogMember,
            gitSync, sprintState,
            closedIds, titleById,
            rejectedNewTasks,
            lastReviewVerdict, pendingRejectedNewTasks, lastBuildFailing,
            budget,
            dispatchReview, bdListScoped, goalMax,
            workedOnIds: workedOnBeadIds,
            recordReopen, exemptReopen,
            childIdAllocator, sprintMutexId,
            computeChildFloor, createChildBeadWithAllocatedId,
            trackRejectedNewTaskForResurfacing, clearResubmittedNewTask,
            tierPolicy,
        });
        ({ lastReviewVerdict, pendingRejectedNewTasks, lastBuildFailing } = out);
        return out;
    };
    const { finalVerdictResult, finalClosedCount, finalOpenAtGoalCount, finalDeferredAtGoalIds, verifyCarryOver } = await runFinalReviewPhase({
        phase, log, command, dispatchCtx,
        args, validated, targetIssues, requirementsContent, backlogMember, finalCycleLabel, sprintState,
        gitSync,
        deployFailures, integFailures, rejectedNewTasks, verifyEverIds,
        lastDeployFailure,
        bdListScoped, decomposedParentIds, goalMax, NOT_DONE_STATUSES,
        fetchAllBeadsShared,
        reclaimCappedIds: orphanClaims.cappedIds(),
        verifyBlockDiagnosis,
        carryOverExit,
        needsEvidenceVerifyIds,
        deferredVerifyIds,
        belowGoalCarryOverIds,
        redBuildIntegSkip,
        workedOnIds: workedOnBeadIds,
        kbPriming, kbWork, kbInjection, kbSprintContext, getMemberForRole,
        childIdAllocator, sprintMutexId, resolveSettleShell,
        computeChildFloor, createChildBeadWithAllocatedId, sanitizePrText,
        reviewMergeBaseFor,
        reviewCatchUp,
        publishState,
    });

    // =======================
    // 6b. Regression Test (once per sprint, informational -- never a gate)
    // =======================
    //
    // Sits deliberately BETWEEN Final Review and Harvest.
    //
    // After Final Review, because `finalVerdictResult` is already computed by
    // the time this runs -- so a regression failure structurally CANNOT
    // perturb the sprint's verdict. No LLM-trusted "please ignore this"
    // instruction is needed; the ordering is the guarantee.
    //
    // Before Harvest, because the harvester writes
    // docs/sprint-analysis-<slug>.md and this phase's summary is folded into
    // that document (informational section, see buildAnalysisText).
    //
    // This is the sprint's standing confidence check: it proves EXISTING
    // functionality still works, which is why it runs once per sprint rather
    // than once per cycle, and why its failures are filed as STANDALONE,
    // PARENT-LESS `[regression][carry-over]` beads. `bdListScoped()` builds
    // the sprint's scope tree by walking `.parent` edges only, so a
    // parent-less bead is mechanically invisible to `openAtGoal` /
    // `finalOpenAtGoal` -- a regression failure therefore carries over to a
    // future sprint (the planner discovers them with `bd search
    // "[carry-over]"`) instead of retroactively blocking the sprint that
    // happened to find it.
    //
    // No deployedSha handoff: part 1 runs against branch HEAD directly and
    // part 2 provisions its own fresh sandbox install, so neither depends on
    // the per-cycle Deploy target.
    let regressionResult = null;
    // An explicit launch option (skip_regression) skips the pass outright --
    // checked BEFORE the playbook probe so a deliberate skip is never reported
    // as "no playbook found". The skip is carried to the sprint report and the
    // PR body (regressionSkippedBy) so it can never read as a pass.
    const regressionSkippedBy = validated.skipRegression ? 'launch option' : null;
    const hasRegressionPlaybook = regressionSkippedBy
        ? false
        : await probeFileExists('regression-test-playbook.md', getMemberForRole('regression-test-runner'));
    if (regressionSkippedBy) {
        log(`Skipping Regression Test Phase: skipped by ${regressionSkippedBy} (skip_regression).`);
    } else if (hasRegressionPlaybook) {
        // The phase body lives in ./phases/regression-test.mjs
        // (apra-fleet-3swo.6.6). The probeFileExists call that produces
        // hasRegressionPlaybook, the `let regressionResult = null` default and
        // the "Skipping Regression Test Phase" else below all stay here,
        // exactly as ./deploy.mjs's deploy.md probe and ./integ-test.mjs's
        // runbook probes did. finalVerdictResult is already computed above --
        // that ordering, not a flag or an LLM instruction, is what makes this
        // phase structurally unable to gate the sprint.
        ({ regressionResult } = await runRegressionTestPhase({
            phase, log, dispatchCtx,
            finalCycleLabel, sprintSelfIdLine,
            regressionResult,
            getMemberForRole, ensureUnattendedAuto, ensureDeployPermissions, updateDashboard,
        }));
    } else {
        log('Skipping Regression Test Phase (no regression-test-playbook.md found, or the probe itself failed -- see prior log line)');
    }

    // The phase body lives in ./phases/harvest.mjs (apra-fleet-3swo.6.9). The
    // sprint-analysis document (written locally, never committed), the docs
    // commits and the issue deferrals are all made by the DISPATCHED harvester
    // in its own repo, and the 'harvester' policy row's pushCode/pushBeads
    // bracket publishes the commits and deferrals. The
    // only value it returns is the cost block Publish PR renders. It must
    // nonetheless run HERE, after Regression Test (whose summary it folds into
    // the analysis document) and before Publish PR (which pushes the branch the
    // harvester just committed to).
    const { costAnalysis } = await runHarvestPhase({
        phase, log, dispatchCtx,
        validated, targetIssues, finalCycleLabel, budget,
        closedCountHistory, highWaterClosedCount,
        deployFailures, integFailures, rejectedNewTasks,
        integTestRunnerSpend, integTestRunnerDispatchCount,
        finalVerdictResult, finalClosedCount, finalOpenAtGoalCount, finalDeferredAtGoalIds, regressionResult, regressionSkippedBy,
        dispatchToolCalls: sprintState.dispatchToolCalls,
        tierRoutingDisabled: sprintState.tierRoutingDisabled || null,
        setAside: collectSetAsideEntries(sprintState),
        waited: collectWaitEntries(sprintState),
        kbWork,
        command, memberSeCommands, publishState,
        computeBranchSlug, buildAnalysisText, buildCostAnalysis,
    });

    // =======================
    // 7. Publish: push the sprint branch and raise (but do NOT merge) a PR
    // =======================
    // Per the pm skill's R12 rule (never auto-merge), this only pushes and
    // opens the PR -- a human (or a later, explicitly-scoped issue) must
    // review and merge it.
    // The phase body lives in ./phases/publish-pr.mjs (apra-fleet-3swo.6.9).
    // It returns only `pushed` -- whether the sprint branch actually reached
    // the remote -- and BOTH return objects below are built here, because
    // runSprintCycle's return value is the function's own contract. A push
    // that never went through returns pushed:false having deliberately skipped
    // PR creation and target-issue closure (neither is meaningful for an
    // unpushed branch) while PRESERVING the sprint's own computed verdict; a
    // genuine PR-creation failure still throws a typed CommandError out of the
    // phase, before the endGroup() below, exactly as the inline version did.
    // Sprint-summary WARN: repeat the lower-quality banner once at the end.
    const lowerQualityBanner = logLowerQualityWarn(log, MEMBER_INIT_LOG_PREFIX, sprintState.memberInit, 'summary');
    const { pushed, prSkipped, beadsSyncFailure } = await runPublishPrPhase({
        lowerQualityBanner,
        teardownWarnings: teardownCtl.publicWarnings(),
        phase, log, command, publishState,
        args, validated, targetIssues, backlogMember, finalCycleLabel,
        gitSync, getMemberForRole,
        finalVerdictResult, costAnalysis,
        setAside: collectSetAsideEntries(sprintState),
        waited: collectWaitEntries(sprintState),
        // Resolved by the phase after its branch push: that push can land a
        // bible commit holding a restore, which must not read as withdrawn.
        kbChanges: async () => {
            if (kbWork && typeof kbWork.branchPublished === 'function') {
                try { await kbWork.branchPublished(); } catch (err) { log(`[kb-work] WARN: settling restores after the branch push failed (non-fatal): ${err && err.message ? err.message : String(err)}`); }
            }
            return kbChangesForPrBody(kbWork, log);
        },
        reopenLog: sprintState.reopenLog,
        kbUsage: buildKbUsageReport(sprintState.kbUsage, typeof kbWork.demotionVerdicts === 'function' ? kbWork.demotionVerdicts() : [],
            { kbOff: validated.kb === 'off', dispatchToolCalls: sprintState.dispatchToolCalls,
              harvest: typeof kbWork.harvestVerdicts === 'function' ? kbWork.harvestVerdicts() : undefined }),
        kbHarvest: typeof kbWork.harvestWrites === 'function' ? kbWork.harvestWrites() : [],
    });

    // Final summary line: a skipped PR must not read as a clean success.
    if (prSkipped) {
        log(`[Sprint Summary] ${finalVerdictResult.verdict}, ${prSkipped.message} (reason: ${prSkipped.reason}); branch '${validated.branch}' is pushed.`);
    }
    if (beadsSyncFailure) {
        log(`[Sprint Summary] ${finalVerdictResult.verdict}, ${beadsSyncFailure.message} (reason: ${beadsSyncFailure.reason}).`);
    }

    endGroup();

    // Which at-goal beads the exit carried over: main() reads it to tell a
    // stalled FAIL run apart from any other FAIL.
    context.atGoalCarriedOver = carryOverExit ? [...carryOverExit.atGoalIds] : [];

    const teardownWarnings = teardownCtl.warnings();
    for (const w of teardownWarnings) log(`[Sprint Summary] ${finalVerdictResult.verdict}, with a teardown warning: ${w}`);
    const resultWarnings = [
        ...(prSkipped ? [`${prSkipped.message} (reason: ${prSkipped.reason})`] : []),
        ...(beadsSyncFailure ? [`${beadsSyncFailure.message} (reason: ${beadsSyncFailure.reason})`] : []),
        ...teardownWarnings,
    ];

    // The final verdict -- not a blanket, unconditional 'success' -- drives the
    // return value, so a downstream caller (CLI, CI, a human reading the run)
    // can tell a genuinely-passing sprint from one that ran to completion but
    // left goal-priority work open, a deploy failing, or integration tests red.
    // `pushed` comes from the Publish PR phase above and is the ONLY thing it
    // contributes here: a failed branch push reports pushed:false, and the
    // verdict it is reported alongside is still the sprint's own computed one.
    return {
        status: finalVerdictResult.verdict === 'PASS' ? 'success' : 'failed',
        verdict: finalVerdictResult.verdict,
        notes: lateUnworkedReports.length > 0 && typeof finalVerdictResult.notes === 'string'
            ? `${finalVerdictResult.notes}\n${lateUnworkedReports.join('\n')}`
            : finalVerdictResult.notes,
        branch: validated.branch,
        baseBranch: validated.baseBranch,
        goal: validated.goal,
        maxCycles: validated.maxCycles,
        pushed,
        // Present only when the cycle loop exited on a set-aside stall after
        // this run closed work: the named exit reason and every carried-over
        // item ({ id, reason }) Finalization reported.
        ...(carryOverExit ? { exitReason: carryOverExit.reason, carryOver: carryOverExit.entries } : {}),
        // Present only when verify-routed beads were carried over
        // (./verify-carry-over.mjs): { id, kind: 'needs-external-evidence' |
        // 'deferred' | 'deferred-bounce-cap', reason } for each (plus
        // belowGoal: true when below the sprint goal priority, which names the
        // bead without forcing FAIL).
        ...(verifyCarryOver ? { verifyCarryOver: verifyCarryOver.entries } : {}),
        // Present only when the run exited on a CHANGES_NEEDED whose only
        // reopenIds were skipped as below goal: those ids, not reopened.
        ...(belowGoalCarryOverIds.size > 0 ? { belowGoalCarryOver: [...belowGoalCarryOverIds].sort() } : {}),
        // Present only when the branch was pushed but no PR was opened
        // ({ reason, message }); surfaces in the supervisor's persisted
        // terminal state as state.result.prSkipped. Never changes the verdict.
        // A PASS whose PR was skipped (push ok, PR not opened) ends as
        // 'success-with-warnings' so it never reads as a plain success.
        ...(prSkipped ? {
            ...(finalVerdictResult.verdict === 'PASS' ? { status: 'success-with-warnings' } : {}),
            prSkipped,
        } : {}),
        // Present only when beads changes still had not reached the shared
        // remote after the terminal retry ({ reason: 'beads-sync-failed',
        // message, members: [{ member, kind, detail }] }). Reported, never a
        // verdict change: a PASS ends 'success-with-warnings', like prSkipped.
        ...(beadsSyncFailure ? {
            ...(finalVerdictResult.verdict === 'PASS' ? { status: 'success-with-warnings' } : {}),
            beadsSyncFailure,
        } : {}),
        // Present only when a deploy.md Teardown ran and failed this sprint
        // (./teardown.mjs): one line per failure, naming the member, the
        // commands, the check and its output. Never a verdict change: a PASS
        // ends 'success-with-warnings', like prSkipped.
        ...(teardownWarnings.length > 0 ? {
            ...(finalVerdictResult.verdict === 'PASS' ? { status: 'success-with-warnings' } : {}),
            teardownWarnings,
        } : {}),
        ...(resultWarnings.length > 0 ? { warnings: resultWarnings } : {}),
    };
}

// ---------------------------------------------------------------------------
// Engine entry point + typed-abort routing
// ---------------------------------------------------------------------------
//
// `main()` is the WorkflowEngine entry point: it runs the sprint and routes a
// failure through TWO independent decisions (see isTerminalSprintFailure() vs
// isTypedAbortError() above for why they are not the same question):
//   - isTerminalSprintFailure(): write a terminal history record, so the
//     supervisor watchdog reports the run as FINISHED-with-a-reason rather
//     than CRASHED;
//   - isTypedAbortError(): additionally route through finalizeAbort() (push +
//     idempotent [ABORTED] PR iff the branch carries real work beyond base).
// Re-throwing (rather than swallowing) is deliberate: it keeps
// bin/cli.mjs's top-level catch -- console.error, exit code 1, and the
// dashboard grace window -- unchanged; this function only adds work that
// happens BEFORE the error reaches that catch.
//
// A non-terminal error (isTerminalSprintFailure() === false: CancelledError
// from a cooperative /stop, or an untyped Error/TypeError -- a real bug) is
// re-thrown immediately with no finalizeAbort()/history-record side effects.
/**
 * Marks an error thrown before the sprint started work (argument validation,
 * lock, preflight, member/beads set-up, the launch beads-health gate) so the
 * CLI can exit at once instead of lingering for its failure grace window.
 * Best-effort: a frozen or non-object error is left unmarked.
 */
export function markInitFailure(err) {
    if (err && typeof err === 'object') {
        try { err.sprintInitFailure = true; } catch { /* unmarkable: keeps the grace window */ }
    }
    return err;
}

export async function main(context) {
    const { command, log = () => {}, publishState, phase: rawPhase, args } = context;
    // The run's one event sender (./sprint-events.mjs): bin/cli.mjs passes its
    // own, so that a run is reported once whoever ends it.
    const eventSender = (config) => (args && args.sprintEvents) || createSprintEventSender({
        config,
        getFleetApi: () => (args && typeof args.callTool === 'function' ? sprintScopedFleetApi({ callTool: args.callTool, log }) : null),
        log,
    });

    // Validate args and acquire a machine-local pidfile lock keyed on
    // (branch, members) BEFORE any dispatch -- a duplicate concurrent engine
    // start for the SAME sprint must fail fast with a named
    // SprintLockHeldError instead of silently running two engines against
    // the same shared git branch/beads DB. validateArgs() is pure, so
    // running it here ahead of runSprintCycle()'s own call changes nothing
    // for invalid args except failing one call frame higher.
    let validatedForLock;
    let sprintLock;
    try {
        validatedForLock = validateArgs(args);
        sprintLock = acquireSprintLock({ branch: validatedForLock.branch, members: validatedForLock.members });
    } catch (err) {
        markInitFailure(err);
        // The args may be what failed: only the notification config has to be
        // valid to send.
        let notifyConfig;
        try { notifyConfig = validateDecisionNotify(args && args.decision_notify); } catch { /* not configured */ }
        await reportRunEnd({
            end: classifyRunEnd({ err, failed: true, initFailure: true }),
            sender: eventSender(notifyConfig),
            facts: {
                sprintId: args && (args.run_id || args.branch),
                branch: args && args.branch,
                issueRoots: args && Array.isArray(args.target_issues) ? args.target_issues : [],
            },
            publishState,
            log,
        });
        throw err;
    }

    // apra-fleet-5d5.1: the SAME reactive git/dolt credential self-heal
    // callback runSprintCycle wires into every withGitSync bracket (see its
    // own onAuthFailure precedence comment above) -- computed here too so
    // finalizeAbort()'s own git ops (fetch/rev-list/push, ~line 4562) get the
    // identical provision_vcs_auth self-heal-and-retry-once treatment instead
    // of silently swallowing a mid-abort auth failure with no self-heal.
    //   1. `context.onAuthFailure` -- an explicitly-injected callback (tests
    //      wire an in-process one to prove the self-heal fires without a live
    //      fleet server).
    //   2. `args.callTool` -- the real provision_vcs_auth self-heal via
    //      createVcsAuthSelfHealCallback.
    //   3. neither -- undefined: an 'auth'-classified failure falls straight
    //      through to finalizeAbort()'s existing throw-and-fall-back path.
    const abortOnAuthFailure = context.onAuthFailure ?? (
        (args && typeof args.callTool === 'function')
            ? createVcsAuthSelfHealCallback({ callTool: args.callTool, command, log, azdevopsPatSecretName: validatedForLock.azdevopsPatSecretName })
            : undefined
    );

    // Track the last phase this run entered by wrapping context.phase, so a
    // fatal diagnostic can name the phase instead of just "somewhere".
    let lastPhaseTitle = null;
    const phase = typeof rawPhase === 'function'
        ? (title) => { lastPhaseTitle = title; return rawPhase(title); }
        : rawPhase;
    // Warnings of this run, for the end-of-run message and the saved state.
    const runWarnings = createRunWarnings();
    const runContext = { ...context, phase, runWarnings };

    const uninstallFatalGuard = installFatalDiagnosticsGuard({
        log,
        publishState,
        phaseOf: () => lastPhaseTitle,
        kbWorkOf: () => runContext.kbWork,
    });

    // A stop ends the sprint's own prompts once the run has unwound: it starts
    // no other one then, and the engine has not yet persisted the final state,
    // so the result is in it.
    const settleStop = (err) => settleStoppedRun({
        err,
        stopSignal: typeof context.stopSignal === 'function' ? context.stopSignal() : undefined,
        endPrompts: args && args.endPrompts,
        publishState,
        log,
    });

    // deploy.md's Teardown for a deploy whose teardown has not run yet (a
    // typed abort or a stop between a deploy and its teardown), once the
    // sprint's own prompts have ended and BEFORE the end is written. After a
    // stop agent()/command() reject, so the controller runs it through the
    // fleet client directly, within STOP_TEARDOWN_MS. Never throws.
    const endTeardown = async (stopResult = null) => {
        const ctl = runContext.teardownCtl;
        if (!ctl) return;
        const stopped = typeof context.stopSignal === 'function' && context.stopSignal() && context.stopSignal().aborted;
        const deadline = stopped ? Date.now() + STOP_TEARDOWN_MS : null;
        let timer = null;
        try {
            const run = ctl.atEnd({
                members: sprintPromptMembers(validatedForLock.members, validatedForLock.roleMap),
                // A member whose prompt could not be shown to have ended may
                // still start an instance: its record is kept after the teardown.
                keepRecords: new Set(stopResult && Array.isArray(stopResult.notEnded) ? stopResult.notEnded : []),
                deadline,
                when: stopped ? 'sprint stop' : 'sprint end',
            });
            // After a stop the end never waits past STOP_TEARDOWN_MS, whatever
            // a member call does (the stop budget, sprint-stop.mjs).
            await (deadline === null ? run : Promise.race([run, new Promise((resolve) => {
                timer = setTimeout(() => {
                    log(`[teardown] WARNING: the end-of-sprint teardown did not finish within ${STOP_TEARDOWN_MS / 1000} s of the stop; the end is reported without it.`);
                    resolve();
                }, Math.max(0, deadline - Date.now()) + 1000);
            })]));
        } catch (tdErr) {
            log(`[teardown] WARNING: the end-of-sprint teardown could not run: ${tdErr && tdErr.message ? tdErr.message : String(tdErr)}`);
        } finally {
            if (timer) clearTimeout(timer);
        }
    };

    // How the run ended: saved, and one message when it stalled, crashed or
    // could not start. Never throws.
    const concludeRun = async ({ result, err, failed }) => {
        // Before the warnings are read: held KB writes are one of them
        // (idempotent; the finally below calls it again).
        try { runContext.kbWork?.warnPending?.(); } catch { /* reported by the finally */ }
        const survivedError = uninstallFatalGuard.survivedError();
        const signal = typeof context.stopSignal === 'function' ? context.stopSignal() : undefined;
        await reportRunEnd({
            end: classifyRunEnd({
                result,
                err,
                failed,
                stopped: Boolean(signal && signal.aborted),
                initFailure: failed && !runContext.sprintWorkStarted,
                atGoalCarriedOver: runContext.atGoalCarriedOver,
                survivedError,
            }),
            survivedError,
            sender: eventSender(validatedForLock.decisionNotify),
            facts: {
                sprintId: validatedForLock.runId || validatedForLock.branch,
                branch: validatedForLock.branch,
                issueRoots: validatedForLock.targetIssues,
            },
            warnings: runWarnings,
            publishState,
            log,
        });
    };

    try {
        const result = await runSprintCycle(runContext);
        await endTeardown(await settleStop());
        await concludeRun({ result, failed: false });
        return result;
    } catch (err) {
        if (!runContext.sprintWorkStarted) markInitFailure(err);
        await endTeardown(await settleStop(err));
        // An aborted sprint commits nothing further to the KB bible: its
        // queued confirmations are not flushed.
        if (runContext.kbWork && typeof runContext.kbWork.seal === 'function') {
            runContext.kbWork.seal(`sprint aborted: ${err && err.message ? err.message : String(err)}`);
        }
        await concludeRun({ err, failed: true });
        if (!isTerminalSprintFailure(err)) {
            throw err;
        }

        // Args were already validated at entry (validatedForLock), so the
        // branch/baseBranch/member for the abort record are always
        // resolvable; only finalizeAbort() itself can still fail here.
        const branch = validatedForLock.branch;
        const baseBranch = validatedForLock.baseBranch;
        let abortResult = { prUrl: null, pushed: false, commitCount: 0 };
        // Only a typed sprint ABORT earns the branch push + [ABORTED] PR. The
        // discriminator is RECOVERABILITY, not whether there is work to show
        // (finalizeAbort already publishes nothing at zero commits beyond
        // base): a dispatch failure or a sync failure that outlived its retries
        // is fixed by re-running the sprint, which pushes any local work then,
        // whereas a stall / budget / reviewer-contract / unmergeable-divergence
        // abort will never self-resolve, so the [ABORTED] PR is the only
        // artifact a human gets. Both still get the terminal record below --
        // the watchdog needs a reason either way.
        if (isTypedAbortError(err)) {
            try {
                // apra-fleet: finalizeAbort() runs `git fetch`/`git push` against
                // this member's LOCAL checkout, which the backlog role no
                // longer has (it may be a shared/unreservable, git-less member --
                // see docs/design-orchestrator-worktree-model-v2.md section 4.5).
                // Resolve a git-capable DISPATCH member instead: the harvester's
                // member (the last code-writing role, so its clone pushed most
                // recently), falling back to the first doer, never
                // roleMap.backlog and never a bare validatedForLock.members[0]
                // pick (that silent pick is the original bug this closes).
                const roleMap = validatedForLock.roleMap;
                const harvesterMembers = (roleMap && Array.isArray(roleMap['harvester'])) ? roleMap['harvester'] : [];
                const doerMembers = (roleMap && Array.isArray(roleMap[ROLE_DOER])) ? roleMap[ROLE_DOER] : [];
                const member = harvesterMembers[0]
                    ?? doerMembers[0]
                    ?? validatedForLock.members.find((m) => !roleMap || !roleMap[ROLE_BACKLOG] || !roleMap[ROLE_BACKLOG].includes(m));
                if (!member) {
                    log('[Terminal History] finalizeAbort() skipped: no harvester/doer/dispatch member could be resolved to push the aborted branch.');
                    throw new Error('no git-capable member resolved for finalizeAbort');
                }
                abortResult = await finalizeAbort({
                    error: err,
                    branch,
                    baseBranch,
                    member,
                    command,
                    log,
                    onAuthFailure: abortOnAuthFailure,
                    callTool: (args && typeof args.callTool === 'function') ? args.callTool : undefined,
                    runId: (args && typeof args.run_id === 'string') ? args.run_id : undefined,
                    // Withdrawals a final review (this run's or an earlier
                    // one's) committed travel with the branch: the
                    // [ABORTED] body must list them.
                    kbChanges: await kbChangesForPrBody(runContext.kbWork, log),
                    reopenLog: runContext.reopenLog,
                    // The launch's human-readable name, for the [ABORTED]
                    // title (same shape as the PASS/FAIL title).
                    sprintName: validatedForLock && validatedForLock.sprintName,
                });
            } catch (finalizeErr) {
                log(
                    `[Terminal History] finalizeAbort() failed for this abort ` +
                    `(${finalizeErr.message}); writing the terminal history record with no PR lookup.`
                );
            }
        }

        // Always write a terminal history record, even for a zero-commit
        // abort (only the PR itself is conditional on there being real work
        // to publish).
        if (typeof publishState === 'function') {
            // An unmergeable Dolt conflict is reported as its own distinct
            // BEADS_SYNC_CONFLICT terminal state (not the generic
            // wrapper/UNKNOWN bucket), with the raw conflict diagnostics already
            // captured on the error carried alongside it so an operator
            // resolving it starts with the actual rejection text in hand -- see
            // resolveTerminalReason()/captureDoltConflictDump() above.
            const conflictDump = captureDoltConflictDump(err);
            publishState('terminal', {
                verdict: 'ABORTED',
                terminalReason: resolveTerminalReason(err),
                message: (err && err.message) || null,
                branch,
                baseBranch,
                prUrl: abortResult.prUrl,
                pushed: abortResult.pushed,
                commitCount: abortResult.commitCount,
                ...(conflictDump ? { conflictDump } : {}),
            });
        }

        throw err;
    } finally {
        uninstallFatalGuard();
        // Held KB writes/confirmations/demotions must never vanish silently:
        // report them on every exit that reaches here (PASS, FAIL, typed
        // abort, cancel, stall or carry-over return, untyped error). The
        // client's warnPending is idempotent, so this prints at most once.
        try {
            if (runContext.kbWork && typeof runContext.kbWork.warnPending === 'function') runContext.kbWork.warnPending();
        } catch (warnErr) {
            log(`[kb-work] failed to report held KB writes (non-fatal): ${warnErr && warnErr.message ? warnErr.message : String(warnErr)}`);
        }
        // Always release the sprint lock, on every exit path (success, typed
        // abort, or an untyped re-thrown error) -- a lock never released here
        // would falsely block every future launch of this exact sprint
        // (branch+members) until acquireSprintLock()'s own dead-pid reclaim
        // kicks in on a LATER attempt.
        sprintLock.release();
    }
}
