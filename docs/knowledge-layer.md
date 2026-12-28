# Knowledge Layer

The Knowledge Layer gives every agent a persistent, structured memory across
sessions. Instead of re-reading the same files at the start of each run, an
agent primes its session from the KB and only reads files that have changed.

---

## Architecture Overview

The layer has two planes:

```
+---------------------------+      +---------------------------+
|   KB Service (Memory)     |      |  Codebase Plane (GitNexus)|
|                           |      |                           |
|  MemoryProvider interface |      |  AST-level codebase graph |
|  - SqliteProvider (local) |      |  - symbol definitions     |
|  - HttpKbProvider (http)  |      |  - call graphs            |
|                           |      |  - file impact analysis   |
|  16 kb_* MCP tools:       |      |  MCP server: npx gitnexus |
|  kb_capture  kb_query     |      |  Fleet proxies 7 of its   |
|  kb_context  kb_invalidate|      |  tools: code_graph,       |
|  kb_session_prime         |      |  code_impact, code_query, |
|  kb_promote  kb_harvest   |      |  code_context, code_map,  |
|  kb_setup    kb_export    |      |  code_flow, code_tests    |
|  kb_import   kb_list      |      |                           |
|  kb_stats    kb_feedback  |      |                           |
|  kb_freshness_sweep       |      |                           |
|  kb_reconcile_prefilter   |      |                           |
|  kb_resolve_contradiction |      |                           |
+---------------------------+      +---------------------------+
            |                                   |
            +-------------- LLM --------------- +
                      (orchestrates both planes)
```

**KB Service (Memory plane)**: stores learned knowledge -- context-cache entries,
learnings, runbooks, and knowledge -- in a SQLite database. The `MemoryProvider`
interface lets the backend be swapped with no code change.

**Codebase Plane (GitNexus)**: an AST-level graph of the repository. Provides
structural context that the KB does not store: symbol definitions, call graphs,
file impact chains. GitNexus is an MCP server the LLM calls directly.

The two planes are **independent**. `kb_session_prime` returns a list of
`recommended_gitnexus_calls` that the LLM should dispatch after priming the KB.
Neither plane calls the other -- the LLM orchestrates both.

---

## MemoryProvider Abstraction

All KB tools operate through the `MemoryProvider` interface
(`src/services/knowledge/types.ts`):

```typescript
interface MemoryProvider {
  init(): Promise<void>;
  capture(input: KBEntryInput): Promise<{ id: string; audn_decision: AudnDecision }>;
  query(opts: QueryOptions): Promise<KBResult>;
  context(files: string[]): Promise<FileContextResult[]>;
  invalidate(files: string[]): Promise<{ invalidated: number }>;
  getLinked(id: string): Promise<KBEntry[]>;
  prime(opts: PrimeOptions): Promise<PrimedContext>;
  promote(id: string, reason?: string): Promise<...>;
  sync(opts?: SyncOptions): Promise<SyncResult>;
}
```

Two concrete implementations exist:

| Provider | Module | Use case |
|----------|--------|----------|
| `SqliteProvider` | `src/services/knowledge/sqlite-provider.ts` | Default. Local SQLite, zero config. |
| `HttpKbProvider` | `src/services/knowledge/http-provider.ts` | Shared central server for a team. |

`getKbProviders(repoPath)` (`src/services/knowledge/kb-providers.ts`) is the
single accessor every KB tool goes through to reach a provider. It is the only
place in the codebase that resolves a repo to its database -- there is no
second entry point. Run `kb_setup` to write the local config. That config is
install-wide: one `FLEET_DIR/knowledge/config.json` selects the provider for
every repo this fleet install serves (`kb_setup` only places the
git hook), even though each repo's entries stay in their own KB -- see below.

---

## Per-repo KB isolation

