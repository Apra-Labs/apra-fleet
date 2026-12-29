# Install, uninstall, and update

This page covers installing Apra Fleet, what the installer writes, controlling
which skills are installed, uninstalling, and self-updating.

## Requirements

- An AI coding agent CLI on the machine where you run Fleet - Claude Code,
  Antigravity (agy), Codex, Copilot, or OpenCode. For Claude Code, use
  Anthropic's installer: see https://code.claude.com/docs/en/setup for the
  macOS/Linux, Windows PowerShell (`irm https://claude.ai/install.ps1 | iex`)
  and Windows CMD commands. If it warns that
  `~/.local/bin` (Windows: `%USERPROFILE%\.local\bin`) is not on PATH, add it
  and open a new terminal.
- Node.js 22.16+ and npm on PATH, for the default install. They are needed by
  fleet-se (fleet-sprint, supervisor, bd), and the installer fails up front if
  they are missing. Get Node.js from https://nodejs.org (LTS installer on
  Windows and macOS; your package manager or nodejs.org on Linux), then open a
  new terminal. With the standalone installer, `--workflows none` installs
  the core only and needs no Node.js (the npm install path always needs it).
  - Windows PowerShell: with the default `Restricted` execution policy, any
    npm-global command fails with "<name>.ps1 cannot be loaded" -- `npm -v`,
    and also `bd` when the installer put it in the npm global folder. The
    installer is not affected. Call the `.cmd` shim instead (`npm.cmd -v`,
    `bd.cmd --version`), or run
    `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once.
- SSH access to any remote machines you want to register as members. The local
  machine needs nothing extra; remote members need only an SSH server.
- Windows: if Git for Windows is installed, a local or remote Windows member
  runs commands in Git Bash by default, not PowerShell (probe order and the `shell`
  override: [windows-shell-selection.md](windows-shell-selection.md)).

## Quick install

Installation is the default action of the downloaded installer -- just run it with no arguments
(or double-click it on Windows). The installed `apra-fleet` run with no arguments shows a short
help instead; `apra-fleet help --all` lists everything. To install again from it, run
`apra-fleet install`.

**macOS (Apple Silicon)**
```bash
curl -fsSL https://github.com/Apra-Labs/apra-fleet/releases/latest/download/apra-fleet-installer-darwin-arm64 -o apra-fleet-installer && chmod +x apra-fleet-installer && ./apra-fleet-installer
```

**Linux (x64)**
```bash
curl -fsSL https://github.com/Apra-Labs/apra-fleet/releases/latest/download/apra-fleet-installer-linux-x64 -o apra-fleet-installer && chmod +x apra-fleet-installer && ./apra-fleet-installer
```

**Linux (ARM64 / aarch64)**
```bash
curl -fsSL https://github.com/Apra-Labs/apra-fleet/releases/latest/download/apra-fleet-installer-linux-arm64 -o apra-fleet-installer && chmod +x apra-fleet-installer && ./apra-fleet-installer
```

**Windows (x64)** -- download `apra-fleet-installer-win-x64.exe` and double-click it, or run in PowerShell:
```powershell
curl.exe -fL -o apra-fleet-installer.exe https://github.com/Apra-Labs/apra-fleet/releases/latest/download/apra-fleet-installer-win-x64.exe; .\apra-fleet-installer.exe
```
(`curl.exe` ships with Windows 10 1803+. With `Invoke-WebRequest` on Windows
PowerShell 5.1, set `$ProgressPreference='SilentlyContinue'` first, or the
download can take minutes.)

**macOS (Intel, x64)**
```bash
curl -fsSL https://github.com/Apra-Labs/apra-fleet/releases/latest/download/apra-fleet-installer-darwin-x64 -o apra-fleet-installer && chmod +x apra-fleet-installer && ./apra-fleet-installer
```

After install, open a new terminal and run `apra-fleet status`. A terminal that
was open already does not know the new PATH; there, use the full path:
`~/.apra-fleet/bin/apra-fleet status`
(PowerShell: `& "$HOME\.apra-fleet\bin\apra-fleet.exe" status`). See
[apra-fleet on your PATH](#apra-fleet-on-your-path) for what is changed and how
to switch it off.

## Manual install

Download the installer for your platform from
[GitHub Releases](https://github.com/Apra-Labs/apra-fleet/releases):

- `apra-fleet-installer-linux-x64` -- Linux (x86_64)
- `apra-fleet-installer-linux-arm64` -- Linux (ARM64 / aarch64)
- `apra-fleet-installer-darwin-arm64` -- macOS (Apple Silicon)
- `apra-fleet-installer-darwin-x64` -- macOS (Intel, x64)
- `apra-fleet-installer-win-x64.exe` -- Windows

Double-click the downloaded file, or run it from the terminal. Installation is the default action:

```bash
# macOS (Apple Silicon) -- no subcommand needed; installation is the default
chmod +x apra-fleet-installer-darwin-arm64 && ./apra-fleet-installer-darwin-arm64

# Linux (x64)
chmod +x apra-fleet-installer-linux-x64 && ./apra-fleet-installer-linux-x64

