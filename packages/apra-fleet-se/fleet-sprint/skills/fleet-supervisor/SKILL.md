---
name: fleet-supervisor
description: How to start/smoke-test the supervisor process itself, and start, check, and kill fleet-sprints via its HTTP API only (POST /api/sprints on localhost:8787). Never call the fleet-sprint CLI directly. Trigger whenever asked to start/launch/check/stop/kill the supervisor or a sprint.
---

# fleet-supervisor (supervisor API)

Sprints are started, checked, and killed through the supervisor's HTTP API.
Default port: **8787**. Never invoke `apra-fleet workflow fleet-sprint` or
`bin/cli.mjs` directly -- always go through this API.

Remote access to the dashboard, with sign-in and roles, is fleet-gateway
(the `fleet-gateway-setup` skill). A supervisor behind it runs in
`trusted-front` mode: start it with the settings the gateway prints, never in
the default mode, or the gateway's roles are not enforced.

## 0. Start the supervisor (if not already running)

Check first: `curl -s -m 5 http://localhost:8787/api/sprints`. Connection
refused/timeout = not running. `{"sprints": [...]}` = already up, skip this.

The supervisor runs indefinitely -- it exits only on `POST /api/shutdown`,
a termination signal (SIGINT/SIGTERM/SIGHUP/SIGBREAK) or a fatal error, never
on its own -- and writes one final line with the cause and exit code to
`<dataDir>/logs/supervisor.log` when it does. `apra-fleet install` puts it
under the user's home (needs Node.js 22.16+).

Launch mode. Started from an interactive console (stdin or stdout is a
terminal) with neither `--detach` nor `--foreground`, it DETACHES by default:
the launcher respawns the supervisor as a background process that survives the
launching console closing, waits until `GET /api/health` answers with the new
process's own pid (an answer from some other process holding the port does not
count -- there is no fallback port), prints the pid and port, and exits 0. On a
timeout, a port already taken, or an early exit it kills the child it started,
prints the reason plus the launch log path
(`<dataDir>/logs/supervisor-launch.log`) and exits non-zero. The wait defaults
to the fleet-server autostart timeout (45s, `APRA_FLEET_AUTOSTART_TIMEOUT_MS`)
plus 30s, because the supervisor binds its port only after the fleet server is
reachable; override it with `FLEET_SE_DETACH_TIMEOUT_MS` (ms). A timeout names
the remedies: rerun with `--foreground`, raise `FLEET_SE_DETACH_TIMEOUT_MS`, or
start the fleet server first with `apra-fleet start`. All other options
(`--port`, `--beads-dir`, ...) are passed through. `--detach` forces this
behaviour even without a terminal (e.g. from an agent or script whose output is
piped).

```bash
node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs          # macOS / Linux, interactive console: detaches
node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs --detach # any launcher, terminal or not
```

```powershell
node "$HOME\.apra-fleet\workflows\fleet-sprint\bin\serve.mjs"          # Windows PowerShell console: detaches
node "$HOME\.apra-fleet\workflows\fleet-sprint\bin\serve.mjs" --detach # any launcher, terminal or not
```

With NO terminal on either stream (systemd, launchd, a scheduled task, a
service wrapper, CI, a parent process holding pipes) it runs in the FOREGROUND
of that process, exactly as service managers expect, which is how the "Auto-start on
login/boot" registration runs it. `--foreground` keeps it in the
foreground even on an interactive console (for debugging); it then stops when
that console closes (SIGHUP, or the Windows console-close event), and sprints
and launches fail until it is started again. `--detach` together with
`--foreground` is a usage error.

Windows caveat: a detached launch may NOT survive a launcher that runs inside
a kill-on-close job object (some IDE/agent terminals and CI runners), which can
kill even a detached child when the launcher exits. On Windows the durable path
is to register the supervisor with the OS via the "Auto-start on login/boot"
section below.

