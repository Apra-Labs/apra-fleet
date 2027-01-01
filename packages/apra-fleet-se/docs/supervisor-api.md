# fleet-sprint Supervisor HTTP API -- Operational Semantics

This is the companion to `packages/apra-fleet-se/docs/supervisor-openapi.yaml`
(exact method/path/schema/status-code contract). This document covers what
OpenAPI cannot capture precisely: ordering of checks, what a field actually
means operationally, and cross-endpoint relationships. For the deeper
architecture (reservation ledger design, watchdog classifier, multi-member
topology, journal/replay) see `docs/architecture.md`; this file only adds the
wire-level detail architecture.md deliberately leaves loose.

Source files: `src/supervisor/api.mjs`, `server.mjs`, `dashboard.mjs`,
`backlog.mjs`, `history.mjs`, `ledger.mjs`, `fleet-members.mjs`,
`dolt-mutex.mjs`, `id-allocator.mjs`, `cloud-orders.mjs`, `proxy.mjs`, `reconcile.mjs`,
`history-view.mjs`, `log-view.mjs`, `self-log.mjs`, wired together in
`bin/serve.mjs`.

## Mutating requests: JSON content type and same origin (or token)

Every non-GET/HEAD/OPTIONS supervisor route -- `POST /api/sprints`,
`/api/sprints/:id/decisions/:decisionId`, `/api/sprints/:id/stop`,
`/api/shutdown`, `/api/reservations/:sprintId/force-release`, the
`/api/dolt-push-mutex/*`, `/api/child-id-allocator/*`, `/api/cloud-orders/*` and
`/api/cloud-runs/*` routes, and the
`/sprints/:id/live/{stop,pause,resume,save_logs}` and
`/sprints/:id/live/extensions/:extId/actions/:actionId` proxy actions -- is
checked by the single dispatcher in `server.mjs` (helper:
`packages/apra-fleet-workflow/src/viewer/request-guard.mjs`) BEFORE any
handler runs. A request is admitted only when:

1. its `Content-Type` is `application/json` (parameters such as
   `; charset=utf-8` are fine). Anything else -- an HTML form's
   `application/x-www-form-urlencoded` or `multipart/form-data`, `text/plain`,
   or no content type at all -- is `415` with a JSON `error`, even with an
   empty body (send `-H "Content-Type: application/json"` with curl);
2. it is same-origin: no `Origin` header (curl, the sprint child's HTTP
   clients, server-side callers), or an `Origin` whose host:port equals the
   request's `Host`. A different `Origin` (including `null`), or a
   `Sec-Fetch-Site` of `cross-site` or `same-site`, is `403` -- UNLESS the
   request carries a valid token.

Token: set `FLEET_SUPERVISOR_TOKEN` in the supervisor's environment (or pass
`apiToken` to `createSupervisor()`), then send `Authorization: Bearer <token>`
or `X-Fleet-Token: <token>`. A matching token admits a cross-origin JSON
request; a presented token that does not match is always `403`, whatever the
origin. With no token configured, only same-origin requests pass. The
dashboard's own buttons and forms send JSON from the supervisor's own origin,
so they need no token.

Host header (DNS-rebinding defence, EVERY request, GET included): checked
before anything else. An attacker page whose name is re-resolved to
127.0.0.1 controls both `Origin` and `Host`, so the origin comparison above
would admit it. The supervisor therefore answers only a `Host` whose name is a
loopback name (`localhost`, `127.0.0.1`, `[::1]`), any IP literal (a page
served from an IP literal cannot rebind), its own `--host` (unless a wildcard
such as `0.0.0.0`), or a name listed with `--allowed-host <name>` (repeatable
or comma-separated) / `FLEET_SUPERVISOR_ALLOWED_HOSTS`. Any other name is
`403` with a JSON `error`, whatever the method, origin or token. The port in
`Host` is not compared (a port-forward or reverse proxy may change it; a
rebinding attacker cannot choose the name). Off-box binds reached by a DNS
name must list that name; reaching them by IP needs no configuration.

The per-sprint child viewer (the `--viewer-port` server the live proxy
forwards to) applies the same guard (no token mechanism; same Host check on every request,
extra names via `createDashboardViewer({ allowedHosts })`) to its own POST routes
(`/stop`, `/pause`, `/resume`, `/save_logs`, `/extensions/:id/actions/:id`),
since it is reachable directly on loopback and is the endpoint the decision
answer ultimately reaches. The live proxy strips the browser's `Origin`,
`Referer`, `Sec-Fetch-*` and token headers when forwarding an admitted request,
so the child sees it as a same-host, Origin-less call.

See also the upgrade notes in `supervisor-setup-guide.md` ("Upgrade notes: the request guard").

## Authentication: `none` and `trusted-front`

How it works, the full route policy, the assertion format, configuration and deployment:
[supervisor-auth.md](supervisor-auth.md). Source: `src/supervisor/auth.mjs` (verifier, caller
classification, `ROUTE_POLICY`), applied by `server.mjs`'s dispatcher before the request guard
above and before any handler. In short:

- **`none` (default)**: every caller is the local operator (`local`, all roles), exactly as
  before. `X-Fleet-Identity` and `X-Forwarded-Prefix` are ignored.
- **`trusted-front`** (`--auth trusted-front` / `FLEET_SUPERVISOR_AUTH`, plus the front's JWKS
  file and issuer; see "Configuration reference" in `supervisor-auth.md`): a request carrying
  `X-Fleet-Identity` must hold a valid ES256 assertion signed by the front, else `401`; an
  unsigned request from a loopback address is the local operator; an unsigned request from any
  other address is `401`.
- **Route policy** (verified callers only): each route needs `viewer`, `operator` or `admin`
  (cumulative), or is local-only; a route not in the table is refused.
- **Request guard for verified callers**: the Host, Origin, `Sec-Fetch-Site` and token checks
  are skipped (the front checked that hop); the JSON content-type rule still applies. Unsigned
  requests are guarded exactly as described above.
- **Audit**: `launchedBy` / `stoppedBy` on reservations and release history events, and one
  `[audit]` log line per mutating request that carried an assertion.

### GET /api/whoami

Returns the caller as the supervisor sees it:

```json
{ "sub": "local", "name": "local", "email": null, "roles": ["admin"], "mode": "none" }
```

In `trusted-front` mode a verified caller gets its own `sub`, `name`, `email` and known
`roles` (possibly empty) and `mode: "trusted-front"`; any verified identity may call it, even
one with no role. Unsigned loopback callers get the local operator as above.

## POST /api/sprints: the full precondition order

`launch()` in `api.mjs` runs these checks strictly in order. The first failure
decides the status, the `error` text and the `field`. The launch then changes
nothing more; it only goes on to list what else is wrong in `findings` (see
"Set-up check" below):