# Linux (ARM64 / aarch64)
chmod +x apra-fleet-installer-linux-arm64 && ./apra-fleet-installer-linux-arm64
```

```powershell
# Windows
.\apra-fleet-installer-win-x64.exe
```

> The `install` subcommand is also accepted and does the same thing:
> `./apra-fleet-installer install`.

## What `install` writes

| Path | What it is |
|------|-----------|
| `~/.apra-fleet/bin/apra-fleet[.exe]` | The fleet binary |
| `~/.apra-fleet/hooks/` | Shell hooks (statusline, etc.) |
| `~/.apra-fleet/scripts/` | Helper scripts |
| `~/.apra-fleet/node_modules/` | Shared on-disk workflow runtime (`@apralabs/apra-fleet-workflow`, `@apralabs/apra-fleet-client`, vendored `ajv` + deps) that `apra-fleet workflow <name>` and any user-authored workflow resolve bare specifiers against -- see `docs/authoring-workflows.md` |
| `~/.apra-fleet/schemas/` | Installed agent role verdict/input JSON schemas; the `APRA_FLEET_SE_SCHEMAS_DIR` default the workflow launcher sets |
| `~/.apra-fleet/workflows/` | Installed workflows (`.installed.json` + one directory per workflow, built-in or user-authored); run with `apra-fleet workflow <name> [args...]` -- see `docs/authoring-workflows.md` |
| `~/.claude/skills/fleet/` | Fleet skill (MCP tool docs for Claude) |
| `~/.claude/skills/pm/` | PM orchestration skill |
| `~/.claude/skills/pm/cost.js` | CJS module with sprint cost functions, shipped with the PM skill (all providers with PM) |
| `~/.claude/skills/fleet-kb/` | KB usage guide (all providers, same gating as fleet-sprint-cli; on Claude only when the fleet-kb plugin was not installed, since the plugin carries it as `/fleet-kb:kb`) |
| `~/.claude/skills/fleet-sprint-cli/` | How to launch `apra-fleet workflow fleet-sprint` -- flag contract, preconditions, detached launch (all providers) |
| `~/.claude/agents/` | PM role-agent files (planner, doer, reviewer, etc.), plus `schemas/` and `_shared/` -- written whenever PM is installed and the provider has an agents directory (not copilot). Codex gets them in `~/.codex/agents/` as Codex custom agents: each role is a `<role>.toml` file (`name`, `description`, `developer_instructions`) |
| `~/.apra-fleet/claude-plugins/` | Local Claude Code plugin marketplace `apra-fleet-local` holding the fleet-status mod and the fleet-kb plugin (Claude only; see below) |

For other providers, these are written to that provider's skill/config directories. For example, for Antigravity (`agy`), settings are written to `~/.gemini/antigravity-cli/settings.json`, and hooks / MCP configs are merged into `~/.gemini/config/hooks.json` and `~/.gemini/config/mcp_config.json`. These configure the agy CLI you run the orchestrator in; agy members get their grants in their own agy project instead (see [Antigravity (agy) provider](agy-provider.md)).

This local install only covers the machine you run it on. Remote fleet members get their own copy of the PM agent files independently -- `register_member` and `update_member` push them on first contact, and `execute_prompt` re-checks and re-provisions any missing or stale files on first dispatch to that member each server run (so an existing member picks up new agent files after you upgrade Fleet, without needing to be re-registered). Local members are unaffected -- they share the operator's home directory above.

The install also registers the MCP server and configures a status bar icon
showing fleet member activity. The registration is written directly into the
provider's user-scope config (for Claude, `mcpServers.apra-fleet` in
`~/.claude.json`), not through `claude mcp add`, so the access secret never
appears on a command line. It carries this install's access secret
(`~/.apra-fleet/data/member-access.key`, owner-only, created on first install
or server start) in the `X-Apra-Fleet-Member-Secret` header, and every config
file holding it is made owner-only. The server refuses a `/mcp` request
without the secret (HTTP 401 `access secret required`); re-run
`apra-fleet install` to rewrite a registration that lacks it. (A `--transport
stdio` install needs no secret and still registers with `claude mcp add`.)

Restart open LLM CLI sessions after an install or upgrade so they pick up the
secret (install says so when it created the secret or changed a
registration). Never register apra-fleet by hand (`claude mcp add`, in any
scope): a hand-added entry has no access-secret header, and a local- or
project-scope one also wins over the user-scope entry. Re-run `apra-fleet
install` to (re)register. See "Dynamic Client Registration rejected (HTTP 404)" in
[Troubleshooting](troubleshooting.md).

### The sprint engine

`fleet-sprint` is the sprint engine: it runs against any provider a fleet
member is registered with (Claude, Codex, Copilot, Antigravity/agy,
OpenCode), uses Fleet's `cheap`/`standard`/`premium` tier keywords per
member, and ships unbundled as source in `packages/apra-fleet-se`. Run it
with `apra-fleet workflow fleet-sprint --issue ... --members ... --branch ...
--base ...` (see `packages/apra-fleet-se/docs/cli-reference.md`).

There is no separate `fleet-sprint` bin: the root package's `bin` field
contains only `apra-fleet`, and the engine is reached through
`apra-fleet workflow fleet-sprint`. See `docs/npm-packaging.md` for the
shipped package layout and `packages/apra-fleet-se/docs/cli-reference.md` for
the engine's server- and schema-resolution order.

### The `apra-fleet workflow <name>` subcommand

`install` also populates `~/.apra-fleet/node_modules/`, `~/.apra-fleet/schemas/`,
and `~/.apra-fleet/workflows/` (see the directory table above) so that
`apra-fleet workflow <name> [args...]` -- the SEA-binary workflow runner --
can run built-in workflows (`fleet-sprint`, `hello-world`, `apra-pr-reviewer`) or any
user-authored workflow with zero system Node required. See
`docs/authoring-workflows.md` for the full authoring contract.

The workflow launcher and the `apra-fleet` MCP server it talks to are
always separate processes. Set `APRA_FLEET_TRANSPORT=http` (the default) or
`APRA_FLEET_TRANSPORT=stdio` to control how the launcher reaches that
server: `http` (default) attaches to the already-running installed-service
singleton at `http://localhost:${APRA_FLEET_PORT:-7523}/mcp` and spawns
nothing; `stdio` (explicit only) runs a private server as a subprocess; if no singleton is running, `http` mode starts the shared one. See `docs/adr-workflow-server-resolution.md` for the full
resolution order (this same order also governs where role schemas resolve
from in the installed-binary case: `APRA_FLEET_SE_SCHEMAS_DIR`, set by the
launcher to `~/.apra-fleet/schemas`, is tier 1 of the schema resolution
described in `packages/apra-fleet-se/docs/cli-reference.md`).

**What `install` does NOT do:**

- No system-level changes -- no `/usr/local`, no machine-wide PATH change, no
  admin/sudo required. Your own PATH is changed as described in the next section.
