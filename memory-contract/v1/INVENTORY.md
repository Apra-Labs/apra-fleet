# memory-contract/v1 -- Contract Surface Inventory

Status: authoritative inventory of the memory/code-intelligence contract surface
as it exists in this repository. This document is the ARBITER OF THE TOOL COUNT
for the v1 contract work: downstream schema generation, binding generation and
round-trip fixtures cite the number stated here rather than re-deriving it.

Tree inventoried: branch `u1_contract_v1_skeleton`, HEAD `3a19a9d9`; re-verified
after merging main at `97877f5e` (kb_*/code_* surface unchanged; server total
57 -> 58 from the non-memory `vcs_credential_exec` tool).

## 1. Verified tool count

**28 tools: 19 `kb_*` + 9 `code_*`.**

Update: `kb_capabilities` (read-only: what the calling session's project KB
serves, in the shape of the KB server's `GET /api/kb/capabilities` body) was
added as the 19th `kb_*` tool, taking the surface from 27 to 28. It is in the
base member allowlist (no kb_maintainer grant needed; spec.md section 2.5a).

Earlier update: `kb_demote` (lower a CONFIRMED entry back to INFERRED, the inverse of
`kb_promote`) was added as the 18th `kb_*` tool, taking the surface from 26 to
27. Like `kb_promote`, a MEMBER session is served it only with the engine's
kb_maintainer grant (spec.md section 2.5a).

Earlier update (member session exposure, count unchanged): a MEMBER session is never
served `kb_setup` or `kb_export`, and is served `kb_promote` and
`kb_resolve_contradiction` only with the engine's kb_maintainer grant
(spec.md section 2.5a). The tool surface itself was still 26 tools at that point;
a FULL session lists all of them.

Earlier update: `code_reindex` and `code_status` (rebuild / report the calling
session's own code index) were added as the 8th and 9th `code_*` tools, taking
the surface from 24 to 26.

Earlier update: `kb_bible_commit` (the kb_maintainer's per-round, entry-level bible
commit with target-base-branch provenance) was added as the 17th `kb_*` tool,
taking the surface from 23 to 24. The verification below was the original
23-tool count and stands as stated for that tree; the same runtime registration
dump now records 17 `kb_` and 7 `code_` tools.

The source plan claimed 24 (17 `kb_*` + 7 `code_*`). That claim is WRONG by one
`kb_*` tool. The verified number is 23.

How it was verified (two independent methods, agreeing):

1. **Static** -- every `server.tool` call site with a `kb_` or `code_` prefixed
   name in `src/services/tool-registry.ts` (the single registration function
   `registerAllTools`). No `kb_*`/`code_*` tool is registered anywhere else, and
   no registration is conditional: all 23 calls are unguarded statements in the
   body of `registerAllTools`.
2. **Runtime** -- `registerAllTools` was driven with a 4-line fake `McpServer`
   (an object with a `tool()` method and `server.sendLoggingMessage()`) that
   records every registration. Result: 58 tools registered in total, of which 16
   carry the `kb_` prefix and 7 carry the `code_` prefix.

The runtime method is the stronger evidence and is reproducible: it exercises the
real registration path including the dynamic `await import(...)` of every tool
module, so a tool registered behind a lazy import cannot hide from it.

## 2. Tool surface -- request and response

Response column notation:

- `text(JSON): {...}` -- the handler returns a JSON-stringified object, so the MCP
  text content is machine-parseable and the listed keys are the observed
  top-level shape.
- `text(JSON): opaque` -- the handler JSON-stringifies a value typed
  `Promise<unknown>`, i.e. a provider payload this repo does not define.

No tool in this surface declares a response zod schema; see section 3.

### 2.1 kb_* tools (18)

| # | Tool | Request schema | Request fields | Response (observed) | Description (summarized) |
|---|------|----------------|----------------|---------------------|---------------------------|
| 1 | `kb_capture` | `kbCaptureSchema` (`src/tools/kb-capture.ts`) | type, title, summary, content, source_files, symbols, module, tags, source_file, role, confidence, scope, supersedes, repo_folder | `text(JSON): {id, audn_decision, confidence_clamped}` | Capture a learning/fact/file summary into the KB. Confidence is capped at INFERRED (CONFIRMED is minted only via `kb_promote`). Returns `audn_decision` (add/none/update/flagged); `supersedes` retires a prior entry only if AUDN independently matches it. |
| 2 | `kb_invalidate` | `kbInvalidateSchema` (`src/tools/kb-invalidate.ts`) | files, ids (exactly one) | `text(JSON): {invalidated, files}` (files) or `{discarded, not_found, already_discarded}` (ids) | Mark context-cache entries stale for the given file paths. Call after modifying files so the KB reflects current state. |
| 3 | `kb_context` | `kbContextSchema` (`src/tools/kb-context.ts`) | files, repo_folder | `text(JSON): {fresh, stale, missing}` | Check freshness of files against the KB. Fresh files can be skipped; stale/missing files must be re-read. |
| 4 | `kb_session_prime` | `kbSessionPrimeSchema` (`src/tools/kb-session-prime.ts`) | session_files, hint_symbols, hint_modules, repo_folder | `text(JSON): PrimedContext {session_warm, stale_files, top_entries, fresh_summaries, recommended_code_calls, token_estimate, embedding_warning?}` (`embedding_warning` only while local semantic search is downloading its model or has failed) | Prime a session with KB context: session_warm status, stale files needing re-read, top KB entries, and recommended GitNexus calls. |
| 5 | `kb_query` | `kbQuerySchema` (`src/tools/kb-query.ts`) | query, type, tag, limit, include_stale, files, symbols, flagged_only, expand_related, confidence, exclude_disputed, own_scope, repo_folder | TWO shapes -- default: `text(JSON): {l1_results, l2_expanded, related_claims?}`; with `flagged_only` true: `text(JSON): {flagged_entries, total, note}` | Two-level KB search: L1 keyword search over title, summary, content, tags, symbols and source_files (up to 20 hits), L2 full content for top 5. A MEMBER session that omits `limit` (without `own_scope`) gets at most 6 summary rows and an empty `l2_expanded`; an explicit `limit` keeps the full shape. `files`/`symbols` keep only entries citing one of the files (a directory matches the files under it) or naming one of the symbols -- a hard filter, usable without `query`, sent to a KB server only when its capabilities list it in `query_filters`; `tag` alone lists all entries with that tag; `flagged_only` lists contradiction pairs; `expand_related` adds refines/contradiction_of links; `confidence`/`exclude_disputed` restrict every returned entry (related_claims included) to trusted knowledge. `own_scope` (MEMBER session only, ignored when `flagged_only` is set): forces the per-repo DB with the caller's own `ownerTag` applied even for a CONFIRMED-only request, escaping the checkout bible view (whose rows carry no member tag) so a member can read back its own promoted CONFIRMED rows. It moves no other default, so a caller spanning everything `kb_demote` accepts pairs it with `confidence: ["CONFIRMED"]` and `include_stale: true` (a stale or disputed CONFIRMED row is demotable) and drops the superseded rows that widening also returns. |
| 6 | `kb_list` | `kbListSchema` (`src/tools/kb-list.ts`) | confidence, type, module, symbol, tag, limit | `text(JSON): {results, total}` | List KB entries by confidence/type/module/symbol/tag, excluding superseded/stale, without touching FTS ranking or use_count telemetry. |
| 7 | `kb_harvest` | `kbHarvestSchema` (`src/tools/kb-harvest.ts`) | session_transcript, session_id | `text(JSON): {entries_captured, entries_updated, entries_skipped, entries_rejected, entries_failed, first_error?}` (`first_error`: the first failure's message, only when nothing landed and `entries_failed` > 0) | Scan a session transcript for learnings and capture them into the KB. Extracted entries are UNVERIFIED with author/source=harvest. |
| 8 | `kb_promote` | `kbPromoteSchema` (`src/tools/kb-promote.ts`) | id, reason | `text(JSON): {id, previous_confidence, new_confidence, basis_stamped?, rebased?, previous_basis_files_changed?, unstamped_files?, basis_stamp_unsupported?}` | Upgrade KB entry confidence UNVERIFIED -> INFERRED -> CONFIRMED, appending a promotion note as evidence trail, and stamp the source-file basis from the cited files at HEAD (files absent at HEAD or with an uncommitted edit keep their previous hash). On an already-CONFIRMED entry, re-stamps a basis that drifted from HEAD (rebased) and is otherwise a no-op. |
| 9 | `kb_demote` | `kbDemoteSchema` (`src/tools/kb-demote.ts`) | id, reason, evidence_files | `text(JSON): {id, previous_confidence, new_confidence}` | Lower a CONFIRMED KB entry back to INFERRED, appending a demotion note and snapshotting each cited source file's on-disk sha256. REFUSES a non-CONFIRMED entry (`E-DEMOTE-NOT-CONFIRMED`) rather than returning a no-op. |
| 10 | `kb_freshness_sweep` | `kbFreshnessSweepSchema` (`src/tools/kb-freshness-sweep.ts`) | (none) | `text(JSON): {checked, staled, unstaled}` | Bounded full-KB bidirectional freshness sweep: re-hash every entry's stored basis against the current worktree, stale mismatches, revive stale entries whose basis matches again (superseded/downvoted/invalidated stay retired). |
| 11 | `kb_import` | `kbImportSchema` (`src/tools/kb-import.ts`) | path, ref, base_branch, scope, skip_sweep | `text(JSON): KbImportReport {imported, skipped, linked, flagged, rejected, demoted, sweep:{checked, staled, unstaled}, withdrawals:{sent, withdrawn, repromoted, already, not_found, unsupported, deferred, warning?}}` | Import a merged bible (`.fleet/kb-canonical.json`) into the warm local KB via the AUDN choke point (dup/refine/contradiction routing); directive entries are forced to pending proposals. Runs a freshness sweep after import unless `skip_sweep`. "withdrawn" tombstones are applied (SQLite) or replayed in one POST /api/kb/withdraw (http) only when the bible was read at `refs/remotes/<remote>/<base>` (`<remote>` any configured remote, such as origin) and its provenance.branch is `<base>`, where `<base>` is the request's `base_branch` (else the branch `refs/remotes/<remote>/HEAD` names; provenance.branch alone is never trusted); otherwise they are reported in `withdrawals.deferred`, with `withdrawals.warning` naming the expected ref when the ref read belongs to no configured remote. |
| 12 | `kb_resolve_contradiction` | `kbResolveContradictionSchema` (`src/tools/kb-resolve-contradiction.ts`) | winnerId, loserId, evidence | `text(JSON): {winnerId, loserId}` | Resolve a KB contradiction pair: winner goes to CONFIRMED with evidence appended, loser is superseded+stale. Refuses (writes nothing) if either id is missing, already superseded, not a genuine pair, or involves an ACTIVE directive. |
| 13 | `kb_reconcile_prefilter` | `kbReconcilePrefilterSchema` (`src/tools/kb-reconcile-prefilter.ts`) | (none) | `text(JSON): {pairs, resolved[], left_for_agent[], skipped_directive}` | Mechanical hash-basis prefilter over flagged contradiction pairs: a pair with exactly one side hash-matching the current worktree is auto-resolved via `kb_resolve_contradiction`; the rest are left for the reconciler agent. |
| 14 | `kb_setup` | `kbSetupSchema` (`src/tools/kb-setup.ts`) | provider, remote, token, request_timeout_ms, tool_profile, tool_profile_tools, embedding_model | `text(JSON): {success, steps}` | Set up the KB: install the git post-commit hook and the knowledge bible merge driver, write provider config, store remote credentials encrypted, set the install-wide KB tool profile, set the embedding model for KB semantic search (`embedding_model`, local sqlite KB only). Run once per repo. |
| 15 | `kb_export` | `kbExportSchema` (`src/tools/kb-export.ts`) | scope, baseBranch, baseCommit | `text(JSON): {exported, path, scope, committed}` | Export CONFIRMED/non-superseded/non-stale entries to a canonical bible file. Project scope: only entries whose cited files match their recorded hash basis, merged additively (existing entries never removed; nothing new -> no rewrite, no commit). Global scope: unchanged. Project scope HONOURS the bible's demotion tombstones: a tombstoned id is not re-added unless the local row was promoted after the tombstone's demoted_at, in which case the entry is re-added and the tombstone cleared. Auto-commits the bible file by default when content changed. provenance.branch is the target base branch (baseBranch, else the export folder HEAD branch); provenance.commit is the base commit (baseCommit, else HEAD). |
| 16 | `kb_stats` | `kbStatsSchema` (`src/tools/kb-stats.ts`) | symbols | `text(JSON): ProviderStats spread plus bible` -- `{supported?, reason?, totals, stale, flagged, superseded, retrieval, promote_ratio, coverage?, bible}` | Read-only KB health aggregation: totals by confidence/type, stale/flagged/superseded counts, retrieval hit_rate (agent-session reads only, spec 4.6 Usage counting), promote_ratio, and canonical-bible presence/drift. Never bumps use_count/last_accessed. |
| 17 | `kb_feedback` | `kbFeedbackSchema` (`src/tools/kb-feedback.ts`) | id, reason, role, repo_folder | `text(JSON): {id, stale, flagged_for_review, confidence}` (sqlite); over a remote HTTP KB the server's response as is (an unreachable server throws E-KB-HTTP-UNREACHABLE; nothing is queued) | Downvote a KB entry that proved wrong in practice: marks stale+flagged_for_review and appends a feedback note. Never deletes or touches confidence, except an ACTIVE directive is flagged but not staled. |
| 18 | `kb_bible_commit` | `kbBibleCommitSchema` (`src/tools/kb-bible-commit.ts`) | ids, baseBranch, baseCommit, demoted_ids, withdrawals, restore_ids | `text(JSON): {path, merged, demoted, withdrawn, restored, skipped, removed, entry_count, backfilled, committed}` | Merge exactly the given live CONFIRMED ids into the bible at ENTRY level (existing entries kept unless the KB holds them as superseded or invalidated -- those are removed and listed), write provenance from baseBranch (the target base branch) and baseCommit, and make a local pathspec-scoped commit (pm-kb). Never pushes. Unknown/non-CONFIRMED ids are skipped (not_confirmed_or_unknown); CONFIRMED ids citing no source file are skipped (no_source_files); other CONFIRMED ids failing the shared kb_export basis predicate are skipped (basis_mismatch). demoted_ids records EXPLICIT demotion tombstones: an id whose local row has a demoted_at and is now below CONFIRMED is removed from entries and upserted into the bible's optional top-level demotions array (v3 only) as {id, at, reason: "demoted"}; every call does the same for each bible entry the KB holds as demoted unless it was promoted after the local demotion (existing tombstones preserved, a re-admitted CONFIRMED id's tombstone cleared); any other id is skipped (not_demoted_or_unknown). provenance.entry_count counts entries only. Existing entries with no source_file_hashes gain the KB's stored basis for the same id when it passes the same predicate (legacy backfill, counted in backfilled). withdrawals [{id, note, evidence_files}] removes each admitted id from entries and records a {id, at, reason: "withdrawn", note, evidence_files} tombstone without changing the local row (others skipped: not_withdrawable); restore_ids removes a tombstone this branch added (none for the id in the bible at baseCommit) and re-adds the base entry byte-identical. Under the http provider only the tombstones are written. Nothing merged, removed, demoted, withdrawn, restored or backfilled, or an unchanged entry and tombstone set, makes no commit. |
| 19 | `kb_capabilities` | `kbCapabilitiesSchema` (`src/tools/kb-capabilities.ts`) | repo_folder | `text(JSON): {contract, routes, branch_aware, query_filters?, semantic?, fleet_build}` (`fleet_build` = `{version, bible_rules}` of the answering fleet server, added on both providers) -- over a remote HTTP KB the server's `GET /api/kb/capabilities` body unchanged (extra fields and unknown route names kept; the default set for a server without the route); under SQLite the local implementation's answer, the same value `kb-server` answers | Read-only: what the calling session's project KB serves (contract version, route names, branch_aware, optional kb_query filters). Never mutates anything and never bumps use_count. |

Scope-field note: `repo_folder`, on the six `kb_*` tools listed with it above, is
the only live scope field of a `kb_*` request (section 2.2 describes it). The
removed pre-redesign keys (`repo`, `repo_path`, `repo_remote_url`) are declared
on every `kb_*` request schema only as REMOVED markers, so they reach the tool
wrapper, which refuses any call carrying one with `E-SCOPE-KEY-REMOVED`
(never silently stripped). Without `repo_folder`, every `kb_*` call operates on the CALLING
SESSION's own KB -- a member session's registered work folder, any other
session the first MCP client root inside a git repository with an origin
remote, as that repository's top level, or the fleet server's working
folder when the client offers no roots -- resolved by
`src/services/knowledge/kb-self.ts`. A folder that cannot carry a KB identity is
refused with `E-SELF-NO-WORKFOLDER`, `E-SELF-NOT-A-REPO` or `E-SELF-NO-REMOTE`.
`kb_import`'s `path` names a bible file only. `kb_setup` installs its hook into
the session's folder and writes a single global config; it skips the hook (with
the typed reason) rather than refusing when that folder cannot carry a KB
identity.

### 2.2 code_* tools (9)

| # | Tool | Request schema | Request fields | Response (observed) | Description (summarized) |
|---|------|----------------|----------------|---------------------|---------------------------|
| 18 | `code_graph` | `codeGraphSchema` (`src/tools/code-intelligence.ts`) | symbol, repo_folder | `text(JSON): opaque` (provider payload) | Trace the call graph for a symbol. Returns callers and callees across the codebase for structural analysis (symbol lookup, call chains, impact). |
| 19 | `code_impact` | `codeImpactSchema` (`src/tools/code-intelligence.ts`) | target, direction, file_path, repo_folder | `text(JSON): opaque` (provider payload) | Find what is affected by changes to a symbol. Analyzes the blast radius of modifications across the codebase for impact assessment. |
| 20 | `code_query` | `codeQuerySchema` (`src/tools/code-intelligence.ts`) | query, repo_folder | `text(JSON): opaque` (provider payload) | Search the codebase for symbols, patterns, or concepts using natural language or code patterns. Pre-indexed for instant answers. |
| 21 | `code_context` | `codeContextSchema` (`src/tools/code-intelligence.ts`) | name, repo_folder | `text(JSON): opaque` (provider payload, KB-enriched by `enrichContextWithKb`) | Get callers, callees, and execution flows for a symbol. Enriched with KB context for full understanding of symbol role and dependencies. |
| 22 | `code_map` | `codeMapSchema` (`src/tools/code-intelligence.ts`) | top, repo_folder | `text(JSON): opaque` (provider payload) | Get the architectural map of a repository: module communities with their key symbols and files, ranked by size. |
| 23 | `code_flow` | `codeFlowSchema` (`src/tools/code-intelligence.ts`) | from, to, name, repo_folder | `text(JSON): opaque` (provider payload) | Find process flows (entry -> steps -> exit) matching a name or specific endpoints. Pre-indexed alternative to manual call chain tracing. |
| 24 | `code_tests` | `codeTestsSchema` (`src/tools/code-intelligence.ts`) | symbol, repo_folder | `text(JSON): opaque` (provider payload) | Find the test files and test functions that exercise a symbol (transitive callers, depth 2). Faster than grep for test discovery. |
| 25 | `code_reindex` | `codeReindexSchema` (`src/tools/code-intelligence.ts`) | repo_folder | `text(JSON)`: {outcome, reason?, indexedCommit, injectedBlockFiles, ...} (typed; reasons include `gitnexus-too-old`, and `provider-not-supported` for a non-gitnexus provider) | Rebuild the calling session's own code index (gitnexus analyze, detached, output captured); returns after the first tick with a typed outcome. Provider `none` fails with E-CODE-INTEL-DISABLED. |
| 26 | `code_status` | `codeStatusSchema` (`src/tools/code-intelligence.ts`) | repo_folder | `text(JSON)`: {last run, readiness (ready/building/interrupted/inconsistent/missing), inconsistency?, indexedCommit, autoReindexPaused, injectedBlockFiles, injectedBlockWarning} (typed; `provider-not-supported` for a non-gitnexus provider) | Report the calling session's own code index state: last analyze run, live readiness, indexed commit. Provider `none` fails with E-CODE-INTEL-DISABLED. |

No `code_*` tool takes the removed scope arguments (`repo`, `repo_path`,
`repo_remote_url`). Each of the nine takes the optional `repo_folder` (as do the
six `kb_*` tools `kb_query`, `kb_context`, `kb_session_prime`, `kb_capture`,
`kb_feedback` and `kb_capabilities`; the other 13 `kb_*` tools declare it as not
supported and refuse it with `E-REPO-FOLDER-UNSUPPORTED`): the folder of the
repository the call is about, inside a folder the client opened, refused with
`E-REPO-FOLDER-INVALID` when it is not. Without it, like `kb_*`, the repo a call
is about is the calling session's own folder (`resolveCodeSelf()`, `src/tools/code-intelligence.ts`,
over the shared `resolveSelfSession()` / `validateSelfRepoFolder()` in
`src/services/knowledge/kb-self.ts`), refused with `E-SELF-NO-WORKFOLDER` /
`E-SELF-NOT-A-REPO`. No origin remote is required. `code_context` enriches from
the KB of that same resolved folder.

