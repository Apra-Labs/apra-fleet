# CLI Reference

## INTERNAL USE ONLY -- Unsupported for Direct Invocation

WARNING: The `cli.mjs` entry point below is an **internal implementation
detail** used exclusively by the Fleet supervisor process to orchestrate
agent workflows. It is **NOT** a supported user-facing interface and direct
manual invocation is unsupported.

**Hazard:** Running `cli.mjs` directly bypasses the reservation ledger, which
tracks which members are currently executing work and prevents concurrent
conflicting workflows. Manual CLI invocation can cause race conditions, task
corruption, and silent failures across the fleet.

**Supported interfaces:** Use the **service HTTP API** and **web dashboard**
instead (see docs/overview.md and parent README.md). The service API manages
reservations correctly and is the only supported way for users to launch
sprints.

Entry point: `packages/apra-fleet-se/bin/cli.mjs` (this package declares it as
the `fleet-sprint` bin; also runnable directly with `node bin/cli.mjs`, and
reachable through the root package's `apra-fleet workflow fleet-sprint`
launcher).

```
Usage: fleet-sprint [options]
```

There are no subcommands and no positional arguments -- every input is a
flag.

Flags are parsed with Node's built-in `node:util parseArgs` in `strict: true`
mode (see `buildOptionsSpec()`/`parseCliArgs()` in `bin/cli.mjs`): an
unrecognized or misspelled flag (e.g. `--max-cycle`) fails immediately with a
clear error instead of being silently ignored. Positional arguments are not
allowed.

## Flags

