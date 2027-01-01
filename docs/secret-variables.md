# Secret Variables (`{{secret.NAME}}`)

## Terminology

- **Secret variable** - a named value in the credential store.
- **`{{secret.NAME}}`** - the only reference syntax for a secret variable.
- **Credential store** - the container holding secret variables (`credential_store_*` tools, `apra-fleet secret` CLI).
- **Entering a value** - one way only: `apra-fleet secret --set NAME` at the fleet machine. Fleet never opens a window or page and never waits for a secret.
- `{{secure.NAME}}` is the deprecated legacy spelling -- still accepted, prints a warning, never use it in new text.

`{{secret.NAME}}` tokens are resolved server-side before execution. The plaintext secret never appears in chat, logs, or LLM context. Only specific tool parameters support resolution - see the supported fields table below.

## Storing and re-setting a secret

There is one way to enter a secret: run `apra-fleet secret --set NAME` at the fleet machine. It reads the value with a hidden prompt in a terminal, or from stdin with `-y`, and stores it persistently unless `--persist:false` is typed (`--persist` and `--persist:true` say persistent explicitly). Then reference it as `{{secret.NAME}}` in the call.

A tool that needs a secret that is not stored fails at once with this fixed instruction (NAME is the secret's name):

```
Secret NAME is not stored. Store it at the fleet machine with: apra-fleet secret --set NAME -- then call again with {{secret.NAME}}.
```

The tool keeps its usual failure code or reason (for example `E-SECRET-NOT-FOUND`, `secret_variable_not_found`, `credential_missing`); only the text carries the instruction. Nothing is opened and nothing waits. `credential_store_set` takes no value: it never stores anything and returns this instruction for its `name`. With `persist: false` it adds one sentence telling you to add `--persist:false` to the `secret --set` command.

These rules apply to `apra-fleet secret --set NAME`.

### A new secret

| Field | Default | Change it with |
|-------|---------|----------------|
| Tier | persistent | `--persist:false` |
| Network policy | `allow` | `secret --set NAME --deny`, or `secret --update NAME --deny` |
| Members | all (`*`) | `secret --set NAME --members alice,bob`, or `secret --update NAME --members alice,bob` |
| Expiry | none | `secret --set NAME --expires-at <time>`, or `secret --update NAME --ttl 3600` |

Example: `apra-fleet secret --set github_pat` stores a persistent secret, with policy `allow`, for all members.

### Re-setting an existing secret

Re-setting changes only the value. Anything you leave out stays as stored. An explicit argument changes that field and nothing else.

| Command on a persistent secret stored as `deny`, member `alice` | Value | Policy | Members |
|---------------------------------------------------|-------|--------|---------|
| `apra-fleet secret --set X` | new | `deny` | `alice` |
| `apra-fleet secret --set X --allow` | new | `allow` | `alice` |
| `apra-fleet secret --set X --members '*'` | new | `deny` | all |

To change the policy or members without entering a new value, use `credential_store_update` or `secret --update`. `secret --set` also takes `--allow` or `--deny` and `--members <list>` (or `*`); each one given replaces that field and nothing else. They are refused with `--persist:false`.

### Expiry on a re-set

| Stored expiry | `--expires-at` omitted | `--expires-at` given |
|---------------|------------------------|----------------------|
| None | stays none | expires at that time |
| Not yet passed | stays as stored | expires at that time |
| Already passed | no expiry | expires at that time |

Example: re-setting a secret that expires tomorrow keeps tomorrow's expiry. Re-setting one that expired yesterday gives a value with no expiry, because keeping the old date would make the new value expired at once.

`apra-fleet secret --set NAME --expires-at <time> -y` sets an absolute expiry instead, whatever was stored: an ISO 8601 time with a zone (`Z` or `+hh:mm`), in the future. `--expires-at none` clears it. `provision_kb_auth` stores a token on a remote member this way, with `--allow --members '*'`.

An expired secret is kept, unusable, with its policy and members, until `apra-fleet secret --delete NAME` or a re-set; `secret --list` marks it `[expired]`. A re-set keeps the policy and members and drops the passed expiry; the result says so and points to `secret --update NAME --ttl`. `apra-fleet secret --update NAME --ttl N` (or `credential_store_update ttl_seconds`) extends it instead, and `--ttl 0` clears the expiry. `--ttl` takes digits only: `0abc`, `1.5`, `10s` or `-1` is refused and nothing changes.

Both report when existing restrictions were kept (`Kept existing restrictions: ...`).

### Network policy

`network_policy` is `allow` or `deny`.

| Policy | What it does |
|--------|--------------|
| `allow` | No restriction. |
| `deny` | A command that uses the secret is blocked and does not run if the text of `command` or `restart_command` contains one of the words below, or a git network subcommand. `send_email` refuses the secret. Any other command still runs. The KB refuses every call that would use it: see [Who can use a secret](#who-can-use-a-secret-deny-and-allowedmembers). |

`deny` looks for these whole words, in any case: `curl`, `wget`, `ssh`, `sftp`, `scp`, `rsync`, `nc`, `netcat`, `http`, `fetch`, `gh`, `iwr`, `irm`, `Invoke-WebRequest`, `Invoke-RestMethod`, `Start-BitsTransfer`. It also blocks the git network subcommands `push`, `pull`, `fetch`, `clone`, `ls-remote`, `remote update`, `submodule update`, `submodule sync`, `lfs push`, `lfs fetch` and `lfs pull`, also as `git.exe`, quoted, via `&`, or after global options such as `git -C dir push` or `git -c k="a b" fetch`. Local git (`status`, `log`, `commit`, `diff`, `add`) is not blocked. The check is best-effort, not a security boundary: a command can reach the network in ways no word list catches (a script file, an alias, a language runtime).

Example: with `deny` on `tok`, `curl -H {{secret.tok}} https://example.com` is blocked and `echo {{secret.tok}}` runs.

A blocked command, like every other `execute_command` refusal of a secret (missing, expired, not shared with the member, a failed live helper), is an MCP error whose text starts with `[FAIL] <code>: `, for example `[FAIL] E-SECRET-POLICY-DENY: Blocked: ...`. See [execute_command](mcp-tools.md) for the codes.

This is a word check, not a network firewall:

- A script that calls `curl` or `git push` inside itself is not blocked unless `command` or `restart_command` also has a listed word.

There is no `confirm` policy. Passing `network_policy: confirm` or `secret --confirm` is refused with a message saying so. A secret stored with `confirm` reads as `allow`, writes one log line naming it, and is marked `migratedFrom: "confirm"`. The marker is written to the credential file with the next save and stays there, so the record keeps the evidence that it once asked for confirmation:

- `secret --list` shows its policy as `allow (migrated from confirm)`, and `credential_store_list` adds `migrated_from: "confirm"`.
- The first `execute_command` in each server process that uses it adds a `[WARN]` line to the result and the fleet log, naming the secret and the two fixes below.
- A re-set that does not name a policy keeps the marker.

To block its network use, run `apra-fleet secret --update NAME --deny`. To keep `allow`, run `apra-fleet secret --update NAME --allow`. Either one (or `credential_store_update network_policy`, or a set that names the policy) clears the marker.

### Who can use a secret: deny and allowedMembers

The rules are the same for a remote and a local member, and for live and static secrets. A secret with allow and all members sees no check at all.

- **`allowedMembers`** names the members that may use the secret, by friendly name.
  - `execute_command`: another member is refused, before a live secret's helper runs.
  - The KB: on every KB call, in the fleet server that makes it. That is the orchestrator's for a local member and the member's own for a remote member, whose own store and registered name then apply. A member that server cannot name is refused. A session with no member identity, such as the operator's own, has no member to check.
- **`deny`** stops the value leaving. It covers commands, the KB and e-mail, not the sign-ins that a person sets up by naming the secret (`provision_vcs_auth`, `provision_llm_auth`, `setup_git_app`, a member's SSH password).
  - `execute_command`: the word check in [Network policy](#network-policy), before a live secret's helper runs.
  - The KB: every KB call is refused, for every caller, because every KB call sends the token over the network. Nothing is sent. `kb_setup` refuses a `deny` secret, so a config cannot be set up that fails on every call.

The KB's refusal is `E-KB-HTTP-AUTH`, reason `policy-deny` or `member-not-allowed`. Nothing is queued: the caller retries once the policy allows it. See [Named credentials](knowledge-layer.md#named-credentials-and-refreshers).

### Session and persistent

| Tier | Where it lives | At server restart |
|------|----------------|-------------------|
| Persistent | encrypted in `credentials.json` | kept |
| Session | in the server's memory only | gone |

`apra-fleet secret --set NAME --persist:false` keeps the secret in memory only: nothing is written to disk. The CLI sends the value over a local socket to the running fleet HTTP server (the long-lived one `apra-fleet start` runs), which holds it as a session secret and the CLI prints `[OK] NAME stored [session].` Only the HTTP server listens on that socket: a stdio server, which an MCP client starts for one session, never opens it and cannot receive a memory-only secret, and its shutdown leaves the HTTP server's socket in place. Each data folder has its own socket, so the value goes to the server that uses the same data folder as the command. The value can be at most 64 KB. If no server is listening, the running server is an older release without this socket, or the server refuses, the CLI exits 1, prints the reason and stores nothing anywhere. An `apra-fleet` command older than the running server cannot hand over a memory-only value: it stores nothing and prints that it must be updated (on Windows, where it does not find the server's socket, `No waiting request`). The server refuses a session value for a name that has a persistent record, because that record would hide it: delete the record first (`credential_store_delete` or `apra-fleet secret --delete NAME`) or re-set it persistently (leave out `--persist:false`), which keeps its policy and members. `--persist:false` cannot be combined with `--expires-at`, `--allow`, `--deny`, `--members` or `--provisioned`.

Example: `apra-fleet secret --set one_off --persist:false` stores a value that ends at the next server restart.

Three limits:

- Memory only is about the secret itself. What a tool makes of it to do its work is stored: `register_member` and `update_member` keep an SSH password encrypted in the member registry, `provision_llm_auth` writes an AI key on the member, `setup_git_app` keeps the GitHub App key file.
- A name bound to a live secret must be persistent, so `--persist:false` on it is refused.
- Without `--persist:false`, `apra-fleet secret --set` stores in the persistent tier, and the CLI reads only `credentials.json`. It cannot see a server's session secrets, so for a name that exists only as a session secret it uses the new-secret defaults. That persistent record then takes over from the session value.

## Supported Fields

| Tool | Parameter | Notes |
|------|-----------|-------|
| `register_member` | `password` | SSH password for remote member registration. A live secret is accepted as the whole value: only its name is stored and a token is minted at each connect |
| `update_member` | `password` | SSH password update. A live secret as the whole value, as in `register_member` |
| `provision_llm_auth` | `api_key` | Provider API key. A live secret is refused: the key is stored on the member, where a short-lived token would expire |
| `provision_vcs_auth` | `token`, `api_token`, `pat` | GitHub PAT / Azure DevOps PAT, Bitbucket API token. A live secret is accepted as the whole value: the fleet server writes a new token to the member's helper file at the start of a dispatch when it is due, and from a timer while a dispatch runs; an idle member is not written to |
| `setup_git_app` | `private_key_path` | If the resolved value starts with `-----BEGIN`, it is used as PEM content directly. A live secret is accepted as the whole value when its token is the base64 of the PEM text: only its name is stored, no key file is written, and the key is minted at each use |
| `execute_command` | `command`, `restart_command` | Resolved server-side, then replaced by `[REDACTED]` in the output (the secret name is never shown). An error of a shell can repeat a part of the command: PowerShell cuts or wraps it, and after a quoting mistake bash names a piece of the value as a command it cannot find. So in the output of a failed command, and in any output with stderr or such an error, pieces (8 characters or more) of a secret of 16 characters or more are replaced too. So a file name that shares 8 characters with the secret can lose them there. Of a secret of 8 to 15 characters, only the start or end next to a cut ("...") or a wrap is replaced besides the whole value; a secret under 8 characters is replaced only as a whole. The log of a `long_running` task is masked by the same rules, in every line, as it is written; on a POSIX member that needs `awk`, without which the output is left out of the log. Masking only guards against accidents: a command that may use a secret can always print it in another form, or test guesses against the mask. In other output any secret is replaced only as a whole: a program that prints half of a secret, or wraps it, shows it |

The keys and tokens stored for a member (`provision_llm_auth`) are in the environment of its
commands and prompts. Their values are replaced by `[REDACTED]` by the same rules in the output and
log lines of `execute_command`, `monitor_task` and `execute_prompt`. Values under 8 characters,
plain addresses, folders, regions and model names stay readable.

`execute_prompt` deliberately does NOT resolve these tokens: a prompt
containing `{{secret.NAME}}` is rejected outright, since secrets must never
reach an LLM prompt. Use `execute_command` instead.

> **WARNING**: `{{secret.NAME}}` only resolves in the fields listed above. Using it in any other parameter (e.g. a prompt, a path field) passes the literal string through - the secret is NOT injected.

---

## Behavior notes


- Without `-y`, `secret --set` needs a terminal: with no terminal it exits 1 before reading any value. Piped or headless runs must pass `-y`.
- The server refuses a `--persist:false` value for a name that has a persistent record. The CLI prints `[FAIL] <reason>`, exits 1 and stores nothing.
- `--launched-by-server` and `--ask-persist` are still accepted and ignored, so old invocations do not fail: no prompt for the tier, no pause for Enter, and the value goes where it would without the flag. They are not listed in the usage text.
- `credential_store_set` does not block and stores nothing: it returns the fixed instruction above at once. Fleet opens no terminal window or web page, and no tool waits for a secret.
- Failed resolution is always explicit - the tool returns an error and aborts. No silent pass-through of the token string.
- The server and `secret` CLI processes change `credentials.json` one at a time: each change holds `credentials.json.lock` next to it. A writer waits up to 10 seconds for another, then fails naming the lock file. A lock left by a process that is gone, or older than 30 seconds, is taken over.

## CI / Non-Interactive Usage

For CI pipelines or scripts where no terminal is available, use the `-y` flag with `apra-fleet secret --set` to read the value from stdin:

```bash
# Store a secret non-interactively (value from stdin)
echo "$TOKEN" | apra-fleet secret --set github_pat -y

# Pipe from a file or command substitution
cat ~/.token | apra-fleet secret --set deploy_key -y
```

With `-y` the value is read from stdin and stored directly. Without `-y` and with stdin not a terminal, the command exits 1 before reading or echoing anything. This is safe in CI because stdin is already a controlled, non-LLM channel. `provision_vcs_auth` accepts `non_interactive` and ignores it: nothing waits for a secret any more, so a missing token always returns at once.

---

## Live secrets

A live secret is a static secret that knows its expiry and is generated on demand.
You register a small script, called a helper. When the token is needed, the
orchestrator runs the helper, keeps the token in memory, never in a file, and uses
it as `{{secret.NAME}}`. A restart empties the cache, and the next use mints again.
No command, tool or channel returns the value.

> **LIMITS.**
>
> 1. **A live secret must be the whole value where only its name is stored or
>    renewed.** In `register_member` / `update_member` `password`, `provision_vcs_auth`
>    `token` / `api_token` / `pat` and `setup_git_app` `private_key_path`, text around
>    `{{secret.NAME}}` is refused. `provision_llm_auth` `api_key` and
>    `apra-fleet auth` refuse a live secret (they write the value into a file on the
>    member or this machine, where a short-lived token would expire). The e-mail
>    provider credential mints per send. A token is never saved on the orchestrator,
>    never logged and never returned by a tool. A member password cannot contain
>    whitespace when it comes from a live secret (the helper contract forbids it in
>    a token). A failed mint at dispatch start does not block the dispatch: the
>    `execute_command`, `execute_prompt` and `vcs_credential_exec` result carries a
>    `VCS sign-in <label> could not be renewed` warning. A `long_running` task is
>    renewed like any dispatch while it runs: a timer keeps the sign-in fresh until
>    `monitor_task` reports the task finished or the timer finds its wrapper gone. See
>    [Renewing a git sign-in](#renewing-a-git-sign-in-made-from-a-live-secret).
>
> 2. **A live secret registered on a remote member serves only that member.** On a
>    member's install (one with `data/member-install.json`) `secret --live` registers
>    as on the orchestrator and prints one extra `NOTE: member install: ...` line. The
>    token is minted and renewed by that member's own fleet server, with the same
>    cache, refresh and backoff as on the orchestrator; the orchestrator never reads
>    or renews it. Only that member's own fleet server uses it (mainly its KB).
>    `execute_command` on the orchestrator resolves `{{secret.NAME}}` from the
>    orchestrator's own store, so registering a member live secret through
>    `execute_command` does not work: register it in a terminal on the member.
>    A `provision_kb_auth` push to a name that is a member live secret is refused with
>    `member-secret-exists`; with `overwrite_member_secret` it replaces the record with
>    a static one and throws the member's helper away. `apra-fleet update` on a member
>    keeps `credentials.json` and the marker.

### The two helper forms

From the CLI, on the orchestrator:

```bash
apra-fleet secret --live NAME --inline '<script with {{secret.R}}>'
apra-fleet secret --live NAME --inline -          # the script on stdin
apra-fleet secret --live NAME [--env 'VAR={{secret.R}}']... <script file> [args]
```

- **Inline** is a script run in the orchestrator's shell: bash, or PowerShell on Windows.
  Write `{{secret.R}}` bare, never inside your own quotes. It is rewritten to an env
  var reference (`"$FLEET_SECRET_R"` or `${env:FLEET_SECRET_R}`), so the value is
  never on a command line and needs no escaping. A `-` in the name becomes `_`, and
  two names that then collide, or differ only by case, are refused.
- **Script file** is for anything complex. Bound secrets arrive in the env vars you
  name with `--env`, never as arguments, and a placeholder in the arguments is
  refused. A name without a path separator is looked up on absolute PATH entries only;
  a name with one is taken as a file. The absolute path is stored.

The script's working folder is the fleet data folder, so give any file it needs as an
absolute path.

Options come first. Parsing stops at the first argument that is not an option: that is
the script path, and everything after it goes to the script untouched, including
arguments starting with `-`.

- `--` before the script path is optional. Write a file whose name starts with `-` as
  `./-name.sh`. `--` is needed only for a script found on PATH by a bare name starting
  with `-`.
- npm's PowerShell shim drops a bare `--`, so to give your script its own `--`, quote
  it: `'--'`.
- An unknown option before the path is an error, and so is an `--env` value not of the
  form `VAR={{secret.R}}`.
- `--inline` takes one script and no script path (`inline-extra-args`).
- On Windows an `--inline` script that arrives holding a double quote or ending with a
  backslash is refused (`inline-quotes`). The check sees only what arrives: Windows
  PowerShell 5.1 drops the quotes around a quoted word with no space in it, so that
  script is not refused and runs changed. On Windows, never put `"` in an `--inline`
  argument: use single quotes (doubled inside a PowerShell single-quoted string, as in
  the samples), `--inline -` or a script file.
- A `{{secret.R}}` inside single quotes in the script itself, in a quoted heredoc
  (`<<'EOF'`) or in a PowerShell `@' ... '@` here-string is never expanded by the
  shell, so the helper would get the placeholder text: it is refused
  (`placeholder-not-expanded`, naming the secret). Leave it bare or in double quotes.
- `--inline -` reads the script from stdin instead, on every OS, with the same rules
  otherwise. Quotes reach it unchanged. Windows PowerShell 5.1 pipes text as ASCII, so
  there keep the script ASCII: other characters arrive as `?`. For example:
  `Get-Content C:\kb\mint.txt -Raw | apra-fleet secret --live KB_TOKEN --inline -`,
  or `apra-fleet secret --live KB_TOKEN --inline - < mint.txt` in bash.

### Script types per OS

Every form gets the same input. Registration fails with the reason shown when a type
cannot run.

| Script | Windows | Linux and macOS |
|---|---|---|
| `.ps1` | `powershell.exe -File` | `pwsh -File`; no pwsh: `launcher-not-found` |
| `.sh` | Git for Windows' bash, never the WSL launcher in `System32`; no Git Bash: `launcher-not-found` | With the execute bit: run directly, so its shebang decides. Without it: `/bin/sh` |
| `.bat`, `.cmd` | `cmd.exe /d /v:off /s /c`, every piece quoted | `script-type-unsupported` |
| `.exe`, `.com` | Run directly | Run directly, like any other file |
| Anything else | `script-type-unsupported` | Run directly; no execute bit: `script-not-executable` |

`cmd`, `taskkill` and `powershell` come from `%SystemRoot%\System32` or an absolute PATH
entry, never from the current folder or a relative PATH entry.

### The helper contract

The helper gets `FLEET_CREDENTIAL` (its own name) and its bound secrets in env, and
nothing on stdin. It prints one JSON object on stdout and exits 0:

```json
{"token":"<token>","expires_at":"2026-01-01T12:00:00Z"}
```

- `token`: not empty, no whitespace.
- `expires_at`: ISO 8601 with an explicit zone (`Z` or `+hh:mm`), in the future.
- Limits: 64 KiB of stdout, and 30 seconds, after which the whole process tree is killed.
  A non-zero exit, a timeout, too much output, invalid JSON or a bad field is a failed run.
- Who can change a script file: it runs with the bound secrets in its environment. On
  Linux and macOS, before registration and every run, each absolute path argument
  that is a file (the script) is refused (`script-unsafe`) when other users can
  write it, when a group other than your own primary group can write it, when another
  user (not root) owns it, or when its folder is writable by others without the
  sticky bit. A symlink is resolved: the real file and its folder are checked, and
  the folder holding the link too. With no file argument the program itself is the
  script and is checked; a program followed by a script file is an interpreter
  (`node`, `python`, `bash`), system software that is not checked. On Windows the check is best-effort: `secret --live` prints a
  `WARNING:` and the fleet log records one when `icacls` shows Everyone, Users or
  Authenticated Users with write access.

### The test at registration

Registering runs in the CLI process:

1. Every bound secret must exist, be readable, and be persistent and static. Any other
   is named in the error.
2. The helper runs once, and is saved only if that worked. Otherwise nothing is written
   and any existing record is unchanged.
3. It prints only `OK: expires <time>`, or `FAILED: <reason code>` with the exit code
   when there is one.

**Nothing from the helper is ever shown.** The token is discarded, stderr is read and
thrown away, and neither stdout nor stderr reaches an error, a log line or `fleet_status`.

Known limit: the service's PATH or a CLI's login state can differ from your terminal's.
`fleet_status` shows `not run` until the first real mint, then the real state.

There is no approval step: any process running as the orchestrator's OS user can register
a helper, and a badly written script can expose its own secrets, as any `execute_command`
can. Secrets enter only by reference. Text that looks like a known token format is refused,
as a best-effort check: a value typed into a script cannot always be caught.

### Bindings are permanent

A secret a helper reads, through `{{secret.R}}` or `--env`, is bound to it.

- **It cannot be deleted while that helper exists.** `secret --delete` and
  `credential_store_delete` fail with `secret '<name>' is in use by: <live secrets>`. Delete the
  helper first. Registering a helper over a bound name is refused the same way.
  `secret --delete --all` removes helpers first, then secrets.
- **Its value can be updated,** for rotation, with `apra-fleet secret --set R`, which
  keeps its policy and members. That does not re-run the test, and a token minted with the old value stays cached until
  it is replaced.
- **An expired bound secret is kept:** the binding is to the name, not the value. Member
  commands get `expired` for it, and a helper run that uses it
  writes a warning to the fleet log. `secret --update` and `credential_store_update` refuse
  it until it has a new value, so neither can bring the old one back.
- **A bound name cannot have a session value.** Setting one is refused: store it with `apra-fleet secret --set R`.
- **A session secret cannot be bound,** because it disappears on restart. Store it with
  `apra-fleet secret --set` (see [Session and persistent](#session-and-persistent)).
- **A live secret cannot be bound** to another helper.
- **A helper is never looser than what it binds.** Its effective policy is the strictest
  of its own and every bound secret's: `deny` if any of them is `deny`, and only the
  members all of them are shared with. Registration stores it that way, and every use
  applies it again, so making a bound secret stricter restricts the helper at once,
  and `secret --update NAME --allow` on the helper cannot lift a bound secret's `deny`.
  A refusal caused by a bound secret (`E-SECRET-POLICY-DENY`,
  `E-SECRET-MEMBER-NOT-ALLOWED`) names that secret as the one to change.

### When a token is minted

On each use: while the remaining lifetime is at least T the current token is handed off;
below T, or once expired, a new one is minted first and replaces it. The cache has no
timer of its own. Two things are renewed by a timer while a dispatch runs: a member's git
sign-in (see [below](#renewing-a-git-sign-in-made-from-a-live-secret)) and, by fleet-sprint, a
remote member's KB token (see [Keeping it fresh during a sprint](knowledge-layer.md#keeping-it-fresh-during-a-sprint)).
Concurrent callers share one mint.

T is `min(refreshFraction x lifetime, refreshMaxSeconds)`, from `liveSecrets` in the fleet
`config.json`. These are the defaults:

```json
{ "liveSecrets": { "refreshFraction": 0.1, "refreshMaxSeconds": 600 } }
```

`refreshFraction` must be between 0 and 1 (both exclusive) and `refreshMaxSeconds` above 0;
an invalid value is reported on the server's stderr and the default is used.

After a failed run the helper is not run again until a backoff has passed: 10 seconds,
doubling with each consecutive failure, up to 5 minutes. Calls inside the window fail at
once and say when it will next run. If the failed run was a refresh and the previous token
has not expired, that token keeps being used. Registering again clears the backoff. A failed
run is the typed error `E-LIVE-SECRET`, naming the secret and the cause, such as `exit code 1`,
never a value or stderr.

The value of a long-running `execute_command` is fixed at launch, so it keeps a dead token
until restarted. `monitor_task` reports it `expired` once that token's expiry passes.

`credential_store_list` shows a live secret's expiry as `per token: <time remaining>` from its cached token, or `per token (none cached)` before the first mint. It never shows `none`, which would read as never expiring.

A long-running task's command files hold the resolved value, owner-only, while the task runs. On a POSIX member they are `main.cmd`, `restart.cmd`, `mask.list` (the values to mask) and the wrapper script under `~/.fleet-tasks/<id>/`; on a Windows member they are `run.ps1` (and, on a Git Bash member, `main.cmd` and `restart.cmd`) under `%USERPROFILE%\.fleet-tasks\<id>\`. The task's output reaches `task.log` with every form of each substituted value (raw, URL-encoded, base64, shell-escaped) replaced by `[REDACTED]`; a PowerShell error is logged as its message, without the command line. The wrapper deletes them when the task ends, and the stop step in the `monitor_task` warning deletes them after killing it. A task killed by other means (a crash, a power loss) leaves them until you delete the task directory.

### Renewing a git sign-in made from a live secret

`provision_vcs_auth` with a live secret writes the token to the member's helper file and keeps
the name of the secret with the sign-in. From then on the fleet server renews it:

- **When.** At the start of `execute_command`, `execute_prompt` and `vcs_credential_exec`, when
  the token is due, and from a timer while any of them runs. An idle member is not written to.
- **Expiry.** When the token of an idle member expires, its file is removed and the sign-in stays
  recorded: the next dispatch makes a new token. `member_detail` shows the sign-in as expired
  until then, with the name of its live secret in `liveSecret`.
- **Failure.** A renewal is done only when the helper returns a new token, or the same one with a
  later expiry. Otherwise the sign-in on the member stays as it is, the dispatch goes on, and
  each failed try gives one warning: in the result of the dispatch, or in the fleet log from the
  timer. The timer tries again every minute; the helper itself runs no more often than its
  [backoff](#when-a-token-is-minted) allows.
- **Revoke.** `revoke_vcs_auth` and `remove_member` end it: a renewal that runs at that moment
  writes nothing afterwards.
- **Restart.** After a server restart dispatches renew as before. A `long_running` task started
  before the restart, or before the sign-in was made from a live secret, is renewed from the next
  `monitor_task` call on it.
- `pat_expires_at` is ignored for a live secret: its helper says when each token expires.

Tokens in a warning or log line are replaced by `[REDACTED]`, the new one and the one it replaces.

### Managing a live secret

A live record has the same policy fields as a static one (see
[Who can use a secret](#who-can-use-a-secret-deny-and-allowedmembers)), with the defaults of
`secret --set`: allow, all members. `apra-fleet secret --update NAME` changes them
(`--ttl` does not apply: the expiry comes from the token). Output redaction also applies as
for a static secret.

`apra-fleet secret --set NAME` replaces it with a static one that keeps its policy
fields, `--delete` removes it, and `--list` marks it `live`. Registering again under the same name replaces the script,
starts a fresh cache entry, and keeps the policy fields of the record it replaces. The MCP tools
`credential_store_set`, `credential_store_update` and `credential_store_delete` refuse a live
name.

`fleet_status` lists every live secret on one `live secret NAME` line each (the `liveSecrets`
array in JSON): the script or path, args and bindings with placeholders only, state (`not run`,
`refreshing`, `ok`, `failed`, `expired`), last minted, expiry, and any last failure with the
next run time. The state is this fleet server process's.

For a CLI's login state and other problems when a helper runs without a terminal, see the
[KB guide](knowledge-layer.md#live-secrets).

### Downgrading to a release without live secrets

A release before live secrets (0.4.6 and earlier) cannot read a live record: its server and
`secret --list` fail with a raw `TypeError`. While `credentials.json` holds a live secret
its `version` is `2.0`; with static secrets only it is `1.0`, which every release reads.
Before installing such a release:

1. `apra-fleet secret --list` and note every row marked `live`.
2. `apra-fleet secret --delete NAME` for each. The secrets bound to them stay.
3. Check `credentials.json` now says `"version": "1.0"`, then downgrade.

A member's SSH password and a GitHub App key that come from a live secret are unknown to a
release that takes only static ones there (0.4.7 and earlier): give each a static one first, with
`update_member` and `setup_git_app`.

Static secrets, their policy, members and expiry survive the downgrade unchanged. A release
that finds a `credentials.json` version newer than it knows (`3.0` and up for this one)
refuses it with an error naming the file instead of reading it partly.

### Examples: inline helpers

An inline helper is one line, with no file to keep. On Windows it runs in Windows
PowerShell whatever shell you type it in; on Linux and macOS in bash.

**Sample: an identity provider's login CLI, bash (Linux, macOS).** `idp-cli` stands
for a CLI that prints its access token as JSON, with `expires_on` in Unix seconds;
put in your CLI's own command, flags and field names. `expires_on` becomes
`expires_at`. `jq` must be on the service's PATH.

<!-- live-secret-sample:cli-bash -->
```bash
apra-fleet secret --live KB_TOKEN --inline 'idp-cli get-token --resource https://kb.example.test --query "{t:accessToken,e:expires_on}" -o json | jq -c "{token:.t, expires_at:(.e|todate)}"'
```

**Sample: an identity provider's login CLI, PowerShell (Windows).**

<!-- live-secret-sample:cli-powershell -->
```powershell
apra-fleet secret --live KB_TOKEN --inline '$t = (idp-cli get-token --resource https://kb.example.test --query ''{t:accessToken,e:expires_on}'' -o json | Out-String) | ConvertFrom-Json; @{ token = $t.t; expires_at = [DateTimeOffset]::FromUnixTimeSeconds([long]$t.e).ToString(''o'') } | ConvertTo-Json -Compress'
```

**Sample: OAuth client credentials with a bound secret, bash (Linux, macOS).** The
`{{secret.client_secret}}` is bare, and reaches curl on stdin.

<!-- live-secret-sample:oauth-inline-bash -->
```bash
apra-fleet secret --live KB_TOKEN --inline 'printf %s {{secret.client_secret}} | curl -fsS https://idp.example.test/token --data-urlencode grant_type=client_credentials --data-urlencode client_id=my-client --data-urlencode client_secret@- | jq -c "{token:.access_token, expires_at:((now|floor) + .expires_in | todate)}"'
```

**Sample: OAuth client credentials with a bound secret, PowerShell (Windows).**

<!-- live-secret-sample:oauth-inline-powershell -->
```powershell
apra-fleet secret --live KB_TOKEN --inline '$b = @{ grant_type = ''client_credentials''; client_id = ''my-client''; client_secret = {{secret.client_secret}} }; $r = Invoke-RestMethod -UseBasicParsing -Method Post -Uri https://idp.example.test/token -Body $b; @{ token = $r.access_token; expires_at = [DateTimeOffset]::UtcNow.AddSeconds([long]$r.expires_in).ToString(''o'') } | ConvertTo-Json -Compress'
```

Store `client_secret` first, in both: `apra-fleet secret --set client_secret`.

### Examples: script-file helpers

**`.sh`.** On Windows it runs under Git for Windows' bash, and `jq` and `curl` must
be on the PATH there.

**Sample: generic OAuth client credentials, bash.** The same script for any token
endpoint, taking its URL as the first argument.

<!-- live-secret-sample:oauth-bash -->
```bash
#!/usr/bin/env bash
# Usage: mint-oauth.sh <token-url> <client-id> <scope>. The secret arrives in CLIENT_SECRET.
set -euo pipefail
printf '%s' "$CLIENT_SECRET" | curl -fsS "$1" \
  --data-urlencode 'grant_type=client_credentials' \
  --data-urlencode "client_id=$2" \
  --data-urlencode "scope=$3" \
  --data-urlencode 'client_secret@-' \
  | jq -c '{token:.access_token, expires_at:((now|floor) + .expires_in | todate)}'
```

<!-- live-secret-sample:oauth-bash-register -->
```bash
apra-fleet secret --live KB_TOKEN --env 'CLIENT_SECRET={{secret.client_secret}}' /opt/kb/mint-oauth.sh <token-url> <client-id> <scope>
```

**`.ps1`.** On Linux and macOS it runs under `pwsh`.

**Sample: generic OAuth client credentials, PowerShell** (the endpoint is passed
as its full token URL). The secret goes in the request body, never
on a command line. Save it as `C:\kb\mint-oauth.ps1`.

<!-- live-secret-sample:oauth-powershell -->
```powershell
param([string]$TokenUrl, [string]$ClientId, [string]$Scope)
$body = @{ grant_type = 'client_credentials'; client_id = $ClientId; scope = $Scope; client_secret = $env:CLIENT_SECRET }
$r = Invoke-RestMethod -UseBasicParsing -Method Post -Uri $TokenUrl -Body $body
@{ token = $r.access_token; expires_at = [DateTimeOffset]::UtcNow.AddSeconds([long]$r.expires_in).ToString('o') } | ConvertTo-Json -Compress
```

<!-- live-secret-sample:oauth-powershell-register -->
```powershell
apra-fleet secret --live KB_TOKEN --env 'CLIENT_SECRET={{secret.client_secret}}' C:\kb\mint-oauth.ps1 <token-url> <client-id> <scope>
```

Keep `--env` values in quotes: PowerShell reads unquoted braces as a script block.

**`.bat` (Windows).** The same request from a batch file. Batch has no safe way to
pass a value on to a program, so it hands the work to PowerShell, which reads the
secret from env. Never expand `%CLIENT_SECRET%` on a command line. Save it as
`C:\kb\mint-oauth.bat`.

<!-- live-secret-sample:oauth-bat -->
```bat
@echo off
rem Usage: mint-oauth.bat <token-url> <client-id> <scope>. The secret arrives in CLIENT_SECRET.
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$b = @{ grant_type = 'client_credentials'; client_id = '%~2'; scope = '%~3'; client_secret = $env:CLIENT_SECRET }; $r = Invoke-RestMethod -UseBasicParsing -Method Post -Uri '%~1' -Body $b; @{ token = $r.access_token; expires_at = [DateTimeOffset]::UtcNow.AddSeconds([long]$r.expires_in).ToString('o') } | ConvertTo-Json -Compress"
exit /b %errorlevel%
```

<!-- live-secret-sample:oauth-bat-register -->
```powershell
apra-fleet secret --live KB_TOKEN --env 'CLIENT_SECRET={{secret.client_secret}}' C:\kb\mint-oauth.bat <token-url> <client-id> <scope>
```