1. **Request-shape validation** (`validateLaunchRequest`) -- first, the body's
   top-level keys are checked against one explicit allowlist (`issue`,
   `target_issue`, `branch`, `base`, `base_branch`, `members`, `goal`,
   `maxCycles`, `allowMissingMembers`, `requirementsFile`, `roleMap`, `budget`,
   `phases`, `kbDemotionLoop`, `kb`, `tierPolicy`, `tierOverrides`, `decisionNotify`,
   `overrideRelaunchGate`, `name`, `dispatchTimeoutS`); any other key -> `400` naming it (field = the key).
   A known sprint/CLI argument the API does not take (e.g.
   `azdevops_pat_secret_name`) gets a message saying the launch API does not
   accept it. Then `issue` is
   comma-split by `splitIssueIds()` (trim, drop empties) and then EACH id is
   validated with `validateIssueId`; `branch`/`base` via `validateBranchName`
   (both imported from `fleet-sprint/runner.js` -- the SAME regexes the CLI
   and the engine itself re-check, single source of truth), and the pair via
   `validateBranchPair` (`fleet-sprint/sprint-args.mjs`: `branch` equal to
   `base`, ignoring case and `refs/heads/`/`origin/`/`refs/remotes/origin/`
   prefixes, -> `400`, field `branch`); `members` (a
   string array or a comma-separated string) non-empty after normalization.
   Optional `phases` is validated too: only `{ "regression": "run" | "skip" }`
   is accepted (anything else -> `400`, field `phases`); `"skip"` forwards
   `--skip-regression` to the child.
   Optional `roleMap` (object or JSON string) is resolved too. The
   `roleMap.orchestrator` key is a DEPRECATED alias of `roleMap.backlog`:
   using it still works, and the response carries a top-level
   `warnings: string[]` (empty `[]` when no alias was used; one deprecation
   message per alias use otherwise). The operator's original map (alias
   intact) is forwarded to the child, so its run log warns too. A `roleMap`
   holding BOTH keys with different members, any `roleMap` that fails to
   resolve (bad JSON, bad shape), and a string `'@file'` reference (a
   CLI-only form; never read from a request body) are all `400`, field
   `roleMap`.
   Optional `goal`, `maxCycles` and `budget` are validated with the SAME
   functions the sprint arg contract uses (`validateGoal`, `validateMaxCycles`,
   `validateBudget` in `fleet-sprint/sprint-args.mjs`): `goal` is a priority
   band filter (`P1`, `P1/P2` or `P1/P2/P3`), NOT free text; `maxCycles` a
   positive integer; `budget` a non-negative finite number (USD). Invalid ->
   `400`, field `goal` / `maxCycles` / `budget`, before any spawn or member
   reservation. Omitted values launch as before.
   Optional `dispatchTimeoutS` is the per-dispatch time budget in seconds,
   validated by `validateDispatchTimeoutS` (`fleet-sprint/sprint-args.mjs`,
   the same check as the CLI's `--dispatch-timeout-s`): an integer >= 60,
   else `400`, field `dispatchTimeoutS`. Forwarded to the child as
   `--dispatch-timeout-s`; omitted, the engine default (9000) applies.
   Integ-test dispatches get 2x and regression-test dispatches 3x this value.
   Optional `name` is the sprint's human-readable name, validated by
   `validateSprintName` (`fleet-sprint/sprint-args.mjs`, the same check as the
   CLI's `--sprint-name`): trimmed; at most 80 characters; printable ASCII
   only (space to `~`); no `{` or `}` (the PR title carrying the name must never
   spell a `{{...}}` credential placeholder); must not start with `-`; any
   other value -> `400`, field `name`. A blank or omitted `name` is not an error: see
   "Sprint names" below.
   Any failure -> `400` naming the field. Note the split has to happen first:
   `ISSUE_ID_PATTERN` has no comma in its charset, so an un-split `"a,b"`
   would be rejected.
1b. **Unresolved scope ids** (`composeBeforeLaunch` in `bin/serve.mjs`, after
   the member-overlap guard). The scope guard's `checkLaunch()` already holds
   one fresh `bd list --all` snapshot of the backlog clone; every requested
   `issue` root absent from that snapshot is reported, and the launch is
   refused with `400`, field `issue`, naming EACH missing id -- plus a
   `did you mean <id>?` suggestion when a known id differs only by a prefix
   (the un-prefixed form of a prefixed id exists, or the reverse). No child is
   spawned and no member is reserved. Ids that resolve exactly (including
   un-prefixed ids that exist as such) are accepted. No extra `bd` call is
   made: the check reuses the guard's existing fetch. A direct engine launch
   (no supervisor) fails at Sprint Setup with `PreSprintValidationError`
   reason `TARGET_NOT_VISIBLE` for the same condition, even when other
   targets have ready work.
1a. **Backlog hard pin** (only when `bin/serve.mjs` wired its backlog-member
   handle -- `src/supervisor/backlog-member.mjs`; a controller built without
   it keeps the unpinned behaviour). Every sprint a supervisor launches uses
   THAT supervisor's own backlog member (the LLM-less, unreservable member
   it ensures at startup for its project folder):
   - backlog member degraded (fleet unreachable at startup, no `.beads`
     found, ...) -> `503`, `error` = `this supervisor's backlog member is not
     ready: <reason>`, nothing spawned;
   - fleet member list unreadable at launch time -> `503`, `error` contains
     `cannot verify backlog member`, nothing spawned (the check is never
     skipped silently);
   - `roleMap` absent, or without a `backlog` (or deprecated `orchestrator`)
     key -> `backlog: [<supervisor member>]` is INJECTED into the role map
     the child receives (other roles untouched);
   - `roleMap.backlog` (or the alias) naming the supervisor member ->
     accepted (the alias still produces its deprecation warning);
   - naming any other member -> `400`, field `roleMap`, naming the
     supervisor's backlog member.
   The pinned member is `unreservable`, so it never enters the reserved
   member union (step 3).
2. **Relaunch gate** -- looks up
   `history.latestForIssueRoot(issue)`. If that prior incarnation's record
   is "deterministic" (see below) and the request did not pass
   `overrideRelaunchGate: true`, the launch is refused with `409` (field
   `issue`) BEFORE the member-overlap guard even runs. Rationale: a
   deterministic failure will almost certainly recur immediately on an
   identical relaunch, so it is not worth burning a spawn/reservation
   attempt to re-hit it.
3. **Member-overlap guard** (`defaultMemberOverlapGuard`) -- runs
   only if step 2 passed. Computes the full member UNION (the request's
   `members` PLUS every value in every `roleMap` role list, including the
   `backlog` pseudo-role) and rejects with `409` (field `members`) if
   that union intersects ANY other active reservation, from either of two
   sources merged into one conflict set:
   - this supervisor's own ledger (`ledger.list()`);
   - the fleet server's own per-member `reservedBy` record (via the same
     `listMembers` collaborator `GET /api/members` uses) -- catching a
     reservation made by some OTHER means (e.g. a workflow/cli-launched
     sprint that reserved directly via the fleet's `member_reservation`
     tool and never touched this ledger at all).
   A conflict whose holder has NO ledger entry here (a fleet-server-only
   holder) gets the recovery appended to its part of the `409` message: the
   holder id, `POST /api/reservations/<holder>/force-release`, and the
   per-member `member_reservation {"member_name":"<m>","action":"force_release"}`
   form. Before this guard runs, `launch()` releases a fleet-server-only
   holder that the stale-holder rule (see "Stale server-side reservations"
   below) proves dead, so such a holder never blocks the launch; the `201`
   response then carries `staleReservationsReleased: [{member, holder, event}]`.
   A conflict whose holder IS in this supervisor's ledger gets the recovery
   appended too: `POST /api/reservations/<sprintId>/force-release` (admin
   role, sprint id URL-encoded), noting that the fleet `member_reservation`
   tool does not clear a supervisor-ledger hold.
   This check runs strictly BEFORE `ledger.claim()`, so a rejected launch
   never touches the ledger -- byte-identical, no partial claim.
