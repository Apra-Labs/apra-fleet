import path from 'path';
import { fileURLToPath } from 'url';

// =============================================================================
// SHARED GUARDED-MODULE LIST -- the single place a newly extracted fleet-sprint
// module is registered for mechanical guard coverage.
//
// WHY THIS EXISTS: every mechanical guard in this directory
// (dispatch-safety-guard.mjs, dolt-literal-guard.mjs, full-db-fetch-guard.mjs,
// shell-command-guard.mjs, unbracketed-push-guard.mjs) was originally pointed
// at ONE hard-coded file -- runner.js -- by each of its own tests. runner.js
// is being decomposed into smaller modules; under the old wiring, the moment
// a guarded construct moved out of runner.js into a newly extracted module,
// EVERY guard silently stopped covering it while continuing to report a green
// baseline. That is the exact failure mode this list prevents: extract a
// module, add ONE line here, and all five guards pick it up at once.
//
// REGISTERING A NEWLY EXTRACTED MODULE: add its filename to GUARDED_MODULES
// below. Do not add a second list anywhere else, and do not re-point an
// individual guard at its own private array of paths -- a guard that does not
// consume this list is a guard whose coverage silently rots.
//
// STANDING RULE (from apra-fleet-3swo.8): registering a newly extracted module
// is part of the extraction bead itself, not a follow-up bead. guarded-modules.mjs
// and the guard test files that consume it (dispatch-safety-guard.test.mjs,
// dolt-literal-guard.test.mjs, full-db-fetch-tripwire.test.mjs,
// guarded-modules-coverage.test.mjs, pause-guard-push-holes.test.mjs) are a
// single mutex resource; any future bead that adds a line here MUST belong to
// the same streak as, or run after, whatever else is editing them.
//
// NESTED ENTRIES ARE LEGAL (first used by apra-fleet-3swo.6.2's phases/*
// modules): guardedModulePath() path.joins a 'dir/file.mjs' entry, so it
// resolves and scans exactly like a flat one. What differs is REPORTING --
// every guard labels a scanned file by path.basename() -- so a baseline that
// compares a guard's `files` output must use guardedModuleBasenames(), never
// GUARDED_MODULES verbatim. Note the COMPLETENESS check in
// guarded-modules-coverage.test.mjs deliberately compares FULL RELATIVE PATHS
// instead, so a nested module can never ride on an unrelated entry that
// merely shares its bare filename.
//
// WHAT DOES *NOT* BELONG HERE: the per-shell command builders --
// se-posix.mjs, se-windows.mjs, se-windows-gitbash.mjs, se-os-commands.mjs and
// dolt-settle.mjs. They deliberately emit `$HOME`, `$env:USERPROFILE`,
// `$env:TEMP` and `$( )` because they ARE the OS-branched command surface the
// shell-command invariant tells everyone else to route through; scanning them
// would report their entire reason for existing as violations. Likewise
// dolt-sync.mjs, which legitimately builds the `bd dolt pull`/`bd dolt push`
// command strings (see DOLT_LITERAL_EXEMPT below and dolt-literal-guard.mjs's
// own header).
// =============================================================================

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Filenames (relative to this directory) of every fleet-sprint module the
 * mechanical guards must scan. Add a newly extracted module here -- this is
 * the single registration point.
 */