Liveness can also be read without the HTTP API: `apra-fleet status` prints a
`Supervisor:` line (UP, DOWN with the last heartbeat time, or stopped cleanly)
from `<dataDir>/supervisor.json`, which the supervisor rewrites on an interval
while running. On macOS / Linux a SIGHUP is logged and ignored when the
supervisor has no terminal on stdin/stdout (a detached launch), and only an
attached terminal's hangup stops it. Check `GET /api/health` afterwards.

Start it from INSIDE the target project (any folder under it): the
supervisor resolves the project's `.beads` by walking up from its cwd,
exactly like `bd`. Starting from elsewhere: pass `--beads-dir <project
folder or its .beads>` (a path that does not exist is a startup error). It
logs one `supervisor beads: <dir> | prefix=<p> | remote=<sync.remote>` line
at startup; the same identity is on `GET /api/health` (`beads`) and at the
top of the dashboard, and every sprint it launches is told to verify its
members against it. If NO `.beads` is found (or its probe fails) it still
starts, but logs `[supervisor] WARNING: no beads database found walking up
from <cwd> ... To fix: ...`, reports `beads: null` plus `beadsWarning` on
`/api/health`, and shows an amber `Beads: NOT RESOLVED -- ...` header on the
dashboard. With NO `.beads` found it also has no backlog member, so every
launch answers `503` until you restart it from the right folder or with
`--beads-dir`. With a `.beads` found but a failed probe, launches still
work (without `--expect-beads`); fix the environment and hit
`GET /api/health?refresh=1` to recover without a restart. `--port <n>`
overrides the default (8787). Self-logs to
`<dataDir>/logs/supervisor.log` in addition to stdout.

**Backlog member.** At startup the supervisor ensures its own backlog
member: a local member with no LLM whose work folder is the project folder.
It adopts an LLM-less local member already registered for that folder (name
kept; adds the `backlog` tag and `unreservable` when missing), or registers
`backlog-<camelCaseFolderName>`. It logs `[supervisor] backlog member:
'<name>' (ready)`; `GET /api/health` reports `backlogMember: {status, name,
reason}`. It refuses to start (exit 1) if that name is taken by a member
for another folder. Fleet unreachable at startup is not fatal: status is
`degraded`, launches answer `503`, and a background retry fixes it.

Smoke test (a few seconds after launch -- give it time to bind):
```bash
curl -s -m 5 http://localhost:8787/api/sprints   # expect {"sprints":[],...}
curl -s -m 5 http://localhost:8787/api/members   # expect the registered fleet, non-empty
curl -s -m 5 http://localhost:8787/api/health    # check `beads.dir`/`beads.prefix` is the intended tracker, `backlogMember.status` is "ready"
```
(Windows PowerShell 5.1: `curl` is an alias of `Invoke-WebRequest`; use
`curl.exe` with the same arguments, or `Invoke-RestMethod <url>`.)
Both must succeed before treating the supervisor as up -- a bound port with
a 500 on `/api/members` still means something is broken. A wrong
`beads.prefix` means it was started from the wrong folder: stop it and
restart with `--beads-dir`. `beads: null` with a `beadsWarning` means no
tracker was resolved at all: the warning text says what to do.
`beadsSize.level` other than `ok` means the beads database is over its size
threshold (or could not be measured): relay `beadsSize.message` to the user.
It names the maintenance playbook; never run that playbook yourself.

## Stop the supervisor

Two paths: **graceful** (preferred -- lets in-flight requests finish and every
seam tear down cleanly) and **hard-stop** (only when the API itself is
unresponsive, e.g. a hung event loop). Resolve commands per the target
member's own OS (`agent.os`) -- do not assume the orchestrator's shell; some
members run PowerShell, not POSIX.

### Graceful (preferred)