Registration descriptions for all 28 tools are reproduced verbatim in Appendix A.

## 3. Decision rule: responses that are not schema-shaped

Observed facts about the response side of this surface:

- Every one of the 27 tools is registered through the shared `wrapTool` helper in
  `src/services/tool-registry.ts`, which converts the handler return value into
  MCP `content: [{type: 'text', text}]` blocks.
- NO tool in this surface declares a response zod schema. The registration call
  is given a name, a description and a REQUEST shape only.
- NO tool in this surface returns `structuredContent`. `wrapTool` forwards
  `structuredContent` only when the handler returns `{text, structuredContent}`;
  all 23 handlers return a bare `string`, so the channel is unused here. (In the
  wider 58-tool server, only non-memory tools use it, e.g. `execute_command`
  and `execute_prompt`.)
- All 23 handlers return a JSON-stringified value. So every response is
  JSON-parseable in practice, even though none is schema-declared.

**Decision rule (v1):** a response is NEVER left un-schema'd, and a missing shape
NEVER blocks contract generation. Every tool response is modelled as a minimal
text-content envelope:

```
ToolTextResponse = { content: [ { type: "text", text: string } ] }
```

On top of that envelope, each tool gets one of two response bodies:

- **Body known** -- the handler stringifies an object whose top-level keys are
  observable in this repo (all 17 `kb_*` tools). The generated response schema is
  the text envelope PLUS the documented parsed-body object.
- **Body opaque** -- the handler stringifies a value this repo types as `unknown`
  because it is a pass-through from an external code-intelligence provider (all 7
  `code_*` tools). The generated response schema is the text envelope ONLY, with
  the parsed body typed as unconstrained JSON. This is a deliberate permissive
  schema, not a gap to be filled by guessing the provider payload.

### 3.1 Findings (tools whose response cannot be tightened in v1)

Each of the following is a finding, not a blocker. The reason is the same in all
seven cases: the `handleCode*` functions in `src/tools/code-intelligence.ts`
return `Promise<unknown>` and merely proxy to the active
`CodeIntelligenceProvider` (`codebase-memory`, `gitnexus`, or `none`), so the
payload shape is owned by the provider, differs between providers, and is not
validated at the fleet boundary.

- F-1 `code_graph` -- opaque provider payload.
- F-2 `code_impact` -- opaque provider payload.
- F-3 `code_query` -- opaque provider payload.
- F-4 `code_context` -- opaque provider payload, further merged with KB data by
  `enrichContextWithKb`, so its shape is provider-shape-plus-enrichment.
- F-5 `code_map` -- opaque provider payload.
- F-6 `code_flow` -- opaque provider payload.
- F-7 `code_tests` -- opaque provider payload.

Additional response-shape findings on the `kb_*` side:

- F-8 `kb_query` returns TWO different top-level shapes from one tool: the
  `flagged_only` branch returns `{flagged_entries, total, note}` and the normal
  branch returns `{l1_results, l2_expanded}` plus a conditional `related_claims`
  key that is ABSENT (not null) unless `expand_related` is true. A v1 response
  schema must be a union with an optional key, not a single fixed object.
- F-9 `kb_stats` builds its response by SPREADING `ProviderStats` and adding
  `bible`. `ProviderStats` itself has optional `supported`/`reason` fields that
  appear only on a provider which cannot compute stats at all, and an optional
  `coverage` field. The response schema must allow those optionals.

## 4. Provider method surface

### 4.1 MemoryProvider interface -- declared methods (15 declared, 14 documented)

Declared in `src/services/knowledge/types.ts` (line 276). The "tools routing
through it" column lists only the `kb_*`/`code_*` tools in this surface.

Count discipline: the interface declares FIFTEEN methods; the table below
documents fourteen. The one undocumented declaration is `discard` -- a
pre-existing gap in this inventory, not introduced by the tombstone lane, and
recorded here rather than silently absorbed into the header count.

