# Sprint reliability gates and honest-failure contracts

Design record for a set of hardening changes whose common theme is: an operation
that did not happen must never be reported as having happened. Each item states the
invariant a future contributor must preserve.

## Sprint verdict gates

- **Failed deploy blocks PASS.** If the last cycle's deploy failed, the final
  verdict cannot be PASS, and the verdict and PR body name the failure. The gate is
  applied in the deploy verdict helper and again at the runner's satisfied-exit
  path, and it overrides a reviewer's final PASS. Known gap: a failed deploy.md
  probe currently clears the gate (tracked as backlog).
- **Reopen gate.** A reviewer's reopen of a below-goal bead is honoured only when
  the sprint actually worked on that bead. A red branch always yields a fix task,
  regardless of the reviewer's other output (`buildFailing` in the review schema).
- **Dispatch filter.** Ready beads below the goal priority are excluded from
  Develop dispatch unless they block in-goal work.

## Preflight

- A member that reads beads has beads set up before dispatch, or preflight fails.
- A member without `bd` (not installed or not on PATH) fails preflight before any
  dispatch, naming the member and the fix; it is never retried or "healed".
- A dispatch member's missing permission config is re-composed before dispatch.
- The VCS preflight states its outcome; the "no callTool" skip log applies only to
  the VCS credential fallback. The backlog beads sync refreshes credentials.
- Unpushed schema migrations are published at the preflight D-pull.

## Landed-push verification

A D-push (dolt) or G-push (git) is only "landed" once the remote ref is observed to
have moved (`confirmPushLanded` in dolt sync, `checkGitPushLanded` in member sync).
A timed-out, transport-failed, or unmoved push is reported failed, never logged as
landed. A no-op push (nothing to push) is a separate case and is not verified
against a live remote in tests.

## execute_command failure contract

On exec timeout or transport failure `execute_command` returns `isError` with
`exitCode: -1` and a typed `reason`, instead of prose that looks like output.
The client's `commandFailureOf` and workflow `command()` read this and fail the
call. Any change to this shape must be made in the server tool and
`apra-fleet-client` together.

## Dispatch failure classification and healing

- An expired-OAuth result is classified as an LLM auth failure, healed once, and
  fails loudly if the heal fails.
- Claude `permission_denials` are judged by the session's permission mode
  (`claudePermissionMode`: the member's `unattended` setting plus the model;
  `auto` on a model without auto support, e.g. Haiku, runs `acceptEdits`).
  fleet-sprint dispatches with `fail_on_permission_denial: true`; other callers
  get a success with `permissionWarning` on a complete reply (v0.4.3
  semantics). A max_turns / auth / server result keeps its own reason, with
  the denials attached.
  - auto/bypass mode: the refusal is the safety classifier or a deny rule.
    A complete reply is a success carrying the denials as `permissionWarning`
    (logged); an incomplete one fails `permission_denied` with
    `healable: false` when the caller passed `fail_on_permission_denial: true`
    (fleet-sprint does), and otherwise keeps its ordinary reason with the
    denials attached as `permissionDenied`. No grant is ever added for it.
  - acceptEdits mode: the dispatch fails `permission_denied` and fleet-sprint
    heals it progressively: grant the missing tool (only within the member's
    composed policy from `compose_permissions` dry_run), retry, repeat for the
    next tool. It stops when no progress is possible (refused again after its
    grant, outside policy, NEVER_AUTO_GRANT, no grant maps) or at 3 heals per
    member per sprint / 2 per dispatch. Grants are recorded in a per-member
    ledger folder so the next sprint keeps them. A plan-reviewer refusal is
    never counted as a plan rejection.

## Cost accounting

A Claude dispatch is charged the CLI's own `total_cost_usd` (list price, model-
and cache-TTL-correct). It is cumulative across `--resume`, so the server
records each session's last figure and charges the delta (`usage.cost_usd`).
The rate table (Anthropic list prices; cache writes at the 1-hour rate the CLI
uses) prices only results without a reported cost, e.g. agy or opencode.
Token-unit budgets count input+output only; dollar budgets carry the cache cost.