4. **Issue-scope overlap guard** (`createScopeGuard().checkLaunch()` in
   `src/supervisor/scope-overlap.mjs`) -- the second overlap axis, over the
   same ledger. It runs only if the member axis passed: `bin/serve.mjs`'s
   `composeBeforeLaunch({ memberOverlapGuard, scopeGuard })` is what the live
   `createSprintController()` is given as its `beforeLaunch`, and it awaits
   the member guard first, then `scopeGuard.checkLaunch(issueRoots)`. A
   conflict throws the same `ApiError(409, ...)` shape as the member guard,
   with field `issue` and a `formatScopeConflict()` message naming the
   conflicting sprint(s) and the overlapping bead ids. Either axis failing
   rejects the whole launch; a launch overlapping on neither succeeds.
   (`expandScope()` from the same module is also used live for rendering --
   the Backlog tree's partial-claim overlay in `backlog.mjs`.)
   `checkLaunch()` costs ONE bulk `bd list --all --limit 0 --json` and an
   in-memory tree walk, regardless of how many nodes the request's scope has
   or how many sprints are active -- it used to be one `bd list --parent`
   subprocess per node, awaited sequentially and repeated per active sprint,
   which is why a large epic could stall this endpoint for minutes before it
   answered. The `--all` is required for correctness, not speed: without it a
   closed intermediate parent hides its open subtree from the overlap check.
4b. **Set-up check** -- an `error` finding of the member probes that none of
   the steps above refused -> `409` without a `field`, `error` = `the sprint
   set-up check found <n> problem(s) ...`. The probes run before step 3, so
   nothing slow sits between the overlap guards and the claim.
5. **`ledger.claim()`** -- atomically reserves both axes (member set AND
   issue-scope root) in one disk write, so they always claim/release
   together. The generated `sprintId` (`<issue>-<uuid>`) is minted BEFORE
   spawning so it can be forwarded into the child's own `--run-id` argv --
   the ledger reservation and the engine's own run-state agree on one
   identity for this launch, rather than the child falling back to reusing
   a relaunch-shared branch name.
6. **Spawn** -- `spawner.spawnSprint()`.

Both overlap guards (steps 3 and 4) run strictly before `ledger.claim()`, so
a launch rejected on either axis leaves the ledger completely untouched.

## Set-up check: POST /api/sprints/check

Takes the body of `POST /api/sprints` and answers `200` with every problem at
once. It reserves, releases, pulls and starts nothing
(`src/supervisor/sprint-check.mjs`). Role in `trusted-front` mode: `operator`,
as for the launch.

```json
{ "ok": false,
  "findings": [
    { "code": "member_not_registered", "member": "m2", "level": "error", "sentence": "..." }
  ],
  "notes": ["..."] }
```

- `code` is stable; `sentence` says what is wrong and what to do. `member` is
  only there when the finding is about one member; `members` lists them for
  `origin_differs`, `base_branch_missing` and `base_branch_unverified`.
- `error`: the sprint would stop on it. `warning`: it may matter, it could not
  be checked, or the launch repairs it. `ok` is false when there is an `error`.
- `notes`: what a clean result does not prove. A credential that is present is
  no proof that the provider accepts it.

`POST /api/sprints` uses the same check: `findings` is in the `201` answer
and in a refusal, and warnings of the member probes are also in `warnings`
(except `deploy_file_missing` and `playbook_missing`). A
wrong request and a backlog member that is not ready are refused at once,
without probes.

All members are read in parallel, over one connection to the fleet server,
within 8 seconds for a launch and 30 seconds for the check route. What has not
answered by then is a `check_not_finished` warning, which is normal on a slow
connection. A member that is offline
gets no command, so a stopped cloud machine is not started. The beads database
of a member that another sprint holds is not opened.

A `roleMap` entry names a member as the fleet server accepts it: by id, or by
name in any letter case. `members` needs the exact names.

With `allowMissingMembers`, a `backlog`, `deployer`, `integ-test-runner` or
`regression-test-runner` entry whose members are all unregistered is an error;
any other role goes to the default members, with a warning.

| Subject | Codes |
|---|---|
| Request | `request_invalid`, `branch_same_as_base`, `role_map_invalid`, `tier_not_served`, `relaunch_gate` |
| Backlog member | `backlog_member_not_ready`, `backlog_member_unverified`, `backlog_member_mismatch` |
| Fleet server | `fleet_server_stopped`, `member_list_unavailable` |
| Registration and roles | `member_not_registered`, `role_without_member`, `kb_maintainer_not_in_members` |
| Member state | `member_offline`, `member_busy`, `member_in_use`, `stale_reservation`, `llm_credential_missing` |
| Repository | `origin_unreadable`, `origin_differs`, `base_branch_missing`, `base_not_a_branch`, `base_branch_unverified`, `git_provider_mismatch` |
| Files on the base branch | `deploy_file_missing`, `playbook_missing`, `base_files_unverified`, `teardown_missing`, `teardown_not_runnable`, `teardown_unchecked` (warnings only: deploy.md's Teardown) |
| Tools and beads | `tool_missing`, `tool_version`, `beads_other_project`, `beads_setup_needed`, `beads_not_pushed`, `beads_push_unverified`, `beads_size` |
| Items | `item_not_found`, `item_in_use`, `item_closed`, `items_all_closed`, `items_unverified` |
| The check itself | `check_failed`, `check_not_finished` |

The check route judges items on the supervisor's last copy of the tracker,
because it does not pull: a missing or closed item is a warning there. The
launch reads the tracker again and refuses.

Not checked: whether the provider accepts the LLM credential, usage limits,
the right to push, a sprint branch that has diverged, and whether an item is
ready to be worked on.

## "Deterministic terminal reason" (the relaunch gate's trigger)

A history record counts as deterministic (`isDeterministicTerminalReason()`
in `history.mjs`) iff either:
- its `event` is `launch-failed` (the child exited within the launch-failed
  window with no dispatch ever happening), OR
- its `terminalReason === 'BEADS_SYNC_CONFLICT'` (currently the only member
  of `DETERMINISTIC_TERMINAL_REASONS`).

Everything else (a normal `finished` with any other `terminalReason`, an
`aborted-by-restart`, a `force-released`, etc) is NOT deterministic and does
not trip the gate -- a relaunch of that issue root proceeds normally without
needing `overrideRelaunchGate`.

## "Terminal" in this codebase

A sprint's reservation lifecycle "ends" (as opposed to actively running --
`RUNNING_HEALTHY`/`RUNNING_UNRESPONSIVE` watchdog states) via one of these
history events: `finished` (the engine itself reached an exit condition and
persisted `terminalReason`/`verdict`), `launch-failed` (child exited before
ever dispatching), `child-exited` (raw process-exit observation, may or may
not later resolve to `finished`), `aborted-by-restart` (supervisor restart
found the child dead), `force-released` (an operator manually tore down the
reservation via `POST /api/reservations/:id/force-release`), or
`auto-released`. Only `finished` and `launch-failed` carry a meaningful
`terminalReason`/`verdict` -- the others are release bookkeeping, not a
verdict on the sprint's outcome.

## Ledger vs. history: two different questions

- **The ledger** (`ledger.mjs`) answers "who holds a reservation RIGHT
  NOW" -- it is deliberately NOT an audit log; a released entry is gone
  from `ledger.list()`/`ledger.get()` entirely, with no trace.
- **History** (`history.mjs`, `sprint-history.json`) is the durable,
  append-only audit log the ledger deliberately does not keep. Every
  release (of any kind) and every observed terminal state is recorded here,
  keyed by `sprintId` and (for the relaunch gate) queryable by issue root
  via `latestForIssueRoot()`.

`GET /api/sprints/:id` reflects this split directly: if the ledger still
holds a reservation AND the child's port resolves, you get `live: true` plus
the child's proxied `/state`. Otherwise you get `live: false` plus the
historical record (`history.forSprint(id)` for the full list, `latest` for
the most recent event) -- and a `404` only if NEITHER a ledger entry NOR any
history exists for that id at all.

## GET /api/members: reservation source precedence

Each member's `reserved`/`reservedBy` overlay resolves in this order: the
LOCAL ledger wins if it has a reservation naming that member (scanned via
`ledger.list()`, first-writer-wins if somehow duplicated); otherwise falls
back to whatever `reservedBy` the raw fleet member object already carries
(the fleet server's own record, e.g. set by a workflow that reserved via
`member_reservation` directly, bypassing this ledger entirely). A member
reserved by neither source reports `reserved: false, reservedBy: null`.

## scopeFreshness: what it does and does not guarantee

`GET /api/backlog` and `GET /api/sprints` both include `scopeFreshness:
{lastSyncedAt, ageSeconds}`. This is advisory, not authoritative: both
overlap-detection layers reason over the supervisor's OWN local `bd` state,
which is not guaranteed to have just been refreshed from a remote/other
member's writes. `lastSyncedAt` is `null` and `ageSeconds` is the literal
string `'never-synced'` until `ledger.setScopeFreshness()` is called after a
successful sync/pull -- the field is never silently absent, so a dashboard
can render "last synced N minutes ago" (or "never synced") instead of
presenting overlap checks as ground truth. See `docs/architecture.md`
"Known best-effort limitation -- scope freshness" for the full rationale.

## POST /api/sprints/:id/stop vs POST /api/reservations/:id/force-release

These are two different operator actions, easy to confuse:

- **`POST /api/sprints/:id/stop`** is COOPERATIVE: it proxies to the still-
  live child's own `/stop` endpoint and asks it to wind down. The child ends
  the prompts of this sprint on its members (never a manual prompt or another
  sprint's), runs `deploy.md`'s Teardown for a deploy whose teardown has not
  run yet (up to 30 s), gives its other open fleet calls 10 s to finish and
  cancels the rest, releases its members and exits, without the failure grace. It
  requires the reservation to still resolve to a reachable port (`409` if
  not); it does NOT release the ledger reservation itself -- that happens
  later, normally, once the child actually exits and the watchdog/spawner
  observe it.
- **`POST /api/reservations/:sprintId/force-release`** is UNCONDITIONAL, and
  is what the dashboard's Stop and Restart buttons call. It first asks the
  child to stop as above and waits up to 90 s for it to exit. If the child does
  not answer or exit, it is SIGKILLed (best effort) and the supervisor ends the
  sprint's prompts itself. Then it releases both ledger axes. The answer
  therefore can take over a minute; a second request for the same sprint
  meanwhile joins the first. Use
  this to recover a wedged reservation whose child is
  unresponsive to the cooperative stop, or already gone but never observed
  as released. It records a `force-released` history event and echoes back
  enough of the original launch (`branch`, `base`, `goal`, `maxCycles`,
  `dispatchTimeoutS`, `tierPolicy`, `tierOverrides`, `childPid`, whether the
  kill landed) that a dashboard "Restart" control can replay the
  same `POST /api/sprints` request without a separate lookup.
- For an id WITH a ledger entry, force-release touches only this
  supervisor's own ledger (the child, when it exits, releases its own
  fleet-server reservations).
- For an id with NO ledger entry, force-release looks the id up on the fleet
  server instead: every member whose `reservedBy` equals the id exactly is
  released (`member_reservation` action `release` with `sprint_id` = the id,
  so a member someone else re-reserved meanwhile is never cleared), a
  `force-released` history event is recorded with those members, and the
  response is `200` with `audit.serverOnly: true` and
  `audit.releasedMembers` (plus `audit.failedMembers` for any release the
  fleet server refused). This is how an older-version holder written as a
  branch name, or a dead sprint launched directly from the CLI, is cleared.
  It is still `404` when neither the ledger nor any member holds the id.

**When a prompt cannot be shown to have ended**, the stop finishes anyway and
names the member: in the run log, in the `stop` field of `GET
/api/sprints/:id`, of the `force-released` event and of the force-release
`audit`, and in a red notice on the dashboard. `stop` is `{ endedAt, members:
[{ member, outcome, detail }], notEnded: [<member>] }`. Two outcomes count as
not ended:

- `not_confirmed`: a prompt of this sprint was found and could not be ended
  (member unreachable, relay member, interactive session). The member may still
  be working; the fleet server keeps it busy until the prompt ends. Restart asks
  before it starts the new sprint; on Cancel the notice keeps a button that
  starts it later with the same values.
- `unknown`: the fleet server could not tell (it is gone, or older and without
  this check), so perhaps no prompt was running. Restart goes on.

Nothing new holds the member: a launch is not refused for it.

The `force-released` event also carries `launch` (`branch`, `base`, `goal`,
`maxCycles`, `dispatchTimeoutS`, `tierPolicy`, `tierOverrides`). When the answer
of a force-release gets lost, for example to a gateway that gives up before the
stop is done, the dashboard reads the outcome and these values from `GET
/api/sprints/:id` and goes on.

## Stale server-side reservations

A member's fleet-server `reservedBy` can outlive its sprint (a child that
died before releasing, or an older version that wrote the branch name as
the holder). A child this supervisor spawns reserves its members, and
dispatches, under its `--run-id` (this supervisor's sprint id), so the
holder id matches the ledger and history; a direct CLI launch uses the
branch name (`sprintIdentity()` in `fleet-sprint/coordination.mjs`). The
rule `launch()` applies (`isProvablyDeadHolder()` in
`src/supervisor/api.mjs`):

- A holder with a ledger entry here is a live sprint of this supervisor and
  is NEVER released by a launch.
- A holder with no ledger entry is released ONLY when this supervisor's
  history records a terminal or release event for exactly that id
  (`child-exited`, `finished`, `launch-failed`, `auto-released`,
  `aborted-by-restart`, or a `force-released` whose event records
  `killed: true`). The release is logged loudly
  (`STALE RESERVATION RELEASED`, naming member and holder).
- A `force-released` event alone does not prove the holder dead: one whose
  kill failed (`killed: false`, e.g. EPERM), that had no child to kill
  (`killed` absent), or that released a fleet-server-only holder
  (`serverOnly: true`, nothing killed; a live CLI sprint re-reserves under
  the same id) keeps the `409`.
- Any other holder -- including one in the branch-name form, or a sprint
  launched directly from the CLI, which is live but never in this ledger --
  is NOT released: absence from the ledger alone never proves a holder
  dead. The launch keeps the `409`, which names the holder and the recovery
  (force-release route for that holder id, or the per-member
  `member_reservation` force-release). After the operator runs it, the same
  launch succeeds.

Supervisor startup does not run this pass (the fleet server may not be
reachable yet); it runs at each launch for the requested members only.

## Dolt-push mutex and child-id allocator: why they exist, and why no 409s

Both `dolt-mutex.mjs` and `id-allocator.mjs` exist because `bd`'s embedded
Dolt mode wedges on row-level conflicts if two sprints write concurrently:

- **Dolt-push mutex** serializes every cross-sprint `bd dolt push` through
  one FIFO queue. Deliberately implemented as a **long-poll**, not an
  accept/reject: `POST .../acquire` sends 200 headers at once and heartbeat
  whitespace every 30s (so a client's fetch timeouts cannot end the wait or
  cost the queue place), and its JSON body completes only when the caller
  actually holds the mutex, or with `{ error }` if the wait failed. There is
  no 409 anywhere in this surface --
  contention is resolved by waiting in the queue, and `release`/`renew`
  return a boolean (`released`/`renewed`) rather than erroring on a stale
  token, so a late call from an already-reclaimed holder is a silent no-op,
  never a 4xx. A background sweep (default every 5s) reclaims a grant whose
  lease expired (default 60s) or whose recorded pid died, handing it to the
  next waiter automatically -- a crashed holder can never wedge the queue
  forever.
- **Child-id allocator** mints the next child bead id under a shared parent
  (`<parentId>.<n>`) so two concurrent sprints decomposing the same parent
  never derive the same id. Same lease/reclaim/sweep design as the mutex.
  It is explicitly two-phase: `allocate()` only RESERVES a seq; the caller
  must actually create the bead (`bd create --id <childId>` then
  `bd update <childId> --parent <parentId>` -- two calls, because `bd`
  rejects `--id` and `--parent` together) and then call `confirm()` on
  success or `release()` on failure. An abandoned reservation (crash before
  confirm/release) is reclaimed back to the free pool the same way as the
  mutex.
  The allocator's high-water-mark file lives under `FLEET_SE_DATA_DIR`, so
  separate data dirs never share counters. When that file does not exist yet,
  the allocator copies the high-water marks (not the free pool) once from the
  legacy file under the supervisor's old data location, keeping them above
  any outstanding reservations, and saves on start; the legacy file is only
  ever read. If a legacy supervisor may still be running (a reservation with
  a live pid, or a legacy file modified in the last 10 minutes) one warning
  is logged: stop the legacy supervisor or run both with the same
  `FLEET_SE_DATA_DIR`, otherwise both can mint the same child id.

Both are supervisor-local, in-memory-plus-persisted-snapshot singletons
(state files under the supervisor's data dir, atomic temp-file+rename
writes) -- there is exactly one of each per running supervisor process, and
every sprint child talks to them over the SAME supervisor HTTP port their
spawner injected as `FLEET_SE_SERVICE_URL`, not a side channel.

## POST /api/sprints: `decisionNotify` (optional)

Same JSON shape as the CLI's `--decision-notify`: `{message_member, email:
{provider, from, to, host, port, user, secure}, dashboard_url, timeout_s}`
(an object, or the same thing as a JSON string). It is validated with
`validateDecisionNotify` (`fleet-sprint/decision-notify.mjs`) before any
spawn; an invalid value (bad JSON, unknown key, bad email block) is a `400`
with field `decisionNotify`. A valid value is forwarded to the child as
`--decision-notify <json>`. Credentials never go in the body (unknown keys are
rejected); the fleet credential store holds them. When omitted, the child
falls back to the `FLEET_SPRINT_DECISION_NOTIFY` environment variable it
inherits from the supervisor. Without `message_member` the message goes to the
default target `orchestrator`, the operator's channel-capable orchestrating
session registered on the fleet server; a channel with no target (no email
block, or no fleet client) is logged once at launch and recorded `failed` per
decision without a repeated warning. See
`docs/fleet-sprint-set-aside.md`.

## Messages when a sprint stalls, crashes or cannot start

The supervisor sends one message per configured channel (the message target,
and email when configured) for a sprint it was asked to start, when that
sprint:

- **stalled**, or **crashed**, as its saved run state says (also a failure
  that was handled and saved);
- **crashed** without a saved state: its process was killed or died;
- **could not start**: it failed before the sprint work began (also in the
  checks of its command line, however long they took), its process
  died within the launch window (60 seconds), its process could not be
  started, the launch request was refused (also by a cloud order's last check
  before the start), or its process was started but could not be reserved. In
  that last case the message names the pid: the process may still run, and this
  supervisor neither lists it, guards its issues nor stops it.

Nothing is sent for PASS or any other FAIL, for a sprint an operator stopped
(also by force-release, or just before its start), for one blocked on an operator, or for
`POST /api/sprints/check`. The sprint process sends nothing itself: one sender
per sprint. A refused launch sends one message; the same refusal (same issues,
branch and reason) sends the next one after an hour at the earliest, unless a
launch for these issues and this branch went through in between. This is kept in
memory (the last 200 refusals), so a restart of the supervisor forgets it.
A cloud order that is asked again after a refusal sends only the first. One that
is refused only because another sprint has a member or an item sends nothing
while it may still start, and one message when it is given up
(`POST /api/cloud-orders/:orderId/gave-up`, from the fleet server of this
computer; not after a restart of the supervisor in between). A cloud order whose
started process gets its reservation after all sends no such message; its end is
reported like that of any other sprint.

**Configuration.** The `decisionNotify` of the request, else
`FLEET_SPRINT_DECISION_NOTIFY` in the supervisor's environment. Without one
nothing is sent, also not to the default target `orchestrator`. An invalid
`decisionNotify` is a `400` and sends nothing. The setting is stored with the
reservation (secrets in `dashboard_url` masked) and is never part of an API
answer. A reservation made by a supervisor from before these messages is not
reported.

**Content.** Sprint id, branch, issue roots, what happened, the last error
line (from the saved state, else the last error line of the log), the log path,
the dashboard link (`dashboard_url`, else this supervisor's page of the sprint)
and the sprint's warnings, if any. Secrets are masked.

**At most once.** Before the reservation is released, the sprint is written to
`sprint-notices.json` in the supervisor's data directory; only then is the
message sent, and the file records whether that worked. So:

- a sprint that ended while no supervisor ran is reported once at the next
  start, and not again at later starts;
- if the supervisor ends between the write and the send, nothing is sent; the
  next start logs one warning that names the sprint;
- if the file cannot be written, nothing is sent, a warning is logged and the
  reservation is still released;
- a message that fails is logged (`NOTIFICATION FAILED`) and not sent again.

A fleet server that is down or does not answer never delays or changes the
supervisor's start, the answer of a launch or the release of a reservation.

**Limits.**

- A stalled or crashed message is sent only once the sprint process is gone. A
  failed sprint process stays up for its failure grace window
  (`FLEET_SPRINT_FAILURE_GRACE_MS`, default 5 minutes), so the message can arrive
  that much later, and a force-release in that window means none is sent.
- After a message about a process that could not be reserved, the end of that
  sprint is not reported.

## Sprint names

A sprint id (`<first-root>-<count>-<hash>-<uuid8>`) is unique and bounded but
not readable, so every sprint also has a NAME:

- **Given**: POST /api/sprints `name` (validated as above).
- **Default**: when the body has no `name` (or a blank one), the supervisor
  asks the `generateSprintName` command (see "Supervisor commands" below)
  for one. With a naming member configured that is a short LLM-written
  name; otherwise, or when the LLM fails, it is the title-based name built
  from the root beads' titles, read from its cached beads view:
  the single root's title, or `<first title> + N more` for several roots;
  titles are folded to printable ASCII (braces and leading dashes dropped)
  and the result is cut to 80
  characters at a word boundary (`src/supervisor/sprint-name.mjs`
  `defaultSprintName`). A root whose title cannot be read contributes its id
  instead, so a lookup failure never refuses a launch.
- **Stored**: on the ledger entry (`name`) and carried onto the history events
  recorded for that sprint (force-release, auto-release, restart abort,
  launch-failed, finished), so it stays known after the reservation is
  released. Both fields are optional: entries and events written before names
  existed load unchanged and read as `name: null`.
- **Shown**: the `201` launch response (`name`), every `GET /api/sprints` row
  and `GET /api/sprints/:id` (`name` in the summary), the dashboard's sprint
  row (name first, id beside it), and the live/history viewer's run title and
  browser tab (the child gets it as `--sprint-name`, published in
  `state.args.name`). The dashboard's Restart button relaunches with the same
  name (and every root, not only the first).
- **PR title**: `fleet-sprint [<VERDICT>]: <name> (<branch>)`; without a name
  it stays `fleet-sprint [<VERDICT>]: <branch>`. The `fleet-sprint
  [<VERDICT>]: ` prefix is unchanged, which is all `isFleetPrTitle()` reads,
  and an existing PR is found by head branch, never by title -- so a relaunch
  that adds, changes or drops the name still recognises and updates its PR.

The dashboard's launch wizard fills in the title-based name at once
(computed in the page from the selected Backlog rows), then calls
`POST /api/commands/generateSprintName` and, while the operator has not
edited the name and the selection is unchanged, replaces it with the
command's name and shows its description under the field; and, when the branch is left as
suggested, derives it from the name: `fleet-sprint/<slug>-<xxx>`, where
`<slug>` is the name lowercased to `[a-z0-9-]`, at most 40 characters, and
`<xxx>` three random characters so two sprints with the same name do not
share a branch. A body sent without a `branch` is still a `400`: the server
never invents a branch.

## Supervisor commands (`POST /api/commands/:cmd`)

One registry of named, versioned commands (`src/supervisor/commands/`)
serves this route and the launch path. Body `{ "v": 1, "args": { ... } }`
(`v` optional, the latest by default); role `operator`, with the same
mutating-request guards as every other POST.

- **200** -- the command's result.
- **400** -- `{ "error": "bad_args", "message", "field" }`: the body is not a
  JSON object, `args` is missing, or an argument is invalid.
- **404** -- `{ "error": "unknown_command" }`. There is no generic exec or
  prompt command: only what the registry names runs.
- **409** -- `{ "error": "unsupported_version" }`.

### generateSprintName (v1)

`args: { beads: [{ id, title?, type?, priority? }] }` (1 to 100 beads,
titles at most 200 characters) answers
`{ name, description, source }`:

- `source: "llm"` -- one prompt through `execute_prompt` on the naming
  member (`fleet-se serve --naming-member <name|auto>`, or
  `FLEET_SE_NAMING_MEMBER`). `auto` picks the first member with an LLM that
  is online and unreserved, local members first; a launch never uses one of
  its own members. The prompt carries titles (and type and priority) only,
  no ids, and asks the model not to use tools -- a request, not a
  restriction: the dispatch runs with the naming member's own permissions
  in its work folder. It is a fresh session, one turn, the member's
  cheapest tier, with kb_* tools denied, a refused tool call failing the
  dispatch (so the default answers), and a server-side ceiling under the
  30 s client timeout. Each call's session becomes the member's stored
  resume session. Use a dedicated, idle naming member with no permission
  grants rather than `auto`.
- `source: "default"` -- the title-based name above and a description
  listing the titles. Used when no naming member is configured, and when
  the LLM call fails, times out or returns something that cannot be
  validated; each such fallback logs one line.

The command always answers 200 for valid args: naming never fails or blocks
a launch beyond the timeout. The name is validated like a given `name`
(printable ASCII, one line, no braces, no leading `-`, 3 to 80 characters;
an over-long name is cut at a word boundary); the description is one
paragraph of printable ASCII, at most 1000 characters.

## GET /api/sprints/:id: the summary shape

Every `GET /api/sprints/:id` response, and every `GET /api/sprints` row,
carries the same stable top-level fields (`src/supervisor/sprint-summary.mjs`,
`SprintSummary` in the OpenAPI file). Each is always present, `null` when
unknown:

| Field | Meaning | Source |
|---|---|---|
| `sprintId` | the sprint id | ledger / request |
| `name` | the sprint's human-readable name (see "Sprint names"); `null` for a sprint launched before names existed | ledger `name`, else the latest history event carrying one |
| `live` | `true` while a running child answered for this sprint | supervisor |
| `status` | run status (`running`, `completed`, `failed`, ...); for a sprint known only from history, the latest history event name | child summary |
| `phase` | current (or last) phase title, e.g. `Develop C1 R2` | child summary |
| `phaseKind` | the title's name part in kebab case (`develop`, `final-review`, `ensure-sprint-branch`) | parsed from `phase` |
| `cycle` | the `C<n>` number in the title | parsed from `phase` |
| `maxCycles` | the launch's `maxCycles`; `null` when the launch did not set it (the engine default applies) | ledger |
| `dispatchTimeoutS` | the launch's `dispatchTimeoutS` (per-dispatch time budget, seconds); `null` when the launch did not set it (the engine default 9000 applies) | ledger |
| `round` | the `R<n>` number in the title | parsed from `phase` |
| `startedAt` | ISO-8601 run start (a plain string) | child summary |
| `elapsedMs` | live milliseconds since start while running (recomputed on every read); the final duration once ended | child summary |
| `durationMs` | equal to `elapsedMs` | child summary |
| `cost` | total cost so far (USD) | child summary |
| `tokens` | total tokens so far | child summary |
| `pause` | `{status, reason, since, phase, group, resumeAt}` | child summary |
| `prSourceBranch` | the sprint branch | ledger `branch` |
| `prTargetBranch` | the PR target branch | ledger `base` |

Where these come from (design choice): the child's small run summary
(`GET /state?summary=1`, never lean-encoded) for a live sprint, or the summary
persisted in the terminal run state for one that ended. The phase kind, cycle
and round are parsed by the supervisor from the fleet-sprint phase title, so
the workflow core never learns fleet-sprint vocabulary. `maxCycles`,
`dispatchTimeoutS` and the PR branches come from the ledger reservation, which
records the launch's `maxCycles`, `dispatchTimeoutS`, `branch` and `base`.

A live sprint whose child does not answer gets `504` (timed out, e.g. a
suspended process) or `502` (unreachable), naming the sprint, never a bare
`500`. `GET /api/sprints` instead keeps the row with its run fields `null`.

No lean `{ "$ref": n }` marker and no `_strings` table appear anywhere in the
response. A live sprint's response carries the child's state tree as `state`,
with every ref marker resolved and no `_strings` table. `?full=1` (or
`full=true`) is accepted and returns the same response.

Backward compatibility: the pre-existing top-level fields are unchanged
(`live`, `state`, `pendingDecisions`, `decisionState`, `runState`;
`terminal`, `state`, `resultStatus`, `warnings` on the terminal branch;
`history`, `latest`, `resultStatus`, `warnings` on the history branch). The
summary fields are added alongside them; the live `state` now arrives with its
ref markers resolved into plain values. `GET /api/sprints` rows keep `members`, `issueRoots`, `childPid`,
`tierPolicy`, `tierOverrides`, `port`, `verdict` and `prNotOpened`; a row
whose child cannot be reached keeps those with its run fields `null`.

## GET /api/sprints/:id: `resultStatus` and `warnings` (finished sprints)

A finished sprint's own result status and warnings are lifted to the top level
of the response, on both read paths: while the ledger reservation is still
held (from the persisted terminal state's `result`), and after the watchdog
has released it (from the durable `finished` history event, which carries
`resultStatus` and `warnings`). `resultStatus` is `success` or
`success-with-warnings`; the latter is returned for a PASS when
1. the branch was pushed but the PR was skipped (reason `auth-failure`,
   `pr-response-unmapped` or `create-failed`),
2. the last beads changes did not reach the shared remote, or
3. an instance may still be up (the PR was opened as usual): a `deploy.md`
   Teardown failed, or was not run although `deploy.md` has a `Check:` line or
   could not be read, or an instance an earlier sprint left could
   not be torn down, or only the current Teardown passed for it, which may have
   stopped something else.

`warnings` holds each reason (e.g. `PR not opened: VCS auth failure ...
auth-failure`, or `Teardown FAILED on <member> ...`); read it
before reporting a missing PR. The verdict
is unchanged (a PASS stays PASS) and `success-with-warnings` is a success, not
a failure. `warnings` is omitted when empty. Terminal sprints are not listed
by `GET /api/sprints` (live only); read them by id.

## GET /api/sprints/:id: `analysis` and `result` (finished sprints)

A finished sprint also returns `analysis` and `result` from its persisted
terminal run state, both while the ledger reservation is held and after it is
released (the history branch reads the same `old_runs/<runId>.json`).
`analysis` is `{text, generatedAt}` (the `sprint-analysis` extension
namespace) or `null` for older runs without it; it is never an error. `result`
is the run's result object (status, verdict, notes, warnings). Both are
additive: no existing field changes.

## Pending decisions

A sprint that is waiting on an operator decision (see
`docs/fleet-sprint-set-aside.md`) surfaces it as follows.

- `GET /api/sprints/:id` (live sprints) gains `pendingDecisions` (the
  child's pending-decision list), `decisionState` (the decisions extension
  state string, when present) and `runState` (set to
  `paused-awaiting-decision` while the run is paused on a decision).
- `POST /api/sprints/:id/decisions/:decisionId`, body `{answer}` (a non-empty
  string, length-capped), proxies the answer to the child's decisions
  extension. Returns as soon as the run has durably recorded the answer, not after it
  resumes or applies it: `{sprintId, decisionId, status: "recorded", released}`
  (`released` is empty: the bead is released when the answer is applied. A
  run paused on the decision itself (`runState` `paused-awaiting-decision`)
  resumes and applies it at once; otherwise it is applied at the start of the
  run's next Develop round or cycle, so a run under an operator Pause applies
  it only after it is resumed and reaches that point).
  An error applying it later is shown in the log and the decisions state
  (`answerErrors`), not by this route.
  `400` (field `body` or `answer`): body not an object, or `answer` missing,
  empty or too long (also a child-side rejection of the answer). `404`: unknown
  sprint, or no pending decision with that id. `409`: the sprint has no
  reachable child, or the child answered with an unexpected failure. `504`:
  the child did not answer in time; `502`: the child could not be reached
  (connection refused/reset). For both, the answer may already be recorded:
  check `GET /api/sprints/:id` `pendingDecisions` before retrying.
- `POST /sprints/:id/live/extensions/:extId/actions/:actionId` is the generic
  proxy route to the child's extension action endpoint (the dashboard uses it
  for the decisions `answer` action).

## Live-view proxy (`/sprints/:id/live*`) vs. history view (`/sprints/:id/history`) vs. log (`/sprints/:id/log`)

Three different "look at sprint :id" surfaces that are easy to conflate:

- **`/sprints/:id/live` (+ `/live/events`, `/live/state`, `/live/stop`,
  `/live/pause`, `/live/resume`, `/live/save_logs`, `/live/extensions/...`,
  `/live/activities/...`)** is a
  REVERSE PROXY to the still-running child's own `--viewer-port` HTTP
  server -- it only works while the child is alive and its port is known.
  The base route (`/sprints/:id/live` with no suffix) is the one exception:
  it transparently falls through to the SAME renderer `/sprints/:id/history`
  uses once the sprint has no live port, so a single URL keeps working
  across the live-to-finished transition. Every OTHER `/live/*` subpath
  404s once the sprint stops being live (there is no historical fallback
  for `/live/events`, `/live/state`, etc -- only the base HTML route falls
  through).
- **`/sprints/:id/history`** always renders the persisted terminal state
  (`old_runs/<id>.json`, or the legacy `old_sprints/<id>.json`) through the
  identical HTML template the live viewer uses, frozen (no `/state`/`/events`
  polling wired client-side, Save/Stop controls hidden). This is the
  dedicated, always-reachable link regardless of live/not-live status.
- **`/sprints/:id/log`** and **`/supervisor/log`** are unrelated to the
  viewer template entirely -- they serve the RAW stdout/stderr text file the
  spawner tees a child process's output to (or, for `/supervisor/log`, the
  supervisor's own tee). This is the surface that still works when a sprint
  crashed hard enough that neither the live proxy nor a persisted
  `old_runs/*.json` exists. Both support `?tail=<N>` to return only the last
  N lines.

All three `:id`-keyed routes (`history-view.mjs`, `log-view.mjs`, and the
history-fallthrough in `proxy.mjs`) validate `id` with `isSafeSprintId()`
(non-empty, no `.`/`..`, no `/`/`\`) before ever touching the filesystem, and
`log-view.mjs` additionally never builds a path FROM `:id` directly -- it
only uses it as a lookup key into the ledger's/history's already-recorded
`logPath`, so a traversal payload in `:id` can at most fail to match (400
from the safety check, or 404 from no match), never escape the log
directory.

## GET /api/health: `beads` (which tracker this supervisor runs against)

The supervisor runs `bd` itself (backlog listing, launch-time scope-overlap
checks) from its own working directory, so bd's walk-up discovery decides
which `.beads` those reads hit -- and every sprint child inherits that
choice. `bin/serve.mjs` therefore resolves it ONCE at startup (walk up from
cwd, or from `--beads-dir`), probes `bd where --json`, `bd config get
sync.remote --json` and `git remote get-url origin` in that project root,
and reports:

```json
"beads": { "dir": "<.beads path as bd resolved it>", "prefix": "<bead id prefix>",
           "syncRemote": "<sync.remote or empty>", "repoRemote": "<git origin URL or empty>" }
```

`beads` is `null` when no identity was wired (a bare `createSupervisor()`,
tests) AND when the identity is unknown: no `.beads` was reachable from the
supervisor's cwd, or its probe failed. In the latter case `beadsWarning`
carries the reason and the fix, e.g.:

```json
"beads": null,
"beadsWarning": "no beads database found walking up from /some/dir. Backlog and scope-overlap checks are disabled and sprints will verify against the backlog member's beads instead. To fix: restart fleet-se from inside the project folder, or pass --beads-dir <project-or-.beads-path>, then GET /api/health?refresh=1."
```

(a nonexistent `--beads-dir` is still a startup error, not a warning).
`?refresh=1` re-runs the probes first; if that re-probe fails the last good
identity is still returned and `beadsRefreshError` carries the message --
the liveness answer itself never fails on it. While the identity is
unknown, a successful `?refresh=1` recovers it (and drops `beadsWarning`);
a failed one updates `beadsWarning` to the current probe error. The same
four fields are recorded as `beads` on each launched sprint's ledger entry
(`null` while unknown) and the engine receives them as `--expect-beads`
(omitted while unknown; the engine then verifies members against the
backlog member's own identity), so a member whose own `bd where`
disagrees is refused rather than dispatched at the wrong tracker. `dir` is
display-only: it is a path on the supervisor's host.

## GET /api/health: `beadsSize`

The supervisor measures the project's beads database at startup (in the
background) and every 4 hours (`FLEET_BEADS_SIZE_INTERVAL_MS`), with
`src/supervisor/beads-size.mjs`: the local Dolt store under `.beads`
(`embeddeddolt/` or `dolt/`) every time, and -- only when that is over the
warning threshold -- the git-backed `sync.remote`'s `refs/dolt/data` tree
(a depth-1 fetch into a temp bare repo; one overall deadline for the whole
measurement, `FLEET_BEADS_SIZE_REMOTE_TIMEOUT_MS`, default 120 s; git never
prompts; ssh runs with BatchMode unless `GIT_SSH_COMMAND`/`GIT_SSH` or the
project's `core.sshCommand` is set, which is left alone; credentials are
masked in every message).
The remote is measured at most once per `FLEET_BEADS_SIZE_REMOTE_INTERVAL_MS`
(default 24 h; `0` = never measure the remote): the
last result (or failure) per remote is cached with its timestamp in
`<FLEET_SE_DATA_DIR or ~/.apra-fleet-se>/beads-size-remote.json`, shared with
`bin/beads-size.mjs` on the same host, and messages say `measured <age> ago`.
Health reports the
cached last check (`null` until the first one finishes; health never
measures):

```json
"beadsSize": { "level": "ok" | "warning" | "critical" | "error", "checkedAt": "<ISO>",
               "localBytes": 0, "localDir": "<store dir>", "beadsTotalBytes": 0,
               "remoteBytes": null, "remoteUrl": null, "remoteMeasuredAt": null, "warnBytes": 104857600, "criticalBytes": 314572800,
               "playbookPath": "<installed docs/beads-maintenance-playbook.md>", "errors": [], "message": null }
```

Thresholds: `FLEET_BEADS_SIZE_WARN_MB` / `FLEET_BEADS_SIZE_CRITICAL_MB`, else
`beads-size.warn-mb` / `beads-size.critical-mb` in `.beads/config.local.yaml`
or `.beads/config.yaml` (flat keys, edited by hand), else 100 / 300 MB. Only
the Dolt store is compared; `beadsTotalBytes` (incl. `backup/`, `tmp/`) is
informational. `error` means the size could not be measured. With no local `.beads` at all
(a supported mode: the beads live on the members) that stays on health only --
`message` is null, so there is no log line, banner, launch warning or run-log
line. A `.beads/redirect` is followed once, as bd does. Other `error` cases
(e.g. no Dolt store) do warn. A failed temp-repo removal or cache write is
listed in `errors`; remote problems (non-git or unset remote, timeout, fetch failure) are
listed in `errors`. When `level` is not `ok`, `message` names the size(s),
the threshold and the playbook path; the same text is logged once per check
as `[supervisor] WARNING: ...`, shown as the dashboard's "Beads size" banner,
added to every launch's `warnings` (and `beadsSizeWarning`) and written at
the top of the sprint's run log. A sprint started directly with the
fleet-sprint CLI prints the same warning (local store only, never a remote
fetch) as its first line, unless the supervisor already wrote it
(`FLEET_SPRINT_BEADS_SIZE_REPORTED=1` on the child). Warn only: nothing blocks, and nothing runs
the playbook -- a person does, between sprints, after notifying everyone.

## GET /api/health: `backlogMember`

When `bin/serve.mjs` wired its backlog-member handle, health also reports

```json
"backlogMember": { "status": "ready" | "degraded", "name": "<member name or null>", "reason": "<why degraded, or null>" }
```

At startup the supervisor adopts a local LLM-less member whose work folder
is its project folder (adding the `backlog` tag and `unreservable` when
missing), or registers one named `backlog-<camelCaseFolderName>` -- also
when an LLM member already uses that folder (the registry allows one LLM and
one LLM-less member per folder; the LLM member is left alone and logged). It
REFUSES to start (exit 1) when the derived name is taken by a member for
another folder. Fleet unreachable is not fatal: status is `degraded`, launches
answer `503`, and a background retry flips it to `ready`.

## Status-code summary (cross-endpoint)

- **400** -- always paired with a `field` name (for `POST /api/sprints`) or
  a plain `error` message (missing path param, invalid JSON body, missing
  token). Used across nearly every JSON POST route. A request body that is
  not valid JSON is `400` with `{ error: "invalid JSON request body: <parse
  message with position>", field: "body" }` and no stack text, on every route
  that reads a JSON body (sprints, decisions, dolt-mutex, id-allocator,
  reconcile).
- **413** -- a JSON request body above the size cap (1,000,000 bytes by
  default): `{ error: "request body exceeds <n> byte limit", field: "body" }`.
  Sent with `Connection: close` once the body ends (or at once if it runs
  more than another cap's worth past the cap); the connection is closed after
  the answer, so stop writing the body once the response arrives.
- **401** -- `trusted-front` mode only: an `X-Fleet-Identity` assertion that
  does not verify, or an unsigned request from a non-loopback address. Body is
  always exactly `{"error":"unauthenticated"}` (see "Authentication" above).
- **403** -- a mutating request refused as cross-site (foreign `Origin` or
  `Sec-Fetch-Site`) without a valid token, or carrying an invalid token (see
  "Mutating requests" above), or any request whose `Host` header names a host
  the supervisor does not answer to (DNS-rebinding defence). In
  `trusted-front` mode also a verified caller whose role is too low
  (`{"error":"forbidden","requiredRole":"<role>"}`) or who called a local-only
  or unlisted route (`{"error":"forbidden"}`).
- **415** -- a mutating request without `Content-Type: application/json`.
- **404** -- "no such live/known thing": unknown sprint id (`GET
  /api/sprints/:id`, `POST /api/sprints/:id/stop`, force-release), no live
  port and no history (`/sprints/:id/live` subpaths), no persisted state
  (`/sprints/:id/history`), no recorded/on-disk log
  (`/sprints/:id/log`, `/supervisor/log`).
- **409** -- used by `POST /api/sprints` (relaunch gate and member-overlap
  guard, both field `issue`/`members`; plus the issue-scope overlap guard,
  field `issue`), `POST /api/sprints/:id/stop` (reservation exists but no
  reachable child port) and `POST /api/sprints/:id/decisions/:decisionId`
  (no reachable child, or the child refused the answer). The dolt-mutex and id-allocator surfaces
  deliberately never use 409 -- see above.
- **500** -- generic unhandled-error isolation (`server.mjs`'s dispatcher
  never lets a handler exception escape uncaught) plus a couple of named
  500s (`GET /api/backlog/tasks` build failure, log read errors other than
  ENOENT).
- **502** -- reverse-proxy-specific (`/sprints/:id/live*`): the child was
  supposed to be reachable (port resolved) but the actual upstream
  connect/response failed.
- **503** -- `POST /api/sprints` while the supervisor's backlog member is
  degraded or the fleet member list cannot be read (see step 1a), plus
  id-allocator allocate failures (e.g. the seam shutting down) -- distinct
  from 500 to signal "try again", not "this request is wrong". A dolt-mutex
  acquire failure (e.g. an invalid pid) is `{ error }` in the 200 body, since
  headers already went out; a supervisor shutdown drops the connection instead.
