# Apra Fleet MCP Tools Reference

Reference for the Model Context Protocol (MCP) tools provided by the `apra-fleet` server.
All tools are registered in `src/services/tool-registry.ts`; each tool's parameter
schema lives in `src/tools/<tool>.ts`.

Section 0 indexes every registered tool. Sections 1-4 go into depth on the
most commonly used ones; for the rest, the tool's own MCP description and its
schema file are the reference.

## Member identification

Every member-scoped tool accepts the same pair of optional identifier fields
(`src/utils/resolve-member.ts`):

| Name | Type | Description |
|------|------|-------------|
| `member_id` | string | UUID of the member. Takes precedence when both are given |
| `member_name` | string | Friendly name of the member. Use when the UUID is not known |

Exactly one of the two must be supplied. The per-tool parameter tables below list
this pair as "member identifier" rather than repeating it.

---

## 0. Tool index

**Member lifecycle:** `register_member`, `list_members`, `update_member`,
`remove_member`, `get_member_model_pricing`, `member_reservation`,
`dolt_push_mutex`, `child_id_allocator`.

**Files:** `send_files`, `receive_files`.

**Execution:** `execute_prompt`, `execute_command`, `stop_prompt`, `monitor_task`.

**Authentication and git:** `provision_llm_auth`, `setup_ssh_key`, `setup_git_app`,
`provision_vcs_auth`, `revoke_vcs_auth`, `vcs_credential_exec`, `provision_kb_auth`.

**Status and maintenance:** `fleet_status`, `fleet_snapshot`, `member_detail`, `session_stats`,
`query_errors`, `session_record`, `update_llm_cli`, `shutdown_server`, `version`, `compose_permissions`, `cloud_control`.