export const GUARDED_MODULES = [
    'runner.js',
    // The stalled / crashed / could-not-start message and the run-end record:
    // no command() or agent() site.
    'sprint-events.mjs',
    // deploy.md Teardown (the engine runs it), the per-cycle record of the
    // Final Review and the Plan skip test. teardown.mjs holds the exec
    // adapter's one command() call site.
    'teardown.mjs',
    'cycle-ledger.mjs',
    'plan-skip.mjs',
    'vcs-auth.mjs',
    'mcp-result.mjs',
    'member-target.mjs',
    'member-call.mjs',
    // The tolerant tools/list / JSON reader member-call and kb.mjs share.
    'tools-list.mjs',
    // File-based VCS request-body transport: stages bodies with send_files
    // and dispatches the git-exclude / delete commands for them.
    'vcs-payload.mjs',
    // vcs_credential_exec selected by repository URL (older-server fallback
    // to the label) and the log-safe "credential used" line.
    'vcs-credential-use.mjs',
    'app-sign-in-renewal.mjs',
    'abort.mjs',
    'branch-ensure.mjs',
    'prompts.mjs',
    'worklists.mjs',
    'sprint-args.mjs',
    'backlog-role.mjs',
    'git-sync.mjs',
    'coordination.mjs',
    // Ends a stopped sprint's prompts through the fleet's stop_prompt tool; no
    // command() or agent() site.
    'sprint-stop.mjs',
    'kb.mjs',
    // Per-repository kb_maintainer selection. Issues no fleet call itself
    // (every member access is injected by runner.js), registered so a future
    // direct call added here is scanned from the start.
    'kb-maintainer.mjs',
    // KB hint building and KNOWLEDGE BANK injection gating: pure / injected
    // (the diff-file listing is a runner.js-supplied callback), no direct command().
    'kb-hints.mjs',
    'kb-injection.mjs',
    // KB token keeping around a dispatch: fleet tool calls through an injected
    // callTool and the runner's agent primitive passed in as `run`; no
    // command() or agent() site of its own.
    'kb-auth-keeper.mjs',
    // Pure lower-quality banner derivation; no command() site.
    'lower-quality.mjs',
    // Pure engine-stated wait limit for long-running commands (derived from
    // a dispatch's timeout_s); no command() site.
    'long-run-wait.mjs',
    // Pure reported-model log-line helper; no command() or agent() site.
    'model-log.mjs',
    'beads-scope.mjs',
    // Pure parent-link ledger (record/diff of in-scope parent-child edges);
    // beads-scope.mjs issues its restore commands, no command() here.
    'parent-link-guard.mjs',
    'beads-transitions.mjs',
    'role-policies.mjs',
    'inline-ladder-guard.mjs',
    // apra-fleet-3swo.5.3: the dispatchRole engine. It hosts the ONE real
    // agent() dispatch every migrated role ladder now runs through, so it
    // must be scanned by dispatch-safety-guard (member_name at the call
    // site) exactly like the runner.js ladders it replaces.
    'dispatch-role.mjs',
    // apra-fleet-3swo.6.1: the per-sprint resolved state (the sprint-scoped
    // fleet client every settle-shell resolution shares, plus the relocated
    // per-member VCS provider resolver). It builds no member-bound command
    // string today, but it is the module every future phase module asks for
    // the member's resolved shell -- exactly the input the shell-command
    // invariant is about -- so it is registered from the start rather than
    // retrofitted later.
    'sprint-state.mjs',
    // apra-fleet-3swo.6.2: the first two phase modules sliced out of
    // runSprintCycle. These are the first NESTED entries in this list --
    // guardedModulePath() path.joins them, so they resolve and scan
    // correctly, but every guard labels a scanned file by path.basename(),
    // so they are always REPORTED as 'ensure-sprint-branch.mjs' and
    // 'plan.mjs'. Any baseline assertion must therefore compare against
    // guardedModuleBasenames() rather than GUARDED_MODULES verbatim (see
    // that function's doc comment below).
    //
    // ensure-sprint-branch.mjs took EIGHT member_name-bearing command() call
    // sites out of runner.js (now TEN -- see the POST-EXTRACTION FIX note in
    // that file's header for the two diagnostic-only tip-SHA probes added by
    // apra-fleet-3swo's fleet-mac regression investigation) and plan.mjs took
    // THREE, which is exactly why both are registered as part of the
    // extraction rather than afterwards: guarded dispatch sites would
    // otherwise leave runner.js's scanned surface and land in files no guard
    // reads, with every guard still green.
    'phases/ensure-sprint-branch.mjs',
    'phases/plan.mjs',
    // apra-fleet-3swo.6.7: the next two phase modules sliced out of
    // runSprintCycle, both from INSIDE its Develop/Review round loop. Same
    // nested-entry reporting caveat as the pair above (they are always
    // REPORTED as 'replan.mjs' and 'develop.mjs'), so the same rule applies:
    // compare a guard's `files` output against guardedModuleBasenames().
    //
    // Neither took a command() call site out of runner.js -- replan.mjs's only
    // repo-side effect is a shared gitSync bracket, and develop.mjs reaches bd
    // exclusively through runner-exported helpers it is handed -- but each
    // took TWO dispatchRole() call sites (the scoped planner + scoped
    // plan-reviewer, and the streak-assignment + doer ladders). Those are
    // exactly what dispatch-safety-guard and the phase 3 dispatch census read,
    // so registering them as part of the extraction is what keeps the census
    // whole instead of quietly shrinking runner.js's scanned surface.
    'phases/replan.mjs',
    'phases/develop.mjs',
    // apra-fleet-3swo.6.5: the per-round Review and the per-cycle Deploy
    // phases. Same nested-entry reporting caveat as the four above (they are
    // always REPORTED as 'review.mjs' and 'deploy.mjs'), so the same rule
    // applies: compare a guard's `files` output against
    // guardedModuleBasenames().
    //
    // review.mjs took ONE member_name-bearing command() call site out of
    // runner.js (the `bd show <ids> --json` acceptance-criteria read) and NO
    // dispatchRole site -- the reviewer ladder runs through runner.js's
    // dispatchReview() helper, which the Review and Re-Review phases share
    // (runner.js:2494 and :2762; Final Review does not receive it -- see the
    // apra-fleet-3swo.65 correction below), so it stayed there. deploy.mjs
    // took no command() site but ONE
    // dispatchRole site (the deployer ladder). Registering both as part of the
    // extraction is what keeps the guarded command census and the phase 3
    // dispatch census whole instead of quietly shrinking runner.js's scanned
    // surface.
    'phases/review.mjs',
    'phases/deploy.mjs',
    // apra-fleet-3swo.6.8: the per-cycle Integ Test and the Re-Review that
    // Cycle Evaluation dispatches when the goal-priority count reads 0 but no
    // review ran this cycle. Same nested-entry reporting caveat as the six
    // above (they are always REPORTED as 'integ-test.mjs' and
    // 're-review.mjs'), so the same rule applies: compare a guard's `files`
    // output against guardedModuleBasenames().
    //
    // integ-test.mjs took TWO member_name-bearing command() call sites out of
    // runner.js -- the verify-fail bounce cap's `bd show <bugId> --json` parent
    // lookup and its `bd update <parentId> --status=deferred --append-notes`
    // deferral -- plus ONE dispatchRole site (the integ-test-runner ladder).
    // re-review.mjs took NEITHER: its reopen/newTask writes go through
    // applyGuardedReopens (beads-transitions.mjs) and
    // createChildBeadWithAllocatedId/computeChildFloor, whose command() sites
    // live in the modules that own them, and the reviewer ladder runs through
    // runner.js's shared dispatchReview() helper, which the Review phase
    // (runner.js:2494) also calls -- NOT Final Review, which passes no
    // dispatchReview at all (runner.js:2834; see apra-fleet-3swo.65). A grep
    // for `dispatchReview` across phases/ overcounts: the identifier also
    // appears inside a shared boilerplate comment ("No duplicate log() dump
    // -- see dispatchReview() for why") that SEVEN files carry verbatim --
    // phases/harvest.mjs, phases/plan.mjs, phases/develop.mjs,
    // phases/integ-test.mjs, phases/final-review.mjs, phases/deploy.mjs and
    // phases/regression-test.mjs -- none of which actually receive the
    // helper. Registering both as part of the extraction is what keeps the
    // guarded command census and the phase 3 dispatch census whole instead of
    // quietly shrinking runner.js's scanned surface.
    'phases/integ-test.mjs',
    'phases/re-review.mjs',
    // apra-fleet-3swo.6.6: the sprint's closing Final Review and the
    // once-per-sprint Regression Test. Same nested-entry reporting caveat as
    // the eight above (they are always REPORTED as 'final-review.mjs' and
    // 'regression-test.mjs'), so the same rule applies: compare a guard's
    // `files` output against guardedModuleBasenames().
    //
    // NEITHER took a member_name-bearing command() call site out of runner.js
    // -- final-review.mjs reads beads through the injected bdListScoped and
    // writes them through applyGuardedReopens (beads-transitions.mjs) and
    // computeChildFloor/createChildBeadWithAllocatedId, whose command() sites
    // live in the modules that own them, and regression-test.mjs issues no
    // bd/git command at all (its carry-over beads are filed by the DISPATCHED
    // runner inside its own repo). Each took exactly ONE dispatchRole() site
    // (the final-review and regression-test-runner ladders), which is what
    // dispatch-safety-guard and the phase 3 dispatch census read.
    // final-review.mjs additionally owns a real gitSync bracket at each end,
    // including the findings D-push that apra-fleet-3swo.4.1 brought inside a
    // bracket -- registering it here is what keeps unbracketed-push-guard
    // covering that push instead of silently losing it.
    'phases/final-review.mjs',
    'phases/regression-test.mjs',
    // apra-fleet-3swo.6.9: the LAST two phase modules -- Harvest and Publish
    // PR -- which complete the runSprintCycle slice. Same nested-entry
    // reporting caveat as the ten above (they are always REPORTED as
    // 'harvest.mjs' and 'publish-pr.mjs'), so the same rule applies: compare a
    // guard's `files` output against guardedModuleBasenames().
    //
    // harvest.mjs took NO member_name-bearing command() call site out of
    // runner.js -- the docs/README commits are made by the
    // DISPATCHED harvester inside its own repo and published by the 'harvester'
    // policy row's pushCode/pushBeads bracket -- but it took ONE dispatchRole()
    // site (the harvester ladder), which is what dispatch-safety-guard and the
    // phase 3 dispatch census read. It later gained ONE member_name-bearing
    // command() site of its own: the pre-dispatch git exclude of the
    // uncommitted analysis document on the harvester's member.
    //
    // publish-pr.mjs is the opposite shape and the more urgent of the two to
    // register: it took TWO member_name-bearing command() call sites out of
    // runner.js (the `git remote get-url origin` capability probe on the
    // git-capable publish member, and the per-target-issue `bd close` on the
    // orchestrator for a remote that can never open a PR) and NO dispatchRole
    // site, AND it owns the sprint branch's own push --
    // gitSync.pushGitAfter(), the bracketed entry point apra-fleet-3swo.4.1
    // put that push behind. Registering it here is what keeps
    // unbracketed-push-guard covering that push instead of silently losing the
    // one site the guard exists for.
    'phases/harvest.mjs',
    'phases/publish-pr.mjs',
    // apra-fleet-3swo.6.3: the git-topology layer sliced out of runner.js --
    // the pre-sprint multi-member topology precondition (checkMemberTopology),
    // the ONE git-failure classifier (classifyGitFailure) and the fail-closed
    // provider lookup that feeds it, the retrying git-command primitive every
    // sync bracket issues its commands through (runGitStep), and the
    // exit-code-based soft-git result adapter (commandResultToSoftGit).
    //
    // It took exactly ONE member_name-bearing command() call site out of
    // runner.js -- runGitStep's single `command(cmd, { member_name: member,
    // silent: true, failSoft: true, label })` dispatch, which EVERY bracketed
    // git command in this package funnels through (syncMemberBefore/After/
    // AfterOrdered here, detectAndAbortRebaseConflict in conflict-ladder.mjs,
    // and abort.mjs's three finalize-path git calls). That makes it the single
    // highest-traffic guarded dispatch site in fleet-sprint, so registering it
    // with the extraction is what keeps dispatch-safety-guard covering it
    // instead of silently losing it the moment it left runner.js.
    'git-topology.mjs',
    // apra-fleet-rsd9.1.1: launch-time member alignment (alignMembersToBase,
    // prepareLaunchTopology). It issues every git command through an injected
    // per-member runGit(cmd, member) -- fetches go through git-topology.mjs's
    // runGitStep -- so it adds no command() call site of its own, but it
    // builds member-bound command strings, which is exactly what the
    // shell-command and dolt-literal guards must keep scanning.
    'member-align.mjs',
    // apra-fleet-3swo.6.10: the per-member git sync BRACKETS that sit on top of
    // git-topology.mjs -- syncMemberBefore (G-pull), syncMemberAfter (G-push
    // plus its bounded pull-rebase retry and Tier 2 conflict dispatch),
    // syncMemberAfterOrdered (the ordered G-push-then-D-push post-dispatch
    // step) and resyncReacquiredMember (the resume path's re-reconciliation).
    //
    // It took exactly ONE member_name-bearing command() call site out of
    // runner.js -- syncMemberAfter's `command('git status --porcelain', {
    // member_name: member, ... })` clean-state read, the mechanical re-check
    // that decides whether a Tier 2 conflict-resolution dispatch really
    // resolved anything. The other three brackets issue every git command
    // through git-topology.mjs's runGitStep, and resyncReacquiredMember runs
    // entirely on injected runners, so none of them adds a site here.
    //
    // Registering it with the extraction is load-bearing TWICE over, and the
    // second reason is the subtle one: unbracketed-push-guard.mjs resolves its
    // sanctioned-wrapper ranges (syncMemberAfterOrdered, verifyDoerStreakClosed)
    // BY NAME WITHIN EACH SCANNED FILE. syncMemberAfterOrdered's bare
    // syncMemberAfter() and DoltSync.syncAfter() calls are sanctioned only
    // because the wrapper declaring them travelled here with them -- so this
    // file must be scanned for that sanction to mean anything, and a future
    // bare primitive added here outside that wrapper must still go red.
    'member-sync.mjs',
    // apra-fleet-3swo.6.12: the member-provisioning helpers sliced out of
    // runner.js -- createMemberSessionGuard (the pre-resume stop_prompt
    // guard), createUnattendedAutoProvisioner, createDeployPermissionsProvisioner
    // and stageCommandBodyMemberSide.
    //
    // It took exactly TWO member_name-bearing command() call sites out of
    // runner.js: createDeployPermissionsProvisioner's `node -e ...` read of
    // deploy.md's Permissions section, and stageCommandBodyMemberSide's
    // `node -e ...` member-side temp-file write. Both are shell-agnostic
    // (base64-encoded argv, no `$`-expansion/backticks/template literals),
    // which is exactly the invariant shell-command-guard.mjs enforces here.
    // A THIRD site was added since: createPermissionConfigPreflight's
    // per-OS/shell file-exists probe (SeOsCommands.fileExistsProbe, a
    // validated literal path, no member environment reads).
    // resolveSettleShell stayed in runner.js (module-private composition-root
    // wiring anchored there by test/sprint-state.test.mjs) and is not part of
    // this module's surface.
    'member-provisioning.mjs',
    // apra-fleet-3swo.6.13: the child-bead allocation and batched-claim
    // command surface sliced out of runner.js -- computeChildFloor,
    // createChildBeadWithAllocatedId, verifyDoerStreakClosed and
    // claimBeadsBatched.
    //
    // It took exactly FIVE member_name-bearing command() call sites out of
    // runner.js: computeChildFloor's `bd list --parent` read, createChild-
    // BeadWithAllocatedId's TWO sites (`bd create --body-file` and the
    // explicit-id path's `bd update --parent` link), verifyDoerStreakClosed's
    // `bd show <ids> --json` post-D-pull read, and claimBeadsBatched's `bd
    // update ... --claim --json` batch. Registering it with the extraction is
    // load-bearing TWICE over, same as git-topology.mjs/member-sync.mjs
    // above: verifyDoerStreakClosed is also one of unbracketed-push-guard.mjs's
    // two SANCTIONED_WRAPPER_FUNCTIONS (its DoltSync.syncBefore() call is only
    // sanctioned because that function's OWN declaration -- and therefore its
    // body range -- is found by scanning this file), so this module must be
    // scanned for that sanction to mean anything.
    'beads-children.mjs',
    // apra-fleet-3swo.6.14: the PR-body/cost-report text surface
    // (sprint-report.mjs: sanitizePrText, buildAnalysisText, buildCostAnalysis,
    // computeBranchSlug) and the verdict/newTask text surface
    // (newtask-text.mjs: extractContestedBeadIds, SAFE_TEXT_RE,
    // normalizeTierToken, trackRejectedNewTaskForResurfacing,
    // clearResubmittedNewTask, reconcilePendingRejectedNewTasks,
    // buildRejectedNewTaskResurfaceLines), both sliced out of runner.js.
    //
    // Neither took a member_name-bearing command() or agent() call site out of
    // runner.js -- every one of these eleven symbols is pure text
    // formatting/validation with no bd/git/dispatch surface of its own -- so
    // both get a ZERO baseline in dispatch-safety-guard.test.mjs. The zero is
    // not a formality: it is what turns a future raw command()/agent() landing
    // in either file into a red test instead of a silently unguarded site.
    'sprint-report.mjs',
    // The sprint PR title/body builder (markdown, run-history block) shared by
    // the Publish PR phase and the [ABORTED] PR path. Pure text: no command(),
    // no agent(), no push -- registered so a future dispatch landing here is
    // caught rather than silently unguarded.
    'pr-body.mjs',
    // The PR-body overflow comment upsert (Publish PR and the [ABORTED] PR
    // path, via raiseVcsPrForMember). No command(), no agent(): every REST
    // call goes through the caller-supplied `run` callback -- registered so a
    // future dispatch landing here is caught rather than silently unguarded.
    'pr-overflow-comments.mjs',
    'newtask-text.mjs',
    // apra-fleet-fsxg: the parent-NOTES staleness signal. Its pure core is text
    // formatting, but collectParentNotesStalenessNotes carries TWO member_name-
    // bearing command() call sites (`bd list --parent <id> --json` and `bd
    // history <id> --json`), so it must be scanned by dispatch-safety-guard
    // exactly like any other guarded command surface -- see its own explicit
    // baseline (EXPECTED_PARENT_NOTES_STALENESS_COMMAND_COUNT) in
    // dispatch-safety-guard.test.mjs.
    'parent-notes-staleness.mjs',
    // apra-fleet-3swo.6.15: the round-resume session registry
    // (round-session.mjs: DEFAULT_CONTEXT_CEILING, createRoundSessionRegistry)
    // and the dispatch-outcome classification surface (dispatch-failure.mjs:
    // isTerminalSprintFailure, isNoMutationDispatchFailure,
    // withDispatchWatchdog), both sliced out of runner.js.
    //
    // Neither took a member_name-bearing command() or agent() call site out of
    // runner.js -- round-session.mjs is a pure in-memory session map with no
    // bd/git/dispatch surface, and dispatch-failure.mjs only CLASSIFIES an
    // already-thrown error or races an already-in-flight dispatch PROMISE
    // (dispatch-role.mjs owns the one real agent() call site that promise
    // comes from) -- so both get a ZERO baseline in
    // dispatch-safety-guard.test.mjs. The zero is not a formality: it is what
    // turns a future raw command()/agent() landing in either file into a red
    // test instead of a silently unguarded site.
    'round-session.mjs',
    'dispatch-failure.mjs',
    // apra-fleet-3swo.6.16: the fatal-diagnostics guard
    // (installFatalDiagnosticsGuard) and the terminal-state Dolt-conflict
    // classification helpers (findDoltDivergedCause, resolveTerminalReason,
    // captureDoltConflictDump), sliced out of runner.js.
    //
    // None of the four owns a member_name-bearing command() or dispatchRole()
    // call site out of runner.js -- installFatalDiagnosticsGuard only wires
    // process-level event listeners, and the other three purely classify an
    // already-thrown error's `.cause` chain -- so this module gets a ZERO
    // baseline in dispatch-safety-guard.test.mjs, same as sprint-report.mjs/
    // newtask-text.mjs/round-session.mjs/dispatch-failure.mjs above. The zero
    // is not a formality: it is what turns a future raw command()/agent()
    // landing in this file into a red test instead of a silently unguarded
    // site.
    'fatal-diagnostics.mjs',
    // apra-fleet-3swo.25: the remaining fleet-sprint modules that scan clean
    // (zero violations) across all five guards. Registered together so the
    // completeness test (guarded-modules-coverage.test.mjs) has nothing left
    // unaccounted for besides GUARD_REGISTRATION_EXEMPT below.
    'conflict-ladder.mjs',
    'contracts.mjs',
    'dispatch-safety-guard.mjs',
    'errors.mjs',
    'full-db-fetch-guard.mjs',
    'shell-command-guard.mjs',
    'sprint-lock.mjs',
    'sprint-progress.mjs',
    // apra-fleet-hzeb.4.2: the usage-limit pause/resume/re-probe controller.
    // It carries ONE real agent() re-probe dispatch, which names its member
    // explicitly, so it scans clean under dispatch-safety-guard and is
    // registered here (not exempted) to keep that live dispatch site guarded.
    'usage-limit-controller.mjs',
    'unbracketed-push-guard.mjs',
    // apra-fleet-btj9.7: the explicit-id-create guard checker. Registered
    // normally (not exempted) like unbracketed-push-guard.mjs above -- it
    // issues no command()/agent() call of its own (its 'bd create' mentions
    // are all prose inside comments/messages, never a dispatched call), so it
    // scans clean under itself and every other guard rather than needing a
    // GUARD_REGISTRATION_EXEMPT carve-out.
    'explicit-id-create-guard.mjs',
    // apra-fleet-zrjl.1: pure helpers (no-progress cycle detection). No
    // command() or agent() site: zero baseline.
    'no-progress.mjs',
    // The process-killing command set the engine never grants (pure matching
    // helpers used by member-provisioning.mjs). No command() or agent() site:
    // zero baseline.
    'process-kill-rules.mjs',
    // The beads identity contract (pure parse/compare helpers, no command()
    // or agent() site -- zero baseline) and the precondition that runs its
    // three read-only probes: beads-identity-check.mjs carries THREE
    // member_name-bearing command() call sites (the probe loop, the bd/dolt
    // version pin probes and the member beads set-up runner; its beads pull
    // goes through DoltSync), which is exactly what dispatch-safety-guard
    // must keep scanning. tool-version-pin.mjs is the engine's bd/dolt pin
    // (pure constants + version parsing, no command() or agent() site).
    'beads-identity.mjs',
    'beads-identity-check.mjs',
    // The flattened-remote clone recovery: ONE member_name-bearing command()
    // site (its runner), no agent(), no dolt pull/push of its own (those stay
    // in dolt-sync.mjs); member file-system commands come from the SE
    // command primitives.
    'beads-flatten-recovery.mjs',
    'tool-version-pin.mjs',
    // The sprint-start token-usage memory sweep: TWO member_name-bearing
    // command() sites (the memory list and the per-key forget), no agent(),
    // and its push goes through an injected bracketed callback.
    'beads-memory-hygiene.mjs',
    // The sprint-start issue-prefix check: ONE member_name-bearing command()
    // site (its runner: the prefix read and the config-only rename-prefix
    // repair), no agent(), and its push goes through an injected bracketed
    // callback.
    'beads-prefix.mjs',
    // The engine CI gate: ONE member_name-bearing command() site (the
    // origin-remote read on the git-capable member), no agent(), no push.
    'ci-gate.mjs',
    'vcs-module.mjs',
    'viewer-extensions.mjs',
    // Per-dispatch kb_* and code_* accounting: reads session_stats through the
    // injected memberCall around each dispatch. No command() or agent() site.
    'dispatch-accounting.mjs',
    // KB usage telemetry (kb_used / kb_wrong vetting, [kb-usage] line, per-entry
    // counts): pure and in-memory, no command() or agent() site.
    'kb-usage.mjs',
    // KB-off switch helpers (stub injection, schema kb_* stripping): pure, no command() or agent() site.
    'kb-off.mjs',
    // NEEDS-DECISION recording: member_name-bearing command() sites (the
    // decision bead create and the work-bead note, each staged through
    // stageCommandBodyMemberSide), no agent(), no push of its own (callers
    // D-push through gitSync).
    'decisions.mjs',
    // The NEEDS-DECISION wait: member_name-bearing command() sites (the
    // decision-bead poll reads, bd human respond, the work-bead note), no
    // agent(); its beads pull/push go through injected gitSync callbacks.
    'decision-wait.mjs',
    // Operator decision binding/screening: one member_name-bearing command()
    // site (reopening a closed decision subject, inside the caller's sync
    // bracket), no agent(), no push of its own.
    'decision-binding.mjs',
    // Operator notification for a pending decision: no command() or agent()
    // site (sends through the injected fleet client), zero baseline.
    'decision-notify.mjs',
    // Tier policy presets and resolution (pure): no command() or agent()
    // site, no I/O; runner.js reads the resolved tiers.
    'tier-policy.mjs',
    // Tier eligibility and tierFallback (pure): no command() or agent() site;
    // runner.js does the one list_members read and passes the result in.
    'tier-eligibility.mjs',
    // Role -> member resolution (pure), shared by runner.js and the
    // supervisor launch preflight: no command() or agent() site.
    'role-members.mjs',
    // The premium-cap gate: counting is pure, every bd read, dispatch and
    // decision write is an injected runner.js seam -- no command() or agent()
    // site of its own.
    'tier-cap.mjs',
    // One-step tier escalation: the decision is pure; its one command() site
    // (the tierEscalatedFrom bead write) is member_name-bearing and runs
    // inside the caller's gitSync bracket, which D-pushes.
    'tier-escalation.mjs',
    // The per-member sprint-init probe: kb_*/code_* calls through the injected
    // memberCall, member_detail on the orchestrator session, and ONE
    // member-bound command channel (fleetApi.executeCommand, command strings
    // built by getSeCommands().wrapForMember) for the remote start-if-down.
    'member-init-probe.mjs',
    // In-run orphaned-claim bookkeeping (pure): no command() or agent() site;
    // runner.js owns the fresh read, the session stop and the write.
    'orphan-reclaim.mjs',
    // Verify-block deadlock diagnosis (pure): no command() or agent() site;
    // runner.js owns the runbook probes, the stop and the mid-run exit.
    'verify-block.mjs',
    // Red-build integ gate (pure): no command() or agent() site; runner.js
    // owns the sticky flag and the integ skip, final-review.mjs the verdict gate.
    'red-build-integ-gate.mjs',
    // Pre-launch stale-claim rule, fresh-read gate and downstream naming
    // (pure): no command() or agent() site; runner.js owns the read and write.
    'beads-reachability.mjs',
    // Run-scoped set-aside stall decision and report section (pure): no
    // command() or agent() site; runner.js owns the reads and the throw.
    'set-aside.mjs',
    // Doer streak attribution decisions (pure): the mismatch line, the
    // verified-present eligibility and the engine-close command string; no
    // command() or agent() site -- phases/develop.mjs issues the close.
    'streak-attribution.mjs',
    // Verify carry-over (needs-external-evidence count, deferred verify ids,
    // verdict gate) (pure): no command() or agent() site; runner.js and
    // phases/integ-test.mjs own the reads, final-review.mjs the verdict gate.
    'verify-carry-over.mjs',
    // Verify reopen guard (implicated-path rule, reopen records, commit-log
    // parsing) (pure): builds the git log string but issues no command() or
    // agent(); phases/integ-test.mjs and runner.js run the commands.
    'verify-reopen-guard.mjs',
    'vcs-providers/azure-devops.mjs',
    'vcs-providers/bitbucket.mjs',
    'vcs-providers/dolt.mjs',
    'vcs-providers/generic-git.mjs',
    'vcs-providers/github.mjs',
    'vcs-providers/index.mjs',
    'vcs-providers/shell-helpers.mjs',
];

