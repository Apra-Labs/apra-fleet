---
name: kb
description: "Use for apra-fleet knowledge bank work: kb_* recall (kb_query) or capture, KB scope or setup, and any kb_* tool error."
---

# Using the apra-fleet knowledge bank

The short rules may already be in this session's context: apra-fleet sends them as MCP server
instructions to interactive sessions (on builds that have it), and a session-start note adds this
session's KB scope in Claude Code, and the scope and the rules in the Antigravity CLI. This guide is the detail behind them. If the user's own instructions
(their agent instructions file, such as AGENTS.md or CLAUDE.md, or the prompt) give a KB procedure,
that procedure wins.

Tool names below are the apra-fleet MCP server's (`kb_query`, `version`, ...). Each client shows
them its own way; in Claude Code, for example, `kb_query` is `mcp__apra-fleet__kb_query`.

## Check apra-fleet first

**Requires apra-fleet 0.4.6 or later.** Call apra-fleet's `version` tool once. It answers like
`apra-fleet v0.4.6_<build>`. Compare versions numerically, part by part, after dropping a leading
`v` and any `_<build>` suffix: 0.4.10 is later than 0.4.9. If the tool is missing, or the version
is below 0.4.6, stop: tell the user to install or upgrade apra-fleet
(https://github.com/Apra-Labs/apra-fleet/blob/main/docs/install.md) and do not work around it.

Everything below holds on every apra-fleet build from 0.4.6 on. Where newer builds add something,
this guide says how to recognise it (an error code or reason, a field in a tool's answer, a command
that exists), never a version number. When a fleet error message ends with a `Remediation:`
sentence, that sentence is written for the installed build: relay it as it is.

## Claude Code only: when apra-fleet's own copy is installed

Skip this section in any other client, and in Claude Code when this skill is not `/fleet-kb:kb`.
apra-fleet builds that ship fleet-kb install their own copy as `fleet-kb@apra-fleet-local`.
This skill's folder is `${CLAUDE_SKILL_DIR}`. If that folder is not inside `~/.apra-fleet/claude-plugins/`, has no `apra-fleet-local` folder in
its path, `~/.apra-fleet/claude-plugins/fleet-kb/` exists, and the user's Claude Code settings
enable `fleet-kb@apra-fleet-local` (`enabledPlugins`), tell the user once: apra-fleet's
built-in fleet-kb is active; you can uninstall fleet-kb@apra (`claude plugin uninstall
fleet-kb@apra` in their terminal). The session-start note says the same. Never run it yourself.

## Scope: which KB a call uses

Fleet decides the scope from the session, or per call from `repo_folder` (below). Passing `repo`, `repo_path` or
`repo_remote_url` is refused with `E-SCOPE-KEY-REMOVED`.

1. An interactive session is scoped to the folder the agent CLI was opened in: the git repository
   that folder sits in, at its top level, which must have an `origin` remote. A subfolder of a
   repository works.
2. A folder that is in no git repository fails every kb_* call with `E-SELF-NOT-A-REPO`. A
   repository without `origin` fails with `E-SELF-NO-REMOTE`. A parent folder that is itself
   inside a repository is scoped, without any error, to that outer repository.
3. `cd` inside the session does not change the scope. To work on several repositories, use
   `repo_folder` where the tools have it; otherwise open one session per repository (in Claude
   Code, `claude agents` manages your sessions from one view).
4. Over a remote HTTP KB provider, fleet sends the repository as its normalised origin
   (`host/path`, no credentials), plus the current commit and branch. Reads are usually limited to
   that repository by the provider.
5. Sessions that fleet dispatches to members (`execute_prompt`) are scoped to the member's work
   folder and read differently: an INFERRED read there returns only that member's own captures.

### Several repositories under the opened folder: `repo_folder`

Only when `kb_query` lists a `repo_folder` input. When the session was opened in a parent folder,
pass the repository's folder, absolute or relative to the opened folder, on every call:
`kb_query {query: "retry backoff", repo_folder: "widgets", ...}`. Paths in the call
(`source_files`, `files`) are then relative to that repository. `kb_query`, `kb_context`,
`kb_session_prime`, `kb_capture`, `kb_feedback`, `kb_capabilities` and every code_* tool take it.
Leave it out in a session opened inside the repository. Its two error codes are 15 and 16 below.

Never "fix" a scope error by running `git init` or adding a remote. Tell the user.

## Recall

1. At the start of a code task (not a trivial edit), before exploring, call `kb_query` once:
   `query` = the topic in a few words, `confidence: ["CONFIRMED","INFERRED"]`, `limit: 5`.
2. Why those arguments: with no `confidence`, `kb_query` returns CONFIRMED, undisputed entries
   only; with no `limit` it returns 20 rows plus the full content of the top 5, which is large.
3. CONFIRMED entries were reviewed. INFERRED entries were captured by a session and not reviewed:
   use them as leads and check them in the code before relying on them.
4. Name the entries you used (id and title) in your answer, so the user can judge them.
5. Query again only when stuck or surprised, not on every step.
6. Narrow by file or symbol with `files` (repo-relative paths; a folder matches files under it)
   or `symbols`. A remote provider may not support these filters: then the call fails with
   `E-KB-HTTP-UNSUPPORTED` and nothing is read; repeat without the filter.
7. Query wording: use the names the code uses (functions, files, error codes). Plain-language
   wording also ranks well only when `kb_capabilities` (where this session has it) answers
   `semantic: true`; if the field is absent or false, the KB ranks by keywords. Either way it is
   one query with limit 5.
8. Never put a secret, token, credential or personal data in a `kb_query` (or any kb_* argument):
   query text can be written to the fleet server's log and sent to a remote KB provider.
9. `kb_context {files}` says which of the given files have a fresh, stale or missing summary
   (default tiers CONFIRMED and INFERRED). Useful before re-reading large files, not for recall.
10. `kb_session_prime` takes no task text, so it cannot rank by what you are doing; prefer
    `kb_query` for recall. Call it without `hint_symbols` unless this repository already has a
    ready code index (`code_status` reports readiness `ready`); never start or wait for indexing
    in order to prime. If its answer carries an `embedding_warning`, that is information only (a
    local search model is not ready yet): carry on.

## Capture: rarely, and only what will help the next developer

Capture when you were misled, or you found a trap that spans files and will mislead the next
developer, and you know the fix; or a rule several files follow that nothing enforces.

Before capturing:

1. **One-file self-check.** Would one minute in any single cited file reveal it? If yes, do not
   capture: the code already says it.
2. **Duplicate check.** `kb_query` the claim itself (a new query, even if you queried the topic).
   If an entry already says it, do not capture.

A good entry:

| # | Field | What to put |
|---|---|---|
| 1 | `type` | `learning` for a trap you hit, `knowledge` for a standing rule |
| 2 | `title` | one line, under about 80 characters, naming the trap |
| 3 | `summary` | 2-4 sentences: symptom, cause, fix |
| 4 | `content` | the detail: what you saw, why it happens, the fix, how to check it (cut at 4,000 characters) |
| 5 | `source_files` | 3-6 repo-relative files that show it, committed and pushed (a remote provider checks them at your pushed commit) |
| 6 | `symbols` | the functions or classes it is about |

Leave `confidence` unset (captures are stored as INFERRED at most), leave `scope` unset
(`project`), and leave `supersedes` unset unless you mean to retire a specific entry. One claim per
entry.

Never capture: task status, plans, guesses, anything you did not check in the code, restatements
of what one file plainly says, secrets, tokens, credentials, personal data, or customer data. Do
not use `type: "user-directive"` unless the user asks for a standing instruction; it is stored as a
pending proposal for a human to approve. Never pass `scope: "global"` to share an entry: the global
KB is a local file on this machine, even when the project KB is remote.

The answer is `{id, audn_decision, confidence_clamped}`. `audn_decision` `none` means a duplicate
was skipped; `update` means it was linked to a related entry; `flagged` means it contradicts an
entry and both are marked for review. Report `flagged` to the user.

If a capture is refused, report the code and message as they are. Do not push commits, drop cited
files, or reword the entry to get it admitted.

## When an entry is wrong

1. Correcting an entry is not a capture: do not write a counter-entry.
2. Call `kb_feedback {id, reason}` with the entry id and what the code actually does. It marks the
   entry stale and flagged for human review and never changes its confidence.
3. If `kb_feedback` answers `E-KB-HTTP-UNSUPPORTED` (the remote provider does not take feedback)
   or `E-MEMBER-VIEW-READ-ONLY` (a member session), tell the user the entry id and the correction
   instead.
4. Never flag an entry only because it is incomplete.
5. Never call `kb_promote` yourself: trust is raised by review, not by the session that wrote or
   used the entry. This does not change any promotions your task's own instructions ask you to
   list (for example in a review verdict): list them as asked.

## Leave to the user

Never call these yourself, even when an error message suggests them (listing promotions your
task's own instructions ask for is fine; calling the tool is not): `kb_promote`, `kb_demote`,
`kb_invalidate {ids}`, `kb_resolve_contradiction`, `kb_import`, `kb_setup`, and, on fleet builds
that have it, `provision_kb_auth`. Never run `apra-fleet kb-setup` or any `apra-fleet secret`
command either: tell the user the command to run in their own terminal.

## Errors

Fleet's messages end with a `Remediation:` sentence. Relay it; do not try to work around it.

Codes 5 to 12 come only from a remote (HTTP) KB provider. The local KB refuses the same things
as 5 to 7 with a plain message instead of a code (`kb capture rejected: an entry must cite at
least one source file`, `kb capture rejected: source file(s) do not exist`, `Path traversal
rejected`); treat those the same way.

| # | Code | Meaning | What to do |
|---|---|---|---|
| 1 | `E-SELF-NOT-A-REPO` | The session's folder is in no git repository | Pass `repo_folder` if a repository is below that folder and the tool takes it; otherwise stop using kb_* here, and the user opens the agent CLI inside the repository |
| 2 | `E-SELF-NO-REMOTE` | The repository has no `origin` remote | Stop using kb_* here; tell the user. Code tools still work |
| 3 | `E-SELF-NO-WORKFOLDER` | Fleet could not read the session's folders, or none is on this machine | If the message says asking the client failed, retry once; otherwise tell the user |
| 4 | `E-SCOPE-KEY-REMOVED` | A call passed `repo`, `repo_path` or `repo_remote_url` | Drop the key; scope comes from the session |
| 5 | `E-NO-BASIS` | The capture cites no `source_files` | Cite the files that show the claim, or do not capture |
| 6 | `E-BASIS-MISSING-FILES` | A cited file does not resolve (locally: not in the work tree; a remote provider may also need it committed and pushed) | Fix the paths if wrong; if the commit is not pushed, tell the user. Never push yourself |
| 7 | `E-PATH-TRAVERSAL` | A file list has an absolute path or `..` | Use repo-relative paths |
| 8 | `E-KB-HTTP-AUTH` | The remote KB's token was not accepted or could not be obtained. Nothing was written | See the reason table below. Never ask for, read or handle a token |
| 9 | `E-KB-HTTP-UNREACHABLE` | The remote KB did not answer: connection failure, a timeout (default 5,000 ms of silence), a 5xx on a read, or a 429 rate limit (then it names Retry-After) | Retry once later; nothing was read or written. A slow server looks unreachable: the user can raise the KB request timeout (up to 120000 ms) in their KB setup. Continue without the KB |
| 10 | `E-KB-HTTP-SERVER-ERROR` | A write got a 5xx; whether it was stored is unknown | `kb_query` for it before repeating the capture |
| 11 | `E-KB-HTTP-UNSUPPORTED` | The remote provider does not serve this route or filter (for example feedback, a files/symbols filter, invalidate by id) | Do without it; for feedback, tell the user the id and correction |
| 12 | `E-KB-HTTP-PROJECT-MISMATCH` | The remote KB serves a different project | Tell the user; their KB setup points at the wrong server |
| 13 | `E-MEMBER-VIEW-READ-ONLY` | `kb_feedback` in a member session | Tell the user the id and correction |
| 14 | `E-KB-OFF` | Member sessions only, on fleet builds that have it: the member runs a sprint dispatched with the knowledge bank off. Nothing was read or changed | Do the task without the KB; do not retry kb_* in this session |
| 15 | `E-REPO-FOLDER-INVALID` | `repo_folder` is missing on disk, outside the opened folder, ambiguous, or not a repository of its own | Pass the folder of a repository inside the opened folder |
| 16 | `E-REPO-FOLDER-UNSUPPORTED` | This tool or a member session does not take `repo_folder`, or the client offers no folders | Drop it; in an interactive session the user opens the agent CLI inside that repository |

### E-KB-HTTP-AUTH reasons

The message names the reason and the fleet secret the token comes from (`NAME` below), never the
token. Which reasons appear depends on the build; the fix is the same on every build that raises
it. All commands are for the user to run in their own terminal.

| # | Reason | Meaning | Fix (the user runs it) |
|---|---|---|---|
| 1 | `missing` | The fleet secret named in the KB setup does not exist | `apra-fleet secret --set NAME --persist -y`; the next KB call uses it, no restart |
| 2 | `expired` | The secret's time-to-live has passed | `apra-fleet secret --set NAME --persist -y` with a fresh token |
| 3 | `unreadable` | The secret exists but could not be read | `apra-fleet secret --set NAME --persist -y` again |
| 4 | `rejected` | The KB server answered 401 to the token (for a secret, also on one retry) | A secret: set a fresh value as above (a live secret: see `live-secret-failed`). A literal token stored in the KB setup: run KB setup again with a valid token (see below) |
| 5 | `policy-deny` | The secret's network policy is deny, so fleet never sends it | `apra-fleet secret --update NAME --allow` |
| 6 | `member-not-allowed` | Member sessions only: the secret is not shared with this member | `apra-fleet secret --update NAME --members <list>` naming the member |
| 7 | `live-secret-failed` | On builds with live secrets: the script that mints the token failed, or is waiting out a retry backoff | Run that live secret's script by hand on the fleet host and fix what it reports (for example log in again); registering it again with `apra-fleet secret --live NAME ...` also clears the backoff |

If the remediation instead says the secret is renewed from the orchestrator (a remote member's
own install), report the error to whoever runs the orchestrator; setting it by hand there is not
the fix.

## KB setup (describe it; never run it)

Setting up the KB is the user's job, done once per machine. Explain it when asked; never run a
setup command or tool yourself. The setting is machine-wide, in the fleet data folder
(`~/.apra-fleet/data/knowledge/` by default): every repository, session and fleet member on that
install uses it.

1. **Which route.** Ask the user to run `apra-fleet kb-setup --help` in their terminal. If it
   prints `Usage: apra-fleet kb-setup ...` and succeeds, prefer that command:
   `apra-fleet kb-setup --remote <url> --token-ref <NAME>` points the install at a remote KB
   whose token comes from fleet secret `NAME`, checks it with one KB call and installs no git
   hook; `--check` only reports whether the current setup matches. If the command is unknown,
   the route is the `kb_setup` tool, which the user asks for in a session of their own.
2. `kb_setup` settings: `provider` is `sqlite` (the default, a local KB per repository) or `http`
   with `remote` (the URL of a remote KB provider speaking memory-contract v1; use https for any
   non-local host). Run as a tool it also installs a fleet post-commit hook and a merge driver in
   the repository it was run from.
3. Token: either a literal (stored encrypted) or exactly `{{secret.NAME}}`, a reference to a fleet
   secret read on every request, so a refreshed secret takes effect at once. The user creates the
   secret in their own terminal (`apra-fleet secret --set NAME --persist -y`); the agent never
   sees or types it. On fleet builds that have live secrets (`apra-fleet secret --live` appears in
   `apra-fleet secret` usage), `NAME` can instead be a script that mints a fresh token on demand,
   which suits short-lived tokens. A secret whose network policy is deny cannot serve the KB.
4. `request_timeout_ms` (1000-120000, default 5000): how long a silent server is waited for.
5. `tool_profile`: `full` (every kb_* tool), `developer` (prime, query, context, capture,
   feedback) or `custom`. Also settable with `apra-fleet kb profile`. A usability setting, not a
   security boundary.
6. Local semantic search: only when `kb_capabilities` reports a `semantic` field does the local
   KB have an embedding model, and only then does `kb_setup` take `embedding_model` (`"none"`
   turns semantic search off). A remote KB provider ranks on its own.
7. Fleet members get their KB token from the orchestrator; on builds that have it,
   `provision_kb_auth` does that. It is the user's (or orchestrator's) tool, never this session's.
