# Uninstall Command

## Why it exists

Installing for a second provider (`apra-fleet install --llm <other>`) on a machine where only Claude was intended causes a split-brain problem: that provider's CLI sessions spawn a second fleet server process sharing the same `FLEET_DIR`, so `execute_prompt` sessions route to the wrong server instance. Without an uninstall path there is no clean way to reverse an install -- users would have to hand-edit provider config files with no record of what was installed or where.

## Design

### install-config.json as source of truth

At install time, fleet writes `~/.apra-fleet/data/install-config.json` with a keyed-by-provider schema:

```json
{
  "providers": {
    "claude": { "skill": "all" },
    "agy": { "skill": "fleet" }
  }
}
```

`apra-fleet uninstall` (no flags) reads this file and reverses exactly what it recorded. If the file is missing or corrupt, the command falls back to scanning all known provider config paths and warns the user before proceeding.

Multiple installs (e.g. first `--llm claude`, later `--llm agy`) merge into the map rather than overwriting, so the uninstall can target each provider independently.

### Surgical settings cleanup

Uninstall does not rewrite settings files wholesale -- it removes only the keys fleet installed:

| Key | Action |
|-----|--------|
| `mcpServers.apra-fleet` / `mcp_servers.apra-fleet` | Delete key |
| `permissions.allow` | Filter out fleet-specific entries; preserve user-added ones |
| `hooks.PostToolUse` | Filter out entries with fleet matchers; preserve user hooks |
| `statusLine` | Delete key |
| `defaultModel` | Delete only if it matches the fleet-installed standard model for that provider |

For Claude, MCP removal uses the CLI command `claude mcp remove apra-fleet --scope user` rather than direct settings.json editing (matching how install registers it).

### --skill scoping

`--skill pm` or `--skill fleet` removes only skill directories. Settings/MCP/hooks/permissions cleanup only runs for `--skill all` (the default). This allows targeted skill removal without touching provider config.

### Running server guard

If the fleet server is running when uninstall is invoked, the command aborts with a clear error suggesting `--force`. With `--force`, the server is stopped automatically before proceeding. With `--dry-run --force`, the server-running state is reported but the server is not actually stopped -- dry-run is purely observational.

### Supervisor service removal

`apra-fleet install --supervisor-autostart` registers one supervisor service per project (see [supervisor-autostart.md](../supervisor-autostart.md)); one with a fixed name can also be left by another release or an operator. Uninstall deletes the installed workflows/fleet-sprint tree that such a service runs, so a registration left behind would keep a dead (or orphaned, still-running) supervisor across reboots. Uninstall therefore stops, disables and removes the registration before deleting that tree. This runs for the default and `--skill workflows` scopes.

Registrations are found by their known names and by the recorded list of projects (`<id>` is a 12-hex project id):

| OS | Registration looked up |
|----|------------------------|
| Linux | systemd user units `apra-fleet-supervisor-<id>.service`, `fleet-supervisor.service` and `apra-fleet-supervisor.service` |
| macOS | launchd labels `com.apra-fleet.supervisor.<id>` and `com.apra-fleet.supervisor` |
| Windows | scheduled tasks `ApraFleetSupervisor-<id>` and `ApraFleetSupervisor` |

Ownership rule: a registration is removed only if the command it runs points at the installed tree -- either the installed binary with the `supervisor` argument, or the installed fleet-sprint `serve.mjs`. A known name alone is not proof of ownership: the skill's recipe uses the same macOS and Windows names but points at a development checkout. A registration whose target runs something else, or cannot be read, is left alone and reported (in the Kept section on a full uninstall, or as an inline "Keeping" line otherwise). Quotes around the executable in older unit files are stripped before matching, so older unit shapes are still recognised.

A registered per-project supervisor is first asked to shut down on its recorded port, and only when the process answering there is that supervisor. Its running sprints are never ended, on any OS; let them finish or stop them first, because the tree they run from is deleted.

Removal per OS:

- Linux: `systemctl --user disable --now`, delete the unit file, `daemon-reload`.
- macOS: `launchctl bootout` (a plist that is not loaded is tolerated), delete the plist.
- Windows: locate the running process with a PowerShell `-EncodedCommand` query, kill it (a fixed-name one with its whole tree, a per-project one without its sprints), delete the scheduled task, delete the wrapper script.

Invariants:

- All external commands are passed as argument arrays; nothing is built by shell interpolation, because the Windows side may be PowerShell rather than POSIX.
- The cleanup runs before, and independently of, workflows cleanup. A re-run after the tree is already gone still removes a leftover registration.
- A failed removal is named in the output and the command exits 1. It never reports success while a service is left behind.

### PATH cleanup

Install records what it added to the user's PATH under `path` in `install-config.json`: the Windows entry, the link, and the start-up files that hold its block. A full uninstall reads that record before the file is deleted and takes off only what is recorded and still ours:

| Added | Taken off when |
|-------|----------------|
| Entry in the Windows user Path | an entry is exactly the recorded text; every other entry and the type of the value are kept |
| `~/.local/bin/apra-fleet` | it is a link to the installed binary |
| Block in a start-up file | both marks are there; only the text between them goes |