/**
 * Modules the dolt-literal guard must NEVER scan, by basename. dolt-sync.mjs
 * is the single permitted dolt command surface: it builds the literal
 * `bd dolt pull` / `bd dolt push` strings on purpose (apra-fleet-417.2.1/
 * 417.2.2), so pointing the dolt-literal guard at it would flag the sync
 * module for being the sync module. Documented verbatim in
 * dolt-literal-guard.mjs's header; enforced here so the exemption survives
 * anyone adding dolt-sync.mjs to GUARDED_MODULES (or passing it explicitly).
 */
export const DOLT_LITERAL_EXEMPT = ['dolt-sync.mjs'];

/**
 * Modules the unbracketed-push guard (unbracketed-push-guard.mjs) must NEVER
 * scan, by basename. git-sync.mjs is the single module allowed to call the
 * raw doltPushAfter()/syncMemberAfter()/DoltSync.syncBefore()/
 * DoltSync.syncAfter() primitives directly: that IS the bracketed-entry-point
 * implementation the guard exists to protect (apra-fleet-3swo.4.1/.4.2), so
 * pointing the guard at git-sync.mjs itself would flag the module for being
 * the module. Mirrors DOLT_LITERAL_EXEMPT's precedent for dolt-sync.mjs
 * above.
 */
