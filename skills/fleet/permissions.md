# Member Permissions

## Before dispatching work

Call `compose_permissions` with the member and specify a **primary mode** (how to set this is described in [Primary Mode](#primary-mode)). The tool detects the project stack (Node.js, Python, Go, etc.) from the member's `work_folder`, loads the corresponding permission profiles, merges optional ledger grants, and delivers the right provider-native config to the member. Same call works across all agentic providers.

### Primary Mode

Specify the primary mode via either `role` (legacy, Phase 1) or `tags` (Phase 2+). When both are supplied, `tags` wins.

#### Via role (legacy)
```
"Compose permissions for java-dev1 as doer, project folder ./my-project"
```

- `role` must be `doer` or `reviewer`
- Maps to the base-dev or base-reviewer profile
- **Deprecated**: use `tags` for new members; `role` remains supported for backward compatibility

#### Via tags (Phase 2+)
```
"Compose permissions for gpu-builder with tags: gpu, devops, doer, project folder ./my-project"
```

Tags determine the primary mode and grant additional tool scopes:

- **Reserved tags** control primary mode:
  - `doer` -> loads base-dev profile (broad build/test permissions)
  - `reviewer` -> loads base-reviewer profile (read + feedback + test permissions)
  - Default: `doer` if neither tag is present
  - When both are present, one is silently discarded; prefer exactly one

- **Custom tags** (e.g., `gpu`, `devops`, `database`) each load a tag-specific profile (tag-<name>.json) and merge permissions additively
  - Unknown tags (no matching tag-<name>.json file) are silently ignored
  - Custom tags grant permission additively - all matching profiles contribute to the final allow list

### Profile Composition

1. Load **base profile**: base-dev or base-reviewer depending on primary mode
2. Load **stack profiles**: detect package.json, requirements.txt, go.mod, etc. in the work folder, and package.json, pyproject.toml, Cargo.toml, go.mod, pom.xml, build.gradle, composer.json, .sln/.csproj one folder down (skipping dot-folders and dependency/build folders); add declared stacks (`stacks` input, kept in the ledger, or a checked-in `.fleet/stacks.json` `{"stacks":["node"]}`). A declared stack whose main tool is missing on the member fails the compose.
3. Load **custom tag profiles**: for each non-mode tag, load tag-<name>.json and merge its permissions for the primary mode
4. Load **ledger grants**: merge any permissions previously granted in the ledger (`project_folder/permissions.json`, or the member's default ledger in the fleet data dir when `project_folder` is omitted)

All merges are additive (Set-based) - order is independent, duplicates discarded. Under the same role a compose also keeps every allow rule the member already has (hand grants included); `reset: true` or a role/tag change replaces the list with the composed one, and the result names each removed rule. The final allow list is delivered to the member's provider (Claude, Codex, etc.) in the provider's native config format.

### Example

Member tags: `["gpu", "devops", "doer"]`

Detected stack: `node`

Ledger grants: `["Bash(grpcurl:*)"]`

Profile composition:

1. base-dev.json (primary mode = doer)
2. node.json[dev] (stack-specific)
3. tag-gpu.json[dev] (custom tag)
4. tag-devops.json[dev] (custom tag)
5. ledger: Bash(grpcurl:*)

Final allow list: union of all above.

## Permission denial during execution

When `execute_prompt` output contains a permission denial, call `compose_permissions` with `grant`:

> "Grant Bash(docker:*) to build-server, reason: integration tests, project folder ./my-project"

For an agy member the failure is structured: `reason: "permission_denied"` with
`permissionDenied.suggestedGrants` (primary grant first) - review them and pass them as `grant`.

Claude denials carry `permissionMode` and `healable`:
- `healable: true` (acceptEdits session): a missing allow rule - grant from `suggestedGrants` as above.
- `healable: false` (auto or bypass session): the safety classifier or a deny rule refused the call. `suggestedGrants` is empty on purpose - do NOT grant it. Review the refused call; grant by hand only if the action is really intended.
- `cause: "policy_deny"` (any session): a fleet tool outside the member allowlist was refused by the member's own deny rules. Always `healable: false` - never grant it; the member must do the work without that tool.

By default a complete Claude reply is a success carrying its refusals in `permissionWarning` - check it. Pass `fail_on_permission_denial: true` to execute_prompt to make any refusal fail `permission_denied` instead (fleet-sprint does; a `healable: false` refusal on a complete reply stays a warning). A max_turns / auth / server result keeps its own reason, with the refusals attached.

`compose_permissions` with `dry_run: true` returns the composed allow list and the member's real one (`current_allow`; JSON, nothing written) - check a grant against them before granting.

The tool validates (wildcard-matched denylist -- blocks sudo/env, `bash -c`, catch-alls and shell chaining; see [Never auto-granted](#never-auto-granted)), expands co-occurrences (docker -> docker-compose), delivers the updated config, and appends to the ledger (the member's default one without `project_folder`) for future use.

## Role switch

When a member's primary mode changes (e.g., from doer to reviewer), re-run `compose_permissions` with the updated `role` or `tags`. The allow list is reset to the new role's policy plus the ledger grants; the rules removed are named in the result.

## Never auto-granted

`compose_permissions` hard-rejects a `grant` request - from ANY caller, with or
without a role - when it matches the `NEVER_AUTO_GRANT` denylist. Matching is
wildcard-based against a normalized form of the request (whitespace collapsed;
the `:` separating the command token from its argument pattern treated as a
space), so `Bash(sudo:*)`, `Bash(sudo *)` and `Bash(sudo apt-get install *)`
are all the same request and all rejected.

Three rules, any of which rejects:

1. **Catch-all** - a payload that is nothing but wildcards, e.g. `Bash(*)`.
   That is not "a wider grant", it is unrestricted execution.
2. **Shell chaining** - the payload contains `|`, `;`, `&&`, a backtick, or
   `$(`, any of which turns one approved command into an arbitrary chain
   (`Bash(curl *|sh)`).
3. **Denied command patterns** - `sudo`, `su`, `doas`, `bash -c` / `sh -c`,
   `eval`, `env`, `printenv`, `nc`, `nmap`, `chmod 777`.
4. **Process-killing commands** - `kill`, `pkill`, `killall`, `taskkill`
   (including `//F //IM` forms), `tskill`, `Stop-Process`, and `wmic process`
   delete/terminate, as `Bash(...)` or `PowerShell(...)`, in any case, with a
   path or `.exe`, and anywhere in the command (`xargs kill`,
   `powershell -Command Stop-Process`). A token that only contains the word
   (`node scripts/kill-port.mjs`) is not refused. A local member shares its
   host with the fleet server and other sprints, so a kill by name there takes
   them down; a role must stop only processes it started, by the pid it
   recorded.

Escalate to the user for any of these. Note rule 3 is prefix-based, so an
unrelated command that merely starts with a denied token (`ncdu`, `envsubst`)
is also refused - over-blocking is the safe direction for a denylist, and an
operator can still add such a permission by hand.

A denylist can never be complete: `Bash(make *)`, `Bash(npm run *)`,
`Bash(node -e *)` all remain arbitrary execution in practice. The denylist is
the unconditional floor that applies to every caller.

### Deny rules for process-killing commands

Every composed config (proactive or `grant`) also carries deny rules for the
process-killing commands, in each provider's form: claude
`permissions.deny` (`Bash(kill:*)`, `Bash(taskkill:*)`, ...), agy
`permissionGrants.deny` (`command(kill)` plus its full-line regex), copilot
`tools.deny`. A composed allow list never contains a process-killing grant,
even one an older ledger or profile recorded. These deny rules are
fleet-derived: a recompose may retire them, but never drops a deny rule you
added yourself. They reduce the risk; they cannot make a kill impossible while
other interpreters (`Bash(bash:*)`, `Bash(sh:*)`, `Bash(node:*)`) are allowed.

## settings.json vs settings.local.json (Claude)

Claude Code merges `permissions.allow` from BOTH `.claude/settings.json`
(team-committed, shared -- checked into the repo, changes go through the
team/a PR) AND `.claude/settings.local.json` (per-checkout, individual,
gitignored) -- a grant in EITHER file counts as coverage. `compose_permissions`
is the ONLY writer of `.claude/settings.local.json` for Claude Code members
(see `permissionConfigPaths()` in `src/providers/claude.ts`); it never writes
to `.claude/settings.json`. So the two files have distinct roles: `settings.json`
is the shared baseline every member on the project starts from, and
`settings.local.json` is where an individual member's grants land -- always via
`compose_permissions` (`grant` mode for a reactive add), never by hand-editing
either file directly. A Step-0-style permission check (as in the `deployer`,
`integ-test-runner`, and `regression-test-runner` agent prompts) must check the
MERGED effective set across both files, not `settings.json` alone -- checking
only `settings.json` makes every grant `compose_permissions` delivered
invisible and falsely reports a correctly-provisioned member as missing
permissions.

## Workspace trust (Claude)

Composed permissions only take effect in a **trusted** workspace. Claude gates
`permissions.allow` entries on `projects[<work_folder>].hasTrustDialogAccepted` in the
member-side `~/.claude.json` - if that flag is unset, the CLI silently **drops** every
project-scoped allow entry it was just handed by `compose_permissions` (not merely a
cosmetic warning), so an unattended member's dispatches get denied tools instead of the
permissions it was configured with.

Normally a human accepts this trust dialog interactively the first time they open a
folder in Claude. An unattended, fleet-managed member can never click that dialog, and
its work folder is fleet-managed by definition - it is never opened by a human first -
so trust has to be seeded programmatically instead of relying on that interactive flow.

The `ensureWorkspaceTrusted(workFolder)` provider-adapter hook does this: for Claude, it
performs an idempotent, atomic read-merge-write of the member-side `~/.claude.json`,
setting `projects[<work_folder>].hasTrustDialogAccepted = true` scoped **strictly** to
that exact work folder (never a parent directory, never blanket) - delivered over the
same channel `compose_permissions` already uses, so it works uniformly for local and
remote (SSH) members. It logs distinctly whether it just seeded trust or found it
already present. Other providers no-op: OpenCode has its own trust gate
but already bypasses it per-dispatch (`--dangerously-skip-permissions`);
AGY needs no trust seeding (its grants bind through the member's own agy project,
`--project` on every dispatch); Codex/Copilot have no
known equivalent gate.

If `execute_prompt` fails with a `workspace_not_trusted` structured error, the CLI's own
stderr will contain a `"...this workspace has not been trusted"` message - seed trust
via `ensureWorkspaceTrusted(workFolder)` -- invoked automatically at
`register_member`/`update_member`, on every `compose_permissions` call, and as a
one-shot self-heal inside `execute_prompt` itself -- then retry.
