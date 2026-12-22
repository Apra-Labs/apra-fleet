import type { CitedFilter } from './cited-filter.js';

// D6 (T3.1): 'user-directive' is the highest-trust entry type -- a standing
// instruction/correction the user gave during a sprint. It is captured at
// confidence='CONFIRMED' (the SOLE exemption from the D1 clamp, stamped by the
// kb-capture tool layer), is NEVER auto-decayed, and can only be superseded by
// another user-directive. Retrieval needs NO special ranking code: because it
// stores confidence='CONFIRMED', every existing confidence-aware ranking path
// treats it as CONFIRMED-equivalent automatically (D6 semantic 4).
export type ContentType = 'context-cache' | 'learning' | 'knowledge' | 'runbook' | 'user-directive';

export type Confidence = 'CONFIRMED' | 'INFERRED' | 'UNVERIFIED';

// D5 (T2.3): canonical provenance enums. These are stamped ONLY by the tool
// layer (kb-capture / kb-promote handlers) -- callers cannot pass a free
// string into either field via the tool schemas (the zod schemas were
// tightened accordingly). 'harvest' is ADDED to Author beyond D5's literal
// list per the revised D7: harvest-sourced entries need a distinct author
// from real KB-Agent captures (feedback.md LOW finding 6). This deviation
// from D5's literal enum is recorded in progress.json notes for T2.3.
export type Author = 'doer' | 'reviewer' | 'planner' | 'plan-reviewer' | 'kb-agent' | 'kb-reconciler' | 'harvest' | 'pm' | 'user';
// T2.1 (F4, D3): 'import' is ADDED for the kb_import trusted-channel write path
// -- entries absorbed from a git-reviewed, human-merged .fleet/kb-canonical.json
// bible are stamped source='import' so provenance shows the channel. It is
// STAMPED ONLY when the internal import mode is engaged (SqliteProvider.capture's
// second, non-deserializable parameter); a caller-supplied 'import' (or
// 'promotion') arriving via a deserialized route body is normalized away
// (MEDIUM-4). See SqliteProvider.capture.
export type CaptureSource = 'session' | 'review' | 'harvest' | 'promotion' | 'import' | 'user-directive' | 'unknown';

export type AudnDecision = 'add' | 'update' | 'flagged' | 'none';

/**
 * Thrown by SqliteProvider.capture() when an entry has no checkable basis.
 *
 * Distinct from a generic Error so batch writers (kb_harvest, kb_import) can
 * isolate a rejected entry, count it, and continue, while an unexpected failure
 * still propagates. `reason` is machine-readable; the message names the files.
 */
export type CaptureRejectionReason = 'no_source_files' | 'missing_source_files';

export class KbCaptureRejected extends Error {
  constructor(readonly reason: CaptureRejectionReason, message: string) {
    super(message);
    this.name = 'KbCaptureRejected';
  }
}

export interface CodeIntelCall {
  tool: string;
  args: Record<string, string>;
}

export interface KBEntry {
  id: string;
  type: ContentType;
  title: string;
  summary: string;
  content: string;
  source_files: string[];
  symbols: string[];
  module?: string;
  tags: string[];
  content_hash: string;
  content_hash_type: 'git' | 'sha256';
  stale: boolean;
  flagged_for_review: boolean;
  contradiction_of?: string;
  // Opt-in supersede. When a capture names the entry it replaces AND AUDN
  // independently matches that same entry as a same-topic candidate, the named
  // entry is retired. symbol+file overlap alone is NOT consent to destroy --
  // that inference silently retired 25% of real agent captures' predecessors.
  // The curation layer (skills/pm/kb-review.md Step 4) sets this deliberately;
  // ordinary doer/reviewer captures never do.
  supersedes?: string;
  // Tolerant reads (D5, no migration): existing rows carry legacy free-string
  // author values and legacy source values ('doer', 'reviewer',
  // 'user_interrupt', 'kb_agent_harvest'). New WRITES from the tool layer are
  // enum-only (Author | 'unknown' for author, CaptureSource for source), but
  // the read-side type stays loose so rowToEntry never lies about historical
  // data that is intentionally NOT migrated.
  author: string;
  source: CaptureSource | string;
  confidence: Confidence;
  scope?: 'project' | 'global';
  created_at: string;
  superseded_at?: string;
  promoted_at?: string;
  // kb_demote. demoted_at is the ISO time trust was last withdrawn;
  // demoted_basis_hashes is source_file -> sha256 of that file AS IT WAS ON
  // DISK AT DEMOTE TIME -- NOT a copy of the capture-time source_file_hashes.
  // Both are read-only on this interface (only demote() writes them), and both
  // survive a later re-promotion so the demotion stays auditable.
  demoted_at?: string;
  demoted_basis_hashes?: Record<string, string>;
  use_count: number;
  last_accessed?: string;
}