The fleet server is one long-lived process that serves many members working
in many different repos, so nothing about the server's own working directory
can identify which repo a given tool call is about. Apart from the
optional `repo_folder` input [below](#optional-repo_folder-input-scope-from-a-parent-folder),
no `kb_*` tool takes a scope argument. Instead the KB a call reads or writes is derived from **who
is calling** -- the calling session's "self" (below).

**The removed scope keys are refused, not ignored.** Before the redesign every
`kb_*` tool took `repo_path` and `repo_remote_url` (`kb_stats` and `kb_import`
also took `repo`). An MCP server built from a zod shape strips undeclared
keys before the handler runs, so simply deleting them would have silently
re-pointed an existing caller at a different KB. Instead every `kb_*` input
schema still declares the three keys, described as `REMOVED`
(`KB_REMOVED_SCOPE_KEYS_SHAPE`, `src/services/knowledge/kb-removed-scope-keys.ts`),
and the `kb_*` tool wrapper in `src/services/tool-registry.ts` refuses any call
carrying one (any value but absent/undefined) with `E-SCOPE-KEY-REMOVED`
before any KB is resolved or opened. The message names every removed key
present and what replaces it (drop it, or use `repo_folder` where it is supported -- a member session acts on
its registered work folder, a remote member's KB identity is its registered
origin remote, and a FULL session acts on its first client root inside a git
repository with an origin, or the server's working folder when the client offers
no roots;
`kb_import` keeps `path` for naming a bible file).

- **Member session** (`?member=<uuid>` or a member JWT): the member's
  registered work folder. The session's member id travels from the HTTP
  transport to the handler through an `AsyncLocalStorage` lane
  (`src/services/tool-scope.ts`), so handlers never receive it as a parameter.
- **Full session** (no member identity): the MCP client's roots
  (`roots/list`). The first offered root inside a git repository with an
  origin remote wins, and stands for that repository's top level, so a client
  opened in a subfolder is scoped to the repository -- for both `kb_*` and
  `code_*`, so one session never scopes its kb and code tools to two different
  repositories. The fleet server's own working folder (`process.cwd()`) is used
  only when the client offers no roots (it lacks the `roots` capability or
  returns an empty list). When roots are offered and none qualifies the call is
  refused, never answered from the server folder, which may be an unrelated
  repository. That includes roots that are not folders on the server's host: a
  remote HTTP client's roots are paths on its own machine, so such a client calls
  from a member session instead.
  A server auto-started with an
  unrelated working folder (e.g. a system directory) therefore works from any
  client opened in a repository.

  Roots are fetched once per session, on its first `kb_*`/`code_*` call,
  through that call's own request (`src/services/session-roots.ts`), cached,
  and refetched after `notifications/roots/list_changed`. A failed or
  timed-out fetch is not "no roots": the call is refused with
  `E-SELF-NO-WORKFOLDER` naming the failure, nothing is read or written, and
  the next call asks again. The selection is made once per call (`resolveSelfSession()`,
  memoized in the tool-call context) and shared by kb (self) and code (self).
  A member session never reads roots.

  **Extension for `code_*` only** (not part of the base rule): a code index
  needs no origin remote, so when roots are offered and NONE is in a git
  repository with an origin, `code_*` falls back to the first offered root in a
  git repository. `kb_*` calls in that session fail with
  `E-SELF-NO-REMOTE` naming that no offered root has an origin remote, so kb
  and code still never resolve to two different repositories.

  When neither works, the error names the missing piece: roots were offered
  but none is a folder on this host (`E-SELF-NO-WORKFOLDER`), none is in a git
  repository (`E-SELF-NOT-A-REPO`), or none has an origin (`E-SELF-NO-REMOTE`, kb
  only), asking for the roots failed (`E-SELF-NO-WORKFOLDER`), or the client offered no
  roots and the server folder is not a git repository / has no origin
  ("This is a FULL session (no member identity) and the client offered no MCP
  roots, so its scope is the fleet server's own working folder, ...").

`resolveSelfAnchor()` (`src/services/knowledge/kb-self.ts`) performs the
resolution and `getSelfKbProviders()` feeds the result to `getKbProviders`.
KB identity comes from the folder's origin remote, so a folder that is
missing, not a git repository, or without an origin remote is refused with a
typed error carrying a one-line remediation, never silently mapped to a
directory-name or `default` KB:

| Code | Meaning | Remediation (member session) |
|------|---------|------------------------------|
| `E-SELF-NO-WORKFOLDER` | the work folder is unset, missing or not a directory | create the folder, or re-register the member with an existing work folder (`register_member` / `update_member`) |
| `E-SELF-NOT-A-REPO` | the folder is not a git repository | run `git init` (or clone the project) there and add an origin remote |
| `E-SELF-NO-REMOTE` | no origin remote (or, for a remote member, no single known origin URL) | run `git remote add origin <url>` there; for a remote member, record the origin on the member (`update_member git_repos: ["<origin url>"]`) or call from a session on the member's own host |

For a FULL session on the server-folder path every remediation leads with the
same fixes: open the client in the intended repository (a client that offers
MCP roots), restart the fleet server with its working folder set to it, or
call from a member session of a member registered on it (then, as applicable,
make that folder a git repository with an origin remote). The error text is
`<code>: <problem> Remediation: <fix>`, one line.

**Remote members.** A remote member's work folder is a path on another host,
so git cannot be shelled out for it. Its KB identity is the single origin URL
recorded on the member (`knownRepoRemoteUrl`, set via `update_member
git_repos`), and the folder is passed through verbatim as the anchor. KB
tool calls for such members are executed on the member itself (see
[Member-session tool calls](#member-session-tool-calls)).

**In-process callers may pass an explicit anchor.** Callers that already know
exactly which repo they mean (the `execute_prompt` post-dispatch harvest, the
`kb commit` CLI) pass a `KbAnchor` as the handler's *second* argument. It is
not part of any tool input schema, so no MCP client can supply it.

Every `kb_*` tool description carries a shared note (`KB_SELF_NOTE`) stating
that scope is the calling session's own KB, that the removed scope keys fail
with `E-SCOPE-KEY-REMOVED`, and listing the three self-resolution error codes.

### Optional `repo_folder` input (scope from a parent folder)

A session opened in a folder holding several repositories cannot use the `kb_*`
or `code_*` tools without additional information. Six kb tools and all nine
code tools accept an optional `repo_folder` input to specify which repository
to work with per call.

**When to use:** when the client is opened in a folder that is not itself a git
repository, or when multiple repositories exist under opened folders. The input
names a folder (absolute or relative to an opened folder); fleet resolves it and
scopes the call to that repository's top level.

**Supported tools** (15 total): `kb_query`, `kb_context`, `kb_session_prime`,
`kb_capture`, `kb_feedback`, `kb_capabilities`, and all nine code tools:
`code_graph`, `code_impact`, `code_query`, `code_context`, `code_map`,
`code_flow`, `code_tests`, `code_reindex`, `code_status`. The other 13 kb
tools refuse `repo_folder` with `E-REPO-FOLDER-UNSUPPORTED`.

**What it accepts:** a folder path, absolute or relative to a folder the client
opened (via `roots/list`). Relative paths are resolved against each opened root
in turn; a path that exists under exactly one root is accepted; ambiguity
(found under two different roots) or resolution failure returns `E-REPO-FOLDER-INVALID`.
Links that lead outside the root or to outside any root are refused.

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

`E-REPO-FOLDER-UNSUPPORTED` carries a different fix for each of its causes: a
member session uses its registered work folder; a client with no usable roots
must be opened inside the repository (or a folder containing it); the other 13
kb tools do not take the input. `server.json` carries `kb_repo_folder: true`;
there is no off switch.

**How paths are resolved:** all file paths in the same call (`files`, `source_files`,
`source_file`, `session_files`, `file_path`) are resolved relative to the chosen
repository's top level, not the opened folder.

**Reply line:** a successful call that passed `repo_folder` gains one extra text
item: `Repository: <host/path> (<folder>)`, showing the repository's remote URL
and the resolved folder. Calls without the input carry no such line. The line is
added only on success; refusals carry the error code and advice instead.

**What is not forwarded:** fleet removes `repo_folder` before any handler runs, so
it never reaches the remote knowledge server or code index provider -- the server
only sees the repository resolved from it and the other call fields.

**Call log:** only kb tools write call log lines (code tools do not). Lines carry a
`repository=` field and refused `repo_folder` calls are logged too. Logged values
are clipped and double quotes become single quotes, so a caller-supplied value
cannot forge another log field. The repository's origin is re-read on every
`repo_folder` call, so a changed remote is picked up without a restart; the
cost is a few synchronous git spawns per call.

**Background:** The old `repo_path` and `repo_remote_url` keys were removed
for two reasons. (1) Scope should come from who is calling, not from
untrusted input, so a sprint member cannot read another repository's KB. (2) An MCP
server built from a schema drops undeclared keys silently, so an old caller using
removed keys would switch repositories without knowing. The new `repo_folder` key
works differently: it is scoped (only inside folders the session opened, never for
member sessions), validated out loud, and optional (the base rule applies when
omitted). The old keys stay refused with `E-SCOPE-KEY-REMOVED`.

**Remaining risk:** if Claude Code offers folders added with `--add-dir` as roots,
a session in a plain parent folder that forgets `repo_folder` reads from or writes
to the added repository, because fleet takes the first root with an origin. The
`Repository` line does not appear then (the input was left out), so a wrong pick
is silent. This is today's behaviour and stays, since nothing changes without the
input. Fleet cannot detect it, so a session in a parent folder should pass
`repo_folder` on every call.

**Provider caching is keyed by (slug, repoPath), not slug alone.** Two callers
that resolve to the same project slug but different anchors get distinct
provider instances, each anchored at its own `repoPath`. `repoPath` is
load-bearing: it is the root the capture basis check and the freshness
re-hash resolve relative `source_files` against. Keying on slug alone let the
first caller fix the anchor for everyone. Concurrent calls for the identical
pair still share one provider. The global KB has exactly one instance and its
own single-slot cache.

**Slug resolution must not confuse "no auth" with "no host".** The slugifier
strips a userinfo prefix from HTTPS remotes (`user@` in
`https://user@host/...`) but must bound that strip to the authority section
of the URL; an unbounded strip on a plain HTTPS remote consumes the rest of
the string and collapses the slug to empty. Plain-HTTPS and SSH remotes for
the same repository must slugify to the same value.

**A non-existent anchor is never replaced by `process.cwd()`.**
`getKbProviders(cwd, remoteUrl)` uses `process.cwd()` only when `cwd` is
omitted entirely; an explicit `cwd` that does not exist on this host (the
normal case for a remote member) is used as-is. Because such an anchor cannot
verify anything about this host's tree, `SqliteProvider` suppresses freshness
verdicts entirely when its anchor is missing (`anchorIsMissing()`), at both
prime and sweep: otherwise every relative basis path would fail to resolve
and the whole batch would be marked stale against a tree never checked.
Suppression is all-or-nothing per call. Capture needs no equivalent guard:
`assertCheckableBasis` already fails closed. `kb_export` and `kb_import` need
a real local directory (to write or locate the bible file), so they still
validate the resolved folder and fail hard rather than degrade.

**The single-accessor invariant is enforced textually, not structurally.** A
source-level guard checks that no code path calls the deleted service-style
accessor or `getKbProviders()` with no argument. It cannot catch a
*different* route to a provider, such as constructing a provider class
directly with no explicit path -- that still falls back to `process.cwd()`.
Any new provider-construction site must take an explicit repo path from its
caller; do not rely on the guard test alone.

### Read defaults

`kb_query`, `kb_list` and `kb_session_prime` default to CONFIRMED, undisputed
entries only. `confidence` is a list input, so a caller wanting other tiers
names them explicitly; internal callers that need UNVERIFIED or INFERRED
entries (e.g. reconcile and prime paths) pass an explicit list. `flagged_only`
is exempt from the default because its purpose is to surface disputed entries.

**A MEMBER `kb_query` without `limit` returns small results.** It returns at
most 6 summary rows, counted after the project and global results are
merged. Each row carries `id`, `type`, `title`, `summary`, `confidence`,
`source_files` and `symbols`, and `l2_expanded` is empty. Pass any `limit` to
get the previous shape: up to that many full rows per side, plus the content
of the top 5 hits. FULL sessions, `own_scope` reads and `flagged_only`
reads keep the full shape. FULL sessions keep the default of 20 rows. The constants
are `MEMBER_DEFAULT_LIMIT` and `MEMBER_SLIM_ROW_KEYS` in
`src/tools/kb-query.ts`. The cap of 6 and the size drop are measured in
`docs/kb-recall-measurements.md`.

**Look up by file: `kb_query` `files` / `symbols`.** `files` (repo-relative
paths; a directory matches the files under it, `src/services` matches
`src/services/a.ts` but not `src/services-old/a.ts`) and `symbols` (exact
names) are a HARD filter, not a ranking signal: only entries whose
`source_files` cite one of the files or whose `symbols` name one of the
symbols come back (with both, either match keeps an entry), however strongly
another entry matches `query`. Ranking inside the kept set is unchanged
(keyword ranking with `query`, newest first without it); either field may be
used without `query`. A `files` path is normalised (backslashes, repeated
`/`, a leading `./`, a trailing `/`; an absolute path inside the repository
becomes repo-relative, before any store, http included, is asked); `.` alone
is refused. Stored `source_files` are kept as captured and compared with only
backslashes converted to `/` and one leading `./` dropped; other non-canonical
stored forms (repeated `/`, more than one leading `./`) are not matched.
SQLite applies it in SQL next to the tag
filter (`src/services/knowledge/cited-filter.ts`). Under the http provider it
is sent only when the KB server lists the field in `query_filters` of
`GET /api/kb/capabilities` (fleet's `kb-server` lists `files` and `symbols`);
otherwise `kb_query` fails with `E-KB-HTTP-UNSUPPORTED` naming the filter
before anything is sent, and fleet re-applies the filter to whatever a server
answers. A request naming neither field is not filtered by file or symbol.

**`kb_list` also accepts a single-tier string.** `kb_list`'s `confidence` is a
list, and one tier as a string (`"INFERRED"`) is accepted too: a string is read as the one-element list, so
`{ confidence: "INFERRED" }` and `{ confidence: ["INFERRED"] }` return the
same result (and, being an explicit tier, both opt out of the dispute filter).

**`kb_context` defaults to CONFIRMED + INFERRED (decision).** Its default
tier set is `["CONFIRMED","INFERRED"]`, undisputed (`KB_CONTEXT_DEFAULT_CONFIDENCE`,
`src/tools/kb-context.ts`, pinned by `tests/knowledge/kb-confidence-default.test.ts`).
`kb_context` answers only "is my cached summary of this file still current?",
and a context-cache entry's freshness is decided mechanically by its content
hash against the file on disk -- not by trust in its claims. `kb_capture`
stores at most INFERRED and context-cache entries are rarely promoted, so the
CONFIRMED-only default reported almost every file missing. UNVERIFIED
(harvest output) stays opt-in. In a MEMBER session the default read merges
the member's checkout bible (CONFIRMED) with the member's own
CONFIRMED/INFERRED captures from the per-repo DB (tagged
`member:<caller uuid>`), so it never exposes another member's captures; its
global-KB fallback stays CONFIRMED-only. An explicit confidence list is split
the same way for `kb_query`, `kb_list`, `kb_context` and `kb_session_prime`:
CONFIRMED from the checkout bible, INFERRED/UNVERIFIED only from the member's
own captures, merged for a mixed request.

**Mixed-tier split read (invariants).** The split lives in one helper
(`getMemberSplitRead` / `mergeSplitById`, `src/services/knowledge/kb-self.ts`)
shared by all four read tools. It applies only to a member session whose tier
list names CONFIRMED plus at least one other tier. FULL sessions, explicit-anchor
callers, CONFIRMED-only reads and reads naming only non-CONFIRMED tiers keep
their previous path. The CONFIRMED half is the checkout bible plus the untagged
global KB; the other half is the per-repo DB and global KB filtered to
`member:<caller uuid>` and asks for every requested tier, CONFIRMED included,
so the member's own capture promoted to CONFIRMED in the per-repo DB is
returned before it reaches the bible. Results merge by id and the bible copy wins on a
duplicate. Under the http project provider the split still applies, with the
KB server in place of the per-repo DB: the own half is the server, owner-tagged
(checked by fleet on the entry tags the server returns). The CONFIRMED half is
the KB server too, for every read tool (`kb_query`, `kb_session_prime`,
`kb_context`, `kb_list`): the bible is not used under http. A mixed read over http therefore has the same shape as over SQLite
and never shows another member's unconfirmed captures. One difference follows
from the store, not the split: on the server the member's own promoted capture
is part of the CONFIRMED set, so it arrives in the CONFIRMED half (and counts
toward `kb_session_prime`'s cold-seed threshold). Any other non-sqlite per-repo
KB is refused with a typed error naming the tool. Ordering invariant: `mergeSplitById` does not re-sort by id. The
bible (CONFIRMED) half comes first, then the member's own captures not already in
it, and a `limit` is applied after the merge, so a limited mixed `kb_list` or
`kb_query` result starts with (is a superset of) the limited CONFIRMED-only
result. A member `kb_query` with no explicit limit is ordered bible view rows,
then global CONFIRMED rows (title de-duplicated against the view, exactly the
CONFIRMED-only set), then the member's own repo captures, then its own global
captures, and the cap (6) is applied last, so the mixed result still contains
every CONFIRMED-only row. The tool descriptions, the memory-contract bindings and spec, and a
wording test must all describe this scope together.

**Member `flagged_only` and the global KB.** The global half of a member
`kb_query({flagged_only: true})` is passed through `filterOtherMembersUnconfirmed`
(`kb-self.ts`), which drops non-CONFIRMED entries tagged with another member's
`member:<id>`. CONFIRMED, untagged and the caller's own entries stay. FULL
sessions are not filtered. `kb_capture` tags a member's global capture with its
owner tag, so the filter covers every member capture.

**Sprint KB injection.** The engine injects the KB block only for planner,
plan-reviewer, doer and reviewer (per-round reviews and the final review), on
any member, verified or not, remote or local (`KB_BLOCK_ROLES` in
`fleet-sprint/kb.mjs`). Deployer, the test runners and harvester get no block
and the engine does no KB read for them. The block is always fetched
from the kb_maintainer member, so a non-maintainer remote member still receives
the project knowledge.

Block shape (`kbKnowledgeBlock`): at most 12 CONFIRMED, undisputed entries in
relevance order, rendered as one line of compact JSON inside the untrusted-data
fence. Each row is `{title, summary, source_files}` -- no `confidence`
(always CONFIRMED). `summary` is capped at 300 chars, cut on a word boundary
and ending in `...`; only such a cut row also carries the entry `id`.
`source_files` lists the first 3 files plus a `"+N more"` string when more
exist.

### Member-session tool calls

A member session sees a reduced tool list. The allowlist lives in one
dependency-free module (`src/services/member-tool-allowlist.ts`) and is an
explicit list (`MEMBER_BASE_TOOLS`), not a `kb_`/`code_` prefix rule: every
`code_*` tool, `version`, `report_status`, `session_stats`, `query_errors`, and the `kb_*`
tools that do not mint CONFIRMED or administer the KB. A newly registered
`kb_`/`code_` tool is NOT member-visible until it is added there on purpose.
Enforcement is deny-by-omission: the tool registry's proxy simply does not
register tools outside the scope for that session (calling one is an
unknown-tool error), and an unregistered `?member=` id is rejected with 403
by the HTTP transport. The `agy` provider's member tool lists and the Claude
deny rules are derived from the same allowlist.

The KB write policy for member sessions:

| Tool | Member session |
|------|----------------|
| `kb_setup` | never (it writes the install-wide provider config and stores credentials) |
| `kb_export` | never (it auto-commits into the work tree) |
| `kb_promote`, `kb_resolve_contradiction`, `kb_reconcile_prefilter` | only the kb_maintainer session (they mint CONFIRMED) |
| `kb_import` | yes; but an explicit `path` (other than the session's own `.fleet/kb-canonical.json`) needs the kb_maintainer grant, else it is refused with `E-KB-MAINTAINER-REQUIRED`; without the grant the own bible is read as committed at `HEAD` (never the work-tree file), with no committed copy nothing is imported (`E-KB-MAINTAINER-REQUIRED`), and a committed bible whose git blob id the maintainer side never recorded (via `kb_bible_commit` or a FULL / kb_maintainer `kb_import`) is refused the same way with nothing imported (see kb-trust-model.md) |
| `kb_invalidate` | yes; but without the kb_maintainer grant it never retires a CONFIRMED entry (by `ids` or `files`) -- those ids are left untouched and listed in `refused`; under an http KB `ids` is sent as `POST /api/kb/invalidate {ids}` (a MEMBER session's own-scope and `keepConfirmed` limits are applied before sending, so an id it may not discard is never sent), and `files` in a MEMBER session is refused with `E-KB-HTTP-UNSUPPORTED` |
| `kb_capture` | yes; but without the kb_maintainer grant `supersedes` never retires a CONFIRMED entry -- the capture links to it (`refines`, both live) and lists it in `refused` |
| every other `kb_*` (incl. `kb_bible_commit`) | yes |

The kb_maintainer session is a member session the sprint engine opens with
its kb_maintainer grant: `origin=engine&kb_maintainer=1` on the member URL
(`connectFleetMember(id, { origin: 'engine', kbMaintainer: true })` locally,
`apra-fleet call --kb-maintainer` on a remote member). The engine opens it
only for the member it chose as a repository's kb_maintainer, to apply the
reviewer's promotions and the bible commit there. `kb_maintainer=1` without
`origin=engine` is ignored. Agent sessions on a member -- including on the
maintainer -- use the plain `?member=<uuid>` entry, so they never see
`kb_promote`, `kb_resolve_contradiction` or `kb_reconcile_prefilter`: a role reports promotions in its
output and the engine applies them. The grant is an unauthenticated loopback
URL parameter like `?member=` itself: it keeps agent sessions off the
CONFIRMED-minting tools, it is not a security boundary against a local
process, which can always open a FULL session. A FULL session (no member
identity) sees every tool.

The per-folder MCP entry that gives a member this scoped session, and its
install/verification flow, are described in
[member-fleet-mcp-wiring.md](member-fleet-mcp-wiring.md); code tool readiness in
[code-index-readiness.md](code-index-readiness.md).

Per-member call counts: the server counts every `kb_*` and `code_*` call
made from a MEMBER session against that member's uuid, aggregated across all
of its sessions, in memory (`src/services/member-call-counts.ts`, recorded in
the tool registry's shared handler wrapper). `session_stats` returns
`{ member_id, since, kb, code, total, tools }` for the calling member (a FULL
session must pass `member_id`). Sessions opened with `origin=engine` on the
MCP URL -- set only by the engine's `memberCall` (via
`connectFleetMember(id, { origin: 'engine' })`) and the `apra-fleet call`
verb -- are not counted, so the engine's own reads (including the
`session_stats` snapshots it takes around each dispatch) never inflate a
member's numbers. `since` is the counter start (server process start); a
change between two snapshots means the server restarted.

The `apra-fleet call` CLI verb (`src/cli/call.ts`) lets a process on a member
host call a tool as that member: arguments come from a file only (never the
command line) and failures are typed errors. The engine's `memberCall`
helper runs a local member's call in-process and a remote member's call by
`send_files` of the args file plus `execute_command` of the verb, using a
charset-validated command string; it is the path all engine KB calls take.
The client's `connectFleetMember` and `close()` release the session with an
HTTP `DELETE`. Consequences: a remote member needs `apra-fleet` installed and
registered on it (see `apra-fleet install --member`) or its KB calls fail
(logged as non-fatal), and each remote KB call costs one file transfer plus
one command execution -- captures are not batched. The args file is staged
under `.apra-call/` in the member's work folder, which sits inside its git
checkout, so the engine must never leave it behind as untracked content:
before the first send to a member it appends `.apra-call/` to the checkout's
git exclude file (resolved with `git rev-parse --git-path info/exclude`, so
subdirectories and linked worktrees work; idempotent; a no-op outside a git
repo), and after every call, whatever its outcome, it deletes the args file.
A failed exclude or delete is logged and never masks the call's own result.
Both operations are built per member shell (POSIX and PowerShell
`-EncodedCommand`) from strictly validated relative paths that are rejected,
never escaped. This adds one to two extra command round trips per remote call.
Short-lived tool-only
member sessions register in the session registry when no live channel
session exists, so they can briefly appear as the member's online session.

---

## Trust model (enforced)

Every entry carries a confidence tier and moves up a mostly-one-way ladder:

```
UNVERIFIED  ->  INFERRED  ->  CONFIRMED
```

Exactly one rung of that ladder is also reversible: `kb_demote` lowers a
CONFIRMED entry back to INFERRED (never a ladder in its own direction, and
never below INFERRED) -- see
[kb-trust-model.md](kb-trust-model.md#kb_demote-is-the-only-way-back-down-and-only-one-rung)
for the full rule, the one case it is for, who can demote what, and the bible
tombstone mechanism that carries a demotion across clones.

- `UNVERIFIED` -- extracted but unchecked (auto-harvested from a transcript, a
  raw session insight). Lowest trust.
- `INFERRED` -- verified by reading source, or captured deliberately. Default,
  and the ceiling for `kb_capture`.
- `CONFIRMED` -- the reviewer approved the code the entry describes. Highest.

**The clamp is enforced at two layers.** `kb_capture` clamps any incoming
`CONFIRMED` down to `INFERRED` in the tool handler (returning
`confidence_clamped: true` and appending a note to content -- the user-facing
signal; the flag is also true for a user-directive, which is stored UNVERIFIED
as a pending proposal, and in general whenever stored confidence differs from
requested). But the HTTP route `POST /api/kb/capture` calls `provider.capture()`
directly and bypasses the handler, so the same clamp is ALSO enforced inside
`SqliteProvider.capture()` -- the choke point every route shares. The handler
clamp is UX; the provider clamp is enforcement. No route can mint `CONFIRMED`
through capture.

**`kb_promote` is the sole path to `CONFIRMED`.** It steps an entry up exactly
one rung and appends the reason as an evidence trail. The workflow is therefore
always capture-at-INFERRED, then promote-after-review.

**User directives are the one exemption, and they are quarantined.** A
`type='user-directive'` entry (a standing instruction: "always do X", "we
decided Z") is the only type that can hold `CONFIRMED` without promotion. But
the directive gate in `capture()` forces every incoming directive to a pending
proposal first -- UNVERIFIED + `flagged_for_review` + tag `directive:pending` +
scope `project`, never surfaced by default retrieval. Activation is CLI-only
(`apra-fleet kb approve-directive`); no MCP/HTTP route and no bible import can
activate a directive. This is the unforgeable tier.

The two capture-level exemptions to the clamp are: (1) `kb_promote` (a separate
method, not capture), and (2) import mode inside `capture()` for the bible
channel -- an INTERNAL parameter that no deserialized route can set (the HTTP
route passes exactly one argument; the MCP handler builds input from zod-parsed
fields). `capture()` additionally NORMALIZES the `source` field: a
caller-supplied `source='import'` or `'promotion'` arriving via a deserialized
body is overwritten unless the internal import mode is actually engaged, so
forged trusted-channel provenance is impossible.

See [kb-trust-model.md](kb-trust-model.md) for the ladder in full.

---

## The canonical bible

The SQLite database is one developer's private, warm working memory. The
**canonical bible** is the team's shared, git-native slice of it:

- `kb_export` merges `CONFIRMED`, non-superseded, non-stale PROJECT entries
  into `<repo>/.fleet/kb-canonical.json`, additively. An entry qualifies only
  when every file it cites has a recorded per-file hash (`source_file_hashes`)
  matching that file's content at the repo's HEAD commit (the git blob id of
  `HEAD:<path>`, the same digest `git hash-object` stored at capture); an
  empty basis or a file absent at HEAD excludes it. Uncommitted edits in the
  work tree never change the verdict, and a folder that is not a git work
  tree is refused (no fallback to hashing disk).
  `kb_bible_commit` applies the same rule. `kb_export` is purely additive:
  entries already in the bible are never removed or rewritten (the bible
  entry wins on an id clash); when nothing new qualifies the file is left
  byte-identical and nothing is committed.
- `kb_bible_commit` additionally removes bible entries that the maintainer's
  KB holds as superseded or invalidated, and lists each removal in both its
  response and the commit message. Removals therefore land only when the
  engine runs a commit round; a round with no new confirmations is skipped, so
  a removal waits for the next promotion round.
- Format v3: each entry carries a stable field set -- `{id, type, title,
  summary, symbols, source_files, source_file_hashes, confidence,
  updated_at}` -- id-sorted for meaningful diffs and ASCII-escaped so it
  honours the repo's ASCII-only rule. `source_file_hashes` is the stored
  basis, so freshness travels with the knowledge across clones. Both writers
  refuse duplicate ids. `kb_import` keeps a carried basis verbatim; v1/v2
  entries get a local freshness-only basis (`local_basis_only`) hashed from
  the importing clone, so they still go stale when code drifts, but it is
  never exported or used for admission, so they cannot be re-admitted until
  recaptured.
- A folder that is not a git work tree fails with `E-BIBLE-BASIS-NOT-GIT`. An
  entry citing no files is skipped as `no_source_files` (distinct from
  `basis_mismatch`); the engine keeps `basis_mismatch` ids queued for a
  bounded number of rounds because a transient mismatch can clear, and offers
  each one to the next reviewer as a re-verification candidate naming the
  changed cited files: a CONFIRM re-promotes it (kb_promote re-stamps the
  basis at HEAD) and the next bible commit merges it; a refusal, or no verdict
  by the end of the retries (the final review at the latest), drops it with a
  WARN naming the id, the changed files and how to retrieve it. A dropped
  entry stays CONFIRMED in the maintainer's KB and is listed in the sprint
  analysis. Before the final review the engine also re-sends every id this
  sprint's bible commits merged, so an entry a later code commit drifted is
  re-verified the same way (or withdrawn from the branch bible) and the PR
  head carries no drifted sprint entry.
- With `scope='global'` it exports the GLOBAL KB to
  `.fleet/kb-canonical-global.json` (committed in the platform repo so the
  installer can distribute team-wide conventions).
- **Cold-seed:** when a KB is nearly empty (`kb_session_prime` under
  `COLD_KB_MAX=3`), prime reads the bible for OUTPUT only to warm the session.
  Cold-seed never writes the database and never activates a directive; the write
  path into a warm KB is `kb_import` (see below).

Member sessions read the bible through an in-memory view, and sprint writes are routed through one maintainer per repository that commits each round with `kb_bible_commit`; see [kb-member-view-and-maintainer.md](kb-member-view-and-maintainer.md). Both `kb_bible_commit` and `kb_export` (scope=project) admit an entry only through the same basis predicate: every cited source file must still hash to its recorded basis, otherwise `kb_bible_commit` skips the id with reason `basis_mismatch`.

### Why the DB is central and the bible is in-repo

The SQLite database is the source of truth deliberately, and the bible is a
projection of it, for a merge-cost reason. A binary SQLite file committed to git
would make branch merges painful -- two branches writing rows produce an opaque
binary conflict git cannot resolve, and the file churns on every read
(use-count bumps, freshness bits). The bible is instead a git-native, diffable,
per-project JSON artifact: a text file that merges like source, reviews like
source, and carries only the durable, CONFIRMED slice. Branch confusion -- the
bible on branch B describing files as they are on B -- is handled AFTER the
merge by `kb_import` (write the merged bible into the local DB) and
`freshnessSweep` + the reconcile flow (re-hash against the merged worktree so
wrong-branch claims go stale and contradictions are arbitrated). See
[kb-reconcile-architecture.md](kb-reconcile-architecture.md).

### Auto-commit at export

`kb_export` COMMITS the bible itself after writing it, so the reviewer-verdict
-> promote -> export chain reaches git with zero manual steps. This is code, not
agent discretion (the KB Agent is MCP-only and has no git access). The commit
is deliberately narrow:

- **Dedicated identity** `pm-kb <kb@pm.local>` -- distinct from the human author
  and from the KB Agent's git-less session.
- **Pathspec-only:** `git add <bible-path>` then `git commit -- <bible-path>`,
  so unrelated staged or dirty working-tree state is never swept in.
- **Content-gated:** it commits only when `git status --porcelain` shows the
  bible actually changed; re-exporting an identical bible is a no-op.
- **Non-fatal:** any git failure (not a repo, no git binary, hook rejects, index
  lock) is logged and swallowed -- the export already succeeded.
- **Off-switch:** `{ "bible": { "autoCommit": false } }` in the KB config
  disables it. A missing config or a config with no `bible` section degrades to
  the default (ON). A *malformed* config degrades to OFF -- "I could not read
  your settings" must not be the moment the tool starts committing for you.
- **Shrink guard:** the auto-commit is skipped (the file is still written) when an export would shrink the bible, unless `bible.autoCommit` is explicitly true. Because
  project-scope export is additive and never drops entries, the guard can
  only trigger for `scope='global'`.
- **No push.** The commit rides the branch's existing push flow; `kb_export`
  never pushes.

---

## Bidirectional staleness

A `context-cache` entry stores a per-file hash basis (`source_file_hashes`, a
JSON map) at capture time. Staleness is detected by re-hashing that basis
against the current worktree -- not by any git event -- so it is correct across
branch switches and rebases.

- **At prime,** `checkFreshness()` re-hashes the primed candidate set in BOTH
  directions: mark `stale=1` on basis mismatch, and clear `stale=0` where the
  entry is revivable and its full basis matches again.
- **`freshnessSweep()`** runs the same predicate over ALL entries with a
  non-empty basis (one bounded batched hash). It is the branch-switch REVIVAL
  surface, because prime's candidate set excludes stale rows by definition --
  prime alone can never revive a staled entry. The sweep is invoked by
  `kb_import` and `/pm kb-reconcile` (and standalone as `kb_freshness_sweep`),
  never wired into per-prime. It returns `{checked, staled, unstaled}`.
  `freshnessSweep(root?)` defaults an omitted `root` to the provider's own
  `repoPath` anchor -- the same root `checkFreshness` always re-hashes
  against -- so a bare `kb_freshness_sweep` call (which passes no root) can no
  longer contradict what prime just decided for the same entry. `kb_import`
  still passes an explicit `root` (its own `--repo`) when sweeping a specific
  repo. A `root`/anchor that does not exist on this host yields no verdict at
  all, per the anchor rule above.

**The revival predicate (`freshnessRevivable`).** `stale=1` is set by four
distinct actors, and only ONE population may be revived -- freshness mismatch.
An entry is revivable only when all hold:

```
stale = 1
AND superseded_at IS NULL              (not retired by an explicit supersede)
AND flagged_for_review = 0             (not a live feedback downvote)
AND content_hash != 'invalidated'      (not explicitly invalidated)
AND content has no "[feedback ..." marker  (durable downvote record)
AND the full stored basis re-hashes to a match
```

The two content-based conjuncts are the durable discriminators: a
feedback-downvoted entry must stay retired even if a later flow clears its flag
bit (the `[feedback ...]` marker survives), and an explicitly invalidated entry
must never auto-revive. This predicate is implemented ONCE and reused by
`checkFreshness()`, `freshnessSweep()`, and the reconcile winner path.

---

## Branch-merge reconcile

When branches merge, learnings must merge too, and contradictions are decided
by the merged code. That flow -- `kb_import` (write path) ->
`kb_freshness_sweep` -> `kb_reconcile_prefilter` -> reconciler agent ->
`kb_export` -- and its single `resolveContradiction` write path are documented
separately in
[kb-reconcile-architecture.md](kb-reconcile-architecture.md). The PM entry
point is `/pm kb-reconcile`.

---

## Setup Guide

### 1. Quick start (SQLite, local)

No setup required. Each repo's KB initializes automatically on first use at:
```
~/.apra-fleet/data/knowledge/<project-slug>/kb.sqlite
```

Staleness needs no git hook: `context-cache` entries store a per-file hash
basis and are re-checked by content hash at prime (and by `freshnessSweep`),
so changes are detected across commits, branch switches, and rebases alike --
see [Bidirectional staleness](#bidirectional-staleness) above. Running
`kb_setup` writes the provider config (and, for teams, encrypts the remote
token); it is optional for the local SQLite default. Run it from a FULL
session (the orchestrator or the CLI): a member session is never served
`kb_setup` -- see [Member-session tool calls](#member-session-tool-calls).

### 2. Central server (HTTP, team-shared)

On the server machine, generate a token and start the server:

```bash
node dist/index.js kb-server --generate-token
# Writes <fleet dir>/knowledge/kb-server.token (encrypted, mode 0600), prints
#   KB server token: <64-hex-chars>
#   Token file written: <absolute path>
# and exits; it does not start the server.
node dist/index.js kb-server
# Prints: KB server listening on port 7878
```

On each client machine, configure the provider. This is per fleet install,
not per repo: every repo that install serves switches to the central server.

```
kb_setup with provider=http, remote=http://<host>:7878, token=<token>
```

Or equivalently via CLI:

```bash
node dist/index.js kb-server --port 7878
```

The client writes this to `~/.apra-fleet/data/knowledge/config.json`:

```json
{
  "provider": "http",
  "url": "http://<host>:7878",
  "token_encrypted": "<AES-256-GCM ciphertext>"
}
```

The token is stored AES-256-GCM encrypted. It is never written in plaintext.

#### Named credentials and refreshers

For servers whose token expires (for example a short-lived OAuth access token), store
the token as a fleet secret and give `kb_setup` the placeholder instead of the
value. The value of `token` is exactly the placeholder:

```
apra-fleet secret --set KB_TOKEN      # the secret must exist first
kb_setup with provider=http, remote=https://<host>, token={{secret.KB_TOKEN}}
```

The config then stores only the reference (`token_ref`), never a token. The
secret is looked up on every request, so a refreshed value is used by the next
KB call with no restart of the fleet server or any provider.

Secrets are per host: each host that runs the fleet server needs the secret.
A remote member can get its copy, and its KB config, from the orchestrator with
[`provision_kb_auth`](#remote-members-provision_kb_auth); otherwise it needs its
own refresher. With fleet.apralabs.com, all members of a fleet will share
secrets through the cloud workspace.

**Per-host refreshers.** `apra-fleet secret --set NAME -y` reads the
new value from stdin, so a refresher is a token command piped into it. Here
`<token-command>` is your identity provider's CLI command that prints one
access token on stdout:

```bash
<token-command> | apra-fleet secret --set KB_TOKEN -y
```

Run it on a schedule shorter than the token lifetime (for a 60 minute token,
every 30 minutes or less), so one failed run still leaves a valid token.

- Linux cron: `*/30 * * * * <token-command> | apra-fleet secret --set KB_TOKEN -y`
  (or a systemd timer with `OnUnitActiveSec=30min` running the same command).
- Windows Task Scheduler: a task running every 30 minutes with action
  `powershell.exe` and arguments
  `-NoProfile -Command "<token-command> | apra-fleet secret --set KB_TOKEN -y"`.
- macOS: a launchd agent with `StartInterval` 1800 running the same command
  through `/bin/sh -c`.

**Policy.** The secret's own `deny` and `allowedMembers` apply on every KB call, as
[Who can use a secret](secret-variables.md#who-can-use-a-secret-deny-and-allowedmembers)
says. A refusal is `E-KB-HTTP-AUTH`, reason `policy-deny` or `member-not-allowed`,
and no request is sent. Nothing is queued: the caller retries once the policy
allows it. `kb_setup` refuses a
`deny` secret.

**Failure behaviour.** When the secret is missing, expired or unreadable, or
the server answers 401 twice (the request, then one retry after re-reading the
secret), the KB call fails with `E-KB-HTTP-AUTH` naming the secret and the
reason. Nothing is queued: a write that fails this way was not applied, and
the caller decides whether to repeat it once the secret is fixed. Member reads of CONFIRMED entries
are still served from the checkout bible. After a refresh nothing needs
restarting.

**fleet_status.** With the http provider, `fleet_status` shows a
`kb credential:` line: `secret NAME | resolves: ok|missing|expired|unreadable|denied |
last written | token expiry (JWT exp, or none) | last ok call | last rejected
call`. `unreadable` means the credential store could not be read or the value
could not be decrypted. `denied` means its network policy is deny.
For a literal token the line says it cannot be refreshed without re-running
`kb_setup`, and gives the commands to switch to a named secret.

#### Live secrets

Instead of a static secret kept fresh by a scheduled refresher, the named
credential can be a **live secret**: a script you register mints the token, and the
orchestrator's fleet server caches it in memory, never in a file. Everything about
live secrets themselves (the helper forms, script types, contract, bindings,
refresh and examples) is in [Live secrets](secret-variables.md#live-secrets). This
section covers what is particular to the KB.

```bash
apra-fleet secret --live KB_TOKEN --inline '<script with {{secret.R}}>'
kb_setup with provider=http, remote=https://<host>, token={{secret.KB_TOKEN}}
```

**Failure behaviour.** A failed run reaches the KB as `E-KB-HTTP-AUTH` (reason
`live-secret-failed`). No request is sent and nothing is queued: the caller
repeats the call once the script works. On HTTP 401 from the KB server the rejected
token is dropped from the cache, a new one is minted and the request is retried
once. A second 401 raises `E-KB-HTTP-AUTH` (reason `rejected`), drops that token too and
starts a KB cool-down (10 s, doubling per consecutive rejected mint, up to 5 minutes):
a KB call inside it raises `rejected` at once, with no request and no mint. Other uses
of the live secret mint as usual. Registering it again ends the cool-down.

**fleet_status.** When the KB config names a live secret, the `kb credential:` line
reads `live secret NAME | resolves: <state> | last minted | token expiry`, then any
failure, then the `last ok call` / `last rejected call` times. `resolves: denied`
means its network policy is deny.

**Walkthrough.** On the orchestrator, with the identity provider's CLI logged in
as the fleet server's OS user:

1. Register it. The test runs once: `apra-fleet secret --live KB_TOKEN --inline '...'`
   (see the [inline examples](secret-variables.md#examples-inline-helpers)) prints `OK: expires <time>`.
2. Point the orchestrator's KB at it: `kb_setup provider=http
   remote=https://<host> token={{secret.KB_TOKEN}}`.
3. Check it: `fleet_status` shows `live secret KB_TOKEN | script: ... | state: not run`.
   After the first KB call it shows `state: ok` with the last minted time and the
   expiry.
4. Give each member the token: `provision_kb_auth member_name=<member>
   secret=KB_TOKEN remote=https://<host>`. The result names the member, the secret,
   the expiry and the verification, never the token.

##### Remote members: provision_kb_auth

`provision_kb_auth` gives a member the token from a secret on the orchestrator,
static or live. The secret's `deny` and `allowedMembers` are applied on the
orchestrator before anything is minted or sent.

- **Local member:** it shares the orchestrator's fleet server and KB config, so its
  KB calls already use the secret. Nothing is pushed and the config is not changed:
  the call checks that the config names this remote and `{{secret.NAME}}`, and is
  refused (`kb-not-configured` or `kb-other-remote`) if not. `verified` here means
  the secret resolved on the orchestrator; no KB call is made.
- **Relay member:** refused (`relay-unsupported`) before anything is minted: a relay
  has no way to receive a file without a command line.
- **Remote member:** it runs its own fleet server, reached over SSH. The call
  1. needs a member install with the `kb-setup` verb and `secret --set
     --expires-at`, checked against its version before anything is minted
     (`install-too-old` or `not-member-install` otherwise, naming the
     `update_member` remedy); a dev build's `_<hash>` suffix is ignored. A dev
     build with the right version but without those flags is refused when the
     push fails (`install-too-old`), after the token was minted;
     with `keep_member_kb=true`, it also runs `apra-fleet kb-setup ... --check`
     (writes nothing) and refuses a member whose KB config names another remote,
     names this remote with its own token source, uses its local store or cannot
     be read (`member-kb-other-remote`, `member-kb-other-token`,
     `member-kb-local-store`, `member-kb-unreadable`), before anything is
     minted; an install without `--check` is `install-too-old`. Step 4 then
     runs with `--keep`, so a config changed after the check is refused by the
     write itself, never overwritten (the pushed secret stays, unused);
  2. resolves the secret on the orchestrator, minting if needed;
  3. stores the token on the member as an ordinary static secret through
     `apra-fleet secret --set NAME --persist --expires-at <time> --allow --members '*' -y`:
     its expiry (in UTC), policy `allow` and all members, whatever was stored under
     that name on the member before. The value is staged in an owner-only file over
     SFTP (`secret-file-unavailable` if SFTP is off, the connection drops, or the member home cannot be written), piped in and removed in the
     same command, never on a command line;
  4. runs `apra-fleet kb-setup --remote <url> --token-ref NAME --project-dir <work folder>`
     on the member, which points its KB at the secret unless it already does, and
     makes one KB call for the work folder's project (`X-KB-Project`). It
     refuses a missing, expired or `deny` secret as `kb_setup` does. Member sessions
     never get `kb_setup` itself. If it had to write the config, the result's
     `memberChange` says what was there before: none, the local store, another
     remote, or another token source;
  5. reports that KB call as the verification: `verified` (the server answered
     with success), or failed with `rejected`, `unreachable` or `unverified`.

  After step 3 the member holds the secret, and after step 4 its KB config names
  this remote and secret. Neither is rolled back when a later step fails: if
  kb-setup fails (`kb-setup-failed`, with the stored copy's `expiresAt`), the
  secret stays and the config is as it was; if verification fails, the secret and
  the new config both stay, and the previous config is not restored.

The member's copy expires with the token and is not renewed by itself. The
result's `refreshAt` says when to push again: `expiresAt` minus T, with T from
`liveSecrets` in the orchestrator's `config.json` (see
[When a token is minted](secret-variables.md#when-a-token-is-minted)) and the
lifetime counted from the call, so a live secret mints a new token by then;
null when the token has no expiry. After the KB server refuses a token
(`E-KB-HTTP-AUTH` reason `rejected` on the member), pass `reason=rejected`, so a
live secret mints a new token instead of pushing the refused one again. On a
remote member the `E-KB-HTTP-AUTH` remediation says this renewal comes from the
orchestrator.

###### Keeping it fresh during a sprint

fleet-sprint does the renewal for its own dispatches when the orchestrator's KB
config selects the http provider with a `{{secret.NAME}}` token. It reads that
config once per run, straight from `<data dir>/knowledge/config.json` on the
orchestrator (no tool call, no member probe); a literal token, a local store, or
a config it cannot read (logged once) turns this off for the run. Plain `execute_prompt` from another
session is not covered. Log lines start with `[kb-auth]`.

- **Which members:** a remote member with no KB config, or one already naming
  this remote and secret. Every call passes `keep_member_kb=true`, so a member
  whose KB config names another remote, names this remote with its own token
  source, uses its local store or cannot be read is never rewired, token source
  included. Such a member, and one refused as `install-too-old`,
  `not-member-install` or `relay-unsupported`, is skipped for the run (no push,
  timer or heal), with one log line naming why. So is a member refused as
  `member-secret-exists` (it holds a secret of the token's name that a fleet
  push did not store): the sprint never overwrites it, and the log line names
  the remedy (`provision_kb_auth` with `overwrite_member_secret: true` for that
  member, or rename the member's own secret).
- **Remote member, dispatch starts:** `provision_kb_auth` runs when the member's
  recorded `refreshAt` has passed, or nothing is recorded yet. It runs before the
  dispatch's watchdog starts, so it never uses up the dispatch's budget.
- **Remote member, dispatch running:** a timer at `refreshAt` runs it again; the
  member's fleet server reads the new copy on its next KB call. A push that
  fails, or a live secret that returns the same expiry (its refresh failed or is
  backing off), is logged and tried again a minute later. A static secret that
  returns the same expiry (nobody rotated it) is not pushed again for that
  member in the run, with one log line. If the dispatch-start push failed there
  is no timer; the next dispatch start tries again. A heal moves the timer to the
  new token's `refreshAt`. Delays beyond what a timer can hold (about 24 days)
  are capped, and an early wake-up only re-arms. The timer stops when the
  member's last dispatch ends.
- **Dispatch ends with `E-KB-HTTP-AUTH` in `toolErrors`** (see
  [execute_prompt](mcp-tools.md#execute_prompt)): `provision_kb_auth` runs, with
  `reason=rejected` on a remote member whose error had reason `rejected`; for a
  local member it is one resolve on the orchestrator. On success the same
  session is resumed once with a note that KB auth is restored and the agent
  should redo the KB lookups it needed; a provider that returned no session id
  gets the prompt again with that note instead. If that resume itself fails (an
  expired session, a busy member), the dispatch's first answer is kept, with one
  log line. On a failed heal there is no resume, and one error is logged per
  member per run. Heals on one member run one at a time. A dispatch the watchdog
  already gave up on is neither healed nor resumed when it settles later. For a role whose dispatch has a
  client watchdog, the heal and the resume run under a fresh budget of their own
  (the role's `max_total_s` plus the watchdog grace, restarted once when the heal
  begins), so a dispatch that ended near its budget is not killed during them;
  the whole call is bounded by twice that budget. The resume itself also carries
  the role's own `max_total_s` to the member. A dispatch that failed outright is healed but not resumed: its retry
  follows. `toolErrors` that could not be read (`available: false`) cause no
  heal.
- **Recorded `refreshAt`** lives in the sprint process. After a sprint restart
  nothing is recorded, so the first dispatch on each remote member pushes again.
  Two sprints on one member get the same cached token, so a second push is
  harmless.
- **Orchestrator down:** nothing renews; the member fails with
  `E-KB-HTTP-AUTH` reason `expired` once its copy expires.

**Headless and SSH failure modes.** The script runs non-interactively, in the
fleet server's environment. Fleet does not fix that environment; every problem
below surfaces as `E-KB-HTTP-AUTH` reason `live-secret-failed` (usually
`exit code 1`, since the CLI's own message goes to the discarded stderr), and as
`state: failed` with the cause in `fleet_status`. Run the script by hand, as the
same user and in the same kind of session, to see the CLI's message.

- **No CLI login state.** A login CLI usually keeps its login per OS user. If
  the user the fleet server runs as never logged in (or the refresh token
  expired or was revoked), the CLI fails. Log in as that user, or use a
  non-interactive login such as a service account or a managed identity. A
  script that waits for an interactive login is killed after 30 seconds.
- **Windows: DPAPI errors under key-based SSH logon.** A CLI that encrypts its
  token cache with DPAPI fails in a session started by SSH public-key
  authentication, because the user's DPAPI keys are not available there, even
  when the same user works in an interactive desktop. Run the fleet server from
  a session where DPAPI works (an interactive logon, or a password-based logon
  such as a scheduled task that stores the password), or turn off the CLI's
  cache encryption, if it has that option, and accept a plaintext token cache
  on that host.

**Test and stand-in servers.** `kb-server --token-file <path>` reads the server
token from a file (instead of `--generate-token`; the two cannot be combined)
and re-reads it about every 250 ms, so rotating the file takes effect without
a restart. A failed re-read keeps the last good token.

`request_timeout_ms` (integer, 1000-120000, default 5000) sets the socket idle
timeout for each request to the KB server, for servers that need longer than
the default:

```
kb_setup with provider=http, remote=https://<host>, token=<token>, request_timeout_ms=15000
```

kb_setup refuses a value outside that range, or a non-integer, before writing
anything. The value is stored as `request_timeout_ms` in the config and kept
across later `kb_setup` runs that do not pass it. If the config is edited by
hand to a value outside that range or a non-integer, the reader uses the 5000
default instead and logs a warning naming the key, the bad value and the
default; it does not fail, so the config keeps working.

A request whose socket is idle for longer than the timeout fails with code
`ETIMEDOUT` and a message naming the timeout in ms; like any
unreachable-server error, it is `E-KB-HTTP-UNREACHABLE`: nothing is queued
and nothing is answered from a local store.

It is a socket idle timeout, not a per-request deadline:

- The timer restarts whenever data arrives, so a server that keeps sending
  bytes slowly can take longer than the value without timing out.
- The first call on a connection reads `GET /api/kb/capabilities` first, with
  the same timeout. Against an unresponsive server that call can therefore
  wait up to about twice the value: one timeout for the capabilities read,
  one for the call itself.

Routes the http provider uses (all except `/health` need the bearer token).
Another server can stand in for `kb-server` by serving the same routes:

| Route | Used for |
|---|---|
| `POST /api/kb/capture` | kb_capture |
| `GET /api/kb/query` (`query`, `type`, `tag`, `limit`, `l1_only`, `confidence`, `exclude_disputed`, `include_stale`, `include_superseded`, `flagged_only`, `fts_terms`, `ids`, `files`, `symbols`) | kb_query, and the member own-scope lookup (`tag=member:<uuid>`); entries must carry their `tags`. `flagged_only=true` lists only contradiction-flagged entries. `fts_terms` is a JSON array of strings (URL-encoded, e.g. `fts_terms=["Gearwheel","ratio"]`) OR-joined as one FTS match (kb_session_prime's neighbour query). `ids` is a JSON array of entry ids for an exact-id lookup (kb_query's L2 fetch, and the ownership and tier check before a member's `kb_invalidate` with `ids`; it returns stale and superseded entries too). `files` / `symbols` are JSON arrays, the cited filter (only entries citing one of the files, or a file under one of them, or naming one of the symbols), honoured only by a server listing them in `query_filters`. A `fts_terms`, `ids`, `files` or `symbols` value that is not a JSON array of strings answers 400 `BAD_REQUEST` |
| `GET /api/kb/list` (`tag`, `confidence`, `type`, `module`, `symbol`, `exclude_disputed`, `include_stale`, `limit`; no-bump read, entries carry their `tags`) | kb_list, and the member own-scope filter of `kb_context` and `kb_session_prime` reads (never `kb_promote`). A 404 from it surfaces as `E-KB-HTTP-UNSUPPORTED` |
| `GET /api/kb/context` (`files` comma-separated, required; `confidence` comma-separated; `exclude_disputed`; `tag`) | kb_context. `tag=member:<uuid>` is the member own-scope: each file's newest entry is chosen among the entries carrying that tag, not the newest overall |
| `POST /api/kb/prime` | kb_session_prime |
| `POST /api/kb/invalidate` (`{files}` or `{ids}`, exactly one; `{ids}` -> `{discarded, not_found, already_discarded}`) | kb_invalidate with files, and the id-level discard. A server that answers `{ids}` with 400 or 422 surfaces as `E-KB-HTTP-UNSUPPORTED` |
| `POST /api/kb/promote` (`{id, reason}` -> `{id, previous_confidence, new_confidence}`; 404 unknown id, 422 refused) | kb_promote |
| `POST /api/kb/demote` (`{id, reason, evidence_files}` -> `{id, previous_confidence, new_confidence}`; optional, served by the bundled `kb-server`: 404 `ENTRY_NOT_FOUND` for an unknown id, 422 with the `E-DEMOTE-*` code for a demote refusal, an absolute or `..` evidence path refused with 422 `E-DEMOTE-EVIDENCE-UNRESOLVED`) | kb_demote, and the gate for a MEMBER `kb_query` `own_scope` read |

### 3. GitNexus (optional, codebase plane)

Install GitNexus as an MCP server in `.mcp.json` (already done if you used the
Knowledge Layer setup):

```json
{
  "mcpServers": {
    "gitnexus": {
      "command": "npx",
      "args": ["-y", "gitnexus", "mcp"]
    }
  }
}
```

Build the initial graph through the fleet, not by hand: member init and the
`code_reindex` tool run `npx gitnexus@>=1.6.5 analyze --index-only --force` (the
pinned minimum version; `--index-only` keeps the run from writing into the
target repo, and `--force` makes it a full rebuild: gitnexus 1.6.12's
incremental analyze can overwrite thousands of unchanged symbol rows, which then
answer "not found"). Do not run a plain `gitnexus analyze` in a target repo.

Verify by calling `context` with a symbol name in Claude Code.
`kb_session_prime` degrades gracefully when GitNexus is absent.

### 4. Keeping the KB in sync with git

There is no post-commit hook driving KB state. Two mechanisms keep the KB and
git aligned, both described in the architecture sections above:

- **Staleness is hash-based, not hook-based.** `context-cache` entries store a
  per-file hash basis and are re-checked at prime and by `freshnessSweep`. This
  detects changes regardless of how they arrived (commit, branch switch,
  rebase, or an uncommitted edit), which a commit-triggered hook could not.
  See [Bidirectional staleness](#bidirectional-staleness).
- **The bible reaches git via `kb_export`'s auto-commit**, not a hook -- a
  narrow, pathspec-only commit under the `pm-kb` identity, content-gated,
  non-fatal, with a config off-switch. See
  [Auto-commit at export](#auto-commit-at-export).

(`kb_setup` still writes a legacy `post-commit` invalidation hook, but it is
not load-bearing. The hook directory is resolved by asking git
(`git rev-parse --git-path hooks`), never by assuming `<repo>/.git/hooks`, so
it works when the repo folder is a linked worktree (where `.git` is a file) and
honours `core.hooksPath`. If git cannot resolve the directory, `kb_setup`
fails with an error naming the repo path. `kb_setup` never overwrites a hook
it did not write: it writes only when no `post-commit` exists or the existing
one is a regular file carrying the `# apra-fleet KB invalidation hook` marker.
Any other `post-commit` (e.g. a tracked husky or `.githooks/` hook, or a
symlink) is left untouched and reported as the step `Skipped git hook:
existing post-commit at <path> is not ours`. When the resolved directory is
outside both the worktree and the git common dir -- typically a machine-global
`core.hooksPath` shared by other repos -- `kb_setup` skips the hook with a
step and does not create the directory. The hook itself calls a repo-relative
`node dist/index.js` path and swallows all errors, so it is effectively inert
outside the apra-fleet source tree. Hash-based freshness is the mechanism to
rely on.)

`kb_setup` also registers the knowledge bible merge driver in the clone (local
git config `merge.apra-fleet-kb-bible.driver` and a line in the clone's
`info/attributes`), so a local merge or rebase of two branches that both
changed `.fleet/kb-canonical.json` merges it by entry id, tombstone-aware. The
step reports `Registered the knowledge bible merge driver ...` or `Skipped
bible merge driver: <reason>`. The driver records absolute paths; when a
re-run finds a registered driver command that differs from the current
install's (apra-fleet moved or was reinstalled), it re-registers it and the
step reports `Repaired the knowledge bible merge driver ...; previous driver
command: <old>`. A re-run with a current registration changes nothing. Rules and the hosted-merge fallback:
`packages/apra-fleet-se/docs/kb-canonical-merge.md`.

### 5. KB tool profiles (which kb_* tools interactive sessions see)

An interactive session that only reads and captures does not need every
`kb_*` tool in its tool list. The install-wide KB tool profile trims that
list:

| Profile | `kb_*` tools a FULL session lists |
|---|---|
| `full` (default; also what no setting means) | every `kb_*` tool |
| `developer` | `kb_session_prime`, `kb_query`, `kb_context`, `kb_capture`, `kb_feedback` |
| `custom` | exactly the registered `kb_*` names you list |

Set it with the CLI or with `kb_setup`:

```
apra-fleet kb profile developer
apra-fleet kb profile custom kb_query,kb_capture,kb_setup
apra-fleet kb profile            # print the current profile
apra-fleet kb profile full       # back to every kb_* tool
```

`kb_setup` takes `tool_profile` (`full` | `developer` | `custom`) and, for
`custom`, `tool_profile_tools`; a profile-only call needs no
provider/remote/token and leaves those settings as they were. Both are stored
in `knowledge/config.json` as `tool_profile` / `tool_profile_tools`. An
unknown `custom` name is refused with an error naming it and listing the
valid names, and nothing is written.

- **Install-wide.** One setting per fleet install, like the provider config.
- **FULL sessions only.** Member sessions and every sprint role keep their
  own allowlists (including the engine's kb_maintainer session and its
  `kb_promote` / `kb_resolve_contradiction` / `kb_demote`), whatever the
  profile. Non-kb tools, `code_*` included, are never filtered.
- **Takes effect on reconnect.** The profile is read when a session
  registers its tools; an open session keeps its list until it reconnects.
- **Not a security boundary.** It is a usability control: a hidden tool is
  just not listed, and any local process can change the profile back.
- **PM skills need more than `developer` lists.** `kb-review` needs `kb_list`
  and `kb_promote`, `kb-reconcile` also needs `kb_import`, `kb_export`,
  `kb_resolve_contradiction`, `kb_reconcile_prefilter` and
  `kb_freshness_sweep`, and `knowledge-agent` needs `kb_harvest`. All of these
  are hidden under `developer` and the skills then fail with "tool not found".
  Before running one, switch back with `apra-fleet kb profile full` and
  reconnect. An entry flagged with `kb_feedback` stays unresolved until then.
- **Getting back.** `developer` hides `kb_setup`, so use the CLI:
  `apra-fleet kb profile full`.
- **A hand-edited invalid profile.** The session gets every `kb_*` tool, and
  `fleet_status` shows a line (`kbHealth.toolProfileWarning` in JSON) naming
  the bad value and the fix; the server log has it too. If `config.json` itself
  cannot be parsed, fix it by hand: `apra-fleet kb profile` refuses to write
  over it, because a rewrite would lose the remote url and token.

---

### 6. Semantic search (on by default)

`kb_query` on the local SQLite KB ranks with hybrid recall: the keyword hits
are fused with the entries whose stored embedding vectors are closest to the
query, and the top keyword hits are always kept (a keyword guard), so semantic
search only adds results, it never hides an exact match. It is on by default
with the default built-in model, `snowflake-arctic-embed-xs` (about 23 MB).
Nothing is set up by you: the first time the server needs the model it
downloads it in the background (keyword and anchor search serve meanwhile) and
verifies it against a pinned sha256 before loading it in a worker thread.

- **Download sources.** The apra-fleet GitHub release of the running build is
  tried first (override or switch off with `APRA_FLEET_MODEL_RELEASE_URL`;
  `off` disables it), then the Hugging Face hub. The model is stored under
  `<fleet dir>/models`. The server log has one line when a download starts
  (sources tried, files, destination) and one when it finishes (bytes, the
  source that served it, sha256 verified). A failure reason names each source
  with its underlying error (for example `connect ECONNREFUSED <proxy
  host:port>` behind an unreachable proxy) and any local model file that failed
  its sha256 check. A failed download is retried on a backoff (60 s, doubling,
  capped at 15 minutes), never left failed for the life of the process.
- **Slow hosts.** Background embedding has no total time limit: a batch,
  however large or long queued, runs while the embed worker keeps finishing
  texts (each is cut to the model's token limit). A worker that finishes no
  text for 5 minutes is treated as hung: it is stopped, the state is `failed`,
  and the load is retried on the same backoff; keyword and anchor search serve
  meanwhile. A model load that takes over 5 minutes fails the same way.
- **Offline hosts.** On a machine that reaches neither source, fetch the model
  files elsewhere and install them with
  `apra-fleet kb model import <folder | archive.tar | archive.tar.gz>` (every
  file is checked against its pinned sha256; nothing is placed on a mismatch).
  A running server picks the imported model up on its next KB search with no
  restart (it notices the model folder changed and retries at once instead of
  waiting out the backoff).
- **Opting out.** `apra-fleet kb embedding none` (or `kb_setup` with
  `embedding_model: "none"`) turns semantic search off: `kb_query` is keyword
  and anchor only and no model is loaded or downloaded. `apra-fleet kb
  embedding <name>` selects another built-in model (`bge-small-en-v1.5`,
  `snowflake-arctic-embed-s`, `snowflake-arctic-embed-xs`), `kb_setup
  embedding_model` also takes a custom-model object (`{id, revision}` pinned to
  a full commit sha, or `{path}` for a local folder), and `apra-fleet kb
  embedding` with no argument shows the current value. The setting is stored as
  `embedding.model` in `knowledge/config.json`, every other key of the file is
  kept, a malformed value or an unreadable file is refused with the file left
  byte-identical, and `kb_setup` and the CLI validate with the same resolver
  the server reads the config with.
- **Live switching.** A running server notices a changed config file (one stat
  of mtime, size and inode per KB search, no parse while unchanged) and
  switches embedder on its next query with no restart, whichever process wrote
  it. The new embedder is installed before the old one is retired, and vectors
  are stored per model, so a switch never mixes models; entries are re-embedded
  in the background. A value that no longer resolves keeps the current model
  and logs one warning.
- **Reporting.** `fleet_status` shows the state in the KB section: `idle`
  (loads on first use), `downloading`, `loading`, `ready`, `disabled` (set to
  `none`) or `failed`. `downloading`, `failed` and `disabled` also name the
  reason and the fix command (`apra-fleet kb embedding <name>`, `apra-fleet kb
  model import <folder>`); `failed` is a `WARNING:` line. `kb_session_prime`
  adds one `embedding_warning` line while the model is downloading or failed,
  so an agent knows results are keyword-only for now; it is absent when ready,
  and when search is deliberately off. Reporting never loads or downloads
  anything and never fails either tool. `apra-fleet kb embed-check
  [--model-dir <folder>]` embeds one text and prints one JSON line, to check
  that semantic search works on a host.
- **Which processes embed.** Only a long-lived server -- the fleet server
  (`apra-fleet run`, http or stdio) and `apra-fleet kb-server` -- attaches the
  embedder to its KB providers, declared at its entry point. Every short-lived
  CLI process (`apra-fleet kb import`, run by the post-merge git hook, and the
  other `kb` verbs) is keyword-only: it never loads or downloads a model,
  starts the embed worker or claims a vector index rebuild, so a `git pull`
  costs no model work. Entries it writes are queued and embedded by the next
  server that opens the KB. `kb embed-check` and `kb model import` are explicit
  model commands and work from the CLI.
- **Sandboxes and CI.** `APRA_FLEET_KB_EMBED=off` in the environment attaches
  no embedder to the KB providers of that process (the test suite sets it).
  `fleet_status` reports the embedding state as disabled under it (no
  loading or downloading) and `kb_session_prime` adds no embedding warning.
- **Remote http KB.** The embedder is attached to the local SQLite KB only. Over
  the http provider fleet sends the same `kb_query` request as ever, so a server
  without semantic support answers keyword-only and the call never fails because
  of it; the server's `semantic` field in `kb_capabilities` says whether it
  ranks semantically (the local SQLite answer is `semantic: true`;
  `apra-fleet kb-server` answers `semantic: false` when it runs with no
  embedder attached, e.g. under `APRA_FLEET_KB_EMBED=off`).
- **First use and re-embedding.** On a KB with entries but no vectors for the
  active model (entries written with no embedder attached, or after a model switch)
  the server downloads the model once (about 23 MB) and re-embeds the existing
  entries in the background. Hosts that must not download set `apra-fleet kb
  embedding none` before the first KB call, or import the model offline;
  `apra-fleet kb embedding none` also silences the warning on an air-gapped
  host that would otherwise keep retrying.

---

## Usage Guide

### Session prime workflow

At the start of every session, call `kb_session_prime` with the task description
and the files you expect to touch:

```
kb_session_prime with task="add rate limiting to kb-server", hint_files=["src/commands/kb-server.ts"], hint_symbols=["startKbServer"]
```

The tool returns:
- `session_warm`: `true` if all hint_files have fresh KB entries
- `stale_files`: list of files the agent MUST read (changed since last capture)
- `fresh_summaries`: cached summaries for files that have not changed
- `top_entries`: relevant learnings from the KB
- `recommended_gitnexus_calls`: GitNexus tool calls to dispatch next

If `session_warm=true` and `stale_files=[]`, the agent can skip reading those
files and work from KB summaries directly. Token cost: ~60-100 tokens per file
(summary only) vs. reading the full file.

### Capture guide

After reading or writing a file, call `kb_capture` to store what you learned:

```
kb_capture with type="context-cache", title="kb-server.ts: HTTP entry point", summary="Starts an HTTP server on port 7878 using node:http. Bearer token auth. Rate limiting: 100 req/min per IP (in-memory token bucket). No external deps.", content="...", source_files=["src/commands/kb-server.ts"]
```

Content types:
- `context-cache` -- one file's content/structure. Staleness checked on prime.
- `learning` -- something you discovered while working (bugs, gotchas).
- `knowledge` -- architectural facts, design decisions.
- `runbook` -- step-by-step procedures.

The AUDN system deduplicates automatically:
- `add` -- new entry stored
- `none` -- exact duplicate, existing entry returned
- `update` -- same-topic predecessor linked (refines; both entries stay live unless `supersedes` is passed explicitly)
- `flagged` -- contradiction detected, both entries flagged for human review

**Bible id aliases.** When `kb_import` answers `none` for a bible entry, the
bible id is recorded in `bible_id_aliases` against the local row that absorbed
it, so a later tombstone (demotion or withdrawal) for that bible id still
reaches the row holding the fact here. Side effect: the tombstone demotes or
withdraws that local row, not just the bible id. If that row is itself a bible
entry (under its own id), the clone's next `kb_bible_commit` tombstones it too.

### When to promote

Entries start at `INFERRED` confidence. The reviewer promotes verified facts:

```
kb_promote with id="<entry-id>", reason="Confirmed correct after code review"
```

Confidence ladder: `UNVERIFIED` -> `INFERRED` -> `CONFIRMED`

`CONFIRMED` entries are never auto-deleted by the dream cycle.

### Dream cycle

The KB Agent (dispatched by the PM) runs a dream cycle to maintain quality:
1. Dedup pass: find near-duplicate entries and supersede older ones.
2. Contradiction scan: flag entries with contradiction keywords.
3. Salience prune: mark old, low-use entries as superseded.
4. Stale link repair: re-wire links for entries with changed source_files.

The dream cycle is not triggered automatically. Dispatch it when the KB grows
large or after a major refactor.

---

## Provider Swap

Switch providers without code changes by rewriting config.json. The switch
applies to every repo the fleet install serves; there is no per-repo provider.

### SQLite (default)

```json
{ "provider": "sqlite" }
```

All data is local. No token. `kb_sync` is a no-op.

Schema migration at open tolerates only a "duplicate column name" error (a
column already added). Any other failure (a read-only or locked database file,
for example) aborts the open with an error naming the absolute database path;
the provider resets its handle so a later open retries instead of reusing a
half-initialised connection.

### HTTP (central server)

```json
{
  "provider": "http",
  "url": "http://<host>:7878",
  "token_encrypted": "<ciphertext from kb_setup>"
}
```

Run `kb_setup` with `remote` and `token` to write this. Do not write
`token_encrypted` by hand.

With the http provider, `kb_feedback` is sent to the server as
`POST /api/kb/feedback` with body `{id, reason, role}` and returns the
server's answer unchanged; the client never sets confidence. While the server
is unreachable, or answers 429 or 503, the tool fails with
`E-KB-HTTP-UNREACHABLE`; any other 5xx answer is `E-KB-HTTP-SERVER-ERROR`. Nothing is queued. The bundled `kb-server` command
serves that route: it validates the role like the tool does, marks the entry
stale and flagged without touching confidence, and answers an unknown id with
HTTP 404 and code `ENTRY_NOT_FOUND`.

With a named secret the config holds a reference instead of a ciphertext:

```json
{
  "provider": "http",
  "url": "https://<host>",
  "token_ref": "{{secret.KB_TOKEN}}"
}
```

Write it with `kb_setup ... token={{secret.KB_TOKEN}}`; see
[Named credentials and refreshers](#named-credentials-and-refreshers). The
same `token_ref` can name a [live secret](#live-secrets).

#### MemoryProvider operations

Every method in the `MemoryProvider` interface is classified as one of:
- **remote** -- calls the HTTP server. On a connection error the call
  throws `E-KB-HTTP-UNREACHABLE` (retryable) and nothing is queued: the
  caller owns the retry (the sprint engine keeps its own KB write queued on
  this code and on `E-KB-HTTP-AUTH`, and repeats it on its next flush). A 429
  or 503 answering a request is also `E-KB-HTTP-UNREACHABLE`: the server
  refused it before handling it. Any other 5xx answering a write (capture,
  invalidate, feedback, promote, demote) is `E-KB-HTTP-SERVER-ERROR`: the
  write may have been applied, so it is neither retried nor queued. Any 5xx
  answering a read (query, context, prime, list) is `E-KB-HTTP-UNREACHABLE`:
  a read writes nothing, so it is safe to repeat. A 429 message says the
  server rate limited the request and names the `Retry-After` value when the
  answer carried one (it does not suggest starting the server). A 401 is
  `E-KB-HTTP-AUTH` for a literal token too (see [Token rejected
  (401)](#token-rejected-401)). Nothing is ever answered from a
  local store or the checkout bible: the server is the source of truth.
- **local** -- no remote route; answers without any local store.
- **unsupported** -- returns a documented refusal or throws a typed error.

The provider holds no local store at all.

| Method | Classification | Notes |
|--------|---|---|
| init | local | Nothing to open. |
| capture | remote | Posts entry to server. On connection error, `E-KB-HTTP-UNREACHABLE`; on a 429/503 answer, `E-KB-HTTP-UNREACHABLE`; on any other 5xx, `E-KB-HTTP-SERVER-ERROR`. Never queued. |
| query | remote | Retrieves entries from server. On connection error, or a 429 or any 5xx answer, `E-KB-HTTP-UNREACHABLE` (retryable). |
| context | remote | Retrieves file context from server. On connection error, or a 429 or any 5xx answer, `E-KB-HTTP-UNREACHABLE` (retryable). |
| invalidate | remote | Invalidates files on server. On connection error, `E-KB-HTTP-UNREACHABLE`; on a 429/503 answer, `E-KB-HTTP-UNREACHABLE`; on any other 5xx, `E-KB-HTTP-SERVER-ERROR`. Never queued. |
| discard | remote | POST /api/kb/invalidate with `{ids}`, through the same write path as invalidate (auth, timeout, error mapping; never queued). `ownerTag` (MEMBER own-scope: ids outside the caller's own entries are reported in `not_found`) and `keepConfirmed` (live CONFIRMED ids are reported in `refused`) are applied before sending, so such ids are never sent. The reply is mapped as given when it carries `discarded`/`not_found`/`already_discarded`/`refused` lists; a bare `{invalidated: N}` confirms every sent id only when N covers them all, otherwise none is claimed discarded and the sent ids are listed in `unconfirmed` (with `server_invalidated: N`). |
| getLinked | local | No remote route: returns no linked entries. |
| prime | remote | Retrieves primed context from server. On connection error, or a 429 or any 5xx answer, `E-KB-HTTP-UNREACHABLE` (retryable). `kb_session_prime` does not cold-seed from the checkout bible under http. |
| promote | remote | POST /api/kb/promote with `{id, reason}`. On connection error, `E-KB-HTTP-UNREACHABLE` naming the server URL; on a 429/503 answer, `E-KB-HTTP-UNREACHABLE`; on any other 5xx, `E-KB-HTTP-SERVER-ERROR`. Sent by id with no list lookup first: the server refuses an unknown, superseded or out-of-scope id itself. The bundled `kb-server` answers an unknown id 404 with code `ENTRY_NOT_FOUND`, and that body code is required: such a 404 rejects as `Entry not found: <id>` followed by the server's answer, and a 404 without it (a server that does not serve promote, such as an older `kb-server`) is `E-KB-HTTP-UNSUPPORTED` naming the promote route, with the remediation to upgrade the KB server; any other refusal (non-2xx, including problem+json) rejects with the HTTP status plus the server's text and code. A server may accept a promote and defer the tier change: an optional `deferred: true` (with optional `deferred_reason`) and `previous_confidence === new_confidence` in the reply is passed through to the tool result as `deferred`/`deferred_reason`. A reply without `deferred` is unchanged. fleet-sprint logs such a reply as `deferred`, counts it under `deferred` (not `promoted`), and does not queue it as a bible confirmation or retry it. |
| feedback | remote | POST /api/kb/feedback with `{id, reason, role}`; returns the server response unchanged. On connection error, `E-KB-HTTP-UNREACHABLE`; on a 429/503 answer, `E-KB-HTTP-UNREACHABLE`; on any other 5xx, `E-KB-HTTP-SERVER-ERROR`. Never queued. |
| demote | remote (optional route) | POST /api/kb/demote with `{id, reason, evidence_files}` -> `{id, previous_confidence, new_confidence}`, sent by id only when `GET /api/kb/capabilities` lists `demote`; otherwise (or on a 404/501 from the route) `E-KB-HTTP-UNSUPPORTED` naming the route, and nothing is changed. The server enforces which ids the caller may demote; a 404 whose body code says the entry is unknown rejects as `Entry not found: <id>`. A MEMBER `kb_query` `own_scope` read (which exists to find what may be demoted) is refused the same way when the server does not list `demote`. |
| sync | unsupported | Returns {synced: false} (no remote sync over http). |
| stats | unsupported | Returns supported:false with empty results (stats not supported over http). |
| touch | local | No remote route: records nothing (returns 0); the per-repo DB is not written. |
| relatedClaims | local | No remote route: returns no related claims (`related_claims` is empty). |

**Capabilities**: `GET /api/kb/capabilities` (same auth and `X-KB-Project`
check as every route) answers `{contract, routes, branch_aware}`, plus the
optional `query_filters` (the optional `kb_query` filters `GET /api/kb/query`
honours: `files`, `symbols`; absent = none, and such a filter is refused
with `E-KB-HTTP-UNSUPPORTED` instead of being sent). capture,
query and promote are required; context, prime, invalidate, feedback, list and
demote are optional. The provider reads it once per connection (again after
a connection error, or after the read itself failed; a 5xx or 429 answer to
another request does not trigger a re-read); it is not
re-read between two successful calls, so a server upgraded in place keeps
the route set read before until the next connection error or fleet restart. It never calls a route the answer does not list:
the tool fails with `E-KB-HTTP-UNSUPPORTED` naming the route. A server without
the capabilities route is assumed to serve every route but demote. Any other
failed capabilities read is typed: a 5xx or 429 is `E-KB-HTTP-UNREACHABLE`
(the caller's request was never sent), another status but 401 and a 409
project mismatch is `E-KB-HTTP-UNSUPPORTED` naming the capabilities read. A
429 or 503 answering a request itself, or any 5xx answering a read, is
`E-KB-HTTP-UNREACHABLE` naming the status; any other 5xx answering a write is
`E-KB-HTTP-SERVER-ERROR` naming the status. Nothing
is queued in either case. A 404 or 501
from an optional route is also `E-KB-HTTP-UNSUPPORTED` (a 404 whose body code is
`ENTRY_NOT_FOUND` / `E-ENTRY-NOT-FOUND` stays "entry not found"). The bundled
`kb-server` always serves a local SQLite KB and lists every route, demote included,
`branch_aware: false`. Contract:
`memory-contract/v1/spec.md` section 2.9.1.

**Named-secret token**: with `token_ref`, the secret is looked up on every
request; a 401 re-reads it and retries once, then throws `E-KB-HTTP-AUTH`.
Nothing is queued.

#### Bible commit under HTTP

`kb_bible_commit` is not supported over the HTTP KB provider. When called, it
returns `bible_skipped: true` with reason `KB_BIBLE_COMMIT_HTTP_SKIP_REASON`
(`src/tools/kb-bible-commit.ts`). The sprint round logs one skip line and
continues without error.

Design notes:

- The guard is a soft skip, not an error: a non-SQLite project is not misconfigured,
  it simply has no local bible to commit. The skip returns before any KB write or
  git commit; the sprint client drops its queued confirmations, skip rounds and
  retirements for that round and does not push or run the publication check.
- Id-level `discard` is the opposite: it throws a typed error rather than
  skipping, because silently ignoring a discard would leave a wrong entry live
  on the shared server. The refusal names `kb_invalidate` with files as the
  supported alternative.
- `memory-contract/v1` spec prose and conformance fixtures cover both
  `bible_skipped` and `E-KB-HTTP-UNSUPPORTED`.

#### Promote and member recall under HTTP

- `kb_promote` is gated to the `kb_maintainer` grant and does not need a
  SQLite project: under http it calls the provider's `promote` directly, by
  id, with no list lookup first (a KB server need not implement the optional
  `GET /api/kb/list` route). Fleet does not check the member's owner tag for it: the
  KB server decides which ids a caller may promote and refuses an unknown,
  superseded or out-of-scope id itself. The bundled `kb-server` answers an
  unknown id with 404 and code `ENTRY_NOT_FOUND`, the code a server must use
  on an optional id route such as demote. Any 404 from promote surfaces as
  `Entry not found: <id>` with the server's answer; any other refusal carries
  its HTTP status and the server's text and code. Against the bundled
  `kb-server`, which has no per-member scope, a member can promote any id that
  server holds.
- HTTP mode does not use the bible: the KB server is the source of truth.
  Member reads of every tier (`kb_query`, `kb_session_prime`, `kb_context`,
  `kb_list`, `kb_stats`) go to the http provider
  (`src/services/knowledge/kb-self.ts`); `kb_session_prime` does not cold-seed
  from the checkout bible; `kb_import` imports nothing and answers
  `bible_skipped: true` (so the sprint start imports nothing); and
  `kb_bible_commit` answers `bible_skipped: true`.
- Exception: a member `kb_query({flagged_only: true})` is refused under http
  with `E-KB-HTTP-UNSUPPORTED`. A flagged listing carries no owner tag, so on
  the server it would show other members' entries, and the bible is not used.
  A non-member flagged read goes to the server: the provider sends
  `flagged_only=true`, `kb-server`'s `GET /api/kb/query` honours it, and
  `kb_query` re-applies the flagged filter to whatever the server returns.
- Server down: every call fails with `E-KB-HTTP-UNREACHABLE` (retryable;
  nothing is queued). Nothing is answered from the checkout bible or the
  per-repo database; a token the server refuses is `E-KB-HTTP-AUTH`.
- Every request carries the project slug in `X-KB-Project`. `kb-server` serves
  one project and answers any other (or a missing header) with 409 naming
  both slugs, surfaced as `E-KB-HTTP-PROJECT-MISMATCH`, never as a fallback
  to the local store.
- Upgrade `kb-server` and its clients together. A client that sends no
  `X-KB-Project` header gets 409 `E-KB-HTTP-PROJECT-MISMATCH` from `kb-server`
  on every call; a client against a server that lacks `GET /api/kb/list` gets `E-KB-HTTP-UNSUPPORTED` from kb_list.
- Invariant: no write is queued and nothing falls back to a local store,
  since the server is the source of truth. A malformed or non-JSON error body still surfaces as
  a thrown error rather than a silent success.
- `kb_bible_commit` under http reports the `entry_count` of the existing bible
  file (read without touching the KB) and logs, rather than throws, when the
  bible is unreadable.

#### How-to: Point fleet at a central KB server

To redirect every repo on a fleet install to a central KB server (fleet's own
`kb-server`, or any server that implements the same HTTP routes), configure
the HTTP provider from a FULL session (orchestrator or local CLI). The setting
is install-wide (one config file covers every repo the install serves), but a
`kb-server` serves ONE project: requests carry their repo's project slug
(`X-KB-Project`), and a repo whose slug differs from the server's gets
`E-KB-HTTP-PROJECT-MISMATCH` on every call. Use the http provider on an
install that serves that one repo.

**Command:**

```
kb_setup with provider='http', remote='<server-url>', token='<bearer-token>'
```

**Setup steps:**

1. Obtain the server URL and a bearer token from the central KB server's
   operator. For fleet's own `node dist/index.js kb-server`, the token comes
   from `--generate-token` (see [Central server](#2-central-server-http-team-shared)).

2. On each client machine (one per fleet install), call the `kb_setup` MCP tool
   from a FULL session (orchestrator or local session) with the server URL and
   token. That includes every member host: a member's kb tools run on its own
   host and read that host's config, so a member host without it keeps using
   SQLite. The tool encrypts the token into the fleet config at
   `~/.apra-fleet/data/knowledge/config.json`. On a member host the CLI form
   `apra-fleet kb-setup --remote <url> --token-ref <name> [--project-dir <repo>]`
   does the same with a named secret, and checks it for the project of
   `--project-dir` (default: the current folder). provision_kb_auth runs it for you.

3. The repo on that fleet install whose project the server serves reads
   and writes its KB to the central server. To switch back to local SQLite, call `kb_setup` with
   `provider='sqlite'`.

**Scope**: the provider setting is install-wide, not per-repo or per-sprint. All
members on the fleet install see the same server.

**Deployment advice**: run the central server and client setup on an isolated
fleet install first, not your live install, because every repo served by that
install starts reading and writing the server immediately. Verify the flow
works before scaling to production.

**Authentication**: only `Authorization: Bearer <token>` is sent in HTTP
headers; the token is the sole credential the server sees. Member own-scope
for reads is enforced by fleet: MEMBER reads of INFERRED or UNVERIFIED keep
only entries carrying the caller's tag (member:<uuid>), which needs the server
to return each entry's tags (untagged entries are dropped from those reads).
A MEMBER kb_promote is sent by id with no lookup first; which ids the caller
may promote is the server's decision, and its refusal is surfaced.

**Capabilities over HTTP**: see the [MemoryProvider operations](#memoryprovider-operations)
table above. In summary:
- **Supported**: `kb_capture`, `kb_query`, `kb_context`, `kb_invalidate` with
  `ids`, and with `files` outside a MEMBER session, `kb_feedback` (refused in a MEMBER
  session), `kb_promote` (server-side only; every call fails on a connection
  error with no fallback and nothing queued), and the member-session read
  tools (`kb_query`, `kb_session_prime`, `kb_context`, `kb_list`), answered by
  the server for every tier with fleet re-checking member own-scope.
- **Optional routes**, used only when `GET /api/kb/capabilities` lists them
  (otherwise `E-KB-HTTP-UNSUPPORTED` naming the route): context (`kb_context`),
  prime (`kb_session_prime`), invalidate, feedback, list (`kb_list`) and demote
  (`kb_demote`, and a MEMBER `kb_query` `own_scope` read). The bundled
  `kb-server` serves all of them.
- **Not supported**: `kb_stats` reports `supported: false`; `kb_import` and
  `kb_bible_commit` answer `bible_skipped: true`; a MEMBER
  `kb_invalidate` with `files` (no own-scope invalidate on the server) and a
  MEMBER `kb_query` `flagged_only` read throw `E-KB-HTTP-UNSUPPORTED`.

**Repository headers**: fleet passes the repository it resolved for the call
(the calling session's own, or the one named with `repo_folder`) to the provider,
and `HttpKbProvider` sends it on every request as
`X-Repository` (the normalised origin remote, `host/path`: no scheme, no
credentials, no trailing `.git`; Azure DevOps remotes folded to
`dev.azure.com/<org>/<project>/_git/<repo>`) and `X-Repository-Commit` (the
local folder's HEAD sha, omitted when it cannot be read, e.g. for a remote
member's folder) and `X-Repository-Branch` (the local folder's checked-out
branch from `git symbolic-ref --quiet HEAD` with `refs/heads/` stripped,
characters outside printable ASCII percent-encoded as UTF-8; omitted on a
detached HEAD, when HEAD is not under `refs/heads/`, for a remote member's
folder, when git fails or times out, or when the encoded
value is longer than 255 characters). Commit and branch are each cached for
5 seconds, so a branch switch shows within that time. A shared server can use them to keep repositories apart; a
server may ignore them. No local path is ever sent, and nothing goes in the
URL. A remote whose host does not parse as a hostname sends no header at all.
The commit is best effort. With a named-secret token the secret is
looked up first, so a missing secret fails before the commit or branch is
read; the one 401 retry re-reads the secret but resends the same repository
headers (same commit and branch).

### Future: Postgres

To add a Postgres backend, implement `MemoryProvider` in a new class and update
`createKbProvidersForSlug` (`src/services/knowledge/kb-providers.ts`) to
instantiate it when `config.provider === 'postgres'`. No KB tool changes are
required.

---

## KB Agent

The KB Agent is a fleet member whose role is CURATING the knowledge base -- not
authoring it. Knowledge enters the KB in-flight: the working agent captures at
the moment of discovery (`kb_capture` with descriptive tags, e.g. a sprint and
phase label), so entries land as they are learned rather than in a single
post-hoc pass. Auto-harvest backstops this by scanning the transcript when a
prompt completes, so nothing discovered mid-session is lost even if the agent
forgot to capture it.

The KB Agent then curates that raw stream: it promotes entries the reviewer
confirmed (`kb_promote`), dedups and reconciles, exports the bible, and runs the
branch-merge reconcile flow. It is dispatched by the PM after each sprint phase.

Skills file: `skills/fleet/knowledge-agent.md`

### Dispatch

```
/pm dispatch knowledge-agent to <member> for harvest and dream cycle
```

Or on-demand:

```
execute_prompt to <member>: "You are the KB Agent. Run kb_harvest on the last session transcript, then run a dedup pass on the KB."
```

### What it does

1. **Harvest**: scans the session transcript for learning patterns, captures
   UNVERIFIED entries via AUDN.
2. **Promote**: promotes entries the reviewer confirmed.
3. **Dream cycle**: dedup, contradiction scan, salience prune, stale link repair.

### Auto-harvest

`kb_harvest` fires automatically (fire-and-forget) when `execute_prompt`
completes successfully. The PM does not need to dispatch it manually.
`execute_prompt` passes the dispatched member's own working folder as an
explicit in-process `KbAnchor`, so the harvested learnings land in the KB for the repo the work
actually happened in rather than whichever repo the fleet server process
happens to be running from -- see [Per-repo KB isolation](#per-repo-kb-isolation)
for the routing rule. This is the
only fully automatic KB writer; every other write path is a deliberate tool
call from an agent, scoped to that agent's own session folder.

---

## Troubleshooting

### GitNexus graph stale

**Symptom**: `kb_session_prime` returns empty `recommended_gitnexus_calls` or
GitNexus tools return outdated results after a refactor.

**Fix**: rebuild the graph with the `code_reindex` tool (it runs
`npx gitnexus@>=1.6.5 analyze --index-only --force`). Do not run a plain
`gitnexus analyze` in a target repo.

Run this after large refactors or after renaming many files. Every fleet run
is a full rebuild (`--force`): parser output for unchanged files is replayed
from gitnexus's parse cache, but the graph DB is rebuilt, because an
incremental top-up can corrupt unchanged symbol rows.

### SQLite lock errors (SQLITE_BUSY)

**Symptom**: `SQLITE_BUSY: database is locked` in KB tool output.

**Cause**: multiple agent sessions writing simultaneously. WAL mode allows
concurrent reads but serializes writes.

**Fix**: the SQLite provider is configured with `busy_timeout=5000` (5 seconds).
If errors persist, only one agent should write at a time. Consider the HTTP
provider for multi-agent setups.

### Stale entries not reviving after a branch switch

**Symptom**: switching back to a branch whose files are unchanged still shows
its `context-cache` entries as stale.

**Cause**: `kb_session_prime` cannot revive stale entries -- its candidate set
excludes stale rows by definition. Revival only happens in a full-KB sweep.

**Fix**: run `kb_freshness_sweep` (or `/pm kb-reconcile`, which runs it as part
of the ladder). It re-hashes every entry's basis against the current worktree
and revives freshness-staled entries whose files match again. Superseded,
feedback-downvoted, and invalidated entries stay retired by design -- see
[Bidirectional staleness](#bidirectional-staleness).

### Token rejected (401)

**Symptom**: KB server returns 401 for all requests.

**Literal token**: the error is `E-KB-HTTP-AUTH` with reason `rejected` (no
retry: the stored value cannot change). The token in the client config must
match the server's token. Regenerate on the server:
```bash
node dist/index.js kb-server --generate-token
```

Then restart `kb-server` (it reads the token only at start; the command above
does not restart it) and re-run `kb_setup` on each client with the new token.

**Named secret** (`token={{secret.NAME}}`): the error is `E-KB-HTTP-AUTH` and
names the secret and the reason (`missing`, `expired`, `unreadable`, `rejected`,
`policy-deny` or `member-not-allowed`). For the last two an operator changes the
policy: `apra-fleet secret --update NAME --allow` or `--members <list>`. Otherwise
refresh the secret on this host; no restart is needed:
```bash
apra-fleet secret --set NAME
```
On a remote member whose secret came from `provision_kb_auth`, renew it from the
orchestrator instead (see [Remote members](#remote-members-provision_kb_auth)).
Check `fleet_status` for the `kb credential:` line (resolves, last written,
last ok/rejected call). If it shows `resolves: ok` and a `last rejected call`
time later than the `last ok call` time (or the error reason is `rejected`),
the secret exists but the server no longer accepts its value, so the refresher
is stale or the server token was rotated. `resolves: unreadable` means the
credential store itself could not be read or decrypted. See [Named credentials](#named-credentials-and-refreshers).

**Live secret** (NAME registered with `apra-fleet secret --live`): the error
names it. Reason `live-secret-failed` means the script failed or is inside its
retry backoff; `fleet_status` shows the cause and the next run time. Run the
script by hand as the fleet server's user, fix what it reports (for a CLI login,
see [Headless and SSH failure modes](#live-secrets)), then wait for the backoff or
register it again to retry at once. Reason `rejected` means a freshly minted
token was still refused with 401: the script is minting for the wrong resource
or tenant, or the server's expectations changed.

## Discovering KB capabilities (`kb_capabilities`)

`kb_capabilities` is a read-only tool that tells a caller which optional routes
the project KB serves, so a client can decide whether to call `kb_demote`,
withdrawals (`kb_bible_commit` `withdrawals`) or filtered `kb_query` before
trying them.

- **http KB**: the server's `GET /api/kb/capabilities` body is returned
  unchanged (`{contract, routes, branch_aware, query_filters?, semantic?}`),
  except that a `query_filters` that is not an array of strings, or a
  `semantic` that is not a boolean, is dropped (the server honours no filter;
  a server without `semantic` answers `kb_query` keyword-only). It is
  fetched fresh and not cached; the normalized view used internally to gate
  routes is a separate, cached read of the same endpoint.
- **SQLite KB**: the local answer (`localKbCapabilities`) that includes
  `demote` and `withdraw`, with `semantic: true` while embedding is on and
  `false` when it is off (`APRA_FLEET_KB_EMBED=off` or `embedding.model`
  `none`); whether the model is ready is reported by `fleet_status`, not here.
  The sample kb-server answers with the same function, so the local answer and
  the reference server answer cannot drift apart.
- **Any other provider**: a loud error, never a guessed answer.
- **`fleet_build`**: both answers also carry `{version, bible_rules}` -- the
  answering fleet server's own version string and the integer revision of the
  bible format and `kb_bible_commit` rules it implements
  (`BIBLE_RULES_REVISION`, `src/services/knowledge/bible-rules.ts`). The
  sprint engine reads it on a repository's kb_maintainer before every bible
  commit and refuses (WARN, ids stay queued) a revision below
  `REQUIRED_MAINTAINER_BIBLE_RULES` or a missing/unreadable one, because the
  commit runs in that member's installed server, which can be older than the
  sprint's source. Member-init logs each maintainer's build. Bump both
  constants together with every bible-format or tombstone-rule change.
- **Errors** follow the route-gating rules: a 404/501 or empty body means the
  default capability set; a partly typed body is `E-KB-HTTP-UNSUPPORTED`; a
  5xx/429 is `E-KB-HTTP-UNREACHABLE`.
- **Profiles**: served by the `full` and `custom` KB tool profiles, hidden by
  `developer`.
- **Contract**: specified in memory-contract v1 as method X-12, with schemas,
  bindings, recorded fixtures (SQLite and http happy path) and roundtrip
  assertions. Changing the tool means updating those and
  `packages/apra-fleet-client` together.