export const UNBRACKETED_PUSH_EXEMPT = ['git-sync.mjs'];

/**
 * Modules the explicit-id create guard (explicit-id-create-guard.mjs) must
 * NEVER scan, by basename. beads-children.mjs is the single module allowed to
 * issue a `bd create` command AT ALL (the guard flags any `bd create` site,
 * not just ones carrying a literal `--id` flag -- see that file's header for
 * why): it is the only place the probe-and-refuse seam (assertChildIdFree(),
 * called from createChildBeadWithAllocatedId, apra-fleet-btj9.7) sits
 * immediately before that create, so pointing the guard at beads-children.mjs
 * itself would flag the module for being the module. Mirrors
 * DOLT_LITERAL_EXEMPT's precedent for dolt-sync.mjs above.
 */
export const EXPLICIT_ID_CREATE_EXEMPT = ['beads-children.mjs'];

/**
 * apra-fleet-3swo.25: modules deliberately excluded from GUARDED_MODULES
 * ENTIRELY -- never registered, never scanned by any of the five guards --
 * keyed by filename (relative to this directory, same convention as
 * GUARDED_MODULES) with a non-empty written reason as the value.
 *
 * This is a DIFFERENT kind of exemption than DOLT_LITERAL_EXEMPT/
 * UNBRACKETED_PUSH_EXEMPT above: those two keep a module registered and
 * scanned by the other four guards, filtering it out of ONE guard only. An
 * entry here is not registered at all, because scanning it with ANY guard
 * would report the module's entire reason for existing (or the guard's own
 * detection logic) as a violation of itself.
 * guarded-modules-coverage.test.mjs asserts every *.mjs/*.js file found by a
 * RECURSIVE walk of this directory is present in either GUARDED_MODULES or
 * this map -- so a module can no longer silently fall through both lists.
 */