export type KBEntryInput = Omit<KBEntry, 'id' | 'stale' | 'created_at' | 'superseded_at' | 'use_count' | 'last_accessed'>;

// T2.1 (F4, D3, R4): internal-only options for SqliteProvider.capture(). This is
// a SECOND parameter of capture() -- deliberately NOT a field of KBEntryInput --
// so it is structurally unreachable from every deserialized route: the HTTP
// /api/kb/capture route does capture(JSON.parse(body)) with exactly one argument
// and the kb_capture MCP handler builds the input from zod-parsed fields and
// calls capture({...}) with one argument. Only in-process callers (kb_import)
// can set it. importMode grants the SOLE clamp exemption (bible confidence is
// preserved for non-directive types) and suppresses provenance normalization so
// source='import' survives; preferredId lets kb_import preserve a bible entry's
// id (exact re-import idempotency). Under importMode it is kept on EVERY AUDN
// path -- added, linked and flagged rows are stored under it, and a
// deduplicated entry records a bible_id_aliases row to the local row that
// absorbed it -- so a later tombstone for the bible id reaches this clone.
export interface CaptureOpts {
  importMode?: boolean;
  preferredId?: string;
  // Member bible view only (member-bible-view.ts): load the entry VERBATIM --
  // skip AUDN dedupe/update/contradiction entirely, so an already-reviewed
  // bible is reproduced as-is (every entry under its bible id, its bible
  // confidence, never flagged/disputed by a sibling entry). Honoured only
  // together with importMode and preferredId; the directive gate and the basis
  // check still run. Never use it for a live per-repo DB: there AUDN is the
  // point.
  verbatim?: boolean;
  // Bible format v3 (kb_import / member bible view only): the per-file hash
  // basis the bible CARRIES for this entry. Honoured only together with
  // importMode. When set (even to null), capture() stores exactly this map as
  // the entry's basis and does NOT hash local files: a basis must never be
  // laundered from the importing clone's tree. null (a v1/v2 entry, or an
  // invalid carried map) hashes this clone's files into a LOCAL freshness-only
  // basis (local_basis_only): staleness checks use it, but the bible predicate,
  // export and the reconcile prefilter read it as no basis, so the entry is not
  // re-exported until it is recaptured. Left undefined, capture()
  // computes the basis from local files as for every normal capture.
  carriedBasis?: Record<string, string> | null;
  // kb_import / member bible view only, honoured only together with importMode:
  // the bible entry's updated_at, i.e. when the exporting clone promoted it.
  // Stored (bible_updated_at) on the 'add' path so a later tombstone is judged
  // against when the entry was promoted, never against the local import time.
  carriedUpdatedAt?: string;
  // A member session without the kb_maintainer grant (kb_capture sets it):
  // an explicit `supersedes` whose matched target is CONFIRMED does NOT retire
  // it -- the capture takes the implicit path instead (new entry linked
  // 'refines', both live) and the target id comes back in `refused`.
  keepConfirmed?: boolean;
}

/** SqliteProvider.capture() result. */
export interface CaptureResult {
  id: string;
  audn_decision: AudnDecision;
  /** CONFIRMED supersede targets left live (keepConfirmed); present only when non-empty. */
  refused?: string[];
}

export interface EntryTrustFilter {
  confidence?: Confidence[];
  exclude_disputed?: boolean;
  // MEMBER own-scope (kb-self.ts memberOwnerTag): only entries whose tags carry
  // this exact value (member:<uuid>). Internal only -- set by the tool handlers
  // from the session identity, never from a deserialized route.
  owner_tag?: string;
}