| # | Method | Signature | Tools routing through it | Effect | Idempotent |
|---|--------|-----------|--------------------------|--------|------------|
| P-1 | `init` | `init(): Promise<void>` | none directly -- called during provider resolution before any tool call | write (schema/pragma setup) | yes |
| P-2 | `capture` | `capture(input: KBEntryInput): Promise<{id, audn_decision}>` | `kb_capture`, `kb_harvest`, `kb_import` | write, plus mutate-trust (directive gate, confidence clamp, contradiction flagging) | no (new row per call unless AUDN dedupes to `none`) |
| P-3 | `query` | `query(opts: QueryOptions): Promise<KBResult>` | `kb_query`, `kb_session_prime` | read plus telemetry write (bumps `use_count`/`last_accessed`) | no (telemetry side effect) |
| P-4 | `context` | `context(files: string[]): Promise<FileContextResult[]>` | `kb_context` | read | yes |
| P-5 | `invalidate` | `invalidate(files: string[]): Promise<{invalidated}>` | `kb_invalidate` | mutate-trust (marks context-cache entries stale) | yes |
| P-6 | `getLinked` | `getLinked(id: string): Promise<KBEntry[]>` | none in this surface (internal link inspection) | read | yes |
| P-7 | `prime` | `prime(opts: PrimeOptions): Promise<PrimedContext>` | `kb_session_prime` | read | yes |
| P-8 | `promote` | `promote(id, reason?): Promise<{id, confidence_before, confidence_after, basis_stamped?, rebased?, previous_basis_files_changed?, unstamped_files?, basis_stamp_unsupported?}>` | `kb_promote` | mutate-trust (confidence tier up, appends evidence note, stamps the basis at HEAD) | at the CONFIRMED ceiling yes (a drifted basis is re-stamped once, then no-op); below it NO -- each call advances one tier |
| P-13 | `demote` | `demote(id, reason, evidenceFiles, opts?): Promise<{id, confidence_before, confidence_after}>` | `kb_demote` | mutate-trust (CONFIRMED -> INFERRED, appends an audit note, snapshots the on-disk basis) | no -- a second call is REFUSED with `E-DEMOTE-NOT-CONFIRMED`, never a no-op |
| P-9 | `sync` | `sync(opts?: SyncOptions): Promise<SyncResult>` | none in this surface | read/write (remote transfer) | no |
| P-10 | `stats` | `stats(opts?: {symbols?}): Promise<ProviderStats>` | `kb_stats` | read, explicitly NO telemetry bump | yes |
| P-11 | `touch` | `touch(ids: string[]): Promise<number>` | `kb_session_prime` | telemetry write (`use_count`/`last_accessed`), existence-tolerant | no (counter advances) |
| P-12 | `relatedClaims` | `relatedClaims(ids: string[], limit?): Promise<KBEntry[]>` | `kb_query` (only when `expand_related` is true) | read | yes |
| P-14 | `getLiveConfirmedState` | `getLiveConfirmedState(ids: string[]): Map<string, boolean>` -- SYNCHRONOUS (non-Promise); per id that EXISTS locally, whether the row is LIVE CONFIRMED (CONFIRMED and not stale, not superseded, not flagged_for_review). An id with NO local row is ABSENT from the map, so "I hold a row I no longer trust" is distinguishable from "I have never seen this id". Reads the row directly rather than through `list()`, for the same reason as X-9 | `kb_session_prime` (project-bible cold seed, `src/tools/kb-session-prime.ts:339`) | read, no telemetry bump | yes |

### 4.2 Provider members reached by tools but NOT declared on MemoryProvider (9 methods + 1 property)

These are `SqliteProvider` members (`src/services/knowledge/sqlite-provider.ts`)
that registered tools call directly. They are part of the real contract surface
even though the interface does not declare them -- a generated binding typed only
against `MemoryProvider` would not cover them.