| Flag | Short | Required | Type | Default | Description |
|---|---|---|---|---|---|
| `--issue <ids>` | `-i` | yes | comma-separated string | -- | Target beads issue id(s) that scope the sprint (e.g. `epic-1,epic-2`). Split on commas, trimmed, and forwarded to the runner as `target_issues`. Scope is the full descendant subtree of every id, resolved in memory by `bdListScoped()` -- see `docs/fleet-sprint-cli-contract.md`. |
| `--members <ids>` | `-m` | yes | comma-separated string | -- | Fleet member id(s)/name(s) available to the sprint. Members are the pool doers/reviewer round-robin across (see `docs/architecture.md` "Role -> member resolution"). |
| `--branch <name>` | `-b` | yes | string | -- | Sprint branch to develop on. Created from `--base` if it does not already exist. Must differ from `--base` (prefixes `refs/heads/`/`origin/` are ignored when comparing). |
| `--base <name>` | `-B` | yes | string | -- | Base branch the sprint branch is created from, and the branch the eventual PR targets. |
| `--goal <goal>` | `-g` | no | string | `P1/P2` | Priority-tier goal constraint. Must match `P1`, `P1/P2`, or `P1/P2/P3` (pattern `^P[1-3](/P[1-3]){0,2}$`). Determines the exit condition -- see `docs/architecture.md`. |
| `--max-cycles <n>` | `-c` | no | positive integer | `5` | Hard ceiling on plan/develop/review cycles. |
| `--allow-missing-members` | | no | boolean flag | off | Without this flag, ANY `--members` entry not registered with the fleet aborts the sprint before it starts. With it, missing members are dropped with a warning and the sprint proceeds with whatever members remain (at least one valid member is still required). A missing member is also taken out of `--role-map`; a role that loses its last member goes to the default members, with a warning, except `backlog`, `deployer`, `integ-test-runner` and `regression-test-runner`: there the sprint stops. |
| `--requirements-file <path>` | | no | string | -- | Path to a file whose content is read once, up front, and threaded verbatim into every Plan-phase planner prompt this sprint, every plan-reviewer prompt (which checks the plan covers it) and the final review prompt (which reports each requirement as met, deferred or not covered). A missing/unreadable file only logs a warning; the sprint continues without it. |
| `--role-map <json\|@file>` | | no | JSON object or `@path/to/file.json` | -- | Maps role name -> array of member names, e.g. `'{"doer":["m1","m2"]}'`. Overrides the default member-pool resolution for that role (see `docs/architecture.md`). Also accepts the application-level pseudo-role key `backlog` (which member issues the sprint's own `bd`/`git` commands). `orchestrator` is a deprecated alias of `backlog`: accepted in 0.4.4 (with a deprecation warning in the run log) and removed in v0.5; giving both keys with different values is an arg-contract error. Keys are normalized (trimmed + lowercased) on load; two keys that normalize to the same value are rejected as ambiguous. |
| `--viewer-port <port>` | | no | integer 1-65535 | `8080` | Port for the local dashboard viewer HTTP server. |
| `--budget <usd>` | | no | non-negative finite number | unset (unlimited) | USD ceiling for this run's total *estimated* spend. When set, `agent()` dispatches abort the run with a budget-exceeded error once tracked spend reaches the ceiling. Omitted means unlimited -- identical to not having this flag at all. See the budget-tracking caveats in `docs/architecture.md`. |
| `--dispatch-timeout-s <s>` | | no | integer >= 60 | `9000` (applied by the runner) | Per-dispatch time budget in seconds: the hard elapsed-time ceiling on every agent dispatch. The inactivity (stall) timeout is this value capped at 1800 s (`resolveDispatchInactivityTimeoutS` in `runner.js`). The integ-test dispatch ceiling is 2x this value and the regression-test ceiling is 3x. Omitting the flag leaves it unset at the CLI; `runner.js` then applies its own `9000` default. |
| `--usage-limit-max-wait-s <s>` | | no | integer >= 60 | runner default (`USAGE_LIMIT_BUDGET_DEFAULTS.USAGE_LIMIT_MAX_WAIT_S`) | Total wall-clock seconds a single dispatch may stay paused across all usage-limit reprobes before the controller gives up with a typed `UsageLimitWaitExhaustedError` (routed through `finalizeAbort()`/an `[ABORTED]` PR). Omitting the flag leaves it unset at the CLI; the runner uses `role-policies.mjs`'s default. See `docs/architecture.md` "A provider usage/rate limit pauses the run". |
| `--usage-limit-max-reprobes <n>` | | no | integer >= 1 | runner default (`USAGE_LIMIT_BUDGET_DEFAULTS.USAGE_LIMIT_MAX_REPROBES`) | Maximum usage-limit reprobe attempts before the controller gives up, independent of elapsed wait. Omitting the flag leaves it unset at the CLI; the runner uses `role-policies.mjs`'s default. |
| `--skip-regression` | | no | boolean flag | off | Skips the once-per-sprint regression pass. Logged, and stated in the sprint analysis and the PR body ("skipped by launch option"). Integration tests still run. The supervisor sets it from `phases: { regression: "skip" }`. |
| `--tier-policy <preset>` | | no | `balanced`, `economy` or `quality` | `balanced` | Model tier policy preset. Invalid values fail the launch. The supervisor sets it from `tierPolicy` in the launch body. |
| `--tier-overrides <json>` | | no | JSON object: fixed-role keys (`planner`, `re-planner`, `plan-reviewer`, `reviewer-round`, `final-review`, `deployer`, `integ-test-runner`, `regression-test-runner`, `harvester`, `streakAssignment`), `doerDefault` and `doerCeiling` take `cheap`/`standard`/`premium`; `premiumCapPct` takes an integer 0..100 or null; `tierFallback` takes `up`/`down`/`fail` (default `up`: a tier no member of a role serves -- per its `model_tiers` -- runs at the nearest higher served tier; `down` the nearest lower; `fail` refuses: fixed-role tiers at launch, doer tiers after planning when an open task bead needs one) | none | Overrides applied on top of the preset (see docs/fleet-sprint-tier-policy.md). The supervisor sets it from `tierOverrides`. The premium cap allows ceil(premiumCapPct x counted task beads / 100) premium task beads; over it, the engine runs up to two scoped re-plans per sprint, then raises an operator decision before Develop (`fleet-sprint/tier-cap.mjs`). |
| `--kb <value>` | | no | `on` or `off` | `on` | The KB switch for this sprint. `off` skips the KNOWLEDGE BANK block, priming, KB reads and writes and bible commits, and strips the KB fields from the role output schemas sent in prompts; one launch log line says so. Any other value fails the launch. The supervisor sets it from `kb` in the launch body. |
| `--kb-demotion-loop <value>` | | no | `on` or `off` | `on` | The KB correction switch. `off` offers the final reviewer no demotion candidates and the harvester no entries to correct, and records no withdrawal; logged. Any other value fails the launch. The supervisor sets it from `kbDemotionLoop` in the launch body. |
| `--sprint-name <name>` | | no | string, printable ASCII without `{`/`}`, not starting with `-`, at most 80 characters after trimming | -- | Human-readable sprint name. Shown in the live/history viewer's run title and used in the PR title as `fleet-sprint [VERDICT]: <name> (<branch>)` (without it the title stays `fleet-sprint [VERDICT]: <branch>`). A blank value means no name; an over-long, non-printable, brace-bearing or dash-led value fails the launch. The supervisor sets it from `name` in the launch body (generating a default from the root beads' titles when the body has none). |
| `--sync` | | no | boolean flag | off | Selects `synced` topology mode (orchestrator-bracketed git + Dolt sync brackets) instead of the default shared-workspace/`legacy` mode. See `docs/architecture.md` "Multi-member topology". |
| `--service-url <url>` | | no | string | -- | Base HTTP URL of the supervisor that launched this sprint. Forwarded as `serviceUrl`, which switches the dolt-push mutex and the child-id allocator over to their HTTP clients. Set by the supervisor's spawner; not normally passed by hand. |
| `--run-id <id>` | | no | string | `--branch`'s value | Identifier used for this run's state/viewer keying. Defaults to the branch name when omitted. |
| `--expect-beads <json>` | | no | JSON string | -- | Beads identity (`{"beadsDir","prefix","syncRemote","repoRemote"}`) every member must resolve to. Set by the supervisor's spawner; falls back to env `FLEET_SPRINT_EXPECT_BEADS` when omitted, and to the backlog member's own `bd where` when neither is set. A mismatched member, or one that cannot run `bd` at all, aborts the sprint before any `bd` mutation; any other unprobeable member/field is a logged warning (with the fix) and is not compared. |
| `--help` | `-h` | no | boolean flag | -- | Prints usage text and exits 0. |