export interface QueryOptions {
  // Free text from a caller (kb_query). Tokenized + OR-joined inside query().
  // NEVER pass a pre-built FTS expression here -- query() would re-tokenize it
  // and turn '"a" OR "b"' into '"a" OR "OR" OR "b"'. Use fts_terms instead.
  query?: string;
  // INTERNAL ONLY. Callers that already hold discrete terms (prime) pass them
  // here so sanitization happens exactly once and AND-within-term semantics
  // survive for qualified names (Parser.parsePower -> '"Parser" "parsePower"').
  // Structurally unreachable from kbQuerySchema and the HTTP /api/kb/query
  // route -- both build QueryOptions field-by-field from zod-parsed input.
  // Do NOT add this to either surface.
  fts_terms?: string[];
  type?: ContentType;
  symbols?: string[];
  source_files?: string[];
  tags?: string[];
  // T-tag-filter: exact-match filter on a single tag value, applied as a WHERE
  // clause (json_each over the tags column) alongside existing filters --
  // NOT an FTS term, so it composes with `query` and does not disturb the
  // FTS/OR-join logic. Same pattern as kb_list's `symbol` filter.
  tag?: string;
  include_stale?: boolean;
  include_superseded?: boolean;
  flagged_only?: boolean;
  // Retrieval-trust filters (kb_query confidence / exclude_disputed). Both are
  // opt-in and default-off, so an existing caller's result is unchanged.
  // `confidence` is an allow-list of tiers; `exclude_disputed` drops entries
  // carrying either half of a contradiction pair (flagged_for_review=1 or a
  // contradiction_of pointer). Ignored by the flagged_only branch, which exists
  // to list exactly the disputed entries.
  confidence?: Confidence[];
  exclude_disputed?: boolean;
  // MEMBER own-scope tag filter (see EntryTrustFilter.owner_tag). Internal only.
  owner_tag?: string;
  // kb_query cited filter (request fields files / symbols, cited-filter.ts): a
  // HARD filter -- only entries whose source_files cite one of files (exactly
  // or under a given directory) or whose symbols name one of symbols. Ranking
  // inside the kept set is unchanged. Absent or empty = no filter.
  cited?: CitedFilter;
  l1_only?: boolean;
  limit?: number;
  ids?: string[];
  // INTERNAL ONLY (tests and eval): ranked lists to leave out of the fusion.
  // Not on kbQuerySchema or the HTTP route.
  disable_lists?: Array<'keyword' | 'semantic'>;
  // INTERNAL ONLY (tests and eval): override the active model's semantic
  // similarity floor. Not on kbQuerySchema or the HTTP route.
  semantic_floor?: number;
}

export interface KBResult {
  results: KBEntry[];
  total: number;
  l1_only: boolean;
}

export interface FileContextResult {
  file: string;
  status: 'fresh' | 'stale' | 'missing';
  reason?: string;
  summary?: string;
  content_hash?: string;
  entry_id?: string;
}

export interface PrimeOptions {
  session_files?: string[];
  hint_symbols?: string[];
  hint_modules?: string[];
  decay_after_days?: number;
  // Tier allow-list for the entries prime surfaces. Absent = no tier filter at
  // this layer (the kb_session_prime tool applies the CONFIRMED-undisputed default).
  confidence?: Confidence[];
  exclude_disputed?: boolean;
  // MEMBER own-scope tag filter (see EntryTrustFilter.owner_tag). Internal only.
  owner_tag?: string;
}

export interface PrimedContext {
  session_warm: boolean;
  stale_files: string[];
  top_entries: KBEntry[];
  fresh_summaries: FileContextResult[];
  recommended_code_calls: CodeIntelCall[];
  token_estimate: number;
}

export interface StalenessResult {
  stale: boolean;
  reason?: string;
  currentHash?: string;
}

// T2.1 (F5, D4): kb_stats read-only aggregation shapes. totals/stale/flagged/
// superseded are raw table-wide counts (no liveness filter) -- they exist to
// show the full volume alongside the "live" subset used by retrieval.hit_rate
// and coverage (resolution 6: hit_rate = entries_retrieved / total LIVE
// entries, where live = superseded_at IS NULL AND stale = 0). promote_ratio
// and hit_rate are null (not 0/NaN) when their denominator is zero (no
// CONFIRMED entries / no live entries yet) -- an empty KB reports null, not a
// misleading 0.
export interface KbTotals {
  by_confidence: Record<Confidence, number>;
  by_type: Record<ContentType, number>;
  total: number;
}

export interface KbRetrievalStats {
  entries_retrieved: number;
  total_uses: number;
  hit_rate: number | null;
}

export interface KbCoverage {
  fraction: number;
  symbols: Record<string, boolean>;
}

