# fleet-kb

Helps everyday, interactive Claude Code sessions use [apra-fleet](https://github.com/Apra-Labs/apra-fleet)'s
knowledge bank (the `kb_*` tools) well. After `apra-fleet install`, every session has the kb_*
tools, but nothing tells it when to use them, and a session opened in the wrong folder only finds
out by failing. This plugin adds:

1. **A SessionStart hook.** At startup, and again after resume, `/clear` and context compaction,
   it puts a short note into the session:
   1. the session's KB scope (for example `KB scope for this session: github.com/acme/widgets`),
      or a plain warning that every kb_* call will fail in this folder and why;
   2. six short usage rules: recall once at the start of a code task (`kb_query` with
      CONFIRMED and INFERRED, limit 5); capture only a trap or unenforced rule that one file does
      not reveal, after checking it is not already there; report refusals as they are; correct a
      wrong entry with `kb_feedback` (or tell the user, if the provider does not take feedback);
      never call `kb_promote` yourself (promotions your task's own instructions ask you to list
      are unaffected).

   It adds nothing in a non-interactive session (`claude -p`, the Agent SDK), which is how
   apra-fleet dispatches work to members, so sprint and dispatched sessions keep only their own
   prompts' KB procedure. Set `FLEET_KB_HEADLESS=on` to keep the note there too.
2. **A skill, `/fleet-kb:kb`.** The detail behind the rules: how scope works, `kb_query` versus
   `kb_session_prime`, how to write a good capture and what never to capture, what each kb_*
   error and auth reason means, and how KB setup works (it only describes it; it never runs
   it). It checks the apra-fleet version first.

Nothing is captured automatically. The plugin never calls a kb_* tool itself.

## When apra-fleet installs this plugin itself

apra-fleet builds that ship this plugin install their own copy with `apra-fleet install`, and
also offer the rules to every client, not only Claude Code:

1. The apra-fleet MCP server sends the same rules as MCP server instructions to each interactive
   (full-scope) session, under 2,000 characters and naming no client, when the install has a KB
   config (`<fleet data folder>/knowledge/config.json`, written by KB setup). Without one it
   sends no rules, so a machine that never set up a KB is not told to use it. It never sends
   them to member sessions, which is how every session fleet dispatches connects. The text is
   generated from `serverInstructions()` in `hooks/session-start.mjs`, the same source as this
   hook's rules.
2. With a KB config the session already has the rules, so apra-fleet's copy of the hook prints the
   scope line and no rules. Without one it prints nothing, unless `FLEET_KB_HOOK=scope-only` asks
   for the scope line, and the marketplace copy goes on printing the scope and the rules itself.
   With a KB config, when the marketplace copy finds apra-fleet's copy installed
   (`~/.apra-fleet/claude-plugins/fleet-kb`) and enabled (`fleet-kb@apra-fleet-local` set to
   `true` in `enabledPlugins` of Claude Code's user `settings.json`), it prints only one line,
   "apra-fleet's built-in fleet-kb is active; you can uninstall fleet-kb@apra", and no scope or
   rules. When that copy's files are there but it is not enabled, or the settings cannot be
   read, the marketplace copy prints the scope line and no rules, since that apra-fleet build
   already sends them. The same holds when that copy is not there but the running server says in
   its `server.json` that it sends the rules.
3. `apra-fleet install` also installs this skill for every provider as `fleet-kb`
   (`<config>/skills/fleet-kb`), with the frontmatter name changed and the section about this
   plugin's own copies left out. In Claude Code it does so only when this plugin could not be
   installed.
4. For the Antigravity CLI, `apra-fleet install --llm agy` runs this hook as a SessionStart hook
   (its script with `--format=agy`, run by the full path of node), which prints the scope line and the
   rules, as an `injectSteps` system message, and nothing without a KB config or in a
   session apra-fleet dispatched (it starts agy with `APRA_FLEET_DISPATCHED=1`). The hook gives the
   rules there because that CLI does not show MCP server instructions to the model: it writes them
   to a file and gives a pointer. For Codex, Copilot and OpenCode, whether the model sees the server
   instructions depends on the client.

## Requirements

1. **apra-fleet 0.4.6 or later** ([install](https://github.com/Apra-Labs/apra-fleet/blob/main/docs/install.md)),
   installed on this machine with Claude Code connected to it (the `apra-fleet` MCP server).
   The note's header says so. While the fleet server runs it records its version in
   `<fleet data folder>/server.json` (every apra-fleet from 0.4.4 on); if that names a version
   below 0.4.6 and its recorded process is still running, the hook adds one line saying so,
   with no scope line and no rules. A `server.json` left behind by a server that is no longer
   running is ignored.
   The same plugin version works on later apra-fleet builds: the skill recognises newer behaviour
   by error codes, reasons and capability fields, never by version number.
2. **Node.js 18 or later** on PATH as `node` (the hook is a Node script with no dependencies).
3. git on PATH.

## Install

1. Install it from the Apra Labs plugin marketplace:

   ```
   /plugin marketplace add Apra-Labs/agent-marketplace
   /plugin install fleet-kb@apra
   ```

2. apra-fleet builds that ship this plugin install their own copy as `fleet-kb@apra-fleet-local`
   and uninstall `fleet-kb@apra`. If both are still installed, the `fleet-kb@apra` copy's note
   says only that you can remove it (`claude plugin uninstall fleet-kb@apra`).

## How the scope line is worked out

The hook reproduces apra-fleet's rule (unchanged since 0.4.6) for an interactive session
(`src/services/knowledge/kb-self.ts` and `normaliseRepositoryRemote` in
`src/services/knowledge/repository-header.ts`), using the folder the session was opened in
(`CLAUDE_PROJECT_DIR`, else the hook's `cwd`):

| # | Folder | Note in the session |
|---|---|---|
| 1 | Inside a git repository with an `origin` remote (a subfolder is fine) | `KB scope for this session: <host/path>`, the origin with scheme, credentials, port and `.git` removed, exactly as fleet sends it to a remote KB provider |
| 2 | Inside a repository whose `origin` is a local path | scope is the repository; a remote KB provider gets no repository identity for it |
| 3 | In no git repository | `KB scope: none`, kb_* calls will fail with `E-SELF-NOT-A-REPO`; open Claude Code inside a repository. When the running server takes `repo_folder` (`kb_repo_folder` in its `server.json`) and a repository may lie one or two folders below: pass `repo_folder` on the calls instead |
| 4 | In a repository with no `origin` | `KB scope: none`, kb_* calls will fail with `E-SELF-NO-REMOTE` |

The rules are left out in cases 3 and 4, except in the Antigravity CLI when the note says to pass
`repo_folder`. Fleet scopes
by the folders Claude Code offers it; if you add more directories to a session, fleet uses the first
one that is a repository with an origin, which the hook cannot see. The first kb_* call's answer is
authoritative.

## Turning it off or down

Set an environment variable before starting Claude Code (or in the `env` block of your Claude Code
settings):

| # | Setting | Effect |
|---|---|---|
| 1 | `FLEET_KB_HOOK=off` (also `0`, `false`, `no`) | the hook prints nothing |
| 2 | `FLEET_KB_HOOK=scope-only` | only the scope line, no rules; for people who keep their own KB rules in `CLAUDE.md` |
| 3 | `APRA_FLEET_KB_RULES=off` | same as `off`. apra-fleet never sets it |
| 4 | `FLEET_KB_HEADLESS=on` (also `1`, `true`, `yes`) | keep the note in non-interactive sessions (`claude -p`, the Agent SDK) and in Antigravity CLI sessions apra-fleet dispatched, where it is otherwise left out. The hook tells them apart by `CLAUDE_CODE_ENTRYPOINT` (`sdk-cli`, `sdk-ts`, `sdk-py`), which Claude Code sets but does not document, and by `APRA_FLEET_DISPATCHED`, which apra-fleet sets for the agy processes it starts |

Or disable the plugin: `/plugin disable fleet-kb@apra`.

These switches are for this hook. Where the apra-fleet server sends the rules, stop them for every
client by creating an empty file `<fleet data folder>/knowledge/usage-rules-off`; this hook then
leaves them out too. `apra-fleet install` creates it when it finds
switch 1, 2 or 3 set, or `fleet-kb@apra` disabled. To get the rules back, first remove that switch
(or enable or uninstall the disabled plugin), then delete the file: while the switch is set, the
next install writes the file again.

## Coexisting with your CLAUDE.md

The first rule says: if the prompt or the user's `CLAUDE.md` gives its own KB procedure, follow
that instead. So your own instructions, and the procedure fleet's sprint roles carry in their
prompts, win. The promote rule only stops a session calling `kb_promote` itself; a task whose
instructions ask it to list promotions (for example in a review verdict) still lists them. To avoid two copies of the rules, either remove your pasted KB block and keep only
local policy in `CLAUDE.md` (who to ask, which repositories are accepted, data rules), or set
`FLEET_KB_HOOK=scope-only`. The plugin never reads or edits any `CLAUDE.md`.

## Privacy and safety

1. **No network.** The hook makes no network call and does not contact the fleet server or any KB
   provider. It runs two git commands (`rev-parse --show-toplevel`, `remote get-url origin`), each
   with a 1.5 s timeout, checks that the fleet data folder exists, reads the fleet server's
   `server.json` there for its version and checks that its recorded process runs, and reads
   `enabledPlugins` from Claude Code's user `settings.json` (`$CLAUDE_CONFIG_DIR` or `~/.claude`).
2. **No tokens.** It never reads the fleet KB config (it checks only that it and `usage-rules-off` exist), the
   secret store or any credential file, and never prints a raw remote URL: only the normalised `host/path`, which carries no credentials.
3. **Never blocks.** On any failure (git missing or slow, bad input, no fleet on this machine) it
   prints nothing and exits 0. It waits at most 2 s for its input; if stdin is not closed by then
   it goes on without it. The note is capped at 2,200 characters; whole rules are dropped
   from the end if it would be longer.
4. On Windows git is taken only from absolute PATH entries, never from the opened folder, as fleet
   does.

## Layout

```
.claude-plugin/plugin.json  plugin manifest
hooks/hooks.json            SessionStart: startup|resume|clear|compact
hooks/session-start.mjs     the hook (Node >= 18, no dependencies; runs through a symlinked or junctioned folder too)
skills/kb/SKILL.md          /fleet-kb:kb
tests/                      node:test or vitest; not loaded by Claude Code, not shipped by apra-fleet
```

## Test

The test files run under `node --test` (the plugin marketplace's `npm test`) and under vitest
(apra-fleet's `npm test` imports them). They create git repositories in a temporary folder and
never touch a KB or the network.

## Two copies, one source

This folder is kept identical in the Apra Labs plugin marketplace (`plugins/fleet-kb`) and in
apra-fleet (`plugins/claude-code/fleet-kb`).
The only allowed difference is the interim text: the block between the `interim:start` and
`interim:end` markers in this README and the matching sentence at the end of the `plugin.json`
description, which only the marketplace copy carries. `tests/sync-fingerprint.test.mjs` hashes
everything else and pins the result. It only shows that this copy did not change without the pin
being updated; it does not read the other copy, so it cannot show that the two match.

## License

Licensed under the [Apache License, Version 2.0](LICENSE), the same as apra-fleet.