All four of `--issue`, `--members`, `--branch`, `--base` are required; if any
is missing the CLI prints `Error: Missing required flags: ...` (listing every
missing one) and exits 1.

No flag is declared repeatable, so passing one twice keeps only the last
value; use the comma-separated form for `--issue`/`--members` instead.

### Runner arguments with no CLI flag

`runner.js`'s `validateArgs()` allow-list (`KNOWN_ARG_KEYS`) recognizes
several keys `bin/cli.mjs` never sets, so they stay at their defaults for
every CLI-launched sprint: the legacy singular `target_issue`, `assignee`,
`doer_worklist_mode`, `resume_model_switch`, `worklist_effort_budget`,
`azdevops_pat_secret_name`, and the engine-injected `callTool`. See
`docs/fleet-sprint-cli-contract.md` for that contract, and its "Dormant
argument audit" section specifically for the productize-or-prune decision on
`assignee`, `doer_worklist_mode` and `resume_model_switch` (apra-fleet-3swo.7.13).

### Environment variables

- `FLEET_SPRINT_FAILURE_GRACE_MS` (default `300000`, i.e. 5 minutes; not used for a sprint that was stopped) -- how
  long the CLI keeps the dashboard alive after a failed sprint so the run can
  still be inspected. `0` skips the wait entirely.
- `APRA_FLEET_TRANSPORT`, `APRA_FLEET_SERVER_CMD`, `APRA_FLEET_SERVER_BIN`,
  `APRA_FLEET_DATA_DIR` -- fleet-server connection resolution, see below.
- `APRA_FLEET_SE_SCHEMAS_DIR` -- role-schema directory override, see
  "Role schema resolution" below.
- `FLEET_SPRINT_EXPECT_BEADS` -- env fallback for `--expect-beads`.