| # | Member | Signature | Tools routing through it | Effect | Idempotent |
|---|--------|-----------|--------------------------|--------|------------|
| X-1 | `list` | `list(opts: {confidence?, type?, module?, symbol?, tag?, limit?}): Promise<KBEntry[]>` | `kb_list`, `kb_stats` (bible drift comparison), `kb_export` (`src/tools/kb-export.ts:337`, `source.list({confidence: 'CONFIRMED'})` to select entries to export), `kb_bible_commit` (`src/tools/kb-bible-commit.ts`, `list({confidence: ['CONFIRMED']})` to resolve the given ids to live CONFIRMED entries) | read, no telemetry bump | yes |
| X-2 | `feedback` | `feedback(id, reason, author): Promise<KBEntry>` (also on `HttpKbProvider`: POST `/api/kb/feedback`, never queued) | `kb_feedback` | mutate-trust (sets `stale` plus `flagged_for_review`, appends note; never deletes, never touches confidence) | no (each call appends another note) |
| X-3 | `freshnessSweep` | `freshnessSweep(root?): Promise<{checked, staled, unstaled}>` | `kb_freshness_sweep`, `kb_import` (post-import unless `skip_sweep`) | mutate-trust (bidirectional stale/unstale) | yes for a fixed worktree |
| X-4 | `resolveContradiction` | `resolveContradiction(winnerId, loserId, evidence): Promise<{winnerId, loserId}>` | `kb_resolve_contradiction`, and internally from `reconcilePrefilter` | mutate-trust (winner to CONFIRMED with flags cleared; loser superseded plus stale) | NO -- a second call REFUSES, because the loser is now superseded |
| X-5 | `reconcilePrefilter` | `reconcilePrefilter(): Promise<{pairs, resolved[], left_for_agent[], skipped_directive}>` | `kb_reconcile_prefilter` | mutate-trust (writes only via `resolveContradiction`) | yes in effect (resolved pairs are no longer flagged) |
| X-6 | `hasEntry` | `hasEntry(id: string): boolean` -- SYNCHRONOUS (non-Promise) | `kb_import` | read | yes |
| X-8 | `getSourceFileBases` | `getSourceFileBases(ids: string[]): Map<string, Record<string, string> \| null>` -- SYNCHRONOUS (non-Promise); stored per-file hash basis per id, null when unknown/empty | `kb_export` (project-scope bible filter) | read | yes |
| X-9 | `getDemotionState` | `getDemotionState(ids: string[]): Map<string, {confidence, demoted_at?}>` -- SYNCHRONOUS (non-Promise); current confidence and `demoted_at` per id, id absent from the map when unknown. Deliberately NOT `list()`: it reads the row directly, so a demoted entry that has since gone stale or been superseded still reports its demotion | `kb_bible_commit` (`demoted_ids` tombstone admission) | read | yes |
| X-10 | `applyBibleDemotion` | `applyBibleDemotion(id: string, tombstoneDemotedAt: string): boolean` -- SYNCHRONOUS (non-Promise); applies ONE explicit bible tombstone to the local row for `id`, returning whether that row actually changed. Refuses (returns false) when no local row exists -- it NEVER creates one -- when the row is not CONFIRMED, when the row's promotion time (`promoted_at`, else `created_at`) is not STRICTLY BEFORE `tombstoneDemotedAt` (an unparseable timestamp on either side means do not act), and on the inherited superseded / active-user-directive refusals. Sets `demoted_at` to the TOMBSTONE's value, not `now()`. Deliberately applies NO `ownerTag` check: bible-imported rows carry no member tag, so an owner check here would make every imported row undemotable | `kb_import` (via `importBibleEntries`, `src/services/knowledge/bible-import.ts`) | mutate-trust (CONFIRMED -> INFERRED, appends the bible demotion note) | yes -- a second import is a no-op, because the row is no longer CONFIRMED |
| X-11 | `applyBibleWithdrawal` | `applyBibleWithdrawal(id, at, reason, note?, evidenceFiles?): 'withdrawn' \| 'repromoted' \| 'not_confirmed' \| 'not_found'` -- SYNCHRONOUS (non-Promise); the same rules as `applyBibleDemotion` (never create, the one re-promotion rule against `at` clamped to now, never raise confidence, superseded rows and user-directives untouched), reported as an outcome; the audit note names the tombstone reason, note and evidence | `kb_import` (a merged base bible's `withdrawn` tombstones, via `applyBibleWithdrawals` in `src/services/knowledge/bible-import.ts`); the KB server's `POST /api/kb/withdraw` route | mutate-trust (CONFIRMED -> INFERRED, appends the bible withdrawal note) | yes -- a repeat answers `not_confirmed` |
| X-12 | `capabilitiesBody` | `capabilitiesBody(): Promise<{contract, routes, branch_aware, query_filters?, semantic?, ...}>` -- `HttpKbProvider` only: `GET /api/kb/capabilities` as the server answered it (not cached, not normalized), the default set for a server without the route; a SQLite project KB is answered by the shared `localKbCapabilities` (`src/services/knowledge/kb-local-capabilities.ts`), not a provider member | `kb_capabilities` | read, no telemetry bump | yes |
| X-7 | `repoPath` | property, not a method | NOT read by `kb_freshness_sweep` -- `src/tools/kb-freshness-sweep.ts:30` calls `providers.project.freshnessSweep()` with NO argument; the tool only names `repoPath` in a comment at line 27, and the sweep root defaults inside `freshnessSweep()` itself (`SqliteProvider`'s own stored anchor), not from a value the tool passes in | read (by the provider internally, not by this tool) | n/a |

Also off-interface and reachable, but CLI-only rather than tool-reachable (listed
so the v1 contract does not mistake them for MCP surface): `approveDirective`,
`rejectDirective`, `addDirective`, `flaggedPairs`. `approveDirective` and
`addDirective` are the only CONFIRMED-minting paths besides `promote`, and all of
them bypass `capture()`.

### 4.3 CodeIntelligenceProvider interface (7 methods)

Declared in `src/tools/code-intelligence.ts`. Every method has the signature
`(params: Record<string, unknown>) => Promise<unknown>`; each is a pure proxy, so
effect and idempotency belong to the ACTIVE PROVIDER, not to this repo. Three
implementations are registered in `PROVIDERS`: `codebase-memory`, `gitnexus`, and
`none` (`NullProvider`).

| # | Method | Tool routing through it | Effect |
|---|--------|------------------------|--------|
| C-1 | `graph` | `code_graph` | read (proxy) |
| C-2 | `impact` | `code_impact` | read (proxy) |
| C-3 | `query` | `code_query` | read (proxy) |
| C-4 | `context` | `code_context`, and `kb_session_prime` for neighbor-symbol expansion | read (proxy) |
| C-5 | `map` | `code_map` | read (proxy) |
| C-6 | `flow` | `code_flow` | read (proxy) |
| C-7 | `tests` | `code_tests` | read (proxy) |

`NullProvider` throws `E-CODE-INTEL-DISABLED` from every method (one line, with a
`Remediation:` clause), so a disabled member's call is an error result, never an
ok payload that merely says "disabled". A missing or still-building index throws
`E-CODE-INDEX-NOT-READY` from the adapters' pre-flight (`codeIndexReadiness`,
`src/tools/code-intelligence-readiness.ts` -- the one readiness check).

### 4.4 Implementation-coverage cross-check: SqliteProvider vs HttpKbProvider

Both `MemoryProvider` implementations in `src/services/knowledge/` were checked
against the section 4.1/4.2 tables. Finding up front, load-bearing for
everything below: **`HttpKbProvider` is never constructed anywhere in `src/`
outside its own class body and stray comments** (grep confirms this). `kb-providers.ts`
types `KbProviders.project`/`.global` as `SqliteProvider` explicitly (not
`MemoryProvider`), and `getKbProviders`/`createKbProvidersForSlug` only ever
`new SqliteProvider(...)`. `kb_setup` can write `{provider: 'http', ...}` to
its config file, but nothing under `src/services/knowledge` reads that config
back to select a provider class. So every one of the divergences below is
currently **dead code**, not a live behavioral difference an agent can hit --
this is itself the coverage finding this section exists to record (F-10).

**4.4.1 -- The `MemoryProvider` interface methods (section 4.1): both classes
implement ALL of them (TypeScript enforces this via `implements MemoryProvider`).
Per-method comparison of what each one actually DOES. Same count discipline as
4.1: fifteen are declared, thirteen are compared below -- `demote` (P-13) and
`discard` have no row here yet, a pre-existing gap recorded rather than hidden:**

| # | Method | SqliteProvider (section 4.1) | HttpKbProvider (`src/services/knowledge/http-provider.ts`) | Divergence | Verdict class |
|---|--------|-------------------------------|--------------------------------------------------------------|------------|----------------|
| P-1 | `init` | schema/pragma setup, write | delegates to `this.fallback.init()` (an internal `SqliteProvider`) -- no remote init call at all | HttpKbProvider's "init" is really just its embedded fallback's init; the remote server is assumed already initialized | different signature/behavior |
| P-2 | `capture` | full AUDN pipeline locally (clamp, directive-quarantine, contradiction-flagging) | POSTs `/api/kb/capture` (`writeRequest`) and returns the server's `{id, audn_decision}`; nothing is queued and nothing is answered locally. A connection error, or a 429/503 answer, is E-KB-HTTP-UNREACHABLE (retryable; a 429 message says the server rate limited the request and names the Retry-After value when there is one); any other 5xx is E-KB-HTTP-SERVER-ERROR (outcome unknown, not retried; writes only -- a read (P-3, P-4, P-7, X-1) answered 429 or any 5xx is E-KB-HTTP-UNREACHABLE); a refused token is E-KB-HTTP-AUTH (a named secret after one retry, or a literal token answered 401, whose remediation names kb_setup, not a fleet secret); a 409 PROJECT_MISMATCH is E-KB-HTTP-PROJECT-MISMATCH; a malformed body is a plain `Invalid JSON response from KB server` error | the AUDN decision is the server's, not fleet's; every failure is thrown to the caller, who owns the retry | different signature/behavior |
| P-3 | `query` | full `QueryOptions` support (`types.ts:108-135`, 13 optional fields: `query`, `fts_terms`, `type`, `symbols`, `source_files`, `tags`, `tag`, `include_stale`, `include_superseded`, `flagged_only`, `l1_only`, `limit`, `ids`) including `ids`, `tag`, `flagged_only`, `symbols`, `source_files`, `tags`, `fts_terms` | GETs `/api/kb/query` forwarding only `query, type, limit, l1_only, include_stale, include_superseded` (http-provider.ts:181-190) -- SEVEN of the 13 optional fields are silently dropped client-side: `ids`, `symbols`, `source_files`, `tags`, `tag`, `flagged_only`, and `fts_terms` (13 - 6 forwarded = 7); on connection error falls back to `this.fallback.query(opts)` (full local support); on a non-connection error (remote HTTP >=400 or bad JSON, http-provider.ts:114-126) it RETHROWS instead of falling back | Two mechanisms, not one blame: (a) `ids`, `symbols`, `source_files`, `tags`, `tag`, `flagged_only` (six fields) are dropped because `http-provider.ts:181-190` simply never reads them -- an ordinary omission, and `ids` is the load-bearing one of the six -- `kb-query.ts:93` and `:97` call `query({ids})` for L2 hydration and cross-scope fill, and `SqliteProvider.query` treats `ids` as a direct exact-id lookup bypassing FTS entirely, so an HTTP-backed L2 hydration would degrade to a parameter-less remote GET instead of fetching the requested rows. (b) `fts_terms` (the seventh) is dropped for a DIFFERENT, deliberate reason: `types.ts:113-119` declares it INTERNAL ONLY, structurally excluded from `kbQuerySchema` and the `/api/kb/query` route, with an explicit do-not-add directive -- it has a live in-process caller (`kb_session_prime`: `kb-session-prime.ts:221` passes it to `providers.global.query`, `:276` to `providers.project.query`, and `SqliteProvider.query` honors it via `orJoinFtsTerms` (`src/services/knowledge/audn.ts`)), so it IS reachable in-process, just never over the wire; forwarding it is NOT the implied remedy, unlike the other six. (c) Server-side narrowing, independent of the client: the only in-tree `/api/kb/query` handler (`kb-server.ts:146-155`) reads just `query, type, limit, l1_only` from the query string, so `include_stale` and `include_superseded` are dropped SERVER-side even though the client forwards them -- net four filters survive a live remote round trip (`query`, `type`, `limit`, `l1_only`), not six. Also: the SAME options object degrades to full support only when offline, which is backwards from what a caller would expect; and a remote 500/malformed body throws rather than degrading, the same rethrow gap as P-2 | different signature/behavior |
| P-4 | `context` | read | GET `/api/kb/context`, fallback to local on connection error (`isConnectionError`, http-provider.ts:28-39); on a non-connection error -- remote HTTP >=400 or a malformed JSON body (http-provider.ts:114-126) -- `context` (http-provider.ts:201-214) RETHROWS instead of falling back to `this.fallback.context(files)` | net-equivalent only on the connection-error path; on a remote 500 or bad JSON, `context` throws where `SqliteProvider.context` would have returned data | different signature/behavior |
| P-5 | `invalidate` | marks context-cache entries stale (real mutate) | POSTs `/api/kb/invalidate`; on connection error enqueues the op and returns `{invalidated: 0}` -- the local cache is NOT actually marked stale while offline; on a non-connection error (remote HTTP >=400 or bad JSON, http-provider.ts:114-126) it RETHROWS instead of enqueuing | offline `invalidate` is a no-op report, not a degraded-but-real local mutation, despite `capture`'s offline path at least queuing for eventual replay; and a remote 500/bad JSON throws rather than degrading, the same rethrow gap as P-2/P-3 | different signature/behavior |
| P-6 | `getLinked` | read | ALWAYS delegates to `this.fallback.getLinked(id)` -- no remote route exists at all | not a proxy method for this provider; purely local regardless of connectivity | different signature/behavior |
| P-7 | `prime` | read | POST `/api/kb/prime`, fallback to local on connection error (`isConnectionError`, http-provider.ts:28-39); on a non-connection error -- remote HTTP >=400 or a malformed JSON body (http-provider.ts:114-126) -- `prime` (http-provider.ts:257-267) RETHROWS instead of falling back to `this.fallback.prime(opts)` | net-equivalent only on the connection-error path; on a remote 500 or bad JSON, `prime` throws where `SqliteProvider.prime` would have returned data | different signature/behavior |
| P-8 | `promote` | mutate-trust, one-tier-per-call | ALWAYS delegates to `this.fallback.promote(id, reason)` -- no remote route exists at all | promotion is local-only even when the remote server is reachable; a promoted-over-HTTP entry never reaches the remote KB | different signature/behavior |
| P-9 | `sync` | read/write (remote transfer) | hardcoded `return {synced: false, reason: 'local-only provider'}` -- ignores `opts` entirely, never contacts the remote server | ironic given the class name: the one method whose name promises remote transfer is the one HttpKbProvider refuses to perform at all. Same shape as P-10/E-STATS-UNSUPPORTED: a documented `{synced: false, reason}` result returned instead of a throw, so callers get a decision-coded outcome rather than an exception | documented not-supported degradation (same pattern as E-STATS-UNSUPPORTED, section 5.1) |
| P-10 | `stats` | read, full computation | hardcoded not-supported result (already documented as E-STATS-UNSUPPORTED in section 5.1) | confirmed consistent with section 5.1; no new finding | documented not-supported degradation (E-STATS-UNSUPPORTED, section 5.1) |
| P-11 | `touch` | telemetry write | ALWAYS delegates to `this.fallback.touch(ids)`; catches and swallows any error, returning `0` | no remote telemetry route exists; comment in the source explicitly says a telemetry write must never fail a prime | different signature/behavior |
| P-12 | `relatedClaims` | read | ALWAYS delegates to `this.fallback.relatedClaims(ids, limit)`; catches and swallows any error, returning `[]` | no remote route exists; same never-fail rationale as `touch` | different signature/behavior |
| P-14 | `getLiveConfirmedState` | read, direct row lookup | ALWAYS delegates to `this.fallback.getLiveConfirmedState(ids)` (`http-provider.ts:262-264`) -- no remote route exists | same pure pass-through shape as P-6/P-8/P-11/P-12: the cold seed's liveness verdict is computed from the EMBEDDED local SQLite rows even when the remote server is reachable, so an HTTP-backed clone would judge trust against local state only | different signature/behavior |

Pattern across P-6, P-8, P-11, P-12, P-14: five of the thirteen interface methods
compared above on `HttpKbProvider` have NO remote code path whatsoever -- they are
pure pass-throughs to the embedded `fallback: SqliteProvider`, connectivity
notwithstanding. Only `capture`, `query`, `context`, `invalidate`, and `prime`
(five methods) actually attempt an HTTP request first.

**4.4.2 -- The 9 methods + 1 property reachable-but-undeclared on `MemoryProvider`
(section 4.2): none of them exist on `HttpKbProvider` at all, except `feedback`
(X-2), which it now serves.**

| # | Member | On `HttpKbProvider`? | Consequence | Verdict class |
|---|--------|----------------------|--------------|----------------|
| X-1 | `list` | absent | `kb_list` calls `providers.project.list(...)` where `providers.project` is typed `SqliteProvider` (section 4.4 preamble) -- structurally could not target an `HttpKbProvider` even if one were ever returned | missing member |
| X-2 | `feedback` | present (GitHub #761) | `HttpKbProvider.feedback` POSTs `{id, reason, role}` to `/api/kb/feedback` with the same auth and X-Repository* headers as the other routes and returns the server response; on a connection error it throws E-KB-HTTP-UNREACHABLE and queues nothing; it never writes confidence or the local fallback store. `kb_feedback` no longer goes through `requireSqliteProject` | resolved |
| X-3 | `freshnessSweep` | absent | `kb_freshness_sweep`, `kb_import` -> `SqliteProvider.freshnessSweep` only | missing member |
| X-4 | `resolveContradiction` | absent | `kb_resolve_contradiction` -> `SqliteProvider.resolveContradiction` only | missing member |
| X-5 | `reconcilePrefilter` | absent | `kb_reconcile_prefilter` -> `SqliteProvider.reconcilePrefilter` only | missing member |
| X-6 | `hasEntry` | absent | `kb_import` -> `SqliteProvider.hasEntry` only | missing member |
| X-8 | `getSourceFileBases` | absent | `kb_export` -> `SqliteProvider.getSourceFileBases` only | missing member |
| X-9 | `getDemotionState` | absent | `kb_bible_commit` -> `SqliteProvider.getDemotionState` only | missing member |
| X-10 | `applyBibleDemotion` | absent | `kb_import` -> `importBibleEntries` -> `SqliteProvider.applyBibleDemotion` only. `importBibleEntries` is typed against `SqliteProvider` directly, so an HTTP-backed project provider could not reach this path at all | missing member |
| X-11 | `applyBibleWithdrawal` | absent | `kb_import` -> `applyBibleWithdrawals` -> `SqliteProvider.applyBibleWithdrawal` only; under an http project KB `kb_import` reaches `HttpKbProvider.withdraw` (the `withdraw` route) instead | missing member |
| X-12 | `capabilitiesBody` | present (`HttpKbProvider` only) | `kb_capabilities` -> `HttpKbProvider.capabilitiesBody` over a remote KB; a SQLite project KB answers from `localKbCapabilities` with no provider call | missing member on `SqliteProvider` by design (a shared helper answers) |
| X-7 | `repoPath` | absent (property) | `kb_freshness_sweep` reads `SqliteProvider.repoPath` directly; no analogous property on `HttpKbProvider` | missing member |

None of these are "missing" in the sense of an incomplete HTTP implementation
that should be filled in -- per the 4.4 preamble, the seven tools in this table
never receive anything except a `SqliteProvider` instance in this tree, so the
gap is currently unreachable rather than a live bug. It is recorded here
because a v1 contract binding generated only from `MemoryProvider` +
`HttpKbProvider`'s declared surface would still miss these seven tools' true
provider dependency, same root cause as section 4.2's existing finding.

**4.4.3 -- Asymmetries outside the `MemoryProvider` interface itself.** These are
not covered by 4.4.1 (which only compares the 12 declared interface methods'
BEHAVIOR) or 4.4.2 (which only lists tool-reachable members absent from
`HttpKbProvider`): they are members that exist on one implementation under a
different name, or with a different signature, than the other.

| # | Member | SqliteProvider | HttpKbProvider | Divergence | Verdict class |
|---|--------|-----------------|-----------------|------------|----------------|
| X-8 | teardown | `SqliteProvider.close(): void` | `dispose(): void` (http-provider.ts:65) | different method names for the same teardown responsibility -- a generated binding cannot call teardown polymorphically across both implementations without a name-mapping shim | missing member (name mismatch) |
| X-9 | `capture` extra parameter | `SqliteProvider.capture(input: KBEntryInput, opts?: CaptureOpts): Promise<{id, audn_decision}>` | `capture(input: KBEntryInput): Promise<{id, audn_decision}>` (http-provider.ts:166) -- no second parameter | `SqliteProvider.capture` accepts an optional second `opts: CaptureOpts` argument that neither the `MemoryProvider` interface (section 4.1, P-2) nor `HttpKbProvider.capture` declares; a caller that passes `opts` through the interface type would not type-check against `HttpKbProvider` | different signature/behavior |

Neither `close`/`dispose` nor the `capture` `opts` parameter is declared on
`MemoryProvider` (section 4.1), so both are additional, implementation-specific
surface a v1 contract binding must account for on top of the interface.

**F-10 (new finding, added to the running list; numbering continues from
section 3.1's F-9):** `HttpKbProvider` is fully implemented and type-checks
against `MemoryProvider`, but is dead code in this tree -- no call site
constructs one, and `kb_setup`'s `provider: 'http'` config value is never read
back to select it. Of the 12 interface methods it does implement, 4 (`getLinked`,
`promote`, `touch`, `relatedClaims`) have no remote code path at all, and one
(`query`) drops seven of QueryOptions' 13 optional fields on the remote path
while supporting all 13 fully on its local fallback path: six by omission
(`ids`, `symbols`, `source_files`, `tags`, `tag`, `flagged_only`) plus
`fts_terms`, which is dropped deliberately as internal-only rather than as an
oversight (section 4.4.1, P-3). The server side narrows the surviving set
further still, to four. A v1 contract
binding must not assume the two `MemoryProvider` implementations are
behaviorally interchangeable merely because both compile against the same
interface. Every row of the 4.4.1 and 4.4.2 tables now carries an explicit
"Verdict class" naming one of: missing member, different signature/behavior,
consistent (no divergence), or documented not-supported degradation. `sync`
(P-9) is classified in the same "documented not-supported degradation" class
as `stats`/E-STATS-UNSUPPORTED (P-10, section 5.1): both return a designed
`{..., reason}`-shaped result on the not-supported path rather than throwing,
so a v1 contract binding should treat them with the same non-throwing,
decision-coded-outcome handling.

## 5. Error and refusal paths

Provisional names are assigned here so downstream schema and binding work has a
stable vocabulary. Grouping is by mechanism, because several of these paths do not
throw at all and a throw-site scan cannot find them.

Completeness audit (T1.0.2d): a grep of `throw new` across
`src/services/knowledge/*.ts` and `src/tools/kb-*.ts` returns 28 hits (22 in
`src/services/knowledge/` -- 20 in `sqlite-provider.ts`, 2 in
`path-validation.ts` -- plus 6 in `src/tools/kb-*.ts`), reconciled below
against section 5.2's provisional names. All 28 map onto an existing or
newly-added row; none is out-of-contract-surface. `src/tools/code-
intelligence.ts` (the `code_*` side) is swept separately in 5.5 since its two
throw sites are not part of the `kb_*` grep set above.

### 5.1 Non-throwing paths (silent transformation or decision-coded outcome)

| Provisional name | Where | Mechanism | Observable signal |
|------------------|-------|-----------|-------------------|
| `E-CLAMP` | `src/tools/kb-capture.ts:102-105` (UX copy) and `SqliteProvider.capture` (enforcement copy) | an incoming `CONFIRMED` on a non-directive type is DOWNGRADED to `INFERRED`, with a bracketed note appended to content | `confidence_clamped: true` in the `kb_capture` response, plus the content note. The flag is derived as "stored confidence differs from requested" (requested defaults to `INFERRED`; `src/tools/kb-capture.ts:127-133`), so it is not specific to this branch. NOT an error |
| `E-DIRECTIVE-QUARANTINE` | `SqliteProvider.capture` directive gate | a `user-directive` capture is forced to a PENDING PROPOSAL: confidence to `UNVERIFIED`, `flagged_for_review` set, `directive:pending` tag added, scope forced to `project` | the stored entry differs from the requested one; activation is CLI-only. On the `kb_capture` path the forced `UNVERIFIED` makes stored confidence differ from requested, so the response reports `confidence_clamped: true` -- the same flag as `E-CLAMP`, which names neither the quarantine nor the forced tag/flag/scope. NOT an error |
| `E-CONTRADICTION-FLAGGED` | `makeAudnDecision`, `src/services/knowledge/audn.ts:196-206` | symbol overlap PLUS a contradiction signal (keyword hit or opposite polarity); cross-type allowed, file overlap not required | `audn_decision: flagged` in the capture response, and a `contradiction_of` link. NOT an error |
| `E-SUPERSEDE-CONSENT-MISSING` | `makeAudnDecision` explicit-supersede branch, `src/services/knowledge/audn.ts:145-157` | a `supersedes` request takes effect ONLY if AUDN independently matches that candidate under the dedup gates (same type, symbol overlap, file overlap, target not an ACTIVE user-directive). Otherwise the request silently falls through to the ordinary paths | the named target is NOT retired and `audn_decision` is whatever the fallthrough decided. NO error is raised -- the most easily missed refusal in the surface |
| `E-DEDUP-NONE` | `makeAudnDecision`, `src/services/knowledge/audn.ts:180-183` (exact-match pre-pass) and `:231-233` (loop) | exact content equality, or a same-topic match with no contradiction signal | `audn_decision: none` -- the capture is skipped, not failed |
| `E-ACTIVE-DIRECTIVE-SUPERSEDE-GUARD` | `makeAudnDecision`, `src/services/knowledge/audn.ts:224` | an ACTIVE (CONFIRMED) user-directive candidate can never be superseded or updated by any `capture()` path; the loop skips past it | the candidate degrades to `flagged` (if a contradiction signal was present) or is skipped. NOT an error |
| `E-STATS-UNSUPPORTED` | `ProviderStats.supported === false` (HTTP provider, per design D4), `src/services/knowledge/http-provider.ts:284-287` | a provider that cannot compute stats returns a documented not-supported result rather than throwing | `{supported: false, reason}` in the `kb_stats` response |
| `E-BIBLE-READ-DEGRADED` | `src/tools/kb-stats.ts:116-122` (nested `catch` blocks) | any failure reading or comparing the canonical bible is swallowed | the response falls back to the absent/drift-zero bible shape. `kb_stats` never throws over the bible file |
| `E-RELATED-CLAIMS-DEGRADED` | `src/tools/kb-query.ts:113-118` | `relatedClaims` throws | caught; `related_claims` becomes `[]` and the query result still returns |

### 5.2 Throwing paths (refusals)

| Provisional name | Where | Trigger |
|------------------|-------|---------|
| `E-NO-BASIS` | `SqliteProvider.assertCheckableBasis`, raising `KbCaptureRejected('no_source_files')` | an entry cites zero source files. Exempt: `user-directive`, which is not a claim about code. Rationale: the freshness sweep builds its work set only from entries with a parsed basis, so a basis-less entry is structurally unfalsifiable |
| `E-BASIS-MISSING-FILES` | `SqliteProvider.assertCheckableBasis`, raising `KbCaptureRejected('missing_source_files')` | cited source files do not resolve in this worktree. NO exemption for harvest-sourced entries or for import mode |
| `E-PROVIDER-UNINITIALIZED` | `SqliteProvider.getDb` | any method called before `init()` |
| `E-ENTRY-NOT-FOUND` | `SqliteProvider.promote`, `SqliteProvider.feedback` | the id has no row |
| `E-PROMOTE-SUPERSEDED` | `SqliteProvider.promote` | the target entry is already superseded |
| `E-PROMOTE-REFUSED-DIRECTIVE` | `SqliteProvider.promote` guard block | promotion of a `user-directive` entry; activation is CLI-only |
| `E-PROMOTE-REASON-REQUIRED` | `SqliteProvider.promote` (newly named -- not previously listed) | `reason` fails `isNonTrivialPromoteReason` (absent or shorter than `MIN_PROMOTE_REASON_LENGTH`); a CONFIRMED promotion must carry a recorded evidence string |
| `E-PROMOTE-BASIS-UNRESOLVED` | `SqliteProvider.promote` (newly named -- not previously listed) | the entry has zero `source_files`, or one or more cited files no longer resolve in this worktree; an unfalsifiable/stale basis cannot earn CONFIRMED |
| `E-RESOLVE-MISSING-ENTRY` | `SqliteProvider.resolveContradiction` | either id does not exist. Writes NOTHING |
| `E-RESOLVE-ALREADY-SUPERSEDED` | `SqliteProvider.resolveContradiction` | either entry is already superseded. Writes NOTHING |
| `E-RESOLVE-NOT-A-PAIR` | `SqliteProvider.resolveContradiction` | the ids do not form a genuinely linked contradiction pair. Writes NOTHING |
| `E-RESOLVE-DIRECTIVE-PAIR` | `SqliteProvider.resolveContradiction` | the pair involves an ACTIVE user-directive; directives are never auto-resolved. Writes NOTHING |
| `E-DIRECTIVE-NOT-FOUND` | `SqliteProvider.approveDirective`, `SqliteProvider.rejectDirective` | the id has no row (CLI-only surface) |
| `E-DIRECTIVE-WRONG-TYPE` | `SqliteProvider.approveDirective`, `SqliteProvider.rejectDirective` | the entry is not a `user-directive` (CLI-only surface) |
| `E-DIRECTIVE-ALREADY-DECIDED` | `SqliteProvider.approveDirective` (already-rejected and already-active checks), `SqliteProvider.rejectDirective` (already-rejected check) | already active, or already rejected (CLI-only surface) |
| `E-PATH-TRAVERSAL` | `validateFilePaths`, `src/services/knowledge/path-validation.ts:6` (absolute path) and `:10` (parent-directory traversal) | an absolute path, or a parent-directory traversal, in a file list |
| `E-QUERY-NO-SELECTOR` | `src/tools/kb-query.ts:34` | none of `query`, `tag`, `flagged_only` was supplied |
| `E-REPO-PATH-INVALID` | `requireLocalFolder` in `src/tools/kb-export.ts` (also used by `src/tools/kb-bible-commit.ts`), `src/tools/kb-import.ts` | the calling session's folder is not a directory on this host (a remote member session). All three write into it, so all three refuse rather than writing anywhere else |
| `E-SELF-NO-WORKFOLDER` | `resolveSelfAnchor` / `validateSelfFolder`, `src/services/knowledge/kb-self.ts` | the calling session's folder (member work folder; for a FULL session the selected client root, or the server's working folder when no roots were offered) is missing, unset, or not a directory |
| `E-SELF-NOT-A-REPO` | `validateSelfFolder` / `selectFullSessionFolder`, `src/services/knowledge/kb-self.ts` | the calling session's folder is not a git repository (FULL session: the client offered roots and none is in a git repository, or offered none and the server folder is not one; roots not on this host or a failed roots/list are E-SELF-NO-WORKFOLDER) |
| `E-SELF-NO-REMOTE` | `validateSelfFolder` / `resolveSelfAnchor`, `src/services/knowledge/kb-self.ts` | the calling session's folder has no origin remote (remote member: no single known origin remote; FULL session: no offered client root has an origin remote), so it has no KB identity |
| `E-SCOPE-KEY-REMOVED` | `assertNoRemovedKbScopeKeys`, `src/services/knowledge/kb-removed-scope-keys.ts` (called from the kb_* tool wrapper in `src/services/tool-registry.ts`) | a kb_* request carries a removed pre-redesign scope key (`repo_path`, `repo`, `repo_remote_url`); refused before any KB is resolved. Writes NOTHING |
| `E-KB-OFF` | `kbOffRefusalText`, `src/services/kb-off-members.ts` (applied by the kb_* tool wrapper in `src/services/tool-registry.ts`) | a kb_* call from a non-engine member session of a member with a knowledge-bank-off dispatch running on the answering server (`execute_prompt` `kb_off`). Returned as an isError envelope. Reads and writes NOTHING |
| `E-MEMBER-VIEW-READ-ONLY` | `src/tools/kb-feedback.ts` | `kb_feedback` was called in a MEMBER session (SQLite or http KB provider); a member does not flag entries in the shared KB. Writes NOTHING |
| `E-KB-MAINTAINER-REQUIRED` | `KbMaintainerGrantError`, `src/services/knowledge/kb-maintainer-grant.ts` (raised by `src/tools/kb-import.ts`) | `kb_import` with an explicit path (other than the session's own `.fleet/kb-canonical.json`) in a MEMBER session without the kb_maintainer grant. Writes NOTHING |
| `E-BIBLE-NOT-FOUND` | `src/tools/kb-import.ts:143` | the resolved bible file does not exist (with `ref`: the named ref does not hold it) |
| `E-BIBLE-NOT-JSON` | `src/tools/kb-import.ts:150` | the bible file is not valid JSON |
| `E-BIBLE-WRONG-SHAPE` | `src/tools/kb-import.ts:168` | the bible parses but is neither an entry array nor the v2/v3 envelope |
| `E-BIBLE-MALFORMED` | `KbBibleError`, `src/services/knowledge/bible-import.ts` (also the member bible view, `src/services/knowledge/member-bible-view.ts`) | a bible file exists but is not valid JSON or not a bible shape; never treated as an empty bible |
| `E-MEMBER-VIEW-REMOTE` | `remoteFail`, `src/services/knowledge/member-bible-view.ts` | a remote member's checkout bible could not be read from its host; never falls back to the per-repo DB |
| `E-BIBLE-BASIS-NOT-GIT` | `KbHeadHashError`, `src/services/knowledge/file-hash.ts` | the folder is not inside a git work tree, so file content at HEAD cannot be read; writes nothing |

Reconciliation: the 28 `throw new` hits map onto the 19 pre-existing names plus
the 2 newly-added names above (`E-PROMOTE-REASON-REQUIRED`,
`E-PROMOTE-BASIS-UNRESOLVED`) -- two throw sites inside `SqliteProvider.promote`
found by this audit were previously unlisted, not covered by
any prior row. Every other throw site maps to an existing name; several names
cover more than one throw site (e.g. `E-ENTRY-NOT-FOUND` covers both
`promote` and `feedback`; `E-DIRECTIVE-ALREADY-DECIDED` covers three sites
across `approveDirective`/`rejectDirective`). No throw site was found to be
out-of-contract-surface.

### 5.3 Import-time entry rejection (counted, not thrown)

| Provisional name | Where | Mechanism |
|------------------|-------|-----------|
| `E-IMPORT-ENTRY-REJECTED` | `src/tools/kb-import.ts:222-234`, surfaced as `KbImportReport.rejected` | a single bible entry that fails `E-NO-BASIS` or `E-BASIS-MISSING-FILES` (via a caught `KbCaptureRejected` from `provider.capture(...)`) is counted in `rejected` and skipped; the import as a whole still succeeds. Per-entry SHAPE validation failures are a SEPARATE counter: `isValidBibleEntry` (`src/tools/kb-import.ts:98-109` -- bad/empty id, type, title, summary or confidence; non-array `symbols`/`source_files`) and the pre-existing-id check (`kb-import.ts:193-196`) are counted in `skipped`, not `rejected` -- correcting this row's prior claim that they were counted alongside the basis rejections and correcting the prior function name `isBibleEntry` (no such symbol exists; the actual name is `isValidBibleEntry`) |

### 5.4 Author/role validation

`validateAuthor` exists in BOTH `src/tools/kb-capture.ts:16-20` and
`src/tools/kb-feedback.ts:12-16` (duplicated, not shared). It never throws: an
unrecognised `role` degrades to the literal `unknown`. Provisional name
`E-ROLE-UNKNOWN-DEGRADED`.

### 5.5 `code_*` side: provider configuration refusals

The `code_*` tools route through `getProvider()` in
`src/tools/code-intelligence.ts`, which is the only throwing surface on this
side for provider configuration (the seven `handleCode*` wrappers never throw
themselves). The other `code_*` throws are (self) resolution
(`E-SELF-NO-WORKFOLDER`, `E-SELF-NOT-A-REPO`), a missing or still-building index
(`E-CODE-INDEX-NOT-READY`) and provider `none` (`E-CODE-INTEL-DISABLED`, thrown by
every `NullProvider` method); see `taxonomy.json`.

| Provisional name | Where | Trigger |
|------------------|-------|---------|
| `E-CODE-PROVIDER-UNCONFIGURED` | `getProvider`, `src/tools/code-intelligence.ts:131-135` (per-member `codeIntelProvider` override names a key absent from `PROVIDERS`) and `:151-155` (global `config.json`'s `provider` field, read from `CONFIG_PATH`, names a key absent from `PROVIDERS`; the `codebase-memory` default itself IS registered, so this site only fires when the config file names something else unregistered) | the resolved provider key has no entry in the `PROVIDERS` map (`codebase-memory`, `gitnexus`, `none`). Both sites throw the same message shape naming the bad key and pointing at `apra-fleet install` |

## 6. Downstream notes

- The tool count to propagate is **24** (17 `kb_*`, 7 `code_*`), since
  `kb_bible_commit` was added. (The original plan's 24 was unverified for its
  tree, which had 23.)
- A generated binding typed against `MemoryProvider` alone is INCOMPLETE: the six
  methods plus one property in section 4.2 are tool-reachable but undeclared.
- Response-schema generation must handle three irregularities: `kb_query`'s
  two-shape union with an absent-vs-null `related_claims`, `kb_stats`'s
  spread-plus-optionals, and the seven permissive `code_*` bodies.
- `HttpKbProvider` (section 4.4, F-10) is dead code in this tree: never
  constructed, four of its twelve interface methods have no remote path, and
  its `query` silently drops SEVEN of QueryOptions' 13 optional fields on the
  client side -- `ids`, `symbols`, `source_files`, `tags`, `tag`,
  `flagged_only` (dropped by omission; `ids` is the load-bearing one, since it
  is how `kb_query`'s L2 hydration and cross-scope fill work) plus `fts_terms`
  (dropped deliberately -- internal-only, excluded from the transport surface
  by design, reachable only in-process via `kb_session_prime`; see section
  4.4.1, P-3 for the full mechanism). The server side narrows further: the
  only in-tree `/api/kb/query` handler drops `include_stale` and
  `include_superseded` too, so only four filters (`query`, `type`, `limit`,
  `l1_only`) survive a live remote round trip. Do not model
  `HttpKbProvider` as a behaviorally-equivalent second implementation.

## Appendix A -- registration descriptions (verbatim)

Each block is the description string passed to the tool registration call in
`src/services/tool-registry.ts`, captured from the runtime registration dump so it
is byte-exact. No entry is blank.

### kb_capture

```text
Capture a learning, fact, or file summary into the knowledge bank. Confidence is capped at INFERRED: any CONFIRMED passed here is downgraded to INFERRED, and a user-directive is stored UNVERIFIED as a pending proposal until a human approves it; confidence_clamped:true whenever the stored confidence differs from the requested one (default INFERRED). CONFIRMED is minted ONLY via kb_promote. Returns {id, audn_decision, confidence_clamped}. audn_decision: add=new entry, none=duplicate skipped, update=same-topic predecessor linked (refines; both entries stay live), flagged=contradiction flagged for review. Pass supersedes:<id> to retire that entry instead (only takes effect if AUDN independently matched it). In a MEMBER session the entry is stored in the per-repo DB tagged member:<caller uuid>. A MEMBER session without the kb_maintainer grant never retires a CONFIRMED entry through supersedes (a retired entry leaves the bible at the next kb_bible_commit): the capture links to it instead (refines, both stay live) and the response adds refused, the CONFIRMED ids left live; refused is present exactly when such a session passed supersedes. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_invalidate

```text
Mark context-cache entries stale for the given file paths (pass files), or discard entries by id (pass ids): discarding sets superseded_at so the entry drops out of every read. Exactly one of files or ids. ids returns {discarded, not_found, already_discarded}. In a MEMBER session both forms act only on entries tagged member:<caller uuid>: files leaves other entries for those files untouched, and with ids any other id is reported in not_found and changes nothing. A MEMBER session without the kb_maintainer grant cannot retire a CONFIRMED entry by either form (a retired entry leaves the bible at the next kb_bible_commit): such ids are left untouched and listed in refused, which the response carries exactly for such a session. Under an http KB provider ids the server did not confirm discarding are listed in unconfirmed, and the files form in a MEMBER session is refused with E-KB-HTTP-UNSUPPORTED and nothing is changed (the KB server has no own-scope invalidate). Call after modifying files to ensure the KB reflects the current state. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_context

```text
Check freshness of files against the knowledge bank. Returns {fresh, stale, missing} -- fresh files can be skipped, stale/missing files must be re-read. With no confidence filter the default is confidence ["CONFIRMED","INFERRED"] plus exclude_disputed (a context-cache entry is verified by its content hash); UNVERIFIED only when listed explicitly. In a MEMBER session over a SQLite project KB the default read merges the member's checkout bible (CONFIRMED) with the member's own CONFIRMED/INFERRED captures (tagged member:<caller uuid>). An explicit confidence list is split the same way: CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member's own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider a MEMBER read is answered by the server for every tier, with no bible merge; member own-scope still holds (checked by fleet on the entry tags the server returns): the default read merges every CONFIRMED summary with the member's own CONFIRMED/INFERRED ones. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_session_prime

```text
Prime a session with KB context. Returns session_warm status, stale files needing re-read, top KB entries, and recommended GitNexus calls. In a MEMBER session over a SQLite project KB CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member's own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider a MEMBER prime is answered by the server for every tier; a prime naming INFERRED/UNVERIFIED keeps only entries tagged member:<caller uuid> (checked by fleet on the entry tags the server returns). When local semantic search is downloading its model or has failed, the result also carries embedding_warning, one line naming the state, the reason and the fix command (results are keyword-only meanwhile); it is absent when the model is ready or loading, when semantic search is deliberately off, and under an http KB provider. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_query

```text
Two-level knowledge bank search. L1: keyword search over title, summary, content, tags, symbols and source_files (up to 20 results). L2: full content for top 5 hits (max 800 tokens each). A MEMBER session that omits limit gets at most 6 summary rows (id, type, title, summary, confidence, source_files, symbols) and an empty l2_expanded, unless own_scope is set; an explicit limit returns that many full rows and the L2 content. Excludes stale/superseded by default. Look up by file: pass files (repo-relative paths; a directory matches the files under it) and/or symbols to get only the entries citing them -- a hard filter, ranked inside by query (newest first without one); either may be used without query. Under an http KB provider the files/symbols filter is sent only when the KB server lists it in query_filters of GET /api/kb/capabilities; otherwise kb_query fails with E-KB-HTTP-UNSUPPORTED and nothing is read. Optional tag filter (exact match) ANDs alongside other filters without touching FTS/OR-join logic, and may be used alone (no query) to list all entries carrying the tag. Pass flagged_only: true to list all contradiction-flagged entry pairs for resolution. Pass expand_related: true to also receive related_claims -- entries joined to the top hits by a refines or contradiction_of edge. Those record the KB own judgements about its contents (there is a newer framing of this; something disputes this) and cannot be reached by a text match. shares_file/shares_symbol edges are deliberately not traversed, since FTS over those same fields already surfaces them. Default false, in which case related_claims is absent and the result shape is unchanged. With no confidence filter the default is confidence ["CONFIRMED"] plus exclude_disputed: true, so only CONFIRMED entries outside any unresolved contradiction are returned (related_claims included). Pass an explicit confidence list (e.g. ["CONFIRMED","INFERRED","UNVERIFIED"]) to opt into other tiers; exclude_disputed then defaults off unless set true. flagged_only is exempt. In a MEMBER session over a SQLite project KB CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member's own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider every MEMBER read, CONFIRMED included, is answered by the server; a read naming INFERRED/UNVERIFIED keeps only entries tagged member:<caller uuid> (checked by fleet on the entry tags the server returns). A MEMBER flagged_only read is the exception: over SQLite it is answered from the member checkout bible plus the global KB; under an http KB provider it is refused with E-KB-HTTP-UNSUPPORTED (the bible is not used there, and the server's flagged listing carries no owner tag). Under an http KB provider a server that cannot be reached, or that answers the read with a 5xx or 429, fails with E-KB-HTTP-UNREACHABLE (retryable); no read is answered from the checkout bible or a local store. own_scope: true returns only the own half of that read -- the member's own captures (tagged member:<caller uuid>) at every requested tier, CONFIRMED included, from the per-repo KB (the KB server under an http provider), with no bible rows -- which is how a member reads back a CONFIRMED row it promoted itself (every checkout-bible row is untagged); ignored when flagged_only is set. Under an http KB provider a MEMBER own_scope read is refused with E-KB-HTTP-UNSUPPORTED when the KB server does not list the demote route in GET /api/kb/capabilities (own_scope exists to find what may be demoted). own_scope changes only WHICH store answers: to span everything kb_demote accepts, pass own_scope: true with confidence: ["CONFIRMED"] and include_stale: true, then drop the superseded rows that widening also returns. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_list

```text
List KB entries by confidence/type/module/symbol/tag -- audit the KB. With no confidence filter, returns only CONFIRMED, undisputed entries; pass an explicit confidence list (e.g. ["INFERRED","UNVERIFIED"]; a single tier string such as "INFERRED" is accepted as a one-element list) to see other tiers without touching FTS ranking or use_count telemetry. Excludes superseded/stale entries. Returns {results, total} with each entry as {id, type, confidence, title, summary, symbols, source_files}. In a MEMBER session CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member's own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). A mixed request lists the bible entries first (id order), then the member's own captures not already in the bible half (id order), and limit applies after that merge, so a limited mixed result begins with the limited CONFIRMED-only result. Under an http KB provider every MEMBER list, CONFIRMED included, is answered by the server's list route, never the checkout bible; a server that does not list that route fails with E-KB-HTTP-UNSUPPORTED. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_harvest

```text
Scan a session transcript for learnings and capture them into the KB. Returns {entries_captured, entries_updated, entries_skipped}. Extracted entries are UNVERIFIED and author=harvest, source=harvest. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_promote

```text
Upgrade KB entry confidence: UNVERIFIED -> INFERRED -> CONFIRMED. Appends promotion note to content as evidence trail. Returns {id, previous_confidence, new_confidence, basis_stamped?, rebased?, previous_basis_files_changed?, unstamped_files?, basis_stamp_unsupported?}. In a git work tree every promote stamps the entry's source-file basis from the cited files at the HEAD commit (git blob ids -- the same rule kb_bible_commit admits against), reported as basis_stamped with previous_basis_files_changed listing the stamped files whose stored basis was missing or different. A cited file with no blob at HEAD (absent_at_head) or whose work-tree content differs from HEAD (uncommitted_edit) is not stamped: it keeps its previous basis hash and is listed in unstamped_files, so an entry captured against uncommitted work is admitted by kb_bible_commit once that content is committed. Promoting an already-CONFIRMED entry keeps its confidence and is an explicit re-verification: when its basis has drifted from HEAD it is re-stamped (rebased: true, a re-verification note is appended), otherwise nothing changes (rebased: false). Outside a git work tree the basis is left as is (basis_stamped: false). In a MEMBER session over a SQLite project KB only entries tagged member:<caller uuid> can be promoted; any other id returns not-found and changes nothing. Under an http project KB the promote is sent by id with no lookup first: the KB server refuses an unknown, superseded or out-of-scope id itself (a 404 is reported as Entry not found: <id> followed by the server's answer, any other refusal with its HTTP status and the server's title/code/detail), and fleet does not check the member tag; a server reply that carries no basis_stamped means the basis was not re-based, which the result states in basis_stamp_unsupported (an E-KB-HTTP-UNSUPPORTED message). Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_demote

```text
Lower a CONFIRMED KB entry back to INFERRED: { id, reason, evidence_files }. Returns {id, previous_confidence, new_confidence}. Appends a "[Demoted: <reason> | evidence: <files> -- <author>]" note to content as the audit trail; promoted_at and source are left untouched, and a stale entry may be demoted. WHEN TO USE WHICH: the entry is still broadly right but you are LESS CERTAIN than CONFIRMED claims (it did not hold in a case you checked, its evidence turned out thinner than the promotion note implies) -> kb_demote. The entry is PROVEN WRONG in practice -> kb_feedback (flags it stale for human review, never touches confidence). Two entries make opposing claims and you know which wins -> kb_resolve_contradiction. You are discarding an unconfirmed capture outright -> kb_invalidate {ids}. REFUSALS, all checked before any write, nothing changes: a non-CONFIRMED entry is refused with E-DEMOTE-NOT-CONFIRMED (never a silent no-op); a superseded entry E-DEMOTE-SUPERSEDED; a user-directive E-DEMOTE-REFUSED-DIRECTIVE (directive state is human-terminal in both directions); a reason under 20 characters after collapsing newlines and trimming E-DEMOTE-REASON-REQUIRED; an evidence path that does not resolve, is not a file, or traverses out of the repo E-DEMOTE-EVIDENCE-UNRESOLVED. evidence_files is required (at least one): an absent or empty list is an input-validation error, raised before the tool runs. In a MEMBER session only entries tagged member:<caller uuid> can be demoted; any other id returns not-found and changes nothing. Under an http KB provider the demote is sent to the KB server by id (the server enforces which ids the caller may demote) only when GET /api/kb/capabilities lists the optional demote route; otherwise it fails with E-KB-HTTP-UNSUPPORTED naming the route and nothing is changed. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_freshness_sweep

```text
Bounded full-KB bidirectional freshness sweep: re-hash every entry that has a stored per-file basis against the CURRENT worktree, mark mismatches stale, and revive stale entries whose full basis matches again (superseded, feedback-downvoted, and invalidated entries stay retired). This is the branch-switch revival surface kb_session_prime cannot be (prime excludes stale entries). Returns {checked, staled, unstaled}. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_import

```text
Import a merged bible (.fleet/kb-canonical.json) into the warm local KB -- the post-merge write path (the prime-time cold-seed is output-only). Reads the repo-resolved bible, or an explicit --path file. Each entry routes through the AUDN choke point (duplicate -> skipped, refinement -> linked, contradiction -> flagged); non-directive entries KEEP their bible confidence (the bible is a git-reviewed, human-merged artifact), stamped source="import"; type="user-directive" entries are FORCED to pending proposals (never active -- a bible cannot smuggle an active directive). Idempotent (re-import of the same bible adds nothing). Runs a freshness sweep after import so entries whose basis does not match this worktree are staled. Accepts every bible shape: a legacy bare JSON array and the v2/v3 {version, provenance:{branch} (older bibles also carry commit and entry_count, ignored), entries} envelope. A v3 entry's source_file_hashes (repo-relative path -> hash, covering every cited file) is stored as its basis exactly -- local files are never re-hashed for it; an entry without a valid carried map (any v1/v2 entry) gets a LOCAL freshness-only basis hashed from this worktree, so it still goes stale when a cited file changes; that local basis is never exported and never admits the entry to kb_export or kb_bible_commit, so neither re-publishes it until it is recaptured. Entries with no source_files, or citing files absent from this worktree, are REJECTED (an entry with no checkable basis can never be staled, so nothing could falsify it) -- re-importing a legacy bible deliberately drops those. Returns {imported, skipped, linked, flagged, rejected, demoted, sweep:{checked, staled, unstaled}, withdrawals:{sent, withdrawn, repromoted, already, not_found, unsupported, deferred}}. WITHDRAWALS: a bible tombstone with reason "withdrawn" lowers a local CONFIRMED row to INFERRED (never creating one; a row promoted after the tombstone stays CONFIRMED and is reported repromoted, one already below CONFIRMED is reported already) ONLY when the bible is the merged base bible: read with ref = refs/remotes/<remote>/<base> (<remote> any remote configured in the clone, such as origin), where <base> is the base_branch the caller gives (without it, the default branch refs/remotes/<remote>/HEAD names) and equals provenance.branch of that bible, which is never trusted alone; from the work tree, HEAD or any other ref nothing is lowered and the ids are listed in withdrawals.deferred (withdrawals.warning says why, naming the expected ref, when the ref belongs to no configured remote or the base branch could not be established). Under an http project KB no entry is imported: every count is 0 and the result carries bible_skipped: true with a reason (the KB server is the source of truth); read at that base ref (not from a MEMBER session without the kb_maintainer grant), the withdrawn tombstones are replayed in one POST /api/kb/withdraw and each outcome is reported, with bible_source naming the ref; a ref that holds no bible (an http repo has none until its first withdrawal merges) answers that same all-zero bible_skipped report with bible_source, not E-BIBLE-NOT-FOUND; a server that does not serve the withdraw route gets nothing, the ids are listed in withdrawals.unsupported and withdrawals.warning carries the E-KB-HTTP-UNSUPPORTED message naming the route. Pass skip_sweep: true to skip the post-import freshness sweep -- the sweep re-judges EVERY entry against the given worktree, which is right for a deliberate audit but wrong for a routine warm-the-KB import (it mass-stales entries merely because unrelated files moved on, which in turn empties the promotion candidates kb_list returns). `path` names only the bible file to read, never which KB is written. TRUST BOUNDARY: importing the repo-resolved bible as committed is the git-reviewed trusted channel; an explicit --path bible is caller-asserted trust, equivalent in power to kb_promote, so a MEMBER session without the kb_maintainer grant is refused an explicit path (other than its own .fleet/kb-canonical.json) with E-KB-MAINTAINER-REQUIRED and nothing is imported; without path (or naming its own bible) it imports the COMMITTED .fleet/kb-canonical.json at HEAD, never the member-writable work-tree file, and the response adds bible_source:"HEAD" and worktree_ignored (true when uncommitted work-tree content was not imported); with no committed copy, or when that committed bible was never written or imported by the maintainer side, it fails with E-KB-MAINTAINER-REQUIRED and nothing is imported. Pass ref (a plain git ref name, e.g. refs/remotes/origin/main) to read the bible as committed at that ref instead of the file on disk, in any session: the bytes are verified against the git blob id in-process, bible_source reports the ref, a ref without the bible fails with E-BIBLE-NOT-FOUND, and a kb_maintainer or FULL session records that verified blob as trusted (the engine seeds trust this way from the base branch, never from a work tree). Without ref, a kb_maintainer or FULL session records the file it imports as trusted only when its bytes are the .fleet/kb-canonical.json committed at HEAD (it records that HEAD blob); a work-tree or explicit-path file that differs from HEAD is imported at bible confidence but never trusted. Directives are quarantined either way; activation stays CLI-only. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_resolve_contradiction

```text
Resolve a KB contradiction pair: {winnerId, loserId, evidence}. The SINGLE write path for reconcile resolutions (used by kb_reconcile_prefilter and the reconciler agent alike). Winner ends confidence=CONFIRMED with the evidence note appended and both flag fields cleared (flagged_for_review + contradiction_of); stale is cleared ONLY if the D2 un-stale predicate holds on the post-flag-clear row (so a downvoted or invalidated winner still stays retired -- it wins the contradiction, not its reputation). Loser ends superseded_at=now + stale=1 + flag cleared, never deleted. REFUSES (throws, writes nothing) when either id is missing, either entry is already superseded, the ids do not form a genuinely linked contradiction pair, or the pair involves an ACTIVE user-directive. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_reconcile_prefilter

```text
Mechanical hash-basis prefilter over all flagged contradiction pairs (including stale members -- see flaggedPairs liveness contract). Re-hashes both sides of each pair against the CURRENT worktree: exactly one side fully matching wins mechanically via kb_resolve_contradiction (evidence "hash-basis match on merged worktree"); both match, both mismatch, or an empty/missing basis on either side leaves the pair for the reconciler agent. Pairs involving an ACTIVE user-directive are never touched. Returns {pairs, resolved, left_for_agent, skipped_directive}. Run after kb_import + kb_freshness_sweep, before dispatching the reconciler agent. It mints CONFIRMED, so a MEMBER session is served it only with the kb_maintainer grant (like kb_resolve_contradiction). Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_setup

```text
Set up KB: install git post-commit hook and the knowledge bible merge driver (local git merges of .fleet/kb-canonical.json resolve by entry id, tombstone-aware), write provider config, store remote credentials encrypted. Run once per repo. Also sets the install-wide KB tool profile (tool_profile: full, developer or custom) that decides which kb_* tools interactive non-member sessions list; member sessions are unaffected and a change takes effect on reconnect. Also sets the embedding model for KB semantic search (embedding_model: none, a built-in model name or a custom-model object); semantic search is on by default with the default built-in model, a change takes effect on the running server at once, and it applies to the local sqlite KB only. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_export

```text
Export CONFIRMED, non-superseded, non-stale KB entries to a canonical bible file (stable field set, deterministic id order, ASCII-safe). scope="project" (default): reads the project KB and ADDITIVELY merges into <repo>/.fleet/kb-canonical.json. Only entries whose cited source_files each have a recorded per-file hash that matches the file at the repo's HEAD commit qualify (an empty or missing basis, or a cited file absent at HEAD, excludes the entry; uncommitted edits never change the verdict; a folder that is not a git work tree is refused, never hashed from disk). Entries already in the bible are never removed or rewritten (the existing bible entry wins on an id clash); only qualifying new ids are added, and when none qualify the file is left untouched and nothing is committed. exported is the entry count of the resulting bible. scope="global" is unchanged: it exports the full GLOBAL set with no basis filter. scope="global": reads the GLOBAL KB, writes <repo>/.fleet/kb-canonical-global.json (in practice the apra-fleet platform repo, committed there so the installer can distribute it to every project on the machine -- D8/F9). Run after kb_promote so the canonical set stays current. F6a: the tool itself auto-commits the bible file (pathspec-only, identity pm-kb) when the repo is a git repo and the content changed -- this is code, not agent discretion, so no manual git step is needed, and this applies to the global file too. Non-fatal on any git failure; push is not automatic. Writes the v3 format: {version:3, provenance:{branch}, entries:[...]} plus, when the bible carries any, an optional top-level demotions:[{id, at, reason}] of tombstones; each project entry it adds carries source_file_hashes, its stored per-file hash basis (repo-relative path -> hash; never re-hashed at write time). Refuses (throws, file untouched) to write a bible holding a duplicate id. scope="project" HONOURS those tombstones: a tombstoned id is NOT re-added, unless the local row was promoted AFTER the tombstone at -- judged on when it was promoted, as its bible recorded it, never on the local import time (the same rule kb_import applies), in which case the entry is re-added and its tombstone cleared in the same write. provenance.branch is the target base branch (the branch the entries merge into); the base commit the entries were verified against is recorded as a Verified-Against trailer on the auto-commit, never in the file, so two branches that each add entries merge without a text conflict: pass baseBranch and baseCommit to state them explicitly; when omitted they default to the export folder HEAD branch and commit. An export whose entry set is unchanged rewrites nothing. Auto-commit defaults to ON (USER DIRECTIVE 2026-08-11 -- an export left uncommitted is knowledge nobody else ever sees): set FLEET_DIR/knowledge/config.json { bible: { autoCommit: false } } to opt out. A malformed config disables it. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_stats

```text
Read-only KB health aggregation: totals by confidence/type, stale/flagged/superseded counts, retrieval hit_rate (agent-session reads only: an engine read never bumps use_count), promote_ratio, canonical-bible presence/drift, and optional per-symbol coverage. Never bumps use_count/last_accessed (kb_list pattern). Bible drift counts only CONFIRMED entries that pass the project-bible export basis predicate; the rest are reported under bible.not_exportable, and bible.hash_drifted counts committed bible entries whose carried hashes no longer match HEAD. Bible drift is visibility for the machine that owns the KB -- CI cannot see the local kb.sqlite, so there is no CI gate on it. In a MEMBER session over a SQLite project KB the counts describe the member's checkout bible; under an http KB provider stats are reported as unsupported (the bible is not used). Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_feedback

```text
Downvote a KB entry that proved wrong in practice: { id, reason, role? }. Marks the entry stale=1 + flagged_for_review=1 and appends an ASCII feedback note "[feedback <ISO>] <validated-role>: <reason>" (CONTENT_CAP respected). NEVER deletes and NEVER touches confidence -- a downvoted CONFIRMED entry stays CONFIRMED-but-stale-flagged; the human resolves it in kb-review, this tool only flags it for that review. Exception: an ACTIVE user-directive is flagged for review but NOT staled (directives outrank agent experience -- the human decides); a pending directive proposal stales normally. Not available in a MEMBER session, under a SQLite or an http KB provider: it returns E-MEMBER-VIEW-READ-ONLY and changes nothing. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_bible_commit

```text
Commit one round of confirmed entries to the bible: { ids, baseBranch, baseCommit, demoted_ids?, withdrawals?, restore_ids? }. Merges exactly the given ids from this repository's KB into <repo>/.fleet/kb-canonical.json at ENTRY level -- only the given ids are added or replaced; every entry already in the file is kept unless this KB holds it as superseded or invalidated, and an entry in the file but not in the KB (or CONFIRMED and current, or merely stale) is never dropped -- in kb_export's stable serialization (v3 envelope, id order, ASCII-safe; each merged entry carries its stored source_file_hashes basis). provenance.branch is baseBranch (the sprint's target base branch), never the working folder HEAD; baseCommit (the base commit the entries were verified against) is recorded as a Verified-Against trailer on the local commit, never in the file, and the file carries no entry count, so two branches that each add entries merge without a text conflict. Then makes a local commit scoped to that one path (identity pm-kb). It NEVER pushes. Re-running with the same ids after resetting to a newer HEAD re-merges at entry level, so a rejected push can be retried with no manual merge. Ids that are unknown, stale, superseded, or not CONFIRMED are SKIPPED (never an error) and reported in skipped with reason not_confirmed_or_unknown. A CONFIRMED id is admitted only if it passes the same basis rule kb_export (scope=project) applies: every cited source file has a recorded per-file hash that matches that file's content at the repo's HEAD commit (an empty or missing basis, a cited file with no basis key, a file absent or changed at HEAD, or a path that is not repo-relative excludes it; uncommitted edits never change the verdict; a folder that is not a git work tree is refused, never hashed from disk); such an id is SKIPPED with reason basis_mismatch, logged, and any entry already in the bible for it is left unchanged; that skip carries changed_files: [{path, reason}] naming each cited or basis file that changed at HEAD (changed), has no blob at HEAD (absent) or has no stored hash (no_basis) -- a re-verification through kb_promote re-stamps the basis at HEAD. A CONFIRMED id that cites no source file has no checkable basis and is SKIPPED with its own reason no_source_files (never basis_mismatch), also leaving any existing bible entry unchanged. demoted_ids (optional) records DEMOTIONS EXPLICITLY: each id must name a local entry that carries a demoted_at and is now below CONFIRMED (i.e. kb_demote ran on it); any other id -- unknown, never demoted, or since re-promoted to CONFIRMED -- is SKIPPED with reason not_demoted_or_unknown and nothing changes for it. An admitted id is REMOVED from entries and upserted into the bible's OPTIONAL top-level demotions array as a tombstone {id, at, reason} carrying the LOCAL row's demoted_at as at and reason "demoted" (and does the same, every call, for each bible entry this KB holds as demoted, unless that entry was promoted after the local demotion), so another clone applies the demotion explicitly instead of inferring it from an absence (a clone legitimately holds CONFIRMED entries that were never exported). A demoted tombstone is written only for an id the bible at baseCommit carries (as an entry or a tombstone): a locally demoted entry this branch added (absent from the base) is removed from entries with no tombstone, any other demoted_ids id is SKIPPED with reason not_in_base_bible, and when baseCommit does not resolve or its bible is unreadable no new demoted tombstone is written (such demoted_ids ids are skipped not_in_base_bible, and the result carries base_bible_error naming the read failure) while tombstones already in the file are kept. Tombstones already in the file are PRESERVED by a later commit carrying unrelated ids, and re-committing a demoted-tombstoned id through ids after a re-promotion restores its entry and CLEARS its tombstone. A WITHDRAWN tombstone in the current file (branch-added or merged from the base) is never cleared by ids: such an id is SKIPPED with reason withdrawn_tombstone and its tombstone kept, unless restore_ids undoes that (branch-added) tombstone in the same call. A withdrawn tombstone also outranks a demotion: a demoted_ids id the current file carries a withdrawn tombstone for is SKIPPED with reason withdrawn_tombstone, the every-call demotion rule passes over it, and a demoted tombstone never replaces a withdrawn one (so a later ids re-promotion cannot clear the withdrawal). A demoted tombstone in the current file blocks an ids merge unless the id's local trust time is strictly after the tombstone at (a real re-promotion, which clears the tombstone); otherwise the id is SKIPPED with reason demoted_tombstone and the tombstone kept. An id found in both entries and demotions on any call loses its entry (the tombstone wins) and is reported in removed with reason tombstoned. The result entry_count counts entries only -- a tombstone is not an entry. At every call (also with no ids) each bible entry this KB holds as superseded or invalidated is REMOVED and reported in removed as {id, reason} (reason superseded or invalidated); the commit message lists each removal. kb_export never removes entries. Also at every call, each bible entry with no source_file_hashes (carried over from a v1/v2 bible) that this KB holds under the same id, citing the same source files, with a stored basis that passes the same basis rule at HEAD gains that stored basis as its source_file_hashes (only that field changes; an entry that does not qualify is kept unchanged, never dropped); backfilled reports how many, and the commit message names the count. Nothing merged, nothing removed, nothing demotable and nothing backfilled, or an unchanged entry and tombstone set: no write and no commit. The existing bible is the one COMMITTED at HEAD (a hash-verified git blob; none committed reads as an empty bible), never the work-tree file: a work-tree .fleet/kb-canonical.json that differs from HEAD is ignored (logged) and overwritten when the call writes, so a hand edit never reaches the commit; outside a git work tree the file on disk is used. Refuses (throws, file untouched) when that existing bible is unreadable or holds a duplicate id, or when the local commit fails. A FULL or kb_maintainer session records as trusted (for a member kb_import) only the bible blob it committed, and only when HEAD holds exactly the bytes written; no commit, no new trusted blob. withdrawals (optional, [{id, note, evidence_files}]) records WITHDRAWALS carried by this branch: an id the bible holds as an entry, or this KB holds CONFIRMED (not superseded, not a user-directive), is REMOVED from entries and recorded as a tombstone {id, at: now, reason: "withdrawn", note, evidence_files}; the local entry is NOT changed -- other clones apply it only on a kb_import of the merged base bible. Any other id, or one also merged or demoted in the same call, is SKIPPED with reason not_withdrawable. restore_ids (optional) undoes tombstones this branch added: one is removed only when the bible at baseCommit carries none for the id, and the base bible's entry for it is re-added byte-identical. Under an http KB provider entry merging is skipped with bible_skipped:true and a reason, never an error (the KB is not read); with no withdrawals and no restore_ids nothing is written or committed, with them only the tombstones are written (a tombstone-only bible is created when absent) and committed. Returns {path, merged, demoted, withdrawn, restored, skipped, removed, entry_count, backfilled, committed, base_bible_error?}; base_bible_error is present only when a rule needed the bible at baseCommit (a demotion gate or a restore) and it could not be read (baseCommit does not resolve, or its bible does not parse) -- the call still fails closed. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### kb_capabilities

```text
Read-only: what the calling session's project KB serves, in the shape of the KB server's GET /api/kb/capabilities body {contract, routes, branch_aware, query_filters?, semantic?}. Under an http KB provider it returns the server's body as-is (route names this fleet server does not call and extra fields included), except that a malformed query_filters (not an array of strings) or semantic (not a boolean) is dropped and treated as absent (a server without semantic answers kb_query keyword-only); a server without the capabilities route (404/501) yields the default set (every route except demote and withdraw, branch_aware false, no query_filters, semantic false); a partially-typed body fails with E-KB-HTTP-UNSUPPORTED, a 5xx/429 with E-KB-HTTP-UNREACHABLE. Under a SQLite KB it returns the local implementation: contract v1, every route (demote and withdraw included), branch_aware false, query_filters files and symbols, semantic true while embedding is on in this fleet server and false when it is off (APRA_FLEET_KB_EMBED=off or embedding.model none), the same value the fleet kb-server answers (whether the model is ready is reported by fleet_status). Both answers also carry fleet_build {version, bible_rules}: the answering fleet server's own version and the integer revision of the bible format / kb_bible_commit rules it implements (a sprint engine refuses to run kb_bible_commit on a member reporting a lower or no revision). Never mutates anything and never bumps use_count. Scope: always the calling session's own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level, or the fleet server's working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).
```

### code_graph

```text
Trace the call graph for a symbol. Returns callers and callees across the codebase. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_impact

```text
Find what is affected by changes to a symbol. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_query

```text
Search the codebase for symbols, patterns, or concepts using natural language or code patterns. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_context

```text
Get callers, callees, and execution flows for a symbol. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_map

```text
Get the architectural map of a repository: module communities with their key symbols and files, ranked by size. Prefer this over directory listings or file reads when orienting in an unfamiliar codebase -- the answer is pre-indexed. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_flow

```text
Find process flows (entry -> steps -> exit) matching a name or endpoints. Prefer this over manually tracing call chains across files -- the flows are pre-indexed. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_tests

```text
Find the test files and test functions that exercise a symbol (transitive callers, depth 2). Use this to run targeted tests for the code you changed instead of the full suite. Prefer this over Grep for test discovery -- the call graph is pre-indexed. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_reindex

```text
Rebuild the code index of the calling session's own repo (runs gitnexus analyze detached; its output is captured to <data>/code-index/<slug>/analyze.log). Returns after the first tick -- outcome "started" (lock held, process alive, output seen), "up-to-date", "starting" (running, no tick yet), "already-running", or "not-started" with a typed reason (npx-not-found, gitnexus-not-found, analyze-failed, spawn-failed, remote-member, gitnexus-too-old, provider-not-supported); every result also carries injectedBlockFiles (agent docs still holding a gitnexus block from an earlier plain analyze run; never edited). Only the gitnexus provider is supported: provider none fails with E-CODE-INTEL-DISABLED, any other provider (e.g. codebase-memory, which manages its own index) gets not-started with reason provider-not-supported naming the provider. Poll code_status for completion. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

### code_status

```text
Report the code index state of the calling session's own repo: the last analyze run (phase, result indexed|up-to-date|incomplete|failed, last log line, log path), live readiness (ready|building|interrupted|inconsistent|missing; building = an analyze is live, including one rewriting an existing index, which is never served meanwhile; interrupted = marked incomplete with no analyze running; inconsistent = the gitnexus registry or the fleet record of its last build names a different commit than meta.json, with the reason in inconsistency), the indexed commit, autoReindexPaused (a failed automatic run that paused automatic rebuilds until code_reindex), and injectedBlockFiles / injectedBlockWarning (agent docs still holding a gitnexus block from an earlier plain analyze run). Only the gitnexus provider is supported: provider none fails with E-CODE-INTEL-DISABLED, any other provider gets {outcome: "not-started", reason: "provider-not-supported", provider, indexedCommit: null} instead of gitnexus readiness. Scope: always the calling session's own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository's top level -- the same repository its kb_* tools use -- or the fleet server's working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error's text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).
```