## SSH / SFTP

- Every SFTP operation has an inactivity timeout; channels left open by a refused
  subsystem request are closed.
- Every `execCommand` caller sets an explicit timeout (see the timeout table in the
  SSH docs). Installer and VCS exec run under `FLEET_PID` so they are killable;
  this shares a per-member stored-PID slot, which is a known widening.
- Re-accepting a changed host key (TOFU) is logged as a warning.

## Windows process limits

`boundChildEnv` (`src/os/child-env-bound.ts`) shrinks the environment handed to
bd/dolt/git children to fit the CreateProcess block cap, deduplicating and trimming
PATH and dropping non-protected variables. When the cap still cannot be met, the
error names the Windows spawn limit instead of suggesting credential problems.
Known gap: it drops every non-protected variable even when that cannot reach the cap.

## Supervisor launch

Sprint ids and log file stems are bounded (`MAX_SPRINT_ID_LENGTH` in the supervisor
API) so multi-issue launches stay under Windows MAX_PATH, and launch failures
surface their cause. Windows-service launcher/log paths for POSIX-style paths must
not resolve relative to the cwd.

## Orphaned-claim reclaim, verify-block exit, and session continuity

Design record for sprint-engine hardening around work that gets stranded mid-run.

- **In-run orphan reclaim.** A bead left `in_progress` by a doer whose dispatch
  died is reclaimed during the run, not only at preflight. The reclaim re-reads the
  bead fresh before writing, kills any still-live process on the claiming member
  first, then re-lanes the bead with a status-guarded write (`--if-status
  in_progress`) so a concurrent legitimate transition wins. Claims whose structured
  reason names another sprint are never touched. Each bead has a reclaim cap; a bead
  that hits it is surfaced in the final notes rather than retried forever.
- **Verify-block deadlock exit.** When every remaining ready bead is routed to
  verification and verification cannot run (no deploy configured, no playbook, or a
  failed deploy), the sprint stops with a FAIL verdict instead of cycling idle:
  a pre-sprint stop, a mid-run exit, and a verdict gate. Trade-off to know: the
  mid-run exit shares the "integration can run this cycle" condition with the deploy
  step, so a single transient deploy failure in that state ends the sprint without
  a redeploy retry, bypassing the deploy retry cycle budget. Tracked as a follow-up.
  Blocked-bead detection (`findVerifyBlockedBeads`) counts the union of a bead's own
  `blocks` edges and those of every ancestor, found by walking `.parent` up the full
  chain (cycle-guarded), because a feature-to-feature edge declared on a parent holds
  its children back too. The dep-remove hint names the bead that actually carries the
  edge. Every call site, pre-sprint and mid-run, must pass the full bead snapshot plus
  an authoritative set of closed ids; a stub list of closed ids hides inherited edges.
  Planners therefore point cross-feature dependencies at the producing task, and the
  plan-reviewer flags a `blocks` edge onto a bead that has children.
- **Live-evidence leaves.** A childless bead labelled `needs-live-evidence` is a
  verify target in `classifyVerifySet` once it has no unmet prerequisite, and is never
  handed to a doer. A doer that finds a bead is deployed-product proof, not code, sets
  the label through its `liveEvidenceIds` report field instead of a BLOCKED set-aside;
  the engine honours only ids that are streak-assigned, open and in scope, so a doer
  cannot label arbitrary beads. When the run has no integ playbook or no deploy
  runbook, the leaf is carried over as `needs-external-evidence` with a typed reason
  and the verdict is FAIL, not a stall. A parent still stays verify-ineligible while
  any unrelated child is open; that rule is unchanged.