Before any `bd` mutation, the CLI prints a `Beads:` banner naming the expected
identity, then logs `beads ok: <member> ...` per member as each one's probe
passes. Severity: a MISMATCH (a field that resolved on both sides and
differs) raises `BeadsIdentityError` and aborts, and so does `bd` itself
being missing on a member (not installed / not on PATH, reason
`MISSING_TOOL`); any other probe that fails or resolves nothing is a `[beads-identity] WARNING: ...` line naming the member,
the field, the probe, the error and the fix -- that field is simply not
compared and the sprint proceeds. The banner's own pre-flight probe of the
backlog member prints `Warning: ...` (with the fix) on failure instead of
exiting.

### Exit codes

- `0` -- `--help`, or a sprint that finished successfully.
- `1` -- any precondition or validation failure (missing required flags,
  malformed issue id/branch/role-map, out-of-range `--max-cycles`/
  `--viewer-port`/`--dispatch-timeout-s`/`--usage-limit-max-wait-s`/
  `--usage-limit-max-reprobes`/`--budget`, unreachable fleet
  server, member validation failure, missing target issue, topology
  mismatch, viewer `listen` failure), and any sprint failure.
- `130` -- SIGINT received while a sprint was in flight.

## Validation performed before any dispatch

In order, `main()` in `bin/cli.mjs` performs:

1. **Required-flag check** -- see above.
2. **Issue id / branch name shape validation** -- every `--issue` id is
   checked against `validateIssueId` and both `--branch`/`--base` against
   `validateBranchName`, and the pair against `validateBranchPair` (branch
   must differ from base) (all imported from `fleet-sprint/runner.js`, the same
   validators the runner itself re-applies -- single source of truth, and
   defense-in-depth if the runner is ever invoked directly, bypassing the
   CLI). Issue ids must match `^[A-Za-z0-9._-]+$`; branch names must match
   `^[A-Za-z0-9._/-]+$`. This exists specifically to keep a malicious/malformed
   id or branch name from ever reaching a shell command interpolation.
3. **`--role-map` parsing** -- via `resolveRoleMap()`; JSON-parse failure or
   a non-object/array shape is a fatal error.
4. **`--max-cycles` range check** -- must parse as a positive integer.
5. **`--viewer-port` range check** -- must parse as an integer in `[1,
   65535]`.
6. **`--budget` range check** -- if present, must be a non-negative finite
   number.
7. **Fleet transport startup** -- the CLI calls
   `resolveFleetServerConnection()` and **requires** it to resolve to
   `mode: 'http'`, then attaches to that existing fleet singleton over
   `StreamableHttpTransport` *before* any further precondition check, so
   every subsequent check runs against a live connection. It never
   self-spawns a stdio MCP server: as the supervisor's execution vehicle it
   runs one child per concurrent sprint, and each spawning its own private
   fleet-server would defeat sharing one connection. Anything other than a
   healthy HTTP singleton is a hard failure -- `FleetServerUnreachableError`
   (`code: 'FLEET_SERVER_UNREACHABLE'`) printed as `Error: ...`, exit 1.
8. **Member existence check** -- calls the fleet's `list_members` tool and
   validates every `--members` entry is registered (`resolveMemberValidation()`).
   Any missing member aborts the sprint unless `--allow-missing-members` was
   passed (in which case missing members are dropped, from `--role-map` too,
   with a warning). If
   *no* valid members remain, the sprint aborts regardless.
9. **Target-issue existence check** -- runs `bd show <id>` for every
   `--issue` id, on the **backlog member** specifically (not the local
   machine -- see `checkIssuesExistOnMember()`). The backlog member is
   `roleMap.backlog[0]` if configured; otherwise `selectBacklogMember()`
   (`fleet-sprint/backlog-role.mjs`) picks the first `--members` entry not
   named in any `--role-map` role (the first member when there is no role
   map), else the first doer-mapped member, else the first member, and logs
   `backlog: <member> (auto-selected: <reason>)`.
