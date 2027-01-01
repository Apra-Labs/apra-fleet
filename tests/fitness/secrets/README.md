# Secrets fitness suite

User journeys for the secrets features (`apra-fleet secret`, `credential_store_*`,
`{{secret.NAME}}` in `execute_command`, live secrets, network policy, member
scoping, upgrade and downgrade). Each check is a numbered journey with one
expected observable outcome and PASS / FAIL / SKIP / INFO plus evidence.

It drives a SANDBOXED server the way a user does: the server's own `secret` CLI
and its MCP tools over HTTP (`lib/mcp-http.mjs`, no dependencies). Nothing is
called in-process.

## Sandbox

`scripts/sandbox-deploy.mjs` (deploy.md `## Sandbox Deploy`) with
`--no-supervisor --isolate-home`: own data dir and port, and HOME, USERPROFILE,
APPDATA, LOCALAPPDATA, XDG_* and GIT_CONFIG_GLOBAL inside the sandbox
root; on Windows a sandbox-only auth pipe name. The binaries under test are
copied into the sandbox root, so its teardown also stops anything still running
from them. Production's server, data dir, user profile and credentials are
never read or written; no LLM CLI is started (members are `llm_provider none`).

## Run

Needs node 20+ and the candidate SEA binary (`npm run build:binary`).

```bash
node tests/fitness/secrets/run.mjs --binary dist/apra-fleet-installer-win-x64.exe --baseline-tag v0.4.6
```

- `--baseline <exe>` instead of `--baseline-tag` uses a release binary you have;
  `--baseline-tag` downloads the release asset for this platform into the
  sandbox and checks it against the release's SHA256SUMS. `--no-upgrade` skips J8/J9.
- `--simulate-desktop` (Windows, over SSH only, J8): the baseline server sees an
  interactive desktop. A release whose `credential_store_set` waits for a value
  (v0.4.7 and older) then does so, which is the only way to store a secret with
  policy confirm (v0.4.6 and older); without it the checks on such a secret are SKIP. Never use it
  from a real desktop session: that release would open windows there.
- `--out <dir>`: `fitness-secrets-results.json` / `.md` and the sandbox server logs.
- `--keep`: leave the sandboxes up (tear down later with
  `node scripts/sandbox-deploy.mjs teardown --sprint-id fitness-secrets` and `fitness-secrets-upgrade`).

Exit 0 = no FAIL, 1 = a FAIL, 2 = the suite could not run. The last line is
`FITNESS-SUMMARY <json>`.

## Journeys

| Journey | What the user does | Expected |
|---|---|---|
| J0 | sandbox up; register local members fit-a, fit-b (PowerShell) and fit-gb (Git Bash, when present) | each runs commands in its shell |
| J1 | `secret --set FIT_P -y`; use it; restart the server; use it again | listed persistent/allow/*; same value before and after the restart |
| J2 | TTL: `--update --ttl 6`, wait | usable, then refused naming the secret, list marks `[expired]` |
| J2 | session: `credential_store_set persist:false`, then the command it names, `secret --set NAME --persist:false -y`; `credential_store_update` with a TTL | the tool returns at once and names the command; `[OK] ... [session]`, usable, not on disk, expires, gone after restart |
| J2 | live: `secret --live FIT_LIVE --inline -` bound to FIT_SEED; helper then fails | `OK: expires`, token used, `fleet_status` line, `per token` expiry; after expiry a refusal naming FIT_LIVE and `exit code 1` |
| J3 | values with spaces, quotes, `$`, backticks, `%`, `;&|<>^`, a trailing backslash | each arrives byte-exact (sha256) in every member shell |
| J4 | echo each value; write one to stderr and exit 3 | `[REDACTED]` only; lists and `fleet_status` never show values; no sandbox file holds a value |
| J5 | `--deny` secret with curl, curl.exe, wget, Invoke-WebRequest/RestMethod, iwr, irm, Net.WebClient, ssh, scp, gh api, git push/fetch/ls-remote/clone/pull/remote update/submodule update, `git -c ...`, restart_command (every target a closed local port) | blocked before running; `echo` and `git status` run; `confirm` refused by tool and CLI |
| J6 | secret scoped to fit-a used on fit-b, then members widened | refused naming secret and member; then allowed |
| J7 | `credential_store_update`, re-set, `credential_store_delete`, `secret --delete`; MCP tools on a live name; delete a bound secret | restrictions kept on re-set; deleted is refused by name; live names point at the CLI; bound secret refused |
| J8 | seed secrets and a member with the baseline release, restart the same data dir on the candidate | secrets, restrictions, expiry, members intact; release-note defaults hold (confirm reads allow, `--set` persists, `--ask-persist` accepted and ignored, `credential_store_set` names the command); a stored confirm keeps resolving after an unrelated write and lists as allow (migrated from confirm), and its first use warns |
| J9 | register a live secret, follow the downgrade note (list, delete live), restart on the baseline | baseline lists and uses the secrets, deny still enforced; credentials.json is version 2.0 while a live secret is stored and 1.0 after the delete (J9.2 records what the baseline CLI does if the step is skipped) |
| J10 | every refusal above | a missing/expired/misused secret names the secret and a fix; a deny, member or live-helper refusal names the secret and the exact rule or cause (never how to lift it: a member does not escalate its own access); every refusal is an MCP error result; an `execute_command` refusal starts with `[FAIL] <code>: ` (`E-SECRET-...` or `E-LIVE-SECRET`) |
| J12 | live helper whose seed holds quotes, `$`, a backtick, `%`, operators and a backslash; three more uses; a long_running task outliving a 15s token | token byte-exact; helper not re-run while the token is valid; `monitor_task` warns `NAME (expired)`, a new command mints a fresh token (POSIX only: on Windows the task wrapper starts through WMI; its task folder is the sandbox one, but its environment is the real user profile, so it is SKIP) |
| J13 | `credential_store_set persist:false` over a persistent name; `kb-setup` with a token secret later set to deny, then `kb_query`; `provision_kb_auth` with that secret | refused at once, value untouched; KB call and `kb-setup` refused naming the secret and deny; `provision_kb_auth` refused `policy-deny` (remote 0.4.6 vs 0.4.7 members: SKIP, needs an SSH-reachable member) |
| J11 | `register_member` with `{{secret.NAME}}` password: unknown (names `apra-fleet secret --set`), live as a part of the value (refused), live as the whole value (accepted; the connection then fails) | nothing registered |

## Review journeys -> checks

| # | Journey | Checks |
|---|---|---|
| 1 | upgrade with confirm secrets, then an unrelated write | J8.8-J8.10, J8.14-J8.14c |
| 2 | deny blocks egress incl. gh, iwr, git -c, submodule | J5.block.* |
| 3 | persist default + restart | J1, J8.12 |
| 4 | persist:false over persistent refused | J13.1-J13.2 |
| 5 | live registration + cache reuse | J2.11-J2.14, J12.1-J12.3 |
| 6 | helper failure | J2.15, J10.live helper failed |
| 7 | member scoping | J6 |
| 8 | KB with a deny secret | J13.3-J13.6 |
| 9-10 | provision_kb_auth to a 0.4.6 vs 0.4.7 member | J13.7 (SKIP) |
| 11 | refusals are MCP error results | J10.*.isError, J7.live.* |
| 12 | delete a bound secret refused | J7.bound |
| 13 | downgrade with a live secret | J9 |
| 14 | Windows inline quoting | J3, J12.1-J12.2 |
| 15 | long-running task with an expired live token | J12.4-J12.7 (POSIX) |