**Credential store:** `credential_store_set`, `credential_store_list`,
`credential_store_update`, `credential_store_delete`. For defaults and re-setting, see
[Storing and re-setting a secret](secret-variables.md#storing-and-re-setting-a-secret).
The re-set rule is shared with `apra-fleet secret --set`; the result text says when
existing restrictions were kept and when an already-passed expiry was dropped.
A secret generated on
demand is a [live secret](knowledge-layer.md#live-secrets): CLI-only to register,
and these tools refuse its name. A secret bound to a live secret cannot be deleted
until that live secret is (`secret '<name>' is in use by: <live secrets>`).

**Messaging:** `send_email`, `send_message`, `report_status`, `respond_to_message`.
`send_message` with `probe: true` sends nothing and reports whether a session
holds the target (`connected`) and can receive channel messages
(`channel_capable`; for `orchestrator`, a Claude Code session launched with
`--dangerously-load-development-channels`).

**Code intelligence:** `code_graph`, `code_impact`, `code_query`, `code_context`,
`code_map`, `code_flow`, `code_tests`.

**Knowledge bank:** `kb_capture`, `kb_query`, `kb_list`, `kb_context`,
`kb_session_prime`, `kb_invalidate`, `kb_harvest`, `kb_promote`, `kb_feedback`,
`kb_freshness_sweep`, `kb_import`, `kb_export`, `kb_setup`, `kb_stats`,
`kb_capabilities`,
`kb_reconcile_prefilter`, `kb_resolve_contradiction`.

The knowledge-bank family is described in
[knowledge-layer.md](knowledge-layer.md).

### Optional `repo_folder` input (scope from a parent folder)

Six kb tools and all nine code tools accept an optional `repo_folder` input to
choose the repository per call. This is needed when the client is opened in a
folder holding several repositories.

**Supported tools:** `kb_query`, `kb_context`, `kb_session_prime`, `kb_capture`,
`kb_feedback`, `kb_capabilities`, `code_graph`, `code_impact`, `code_query`,
`code_context`, `code_map`, `code_flow`, `code_tests`, `code_reindex`,
`code_status`.

**What it accepts:** a folder path, absolute or relative to a folder the client
opened (via `roots/list`). Fleet validates that it lies inside an opened root
(accounting for symlinks) and is a git repository.

**Result table:**

| Case | Result |
|---|---|
| Omitted | Exactly today's behaviour |
| A folder in a repository under an opened folder (the folder itself or any subfolder of it), with an origin | The call is scoped to that repository's top level, spelled as its real path |
| The opened folder itself, in a repository with an origin | Allowed; the same repository as omitting it when only that folder is open |
| Missing, not a folder, outside every opened folder (including through `..`, another drive, a network path, a symlink or a junction), or a relative path that exists under two opened folders | `E-REPO-FOLDER-INVALID` |
| A folder below the opened one that only belongs to the repository around the opened folder (a plain subfolder, an empty submodule, a broken `.git`) | `E-REPO-FOLDER-INVALID`, naming both folders |
| In no git repository | `E-SELF-NOT-A-REPO` |
| Repository without an origin | kb tools: `E-SELF-NO-REMOTE`. code tools: allowed |
| Member session, or any other kb tool | `E-REPO-FOLDER-UNSUPPORTED` |
| The client offers no usable roots (none, or none on this host) | `E-REPO-FOLDER-UNSUPPORTED`; the server's working folder is never used instead |

**How paths are resolved:** all file paths in the same call (`files`, `source_files`,
`source_file`, `session_files`, `file_path`) are resolved relative
to the chosen repository's top level.

**Reply line:** a successful call that passed `repo_folder` gains one extra text
item: `Repository: <host/path> (<folder>)`.

**What is not forwarded:** fleet removes `repo_folder` before handlers run, so it
never reaches remote services.

For complete details, see [knowledge-layer.md](knowledge-layer.md#optional-repo_folder-input-scope-from-a-parent-folder) and
[code-intelligence-providers.md](code-intelligence-providers.md#code-scoped-repository-selection-with-repo_folder).

---

## 1. Lifecycle Tools

Tools that manage the fleet roster -- adding, listing, updating, and removing members.

### `register_member`

Registers a new machine as a fleet member. This is the entry point for every member -- nothing else works until a member is registered.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `friendly_name` | string | yes | Human-readable label (e.g. "web-server"). Letters, numbers, dots, dashes, underscores; 1-64 chars |
| `member_type` | `"local"` \| `"remote"` | no | Default: `"remote"`. Use `"local"` for same-machine members |
| `host` | string | remote only | IP or hostname of the remote machine. Optional for cloud members (auto-resolved from AWS when running) |
| `port` | number | no | SSH port, default 22 |
| `username` | string | remote only | SSH username. Spaces are allowed - the value is passed to SSH, never shell-interpolated |
| `auth_type` | `"password"` \| `"key"` | remote only | Authentication method. Cloud members default to `"key"` |
| `password` | string | conditional | SSH password. Omit for out-of-band entry (a prompt opens in a separate terminal). Supports the `{{secret.NAME}}` credential-store token |
| `key_path` | string | conditional | Path to SSH private key. Also used for cloud instance lifecycle |
| `work_folder` | string | yes | Working directory on the target machine. For remote members, must be a fully-qualified/absolute path (e.g. `/home/bella/repo` or `C:\Users\bella\repo`) -- `~` and relative paths are rejected |
| `llm_provider` | `"claude"` \| `"codex"` \| `"copilot"` \| `"agy"` \| `"opencode"` \| `"none"` | no | Default: `"claude"`. `"none"` is a plain command executor: `execute_prompt` is rejected for such members, use `execute_command` |
| `model_cheap` / `model_standard` / `model_premium` | string | no | Pick a model per tier from the curated lists in `src/cli/config.ts` |
| `model_tiers` | object | no | Free-form per-tier model map (`{cheap, standard, premium}`), e.g. `"ollama/qwen3-coder:30b"`. The tiers you list are the tiers this member serves (fleet-sprint routes by them); a one-entry map serves only that tier. A direct dispatch of another tier runs the nearest served tier (round down first, then up). For a partial map the result adds a `Serves: <tiers>` line. Stored as declared |
| `unattended` | `"false"` \| `"auto"` \| `"dangerous"` | no | Permission mode for unattended execution. Default interactive (`"false"`) |
| `category` | string | no | Group label used to group devices in status output (max 64 chars) |
| `tags` | string[] | no | Free-form labels, max 10 tags of max 64 chars each. Used by `list_members` filtering and `compose_permissions` |
| `git_access` | `"read"` \| `"push"` \| `"admin"` \| `"issues"` \| `"security"` \| `"full"` | no | Git access level for this member |
| `git_repos` | string[] | no | Repositories this member may access (e.g. `["Apra-Labs/ApraPipes"]`) |
| `vcs_provider` | `"github"` \| `"bitbucket"` \| `"azure-devops"` \| `"none"` | no | VCS provider this member pushes to and opens PRs against. Omit to auto-detect it from the member's git `origin` remote (see step 8b below); pass `"none"` to declare the member deliberately has no VCS provider and suppress the warning |
| `code_intel_provider` | `"codebase-memory"` \| `"gitnexus"` \| `"none"` | no | Code-intelligence provider. Defaults to the fleet-wide config |
| `shell` | `"gitbash"` \| `"pwsh7"` \| `"powershell5"` | no | Override the probed Windows shell. Ignored for non-Windows members. See [windows-shell-selection.md](windows-shell-selection.md) |
| `unreservable` | boolean | no | Mark the member as never exclusively reservable so several sprints can share it |
| `cloud_provider` | `"aws"` | no | When set, `cloud_instance_id` and `key_path` are required |
| `cloud_instance_id` | string | conditional | EC2 instance id matching `i-[0-9a-f]{8,17}` |
| `cloud_region` | string | no | AWS region, default `us-east-1` |
| `cloud_profile` | string | no | AWS CLI profile name |
| `cloud_idle_timeout_min` | number | no | Minutes of inactivity before auto-stop (1-1440, default 30) |
| `cloud_activity_command` | string | no | Custom workload-detection command; must print `busy` or `idle` |

**What it does, step by step:**

1. **Validates required fields** -- remote members must have `host`, `username`, and `auth_type`. Local members skip all SSH fields.
2. **Duplicate folder check** -- rejects if another member already uses the same folder on the same device (same host for remote, same machine for local).
3. **Tests connectivity** -- remote members get an SSH connection test with latency measurement. Local members always pass (they're on the same machine).
4. **Detects OS** -- remote members run `uname -s` and `cmd /c ver` to determine Linux/macOS/Windows. Local members read `process.platform` directly.
5. **Checks provider CLI** -- runs `<provider> --version` (e.g. `claude --version`, `codex --version`) to verify the LLM CLI is installed and capture the version.
6. **Auth test (remote only)** -- for Claude members, runs a quick `claude -p "hello"` to verify authentication. For non-Claude providers, the version check from step 5 serves as the CLI availability check; auth is verified separately via `provision_llm_auth`. Skipped for local members since they inherit the current session's auth.
7. **Creates working folder** -- `mkdir -p` (or equivalent) on the target.
8. **Provisions role-agent files (remote only)** -- hashes the canonical set of PM role-agent files (planner, doer, reviewer, etc., plus `_shared/` and `schemas/`) against what is already on the remote box and uploads anything missing or stale. Skipped for local members (they share the operator's home directory) and for providers with no agents directory (copilot). A provisioning failure is reported as a warning but never blocks registration.
8b. **Resolves the VCS provider** -- an explicit `vcs_provider` always wins and skips this step entirely. Otherwise the member's git `origin` remote is read (best effort) and its host mapped to a provider: `github.com` -> `github`, `bitbucket.org` -> `bitbucket`, `dev.azure.com` / `*.visualstudio.com` -> `azure-devops`. On success the result carries `VCS Provider: <provider> (auto-detected from origin)`. On failure (no git repo in the work folder yet, or an unrecognized host) registration still SUCCEEDS -- the common flow is to register a member and clone into its work folder afterwards -- but a loud warning is emitted saying the member will be UNABLE to push or open a PR until a provider is set. Members with `llm_provider: "none"` never dispatch an agent and are exempt. A GitHub Enterprise host has no fixed domain and is never auto-detected: register those with an explicit `vcs_provider`.
8c. **Creates the agy project (agy only)** -- for a reachable agy member, runs `agy --new-project` once to create the member's own agy project and records its id as `agyProjectId`; if that fails the member is NOT registered. See [agy-provider.md](agy-provider.md).
9. **Persists** -- saves the member to `~/.apra-fleet/data/registry.json` with a generated UUID, including the `llmProvider` and `vcsProvider` fields.

**Output:** Member ID, name, type, OS, folder, auth method, LLM provider, VCS provider, latency, agent-file provisioning result, and any warnings (e.g. CLI not found, auth failed, VCS provider undetermined).

**Failure modes:**
- SSH connection fails: member is NOT registered, error returned
- Duplicate folder: member is NOT registered
- Claude CLI missing: member IS registered, but with a warning
- VCS provider undetermined: member IS registered, but with a loud warning (it cannot push or open a PR until one is set -- call `provision_vcs_auth` with an explicit `provider` (this also records `vcsProvider` as a side effect of provisioning credentials), or call `update_member` with `vcs_provider` set to record the provider directly without provisioning credentials. Re-registering the same folder path is rejected as a duplicate registration, so it is NOT a remedy. fleet-sprint's dispatch-time fallback can also heal it automatically once a git remote exists)

### `list_members`

Lists all registered fleet members with their details.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `format` | `"compact"` \| `"json"` | no | Default `"compact"`. `"json"` returns structured data |
| `tags` | string[] | no | Filter to members that have ALL the listed tags (AND semantics). Omit to return all members |

**What it does:**

Reads the registry and formats every member into a display block showing: ID, type (local/remote), host (remote only), OS, LLM provider, folder, auth type (remote only), session ID, created date, and last used date.

**Output:** Formatted list. Shows "No members registered" if the fleet is empty.

`"json"` also carries `modelTiers` per member: its `model_tiers` as declared (the tiers it serves), or `null` (every tier). fleet-sprint reads it at launch for tier routing.

### `update_member`

Modifies an existing member's registration. All fields except `member_id` are optional -- only provided fields are changed.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `friendly_name` | string | no | New display name |
| `host` | string | no | New host (remote only) |
| `port` | number | no | New SSH port (remote only) |
| `username` | string | no | New SSH username (remote only) |
| `auth_type` | `"password"` \| `"key"` | no | New auth method (remote only) |
| `password` | string | no | New password (encrypted before storage). Omit to trigger out-of-band entry. Supports `{{secret.NAME}}` |
| `rotate_password` | boolean | no | Re-open the out-of-band password prompt for a member already on password auth. Ignored unless `auth_type` is password |
| `key_path` | string | no | New private key path |
| `work_folder` | string | no | New working directory. For non-local (remote/relay) members, must be a fully-qualified/absolute path -- `~` and relative paths are rejected |
| `llm_provider` | `"claude"` \| `"codex"` \| `"copilot"` \| `"agy"` \| `"opencode"` | no | Switch LLM backend |
| `unattended` | `"false"` \| `"auto"` \| `"dangerous"` | no | Permission mode for unattended execution; `"false"` resets to interactive prompts |
| `icon` | string | no | Override the auto-assigned icon (named alias such as `blue-circle`, or a raw emoji) |
| `category` | string | no | Group label; empty string clears it |
| `tags` | string[] | no | Replaces existing tags; empty array clears them (max 10 tags, 64 chars each) |
| `git_access`, `git_repos` | - | no | Same shape as `register_member` |
| `vcs_provider` | `"github"` \| `"bitbucket"` \| `"azure-devops"` \| `"none"` | no | Directly set (override) this member's VCS provider. An explicit operator value, never auto-detected -- use to correct a wrong auto-detect from `register_member`, or to set the provider without provisioning credentials. `"none"` clears it |
| `model_cheap` / `model_standard` / `model_premium` / `model_tiers` | - | no | Same shape as `register_member` |
| `code_intel_provider` | `"codebase-memory"` \| `"gitnexus"` \| `"none"` | no | Switch code-intelligence provider |
| `shell` | `"gitbash"` \| `"pwsh7"` \| `"powershell5"` | no | Override the probed Windows shell |
| `unreservable` | boolean | no | Make the member shareable across sprints |
| `cloud_region` / `cloud_profile` / `cloud_idle_timeout_min` / `cloud_activity_command` | - | no | Cloud settings; pass an empty string to clear `cloud_activity_command` |
| `fleet_install` | `"auto"` \| `"skip"` \| `"replace-full"` | no | `"auto"`: for a remote member, installs or upgrades its own apra-fleet when missing or older (build-aware) even when nothing else changed, then self-registers and verifies; an install/upgrade that ran (or an install that only now became available) also adds the member apra-fleet tool rules to a claude member's permission allow-list through `compose_permissions` grant mode, keeping its role and grants (a `NOTICE` says so; a failure is a `WARNING`); a local member gets only the MEMBER-session probe; the result carries the `fleetMcp` line. `"skip"`: never installs (a refresh triggered by another change runs with install off). Omitted: install only on a provider change. A member whose apra-fleet lacks the member-install marker is not touched and records `full-install-running` (see docs/member-fleet-mcp-wiring.md). `"replace-full"`: everything `"auto"` does, plus an explicit opt-in to REPLACE such an unmarked (full) install with a member install. Allowed only when the marker probe answers cleanly "absent" on a working install; a marker probe failure refuses with no destructive command (`probe-failed`). The installer is fetched and staged first; then, each command built per member OS/shell (POSIX shells get the command as base64 + `eval`, PowerShell as `-EncodedCommand`, so no shell or sshd quoting layer can drop the arguments): (-1) the staged installer's read-only `fleet-se-check` (the install guard's own detection: supervisor `/api/health` on the default and logged ports, live sprint locks): a live sprint refuses before anything is stopped with `fleet-se-running`; an idle supervisor (no sprint) is stopped first -- on Windows its `ApraFleetSupervisor` scheduled task is ended (`schtasks /End`) when that is what runs it, on linux the `fleet-supervisor` user unit is stopped when active, then `POST /api/shutdown` on its port (Content-Type application/json, body `{}`) and a wait for the port to close -- and the check runs again: still running refuses with `fleet-se-running` before anything destructive (the detail names the restart). The supervisor stays stopped through steps 0-5 and, after the version check, is restarted the way it ran (`schtasks /Run`, or the unit file put back, enabled and started); one started by hand, or a restart that fails, is reported in `fleetMcp.replacedFullInstall.notes` with what to run (a warning, not a failed replacement); (0) `<home>/.apra-fleet/bin/apra-fleet stop`, then `status` must report `State: stopped` (running, unresponsive, empty or unknown output all refuse), else the call refuses before any change with `stop-failed` (it names `stop`/`status` to run by hand and the `start` that undoes it); (1) copy `<home>/.apra-fleet/data`, `<home>/.apra-fleet/fleet.key` and the old `apra-fleet` binary into `<home>/.apra-fleet-replace-backup-<UTC stamp>`; (1b) Windows members only: the installed `apra-fleet.exe` is opened read-write exclusively (the file is not changed) to prove no other process holds it; a holder (a server or fleet-sprint supervisor started from that exe), or a check that cannot confirm it is free, refuses before the uninstall with `exe-locked` (nothing uninstalled; the detail names the backup and the `start` that brings the server back); (2) `<backup>/apra-fleet uninstall --force --yes` with the BACKUP copy of the installed binary (a running exe cannot delete itself on Windows); (3) linux: stop and disable the `fleet-supervisor` user unit if its unit file exists, move the file into the backup, `daemon-reload`; (4) move `data` aside to `<home>/.apra-fleet/data.replaced-<stamp>`; (5) run the staged current installer `install --member --llm <provider> --force`; then self-register and write the per-folder MCP entry as `"auto"` does. The `fleetMcp` line and `fleetMcp.replacedFullInstall` report what was removed, the backup path and the new version. A failure records `replace-failed` naming the failed step and, from step 2 on, the rollback commands; the rollback reinstalls the PREVIOUS version from the binary copy in the backup (`<backup>/apra-fleet install --llm <provider> --force`), never from the newly staged installer, and the hint names that version; with a supervisor stopped in step 0, every rollback sequence from step 2 on begins with the supervisor stop (the old binary's install refuses with E-FLEET-SE-RUNNING while one runs) and ends with its restart, and the detail says the order matters. A marked install is upgraded as with `"auto"` (no replace). `register_member` accepts the same value |

**What it does:**

1. Looks up the member by ID.
2. If the member is not local and `work_folder` is provided, rejects it up front unless it is a fully-qualified/absolute path.
3. If `work_folder` is changing, runs the duplicate folder check (same logic as `register_member`) -- rejects if the new folder is already in use by another member on the same device. The check excludes the current member's own ID so "updating to the same folder" doesn't falsely trigger.
4. Encrypts password if provided (AES-256-GCM).
5. Switching `llm_provider` to `agy` first creates the member's own agy project (`agyProjectId`); if that fails the member is NOT updated.
6. Applies updates and persists to registry.
7. **Re-provisions role-agent files (remote only)** -- same hash-diff-and-upload check as `register_member`, so a member that was registered before an agent file was added or changed picks it up. Skipped for local members and providers with no agents directory (copilot); a provisioning failure is returned as a warning and does not fail the update.

**Output:** Updated member details.

**Note:** This tool does NOT re-test SSH connectivity or re-detect the OS. It's a metadata update only. If you change the host or credentials, subsequent tool calls will use the new values.

### `remove_member`

Unregisters a fleet member and cleans up its connection.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `force` | boolean | no | Default `false`. Remove even if the member is currently busy |

**What it does:**

1. Looks up the member.
2. **Best-effort auth cleanup (remote members only)** -- a local member shares the operator machine, so nothing is removed from it. For a remote member that is reachable, only what the fleet itself delivered is removed: the credential files and auth env vars that `provision_auth` recorded on the member (`llmAuthDelivered`), and every git credential helper the member holds. A member with no delivery record (registered by an older release, or never provisioned) keeps its LLM credentials and the result says so. On POSIX the auth env var is removed only from profile lines carrying the `# apra-fleet-managed` marker (a hand-written export stays and the result says so); on Windows the User environment variable has no marker, so the delivery record is the gate. If another registered member runs as the same host and user, nothing host-wide is removed (see below). If the member is offline, a warning is returned but the removal still proceeds.
3. **Best-effort agy project cleanup (agy only)** -- deletes the member's agy project file on its machine unless another member shares the same `agyProjectId`; failures are returned as warnings.
4. **SSH key revocation (remote members, fleet-generated keys only)** -- if the member was registered with a key the fleet generated (`setup_ssh_key`, stored in the fleet keys dir), that key's line is removed from the member user's `authorized_keys` and, on a Windows administrator account, from `ProgramData\ssh\administrators_authorized_keys`. The key is left authorized when another registered member on the same host and the same username still uses it; the result says which member. A user-supplied `key_path` (a key the fleet did not generate) is never removed from `authorized_keys`. If the fleet `.pub` file is not a complete ssh-rsa (2048+ bits), ssh-ed25519, ecdsa or sk- public key (empty, truncated, type only, a certificate), nothing is sent and `authorized_keys` is left untouched; the result warns.
5. Calls `strategy.close()` -- for remote members, this closes the pooled SSH connection. For local members, this is a no-op.
6. Deletes the local key pair of a fleet-generated key only when no other registered member uses it; a user-supplied key file is never deleted.
7. Removes the member from the registry file.

**Shared host and user:** several members can run as one OS user on one host, so credentials on the host belong to all of them. When another registered member runs as the same host and user, `remove_member` issues no credential-file removal, no env-var unset and no legacy VCS revoke, and the result names the member that shares the host.

**Output:** Confirmation message with member name and ID. Includes notes (e.g. a shared key left authorized, and why) and warnings if something could not be cleared (e.g. member was offline).

**Note:** This does NOT delete the working folder on the target machine.

### `shutdown_server`

Gracefully shuts down the MCP server process. Since MCP servers communicate over stdio, the server cannot self-restart -- the client owns the process lifecycle.

**Parameters:** None.

**What it does:**

1. Closes all pooled SSH connections.
2. Exits the process after a short delay (allowing the response to be sent).

**Usage:** Call this tool, then run `/mcp` to start a fresh instance with the latest code. Primarily useful during development when code changes need to be picked up.

---

## 2. Work Tools

The core workflow tools -- pushing files to members, running Claude prompts, and managing conversation sessions.

### `send_files`

Uploads local files to a member's working directory.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `local_paths` | string[] | yes | Array of local file paths to upload |
| `dest_subdir` | string | no | Destination subdirectory relative to the member's `work_folder`. Defaults to the work-folder root. Paths that escape `work_folder` are rejected |
| `substitutions` | object | no | Map of token name to replacement value. Every `{{name}}` occurrence in each file is replaced before transfer. Keys must match `[A-Za-z_][A-Za-z0-9_]*`; a missing token fails the call with no files written; extra keys are ignored; values are never logged |

**What it does:**

1. Looks up the member.
2. Calls `strategy.transferFiles()`:
   - **Remote members:** uploads via SFTP (creates remote directories recursively, then uses `sftp.fastPut()` for each file).
   - **Local members:** uses `fs.copyFileSync()` to copy files to the target folder. Creates the destination directory with `fs.mkdirSync({ recursive: true })` if needed.
3. Updates the member's `lastUsed` timestamp.

**Output:** Lists successfully uploaded files and any failures with error messages. Shows the remote destination path.

**Behavior details:**
- Files are placed flat in the destination -- only the basename is used, not the full source path structure.
- If `dest_subdir` is provided, files go to `{workFolder}/{dest_subdir}/`.
- Each file is transferred independently -- one failure doesn't stop the others.

### `receive_files`

Downloads files from a member into a local directory. The mirror of `send_files`.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `remote_paths` | string[] | yes | Paths on the member to download. Relative paths resolve from `work_folder`; absolute paths must stay inside `work_folder` or are rejected |
| `local_dest_dir` | string | yes | Local directory to write the downloaded files into |

Always batch multiple files into a single call rather than invoking the tool once
per file.

### `execute_prompt`

Runs an LLM prompt on a member. This is the primary tool for doing actual work across the fleet. The tool respects each member's `llm_provider` setting -- the correct CLI is invoked automatically.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `prompt` | string | yes | The prompt text to send to the LLM agent |
| `session_id` | string | no | Shorthand for explicit session resume; equivalent to `resume: "<session_id>"` and takes precedence over `resume` |
| `resume` | boolean \| string | no | Default: `true`. `true` continues the member's most recently stored session if one exists; a stored session recorded by a different server build (for example before an upgrade) is not resumed -- a fresh session starts and a warning is logged. A string value is an explicit session id to resume instead -- used when a caller must target one specific prior session rather than "whatever the member last used" (e.g. a retry that must reattach to the exact session that produced a prior failed attempt). An explicit-id resume that the provider reports as not found is terminal for that dispatch, not silently retried as a fresh session -- callers needing a fallback must re-dispatch with `resume: false` themselves. |
| `fork` | boolean \| string | no | Default: unset. Branches a NEW session from an existing one instead of continuing it in place -- mirrors `resume`'s shape, but the source session is left untouched and the dispatch gets a distinct new session id seeded from the source's context. `true` forks the member's stored last session (best-effort: a stale/unknown stored session logs a warning and falls back to a plain fresh session, never a hard error). A string value forks exactly that source session id (explicit: an unknown/expired source is a TERMINAL `session_not_found`, no LLM call, no fresh-session fallback). Mutually exclusive with `resume` (any non-default value) and with `session_id` -- specifying `fork` together with either is rejected as a validation error before member resolution or any LLM call. Requires a fork-capable provider; a `fork` request against a provider that does not support fork-mode dispatch is rejected with `reason: "fork_unsupported"` and no LLM call, never silently downgraded to a plain resume/fresh dispatch. |
| `timeout_s` | number | no | Default: 300 (5 min). **Inactivity timeout** -- resets on every output chunk; kills the session only when silent for this many seconds |
| `max_total_s` | number | no | Default: none. **Hard ceiling** -- kills the session after this total elapsed time in seconds regardless of activity |
| `model` | string | no | Model to use. Pass a tier name (`premium`, `standard`, `cheap`) or a provider-specific model ID. Defaults to `standard` tier when omitted. |
| `max_turns` | number | no | Max turns for Claude (1-500, default 50). Ignored by providers that have no turn limit |
| `fail_on_permission_denial` | boolean | no | Strict permission handling (default false). `true`: a tool call the member CLI refused fails the dispatch with `reason: "permission_denied"` (see Error handling). Omitted: a complete Claude reply succeeds with the refusals in `permissionWarning`; AGY refusals still fail. fleet-sprint passes `true` |
| `substitutions` | object | no | Map of token name to replacement value. Replaces `{{name}}` patterns in the prompt before staging on the member. Keys must match `[A-Za-z_][A-Za-z0-9_]*`; a missing token fails the call with no CLI invoked; values are never logged |
| `agent` | string | no | Agent name to activate. Claude uses `claude --agent <name>`; AGY uses `agy --agent <name>`. Codex has no `--agent` flag, so the session is told to read and follow `.codex/agents/<name>.toml` (project, then Codex home) first. The agent file must exist at the provider-specific project or home path or the call is rejected |
| `sprint_id` | string | no | Identity of the sprint issuing the dispatch, compared against the server-side member reservation instead of the `APRA_FLEET_SPRINT_ID` env var |
| `expected_context_tokens` | number | no | Estimated tokens this dispatch adds to the session's context. Checked against remaining headroom before the LLM is invoked; too little headroom rejects with `insufficient_context_headroom` and no spawn |
| `context_size` | `"S"` \| `"M"` \| `"L"` | no | Size-bucket shorthand for `expected_context_tokens`, mapped via `contextAdmission.sizeBucketTokens` in `config.json`. Ignored when `expected_context_tokens` is set |
| `kb_off` | boolean | no | Knowledge-bank-off dispatch, for a sprint launched with `kb=off` (fleet-sprint passes it then). The dispatched session is denied every `kb_*` tool where the provider CLI has a per-dispatch deny flag (claude `--disallowedTools`). On the dispatching server, for exactly the duration of the call, member sessions opened for the member (not engine-origin ones; local members only, since a remote member's session uses its own server) list no `kb_*` tools, and a `kb_*` call from one is refused with `E-KB-OFF` naming the sprint (`sprint_id`). A remote member on a provider without a deny flag is not gated: the server logs a WARN. Cleared when the call ends, however it ends. The marker is per member, not per session: any other non-engine session on that member, such as an operator's interactive session, is affected too |

**Provider-specific behavior:**

| Aspect | Claude | Codex | Copilot | OpenCode | AGY |
|--------|--------|-------|---------|----------|-----|
| CLI invocation | `claude -p "..." --output-format json` | `codex exec "..." --json` | `copilot -p "..."` | `opencode run` | `agy --add-dir <folder> --project <agyProjectId> --output-format json` |
| `max_turns` | `--max-turns N` (default 50) | Not available (ignored) | Not available (ignored) | Not available (ignored) | Not available (ignored) |
| Skip permissions | `--dangerously-skip-permissions` | `--sandbox danger-full-access --ask-for-approval never` | `--allow-all-tools` | `--dangerously-skip-permissions` | `--dangerously-skip-permissions` |
| Session resume | `--resume <session_id>` | positional `resume` | `--continue` | `--session <id>` or `--continue` | `--conversation <id>` or `--continue` |
| Role-agent files | `~/.claude/agents` | none | none | `~/.config/opencode/agents` | `~/.gemini/antigravity-cli/agents` |

Members registered with `llm_provider: "none"` have no LLM CLI at all; `execute_prompt`
is rejected for them and `execute_command` should be used instead.

**Unattended execution:** Use `update_member(unattended='auto')` or `update_member(unattended='dangerous')` to control permission bypass. The schema is strict -- passing unknown fields returns a validation error.

**What it does:**

1. Looks up the member by ID and resolves its LLM provider (`getProvider(agent.llmProvider)`). On the first dispatch to a remote member since the server started, it also checks that member's role-agent files (planner, doer, reviewer, etc.) are current and re-provisions any missing or stale ones before proceeding -- this is what carries an already-registered member's agent files forward after an orchestrator upgrade, without requiring a `register_member`/`update_member` call first. A provisioning failure never blocks the prompt dispatch; it is retried on the next `execute_prompt` call to that member. Skipped for local members and for providers with no agents directory (copilot).
2. **Base64-encodes the prompt** -- this avoids shell escaping issues when the prompt contains quotes, newlines, or special characters. The encoding is decoded on the target side before being passed to the CLI.
3. **Builds the provider command** -- via `provider.buildPromptCommand()`, which produces the correct CLI call for the member's provider and OS. Max-turns flag is only appended for Claude (the only provider that supports it).
4. **Appends the resume flag** if `resume` is truthy (`true`, or an explicit session-id string) and the member has a matching stored session. Each provider uses its own resume flag. When `fork` is active instead, this step appends the provider's fork flag in place of the resume/session-id flags -- the two are mutually exclusive by construction (see "Session forking" below), so a dispatch never carries both.
5. **Executes via strategy** -- `strategy.execCommand(cmd, timeout_s * 1000)`.
6. **Parses the response** -- via `provider.parseResponse()`. Handles Codex NDJSON transparently; extracts text and session info from all providers.
7. **Handles stale sessions** -- when resuming via `resume=true` (the member's own stored session), a command failure after a resume attempt is retried transparently with a fresh minted session ID. This transparent fallback does **not** apply when `resume` was an explicit session-id string: an unresolvable explicit id is rejected outright as `session_not_found` with no LLM call made (also when only the member's CLI finds out that it has no such conversation, for example because the run was killed before the session was created), since silently switching to a different session would defeat the caller's reason for naming one. The caller must explicitly re-dispatch (typically with `resume=false`) to recover.
8. **Updates registry** -- stores the new `sessionId` (Claude) and `lastUsed` timestamp.

**Output:** `structuredContent.response` carries the agent's reply text; `structuredContent.usage` carries token counts when available; `structuredContent.sessionId` carries the session ID, on success and on every failure of a dispatch that was launched (see below).

**Continue a session by its id.** To continue earlier work, pass the `sessionId` you got back as `resume: "<id>"`. Prefer that over `resume: true`, which continues whatever session the member stored last, possibly one of another role or task.

1. The id is returned however the launched dispatch ended: success, max turns, `max_total_time`, `stalled`, a cancel or `stop_prompt`, a crash or empty output, auth, server, overloaded, usage limit, permission denied, workspace not trusted, orphan timeout. The error text names it too.
2. After an internal retry it is the id of the last attempt that was launched.
3. No id is returned when no session can exist (`dispatched: false`, an early rejection, `agent_never_started`), or when it is not known: AGY, OpenCode, Codex and Copilot create their own id, so a new session that is killed before it reports one has none to return.
4. On `session_not_found`, `sessionId` is the id you asked for. If the provider ran in a different session, that one is in `returnedSessionId`.
5. A run that was killed does not become the member's stored last session. Resume it by id.
6. The server keeps the ids it accepts in memory. After a server restart only the member's stored last session can be resumed by id.

**Tool errors:** once a dispatch ran, `structuredContent.toolErrors` carries every error the member's fleet server recorded for that member (see [`query_errors`](#query_errors)) in the last `sinceSeconds` seconds: the call's elapsed time, rounded up, plus 5 seconds of slack for the read's own start-up. Only entries with origin `session` are read: the engine's own calls made as that member (fleet-sprint's KB work, `apra-fleet call` sessions) are left out. That covers the dispatched agent's failed tool calls (which only the LLM CLI saw), but also any other session of that member running at the same time; entries do not say which. The window is relative, so clock differences do not matter. It is read in-process for a local member and over SSH (`apra-fleet call ... query_errors`) for a remote member, within one 5-second wall-clock bound that covers the whole read. A remote install the fleetMcp probe recorded as too old to have `query_errors` is not asked. A remote read is skipped while a caller's deadline may be about to expire: when under 2 seconds of `max_total_s` is left, or, with only `timeout_s` (an inactivity timeout, not a total), while the elapsed time is between `timeout_s` - 2 s and `timeout_s` + 30 s, where apra-fleet-client's deadline derived from `timeout_s` may still be pending. Shape: `{ available: true, sinceSeconds, total, entries }`, or `{ available: false, sinceSeconds, detail }` when the errors could not be read (a member install too old to have `query_errors`, an unverified install, an SSH failure or timeout, a skipped read, a cancelled call) -- never an empty list then. An empty list can still miss errors that happened: the member's fleet server restarted after the dispatch (the registry is in memory), or the agent reached fleet through an MCP entry not scoped to the member, so its errors were recorded with `member: null`. It is an FYI: execute_prompt takes no action on it, and a failed read never fails the dispatch. Calls where no dispatch ran (rejected before it, e.g. `busy`), interactive-session deliveries and results without `structuredContent` carry no `toolErrors`.

**Error handling:**
- If the prompt fails due to an authentication issue, returns actionable guidance (`provision_llm_auth`) instead of raw error output.
- Automatically retries once with a 5-second backoff on transient server errors.
- A `busy` rejection is not taken at face value: before rejecting, the tool verifies the locked session's backing process is actually still alive. If confirmed dead, the stale lock self-heals -- released with a warning -- and the dispatch proceeds instead of being rejected.
- A Claude session that terminates because it hit the turn limit always classifies as `max_turns_exhausted`.
- Claude permission refusals (a result whose `permission_denials` is non-empty: tool calls refused, `is_error` still false). The `permissionDenied` / `permissionWarning` block also carries `permissionMode` (the mode the session ran in) and `healable`:
  - `acceptEdits` (no `unattended`, `unattended: false`, or `auto` on a model without auto support such as Haiku): `healable: true`; the refusal is a missing allow rule, healable with `compose_permissions` `grant`.
  - `auto` / `bypassPermissions`: the refusal came from the safety classifier or a deny rule. `healable: false` and `suggestedGrants` is empty (overall and per call): never grant it.
  - Any mode, a fleet tool outside the member allowlist (denied by the member's own `.claude/settings.local.json` on purpose): `healable: false`, `cause: "policy_deny"`, `suggestedGrants` empty -- the whole denial, even when other calls in it were missing an allow rule. Never grant it. Member-allowlisted tools (kb_*, code_*, ...) always have an allow rule in the composed config, so an acceptEdits session is not refused them.
  - Default (no `fail_on_permission_denial`): the reply stands. A complete reply is a success carrying the refusals in `structuredContent.permissionWarning` (logged, `[WARN]` in the text); an incomplete one keeps its ordinary reason (e.g. `empty_response`) with the refusals attached as `permissionDenied`.
  - `fail_on_permission_denial: true` (fleet-sprint passes it): any refusal fails `reason: "permission_denied"` with the `permissionDenied` block, any partial reply in `response`, and the same session/usage/budget bookkeeping as a completed dispatch -- except a `healable: false` refusal on a complete reply, which stays a `permissionWarning`.
  - Either way a typed failure wins: a `max_turns_exhausted`, `auth`, `server`, `overloaded` or `workspace_not_trusted` result keeps its reason, with the refusals attached as `permissionDenied`.
- `compose_permissions` `dry_run: true` returns the allow list it would deliver for the role/tags (plus detected and declared stacks, plus the ledger) as JSON `{"dry_run":true,"mode","stacks","allow","current_allow"}` and writes nothing -- use it to check whether a grant is within the member's composed policy. `current_allow` is a claude member's delivered allow list, or `null` (file missing or unparseable, or another provider).
- AGY: a tool call refused for lack of a grant returns `reason: "permission_denied"` with a `permissionDenied` block (denied actions, targets, `suggestedGrants`, `hint`); heal it with `compose_permissions` `grant` and re-dispatch. A refusal of a fleet tool outside the member allowlist is member policy instead: `healable: false`, `cause: "policy_deny"`, no suggested grants, and a warning (not a failure) on a complete reply. An agy member whose own agy project cannot be created or verified is rejected with `dispatch_failed` and no LLM call. See [agy-provider.md](agy-provider.md).
- Typed early rejections: these returns carry `structuredContent {isError, reason}`, with `dispatched: false` where no LLM ran:
  - Deterministic (re-sending the same request cannot succeed): `secret_in_prompt`, `invalid_arguments` (fork with session_id/resume, or no member given), `substitution_failed`, `provider_none`, `agent_file_not_found`.
  - `interactive_failed`: interactive-session delivery failed (`dispatched: false`), or the session died or timed out after the prompt was delivered (no `dispatched: false`; a retry may succeed).
  - A member that is not found still returns the bare text `Member "x" not found.`; workflow clients map that text to `MemberNotFoundError`.

**Token accumulation:**
After each successful prompt response, the server automatically accumulates `input_tokens` and `output_tokens` from the provider's usage metadata onto the member record. Running totals are accessible via `member_detail` and `fleet_status`.

**Session behavior:**
- First prompt on a member: no session exists, agent starts fresh.
- Subsequent prompts with `resume=true`: agent continues the conversation with full context of prior exchanges.
- Fleet mints and stores the session ID for Claude, which passes it via `--session-id` on the first run and `--resume <id>` on later runs. Codex and Copilot resume the most recent local session via a generic flag.
- If the member's own stored session (`resume=true`) becomes stale, the tool automatically retries without resume. An explicit session-id resume that turns out to be stale/unknown is terminal instead (`session_not_found`, no automatic retry) -- see "Handles stale sessions" above.

**Session forking:**

`fork` addresses a different need than `resume`: instead of continuing to write into the same session, it branches a new session that starts from an existing session's transcript/context, so the original session remains unaffected by anything that happens on the fork. The motivating use case is token savings in workflows with reusable priming -- build expensive shared context (e.g. codebase orientation, architecture-review setup) once in a source session, then fork it per task so each task starts already primed without re-spending tokens to rebuild that context every time, while unrelated dispatches keep starting clean.

- `resume` and `fork` express contradictory intents (continue in place vs. branch away) and are rejected together as a validation error, checked before any member resolution or LLM call -- there is no precedence rule to fall back on because the combination is never allowed through.
- Fork support is a provider capability, not a universal guarantee: a provider adapter opts in by implementing both a support check and a fork-flag builder. A provider that has not implemented these is fork-incapable by default (there is no fallback that fakes forking by other means), and a `fork` request against it is a terminal, no-LLM-call rejection rather than a silent downgrade to resume or a fresh session.
- For a fork-capable provider, the tool pre-mints the forked session's new output id and passes it explicitly (e.g. `--session-id` alongside `--resume <source> --fork-session`), the same way it does for a caller-minted fresh session -- the underlying CLI honors the supplied id rather than minting its own. This is asserted like any other caller-minted session: a returned id that does not match the pre-minted one is a mismatch, not silently accepted. The source session's own stored id is never overwritten by a fork.
- Explicit-id fork (`fork: "<session-id>"`) has the same terminal, no-fallback contract as explicit-id resume: an unknown or expired source id fails the dispatch outright (`session_not_found`) rather than silently forking from nothing or falling back to a fresh session. Only `fork: true` (best-effort, targeting the member's own stored session) is allowed to degrade transparently to a fresh session when the stored session turns out to be stale or absent.
- Internal retry/self-heal paths (transient dispatch failure, stale-session retry, server-overload retry, self-heal after empty response) never re-fork on retry -- a retry after a fork attempt proceeds as an ordinary fresh dispatch, since re-forking from the same source on every retry would multiply, not save, token spend.

### `execute_command`

Runs a shell command directly on a member without spinning up Claude. Use for quick tasks like installing packages, checking versions, or running scripts.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `command` | string | yes | The shell command to execute |
| `timeout_s` | number | no | Default: 120 (2 minutes). **Inactivity timeout** -- resets on every stdout/stderr chunk, so a command that keeps printing runs past it; not a total limit (relay members: see below) |
| `max_total_s` | number | no | Hard wall-clock ceiling in seconds, max 2147483. The command is killed after this total time regardless of output; the call returns an error with reason `max_total_time`. Omitted = no total limit (relay members: see below). Refused with `long_running` |
| `run_from` | string | no | Override directory to run from. Defaults to member's registered work folder |
| `long_running` | boolean | no | Default `false`. Run as a background task and return a `task_id` for `monitor_task` |
| `max_retries` | number | no | Default 3 (0-10). Max crash retries; `long_running` only |
| `restart_command` | string | no | Command used for retry runs, e.g. a checkpoint resume; `long_running` only |

**What it does:**

1. Looks up the member.
2. Resolves the working directory -- uses `run_from` if provided, otherwise the member's registered `workFolder`.
3. Wraps the command with a `cd` (Unix) or `Set-Location` (Windows) into the resolved folder. On POSIX shells (Linux, macOS, Windows Git Bash) the command is passed to the wrapper as data (`eval '<command>'`), so multi-line commands, heredocs (including one at the very end), trailing `&`/`;`/`#` comments and empty commands all work, and the `cd` covers the whole command (a failed `cd` runs none of it). A syntax error in the command itself is reported as `eval: line N: ...`.
4. Executes via `strategy.execCommand()` with the specified timeout.
5. Returns stdout, stderr, and exit code.

**Output:** Exit code followed by stdout (and stderr prefixed with `[stderr]` if present).

**Timeout semantics and known limits:**

- `timeout_s` is purely an inactivity timer on the member. A chatty command is never killed by it; use `max_total_s` when a hard cap is needed.
- Relay members: the server waits for the relayed result with a total deadline. Without `max_total_s` that deadline is `timeout_s`, so the call fails with reason `timeout` after `timeout_s` in total even while output flows; the command keeps running on the member until it exits or goes silent for `timeout_s`. With `max_total_s` the member kills the command at `max_total_s`, the server waits 15s longer for that result, and either way the call fails with reason `max_total_time`.
- When `max_total_s` is absent the client library derives its transport wait from `timeout_s` plus a margin, so a command that legitimately runs past `timeout_s` can hit a client-side timeout while the server keeps running it. Pass `max_total_s` (the client prefers it) for such commands.

**Secret refusals:** when a `{{secret.NAME}}` cannot be used, nothing runs and the result is an MCP error (`isError: true`). Its text starts with `[FAIL] <code>: ` and `structuredContent` is `{ isError: true, reason: "secret_refused", code, exitCode: -1, stdout: "", stderr: <message> }`. Codes: `E-SECRET-NOT-FOUND` (no such secret), `E-SECRET-EXPIRED` (persistent or session secret expired), `E-SECRET-MEMBER-NOT-ALLOWED` (not shared with this member), `E-SECRET-UNAVAILABLE` (cloud secrets only: it cannot be used now, and the message says what fixes it), `E-SECRET-POLICY-DENY` (a `deny` secret with a network tool in `command` or `restart_command`), `E-SECRET-RAW-HANDLE` (a raw `sec://` handle was passed) and `E-LIVE-SECRET` (a live secret's helper failed). `register_member` refuses an expired or not-shared secret in its `password` field the same way.

**`long_running` launch:** the call returns `Task launched: task_id=...` only after the task wrapper has started on the member (its `task.pid` exists, or its `status.json` already reports a finished task). A launch that exits nonzero, fails `Win32_Process.Create`, or whose wrapper does not start within the launch's bounded wait returns `Failed to launch task on ...` with `structuredContent.isError: true` and `reason: "launch_failed"` (credential values redacted), never a `task_id`. `monitor_task` on a task id whose directory or wrapper never appeared reports `status: "launch_failed"` with a `reason`; when the task state cannot be read it reports `status: "unknown"` with a `reason`.

**`long_running` shell:** the task runs the command in the same shell a plain `execute_command` uses on that member: bash on Linux/macOS and on a Windows member registered with shell `gitbash`, PowerShell on any other Windows member. On Windows the task is still launched by a PowerShell wrapper (`run.ps1`); a `gitbash` member's wrapper runs the command with the Git Bash executable of the shell that runs the member's plain commands, and the launch fails if none is found. Output written to `task.log`, the `monitor_task` `logTail` and error results have every form of each substituted secret value replaced by `[REDACTED]`.

**`long_running` and secrets (launch-time resolution):** each `{{secret.NAME}}` in a `long_running` command (and its `restart_command`) is resolved ONCE, at launch, and baked into the task wrapper on the member. A running process cannot receive a new value, so rotating or deleting the secret afterwards does not reach the task: it keeps the old value until it is restarted. After rotating a secret that a `long_running` task uses, restart that task. `monitor_task` reports such a change (see below), and `credential_store_set` (overwriting the name with a different value) and `credential_store_delete` append a warning naming the bound task ids. The fleet server tracks these bindings in memory only, so after a server restart no warning can be produced -- the restart rule still applies.

A local Windows Git Bash member receives any command longer than 4KB through an owner-only temp file that bash sources, not as one `bash -c` argument (Git Bash corrupts single arguments above about 8KB). The file is deleted when the command ends.

A remote Windows Git Bash member (reached over SSH) gets the same size protection by a different route: a command over 4096 UTF-8 bytes is not sent as the exec request. The exec request is the short fixed string `eval "$(cat)"`, and the full command is written to the exec channel's stdin, which is then ended. Nothing is written to the remote disk and resolved secrets never appear in the exec string. This applies to the main command and its kill exec only; short commands, tail streaming and auth probes keep the plain exec. Members that are not Windows Git Bash are unchanged. The logic lives in `src/services/gitbash-command-delivery.ts`; its payload behaviour is covered by tests against a real local Git Bash; the SSH transport path itself is covered by mocked-channel tests.

**Security warning:** This tool executes **raw shell commands** on the target machine with full privileges of the user.

**When to use `execute_command` vs `execute_prompt`:**

| Scenario | Tool |
|----------|------|
| Install a package (`npm install`, `apt-get install`) | `execute_command` |
| Check a version (`node --version`, `git --version`) | `execute_command` |
| Run a build or test script | `execute_command` |
| Ask Claude to analyze code, write code, or reason about a task | `execute_prompt` |
| Tasks requiring multi-step reasoning or tool use | `execute_prompt` |

### `stop_prompt`

Terminates the active LLM session on a member and prevents further `execute_prompt` dispatches until the next explicit call.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `member_id` | string | one of | UUID of the target member |
| `member_name` | string | one of | Friendly name of the target member |
| `sprint_id` | string | no | Stop the running prompt only if its `execute_prompt` was sent with this `sprint_id` |

Always call `TaskStop` on the dispatching background agent after calling this.

**What it does:**

1. Kills the LLM process PID stored for the member using a platform-appropriate kill command (`kill -9` on Unix, `taskkill /F /T /PID` on Windows).
2. Sets a stopped flag on the member in the in-memory registry.
3. Returns a human-readable status message.

The stopped `execute_prompt` call returns an error with the `sessionId` it ran in, and no internal retry launches the work again. A stop that arrives before the first launch prevents it: the call then returns `dispatched: false` and no `sessionId`. A stop that arrives before the process PID is known kills the process as soon as it is. `stop_prompt` stops an LLM session only; it does not stop a `long_running` task (see `monitor_task`). The member can take a new `execute_prompt` at once: a stopped call that is still ending leaves the new run's prompt file, busy state and process alone.

**With `sprint_id`:** a prompt of another sprint, or one sent without a `sprint_id`, is left alone. The call waits up to 15 s until the prompt is shown to have ended, and `structuredContent` carries `outcome`, `detail` and, when known, `pid`. Outcomes: `stopped` (it has ended and the member is free), `not_running` (no prompt of this sprint runs there), `not_confirmed` (it may still be running: the member could not be reached, the process survived the kill, or it runs on a relay member or in an interactive session, which cannot be ended this way; the member stays busy until the prompt ends) and `member_not_found`. Check `tools/list` for the parameter first: a server without it ignores it and stops any prompt.

**Caller cancel vs disconnect (`execute_prompt`, `execute_command`):** an explicit MCP cancel (`notifications/cancelled`, e.g. Esc) kills the member process, and so does an HTTP fleet server shutting down -- also for dispatches already detached (a stdio server exits without killing anything). A caller that goes away without cancelling -- its session closed (HTTP DELETE, e.g. a reconnecting client releasing the old session) or evicted as idle -- does not: the dispatch runs on, still bounded by the stall detector, `timeout_s` (time without output, on providers that use it as an inactivity limit) and `max_total_s` (total time), and releases its busy lock and temp files when it ends. `stop_prompt` ends a detached `execute_prompt`; it never kills an `execute_command`, so a detached one runs until it ends, gives no output for `timeout_s`, or reaches `max_total_s`. Its outcome is shown in `member_detail` (`session.detachedDispatch`). While a detached `execute_prompt` runs, a new one is rejected `busy` with `structuredContent.detachedDispatch` (incl. `sessionId` when known); once it ended, its session is stored, so `resume: true` (or that session id) continues it. The fleet client (`packages/apra-fleet-client`) cancels its own unanswered requests before releasing a session (on `close()` and when a reconnect replaces it), so programmatic callers such as fleet-sprint keep kill-and-retry semantics; fleet-sprint never resets a member checkout after a busy rejection that names a detached holder.

### `monitor_task`

Reports the state of a `long_running` task started by `execute_command`.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `task_id` | string | yes | Task id returned by `execute_command` with `long_running=true` |
| `auto_stop` | boolean | no | Default `false`. Stop the cloud instance when the task completes |

**Output:** JSON with `taskId`, `status`, `exitCode`, `retries`, `started`, `updated`, `pidAlive`, `logTail` (credential values redacted), and when they apply `reason`, `gpuUtilization` and `autoStopped`.

**Secret changes:** when a `{{secret.NAME}}` the task resolved at launch has since changed, the result also carries `secretChanges` -- an array of `{ name, change }` with `change` one of `rotated` (the current value differs from the launch value), `deleted` (no longer in the store) or `expired` (past its TTL) -- and a `secretWarning` string. The warning says the task still uses the old value and how to restart it: stop it on the member with the given `execute_command` step, then relaunch with `execute_command` `long_running=true` (setting a deleted or expired secret again first). A live secret is reported only as `expired`, with `live: true`, once the token minted at launch is past its `expires_at`; a token refresh in the server's cache is not a change, and the relaunch mints a fresh token with nothing to set. The stop step is built for the member's OS: on Linux/macOS a `kill` of the PID in `~/.fleet-tasks/<task_id>/task.pid`; on Windows `Stop-Process` on the PID in `%USERPROFILE%\.fleet-tasks\<task_id>\task.pid`. That PID is the task wrapper, so stopping it first ends its crash-retry loop (which would otherwise relaunch with the old value); the step then stops the wrapper's child processes. A rotation done by another process, such as the `apra-fleet secret --set` CLI, is detected too. The comparison uses a fingerprint kept in server memory only; neither the value nor its fingerprint appears in any result or log. With no change, neither field is present. Checking does not delete an expired secret or apply member scoping.

---

## 3. Infrastructure Tools

One-time setup and maintenance tools -- provisioning authentication, migrating to SSH keys, and updating the LLM CLI.

### `provision_llm_auth`

Authenticates a fleet member for LLM CLI usage. Two flows: copy master's OAuth credentials (Claude only) or deploy an API key (all providers).

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `api_key` | string | no | API key for the member's LLM provider. If provided, deploys this key instead of copying OAuth credentials. Supports the `{{secret.NAME}}` credential-store token |

The correct env var name is automatically determined from the member's
`llm_provider` (`authEnvVar` in `src/providers/*.ts`):

| Provider | Env Var |
|----------|---------|
| Claude | `ANTHROPIC_API_KEY` |
| Codex | `OPENAI_API_KEY` |
| Copilot | `COPILOT_GITHUB_TOKEN` |
| AGY | `ANTIGRAVITY_API_KEY` |
| OpenCode | none (auth is handled by the OpenCode CLI itself) |

**Where the key lives on the member:** Linux and macOS members get
`~/.apra-fleet/env/<ENV_VAR>`, owner-only (0600, dir 0700). Windows Git Bash
members get the same file, protected by the user-profile ACL instead (chmod
has no effect on NTFS). `~/.bashrc` and `~/.profile` (on macOS also
`~/.zshrc` and `~/.zshenv`) only source it and never hold the key. Windows
PowerShell members get a User env var. A member provisioned by an older
release keeps the key in its profiles until the next `provision_llm_auth`;
run `provision_llm_auth {member_id}` once to migrate it.

### `provision_vcs_auth`

Deploys a VCS credential (GitHub App/PAT, Bitbucket API token, Azure DevOps
PAT) onto a member as a git credential helper, then verifies it. The result's
`structuredContent.reason` is `ok`, `deployed_unverified` or
`deployed_verification_skipped` when the credential was deployed, and
`structuredContent.verificationReason` names the failing verification channel
when the provider reports one. Reason `app_not_configured` means that
`github-app` mode was asked for and this server has no GitHub App: nothing was
changed, and a credential the member already has stays as it was.

**Out-of-band collection:** required non-secret fields (Bitbucket
`workspace`, Azure DevOps `org_url`) are validated first; a missing one
returns `credential_assembly_failed` naming the field, without prompting.
When the secret field (`api_token` / `pat` / `token`) is absent the server
asks the operator for it out of band -- unless `non_interactive: true`, in
which case it returns `ok: false`, reason `credential_missing`, with the
field named in `structuredContent.message`. With no terminal available, the
fallback text tells the operator to store the value as a named secret
(`apra-fleet secret --set NAME`) and pass `{{secret.NAME}}`.

**Values that are refused:** line breaks at the end of a token are cut off. A token with
any other line break or control character is refused before anything is sent (reason
`credential_assembly_failed`; the message names the field and the secret, never the
value). For a Windows member, whose sign-in file is a batch file, so is one with a
character that is no plain ASCII, or with more than about 8000 characters.

**Cloud secrets:** `{{secret.NAME}}` may name a secret of the cloud workspace; it must then be
the whole value of the field. The sign-in follows the secret: renewed with a new value, removed
when the secret is withdrawn, expired or no longer shared with the member (see
[Cloud secrets on a joined device](secret-variables.md#cloud-secrets-on-a-joined-device)). `gh` is
never logged in with it, also not with `gh_login: true`.

**GitHub `gh` CLI login (`gh_login`):** the git credential helper is per member
and per label, but the `gh` CLI keeps ONE login per OS user. Logging gh in
replaces the token every other process of that user runs gh with -- the
operator's own sessions on a local member, and every other member registered
on the same host user -- and a token minted for another access level or repo
set would silently narrow what they can do. So by default (`gh_login`
omitted) gh is logged in only for label `github` on a remote member that no
other registered member shares; in every other case the login is skipped and
`metadata.ghCliAuth` (also shown in the text result) says why. Pass
`gh_login: true` to refresh the host gh login on purpose, `false` to never
touch it. To use a different access level or repo set without changing
anyone's gh or git identity, provision it under its own `label` (for example
`github-issues` with `git_access: "issues"`) and use that token per call
through `vcs_credential_exec` with the same `label`.

**Several credentials per provider (`vcs_credential_exec` `url`):** when the
repository URL is known, pass `url` instead of `label`: the server picks the
credential git would use for that URL (the member's credentials for the URL's
provider whose scope covers it, most specific scope first, then the
provider-named label, then alphabetical). Two Azure DevOps organisations on
dev.azure.com, or a code remote and a beads remote on different providers,
each get their own credential. The result names the credential used
(`credentialLabel`, `credentialScopeUrl`, `credentialMemberScoped`,
`credentialExpiresAt`); no covering credential is refused with reason
`no_matching_credential` and the provision_vcs_auth call that fixes it.
`label` and `url` are mutually exclusive.

**File permissions:** the sign-in file is restricted to the member's user. Where that is not possible
(a home folder without file permissions), it is written all the same: the text has a `[WARN]` line and
`structuredContent.fileWarning` the same text.

**Global git config:** the helper is not registered in the global git config;
fleet dispatches get it through `GIT_CONFIG_PARAMETERS`. When a label's helper
is found on the global key `credential.<scope>.helper` (a legacy global
helper), re-provisioning that label removes ONLY the values fleet wrote there
(its helper path, then the empty reset entry if nothing else is left) -- never
an operator's or another tool's helper -- unless another member runs as the
same host user, in which case nothing is removed. `structuredContent.legacyGlobalHelper`
(`outcome`: `removed`, `not_present`, `kept_for_member`, `failed`) and a
`[WARN] Upgrade:` line in the text say what happened. After `removed`, git run
OUTSIDE fleet dispatches does not get the fleet token; to keep that, see
[the legacy global helper section of design-git-auth.md](design-git-auth.md#upgrading-from-045-or-older).
`revoke_vcs_auth`, `remove_member` and the expiry cleanup apply the same
value-scoped removal to a legacy entry.

Re-provisioning a label never revokes the token it replaces at GitHub: the
old token stays valid until it expires, and the expiry cleanup only removes
the helper when the record still holds the credential it was scheduled for (a
re-provision from another fleet server process on the same host moves the
expiry, so the earlier process's cleanup leaves the newer token in place).

**Bitbucket parameters** (`provider: "bitbucket"`):

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `api_token` | string | yes | Bitbucket API token. Store it as the fleet secret `bitbucket_api_token` (a FIXED name: not configurable, no fallback) and pass `{{secret.bitbucket_api_token}}` |
| `workspace` | string | yes | Bitbucket workspace slug |
| `email` | string | no | Ignored for authentication; kept only as metadata if given |

The deployed helper always uses the fixed git username
`x-bitbucket-api-token-auth` (never an email). Re-provisioning a member whose
helper still carries an email username rewrites it. Verification runs
two channels against the member's `origin` remote: an authenticated REST
`GET /2.0/repositories/<workspace>/<repo>` with `Authorization: Bearer`
(`rest_unauthorized` on 401/403, `rest_failed` otherwise), then a
non-interactive `git ls-remote` through the deployed helper (`git_auth_failed`
or `git_failed`). `verified` is true only when both pass.

### `provision_kb_auth`

Gives a member the KB token from a static or live secret on the orchestrator.
What it does for a local and a remote member, and its failure reasons, are in
[Remote members: provision_kb_auth](knowledge-layer.md#remote-members-provision_kb_auth).

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `secret` | string | yes | The secret NAME on the orchestrator (not a value or placeholder) |
| `remote` | string | yes | KB server URL, http(s), as the member reaches it |
| `reason` | `"rejected"` | no | The KB server refused the token: a live secret mints a new one before the push |
| `keep_member_kb` | boolean | no | Remote member: refuse, before any mint, a member KB config set up for something else (another remote, this remote with its own token source, its local store, unreadable) instead of rewriting it |
| `overwrite_member_secret` | boolean | no | Remote member: replace a secret of this name on the member that a provision push did not store (its user set it, or it is a live secret). Default: refused as `member-secret-exists`, nothing on the member changed. A secret an earlier push stored is always replaced |

`structuredContent` is `{ok, member, kind, secret, expiresAt, secretKind, refreshAt, verification, memberChange}` (`refreshAt`: when to push again, expiresAt minus T; `secretKind`: live or static); act
on `ok` and `verification`. A refusal is an error result whose
`structuredContent.reason` names it. No field carries the token.

### `setup_ssh_key`

Generates an SSH key pair and migrates a remote member from password-based SSH
authentication to key-based authentication.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |

### `update_llm_cli`

Updates -- or, on request, installs -- the LLM provider CLI on a member.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `install_if_missing` | boolean | no | Default `false`. Install the CLI on the member when it is not already present |

---

## 4. Observability Tools

Two-layer monitoring -- a fleet-wide summary and a per-member deep dive.

### `fleet_snapshot`

A cheap, read-only fleet view for status displays -- the Claude Code
fleet-status mod polls it. Takes no arguments and returns JSON:

```json
{ "version": "0.5.0",
  "members": [ { "id": "...", "name": "alice", "icon": "...", "category": "build",
                 "status": "busy", "quietForS": 134, "reservedBy": "run-1" } ] }
```

`status` is the last-known state (`busy`, `idle`, `offline`, `unknown`) that
`execute_prompt`, the stall detector and `fleet_status` persist; `quietForS`
(busy only) is seconds since the task last showed activity. It reads local
state only -- no SSH probes and no writes -- so it is safe to poll. Use
`fleet_status` when you need a live check. FULL sessions only; member
sessions are not served it.

### `fleet_status`

Provides a quick summary table of all fleet members.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `format` | `"compact"` \| `"json"` | no | Default `"compact"`. `"json"` returns structured data |
| `repo_path` | string | no | Absolute path to a repo checkout. Adds that repo's code-intelligence index health and the canonical-bible drift of its KB scope. The server's own working directory is never used. |

**What it does:**

1. Loads all registered members from the registry.
2. **Checks each member in parallel** with a 10-second timeout per member:
   - Calls `strategy.testConnection()` -- for remote members, this opens (or reuses) an SSH connection. For local members, this always returns online.
   - If online, runs a **fleet-aware process check** to determine if Claude is actively running for *this specific member*.
3. Builds a formatted ASCII table.

**Output columns:**

| Column | Values | Meaning |
|--------|--------|---------|
| Name | member's friendly name | -- |
| Host | `host:port` or `(local)` | Connection target |
| Status | `online` / `OFFLINE` | Can we reach the member right now? |
| Busy? | `BUSY` / `idle` / `idle*` / `unknown` / `-` | Is a fleet LLM process running? |
| Session | first 8 chars of session ID or `(none)` | Active conversation thread |
| Last Activity | relative time (e.g. "5m ago", "2d ago") | When `execute_prompt` or `send_files` last touched this member |
| Tokens | `in: N / out: N` or omitted | Accumulated token totals for this member |

**Fleet-wide sections (independent of the server's working directory):** the fleet server is one long-lived process serving every project, so `fleet_status` never derives a project or repo from its own cwd.

- **KB health** enumerates every KB scope on disk (`<data dir>/knowledge/<project-slug>/kb.sqlite`) and reports one line per non-empty project scope, labeled `kb[<slug>]`, plus `kb[global]`; empty scopes are collapsed into one `kb: empty scope(s): ...` line. JSON: `kbHealth: { projectProvider, scopes: [{ scope, totals, stale, flagged, superseded, retrieval, promote_ratio, bible }], global, errors, totalEntries }`. Bible drift needs a repo checkout, so it is computed only for the scope of `repo_path`; other scopes report `bible: { computable: false, reason }`. When the configured KB tool profile is invalid, a line names the bad value and the fix (JSON: optional `kbHealth.toolProfileWarning`), also when no member is registered.
- **Code intelligence** indexes are per repo (`<repo>/.gitnexus`). Without `repo_path` the line reads `code-intel: per-repo index; ...` (JSON: `{ present: false, computable: false, reason }`); the 30-day top-symbols telemetry is fleet-wide and always shown.

### `session_stats`

A member's `kb_*` and `code_*` tool call counts on THIS server, aggregated
across all of the member's sessions since the server started. Member-allowed.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `member_id` | string | no | Omit on a member session (the calling member is reported; another id is refused). Required on a non-member session |

**Returns** JSON `{ member_id, since, kb, code, total, tools }` -- `since` is
when counting started (server start), `tools` the per-tool counts. Calls made
from sessions opened with `origin=engine` (the engine's `memberCall` and the
`apra-fleet call` verb) are not counted, and non-member sessions are never
counted. fleet-sprint reads it before and after every dispatch to report calls
per member per dispatch; see [knowledge-layer.md](knowledge-layer.md).

### `session_record`

What one LLM session on a member really did, read from the log its CLI keeps
(the file stall detection polls). Use it to prove that a session was new or that
tools worked, instead of asking the model. Returns JSON
`{ session_id, started_at, tool_calls }`, with one `{ tool, ok, refused, answer }` per call.
`refused` means that the CLI did not let the tool run; one that ran and failed is only not `ok`.
The log of a remote member can have at most 10 MB.
A continued session starts before the dispatch that used it. A provider supports
it by implementing `sessionStartedAt` and `sessionToolCalls`; only `claude` does so
far, and the call fails for the others. Not available to member sessions.

Built-in tools have one name for every provider: `read_file`, `search_text`,
`find_files`, `run_command`, `write_file`, `start_agent` and `use_web`. Fleet tools
keep their own name, and any other tool keeps the name the CLI gave it.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `member_id` / `member_name` | string | one of them | The member the session ran on |
| `session_id` | string | yes | `structuredContent.sessionId` of the `execute_prompt` result |
| `include_answers` | boolean | no | Also return what each tool call answered. Default false: answers can be large |

### `query_errors`

A member's recorded tool-call errors on THIS server. Every fleet server records
each error a tool call throws (src/services/error-registry.ts) as
`{ at, member, source, origin, tool, code, reason }`: `origin` is `engine` for
a session the engine opened as the member (`origin=engine`: fleet-sprint's
`memberCall` and the `apra-fleet call` verb), else `session`; `code` is the error's typed `E-*`
code, or `E-UNTYPED` for anything else thrown; `reason` is the typed error's
short reason token (for example `E-KB-HTTP-AUTH`'s `expired`; always an enum or
constant of the error class, never caller data), else null. The
call's arguments and the error's message text are never recorded. `[FAIL]`
result text is not an error here. The registry is in memory, holds about 1,000
entries or 24 hours, and reads never clear it. Member-allowed, so the
orchestrator can read a remote member's registry through `apra-fleet call`;
execute_prompt does that for its `toolErrors`.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `member` | string | yes | Member uuid. On a member session it must be the calling member (another is refused with `E-FORBIDDEN`) |
| `since_seconds` | integer | yes | Errors recorded in the last this many seconds, by this server's clock |
| `code` | string | no | Only entries with this code |
| `tool` | string | no | Only entries for this tool |
| `origin` | `engine` \| `session` | no | Only entries from this origin (default: both) |
| `limit` | integer | no | Most recent entries to return, 1-1000 (default 100) |

**Returns** JSON `{ member, since_seconds, total, entries }` -- `entries` oldest
first, `total` the match count before `limit`. Errors from a non-member session
are recorded with `member: null` and are not returned by this tool.

### `member_detail`

Deep-dive status for a single member -- connectivity, provider CLI, session state, and system resources.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| member identifier | string | yes | `member_id` or `member_name` |
| `format` | `"compact"` \| `"json"` | no | Default `"compact"`. `"json"` returns structured data |

**What it does:**

Assembles a multi-section report covering:
- **Connectivity:** SSH status, latency in ms, and auth method.
- **LLM CLI:** Installed semver string and authentication method.
- **Session:** Active session ID and last-used timestamp. `session.detachedDispatch` (when present): the most recent `execute_prompt`/`execute_command` whose caller disconnected -- `{ tool, inv, disconnectedAt, finishedAt?, outcome?, exitCode?, reason?, sessionId? }`, no output; `finishedAt` absent while it still runs. In memory, cleared by a server restart.
- **System Resources:** CPU load, memory usage, and working folder disk space.
- **Git:** Current branch in the member's working folder.
- **Token Usage:** Accumulated lifetime token totals.
- **Code intelligence** (`codeIntel`): `{ provider, available, cause?, remedy? }` for local members. `available: false` names the cause and remedy, e.g. `npx` or `node` not found on the apra-fleet service PATH (reinstall the service so it records node/npx, or add them to the PATH) or provider `none`. `null` for remote members, whose code tools run on their own host. Compact format adds a `codeIntel=` line (plus cause and fix lines when unavailable).
- **Registry facts** (`"json"` format): the member's recorded VCS provider (`vcsProvider`), repo origin URL (`repo_remote_url`), and git access level (`gitAccess`, from `register_member`/`update_member`'s `git_access`). `member_detail` is the only MCP surface exposing these, and fleet-sprint -- which keeps no registry of its own -- reads them from here to scope credentials and to warn before a push its credential level cannot carry (e.g. a `.github/workflows/**` change on a level without GitHub's `workflows` permission).
- **Git sign-ins from cloud secrets** (`"json"` format, on an entry of `vcsCredentials`): `cloudSecret` is the name of the cloud secret it was made from; `removalPending` (`{ reason, since }`) means that it is no longer used and its file is still to be removed from the member. Both absent on every other sign-in.
- **Expired App sign-ins** (`"json"` format, `expiredAppSignIns`): `{ provider, label, scopeUrl, expiredAt, madeBy }` for each GitHub App sign-in the server removed because it expired; `[]` when none. Not a credential. A new sign-in for the same provider and scope or label, or `revoke_vcs_auth` for the provider, removes the entry. fleet-sprint renews such a sign-in when a fetch is refused before its own sync steps run.
- **Model tiers** (`"json"` format, `modelTiers`): the member's `model_tiers` as declared -- the tiers it serves -- or `null` (every tier).
- **Permission config paths** (`"json"` format, `permissionConfigPaths`): the file(s) the member's LLM provider composes with `compose_permissions` (work-folder-relative, or home-anchored `~/...`), straight from the provider adapter -- e.g. `.claude/settings.local.json` for Claude, `.codex/config.toml` for Codex; `[]` when the provider cannot name them yet. Reported even for an offline member. fleet-sprint's member preflight probes these before any dispatch and re-composes a config lost to a re-clone or `git clean -xdf`.