```bash
curl -s -X POST http://localhost:8787/api/shutdown -H "Content-Type: application/json" -d '{}'
```
PowerShell equivalent (the supervisor refuses a POST without a JSON content type):
```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:8787/api/shutdown -ContentType application/json -Body '{}'
```
Returns `{"status":"shutting-down"}` immediately; the process then finishes
tearing down every seam (ledger, watchdog, dashboard, etc) and exits on its
own a moment later. Confirm it is actually gone:
```bash
curl -s -m 5 http://localhost:8787/api/sprints   # expect connection refused
```
If that still connects after a few seconds, fall through to hard-stop below.

### Find the supervisor's PID/port (when the API is unresponsive)

`GET /api/health` normally reports the running `pid` directly (`curl -s -m 5
http://localhost:8787/api/health`), but if the API itself is unresponsive
that call will hang or refuse -- fall back to an OS-level lookup by port
(default **8787**) or process name (`serve.mjs`):

**macOS / Linux:**
```bash
lsof -i :8787                 # shows the PID (COMMAND, PID columns) bound to the port
lsof -ti:8787                 # PID only, convenient for command substitution
# or, by process name if the port lookup finds nothing (already unbound but
# the process is still alive/hung):
pgrep -f 'bin/serve.mjs'
```

**Windows (PowerShell):**
```powershell
Get-NetTCPConnection -LocalPort 8787 | Select-Object OwningProcess
Get-Process -Id <pid>          # confirm it is the supervisor before killing it
# or, by process name:
Get-Process | Where-Object { $_.Path -like '*serve.mjs*' -or $_.CommandLine -like '*serve.mjs*' }
```

**Windows (cmd.exe, if PowerShell is unavailable):**
```cmd
netstat -ano | findstr :8787
tasklist /FI "PID eq <pid>"
```

### Hard-stop (PID-based kill)

Only once you have confirmed the PID above is actually the supervisor
process. Try a graceful signal first, then force:

**macOS / Linux:**
```bash
kill <pid>                    # SIGTERM -- gives it a chance to exit cleanly
sleep 2
kill -0 <pid> 2>/dev/null && kill -9 <pid>   # still alive? force it
```

**Windows (PowerShell):**
```powershell
Stop-Process -Id <pid>              # graceful-ish first attempt
Stop-Process -Id <pid> -Force       # still running? force-kill
```

**Windows (cmd.exe):**
```cmd
taskkill /PID <pid>
taskkill /PID <pid> /F
```

After either path, verify the port is free before restarting:
`curl -s -m 5 http://localhost:8787/api/sprints` must refuse the connection
(macOS/Linux), or the port-lookup command above must return nothing
(Windows).

## Restart the supervisor

A discrete stop-then-start procedure -- use this instead of assuming a bare
restart command exists:

1. **Stop** it: graceful shutdown above; if that does not actually stop it
   (still answering after a few seconds), fall back to the hard-stop path
   above.
2. **Confirm it is down**: `curl -s -m 5 http://localhost:8787/api/sprints`
   must refuse the connection (or the per-OS port lookup above returns
   nothing).
3. **Start** it again: see section 0 ("Start the supervisor") above, then
   run its smoke test (`GET /api/sprints`, `GET /api/members`) to confirm the
   new process is actually serving before treating the restart as done.

**Upgrading apra-fleet.** A running supervisor keeps the code it started
with. Before upgrading, let running sprints finish (or stop them) and stop
the supervisor; start it again afterwards (the install starts one registered
for auto-start again by itself). A
supervisor started under 0.4.3 does not send the install's access secret, so
a 0.4.4 fleet server refuses its requests with HTTP 401. If a sprint was
still running during the upgrade, the first launch may 409 on its stale
member reservations -- see "Common launch-time crashes" below.

## Auto-start on login/boot

Register the supervisor with the OS through the installer; do not hand-write
launchd, systemd or Task Scheduler definitions. One registration per project
(beads folder), each with its own name and port, so several projects can
auto-start side by side. It is opt-in: a plain `apra-fleet install` registers
nothing.