export interface ProviderStats {
  // Present (false) only on a provider that cannot compute stats at all (D4:
  // HttpKbProvider returns a documented not-supported result rather than
  // throwing). Absent/true on SqliteProvider's real computation.
  supported?: boolean;
  reason?: string;
  totals: KbTotals;
  stale: number;
  flagged: number;
  superseded: number;
  retrieval: KbRetrievalStats;
  promote_ratio: number | null;
  coverage?: KbCoverage;
}

export interface SyncOptions {
  direction?: 'push' | 'pull' | 'both';
  peer?: string;
}

export interface SyncResult {
  synced: boolean;
  reason?: string;
}

export interface ProviderConfig {
  provider: 'sqlite' | 'http';
  url?: string;
  dbPath?: string;
}

export interface DiscardResult {
  discarded: string[];
  not_found: string[];
  already_discarded: string[];
  /**
   * Live CONFIRMED ids left untouched because the call asked to keep CONFIRMED
   * entries (keepConfirmed: a member session without the kb_maintainer grant).
   * Present when keepConfirmed was set, or when a remote KB server itself
   * refused some of the ids.
   */
  refused?: string[];
  /**
   * http KB only: ids sent to the server that its reply did not confirm. A
   * server that answers a bare `{invalidated: N}` (no per-id lists) with
   * N below the number of ids sent cannot say which ids it discarded, so none
   * of them is reported in `discarded`; they are listed here instead, with
   * the server's own count in `server_invalidated`.
   */
  unconfirmed?: string[];
  server_invalidated?: number;
}

/** Options for id-level discard / file invalidation. */
export interface RetireOptions {
  /** MEMBER own-scope: act only on entries carrying this tag. */
  ownerTag?: string;
  /**
   * Leave CONFIRMED entries untouched and report them as refused (a member
   * session without the kb_maintainer grant may not retire CONFIRMED).
   */
  keepConfirmed?: boolean;
}

/** A cited file promote() did not stamp from HEAD, and why (see PromoteResult). */
export interface PromoteUnstampedFile {
  path: string;
  reason: 'absent_at_head' | 'uncommitted_edit';
}

/**
 * What a promote did. Besides the confidence change, a promote stamps the
 * entry's source-file basis from the cited files at the repository's HEAD
 * commit (the content the promoter verified), so a later kb_bible_commit
 * admits it against the same HEAD:
 *  - basis_stamped: true when the basis was (re)written from HEAD. False when
 *    no HEAD basis can be read here (no repo anchor, an anchor absent on this
 *    host, a folder that is not a git work tree), when no cited file could be
 *    stamped (see unstamped_files), or for a CONFIRMED entry whose basis
 *    already matches HEAD (nothing to re-stamp).
 *  - rebased: present for an already-CONFIRMED entry; true when its basis had
 *    drifted from HEAD and this promote (an explicit re-verification) re-stamped
 *    it, false when the basis already matched.
 *  - previous_basis_files_changed: cited files whose stored basis was missing
 *    or differed from HEAD before this promote (empty when none did).
 *  - unstamped_files: cited files that were NOT stamped and kept their previous
 *    basis hash: absent_at_head (no blob at HEAD -- untracked, never committed,
 *    or not repo-relative) or uncommitted_edit (the work tree differs from
 *    HEAD). Such an entry is admitted by kb_bible_commit once its previous
 *    basis matches HEAD (for example after the edit it was captured against is
 *    committed), or re-stamped by a later promote. Present whenever a HEAD
 *    basis was readable.
 *  - basis_stamp_unsupported: http KB only -- an E-KB-HTTP-UNSUPPORTED message
 *    when the KB server's promote reply carries no basis_stamped at all, so a
 *    caller is told explicitly that the basis was not re-based.
 */

export interface PromoteResult {
  id: string;
  confidence_before: Confidence;
  confidence_after: Confidence;
  basis_stamped?: boolean;
  rebased?: boolean;
  previous_basis_files_changed?: string[];
  unstamped_files?: PromoteUnstampedFile[];
  basis_stamp_unsupported?: string;
  /**
   * http KB only: true when the server accepted the promote but deferred the
   * tier change (confidence_before === confidence_after); deferred_reason is
   * the server's own explanation, when it gave one. Absent for any reply that
   * does not carry `deferred`.
   */
  deferred?: boolean;
  deferred_reason?: string;
}

