# Supervisor auto-start

`apra-fleet install --supervisor-autostart --beads-dir <project dir> [--supervisor-port <n>]`
registers the fleet-sprint supervisor with the user's OS service manager so it
starts at login/boot. It is off unless the flag is passed. Usage is in the README
and the fleet-supervisor skill; this page records the design and its invariants.

## The `apra-fleet supervisor` subcommand

The service runs `<BIN_DIR>/apra-fleet supervisor --beads-dir <dir> --port <n>`, so a
machine with only the single-executable binary needs no separate Node on PATH. The
subcommand imports the installed `serve.mjs` on the binary's embedded runtime and calls
its exported `serveMain(argv)` exactly once.

- It must not rewrite `process.argv`. `serve.mjs` self-boots behind an `isMainModule()`
  check on `argv[1]`; rewriting argv and also calling `serveMain` would boot twice and
  the second listener would fail on the port. Calling `serveMain` directly also returns
  `{ exitCode }` to the caller.
- The supervisor data directory default is set in-process, because a service has no
  shell environment to inherit.
- Because `isMainModule()` is false, `serve.mjs` does not install its exit logging
  or process-level fatal/signal handlers in this mode. A supervisor run as a service
  therefore writes no final exit-cause line. Known gap.

## Service definitions

One registration per project, named from a 12-hex instance id derived from the
project's beads directory (names are centralised in `supervisor-names.ts`, because
registration, uninstall cleanup and member replace-full must agree on them):

| OS | Mechanism |
|----|-----------|
| macOS | launchd LaunchAgent, label `com.apra-fleet.supervisor.<id>` |
| Linux | systemd `--user` unit `apra-fleet-supervisor-<id>.service` |
| Windows | logon scheduled task `ApraFleetSupervisor-<id>` plus a wrapper in BIN_DIR |

The older fixed names (one supervisor per machine) are still recognised by cleanup.

Invariants:

- **No shell, no respawn.** Every service-manager command runs as an argv array.
  Definitions never restart the supervisor (launchd KeepAlive false, systemd
  `Restart=no`, no revive trigger): a supervisor that was stopped on purpose stays stopped.
- **A stop ends only the supervisor, not its sprints.** systemd uses `KillMode=process`
  with `AbandonProcessGroup`; on Windows cleanup kills only the process tree of that
  instance's own wrapper.
- **Each format is escaped by its own rules:** XML for plist and task, systemd quoting
  (`%` and `$` doubled), batch quoting (`%` doubled, trailing backslashes handled).
- **Unsafe paths are refused before anything is written**, with the typed
  `E-SUPERVISOR-AUTOSTART` error: control characters anywhere; a double quote or `%`
  on Windows; a backslash or leading/trailing whitespace on Linux.
- **Idempotent and unambiguous.** Registering a project twice yields one registration;
  a second project asking for a port another project already recorded is refused.
  The record list is `supervisor-services.json` in the fleet data dir (atomic, owner-only).
- **Loud failure.** A missing `systemctl`, user bus, `schtasks` or `launchctl` fails the
  install. On macOS, `launchctl` exit 125 (no GUI domain, e.g. over SSH) keeps the plist
  and reports that it awaits the next login.
- **Flags are validated first.** Install and uninstall validate every flag before writing.
  After registering, install confirms that something answers `/api/health` on the port;
  it does not prove the registered instance is the one answering (a hand-started
  supervisor on the same port would satisfy it). Known gap.
- `apra-fleet status` lists every recorded registration with port and health; a full
  uninstall finds instances from definition files and from the record list.

## macOS SSH member install

When a member install over SSH gets `launchctl` 125, the install keeps the plist, starts
the server directly (`directSpawn`, exported from `start.ts`) and polls `/health`. If
health never answers it exits 1 with `E-MEMBER-AUTOSTART`, naming the 125 cause and
`apra-fleet start`.

## Release gate

A stable release tag publishes only if the newest `regression.yml` run for the exact
release commit completed successfully. `scripts/ci/check-release-regression.mjs` does
the check and every refusal names the commit, the run and its status, and how to
proceed. In `ci.yml` the `release-regression-gate` job carries the same `if` as the
release job and only the release and npm-publish jobs depend on it;
`npm-publish-tag.yml` runs the same check on the tag commit. Pull-request and main
CI are unchanged. Procedure: [release-playbook.md](release-playbook.md).

## Sandbox teardown record

`scripts/sandbox-deploy.mjs up` writes `.fleet-sandbox-current` (gitignored) only after
a successful start. `teardown --recorded` (the level-2 Teardown section in deploy.md)
stops the recorded sandbox, is a no-op when nothing is recorded, and on failure keeps
the record and exits 1 so it can be retried.