- **Verify close of a reviewer-reopened bead needs new work.** When Review or
  Re-Review reopens a bead, the engine records the commit the reviewer judged (the
  reviewer member's HEAD right after that review) and the reviewer's finding. After
  an Integration Test dispatch closes such a bead again, the close stands only if a
  commit after that sha (on the integ runner's checkout, the build just verified)
  touches an implicated path. Implicated paths are every path except the
  engine-owned metadata prefixes `.fleet/` (KB bible) and `.beads/` (beads export),
  so a KB bible commit alone is not new work. The two other rules considered were
  rejected: files named in the reopen reason depend on reviewer wording, and files
  changed by the bead's own subtree would refuse a fix that lands in a shared helper.
  A refused close is reopened with a note naming the reopen sha and the finding, and
  counts as a verify gap (same counter and limit as a filed gap bug). At the limit
  the bead becomes a NEEDS-DECISION when the run has a decision channel; without
  one it is carried over as `reopened-unchanged`, which forces the verdict FAIL and
  names the finding. When the reopen sha or the commit log cannot be read, the close
  stands with a WARN and an entry in the Final Review evidence. Final Review's own
  reopens are not recorded: no Integration Test runs after it. Code:
  `fleet-sprint/verify-reopen-guard.mjs`, `applyReopenedVerifyCloseGuard` in
  `fleet-sprint/phases/integ-test.mjs`.
- **Refusal resume on every role.** Every dispatched role row sets
  `retry.unmappableRefusalResume`; the resume happens at most once and only for a
  refused dispatch that reported a session id and whose row has a resume secondary.
  The tool-less streak-assignment pass has the flag but no same-session resume
  secondary, so a refusal there degrades to the fallback assignment (one bead per
  streak) instead of ending the run. See architecture.md for the permission-refusal flow.
- **Open-children hold is reported.** A parent stays verify-ineligible while any
  child is open (deliberate). `classifyVerifySet` returns those entries with the
  holding children (`heldBy`), and the Route log and Final Review notes name them so
  a held parent is never silent.
- **Review scope.** The reviewer's scope is the union of beads the engine verified
  as closed, minus beads whose publish was blocked or whose post-dispatch sync
  failed. A failed streak that still closed beads is therefore reviewed.
- **Session id on every failure outcome.** `execute_prompt` returns and records the
  session id of the latest attempt for every dispatch it launched, including one
  killed at `max_total_s`, stalled, stopped or cancelled. It returns none when nothing
  was launched, the agent never started, or a provider that creates its own id had
  not reported it. Same-session resume uses that
  explicit id, never an implicit "resume latest" flag; with no id, or when the
  session is gone (`session_not_found`), the engine falls back to a fresh session
  with the full prompt.
- **Salvage before reset.** Before a retry hard-resets a member workspace, member
  sync pins unpushed commits and tracked working-tree changes on a local
  `fleet-salvage/` ref. If the pin fails the reset is refused (fail closed).
- **Retry resumes from the salvage.** On a doer retry, after that reset the engine
  re-applies the salvaged work on the fresh tip (`git merge --squash --ff <ref>`)
  as staged, uncommitted changes and appends a note to the retry prompt saying so.
  The ref is kept as a backup and never deleted; a second failure salvages to a
  new ref. If the restore conflicts, the checkout is reset back to the clean tip
  (never left mid-merge), the conflict is logged, and the retry prompt instead
  tells the agent to restore the ref itself.
- **Harvester analysis excludes cost.** The sprint-analysis artifact carries no
  cost block; cost lives only in the PR body.
- **Harvester analysis is never committed.** The harvester writes
  `docs/sprint-analysis-<slug>.md` to its working tree only. Before dispatching
  it, the engine adds `docs/sprint-analysis-*.md` to that clone's
  `.git/info/exclude` (idempotent, local, per member OS/shell), so the file is
  never dirty, never auto-stashed and never swept into `git add -A`. If that
  step fails the harvester is not dispatched, and the log says so.
- **newTask titles.** Leading dashes are stripped from reviewer-proposed task titles
  (they parse as CLI flags); the original title is preserved in the description.
- **deploy.md command discipline.** deploy.md steps contain no `$(...)` substitution
  or shell loops, since headless CLIs refuse them; such logic lives in
  `scripts/deploy-install.mjs`, and a test scans deploy.md for the forbidden
  constructs.

## PR skipped: success-with-warnings

When a sprint passes its final review but its pull request is skipped, the engine does not report plain success and
does not fail. The run ends as success-with-warnings: the engine still exits 0,
and the terminal state carries a result status and warnings list. The
supervisor surfaces both from the terminal state and keeps them in the FINISHED
history entry after the member reservations are released, so a later reader
still sees that the PR is missing and why. The reasons are
`auth-failure`, `pr-response-unmapped` (the provider's answer names no pull
request) and `create-failed` (without a GitHub App, any other failure of the
call made with the member's own credential; when only the answer was lost, the
pull request may exist). Consumers must treat a warnings list
on a successful run as work still owed (open the PR by hand), not as noise.

## Child-id allocator data directory

The supervisor's child-id allocator honours `FLEET_SE_DATA_DIR`, so supervisors
with separate data dirs never share allocator state. When the variable is set,
the allocator seeds only its high-water marks from the legacy single-file
location, once, so ids never regress across an upgrade, and warns once if a
legacy supervisor may still be live and writing to the old file.

## Dispatch max_turns is clamped to the execute_prompt schema

Every role dispatch and every resume passes its resolved `max_turns` through a
clamp to the client's exported `EXECUTE_PROMPT_MAX_TURNS`, which is pinned by
test to the `execute_prompt` tool schema maximum. A configured or derived value
above the cap is reduced rather than sent, so the tool never rejects a dispatch
on schema validation. Resume labels in logs and notes are derived from the
value actually sent (the secondary max-turns setting per role), never from the
unclamped configuration.

## Plan rejection after closed work, and scope validation

- A plan the plan-reviewer rejects normally aborts the run. If this run already
  closed work, the rejection instead becomes a carry-over: the run proceeds to
  Finalization with a FAIL verdict whose notes name each contested bead and its
  finding. With nothing closed it still throws. A plan-review dispatch failure
  (as opposed to a rejection) always propagates.
- Scope roots are validated twice. The supervisor refuses a launch root absent
  from its backlog snapshot with a 400 on field `issue` and a near-match
  suggestion, without extra `bd` calls. The engine's TARGET_NOT_VISIBLE check
  at Sprint Setup runs unconditionally against the `bd list --all` snapshot.
- Verify gap-bug accounting runs after the Cycle Evaluation backlog pull, so it
  sees fresh state. A lookup miss is a WARN plus an integration-failure entry,
  never silent.
- Held knowledge-base writes are listed once (one WARN line per write, latched)
  from the main `finally` and the fatal handler, so every exit path reports them.

## PR description sizing and overflow comments

The final verdict may carry an optional `merge_assessment`; it renders first in
the PR body. The schema is lenient: a partial or malformed assessment keeps its
valid fields, is flagged `merge_assessment_incomplete`, and the PR body renders
the valid fields plus an "assessment incomplete" note instead of rejecting the
verdict. Body assembly uses one shared section-budget fitter that trims
sections to the provider text limit but never cuts the run-history block (the
marker other tooling parses). Per-provider limits: GitHub 60000 characters,
Azure DevOps and Bitbucket 3500 (the Bitbucket figure is conservative and has
not been probed against the real service).

Reviewer notes that do not fit are posted as engine-marked overflow PR
comments, upserted on relaunch (update changed, skip unchanged, delete or stub
the no-longer-needed). Invariants and limits:

- Request bodies for every VCS call are sent from a staged member-side file via
  `curl --data-binary @path`, never inline, and the file is always deleted
  (this also keeps large bodies off the command line on Windows members).
- A failed comment post is a WARNING; the PR description is then rewritten to
  point at the run log, so nothing is silently lost.
- Comment listing pages through results: GitHub until a short page, Bitbucket
  by following `next` (accepted only under this PR's own comments endpoint),
  both bounded at 20 pages. Azure DevOps threads take no paging parameters and
  are not paginated. At most 20 overflow comments are posted; beyond that the
  text stays in the run log only. A partial post failure rewrites the PR
  description with a pointer naming "N of M" posted.
- A VERIFY carry-over below the sprint goal priority is named in the verdict
  but does not force FAIL; only at/above-goal carry-overs do.