export const GUARD_REGISTRATION_EXEMPT = {
    // The five shell builders -- reasons reused verbatim from this file's own
    // "WHAT DOES NOT BELONG HERE" header above (do not re-derive them).
    'se-posix.mjs':
        'deliberately emits `$HOME`, `$env:USERPROFILE`, `$env:TEMP` and `$( )` because it IS the ' +
        'OS-branched command surface the shell-command invariant tells everyone else to route ' +
        'through; scanning it would report its entire reason for existing as violations.',
    'se-windows.mjs':
        'deliberately emits `$HOME`, `$env:USERPROFILE`, `$env:TEMP` and `$( )` because it IS the ' +
        'OS-branched command surface the shell-command invariant tells everyone else to route ' +
        'through; scanning it would report its entire reason for existing as violations.',
    'se-windows-gitbash.mjs':
        'deliberately emits `$HOME`, `$env:USERPROFILE`, `$env:TEMP` and `$( )` because it IS the ' +
        'OS-branched command surface the shell-command invariant tells everyone else to route ' +
        'through; scanning it would report its entire reason for existing as violations.',
    'se-os-commands.mjs':
        'deliberately emits `$HOME`, `$env:USERPROFILE`, `$env:TEMP` and `$( )` because it IS the ' +
        'OS-branched command surface the shell-command invariant tells everyone else to route ' +
        'through; scanning it would report its entire reason for existing as violations.',
    'dolt-settle.mjs':
        'deliberately emits `$HOME`, `$env:USERPROFILE`, `$env:TEMP` and `$( )` because it IS the ' +
        'OS-branched command surface the shell-command invariant tells everyone else to route ' +
        'through; scanning it would report its entire reason for existing as violations.',
    // beads-lock-probe.mjs: the per-OS/shell builder of the beads
    // lock-holder probe (a POSIX script with `$( )` and a PowerShell script
    // with `$_`), the same kind of OS-branched command surface.
    'beads-lock-probe.mjs':
        'deliberately emits `$( )` (POSIX) and `$_` (PowerShell) because it IS the OS-branched ' +
        'builder of the beads lock-holder probe; scanning it would report its entire reason for ' +
        'existing as violations.',
    // bd-sync-command.mjs: the per-OS/shell builder of the bd sync command
    // string (the PowerShell `$env:` assignments of the non-interactive git
    // credential environment and the Windows GOMAXPROCS), the same kind of
    // OS-branched command surface as the shell builders above.
    'bd-sync-command.mjs':
        'deliberately emits PowerShell `$env:NAME=` assignments because it IS the ' +
        'OS-branched builder of the bd sync command string; scanning it would report its entire ' +
        'reason for existing as violations.',
    // dolt-sync.mjs -- reason reused verbatim from the same header (do not
    // re-derive it).
    'dolt-sync.mjs':
        'legitimately builds the `bd dolt pull`/`bd dolt push` command strings (see ' +
        'DOLT_LITERAL_EXEMPT above and dolt-literal-guard.mjs\'s own header).',

    // apra-fleet-3swo.25: dolt-literal-guard.mjs -- confirmed guard-detection
    // false positive. dolt-literal-guard.mjs has no per-line suppression
    // mechanism (unlike shell-command-guard.mjs's shell-guard-allow
    // directive, used instead for the other siblings this bead registers --
    // see contracts.mjs, vcs-module.mjs and vcs-providers/{index,shell-
    // helpers}.mjs, all now registered above with per-line allow comments),
    // so this one file is exempted here rather than registered.
    'dolt-literal-guard.mjs':
        'dolt-literal-guard\'s own violation-message text builds the literal phrase \'bd dolt pull\'/' +
        '\'bd dolt push\' to describe what it detects, which the guard then flags as a ' +
        'self-referential violation of its own implementation, and the guard has no per-line ' +
        'suppression mechanism (unlike shell-command-guard.mjs) to carve out just that one line.',
    // guarded-modules.mjs itself: this map's own reason strings (and the
    // shell-builder header above) necessarily QUOTE the shell-syntax
    // substrings ($HOME, $(, ~/, 'bd dolt pull'/'bd dolt push', etc.) they
    // describe, in real JS string literals -- which the dolt-literal and
    // shell-command guards' naive text-matching then flags as this file
    // issuing/emitting those constructs itself. Same self-referential class
    // of false positive as dolt-literal-guard.mjs and shell-command-guard.mjs
    // above (confirmed by scanning this file with GUARD_REGISTRATION_EXEMPT
    // populated), not a real dispatched command or shell expansion.
    'guarded-modules.mjs':
        'this map\'s own reason strings (and the header above) necessarily quote the shell-syntax ' +
        'and dolt-command substrings they describe, in real JS string literals, which the ' +
        'dolt-literal and shell-command guards then flag as this file issuing/emitting those ' +
        'constructs itself -- the same self-referential false positive as dolt-literal-guard.mjs ' +
        'and shell-command-guard.mjs above.',
};