Register (and start now) on the machine that runs the supervisor:
```bash
apra-fleet install --supervisor-autostart --beads-dir /path/to/project [--supervisor-port 8790]
```
`--beads-dir` is required with the flag and must be the project folder (or its
`.beads` directory) of an existing beads project; `--supervisor-port` defaults
to 8787 and must differ for every registered project. It needs Node.js 22.16+
and `bd` on PATH and records both paths; if one is removed later (for example
by a Node version manager), the supervisor does not start, its log and
`apra-fleet status` say so, and the same command records the new paths. When
this version is already installed the command only registers: no server,
other supervisor or sprint is stopped (this project's own supervisor is
restarted when its registration changed). The installer waits until the registered
supervisor itself answers `GET /api/health` and prints a `Supervisor:` line naming the project, instance and port. It fails loudly (non-
zero exit and the reason) when the OS has no usable service manager, for
example no systemd user session in a container: start the supervisor by hand
there. On macOS with nobody logged in at the screen, launchd loads it at the
next login and the installer starts it directly now.

Resolve the command per the target member's own OS (`agent.os`); do not assume
the orchestrator's shell, some members run PowerShell. After registering, run
the smoke test from section 0 above (`GET /api/sprints`, `GET /api/members`)
against the port to confirm it is serving.

List what is registered (project, instance, port, health):
```bash
apra-fleet status
```

De-register one project (the running supervisor keeps running; stop it with
`POST /api/shutdown`):
```bash
apra-fleet uninstall --supervisor-autostart --beads-dir /path/to/project
```
A full `apra-fleet uninstall` stops and removes every registered supervisor;
its running sprints are not stopped. A project
with no registration exits 0 and says so.

The unit does not respawn the supervisor on exit and a stop ends only the
supervisor, never its running sprints. On Linux a user unit starts at login
unless lingering is enabled for boot-time start with no login
(`loginctl enable-linger <username>`).

Removing an older hand-made registration (a task, service, LaunchAgent or
unit written from an earlier version of this guide): delete it with the
tool that created it (`schtasks /Delete /TN <name> /F`, `nssm remove <name>
confirm`, `launchctl unload <plist>` then delete the plist, or `systemctl
--user disable --now <unit>` then delete the unit file), then register again
with the installer so the name and port are not used twice.

## 1. Before you launch a sprint

1. Unpushed local beads changes: the launch refuses (HTTP 409) and names the
   remedy (run `bd dolt commit`, then `bd dolt push`, in the supervisor's
   beads folder; `bd dolt pull` first if the clone is behind); then relaunch.
2. Check no conflicting sprint is already running: `GET /api/sprints`.
3. Multi-member sprints align their members to the sprint base
   automatically at launch (WIP preserved in a named stash, one `[Align]`
   line per member) -- do not align members by hand. The launch refuses only
   for an unreachable member, differing origin URLs, a base missing on
   origin, a fetch auth failure, a diverged sprint branch or a leftover git
   index lock, naming the member, cause and fix. Don't guess a member list -- ask, or default to
   one.

## 2. Start a sprint

```bash
curl -s -X POST http://localhost:8787/api/sprints \
  -H "Content-Type: application/json" \
  -d '{
    "issue": "<id[,id2,...]>",
    "branch": "<new-or-existing-branch>",
    "base": "<base-branch>",
    "members": ["<member-name>"],
    "goal": "P1/P2"
  }'
```

Field names, exactly as the API expects them:

| Field | Required | Notes |
|---|---|---|
| `issue` | yes | comma-separated bead root IDs (parent/epic OR a standalone leaf bead). Alias: `target_issue`. |
| `branch` | yes | created from `base` if it doesn't exist yet. Must differ from `base` (an equal pair is a 400; case and `origin/`/`refs/heads/` prefixes are ignored). |
| `base` | yes | alias: `base_branch`. This is what the sprint branches FROM -- pass the branch you actually want, not always `main`. |
| `members` | yes | array of registered member names. One member = safest default. |
| `goal` | no | `P1`, `P1/P2` (default), or `P1/P2/P3`. |
| `maxCycles` | no | default 5. |
| `allowMissingMembers` | no | bool. Unregistered members leave the member list and the role map. A `backlog`, `deployer`, `integ-test-runner` or `regression-test-runner` entry left without a member stops the launch. |
| `requirementsFile` | no | path on the supervisor's machine; a relative path resolves against the supervisor's project folder. Not found = a run-log warning only, so prefer an absolute path. |
| `roleMap` | no | `{"doer":["m1","m2"], "reviewer":["m3"]}`. Leave out `backlog`: the supervisor injects its own backlog member; naming any other member there is a 400. `orchestrator` is the deprecated alias of `backlog` (removed in v0.5). |
| `budget` | no | USD cap. |
| `dispatchTimeoutS` | no | per-dispatch time budget in seconds; integer >= 60 (else 400), default 9000. Forwarded as `--dispatch-timeout-s`. Integ-test dispatches get 2x and regression-test dispatches 3x this value. |
| `phases` | no | `{"regression": "skip"}` skips the regression pass (`"run"` is the default). Any other key or value is a 400. |
| `kb` | no | `"on"` (default) or `"off"`: the KB switch for this sprint, forwarded as `--kb`. Off: no KNOWLEDGE BANK block, priming, KB reads/writes or bible commits, and no KB fields in role prompts. While a dispatch runs, the member's other sessions (an interactive one too) also get no `kb_*` tools. Any other value is a 400. |
| `kbDemotionLoop` | no | `"on"` (default) or `"off"`: the KB review switch, forwarded as `--kb-demotion-loop`. Off: the final reviewer is offered no confirmed entries to demote and the harvester no entries at all; round reviews still promote and discard. Any other value is a 400. |
| `tierPolicy` | no | `"balanced"` (default), `"economy"` or `"quality"`: the model-tier policy preset; `quality` restores the previous engine tiers (the planner and plan-reviewer tier rules apply under every preset). Any other value is a 400. See docs/fleet-sprint-tier-policy.md. |
| `tierOverrides` | no | Object. A fixed-role key (`planner`, `re-planner`, `plan-reviewer`, `reviewer-round`, `final-review`, `deployer`, `integ-test-runner`, `regression-test-runner`, `harvester`, `streakAssignment`) pins that role's tier; `doerDefault` (tier of an untiered doer dispatch) and `doerCeiling` (escalation stops there) take a tier; `premiumCapPct` (integer 0..100 or null) replaces the premium cap; `tierFallback` (`up` default, `down`, `fail`) decides where a tier no member of a role serves (per its `model_tiers`) runs; `fail` stops on a tier in play (fixed roles at launch -- the supervisor returns 400 naming the role and tier -- and doer bead tiers after planning). Any other key or value is a 400. See docs/fleet-sprint-tier-policy.md. |
| `overrideRelaunchGate` | no | bool. See below. |

To see every set-up problem at once without launching, send the same body to
`POST /api/sprints/check`: `{ok, findings, notes}`, each finding with `code`,
`level` (`error` stops a launch, `warning` does not) and a `sentence` that says
what to do. A refused launch carries the same `findings` next to `error`.

Response has `sprintId`, `pid`, `port` (its own dashboard), `logPath`, and
`warnings` (e.g. the deprecation notice when `roleMap.orchestrator` was
used). A `503` means nothing was launched: the backlog member is not ready,
the fleet member list could not be read, the fleet server was stopped by its
user (`apra-fleet stop`), or the beads could not be verified fresh -- the
`error` says which.
**A 201 response does NOT mean the sprint is alive** -- it can crash in the
first few seconds (bad topology, bad member, etc). Always verify (step 3)
a few seconds after launch.

## 3. Check status