10. **Multi-member alignment and topology check** -- in the default
    shared-workspace mode every member is first aligned to the sprint branch
    (fetch, WIP preserved in a named `fleet-sprint[<branch>]` stash, one
    `[Align]` line per member); only what cannot be reconciled (unreachable
    member, differing origin URLs, base missing on origin, fetch auth
    failure, diverged sprint branch) refuses the launch, before any member is
    moved. A git index lock that is still there after 10 s also refuses it;
    the message names the file to delete. `checkMemberTopology()` (see `docs/architecture.md` "Multi-member
    topology") then compares `git rev-parse HEAD` across the aligned members.
    Single-member sprints trivially pass.

Any failure at steps 7-10 stops the fleet transport and exits 1 with a
descriptive `Error:` message before the sprint (and therefore any agent
dispatch) begins.

## Resolving the fleet MCP server command

`resolveFleetServerCommand()` (apra-fleet-3ns.1) decides how to launch the
stdio MCP server the CLI talks to, layout-aware so it works whether this CLI
is running dev-mode from a monorepo checkout or bundled as
`dist/fleet-sprint.mjs` alongside the server's own `dist/index.js`
(apra-fleet-3ns.2). Resolution order:

1. `APRA_FLEET_SERVER_CMD` env var, if set -- split on spaces into
   `command`/`args` (must be non-empty after filtering). No existence check
   (this may be any command, not necessarily a literal file path).
2. `APRA_FLEET_SERVER_BIN` env var, if set -- run as
   `<value> run --transport stdio`. Resolved via `PATH`, also no existence
   check.
3. Bundled layout -- `<dirname>/index.js`, i.e. `dist/fleet-sprint.mjs`'s
   sibling `dist/index.js` (the root `@apralabs/apra-fleet` package's own
   entry point, same `dist/` directory). Used if it exists on disk.
4. Dev-monorepo layout -- `node <repoRoot>/dist/index.js run --transport
   stdio`, where `repoRoot` is resolved as three directories up from
   `bin/cli.mjs` (i.e. `packages/apra-fleet-se/bin/../../../`). Used if it
   exists on disk.

Candidates 3 and 4 are literal paths this function constructs itself, so
each is checked with `fs.existsSync` before use. If neither exists, the CLI
fails loud with an actionable error naming both env overrides and both
attempted paths, instead of deferring to `StdioTransport.start()`'s opaque
spawn failure.

### The installed-binary case: `APRA_FLEET_TRANSPORT` and HTTP-singleton attach

The four-tier resolution above is `resolveFleetServerCommand()`'s
stdio-only view. It is now one branch of a larger, shared resolution order
(`@apralabs/apra-fleet-client`'s `server-resolution` subpath export,
`resolveFleetServerConnection()`) that both this CLI and the
`apra-fleet workflow <name>` launcher (`src/cli/workflow.ts`, see
`docs/authoring-workflows.md` and `docs/adr-workflow-server-resolution.md`)
call:

1. **`APRA_FLEET_TRANSPORT`** (`http` | `stdio`; unset means HTTP-first) --
   forces the mode. `stdio` goes straight to tier 3 below; an explicit
   `http` requires a healthy HTTP singleton or throws (no silent stdio
   fallback). Unset probes for the singleton first and only then falls back
   to tier 3. Any other value throws. `APRA_FLEET_SERVER_CMD`/
   `APRA_FLEET_SERVER_BIN` remain stdio-only escape hatches: setting either
   (with `APRA_FLEET_TRANSPORT` unset or not `http`) is treated as an
   explicit stdio request. Note that `bin/cli.mjs` itself rejects any
   resolution that is not `mode: 'http'`, so in practice only the HTTP
   singleton path works for a sprint launch.
2. **HTTP singleton probe (default path)** -- `checkRunningInstance()`
   (`src/services/singleton.ts`) checks `~/.apra-fleet/data/server.json`
   for a live pid + a passing `/health` GET; on success, attach via
   `StreamableHttpTransport` and spawn nothing.
3. **Start the shared HTTP server** -- when the singleton is verifiably
   gone: run `apra-fleet start`, wait for `/health`, attach over HTTP
   (stdio only via the explicit `stdio`/CMD/BIN path).

See `docs/adr-workflow-server-resolution.md` for the full rationale; this
is binding on any future change to `resolveFleetServerCommand()`.

The fleet-sprint runner script (`fleet-sprint/runner.js`, loaded at runtime via
`engine.executeFile()` -- read from disk and fed to the workflow engine, not
imported/bundlable) is resolved the same layout-aware way by
`resolveRunnerScriptPath()`: a bundled `dist/fleet-sprint.mjs` ships it as the
sibling asset `dist/fleet-sprint-runner.mjs`; a dev monorepo checkout resolves
`../fleet-sprint/runner.js` relative to `bin/cli.mjs`.

### Role schema resolution (contracts.mjs)

Separately, `contracts.mjs`'s `resolveSchemasDir()` resolves where the sprint
roles' verdict/input JSON schemas are loaded from, independent of the
server-command resolution above. It has three inputs:

1. `APRA_FLEET_SE_SCHEMAS_DIR` env override, if set -- used as-is, with no
   existence or freshness check and no further fallback. In the installed SEA
   binary's `apra-fleet workflow <name>` launcher, this is the operative tier:
   the launcher sets it to `~/.apra-fleet/schemas` whenever it is unset (see
   `docs/authoring-workflows.md` Section 4/7), so `contracts.mjs` itself
   requires no code change for the installed-binary case. Tests use it to pin
   the loader at a known directory.
2. `DIST_BUNDLED_SCHEMAS_DIR` -- `<repoRoot>/dist/agents/schemas`, populated
   by the root package's `scripts/dist-pm.mjs` at `prepublishOnly` (a
   `cpSync` of `packages/apra-fleet-se/apra-pm/agents` into `dist/agents`,
   schemas subdirectory included).
