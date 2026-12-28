# Code Intelligence Providers

## Abstraction

Code intelligence (call graphs, impact analysis, structured/semantic search,
symbol context, architectural mapping, execution-flow tracing, and test
discovery) is exposed to the fleet through a single `CodeIntelligenceProvider`
interface (`src/tools/code-intelligence.ts`):

```ts
interface CodeIntelligenceProvider {
  graph(params): Promise<unknown>;
  impact(params): Promise<unknown>;
  query(params): Promise<unknown>;
  context(params): Promise<unknown>;
  map(params): Promise<unknown>;
  flow(params): Promise<unknown>;
  tests(params): Promise<unknown>;
}
```

The seven methods are the fixed contract every provider must implement, and
they correspond one-to-one with the fleet's `code_graph`, `code_impact`,
`code_query`, `code_context`, `code_map`, `code_flow`, and `code_tests` MCP
tools. A `PROVIDERS` registry maps provider names to instances; the active
provider is selected via a config file rather than being hardcoded, so a
second implementation can be added and switched to without touching the tool
handlers.

Every consumer goes through `PROVIDERS[name]`, never through a concrete
class directly, so a provider can be swapped without changing any call site.

## How GitNexus is used, and turning it off

`apra-fleet install` selects the `gitnexus` provider. GitNexus is a separate
third-party project (https://github.com/abhigyanpatwari/GitNexus) under the
PolyForm Noncommercial License 1.0.0
(https://github.com/abhigyanpatwari/GitNexus/blob/main/LICENSE); apra-fleet
does not bundle it. The license covers non-commercial use, so check its terms
before using code intelligence commercially, or turn it off as below.
apra-fleet fetches the `gitnexus` npm package with `npx` on first use and
runs it two ways: `gitnexus analyze --index-only --force` builds a repo's index
(`code_reindex`, and the automatic build or heal a `code_*` call requests),
and `gitnexus mcp` is the stdio MCP child that answers `code_*` queries.

To turn code intelligence off, set `"provider": "none"` in
`~/.apra-fleet/data/code-intelligence/config.json`. The file is per host:
each apra-fleet server reads its own, so set it on every machine that runs
apra-fleet, including each remote member host (a remote member's sessions
call the `code_*` tools on that host's server). `update_member` with
`code_intel_provider: "none"` overrides the config.json of the server that
answers that member's sessions; it does not reach a remote member host.

Install (including `install --member`) and update keep an existing valid
provider value and the file's other keys; they write `gitnexus` only when the
file is missing or its provider is missing or unknown. A config.json that is
not valid JSON is left unchanged, and install prints a warning naming the
file. With `none`, every `code_*` tool, `code_reindex` and `code_status` fails
with `E-CODE-INTEL-DISABLED` and its remediation, and that apra-fleet server
does not start GitNexus. A GitNexus child that is already running stops when
that server restarts.

## Evaluating a second provider: codebase-memory-mcp selected over Joern

Two Apache 2.0 / MIT candidates were evaluated as a second provider beside
GitNexus, across five dimensions: ease of integration,
dependency weight, language breadth, analysis depth, and MCP tool coverage
against the seven provider methods.

- **codebase-memory-mcp** (MIT) -- selected. It speaks the MCP protocol
  natively over stdio (JSON-RPC 2.0), the same transport the fleet already
  uses for GitNexus, so integration follows an identical client-lifecycle
  pattern with no custom subprocess scripting. It ships as a single static
  binary with no JVM or other runtime dependency, covers 158 languages via
  tree-sitter (versus Joern's roughly 10), and its 15 MCP tools map directly
  onto all seven provider methods (`search_graph` + `trace_path` for `graph`;
  `detect_changes` for `impact`; `query_graph`/`search_code` for `query`;
  `get_code_snippet` + `search_graph` for `context`; `get_architecture` for
  `map`; `trace_path` for `flow`; `search_graph` filtered to test paths for
  `tests`).

- **Joern** (Apache 2.0) -- rejected as the default, despite deeper
  control-flow and data-flow analysis (its Code Property Graph merges AST,
  CFG, PDG, and call graph, and supports taint tracking that
  codebase-memory-mcp does not attempt). Joern requires a JVM plus a Scala
  REPL and has no native MCP transport, meaning every call would need custom
  CLI-subprocess scripting; its narrower language coverage and heavier
  deployment footprint (JVM + Scala runtime versus a single ~40 MB binary)
  outweighed its analytical depth for this codebase's needs. Breadth,
  operational simplicity, and native MCP alignment were prioritized over
  maximum semantic depth.

The comparison is recorded here rather than in source: the rejected Joern
provider was never registered in `PROVIDERS`, so keeping a second, unused
implementation in the tree only invited the question of why it was there.

## Code-scoped repository selection with `repo_folder`

A FULL session opened in a folder holding several git repositories cannot use
the `code_*` tools without specifying which repository to index. All nine code
tools accept an optional `repo_folder` input (the same input kb tools accept)
to choose the repository per call.

**When to use:** when the client is opened in a folder that is not itself a git
repository, or when multiple repositories exist under opened folders. The input
names a folder (absolute or relative to an opened folder); fleet resolves it and
scopes the call to that repository's top level.

**Supported tools** (9 total): `code_graph`, `code_impact`, `code_query`,
`code_context`, `code_map`, `code_flow`, `code_tests`, `code_reindex`,
`code_status`.

**What it accepts:** a folder path, absolute or relative to a folder the client
opened (via `roots/list`). Relative paths are resolved against each opened root
in turn; a path that exists under exactly one root is accepted; ambiguity
(found under two roots) or resolution failure returns `E-REPO-FOLDER-INVALID`.
Links that lead outside the root are refused.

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

Code tools allow repositories without an origin remote; `code_reindex` and
`code_status` work there. Only `kb_*` tools require an origin.

**How paths are resolved:** all file paths in the same call (`files`, `source_files`,
`source_file`, `session_files`, `file_path`) are resolved relative to the chosen repository's top level, not
the opened folder.

**Reply line:** a successful call that passed `repo_folder` gains one extra text
item: `Repository: <host/path> (<folder>)`, showing the repository's remote URL
(if present) and the resolved folder.

**What is not forwarded:** fleet removes `repo_folder` before the handler runs, so
it never reaches the code index provider. The provider only sees the repository
resolved from it and the other call fields.

**Background:** The old `repo_path` and `repo_remote_url` keys were removed
for two reasons. (1) Scope should come from who is calling, not from
untrusted input, so a sprint member cannot read another repository's code index.
(2) An MCP server built from a schema drops undeclared keys silently, so an old
caller using removed keys would switch repositories without knowing. The new
`repo_folder` key works differently: it is scoped (only inside folders the
session opened, never for member sessions), validated out loud, and optional
(the base rule applies when omitted). The old keys stay refused with
`E-SCOPE-KEY-REMOVED`.

**Remaining risk:** if Claude Code offers folders added with `--add-dir` as roots,
a session in a plain parent folder that forgets `repo_folder` indexes the added
repository, because code tools take the first root with an origin remote, else the first
root in a git repository. The
`Repository` line does not appear then (the input was left out), so a wrong pick
is silent. This is today's behaviour and stays, since nothing changes without the
input. Fleet cannot detect it, so a session in a parent folder should pass
`repo_folder` on every call.

**Multiple repositories from one parent folder:** when several repositories exist
under opened folders, code calls in each repository can start index builds in
parallel. Each worktree has its own index, but worktrees of one origin build one
at a time (next paragraph).

**Builds across worktrees of one origin.** Linked worktrees of one origin share
one status folder (run log and status record). A `repo_folder` call for one of
them answers `already-running`, names the other checkout, and starts nothing
while another checkout sharing that folder has a live analyze, so the shared log
and record are never overwritten. Until that build ends, `code_status` for the
waiting checkout shows `analyze` and `logPath` as null: the record is not its own.
Two rules decide "live":

1. When this server runs an analyze for another folder with the same status
   folder, that run is live until its process has ended, whatever the other
   checkout's index metadata, status record or log say. The check and the start
   happen without a pause in between, so two calls arriving together never both
   start.
2. Otherwise (the server restarted, or another server started the run) the
   shared status record decides: the run is live when it is not done, younger
   than six hours, its process is alive, and the index metadata does not show it
   finished. The metadata shows a finished run only when it names a commit AND
   was stamped after the run started, because gitnexus writes its metadata early
   in a build with an empty commit.

The second worktree can build as soon as the first process has ended. After a
server restart, a dead process whose id another program has since taken can still
count as running, for at most six hours after the run started. The same stricter metadata reading applies to a
`repo_folder` call's own recorded run. Calls without `repo_folder` keep the
earlier behaviour.

## Current status

`GitNexusProvider` is the default. `apra-fleet install` writes
`{ "provider": "gitnexus" }` to
`~/.apra-fleet/data/code-intelligence/config.json`, and `getProvider()` also
falls back to gitnexus when that file is missing, so the provider in use
matches the indexer that `/pm index`, `code_reindex` and every "no index"
remediation message point at.

`CodebaseMemoryProvider` (`src/tools/code-intelligence-codebase-memory.ts`)
is registered in the `PROVIDERS` map and is selected by
`{ "provider": "codebase-memory" }` in that config file or per member with
`code_intel_provider: 'codebase-memory'`. It follows the same
MCP client lifecycle as `GitNexusProvider`: a shared singleton client, a
`StdioClientTransport` over stdio, identity-guarded `onclose`/`onerror`
handlers that reset the cached client/connection-promise so the next call
reconnects from scratch, and a failure-reset path on a rejected connect.

Two guards run before the child process is ever touched:
- A pre-flight check verifies `~/.cache/codebase-memory-mcp/` exists and is
  non-empty (i.e. some project has been indexed); if not, the provider
  returns a structured "no index" result instructing the caller to index the
  project, instead of spawning the binary.
- Any connection failure or dead-client error is converted into a structured
  "offline" result (same MCP content-array shape, `isError: true`) rather
  than an unhandled throw, and the shared connection state is reset so the
  next call attempts a fresh connect.

`GitNexusProvider` is registered under the `gitnexus` key, which
`apra-fleet install` writes to the provider config. Joern was evaluated and
rejected (see above); no `JoernProvider` ships.

## Per-member provider selection

The `Agent` interface carries an optional `codeIntelProvider` field
(`'codebase-memory' | 'gitnexus' | 'none'`), and `register_member` /
`update_member` accept a matching `code_intel_provider` input so an
individual member's preferred provider can be set at registration time or
changed later. It is a per-member override of the fleet-wide default: a
member with `codeIntelProvider: 'none'` opts out of code intelligence
entirely, and a member with an explicit provider name routes to that
provider regardless of the global config.

Routing is wired end to end. `getProvider(memberId)`
(`src/tools/code-intelligence.ts`) resolves the calling member's
`codeIntelProvider` first and only falls back to the global config file when
the member has no override; an override naming a provider that is not
configured is a loud error, not a silent fallback. Every code-intel handler
(`handleCodeGraph`, `handleCodeImpact`, `handleCodeQuery`,
`handleCodeContext`, `handleCodeMap`, `handleCodeFlow`, `handleCodeTests`)
takes a `memberId` and passes it through, and `src/services/tool-registry.ts`
supplies it from `getActiveMemberId()`.

## KB initialization lifecycle: pre-init phase

Before a repo is indexed for code intelligence, a pre-init phase gathers
the information needed to show the user an informed opt-in prompt rather
than silently indexing (or silently failing) on first use. Two pure,
best-effort helpers back this phase:

- **Provider availability detection** -- checks whether the code-intel
  provider binary is installed and executable by invoking it with a
  version flag. It never throws: any spawn failure (binary missing,
  non-zero exit, timeout) degrades to a structured "not available" result
  carrying the underlying error message, rather than raising an exception
  that would need to be caught by every caller.

- **Index size estimation** -- walks a repo's file tree to project file
  count, total byte size, and an estimated indexing time, so the opt-in
  prompt can tell the user roughly what indexing will cost before they
  agree to it. The walk respects `.gitignore` patterns (a minimal glob
  matcher, not a full gitignore spec implementation, but covering the
  common anchored/unanchored/wildcard cases repos actually use) plus a
  fixed set of default excludes (`node_modules`, `.git`, `dist`, `build`,
  `out`, `coverage`, `.cache`, `vendor`) that are never meaningful to
  index regardless of gitignore content. Like provider detection, it never
  throws -- any walk failure degrades to a zeroed or partial estimate
  rather than propagating. Note the glob matcher does not implement
  negation patterns (`!pattern`); a gitignore that re-includes a path under
  an otherwise-excluded directory will still have that path excluded from
  the estimate. This is acceptable for a rough pre-init size estimate, but
  the init phase's actual file-selection logic (not yet built) should not
  assume this matcher's semantics are gitignore-complete.

This pre-init phase is scaffolding for the init phase (first-time repo
indexing with a progress-reporting opt-in prompt) and the update phase
(incremental re-indexing on code changes triggered by staleness
detection). Neither the init nor the update phase has been built yet, so
the pre-init helpers are not currently invoked from any call path -- they
exist ahead of their consumer, with unit test coverage locking in their
contract so the init-phase implementation can build on a stable interface.