All live sprints:
```bash
curl -s http://localhost:8787/api/sprints
```
Empty `sprints: []` after a launch = it already died. Check its `logPath`.

One sprint (live state, or its terminal record if it finished/crashed):
```bash
curl -s http://localhost:8787/api/sprints/<sprintId>
```
The top level carries `status`, `phase`, `cycle`, `maxCycles`, `dispatchTimeoutS`, `round`,
`startedAt`, `elapsedMs`, `cost`, `tokens`, `pause`, `prSourceBranch` and
`prTargetBranch`; the full run state tree is under `state`.

Sprint-scoped dashboard (per-role activity, bead DAG, cost, PR link):
`http://localhost:<port>` (the `port` from the launch response).

## 4. Kill a sprint

```bash
curl -s -X POST http://localhost:8787/api/sprints/<sprintId>/stop -H "Content-Type: application/json" -d '{}'
```

PowerShell equivalent:
```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:8787/api/sprints/<sprintId>/stop -ContentType application/json -Body '{}'
```

The sprint ends its running prompts, releases its members and exits, within
about a minute. Then check `stop.notEnded` in `GET /api/sprints/<sprintId>`: a
member named there may still be working on the old prompt. Tell the user, and
check that member before using it again.

## Relaunch gate

If a prior run of the SAME issue root ended in a deterministic, unaddressed
failure (crash, sync conflict, etc), a relaunch is refused with a 409. Once
you understand and have actually fixed the cause, retry with
`"overrideRelaunchGate": true` in the body. This is not a silent bypass --
only use it once you know why the prior run died.

## Common launch-time crashes

- **Topology refusal**: members are aligned automatically (section 1), so
  this names what could not be reconciled -- an unreachable member,
  differing origin URLs, a base missing on origin, a fetch auth failure or
  a diverged sprint branch. Fix what it names and relaunch; do not align
  members by hand.
- **Beads identity** (`BeadsIdentityError`, before any dispatch): `bd`
  missing on a member, a member resolving to a different beads project, or
  a failed automatic beads set-up on a beads-reading member. The message
  names the member and the fix.
- **Unregistered member**: `GET /api/members` to see valid names.
- **Stale LLM auth**: dispatch fails with `empty_response`. Re-run
  `provision_llm_auth` for that member.
- **Stale member reservation** (`409 member overlap rejects launch: sprint
  '<id or branch>' already claims [...]` while `GET /api/sprints` shows no
  such sprint): a sprint died uncleanly (crash, or an upgrade with
  `--ignore-running-sprints`) and left its members reserved on the fleet
  server. Clear each listed member with the fleet MCP tool
  `member_reservation {member_name: "<member>", action: "force_release"}`,
  then relaunch.
- **Supervisor-held reservation** (`409 member overlap rejects launch:
  sprint '<id>' already claims [...]` and `GET /api/sprints` DOES list that
  sprint, or its child is dead and the ledger still holds it): the hold is
  in this supervisor's own ledger, which the fleet `member_reservation`
  tool cannot clear (it answers "not reserved"). Use the supervisor route
  `POST /api/reservations/<sprintId>/force-release` (admin role; send
  `Content-Type: application/json`), with the sprint id URL-encoded, then
  relaunch. A sprint that failed during init exits at once and the watchdog
  releases it within one poll, so this is only needed for a wedged child.

## Member layout: isolate deploy/test roles from dev roles

For projects where the deployed software runs and is verified LOCALLY on the
member, give `deployer`, `integ-test-runner`, and `regression-test-runner` a
dedicated member with its own independent git clone (not a worktree),
separate from `planner`/`plan-reviewer`/`doer`/`reviewer`, via `roleMap`:
`{"deployer": ["<deploy-member>"], "integ-test-runner": ["<deploy-member>"],
"regression-test-runner": ["<deploy-member>"], "doer": ["<dev-member>"], ...}`.
Dev roles can all safely share one generic member.