The folder `~/.local/bin` and the start-up file itself stay, also when the file is empty afterwards; only the fish file, which holds nothing else, is deleted. A change that fails is named with what to take off by hand and does not change the exit code. `--dry-run` lists the same items. A narrower scope (`--llm`, `--skill`) leaves PATH alone.

### Kept (intentionally) section

A full uninstall ends by listing what it deliberately did not remove, so the user can tell "left on purpose" from "missed":

- `data/` (registry, logs and credentials, kept so a reinstall keeps your fleet)
- `fleet.key` (the JWT signing key), with a warning that it lives outside `data/`, so a backup of `data/` alone misses it
- user-authored workflows
- any other leftovers under the fleet base directory
- supervisor registrations that are not ours (see ownership rule above)

The section is printed on real and `--dry-run` runs alike. It is printed only for a full uninstall (`--llm all` and `--skill all`, the defaults). Any narrower scope (`--llm <provider>` or `--skill <name>`) omits it, since most of the install is intentionally still present.

### Windows: deleting the running binary directory (deferred delete)

On Windows the `bin/` directory holds the running executable, so it cannot be deleted in-process. Uninstall hands the delete to a deferred PowerShell process that waits for the uninstaller's pid to exit, then removes `bin/`.

Safe with a chained reinstall (`uninstall && install --force`, the rollback path):

- Before the launch, the running exe is renamed to a unique `apra-fleet.exe.<pid>-<ms>.uninstalling` inside `bin/` (a running exe can be renamed, not deleted), and its size and last-write time are captured.
- The deferred script deletes only that renamed file, and only while its size and last-write time still match. A reinstall's own `apra-fleet.exe` never shares its path (a same-version reinstall copies the exe with its size and last-write time intact, so those alone could not tell the two apart).
- `bin/` is then removed non-recursively, and only while it is empty. A refilled `bin/` is left alone.
- If the rename fails, nothing is launched: `bin/` is reported as `NOT removed` with the manual command and exit 1.

Launch design:

- The deferred process is started through WMI (`Invoke-CimMethod Win32_Process.Create`), not a detached `spawn`. A WMI-created process lives outside the caller's job object, so it survives the caller (and any job-kill of an agent or CI session) exiting. A non-zero `ReturnValue` is treated as a launch failure.
- Fallback: WMI is Access denied for a non-admin user reached over key-auth SSH. When WMI fails (or its process never confirms), the delete is started as a detached child through `cmd /c start` (a `powershell.exe` spawned with `detached: true` gets no console and exits without running its script). That child outlives the uninstaller, but a session that kills its processes on exit may end it early; then only the moved-aside exe is left, and the success message says WMI was not available and why. `install` deletes any `apra-fleet.exe.<pid>-<ms>.uninstalling` leftovers in `bin/`.
- Never left without its exe: if neither launch starts, the moved-aside exe is renamed back before `NOT removed` is reported. Launcher failures report the launcher's stderr, not its encoded command line.
- Start-marker handshake: the deferred script writes a start marker file before it begins waiting, and removes that marker when it finishes. The launcher waits up to 10 seconds for the marker. Only a seen marker counts as "started".
- Honest reporting: the "background process will delete that file" message, exit 0 and "Uninstall complete." are printed only when the process verifiably started. Its "if that file is still there later" hint is `Remove-Item -LiteralPath <bin>\apra-fleet.exe.<pid>-<ms>.uninstalling -Force`, never a recursive remove of `bin/`, which a chained reinstall may have refilled. If the launch throws or the marker never appears, `bin/` is reported as `NOT removed: <reason>`, the exact manual `Remove-Item` command is printed, and the exit code is 1. `bin/` is reported in that one place only, not repeated under Kept.
- Known limitation: a deferred process that starts later than the 10 second budget is reported as NOT removed (exit 1) even though it may delete `bin/` afterwards. This fails safe: it never claims success it has not verified.

Tests: the launcher has mocked failure-mode cases and script-shape checks (no recursive remove, identity check present). Real-spawn tests (Windows) launch the actual delete and check that: `bin/` survives while the waited-on pid is alive and disappears after it exits; a `bin/` refilled with an identical-copy exe plus a sibling survives; a changed exe is not deleted; the launcher run inside a kill-on-close job object still completes after the job is closed; and with WMI forced to fail, the real detached fallback removes the exe and `bin/`.

### anythingRemoved tracking

The footer message is gated on whether the command actually found and removed anything. If no fleet installation is found for the specified scope, the command reports "Nothing to remove" rather than a misleading "Uninstall complete".

## Flags

| Flag | Effect |
|------|--------|
| `--dry-run` | Preview without modifying anything |
| `--force` | Auto-stop running server before uninstall |
| `--yes` | Skip confirmation prompt |
| `--llm <provider>` | Target a single provider |
| `--skill fleet\|pm\|all` | Scope skill directory removal (default: `all`) |

## SEA compatibility note

`readline` must use a static top-level import (`import * as readlinePromises from 'node:readline/promises'`). Dynamic `import()` is not supported in Node.js SEA (Single Executable Application) mode and will throw at runtime.
