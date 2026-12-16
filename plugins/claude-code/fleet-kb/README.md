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
      never call `kb_promote`.
2. **A skill, `/fleet-kb:kb`.** The detail behind the rules: how scope works, `kb_query` versus
   `kb_session_prime`, how to write a good capture and what never to capture, what each kb_*
   error and auth reason means, and how KB setup works (it only describes it; it never runs
   it). It checks the apra-fleet version first.

Nothing is captured automatically. The plugin never calls a kb_* tool itself.

## With apra-fleet builds that ship this plugin

Those builds also give the rules to every client, not only Claude Code:

1. The apra-fleet MCP server sends the same rules as MCP server instructions to each interactive
   (full-scope) session, under 2,000 characters and naming no client. It does not send them to
   member sessions, which is how every session fleet dispatches connects. The text is generated
   from `serverInstructions()` in `hooks/session-start.mjs`, the same source as this hook's rules.
2. Because the session already has the rules, the hook then prints the scope line (and the
   interim-copy notice, if any) and no rules. It decides this locally: it is apra-fleet's copy, or
   apra-fleet's copy is installed (`~/.apra-fleet/claude-plugins/fleet-kb`).
3. `apra-fleet install` also installs this skill for every provider as `fleet-kb`
   (`<config>/skills/fleet-kb`), with only the frontmatter name changed. In Claude Code it does so
   only when this plugin could not be installed.
4. For the Antigravity CLI, `apra-fleet install --llm agy` runs this hook as a SessionStart hook
   (`node <script> --format=agy`), which prints the scope line only, as an `injectSteps` system
   message.

## Requirements

1. **apra-fleet 0.4.6 or later** ([install](https://github.com/Apra-Labs/apra-fleet/blob/main/docs/install.md)),
   installed on this machine with Claude Code connected to it (the `apra-fleet` MCP server).
   The same plugin version works on later apra-fleet builds: the skill recognises newer behaviour
   by error codes, reasons and capability fields, never by version number.
2. **Node.js 18 or later** on PATH as `node` (the hook is a Node script with no dependencies).
3. git on PATH.

## Install

1. apra-fleet builds that ship this plugin install it with `apra-fleet install` (Claude Code), as
   `fleet-kb@apra-fleet-local`, next to fleet-status; `apra-fleet uninstall` removes it.
2. With an earlier apra-fleet, install it from the Apra Labs plugin marketplace:

   ```
   /plugin marketplace add Apra-Labs/agent-marketplace
   /plugin install fleet-kb@apra
   ```

   A later `apra-fleet install` that ships the plugin removes this copy (`fleet-kb@apra`) for you.
   If it could not, the session-start note asks you to run `claude plugin uninstall fleet-kb@apra`.
   Claude Code loads only one plugin named `fleet-kb`, so the two copies never run side by side.

## How the scope line is worked out

The hook reproduces apra-fleet's rule (unchanged since 0.4.6) for an interactive session
(`src/services/knowledge/kb-self.ts` and `normaliseRepositoryRemote` in
`src/services/knowledge/repository-header.ts`), using the folder the session was opened in
(`CLAUDE_PROJECT_DIR`, else the hook's `cwd`):

| # | Folder | Note in the session |
|---|---|---|
| 1 | Inside a git repository with an `origin` remote (a subfolder is fine) | `KB scope for this session: <host/path>`, the origin with scheme, credentials, port and `.git` removed, exactly as fleet sends it to a remote KB provider |
| 2 | Inside a repository whose `origin` is a local path | scope is the repository; a remote KB provider gets no repository identity for it |
| 3 | In no git repository | `KB scope: none`, kb_* calls will fail with `E-SELF-NOT-A-REPO`; open Claude Code inside the repository (one session per repository) |
| 4 | In a repository with no `origin` | `KB scope: none`, kb_* calls will fail with `E-SELF-NO-REMOTE` |

The rules are left out in cases 3 and 4, since they could only lead to failing calls. Fleet scopes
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
| 3 | `APRA_FLEET_KB_RULES=off` | same as `off`; honoured so a fleet that sets it for dispatched sessions turns the note off there |

Or disable the plugin: `/plugin disable fleet-kb@apra-fleet-local` (or `fleet-kb@apra`, whichever
you have).

## Coexisting with your CLAUDE.md

The first rule says: if the prompt or the user's `CLAUDE.md` gives its own KB procedure, follow
that instead. So your own instructions, and the procedure fleet's sprint roles carry in their
prompts, win. To avoid two copies of the rules, either remove your pasted KB block and keep only
local policy in `CLAUDE.md` (who to ask, which repositories are accepted, data rules), or set
`FLEET_KB_HOOK=scope-only`. The plugin never reads or edits any `CLAUDE.md`.

## Privacy and safety

1. **No network.** The hook makes no network call and does not contact the fleet server or any KB
   provider. It runs two git commands (`rev-parse --show-toplevel`, `remote get-url origin`), each
   with a 1.5 s timeout, and checks that the fleet data folder exists.
2. **No tokens.** It never reads the fleet KB config, the secret store or any credential file, and
   never prints a raw remote URL: only the normalised `host/path`, which carries no credentials.
3. **Never blocks.** On any failure (git missing or slow, bad input, no fleet on this machine) it
   prints nothing and exits 0. The note is capped at 2,200 characters; whole rules are dropped
   from the end if it would be longer.
4. On Windows git is taken only from absolute PATH entries, never from the opened folder, as fleet
   does.

## Layout

```
.claude-plugin/plugin.json  plugin manifest
hooks/hooks.json            SessionStart: startup|resume|clear|compact
hooks/session-start.mjs     the hook (Node >= 18, no dependencies)
skills/kb/SKILL.md          /fleet-kb:kb
tests/                      node:test or vitest; not loaded by Claude Code, not shipped by apra-fleet
```

## Test

The test files run under `node --test` (the plugin marketplace's `npm test`) and under vitest
(apra-fleet's `npm test` imports them). They create git repositories in a temporary folder and
never touch a KB or the network.

## Two copies, one source

This folder is kept identical in the Apra Labs plugin marketplace (`plugins/fleet-kb`) and in
apra-fleet (`plugins/claude-code/fleet-kb`). The only allowed difference is the interim text: the
block between the `interim:start` and `interim:end` markers in this README and the matching
sentence at the end of the `plugin.json` description, which only the marketplace copy carries.
`tests/sync-fingerprint.test.mjs` hashes everything else and pins the result; a change to either
copy fails it until the pin is updated, and the same change and pin must then land in the other
repository.

## License

Licensed under the [Apache License, Version 2.0](LICENSE), the same as apra-fleet.