- The MCP registration makes no network calls -- the binary stays local.
- No system service. The standalone installer (HTTP transport, the default)
  registers and starts a user-level service -- a Scheduled Task on Windows, a
  systemd user unit on Linux, a LaunchAgent on macOS -- so the server is
  already running when install finishes. An npm install registers no service:
  run `apra-fleet start` yourself. With the HTTP transport your AI coding agent
  never starts the server (a `--transport stdio` install has no shared server;
  each agent session runs its own). See
  [transport-and-service-mode.md](transport-and-service-mode.md#service-mode).

**Windows: standard (non-admin) user, or install over SSH.** Install from a
desktop logon when you can. Over SSH (a network logon), a standard user's
scheduled-task creation can be refused ("Access is denied"); install then
falls back to a per-user HKCU Run entry. That entry starts the server only at
the next interactive logon and never restarts it, and a server started from
the SSH session stops when that session ends. `apra-fleet status` shows which
one you got. The scheduled task itself runs only in an interactive logon of
that user: on a host reached only over SSH it never runs, so `apra-fleet start`
(and a client auto-start) waits a few seconds for it, then starts the server
directly, outside the SSH session's job object so it outlives the session,
and says so. When the session's job forbids that, the message says the server
stops with the session. Nothing revives that server; the next start or client
auto-start launches it again.

`apra-fleet status` also prints a **Supervisor** line, read from the `supervisor.json` heartbeat
the fleet-sprint supervisor keeps in the data directory: UP (fresh heartbeat, live pid), DOWN (heartbeat
older than three intervals, or its pid is gone -- e.g. after a hard kill), stopped (clean shutdown)
or not running (never started). Launch the supervisor with `serve.mjs --detach`, which respawns
it in the background and waits for the child pid to answer its health check.

## apra-fleet on your PATH

A full install with the standalone installer, and `apra-fleet update`, make the
bare `apra-fleet` work in every new terminal:

| OS | What is added |
|----|---------------|
| Windows | `<home>\.apra-fleet\bin` at the end of your user Path. The other entries and the type of the value stay as they are. |
| Linux, macOS | The link `~/.local/bin/apra-fleet`. Only when `~/.local/bin` is not on your PATH: also a marked block in your start-up file, which appends that folder in interactive shells. |

The start-up file depends on your login shell: `.zshrc` for zsh (in `$ZDOTDIR`
when that is exported), `.bashrc` for bash on Linux, the first of
`.bash_profile`, `.bash_login` and `.profile` that exists for bash on macOS, and
`~/.config/fish/conf.d/apra-fleet.fish` for fish. A bash login shell on Linux,
for example over SSH, does not read `.bashrc` by itself: when the first of
`.bash_profile`, `.bash_login` and `.profile` that exists neither runs `.bashrc`
nor puts `~/.local/bin` on PATH, the block goes into that file too. When none of
them exists, install makes none and says which line to add. For another shell, and when
the file is a link, belongs to another user or cannot be written, install does
not touch it and prints the line to add.

- `apra-fleet install --no-path` takes off what install added and leaves PATH
  alone at each later update. `apra-fleet install --path` turns it on again (use
  the full path of `apra-fleet` for that). Given alone, both change only PATH of
  the standalone install that is there: the server keeps running, and
  providers, skills and workflows stay as they are. Without such an install they
  stop with an error.
- To leave PATH alone from the first install on, give `--no-path` together with
  what to install, for example `install --llm claude --no-path`.
- What you take off by hand stays off; install says so once. `--path` adds it again.
- An entry, link or file that you made yourself is never changed or removed.
- When another `apra-fleet` comes first on PATH, install names it. An old npm
  install is removed with `npm uninstall -g @apralabs/apra-fleet`.
- On Linux `~/.local/bin` is often early on PATH, so the link can come before an
  `apra-fleet` from npm: the bare name then runs the standalone one.
- A problem here is a warning with the full path to use. It never fails the install.

PATH is not changed by an npm install (npm puts `apra-fleet` on PATH itself), by
a `--member` install without `--path`, by an install with its own data folder or
port, or when `HOME` (Windows: `USERPROFILE`) is not the home folder of the account.

## The `--skill` flag

By default, `install` writes both the fleet and PM skills. Use `--skill` to
control exactly which skills are installed:

| Flag | Skills installed |
|------|------------------|
| `install` (no flag) | fleet + pm (default) |
| `install --skill all` | fleet + pm |
| `install --skill fleet` | fleet only |
| `install --skill pm` | fleet + pm (pm depends on fleet) |
| `install --skill none` | neither |
| `install --no-skill` | neither (same as `--skill none`) |

## The fleet-status mod (Claude Code)

`apra-fleet install --llm claude` (the default) installs **fleet-status**, a
Claude Code mod that shows apra-fleet member status in Claude Code's status
line and adds a `/fleet-status` pane (it polls the read-only `fleet_snapshot`
and `credential_store_list` MCP tools; removing a member and managing secrets
run only on a press in the pane, see
[design-fleet-status-mod.md](design-fleet-status-mod.md)). The installer copies the mod into a local plugin marketplace,
`~/.apra-fleet/claude-plugins/` (marketplace `apra-fleet-local`, plugin
`fleet-status`), then runs:

```bash
claude plugin marketplace add ~/.apra-fleet/claude-plugins --scope user
claude plugin install fleet-status@apra-fleet-local --scope user
```

Both are idempotent, and Claude Code reads the plugin straight from that folder,
so re-running `install` (or upgrading apra-fleet) just refreshes the files; run
`/reload-plugins` or start a new session to pick them up. When both succeed,
apra-fleet stops writing `settings.statusLine` and removes the statusLine entry
it wrote earlier (the one running `fleet-statusline.sh`). When either fails --
`claude` not on PATH, a `claude` too old to have the `plugin` command, or a
non-zero exit -- install prints one line with the reason and keeps the
statusLine script. The install summary shows `Claude mod: fleet-status
installed` or `skipped: <reason>`.

For every provider, install never overwrites a statusLine you configured
yourself: it only writes (or replaces) the entry that runs apra-fleet's own
`fleet-statusline.sh`, and otherwise prints that your statusLine was kept.
`apra-fleet uninstall` runs `claude plugin uninstall
fleet-status@apra-fleet-local --scope user`, `claude plugin uninstall
fleet-kb@apra-fleet-local --scope user` and `claude plugin marketplace
remove apra-fleet-local` (best-effort), then deletes
`~/.apra-fleet/claude-plugins/`.

### The fleet-kb plugin (Claude Code)

The same marketplace carries **fleet-kb**
([plugins/claude-code/fleet-kb](../plugins/claude-code/fleet-kb/README.md)):
a SessionStart hook that tells each interactive session its KB scope
(its repository) on an install with a KB config, and a `/fleet-kb:kb`
skill. Without a KB config (see below) the hook prints nothing, unless
`FLEET_KB_HOOK=scope-only` asks for the scope line. After the mod installs, install runs:

```bash
claude plugin install fleet-kb@apra-fleet-local --scope user
```

The hook runs with node. Install writes the absolute path of that node into
the installed `hooks/hooks.json` (the node apra-fleet runs on for an npm
install, the node found on PATH for a single-executable build), so a session
whose PATH has no node still runs it. On Windows the path is written unquoted,
as its 8.3 short form when it has a space, so sh, Git Bash, PowerShell and
cmd.exe all run it; with no short form install says so and writes a bare
`node`. When the stored path is gone because node moved, the hook uses the
`node` on PATH on Linux and macOS; on Windows it prints nothing. Either way it
exits 0 (in `cmd` it exits 1), so sessions show no hook error; reinstall to store the new path.
A single-executable build skips fleet-kb when Node.js is not on PATH
(an update keeps the path an earlier install wrote).
Its outcome is its own: a failure never affects the mod or the statusLine. The
summary shows `Claude KB: fleet-kb installed` or `skipped: <reason>`.

A copy of fleet-kb is also in the public Apra Labs plugin marketplace
(`fleet-kb@apra`). Claude Code loads only one plugin of a given name, the one
enabled first, so a leftover marketplace copy would keep running instead of
this one. When Claude's user settings list `fleet-kb@apra`, install runs
`claude plugin uninstall fleet-kb@apra --scope user` after
fleet-kb@apra-fleet-local installs. A failure is printed with the command to
run by hand and never fails the install. The marketplace copy printed the KB
usage rules in every session; here the server sends them, and only when a KB
config exists (see below). So when `fleet-kb@apra` was enabled and there is no
KB config, install writes an empty one (`{}`, mode 0600). It sets nothing: the
local KB stays in use, and `kb-setup --keep` treats it as no config. From then
on every client connected to this install gets the rules, not only Claude
Code, at about 500 tokens per session. A `[!] Your KB usage rules ... are kept`
note at the end of the install output says so, with the full path of the empty
file that stops them in every client (`usage-rules-off`, see below). When
the install had no console (`apra-fleet update`) or stopped early, the next
`apra-fleet status`, `start`, `stop` or `update` on a console prints that note
once, if it is still true. An existing config is never changed. When `FLEET_KB_HOOK` or
`APRA_FLEET_KB_RULES` had turned the rules off (in the environment, or in the
`env` block of Claude's settings), or `fleet-kb@apra` was disabled, install
turns them off in the server too. The two copies are kept identical
apart from the interim note. A fingerprint test in the plugin pins this copy's
content, so any change to it must update the pin, and the same change (and pin)
goes to the marketplace copy; the test does not read the other copy.

### KB usage rules for every client

The rules are sent to every client, not only Claude Code. Whether the model sees them depends on
the client: Claude Code shows MCP server instructions to the model; the Antigravity CLI does not,
so a hook gives them there (item 4); for Codex, Copilot and OpenCode it is not verified.

1. **MCP server instructions.** The apra-fleet MCP server sends the KB usage rules as the MCP
   `instructions` of each full-scope session (the operator's own interactive or orchestrator
   session, over HTTP or stdio), under 2,000 characters and naming no client, when this install
   has a KB config (`~/.apra-fleet/data/knowledge/config.json`, written by `kb_setup`,
   `apra-fleet kb profile` or `apra-fleet kb embedding`, or by install as above). Without one no rules are sent, so a
   machine that never set up a KB is not told to use it; HTTP sessions check per session, the
   stdio server at start. Member sessions --
   every session fleet dispatches with `execute_prompt`, sprint roles included, connects with a
   member token or `?member=` -- get none: their prompts carry their own KB procedure. An
   interactive session on a machine whose MCP entry is a member entry gets none either. The text
   is generated from the plugin's `serverInstructions()` by
   `node scripts/gen-kb-usage-instructions.mjs` into
   `src/services/knowledge/kb-usage-instructions.generated.ts`;
   `tests/kb-usage-instructions.test.ts` fails when it is stale.
   **To stop the rules** for every client, create an empty file `usage-rules-off` next to that
   `config.json`. To get them back, first remove the switch that turned them off, if there is one
   (`FLEET_KB_HOOK`, `APRA_FLEET_KB_RULES`, or a disabled `fleet-kb@apra`), then delete the file:
   while the switch is set, the next install writes the file again. New sessions follow it (the stdio server reads it at
   start). The KB itself keeps working. The hook's switches, such as `FLEET_KB_HOOK`, do not reach
   the server on their own; the next `apra-fleet install` carries them over.
2. **No duplicates in Claude Code.** When this build's fleet-kb plugin is installed, its hook
   prints the session's KB scope (and any interim-copy notice) but not the rules, which the
   server already sent.
3. **The `fleet-kb` skill** is installed for every provider (see the table above).
4. **Antigravity CLI (agy).** agy has a SessionStart hook event and fleet already writes agy's
   global `~/.gemini/config/hooks.json`, so `install --llm agy` adds a hook named
   `apra-fleet-kb` there that runs `~/.apra-fleet/hooks/fleet-kb-session-start.mjs --format=agy`
   (the plugin's hook script) with the same node path as the Claude hook. It gives each agy
   session its KB scope and the rules (the scope only while `usage-rules-off` exists), and nothing on
   an install with no KB config or in a session fleet dispatched: fleet starts agy with
   `APRA_FLEET_DISPATCHED=1`, which the hook reads. agy writes the server instructions to a file and shows the model
   only a pointer to it, so the hook is what brings the rules to the model. A single-executable build skips it when Node.js is not on PATH, and
   `apra-fleet uninstall` removes it. Codex, Copilot and OpenCode
   get no session-start hook.

## Install for other providers (Antigravity, Codex, Copilot, OpenCode)

By default, `install` configures Apra Fleet for **Claude Code**. Use the `--llm`
flag to install for a different provider instead:

```bash
apra-fleet --llm agy         # Google Antigravity CLI
apra-fleet --llm codex       # OpenAI Codex CLI
apra-fleet --llm copilot     # GitHub Copilot CLI
apra-fleet --llm opencode    # OpenCode CLI
apra-fleet --llm claude      # Claude Code (the default)
```

The `install` subcommand is also accepted and does the same thing:
`apra-fleet install --llm agy`.

`--llm` decides which provider's configuration the installer writes to. The MCP
server registration, hooks, statusline, permissions, and skills all go into that
provider's config directory -- for example `~/.gemini/antigravity-cli/` for
Antigravity -- instead of `~/.claude/`.

To set up several providers on one machine, repeat `--llm` or give a comma
list:

```bash
apra-fleet install --llm claude --llm agy
apra-fleet install --llm=claude,agy
```

The binary, server, data dir, auto-start, workflow runtime, Dolt and Beads are
installed once. MCP registration, settings (hooks, statusline, default model),
skills, PM agents and permissions are written for each provider listed.
Duplicates are ignored. Every provider is checked first: an unsupported one
stops the install before anything is written. The summary lists what was
configured per provider. Installing later with a single `--llm` leaves the other
providers' configuration in place (their existing http registrations are
refreshed with the access secret, never removed). With `--member`, each
provider is recorded and, as for a single provider, no client configuration is
written.

`--llm` combines with `--skill`, e.g. `apra-fleet install --llm agy --skill
pm`. Supported values: `claude` (default), `agy`, `codex`, `copilot`,
`opencode`.

After a non-Claude install, load the server by restarting that provider's CLI --
only Claude Code uses `/mcp`.

### Agy note

`apra-fleet install --llm agy` configures Fleet for the Google Antigravity CLI.
Agy uses Google OAuth by default -- a browser-based login flow is required per
machine. For headless or remote members, use an `ANTIGRAVITY_API_KEY` (obtain
from [Google AI Studio](https://aistudio.google.com)): pass it to
`provision_llm_auth` as `api_key`, or set it in the member's environment. The
agy CLI checks env vars before falling back to OAuth.

agy model overrides (below) take agy's model slug ids, as printed by
`agy models`. How agy members are bound to their own agy project, how grants
are written and how permission denials are reported is described in
[Antigravity (agy) provider](agy-provider.md).

## Uninstall

The built-in uninstall command surgically removes MCP registration,
permissions, hooks, status line (only apra-fleet's own entry), the
fleet-status Claude Code mod, the fleet-kb plugin and their `~/.apra-fleet/claude-plugins/`
marketplace, skill directories, and PM agent files
(`~/.claude/agents/`, or the equivalent provider directory) without touching
your other settings:

```bash
apra-fleet uninstall
```

| Flag | Effect |
|------|--------|
| `--dry-run` | Preview what would be removed, without modifying anything |
| `--force` | Automatically stop the running fleet server before uninstalling |
| `--yes` | Skip the confirmation prompt |
| `--llm <provider>` | Remove only a specific provider (`claude`, `agy`, `codex`, `copilot`, `opencode`) |
| `--skill fleet\|pm\|workflows\|all` | Remove only the specified skill directories (default: `all`) |

`--skill workflows` removes the shared workflow runtime and schemas
(`~/.apra-fleet/node_modules/`, `~/.apra-fleet/schemas/`) plus only the
built-in workflow subdirectories under `~/.apra-fleet/workflows/` (read from
`workflows/.installed.json`'s `builtin` list, falling back to the static
built-in name list if that manifest is missing). Any user-authored
`workflows/<name>/` directories are left in place, and the command reports
which ones it kept; the `workflows/` root itself is only removed if nothing
user-authored remains in it.

Examples:

```bash
# Preview the full uninstall
apra-fleet uninstall --dry-run

# Full uninstall, stop server automatically
apra-fleet uninstall --force --yes

# Remove only PM skills across all providers
apra-fleet uninstall --skill pm

# Remove only Claude's fleet skills
apra-fleet uninstall --llm claude --skill fleet

# Remove only the workflow runtime + built-in workflows, keep user-authored ones
apra-fleet uninstall --skill workflows
```

If the fleet server is running, uninstall aborts and tells you to re-run with
`--force`. A full uninstall also stops and removes a leftover supervisor OS service
(systemd user unit, launchd agent, or Windows scheduled task) that runs the installed
tree, takes off what install added to [your PATH](#apra-fleet-on-your-path), and
ends with a "Kept (intentionally)" list (`data/`, `fleet.key`, user workflows).
Full detail: [docs/features/uninstall.md](features/uninstall.md).

## Upgrade a member host (a full install refuses there)

A host whose data dir (`APRA_FLEET_DATA_DIR`, else `<home>/.apra-fleet/data`)
holds `member-install.json` is a fleet member host. A full install (no
`--member`) ends by removing that marker, after which the fleet treats every
member sharing that data dir as `full-install-running` and they lose their
KB/code tools. So a full install there refuses before stopping or writing
anything, exits non-zero and prints `E-MEMBER-HOST-FULL-INSTALL` with the marker
path, its recorded version and port, and the supported upgrade paths:

- from the orchestrator: `update_member {member_id, fleet_install: "auto"}`;
- or on the host: `apra-fleet install --member --force` (keeps the marker and
  the recorded port; the marker is rewritten with the new version).

`apra-fleet update` from 0.4.6 on a member host does the latter for you. A 0.4.5 member
host cannot: its `update` runs a full install, which the new guard refuses (detached, so
it only shows in `apra-fleet status`; nothing is upgraded and the old install keeps
running). Upgrade 0.4.5 member hosts with `update_member fleet_install auto` or
`apra-fleet install --member --force`. A bd on PATH outside the pinned major.minor does
not fail a member install: it completes, the output, the `update_member` result and
`apra-fleet status` carry `E-BD-VERSION-MISMATCH` with the fix command, and sprints refuse
that member until bd is fixed (a full install still exits 1). To convert a
member host to a full install on purpose, add `--convert-member-host`; the
install then removes the marker and says so. The check is per data dir: a full
install into a different `APRA_FLEET_DATA_DIR` (a sandbox or clean-prefix
install) is not affected.

## Deploying onto a member host

A deploy playbook must not run a plain full install on a member host. The
deploy step detects the host type with `node scripts/deploy-install.mjs
--member-host-check`, takes the member path (`install --member --force`) when
the marker is present, and verifies with `--verify-member-host`: the marker
version must equal the first line of `--version`, and `/health` on the marker's
port must answer. Both helpers run on POSIX and Windows behind the one
`deploy-install.mjs*` permission prefix, so no broad shell permission is needed.

## bd and dolt version pin

The installer pins the beads tools (`bd`, `dolt`) to a `major.minor`, defined in
`src/cli/beads-pin.ts`. Comparison is equality on major.minor only; output the
installer cannot parse counts as a mismatch.

- A `bd` found on PATH that is off the pin is reported as `version-mismatch` and
  never modified (it is not ours). A stale `bd` in the fleet `BIN_DIR` is
  replaced and re-verified, also when PATH finds that one first.
- A `dolt` in `BIN_DIR` of the wrong version is replaced; if that fails it is
  reported loudly rather than skipped.
- An install with an off-pin `bd` exits 1, and the last stderr line carries the
  found version, the expected version and the fix. (The same check exists in the
  apra-pm installer.) The apra-pm installer reports a pin mismatch as
  `pm install FAILED ... npm install -g <pin>`, exits 1 and does not print its
  success line.
- The pin is bumped at every install site together (product pin, engine mirror,
  apra-pm installer, CI workflows, e2e setup, fresh-install checklist); tests
  walk each of them so one cannot drift alone.
- The sprint and simple-sprint PM playbooks carry a version gate before the
  first `bd` write: on a missing or off-pin `bd` they STOP and name the install
  command. A doc test enforces its presence, order and wording.
- The pinned `bd` still has the conflicted `dolt pull` link-drop caution; it is
  fixed only from `bd` 1.4.0, so the caution text stays in place until the pin
  moves past that.
- `bd` 1.3.1 and later write `config.yaml` with a nested `sync:` block. Member
  beads set-up still writes the flat `sync.remote` key into
  `.beads/config.local.yaml`; `bd` reads that flat key and it overrides the
  nested value, so both forms are valid.
- A beads DB migrated under `bd` 1.3.x can mark unblocked beads blocked, so they
  drop out of `bd ready` (upstream 1.3.2 upgrade note). Sprint launch runs
  `bd recompute-blocked` once per member clone, recorded by an untracked
  `.beads/fleet-recompute-blocked-v1.done` marker; the PM playbooks run it after
  their version gate. Elsewhere, run `bd recompute-blocked` once per clone.

The same pin is enforced at run time, so a drifted tool cannot corrupt a shared
beads database:

- The sprint engine verifies the pin on the backlog member and every member
  (including set-up members) before any set-up or pull, when the runner enables
  `checkToolVersions`. It names every offending member and fails with
  `VERSION_MISMATCH`; a missing `bd` stays `MISSING_TOOL`. The engine's copy of
  the pin is drift-guarded by a test against `beads-pin.ts`, so the two cannot
  diverge silently.
- The supervisor's beads view runs the same verification before any pull. A pass
  is cached per member for the supervisor's lifetime; a failure is never cached,
  records the error and makes a sprint launch return 503. Consequence: a `bd`
  upgraded on the backlog member after the first pass is not re-checked before
  later pulls; the sprint-start check still catches it at launch.

## Replace a full install on a member

A fleet member machine needs a **member install only** (`apra-fleet install
--member`: the server plus its user-mode auto-start, no skills, no workflows, no
user-scope MCP entry). There is one member install per Unix user (per Windows
user); members that share a user share it and each one self-registers its own
uuid. A member that already has a *full* install (or a member install older than
the `data/member-install.json` marker) is left alone by the fleet and reported as
`fleetMcp` `unavailable(full-install-running)`; its owner replaces it with a
member install using the steps below. The takeover flag
`--force-stop-full-install` is no longer needed for KB or code-tool access:
replacing the install supersedes it. The `full-install-running` detail prints
these same steps with this member's paths already resolved, after staging the
orchestrator's current installer in `<home>/.apra-fleet/staging/`.

### Pre-check

- No sprint is using the member.
- Installed version: `<home>/.apra-fleet/bin/apra-fleet --version`.
- Port 7523 on 127.0.0.1 is free or held by THIS user's apra-fleet:
  `ss -ltnp | grep 7523` or `lsof -iTCP:7523 -sTCP:LISTEN` (Windows:
  `Get-NetTCPConnection -LocalPort 7523`).
- Linux: is a `fleet-supervisor` user unit present?
  `systemctl --user status fleet-supervisor`.

### Steps

Replace `<home>` with the member user's home directory (spelled out, not `~`),
and `<provider>` with the member's LLM provider (`claude`, `agy`, `codex`,
`copilot`, `opencode`). `<staged>` is the installer the fleet staged (or that you
downloaded from the release page) for this OS/arch, normally
`<home>/.apra-fleet/staging/apra-fleet` (`apra-fleet.exe` on Windows).

Pre-check (before the numbered steps). Look for a running fleet-sprint
   supervisor or sprint with the STAGED binary (the installed one may be too old
   to say): `'<staged>' fleet-se-check` prints `FLEET_SE supervisor ...` or
   `FLEET_SE sprint ...` lines when something runs. If it does, stop its sprints, then stop it, and
   restart it after the replacement (it is not restarted for you; a running
   supervisor also makes every install, including a rollback, refuse with
   `E-FLEET-SE-RUNNING`):

   ```bash
   curl -X POST http://localhost:<port>/api/shutdown -H "Content-Type: application/json" -d '{}'
   ```

0. Stop the server with the INSTALLED binary and check that it is down (a live
   server makes the backup torn). `status` must show `State:    stopped`:

   ```bash
   '<home>/.apra-fleet/bin/apra-fleet' stop
   '<home>/.apra-fleet/bin/apra-fleet' status
   ```

   ```powershell
   & '<home>\.apra-fleet\bin\apra-fleet.exe' stop
   & '<home>\.apra-fleet\bin\apra-fleet.exe' status
   ```

a. Back up the data directory, the signing key (which lives outside `data/`) AND
   the old binary (step b deletes it; a rollback reinstalls from this copy):

   ```bash
   # posix (Linux, macOS)
   cp -R '<home>/.apra-fleet/data' '<home>/.apra-fleet-data.full-install.bak'
   cp '<home>/.apra-fleet/fleet.key' '<home>/.apra-fleet-data.full-install.bak/'
   cp '<home>/.apra-fleet/bin/apra-fleet' '<home>/.apra-fleet-data.full-install.bak/'
   ```

   ```powershell
   # Windows (PowerShell)
   Copy-Item -Recurse -LiteralPath '<home>\.apra-fleet\data' -Destination '<home>\.apra-fleet-data.full-install.bak'
   Copy-Item -LiteralPath '<home>\.apra-fleet\fleet.key' -Destination '<home>\.apra-fleet-data.full-install.bak\'
   Copy-Item -LiteralPath '<home>\.apra-fleet\bin\apra-fleet.exe' -Destination '<home>\.apra-fleet-data.full-install.bak\'
   ```

b. Uninstall with the BACKUP copy of the old binary from step a, not the
   installed one (Windows cannot delete a running exe, so the installed binary
   cannot uninstall itself). This stops the server and removes the service unit or scheduled task, the binary, hooks,
   skills, agents and the user-scope MCP registration; it keeps `data/`:

   ```bash
   chmod +x '<home>/.apra-fleet-data.full-install.bak/apra-fleet' && '<home>/.apra-fleet-data.full-install.bak/apra-fleet' uninstall --force --yes
   ```

   ```powershell
   & '<home>\.apra-fleet-data.full-install.bak\apra-fleet.exe' uninstall --force --yes
   ```

c. Move the old data aside (the backup from step a stays as the rollback copy):

   ```bash
   mv '<home>/.apra-fleet/data' '<home>/.apra-fleet/data.replaced'
   ```

   ```powershell
   Move-Item -LiteralPath '<home>\.apra-fleet\data' -Destination '<home>\.apra-fleet\data.replaced'
   ```

d. Linux only: uninstall leaves `fleet-supervisor.service` RUNNING with its
   `serve.mjs` deleted. Stop and remove it:

   ```bash
   systemctl --user stop fleet-supervisor
   systemctl --user disable fleet-supervisor
   mv '<home>/.config/systemd/user/fleet-supervisor.service' '<home>/.apra-fleet-data.full-install.bak/'
   systemctl --user daemon-reload
   ```

e. Run the STAGED current installer (not the old binary, which predates the
   `--member` flags):

   ```bash
   chmod +x '<staged>' && '<staged>' install --member --llm <provider> --force
   ```

   ```powershell
   & '<staged>' install --member --llm <provider> --force
   ```

f. On the orchestrator, for every member on that Unix user run `update_member`
   with `fleet_install: "auto"`. Each member self-registers its own uuid on the
   new member install.

### What the automated replace-full does on Windows and with a supervisor

The automated path (`update_member` with `fleet_install: "auto"`) enforces the
following so the manual steps above are not needed in the common cases:

- **Locked installed exe.** On Windows an installed `apra-fleet.exe` that a
  running process has open cannot be deleted. Replace-full probes it up front
  (step 1b, refusal reason `exe-locked`) and `apra-fleet uninstall` checks it
  with retries before removing anything; both refuse with exit 1 and remedies
  while nothing has been deleted. Step 2 still runs from the backup copy of the
  binary. When uninstall runs from elsewhere, the probe opens the file
  read-write with no sharing, which fails with EBUSY / a sharing violation
  while any process runs the image. When uninstall runs from the installed exe
  itself (the usual case), that probe cannot tell its own handle from another's,
  so it instead refuses (`E-UNINSTALL-EXE-IN-USE`, naming the pids) when another
  `apra-fleet.exe` process runs that same path; a holder that is not an
  `apra-fleet.exe` process, or whose path cannot be read, is not detected there.
- **Idle supervisor.** An idle fleet-sprint supervisor is stopped in step 0,
  checked again, and restarted after the replacement. A live sprint makes the
  replacement refuse up front. Every rollback from step 2 onward begins with the
  supervisor stop and ends with its restart. If the old uninstall already
  removed the task or unit, the restart reports that as a note, not a failure.
  - *Linux stop.* The user unit is stopped, then `POST /api/shutdown` and a
    wait for `/api/health` to stop answering.
  - *Windows stop order.* The stop is graceful first: `POST /api/shutdown`
    (the supervisor treats an unsigned loopback caller as the local admin), then
    a wait of up to 30s for `/api/health` to stop answering. `schtasks /End` runs
    only if health still answers and the task is Running, followed by a wait of
    up to 5s. There is at most one `/End`, so a graceful exit is never undone by
    a forced one. The documented At-log-on task runs node directly with no
    respawn loop.
  - *Windows restart.* A supervisor counts as task-managed when the scheduled
    task exists in the root task folder, runs as the same user, and either its State is Running or `/api/health` reports an
    all-digit pid. The pid is only matched against a digit pattern and never put
    into a command; no process command line is read. Without the task the
    supervisor is treated as manually started. Replace-full restarts a
    task-managed supervisor with `schtasks /Run` even when the task is no longer
    Running, then waits up to 30s for `/api/health`; if the supervisor does not
    answer (e.g. a log-on task with no logon session over SSH), it reports the
    manual restart command instead of "restarted". Trade-off: a registered task plus a supervisor started by hand is
    restarted through the task.
  - *Console close.* On Windows the member client's auto-start lock holder
    listens for SIGHUP and SIGBREAK while it holds the lock, releasing it only
    if the lock still carries this process's pid and timestamp. It exits only
    when no other listener remains, so a host's own handler keeps control.
- **`claude mcp remove`** runs on Windows from an absolute path with argv, never
  through `cmd.exe`, so a `claude.cmd` planted in the working folder cannot run.

Known limit: the member-newer-than-orchestrator downgrade guard is not part of
this; `isMemberOutdated` still treats any version difference as outdated.

### Verify

- `<home>/.apra-fleet/bin/apra-fleet --version` shows the orchestrator version.
- `<home>/.apra-fleet/data/member-install.json` exists (a member install writes
  it before the auto-start step, so it is present even if the auto-start failed;
  the exit is then non-zero with `E-MEMBER-AUTOSTART`, and re-running step f
  retries). Exception: on a Mac where nobody is logged in at the screen (an
  install over SSH), launchd cannot load the auto-start yet. The install then
  succeeds with a warning: the auto-start loads at the next login, and until
  then a fleet client starts the server when it needs one.
- `apra-fleet call --member <uuid> --list-tools` lists the `kb_*` and `code_*`
  tools and none of `execute_*`, `register_*` or `credential_*`.
- `member_detail` with `refresh: true` shows `fleetMcp` `available`.

### Rollback

Where the backup is depends on who did the replacement:

- By hand (steps a-f above): `<home>/.apra-fleet-data.full-install.bak`, holding
  the data directory's contents, `fleet.key` and the old binary; the old data
  was moved to `<home>/.apra-fleet/data.replaced`.
- By `update_member` / `register_member` with `fleet_install: "replace-full"`:
  `<home>/.apra-fleet-replace-backup-<stamp>/` (`<stamp>` is UTC, e.g.
  `20261127T062401Z`, and the result names the directory), holding `data/`,
  `fleet.key` (only if the member had one), the old binary
  (`apra-fleet` / `apra-fleet.exe`) and, on Linux, `fleet-supervisor.service`
  if it was moved; the old data was moved to
  `<home>/.apra-fleet/data.replaced-<stamp>`.

First stop any running fleet-sprint supervisor: the reinstall below refuses with `E-FLEET-SE-RUNNING` while one runs.

Run `apra-fleet uninstall --force --yes` for the member install, then make
sure `<home>/.apra-fleet/data` holds the old data:
- `data/` was never moved aside (the failure came before the move, so there
  is no `data.replaced*` directory): keep it as it is. The backup was taken
  while the old server ran and may be torn.
- Otherwise, replace `data` with the moved-aside copy.
- Only when neither exists, copy the backup's `data/`.

Restore `fleet.key` to `<home>/.apra-fleet/fleet.key` if the backup has one
and the member has none, then reinstall the PREVIOUS version from the binary copy in the
backup, e.g.
`'<home>/.apra-fleet-replace-backup-<stamp>/apra-fleet' install --llm <provider> --force`
(`apra-fleet.exe` on Windows). If the failure came
before the uninstall, just run `'<home>/.apra-fleet/bin/apra-fleet' start`.

### Evidence

Done by hand on a Linux member and an Intel Mac member on 2026-10-05; both ended
with `session_stats` showing kb 1 / code 1.

## Customizing model tier mapping

By default, each provider maps the three tiers (`cheap`, `standard`, `premium`)
to hardcoded model names. You can override any of these per-provider by creating
a `config.json` file in the Fleet data directory:

```
~/.apra-fleet/data/config.json
```

If you set `APRA_FLEET_DATA_DIR`, the file lives at
`$APRA_FLEET_DATA_DIR/config.json` instead.

**Schema example:**

```json
{
  "providers": {
    "agy": {
      "modelMapping": {
        "cheap":    "gemini-4-hydrogen-medium",
        "standard": "gemini-4-neon-high",
        "premium":  "gemini-4-neon-xhigh"
      }
    },
    "claude": {
      "modelMapping": {
        "cheap": "claude-haiku-4-5",
        "premium": "claude-opus-4-7"
      }
    }
  }
}
```

Provider keys: `claude`, `codex`, `copilot`, `agy`, `opencode`. Tier keys:
`cheap`, `standard`, `premium`. All fields are optional -- omitted tiers fall
back to the provider's built-in default.

**Precedence:** per-member override (`update_member --model-cheap/standard/premium`)
> user config > hardcoded provider default.

If the file is missing, Fleet proceeds with built-in defaults. If the JSON is
malformed, Fleet logs a warning to stderr and ignores the file.

## Self-update

Update the fleet binary to the latest release:

```bash
apra-fleet update
```

This checks the latest GitHub release, downloads the installer for your
platform, and re-runs it automatically. The server restarts with the new
binary. If you are already on the latest version it reports so and exits.
Every provider recorded in `install-config.json` is refreshed in that one run
when they share the same `--skill` and `--workflows` modes; a provider
installed with other modes is named, with the `apra-fleet install` command
that refreshes it. Full detail: [docs/features/update.md](features/update.md).

### Stopping a running server before an overwrite install

`install --force` (and `update`, which drives the same path) must stop the
currently-running server before copying the new binary over the installed
path, since the OS refuses to overwrite a binary that is still mapped into a
running process. A single termination signal followed by a fixed delay is not
reliable: a singleton that is mid-request can take longer to exit than an
arbitrary fixed sleep, and a copy attempted before it actually exits fails
outright and leaves the old server running.

The install path instead polls process liveness over a bounded grace window
after the initial termination signal, and escalates to a harder kill signal
if the process is still alive once that window elapses, polling again over a
second (shorter) window before giving up. The binary copy is only attempted
once the old process is confirmed gone. Symmetrically, the "stopped running
server" success message is gated on that same confirmation rather than
printed unconditionally -- if the process is still detected running after
both the initial signal and the escalation, install reports a clear error
(with the manual kill command for the platform) and exits non-zero instead of
proceeding into a copy that would fail anyway or claiming success it can't
back up.

**A launchd/systemd/Windows-service-managed server defeats a pkill-first
approach entirely**, not just slows it down. On macOS, the LaunchAgent
installed for the server (`~/Library/LaunchAgents/com.apra-fleet.server.plist`)
is registered with `KeepAlive` set for a non-successful exit, so the service
manager relaunches the server (as a new PID) the instant a `SIGTERM`/
`SIGKILL` reaches it -- signalling the process by name after that point
cannot win the race, since the pid it is tracking is already stale, and a
liveness poll racing the relaunch would report the same "could not stop the
running server" failure no matter how long the grace windows are.

`install --force` avoids this by stopping the registered **service** first,
never signalling the bare process as the first move: it snapshots the
currently-running apra-fleet pids *before* touching anything, then (when a
service is registered) calls the platform `ServiceManager.stop()` for a
graceful shutdown, and only escalates to a direct kill signal if a poll
afterward still finds a process alive **with the same pid it snapshotted
before stopping** -- i.e. nothing relaunched and there is no supervisor race
to lose. If a pid appears that was not in the original snapshot, that is
conclusive evidence of a supervisor relaunch (not a process refusing to
die), and install reports it as exactly that, with the platform's service-
stop command, instead of retrying a signal against a name that will keep
being relaunched forever. The server's own log corroborates this case with
consecutive startup lines under a different PID each time a kill was
attempted. Killing the process without first stopping its service
registration is still not a valid workaround for any code path that has to
solve this problem elsewhere -- it reproduces the exact race above.

If the guard stopped a registered service to win the copy, install restarts
that service again once the new binary is in place -- the stop above exists
only to release the file lock for the overwrite, not to leave the operator's
previously-running server down. This restart is conditional on the service
having actually been stopped by this guard; a plain `apra-fleet install`
run that never touched a running service does not attempt to start one that
was never asked to stop.

### Replaying the npm-publish smoke step locally with an unrelated server running

CI's "Pack + install into a clean temp prefix (fleet-sprint smoke test)" step
packs the CLI and installs it into an isolated, throwaway prefix. That step
(and any local replay of it) is safe to run even while an unrelated
apra-fleet server is already up on the same machine, because the
running-process guard is scoped to the install being performed rather than
to any apra-fleet process anywhere on the OS: it only fires when the running
server's data dir matches the data dir this install targets, or when the
running executable it detects lives under the install prefix being written
(the ETXTBSY case). A server running against a different data dir and a
different install prefix does not trip it.

To replay the step locally, isolate the install the same way CI does by
pointing these env vars at throwaway locations before running
`apra-fleet install`:

- `HOME` (or `USERPROFILE` on Windows) -- so the default data dir and install
  prefix resolve under a temp directory instead of your real home.
- `APRA_FLEET_DATA_DIR` -- overrides the data dir directly if you want it
  separate from `HOME`.
- The install prefix (where the packed CLI is installed) -- point it at a
  clean temp directory distinct from any prefix an existing server was
  installed into.

`install --force` is not needed for this replay, and must not be used just
to kill an unrelated apra-fleet server -- `--force` exists to stop the
server that owns the install being overwritten, not to clear the machine of
unrelated servers so a differently-scoped install can proceed. As long as
the data dir and install prefix are isolated from any running server, a
plain `apra-fleet install` (no `--force`) completes without the guard
firing.