export interface MemoryProvider {
  init(): Promise<void>;
  capture(input: KBEntryInput): Promise<{ id: string; audn_decision: AudnDecision }>;
  query(opts: QueryOptions): Promise<KBResult>;
  // ownerTag (MEMBER own-scope): only summaries from entries carrying that tag.
  context(files: string[], confidence?: Confidence[], excludeDisputed?: boolean, ownerTag?: string): Promise<FileContextResult[]>;
  invalidate(files: string[]): Promise<{ invalidated: number }>;
  // Id-level DISCARD: sets superseded_at (and stale) so the entry drops from every
  // read path; the row is kept. ownerTag restricts the call to entries carrying
  // that tag (MEMBER own-scope); any other id is reported as not_found.
  // keepConfirmed leaves live CONFIRMED entries untouched (reported in refused).
  discard(ids: string[], opts?: RetireOptions): Promise<DiscardResult>;
  getLinked(id: string): Promise<KBEntry[]>;
  prime(opts: PrimeOptions): Promise<PrimedContext>;
  // opts.ownerTag is the MEMBER own-scope restriction: an entry not carrying
  // the tag is refused with the SAME "Entry not found" message an unknown id
  // gets, so existence is never disclosed. Declared here (not only on
  // SqliteProvider) because the kb_promote/kb_demote tools pass it through the
  // MemoryProvider-typed project provider.
  promote(id: string, reason?: string, opts?: { ownerTag?: string }): Promise<PromoteResult>;
  // kb_demote: CONFIRMED -> INFERRED. `reason` is REQUIRED (unlike promote's,
  // which is optional for backwards compatibility): withdrawing trust is only
  // useful if why is recorded. evidenceFiles are REQUIRED (at least one), each
  // of which must resolve inside the provider's anchor; none is refused with
  // E-DEMOTE-EVIDENCE-UNRESOLVED. The kb_demote tool's input schema (min(1))
  // refuses an absent or empty list before the provider is reached; the
  // provider's own refusal covers an untyped direct caller.
  demote(id: string, reason: string, evidenceFiles: string[], opts?: { ownerTag?: string }): Promise<{ id: string; confidence_before: Confidence; confidence_after: Confidence }>;
  sync(opts?: SyncOptions): Promise<SyncResult>;
  // T2.1 (F5, D4): dedicated no-bump aggregation read (kb_list pattern -- never
  // touches use_count/last_accessed). Part of the interface (not just
  // SqliteProvider, unlike list()) because D4 binds HttpKbProvider to a
  // documented not-supported result rather than an absent method.
  stats(opts?: { symbols?: string[] }): Promise<ProviderStats>;
  // KB audit 2026-08-11: record that these entries were DELIVERED to an agent,
  // for entries that did not arrive through query() (which bumps its own
  // telemetry). The canonical-bible cold-seed is the case that matters: it
  // reads a JSON file, so its deliveries were invisible to use_count /
  // last_accessed / kb_stats.retrieval. Existence-tolerant -- an id from
  // another machine's bible has no local row and is silently skipped. Returns
  // the number of rows actually bumped.
  touch(ids: string[]): Promise<number>;
  // For each given id that EXISTS locally, whether that row is LIVE CONFIRMED
  // (CONFIRMED and not stale, not superseded, not flagged_for_review). An id
  // with no local row is ABSENT from the map, so a caller can tell "I hold a
  // row I no longer trust" from "I have never seen this id" -- the cold-seed
  // in kb_session_prime needs exactly that distinction. On the interface (like
  // touch) because that cold seed runs on whichever project provider is
  // configured, not only the SQLite one.
  getLiveConfirmedState(ids: string[]): Map<string, boolean>;
  // KB audit 2026-08-11: one hop across the KB's own graph, limited to the two
  // edge kinds FTS cannot substitute for -- `refines` ("there is a newer
  // framing of this claim") and `contradiction_of` ("something disputes it").
  // shares_file/shares_symbol are deliberately NOT traversed: they encode
  // topicality, which an FTS match over the same fields already surfaces.
  // `filter` applies the same retrieval-trust filters as QueryOptions so a
  // caller that restricted its direct hits is not handed an unfiltered claim
  // through the graph instead.
  relatedClaims(ids: string[], limit?: number, filter?: EntryTrustFilter): Promise<KBEntry[]>;
}
