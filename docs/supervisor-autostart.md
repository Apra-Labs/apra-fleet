# Supervisor auto-start

`apra-fleet install --supervisor-autostart --beads-dir <project dir> [--supervisor-port <n>]`
registers the fleet-sprint supervisor with the user's OS service manager so it
starts at login/boot. It is off unless the flag is passed. Usage is in the README
and the fleet-supervisor skill; this page records the design and its invariants.

## What the service runs

    <node> <WORKFLOWS_DIR>/fleet-sprint/bin/serve.mjs --foreground --beads-dir <dir> --port <n>

This is what a hand start runs, so exit logging and the fatal-error handlers are the
same. The supervisor starts every sprint, and a `bd` that is an npm script, with its own
`process.execPath`; that is why it runs on a real Node and never inside the
single-executable binary. `--foreground` is there because `serve.mjs` detaches on a console.

- **Node and bd are recorded.** Registration resolves both from PATH to absolute paths
  (Node 22.16+; a version manager's shim is followed to the real Node, a Homebrew Cellar
  path is replaced by its stable `opt` path), stores them in the record and puts their
  folders first on the service's PATH. Without them registration is refused.
- **A tool that has gone is reported.** Each definition checks both paths before it starts
  the supervisor. If one is missing it exits with code 78 and writes
  `E-SUPERVISOR-AUTOSTART`, the path and the command to run to the service log;
  `apra-fleet status` says the same.

`apra-fleet supervisor [args]` starts the same script in the foreground by hand, as a child
on Node, and passes its arguments, signals and exit code through.

A service starts without the user's environment, so the definition also sets
`APRA_FLEET_SE_SCHEMAS_DIR` and, when it was set at registration, `APRA_FLEET_DATA_DIR`.

## Service definitions

One registration per project, named from a 12-hex instance id derived from the
project's beads directory (names are centralised in `supervisor-names.ts`, because
registration, uninstall cleanup and member replace-full must agree on them):

| OS | Mechanism | Service log |
|----|-----------|-------------|
| macOS | launchd LaunchAgent, label `com.apra-fleet.supervisor.<id>` | `logs/supervisor-service-<id>.log` in the fleet data dir |
| Linux | systemd `--user` unit `apra-fleet-supervisor-<id>.service` | `journalctl --user -u <unit>` |
| Windows | logon scheduled task `ApraFleetSupervisor-<id>` plus a wrapper in BIN_DIR | as on macOS |

The older fixed names (one supervisor per machine) are still recognised by cleanup.

## Invariants

- **Registering stops nothing else.** When the auto-start flags are the only ones and this
  version is installed already, install only registers: no file is reinstalled and no server,
  other supervisor or sprint is stopped. Any other flag, or another version, is a full install.
- **The registered supervisor is the one that answers.** A port on which something else
  answers is refused before anything is written. After the start, install waits until the
  process behind `/api/health` is the service's own (its pid, or, where the service manager
  gives none, its exact command line), otherwise it fails and names the other one.
- **Registering again is safe.** An identical registration that runs is left alone, one that
  does not run is started, and a changed one on the same port replaces the running supervisor
  (its sprints go on, and install says so). If launchd refuses the change, the previous registration is put back. A port another
  project has recorded is refused. The record list is `supervisor-services.json` in the fleet
  data dir (atomic, owner-only).
- **The port does not change under a running sprint.** A sprint keeps the supervisor address
  it got at launch and would fail at its next beads push. Another `--supervisor-port` is
  refused before anything is written while the project has live sprints, or when that cannot
  be told; the refusal names them and how to stop them. `--ignore-running-sprints` does not
  override it. An upgrade and the repair command keep the registered port, which is read from
  the service definition when there is no record. After a de-registration launchd and systemd
  still run the old supervisor, so its port is read from them and the same rule holds; when it
  cannot be read, the registration is refused with the command that stops that supervisor.
- **One supervisor per project on Windows.** The wrapper keeps its log open and cmd.exe lets
  nobody else write to it. A de-registered supervisor runs on outside Task Scheduler, so a new
  registration, on any port, is refused before anything is written while it holds the log; the
  refusal gives its pid, its port and the command that stops it. A registration and the wrapper
  both wait a few seconds for a log that is about to be free. A wrapper that still cannot open
  it exits with code 79 and says so in `supervisor-service-<id>.blocked.log` beside it.
- **Printed commands run as printed.** Commands for the user (service log, `status`, install
  output) name the installed binary by its full path, quoted for the OS's shells, because
  `apra-fleet` may not be on PATH.
- **No shell text from paths, no respawn.** Every service-manager command runs as an argv
  array; the check in front of the supervisor is a fixed script that gets the paths as
  parameters. Definitions never restart the supervisor (launchd KeepAlive false, systemd
  `Restart=no`, no revive trigger): one that was stopped on purpose stays
  stopped until the next login or the next install or upgrade, which start every registered one.
- **A stop ends only the supervisor, not its sprints:** systemd `KillMode=process`, launchd
  `AbandonProcessGroup`, and on Windows its processes are ended one by one, not as a tree.
- **Each format is escaped by its own rules:** XML for plist and task, systemd quoting
  (`%` and `$` doubled), batch quoting (`%` doubled, trailing backslashes handled).
- **Unsafe paths are refused before anything is written**, with the typed
  `E-SUPERVISOR-AUTOSTART` error: control characters anywhere; a double quote or `%`
  on Windows; a backslash or leading/trailing whitespace on Linux.
- **Loud failure.** A missing `systemctl`, user bus, `schtasks` or `launchctl` fails the
  install. On macOS, `launchctl` exit 125 (no GUI domain, e.g. over SSH) keeps the plist,
  starts the supervisor directly and reports that launchd loads it at the next login.

## Upgrade and uninstall

An upgrade is refused while any supervisor or sprint runs, and names every registered
supervisor with its port. After the install every registered supervisor is registered and
started again on the new version. With `--ignore-running-sprints` one that still runs is left
alone, and the install prints how to restart it.

A full uninstall first writes the same mark as `apra-fleet stop` (`stopped-by-user.json` in the
fleet data dir), so a supervisor or sprint that it leaves running fails its next server call
with a clear message and does not start the server again. The next install clears the mark. Then
it asks each registered supervisor that runs the installed tree to shut down and waits for it,
stops the server, and removes each definition and record. If it has to refuse because
`apra-fleet.exe` is in use, it takes the mark back and prints how to start again what it stopped.
An interruption or an error before the first removal takes the mark back too, unless an
`apra-fleet stop` had written it. With nothing installed no mark is written. A registration that runs something
else is kept and reported. A supervisor of the installed tree that is not registered (any
more) is left running; uninstall names its pid and port and how to stop it. `apra-fleet status` lists every registration.