/** Absolute path to a fleet-sprint module by filename. */
export function guardedModulePath(fileName) {
    return path.join(__dirname, fileName);
}

/**
 * Absolute paths of every registered guarded module, plus any `extraPaths`
 * the caller appends (tests pass a throwaway fixture module this way, proving
 * the list is what the guards actually read rather than a hard-coded name).
 */
export function guardedModulePaths(extraPaths = []) {
    if (!Array.isArray(extraPaths)) {
        throw new TypeError('guardedModulePaths(extraPaths): extraPaths must be an array of file paths');
    }
    return [...GUARDED_MODULES.map(guardedModulePath), ...extraPaths];
}

/**
 * Basenames of every registered guarded module, plus any `extraPaths`'
 * basenames appended -- same `extraPaths` contract as guardedModulePaths().
 *
 * apra-fleet-3swo.14: every guard's aggregate entry point (checkModules(),
 * checkDoltLiteralModules(), checkFullDbFetchModules(), checkShellCommandPaths())
 * labels each scanned file by `path.basename(p)`, both in its `files` return
 * value and in every violation string it emits -- so a nested GUARDED_MODULES
 * entry (e.g. 'phases/plan.mjs', legal per guardedModulePath()'s path.join)
 * resolves and scans correctly but is always reported as just 'plan.mjs'.
 * Comparing a guard's `files` output against GUARDED_MODULES verbatim only
 * holds while every entry is a bare filename with no directory component.
 * Baseline tests must compare against THIS function's output instead of
 * GUARDED_MODULES directly.
 */
