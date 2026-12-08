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
APPDATA, LOCALAPPDATA, TEMP/TMP, XDG_* and GIT_CONFIG_GLOBAL inside the sandbox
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
- `--simulate-desktop` (Windows, over SSH only): the sandbox server sees an
  interactive desktop, so `credential_store_set` waits for a value and the CLI
  delivers it. Without it the checks that need that wait are SKIP. Never use it
  from a real desktop session: the server would open windows there.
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
| J2 | session: `credential_store_set persist:false ttl_seconds:10` answered by `secret --set --persist:false -y` | `[OK] ... [session]`, usable, not on disk, expires, gone after restart (headless: the tool names `apra-fleet secret --set`) |
| J2 | live: `secret --live FIT_LIVE --inline -` bound to FIT_SEED; helper then fails | `OK: expires`, token used, `fleet_status` line, `per token` expiry; after expiry a refusal naming FIT_LIVE and `exit code 1` |
| J3 | values with spaces, quotes, `$`, backticks, `%`, `;&|<>^`, a trailing backslash | each arrives byte-exact (sha256) in every member shell |
| J4 | echo each value; write one to stderr and exit 3 | `[REDACTED]` only; lists and `fleet_status` never show values; no sandbox file holds a value |
| J5 | `--deny` secret with curl, wget, Invoke-WebRequest/RestMethod, ssh, git push/fetch/ls-remote/clone/pull/remote update, restart_command | blocked before running; `echo` and `git status` run; `confirm` refused by tool and CLI |
| J6 | secret scoped to fit-a used on fit-b, then members widened | refused naming secret and member; then allowed |
| J7 | `credential_store_update`, re-set, `credential_store_delete`, `secret --delete`; MCP tools on a live name; delete a bound secret | restrictions kept on re-set; deleted is refused by name; live names point at the CLI; bound secret refused |
| J8 | seed secrets and a member with the baseline release, restart the same data dir on the candidate | secrets, restrictions, expiry, members intact; release-note defaults hold (confirm reads allow, `--set` persists, `--ask-persist` accepted, bare `credential_store_set` persistent+allow); with a desktop, the candidate CLI answers the still-running baseline's request |
| J9 | register a live secret, follow the downgrade note (list, delete live), restart on the baseline | baseline lists and uses the secrets, deny still enforced (J9.2 records what the baseline CLI does if the step is skipped) |
| J10 | every refusal above | a missing/expired/misused secret names the secret and a fix; a deny, member or live-helper refusal names the secret and the exact rule or cause (never how to lift it: a member does not escalate its own access); every refusal is an MCP error result |
| J11 | `register_member` with `{{secret.NAME}}` password: unknown (collected out of band, stored persistent + deny; headless: names `apra-fleet secret --set`), live (refused) | nothing registered |