3. `PACKAGE_LOCAL_SCHEMAS_DIR` -- `packages/apra-fleet-se/apra-pm/agents/schemas`,
   the apra-pm package in this monorepo.

Tiers 2 and 3 are NOT a strict "dist always wins" order: if only one of the
two exists, that one resolves. If BOTH exist, `resolveSchemasDir()` picks the
NEWER one -- freshness is the maximum mtime over the `.json` files each
directory contains, found by a recursive walk (not the directory's own mtime,
which does not move on an in-place edit to an existing schema file). A tie
resolves to `dist`. Whichever directory resolves, a `console.warn` still
fires if that directory exists but is missing an individual role's schema
file (see `warnIfVendorFileUnexpectedlyMissing` in `docs/role-contracts.md`).

If none of the three resolve, every role falls back to a hand-written literal
schema shipped inside `contracts.mjs` itself (a deliberate, permanent
last-resort safety net, not a temporary state) -- see `docs/role-contracts.md`.

## Dashboard viewer

Once preconditions pass, the CLI starts a local HTTP dashboard
(`createDashboardViewer` from `@apralabs/apra-fleet-workflow/viewer`) on
`--viewer-port`, extended with this package's `beadsExtension` (a live beads
task-tree panel -- see `docs/architecture.md` "The viewer") and
`kbCodeIntelExtension` (the "Knowledge & Code Intel" tab: per-member and
per-dispatch `kb_*`/`code_*` call counts from `session_stats` snapshots, with
an unreadable count shown as "unknown", never 0). A `server.listen()`
failure (most commonly `EADDRINUSE`, i.e. the port is already in use) is
caught and reported as a clean, actionable error (`try --viewer-port <other
port>`) instead of an unhandled crash.

## Running the sprint

After the dashboard starts, the CLI builds the validated runner args
(`buildRunnerArgs()`) and calls
`engine.executeFile('../fleet-sprint/runner.js', args)`. On completion it
prints `Sprint finished: <result>`; on failure it prints `Sprint failed:
<err>` and sets a non-zero exit code. In both cases the dashboard server and
fleet transport are closed in a `finally` block before the process exits.

Note: the CLI does not currently expose flags for the workflow engine's
journal/replay feature (`--journal`/`--resume-journal`) -- that mechanism
exists in `apra-fleet-workflow` and is available to any caller of
`engine.executeFile()`, but `bin/cli.mjs` does not wire flags for it today.
See `docs/architecture.md` "Journal and replay".