export function guardedModuleBasenames(extraPaths = []) {
    return guardedModulePaths(extraPaths).map((p) => path.basename(p));
}

/**
 * The guarded-module list as the dolt-literal guard must see it: the shared
 * list with DOLT_LITERAL_EXEMPT basenames filtered out. Takes the same
 * `extraPaths` as guardedModulePaths so the exemption applies to caller-
 * supplied paths too -- a fixture literally named dolt-sync.mjs is exempt,
 * while byte-identical content under any other name is not.
 */
export function doltLiteralModulePaths(extraPaths = []) {
    return guardedModulePaths(extraPaths).filter((p) => !DOLT_LITERAL_EXEMPT.includes(path.basename(p)));
}

/**
 * The guarded-module list as the unbracketed-push guard must see it: the
 * shared list with UNBRACKETED_PUSH_EXEMPT basenames filtered out. Same
 * `extraPaths` contract as guardedModulePaths/doltLiteralModulePaths.
 */
export function unbracketedPushModulePaths(extraPaths = []) {
    return guardedModulePaths(extraPaths).filter((p) => !UNBRACKETED_PUSH_EXEMPT.includes(path.basename(p)));
}

/**
 * The guarded-module list as the explicit-id create guard must see it: the
 * shared list with EXPLICIT_ID_CREATE_EXEMPT basenames filtered out. Same
 * `extraPaths` contract as guardedModulePaths/doltLiteralModulePaths/
 * unbracketedPushModulePaths.
 */
export function explicitIdCreateModulePaths(extraPaths = []) {
    return guardedModulePaths(extraPaths).filter((p) => !EXPLICIT_ID_CREATE_EXEMPT.includes(path.basename(p)));
}
