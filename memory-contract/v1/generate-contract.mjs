// contract:generate -- deterministic JSON Schema 2020-12 emit for every
// inventoried tool in the v1 memory contract (T1.2.2), plus (T1.2.3) one MCP
// binding definition per tool under bindings/mcp/.
//
// Wires the generation path decided and proven in
// memory-contract/v1/tests/GENERATOR-DECISION.md:
//
//   zod-to-json-schema@3.25.1 { target: 'jsonSchema7', definitionPath: '$defs' }
//   -> postprocessTo2020_12 (memory-contract/v1/tests/postprocess-2020-12.mjs)
//
// This script does not edit postprocess-2020-12.mjs or GENERATOR-DECISION.md
// (both are sole-owned by T1.2.1) -- it only imports and calls them. It also
// does not edit memory-contract/v1/tests/BINDING-SCHEME.md (T1.2.3, this
// task's own hand-authored artifact recording the binding naming/ref scheme)
// -- a hand-edited file must never live inside this script's generated
// output, so BINDING-SCHEME.md is read by humans, not by this script, and
// this script's --check mode never touches it.
//
// Usage:
//   npm run build && npm run contract:generate
//   npm run build && npm run contract:check     (--check mode, see below)
//
// Writes memory-contract/v1/schemas/<tool>.request.json and
// memory-contract/v1/schemas/<tool>.response.json for all 23 tools (16 kb_*
// + 7 code_*, per INVENTORY.md section 1), plus one
// memory-contract/v1/bindings/mcp/<tool>.json binding definition per tool
// (T1.2.3), each ref-ing its own request/response schema pair by $id rather
// than inlining any shape. Every emitted schema document is validated against
// the draft-2020-12 metaschema before being written; the script fails loudly
// (nonzero exit) rather than commit an invalid file.
//
// --check mode: pass --check to compute every document in-memory (schemas
// AND bindings) without writing anything, and compare byte-for-byte against
// what is already committed. Exits nonzero and prints every mismatch (missing
// file, content diff, or an extra/untracked file under schemas/ or
// bindings/mcp/) -- this is the three-way parity mechanism the acceptance
// criteria require (registered tool <-> exactly one bindings/mcp definition
// <-> one request/response schema pair), demonstrable in one command.
// tests/memory-contract-parity.test.ts (T1.5.1) wraps this mode; it is not
// created by this task.
//
// Determinism: this script performs no Date/Math.random/env reads that feed
// into output content, and both the request source (the real zod schemas
// under dist/tools/, built from src/tools/) and the response source
// (response-schemas.mjs, authored in this same directory) are static. Running
// `npm run contract:generate` twice therefore produces a byte-identical
// schemas/ and bindings/mcp/ directory -- `git diff --stat memory-contract/v1`
// is zero after a second run, which is the idempotency criterion this task's
// acceptance depends on.

import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { zodToJsonSchema } from 'zod-to-json-schema';
import Ajv2020 from 'ajv/dist/2020.js';
import { postprocessTo2020_12 } from './tests/postprocess-2020-12.mjs';
import { responseSchema } from './response-schemas.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DIST_TOOLS_DIR = path.join(REPO_ROOT, 'dist', 'tools');
const SCHEMAS_DIR = path.join(__dirname, 'schemas');
const BINDINGS_MCP_DIR = path.join(__dirname, 'bindings', 'mcp');
const BINDINGS_OPENAPI_DIR = path.join(__dirname, 'bindings', 'openapi');
const TAXONOMY_PATH = path.join(__dirname, 'taxonomy.json');

// --check: compute and compare, write nothing. See BINDING-SCHEME.md for the
// full contract this mode enforces.
const CHECK_MODE = process.argv.includes('--check');

// $id base per README.md's "$id URI Base Decision" -- repo-rooted, anchored
// at main, so a schema consumer can resolve the definition straight off
// GitHub. The base is fixed here, never derived from a generator default.
const ID_BASE = 'https://github.com/Apra-Labs/apra-fleet/blob/main/memory-contract/v1/schemas';
// Same decision, applied to the bindings/mcp layer this task adds (T1.2.3).
// Recorded in memory-contract/v1/tests/BINDING-SCHEME.md.
const BINDINGS_ID_BASE = 'https://github.com/Apra-Labs/apra-fleet/blob/main/memory-contract/v1/bindings/mcp';

// $id base for taxonomy.json (T1.3.2, my-beads-db-27m.7) -- same "$id URI Base
// Decision" convention as ID_BASE/BINDINGS_ID_BASE above, so a code reference
// resolves straight off GitHub too.
const TAXONOMY_ID_BASE = 'https://github.com/Apra-Labs/apra-fleet/blob/main/memory-contract/v1/taxonomy.json';

// RFC 9457 "status" per taxonomy group (T1.3.3, this task -- taxonomy.json
// itself carries no HTTP status, only group semantics via
// _meta.group_definitions, so this mapping is this task's own mechanical
// projection decision, made once here rather than per code). One status per
// group, not per code: taxonomy.json's own "one_code_one_group" partition
// rule means every code inherits its group's HTTP posture.
//   validation        -> 400 Bad Request           (bad caller input)
//   admission         -> 422 Unprocessable Entity   (well-formed, not admissible)
//   authority         -> 403 Forbidden              (trust-ceiling refusal)
//   governance        -> 403 Forbidden              (retire/override/activate refusal)
//   conflict          -> 409 Conflict               (contradiction-pair resolution refused)
//   not_found         -> 404 Not Found              (named id has no row)
//   provider_internal -> 500 Internal Server Error  (provider/config cannot serve the call)
const GROUP_HTTP_STATUS = {
  validation: 400,
  admission: 422,
  authority: 403,
  governance: 403,
  conflict: 409,
  not_found: 404,
  provider_internal: 500,
};

// Same $id URI base convention, applied to the openapi.yaml document this
// task (T1.3.3) adds under bindings/openapi/.
const OPENAPI_ID_BASE = 'https://github.com/Apra-Labs/apra-fleet/blob/main/memory-contract/v1/bindings/openapi';

// Same 24-tool roster the probe in tests/probe-generator-2020-12.mjs reads,
// reproduced here rather than imported so this script has no runtime
// dependency on a file owned by T1.2.1. Any drift between the two lists is
// itself a signal INVENTORY.md's tool count (section 1) needs re-checking.
const KB_MODULES = [
  ['kb_capture', 'kb-capture.js', 'kbCaptureSchema'],
  ['kb_invalidate', 'kb-invalidate.js', 'kbInvalidateSchema'],
  ['kb_context', 'kb-context.js', 'kbContextSchema'],
  ['kb_session_prime', 'kb-session-prime.js', 'kbSessionPrimeSchema'],
  ['kb_query', 'kb-query.js', 'kbQuerySchema'],
  ['kb_list', 'kb-list.js', 'kbListSchema'],
  ['kb_harvest', 'kb-harvest.js', 'kbHarvestSchema'],
  ['kb_promote', 'kb-promote.js', 'kbPromoteSchema'],
  ['kb_demote', 'kb-demote.js', 'kbDemoteSchema'],
  ['kb_freshness_sweep', 'kb-freshness-sweep.js', 'kbFreshnessSweepSchema'],
  ['kb_import', 'kb-import.js', 'kbImportSchema'],
  ['kb_resolve_contradiction', 'kb-resolve-contradiction.js', 'kbResolveContradictionSchema'],
  ['kb_reconcile_prefilter', 'kb-reconcile-prefilter.js', 'kbReconcilePrefilterSchema'],
  ['kb_setup', 'kb-setup.js', 'kbSetupSchema'],
  ['kb_export', 'kb-export.js', 'kbExportSchema'],
  ['kb_stats', 'kb-stats.js', 'kbStatsSchema'],
  ['kb_feedback', 'kb-feedback.js', 'kbFeedbackSchema'],
  ['kb_bible_commit', 'kb-bible-commit.js', 'kbBibleCommitSchema'],
  ['kb_capabilities', 'kb-capabilities.js', 'kbCapabilitiesSchema'],
];
const CODE_EXPORTS = [
  ['code_graph', 'codeGraphSchema'],
  ['code_impact', 'codeImpactSchema'],
  ['code_query', 'codeQuerySchema'],
  ['code_context', 'codeContextSchema'],
  ['code_map', 'codeMapSchema'],
  ['code_flow', 'codeFlowSchema'],
  ['code_tests', 'codeTestsSchema'],
  ['code_reindex', 'codeReindexSchema'],
  ['code_status', 'codeStatusSchema'],
];
const EXPECTED_TOOL_COUNT = KB_MODULES.length + CODE_EXPORTS.length; // 26 (24 per INVENTORY.md section 1, plus code_reindex/code_status)

// Registration description text, byte-exact from src/services/tool-registry.ts
// (verified against INVENTORY.md Appendix A, which states it was "captured
// from the runtime registration dump so it is byte-exact"). Reproduced here
// rather than imported so this script has no runtime dependency on
// tool-registry.ts -- same rationale as KB_MODULES/CODE_EXPORTS above. This is
// the "registration description text captured in INVENTORY.md" this task's
// binding definitions embed per its acceptance criteria.
// Every kb_* registration appends KB_SELF_NOTE (src/services/knowledge/kb-self.ts),
// reproduced byte-exact here for the same no-runtime-dependency reason.
const KB_SELF_NOTE =
  ' Scope: always the calling session\'s own KB -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository\'s top level, or the fleet server\'s working folder when the client offers no roots. A session opened in a folder that holds several repositories passes repo_folder (on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback and kb_capabilities) to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument (the removed repo_path, repo and repo_remote_url keys fail with E-SCOPE-KEY-REMOVED). Fails with E-SELF-NO-WORKFOLDER, E-SELF-NOT-A-REPO or E-SELF-NO-REMOTE (each with a one-line remediation) when that folder cannot carry a KB identity (it must be a git repository with an origin remote).';

// Every code_* registration appends CODE_SELF_NOTE (src/tools/code-intelligence.ts),
// reproduced byte-exact here for the same no-runtime-dependency reason.
const CODE_SELF_NOTE =
  ' Scope: always the calling session\'s own repo -- a member session uses its registered work folder; any other session uses the first MCP client root (roots/list) inside a git repository with an origin remote, as that repository\'s top level -- the same repository its kb_* tools use -- or the fleet server\'s working folder when the client offers no roots. Extension for code tools only: when roots are offered and none has an origin remote, the first offered git repository is used (kb_* tools then fail with E-SELF-NO-REMOTE). A session opened in a folder that holds several repositories passes repo_folder to name the repository the call is about; other paths in the call are then relative to that repository. There is no other repo/path scope argument. Fails with E-SELF-NO-WORKFOLDER or E-SELF-NOT-A-REPO when that folder is missing or is not a git repository, E-CODE-INDEX-NOT-READY when it has no usable code index yet (a missing or interrupted index gets a build requested automatically -- retry shortly) or the index is still building (that error\'s text and structuredContent carry retry_after_ms -- wait that long once, retry once, then fall back; never poll code_status in a loop -- plus retry_will_help and, while an analyze runs, its progress), and E-CODE-INTEL-DISABLED when code intelligence is off (each with a one-line remediation).';

const BASE_DESCRIPTIONS = {
  kb_capture:
    'Capture a learning, fact, or file summary into the knowledge bank. Confidence is capped at INFERRED: any CONFIRMED passed here is downgraded to INFERRED, and a user-directive is stored UNVERIFIED as a pending proposal until a human approves it; confidence_clamped:true whenever the stored confidence differs from the requested one (default INFERRED). CONFIRMED is minted ONLY via kb_promote. Returns {id, audn_decision, confidence_clamped}. audn_decision: add=new entry, none=duplicate skipped, update=same-topic predecessor linked (refines; both entries stay live), flagged=contradiction flagged for review. Pass supersedes:<id> to retire that entry instead (only takes effect if AUDN independently matched it). In a MEMBER session the entry is stored in the per-repo DB tagged member:<caller uuid>. A MEMBER session without the kb_maintainer grant never retires a CONFIRMED entry through supersedes (a retired entry leaves the bible at the next kb_bible_commit): the capture links to it instead (refines, both stay live) and the response adds refused, the CONFIRMED ids left live; refused is present exactly when such a session passed supersedes.',
  kb_invalidate:
    'Mark context-cache entries stale for the given file paths (pass files), or discard entries by id (pass ids): discarding sets superseded_at so the entry drops out of every read. Exactly one of files or ids. ids returns {discarded, not_found, already_discarded}. In a MEMBER session both forms act only on entries tagged member:<caller uuid>: files leaves other entries for those files untouched, and with ids any other id is reported in not_found and changes nothing. A MEMBER session without the kb_maintainer grant cannot retire a CONFIRMED entry by either form (a retired entry leaves the bible at the next kb_bible_commit): such ids are left untouched and listed in refused, which the response carries exactly for such a session. Under an http KB provider ids the server did not confirm discarding are listed in unconfirmed, and the files form in a MEMBER session is refused with E-KB-HTTP-UNSUPPORTED and nothing is changed (the KB server has no own-scope invalidate). Call after modifying files to ensure the KB reflects the current state.',
  kb_context:
    'Check freshness of files against the knowledge bank. Returns {fresh, stale, missing} -- fresh files can be skipped, stale/missing files must be re-read. With no confidence filter the default is confidence ["CONFIRMED","INFERRED"] plus exclude_disputed (a context-cache entry is verified by its content hash); UNVERIFIED only when listed explicitly. In a MEMBER session over a SQLite project KB the default read merges the member\'s checkout bible (CONFIRMED) with the member\'s own CONFIRMED/INFERRED captures (tagged member:<caller uuid>). An explicit confidence list is split the same way: CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider a MEMBER read is answered by the server for every tier, with no bible merge; member own-scope still holds (checked by fleet on the entry tags the server returns): the default read merges every CONFIRMED summary with the member\'s own CONFIRMED/INFERRED ones.',
  kb_session_prime:
    'Prime a session with KB context. Returns session_warm status, stale files needing re-read, top KB entries, and recommended GitNexus calls. In a MEMBER session over a SQLite project KB CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider a MEMBER prime is answered by the server for every tier; a prime naming INFERRED/UNVERIFIED keeps only entries tagged member:<caller uuid> (checked by fleet on the entry tags the server returns). When local semantic search is downloading its model or has failed, the result also carries embedding_warning, one line naming the state, the reason and the fix command (results are keyword-only meanwhile); it is absent when the model is ready or loading, when semantic search is deliberately off, and under an http KB provider.',
  kb_query:
    'Two-level knowledge bank search. L1: keyword search over title, summary, content, tags, symbols and source_files (up to 20 results). L2: full content for top 5 hits (max 800 tokens each). A MEMBER session that omits limit gets at most 6 summary rows (id, type, title, summary, confidence, source_files, symbols) and an empty l2_expanded, unless own_scope is set; an explicit limit returns that many full rows and the L2 content. Excludes stale/superseded by default. Look up by file: pass files (repo-relative paths; a directory matches the files under it) and/or symbols to get only the entries citing them -- a hard filter, ranked inside by query (newest first without one); either may be used without query. Under an http KB provider the files/symbols filter is sent only when the KB server lists it in query_filters of GET /api/kb/capabilities; otherwise kb_query fails with E-KB-HTTP-UNSUPPORTED and nothing is read. Optional tag filter (exact match) ANDs alongside other filters without touching FTS/OR-join logic, and may be used alone (no query) to list all entries carrying the tag. Pass flagged_only: true to list all contradiction-flagged entry pairs for resolution. Pass expand_related: true to also receive related_claims -- entries joined to the top hits by a refines or contradiction_of edge. Those record the KB own judgements about its contents (there is a newer framing of this; something disputes this) and cannot be reached by a text match. shares_file/shares_symbol edges are deliberately not traversed, since FTS over those same fields already surfaces them. Default false, in which case related_claims is absent and the result shape is unchanged. With no confidence filter the default is confidence ["CONFIRMED"] plus exclude_disputed: true, so only CONFIRMED entries outside any unresolved contradiction are returned (related_claims included). Pass an explicit confidence list (e.g. ["CONFIRMED","INFERRED","UNVERIFIED"]) to opt into other tiers; exclude_disputed then defaults off unless set true. flagged_only is exempt. In a MEMBER session over a SQLite project KB CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). Under an http KB provider every MEMBER read, CONFIRMED included, is answered by the server; a read naming INFERRED/UNVERIFIED keeps only entries tagged member:<caller uuid> (checked by fleet on the entry tags the server returns). A MEMBER flagged_only read is the exception: over SQLite it is answered from the member checkout bible plus the global KB; under an http KB provider it is refused with E-KB-HTTP-UNSUPPORTED (the bible is not used there, and the server\'s flagged listing carries no owner tag). Under an http KB provider a server that cannot be reached, or that answers the read with a 5xx or 429, fails with E-KB-HTTP-UNREACHABLE (retryable); no read is answered from the checkout bible or a local store. own_scope: true returns only the own half of that read -- the member\'s own captures (tagged member:<caller uuid>) at every requested tier, CONFIRMED included, from the per-repo KB (the KB server under an http provider), with no bible rows -- which is how a member reads back a CONFIRMED row it promoted itself (every checkout-bible row is untagged); ignored when flagged_only is set. Under an http KB provider a MEMBER own_scope read is refused with E-KB-HTTP-UNSUPPORTED when the KB server does not list the demote route in GET /api/kb/capabilities (own_scope exists to find what may be demoted). own_scope changes only WHICH store answers: to span everything kb_demote accepts, pass own_scope: true with confidence: ["CONFIRMED"] and include_stale: true, then drop the superseded rows that widening also returns.',
  kb_list:
    'List KB entries by confidence/type/module/symbol/tag -- audit the KB. With no confidence filter, returns only CONFIRMED, undisputed entries; pass an explicit confidence list (e.g. ["INFERRED","UNVERIFIED"]; a single tier string such as "INFERRED" is accepted as a one-element list) to see other tiers without touching FTS ranking or use_count telemetry. Excludes superseded/stale entries. Returns {results, total} with each entry as {id, type, confidence, title, summary, symbols, source_files}. In a MEMBER session CONFIRMED is read from the member checkout bible and INFERRED/UNVERIFIED only from the member\'s own captures (tagged member:<caller uuid>), merged for a mixed request, which also returns captures of the member promoted to CONFIRMED in the per-repo DB (the bible copy wins on a shared id). A mixed request lists the bible entries first (id order), then the member\'s own captures not already in the bible half (id order), and limit applies after that merge, so a limited mixed result begins with the limited CONFIRMED-only result. Under an http KB provider every MEMBER list, CONFIRMED included, is answered by the server\'s list route, never the checkout bible; a server that does not list that route fails with E-KB-HTTP-UNSUPPORTED.',
  kb_harvest:
    'Scan a session transcript for learnings and capture them into the KB. Returns {entries_captured, entries_updated, entries_skipped}. Extracted entries are UNVERIFIED and author=harvest, source=harvest.',
  kb_promote:
    'Upgrade KB entry confidence: UNVERIFIED -> INFERRED -> CONFIRMED. Appends promotion note to content as evidence trail. Returns {id, previous_confidence, new_confidence, basis_stamped?, rebased?, previous_basis_files_changed?, unstamped_files?, basis_stamp_unsupported?}. In a git work tree every promote stamps the entry\'s source-file basis from the cited files at the HEAD commit (git blob ids -- the same rule kb_bible_commit admits against), reported as basis_stamped with previous_basis_files_changed listing the stamped files whose stored basis was missing or different. A cited file with no blob at HEAD (absent_at_head) or whose work-tree content differs from HEAD (uncommitted_edit) is not stamped: it keeps its previous basis hash and is listed in unstamped_files, so an entry captured against uncommitted work is admitted by kb_bible_commit once that content is committed. Promoting an already-CONFIRMED entry keeps its confidence and is an explicit re-verification: when its basis has drifted from HEAD it is re-stamped (rebased: true, a re-verification note is appended), otherwise nothing changes (rebased: false). Outside a git work tree the basis is left as is (basis_stamped: false). In a MEMBER session over a SQLite project KB only entries tagged member:<caller uuid> can be promoted; any other id returns not-found and changes nothing. Under an http project KB the promote is sent by id with no lookup first: the KB server refuses an unknown, superseded or out-of-scope id itself (a 404 is reported as Entry not found: <id> followed by the server\'s answer, any other refusal with its HTTP status and the server\'s title/code/detail), and fleet does not check the member tag; a server reply that carries no basis_stamped means the basis was not re-based, which the result states in basis_stamp_unsupported (an E-KB-HTTP-UNSUPPORTED message).',
  kb_demote:
    "Lower a CONFIRMED KB entry back to INFERRED: { id, reason, evidence_files }. Returns {id, previous_confidence, new_confidence}. Appends a \"[Demoted: <reason> | evidence: <files> -- <author>]\" note to content as the audit trail; promoted_at and source are left untouched, and a stale entry may be demoted. WHEN TO USE WHICH: the entry is still broadly right but you are LESS CERTAIN than CONFIRMED claims (it did not hold in a case you checked, its evidence turned out thinner than the promotion note implies) -> kb_demote. The entry is PROVEN WRONG in practice -> kb_feedback (flags it stale for human review, never touches confidence). Two entries make opposing claims and you know which wins -> kb_resolve_contradiction. You are discarding an unconfirmed capture outright -> kb_invalidate {ids}. REFUSALS, all checked before any write, nothing changes: a non-CONFIRMED entry is refused with E-DEMOTE-NOT-CONFIRMED (never a silent no-op); a superseded entry E-DEMOTE-SUPERSEDED; a user-directive E-DEMOTE-REFUSED-DIRECTIVE (directive state is human-terminal in both directions); a reason under 20 characters after collapsing newlines and trimming E-DEMOTE-REASON-REQUIRED; an evidence path that does not resolve, is not a file, or traverses out of the repo E-DEMOTE-EVIDENCE-UNRESOLVED. evidence_files is required (at least one): an absent or empty list is an input-validation error, raised before the tool runs. In a MEMBER session only entries tagged member:<caller uuid> can be demoted; any other id returns not-found and changes nothing. Under an http KB provider the demote is sent to the KB server by id (the server enforces which ids the caller may demote) only when GET /api/kb/capabilities lists the optional demote route; otherwise it fails with E-KB-HTTP-UNSUPPORTED naming the route and nothing is changed.",
  kb_freshness_sweep:
    'Bounded full-KB bidirectional freshness sweep: re-hash every entry that has a stored per-file basis against the CURRENT worktree, mark mismatches stale, and revive stale entries whose full basis matches again (superseded, feedback-downvoted, and invalidated entries stay retired). This is the branch-switch revival surface kb_session_prime cannot be (prime excludes stale entries). Returns {checked, staled, unstaled}.',
  kb_import:
    'Import a merged bible (.fleet/kb-canonical.json) into the warm local KB -- the post-merge write path (the prime-time cold-seed is output-only). Reads the repo-resolved bible, or an explicit --path file. Each entry routes through the AUDN choke point (duplicate -> skipped, refinement -> linked, contradiction -> flagged); non-directive entries KEEP their bible confidence (the bible is a git-reviewed, human-merged artifact), stamped source="import"; type="user-directive" entries are FORCED to pending proposals (never active -- a bible cannot smuggle an active directive). Idempotent (re-import of the same bible adds nothing). Runs a freshness sweep after import so entries whose basis does not match this worktree are staled. Accepts every bible shape: a legacy bare JSON array and the v2/v3 {version, provenance:{branch} (older bibles also carry commit and entry_count, ignored), entries} envelope. A v3 entry\'s source_file_hashes (repo-relative path -> hash, covering every cited file) is stored as its basis exactly -- local files are never re-hashed for it; an entry without a valid carried map (any v1/v2 entry) gets a LOCAL freshness-only basis hashed from this worktree, so it still goes stale when a cited file changes; that local basis is never exported and never admits the entry to kb_export or kb_bible_commit, so neither re-publishes it until it is recaptured. Entries with no source_files, or citing files absent from this worktree, are REJECTED (an entry with no checkable basis can never be staled, so nothing could falsify it) -- re-importing a legacy bible deliberately drops those. Returns {imported, skipped, linked, flagged, rejected, demoted, sweep:{checked, staled, unstaled}, withdrawals:{sent, withdrawn, repromoted, already, not_found, unsupported, deferred}}. WITHDRAWALS: a bible tombstone with reason "withdrawn" lowers a local CONFIRMED row to INFERRED (never creating one; a row promoted after the tombstone stays CONFIRMED and is reported repromoted, one already below CONFIRMED is reported already) ONLY when the bible is the merged base bible: read with ref = refs/remotes/<remote>/<base> (<remote> any remote configured in the clone, such as origin), where <base> is the base_branch the caller gives (without it, the default branch refs/remotes/<remote>/HEAD names) and equals provenance.branch of that bible, which is never trusted alone; from the work tree, HEAD or any other ref nothing is lowered and the ids are listed in withdrawals.deferred (withdrawals.warning says why, naming the expected ref, when the ref belongs to no configured remote or the base branch could not be established). Under an http project KB no entry is imported: every count is 0 and the result carries bible_skipped: true with a reason (the KB server is the source of truth); read at that base ref (not from a MEMBER session without the kb_maintainer grant), the withdrawn tombstones are replayed in one POST /api/kb/withdraw and each outcome is reported, with bible_source naming the ref; a ref that holds no bible (an http repo has none until its first withdrawal merges) answers that same all-zero bible_skipped report with bible_source, not E-BIBLE-NOT-FOUND; a server that does not serve the withdraw route gets nothing, the ids are listed in withdrawals.unsupported and withdrawals.warning carries the E-KB-HTTP-UNSUPPORTED message naming the route. Pass skip_sweep: true to skip the post-import freshness sweep -- the sweep re-judges EVERY entry against the given worktree, which is right for a deliberate audit but wrong for a routine warm-the-KB import (it mass-stales entries merely because unrelated files moved on, which in turn empties the promotion candidates kb_list returns). `path` names only the bible file to read, never which KB is written. TRUST BOUNDARY: importing the repo-resolved bible as committed is the git-reviewed trusted channel; an explicit --path bible is caller-asserted trust, equivalent in power to kb_promote, so a MEMBER session without the kb_maintainer grant is refused an explicit path (other than its own .fleet/kb-canonical.json) with E-KB-MAINTAINER-REQUIRED and nothing is imported; without path (or naming its own bible) it imports the COMMITTED .fleet/kb-canonical.json at HEAD, never the member-writable work-tree file, and the response adds bible_source:"HEAD" and worktree_ignored (true when uncommitted work-tree content was not imported); with no committed copy, or when that committed bible was never written or imported by the maintainer side, it fails with E-KB-MAINTAINER-REQUIRED and nothing is imported. Pass ref (a plain git ref name, e.g. refs/remotes/origin/main) to read the bible as committed at that ref instead of the file on disk, in any session: the bytes are verified against the git blob id in-process, bible_source reports the ref, a ref without the bible fails with E-BIBLE-NOT-FOUND, and a kb_maintainer or FULL session records that verified blob as trusted (the engine seeds trust this way from the base branch, never from a work tree). Without ref, a kb_maintainer or FULL session records the file it imports as trusted only when its bytes are the .fleet/kb-canonical.json committed at HEAD (it records that HEAD blob); a work-tree or explicit-path file that differs from HEAD is imported at bible confidence but never trusted. Directives are quarantined either way; activation stays CLI-only.',
  kb_resolve_contradiction:
    'Resolve a KB contradiction pair: {winnerId, loserId, evidence}. The SINGLE write path for reconcile resolutions (used by kb_reconcile_prefilter and the reconciler agent alike). Winner ends confidence=CONFIRMED with the evidence note appended and both flag fields cleared (flagged_for_review + contradiction_of); stale is cleared ONLY if the D2 un-stale predicate holds on the post-flag-clear row (so a downvoted or invalidated winner still stays retired -- it wins the contradiction, not its reputation). Loser ends superseded_at=now + stale=1 + flag cleared, never deleted. REFUSES (throws, writes nothing) when either id is missing, either entry is already superseded, the ids do not form a genuinely linked contradiction pair, or the pair involves an ACTIVE user-directive.',
  kb_reconcile_prefilter:
    'Mechanical hash-basis prefilter over all flagged contradiction pairs (including stale members -- see flaggedPairs liveness contract). Re-hashes both sides of each pair against the CURRENT worktree: exactly one side fully matching wins mechanically via kb_resolve_contradiction (evidence "hash-basis match on merged worktree"); both match, both mismatch, or an empty/missing basis on either side leaves the pair for the reconciler agent. Pairs involving an ACTIVE user-directive are never touched. Returns {pairs, resolved, left_for_agent, skipped_directive}. Run after kb_import + kb_freshness_sweep, before dispatching the reconciler agent. It mints CONFIRMED, so a MEMBER session is served it only with the kb_maintainer grant (like kb_resolve_contradiction).',
  kb_setup:
    'Set up KB: install git post-commit hook and the knowledge bible merge driver (local git merges of .fleet/kb-canonical.json resolve by entry id, tombstone-aware), write provider config, store remote credentials encrypted. Run once per repo. Also sets the install-wide KB tool profile (tool_profile: full, developer or custom) that decides which kb_* tools interactive non-member sessions list; member sessions are unaffected and a change takes effect on reconnect. Also sets the embedding model for KB semantic search (embedding_model: none, a built-in model name or a custom-model object); semantic search is on by default with the default built-in model, a change takes effect on the running server at once, and it applies to the local sqlite KB only.',
  kb_export:
    'Export CONFIRMED, non-superseded, non-stale KB entries to a canonical bible file (stable field set, deterministic id order, ASCII-safe). scope="project" (default): reads the project KB and ADDITIVELY merges into <repo>/.fleet/kb-canonical.json. Only entries whose cited source_files each have a recorded per-file hash that matches the file at the repo\'s HEAD commit qualify (an empty or missing basis, or a cited file absent at HEAD, excludes the entry; uncommitted edits never change the verdict; a folder that is not a git work tree is refused, never hashed from disk). Entries already in the bible are never removed or rewritten (the existing bible entry wins on an id clash); only qualifying new ids are added, and when none qualify the file is left untouched and nothing is committed. exported is the entry count of the resulting bible. scope="global" is unchanged: it exports the full GLOBAL set with no basis filter. scope="global": reads the GLOBAL KB, writes <repo>/.fleet/kb-canonical-global.json (in practice the apra-fleet platform repo, committed there so the installer can distribute it to every project on the machine -- D8/F9). Run after kb_promote so the canonical set stays current. F6a: the tool itself auto-commits the bible file (pathspec-only, identity pm-kb) when the repo is a git repo and the content changed -- this is code, not agent discretion, so no manual git step is needed, and this applies to the global file too. Non-fatal on any git failure; push is not automatic. Writes the v3 format: {version:3, provenance:{branch}, entries:[...]} plus, when the bible carries any, an optional top-level demotions:[{id, at, reason}] of tombstones; each project entry it adds carries source_file_hashes, its stored per-file hash basis (repo-relative path -> hash; never re-hashed at write time). Refuses (throws, file untouched) to write a bible holding a duplicate id. scope="project" HONOURS those tombstones: a tombstoned id is NOT re-added, unless the local row was promoted AFTER the tombstone at -- judged on when it was promoted, as its bible recorded it, never on the local import time (the same rule kb_import applies), in which case the entry is re-added and its tombstone cleared in the same write. provenance.branch is the target base branch (the branch the entries merge into); the base commit the entries were verified against is recorded as a Verified-Against trailer on the auto-commit, never in the file, so two branches that each add entries merge without a text conflict: pass baseBranch and baseCommit to state them explicitly; when omitted they default to the export folder HEAD branch and commit. An export whose entry set is unchanged rewrites nothing. Auto-commit defaults to ON (USER DIRECTIVE 2026-08-11 -- an export left uncommitted is knowledge nobody else ever sees): set FLEET_DIR/knowledge/config.json { bible: { autoCommit: false } } to opt out. A malformed config disables it.',
  kb_bible_commit:
    'Commit one round of confirmed entries to the bible: { ids, baseBranch, baseCommit, demoted_ids?, withdrawals?, restore_ids? }. Merges exactly the given ids from this repository\'s KB into <repo>/.fleet/kb-canonical.json at ENTRY level -- only the given ids are added or replaced; every entry already in the file is kept unless this KB holds it as superseded or invalidated, and an entry in the file but not in the KB (or CONFIRMED and current, or merely stale) is never dropped -- in kb_export\'s stable serialization (v3 envelope, id order, ASCII-safe; each merged entry carries its stored source_file_hashes basis). provenance.branch is baseBranch (the sprint\'s target base branch), never the working folder HEAD; baseCommit (the base commit the entries were verified against) is recorded as a Verified-Against trailer on the local commit, never in the file, and the file carries no entry count, so two branches that each add entries merge without a text conflict. Then makes a local commit scoped to that one path (identity pm-kb). It NEVER pushes. Re-running with the same ids after resetting to a newer HEAD re-merges at entry level, so a rejected push can be retried with no manual merge. Ids that are unknown, stale, superseded, or not CONFIRMED are SKIPPED (never an error) and reported in skipped with reason not_confirmed_or_unknown. A CONFIRMED id is admitted only if it passes the same basis rule kb_export (scope=project) applies: every cited source file has a recorded per-file hash that matches that file\'s content at the repo\'s HEAD commit (an empty or missing basis, a cited file with no basis key, a file absent or changed at HEAD, or a path that is not repo-relative excludes it; uncommitted edits never change the verdict; a folder that is not a git work tree is refused, never hashed from disk); such an id is SKIPPED with reason basis_mismatch, logged, and any entry already in the bible for it is left unchanged; that skip carries changed_files: [{path, reason}] naming each cited or basis file that changed at HEAD (changed), has no blob at HEAD (absent) or has no stored hash (no_basis) -- a re-verification through kb_promote re-stamps the basis at HEAD. A CONFIRMED id that cites no source file has no checkable basis and is SKIPPED with its own reason no_source_files (never basis_mismatch), also leaving any existing bible entry unchanged. demoted_ids (optional) records DEMOTIONS EXPLICITLY: each id must name a local entry that carries a demoted_at and is now below CONFIRMED (i.e. kb_demote ran on it); any other id -- unknown, never demoted, or since re-promoted to CONFIRMED -- is SKIPPED with reason not_demoted_or_unknown and nothing changes for it. An admitted id is REMOVED from entries and upserted into the bible\'s OPTIONAL top-level demotions array as a tombstone {id, at, reason} carrying the LOCAL row\'s demoted_at as at and reason "demoted" (and does the same, every call, for each bible entry this KB holds as demoted, unless that entry was promoted after the local demotion), so another clone applies the demotion explicitly instead of inferring it from an absence (a clone legitimately holds CONFIRMED entries that were never exported). A demoted tombstone is written only for an id the bible at baseCommit carries (as an entry or a tombstone): a locally demoted entry this branch added (absent from the base) is removed from entries with no tombstone, any other demoted_ids id is SKIPPED with reason not_in_base_bible, and when baseCommit does not resolve or its bible is unreadable no new demoted tombstone is written (such demoted_ids ids are skipped not_in_base_bible, and the result carries base_bible_error naming the read failure) while tombstones already in the file are kept. Tombstones already in the file are PRESERVED by a later commit carrying unrelated ids, and re-committing a demoted-tombstoned id through ids after a re-promotion restores its entry and CLEARS its tombstone. A WITHDRAWN tombstone in the current file (branch-added or merged from the base) is never cleared by ids: such an id is SKIPPED with reason withdrawn_tombstone and its tombstone kept, unless restore_ids undoes that (branch-added) tombstone in the same call. A withdrawn tombstone also outranks a demotion: a demoted_ids id the current file carries a withdrawn tombstone for is SKIPPED with reason withdrawn_tombstone, the every-call demotion rule passes over it, and a demoted tombstone never replaces a withdrawn one (so a later ids re-promotion cannot clear the withdrawal). A demoted tombstone in the current file blocks an ids merge unless the id\'s local trust time is strictly after the tombstone at (a real re-promotion, which clears the tombstone); otherwise the id is SKIPPED with reason demoted_tombstone and the tombstone kept. An id found in both entries and demotions on any call loses its entry (the tombstone wins) and is reported in removed with reason tombstoned. The result entry_count counts entries only -- a tombstone is not an entry. At every call (also with no ids) each bible entry this KB holds as superseded or invalidated is REMOVED and reported in removed as {id, reason} (reason superseded or invalidated); the commit message lists each removal. kb_export never removes entries. Also at every call, each bible entry with no source_file_hashes (carried over from a v1/v2 bible) that this KB holds under the same id, citing the same source files, with a stored basis that passes the same basis rule at HEAD gains that stored basis as its source_file_hashes (only that field changes; an entry that does not qualify is kept unchanged, never dropped); backfilled reports how many, and the commit message names the count. Nothing merged, nothing removed, nothing demotable and nothing backfilled, or an unchanged entry and tombstone set: no write and no commit. The existing bible is the one COMMITTED at HEAD (a hash-verified git blob; none committed reads as an empty bible), never the work-tree file: a work-tree .fleet/kb-canonical.json that differs from HEAD is ignored (logged) and overwritten when the call writes, so a hand edit never reaches the commit; outside a git work tree the file on disk is used. Refuses (throws, file untouched) when that existing bible is unreadable or holds a duplicate id, or when the local commit fails. A FULL or kb_maintainer session records as trusted (for a member kb_import) only the bible blob it committed, and only when HEAD holds exactly the bytes written; no commit, no new trusted blob. withdrawals (optional, [{id, note, evidence_files}]) records WITHDRAWALS carried by this branch: an id the bible holds as an entry, or this KB holds CONFIRMED (not superseded, not a user-directive), is REMOVED from entries and recorded as a tombstone {id, at: now, reason: "withdrawn", note, evidence_files}; the local entry is NOT changed -- other clones apply it only on a kb_import of the merged base bible. Any other id, or one also merged or demoted in the same call, is SKIPPED with reason not_withdrawable. restore_ids (optional) undoes tombstones this branch added: one is removed only when the bible at baseCommit carries none for the id, and the base bible\'s entry for it is re-added byte-identical. Under an http KB provider entry merging is skipped with bible_skipped:true and a reason, never an error (the KB is not read); with no withdrawals and no restore_ids nothing is written or committed, with them only the tombstones are written (a tombstone-only bible is created when absent) and committed. Returns {path, merged, demoted, withdrawn, restored, skipped, removed, entry_count, backfilled, committed, base_bible_error?}; base_bible_error is present only when a rule needed the bible at baseCommit (a demotion gate or a restore) and it could not be read (baseCommit does not resolve, or its bible does not parse) -- the call still fails closed.',
  kb_stats:
    'Read-only KB health aggregation: totals by confidence/type, stale/flagged/superseded counts, retrieval hit_rate (agent-session reads only: an engine read never bumps use_count), promote_ratio, canonical-bible presence/drift, and optional per-symbol coverage. Never bumps use_count/last_accessed (kb_list pattern). Bible drift counts only CONFIRMED entries that pass the project-bible export basis predicate; the rest are reported under bible.not_exportable, and bible.hash_drifted counts committed bible entries whose carried hashes no longer match HEAD. Bible drift is visibility for the machine that owns the KB -- CI cannot see the local kb.sqlite, so there is no CI gate on it. In a MEMBER session over a SQLite project KB the counts describe the member\'s checkout bible; under an http KB provider stats are reported as unsupported (the bible is not used).',
  kb_feedback:
    'Downvote a KB entry that proved wrong in practice: { id, reason, role? }. Marks the entry stale=1 + flagged_for_review=1 and appends an ASCII feedback note "[feedback <ISO>] <validated-role>: <reason>" (CONTENT_CAP respected). NEVER deletes and NEVER touches confidence -- a downvoted CONFIRMED entry stays CONFIRMED-but-stale-flagged; the human resolves it in kb-review, this tool only flags it for that review. Exception: an ACTIVE user-directive is flagged for review but NOT staled (directives outrank agent experience -- the human decides); a pending directive proposal stales normally. Not available in a MEMBER session, under a SQLite or an http KB provider: it returns E-MEMBER-VIEW-READ-ONLY and changes nothing.',
  kb_capabilities:
    'Read-only: what the calling session\'s project KB serves, in the shape of the KB server\'s GET /api/kb/capabilities body {contract, routes, branch_aware, query_filters?, semantic?}. Under an http KB provider it returns the server\'s body as-is (route names this fleet server does not call and extra fields included), except that a malformed query_filters (not an array of strings) or semantic (not a boolean) is dropped and treated as absent (a server without semantic answers kb_query keyword-only); a server without the capabilities route (404/501) yields the default set (every route except demote and withdraw, branch_aware false, no query_filters, semantic false); a partially-typed body fails with E-KB-HTTP-UNSUPPORTED, a 5xx/429 with E-KB-HTTP-UNREACHABLE. Under a SQLite KB it returns the local implementation: contract v1, every route (demote and withdraw included), branch_aware false, query_filters files and symbols, semantic true while embedding is on in this fleet server and false when it is off (APRA_FLEET_KB_EMBED=off or embedding.model none), the same value the fleet kb-server answers (whether the model is ready is reported by fleet_status). Both answers also carry fleet_build {version, bible_rules}: the answering fleet server\'s own version and the integer revision of the bible format / kb_bible_commit rules it implements (a sprint engine refuses to run kb_bible_commit on a member reporting a lower or no revision). Never mutates anything and never bumps use_count.',
  code_graph:
    'Trace the call graph for a symbol. Returns callers and callees across the codebase. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.',
  code_impact:
    'Find what is affected by changes to a symbol. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.',
  code_query:
    'Search the codebase for symbols, patterns, or concepts using natural language or code patterns. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.',
  code_context:
    'Get callers, callees, and execution flows for a symbol. Prefer this over Glob/Grep/file reads for structural questions (symbol lookup, call chains, impact) -- the answer is pre-indexed.',
  code_map:
    'Get the architectural map of a repository: module communities with their key symbols and files, ranked by size. Prefer this over directory listings or file reads when orienting in an unfamiliar codebase -- the answer is pre-indexed.',
  code_flow:
    'Find process flows (entry -> steps -> exit) matching a name or endpoints. Prefer this over manually tracing call chains across files -- the flows are pre-indexed.',
  code_tests:
    'Find the test files and test functions that exercise a symbol (transitive callers, depth 2). Use this to run targeted tests for the code you changed instead of the full suite. Prefer this over Grep for test discovery -- the call graph is pre-indexed.',
  code_reindex:
    'Rebuild the code index of the calling session\'s own repo (runs gitnexus analyze detached; its output is captured to <data>/code-index/<slug>/analyze.log). Returns after the first tick -- outcome "started" (lock held, process alive, output seen), "up-to-date", "starting" (running, no tick yet), "already-running", or "not-started" with a typed reason (npx-not-found, gitnexus-not-found, analyze-failed, spawn-failed, remote-member, gitnexus-too-old, provider-not-supported); every result also carries injectedBlockFiles (agent docs still holding a gitnexus block from an earlier plain analyze run; never edited). Only the gitnexus provider is supported: provider none fails with E-CODE-INTEL-DISABLED, any other provider (e.g. codebase-memory, which manages its own index) gets not-started with reason provider-not-supported naming the provider. Poll code_status for completion.',
  code_status:
    'Report the code index state of the calling session\'s own repo: the last analyze run (phase, result indexed|up-to-date|incomplete|failed, last log line, log path), live readiness (ready|building|interrupted|inconsistent|missing; building = an analyze is live, including one rewriting an existing index, which is never served meanwhile; interrupted = marked incomplete with no analyze running; inconsistent = the gitnexus registry or the fleet record of its last build names a different commit than meta.json, with the reason in inconsistency), the indexed commit, autoReindexPaused (a failed automatic run that paused automatic rebuilds until code_reindex), and injectedBlockFiles / injectedBlockWarning (agent docs still holding a gitnexus block from an earlier plain analyze run). Only the gitnexus provider is supported: provider none fails with E-CODE-INTEL-DISABLED, any other provider gets {outcome: "not-started", reason: "provider-not-supported", provider, indexedCommit: null} instead of gitnexus readiness.',
};

const DESCRIPTIONS = Object.fromEntries(
  Object.entries(BASE_DESCRIPTIONS).map(([tool, text]) => [tool, text + (tool.startsWith('kb_') ? KB_SELF_NOTE : CODE_SELF_NOTE)]),
);

// x-invariant stamping (GENERATOR-DECISION.md section 4): this is the "only
// code that knows which tool a given document came from", so it is this
// script's job -- not postprocess-2020-12.mjs's -- to apply the id -> tool
// mapping from the Applies-to column of that table.
// INV-05 (session-scoped KB, no scope field) applies to EVERY kb_* request and
// is merged in below rather than repeated per tool.
const REQUEST_INVARIANTS_BASE = {
  kb_capture: ['INV-01', 'INV-02', 'INV-03', 'INV-04', 'INV-07'],
  kb_setup: ['INV-06'],
  // INV-08's second half is a request-side guard: "at least one of query, tag
  // or flagged_only MUST be supplied; the handler throws when all three are
  // absent" (src/tools/kb-query.ts). Nothing in the zod schema can express
  // that (D5: no .refine/.superRefine/.transform anywhere in the surface), so
  // it is annotated on the request document too, not just the response.
  kb_query: ['INV-08'],
};
const REQUEST_INVARIANTS = Object.fromEntries(
  KB_MODULES.map(([tool]) => [tool, [...(REQUEST_INVARIANTS_BASE[tool] ?? []), 'INV-05'].sort()]),
);
for (const [tool, ids] of Object.entries(REQUEST_INVARIANTS_BASE)) REQUEST_INVARIANTS[tool] ??= ids;
// INV-09 ("no tool declares a response zod schema; shapes are OBSERVED, not
// authoritative") applies to every response document. INV-08 (kb_query's two
// mutually exclusive response shapes) additionally applies to kb_query's.
const RESPONSE_INVARIANTS_EXTRA = { kb_query: ['INV-08'] };

const ajv = new Ajv2020({ strict: false, validateSchema: true });

function validateOrThrow(tool, kind, doc) {
  const ok = ajv.validateSchema(doc);
  if (!ok) {
    const errors = (ajv.errors ?? []).map((e) => `${e.instancePath} ${e.message}`).join('; ');
    throw new Error(`${tool}.${kind}: emitted document is not metaschema-valid draft-2020-12: ${errors}`);
  }
}

/**
 * Emit one schema document: zod -> jsonSchema7+$defs -> postprocess to
 * 2020-12 -> stamp $id and x-invariant -> validate -> stringify.
 *
 * $defs dedupe, stated explicitly rather than left implicit: zod-to-json-
 * schema's `definitionPath: '$defs'` factors a sub-schema into `$defs` when
 * the SAME zod object (by reference) is visited more than once within one
 * `zodToJsonSchema()` call -- e.g. the recursive-entry case proved in
 * GENERATOR-DECISION.md section 2. `kbScopeFields` (repo_path/repo_remote_url,
 * INVENTORY.md 2.1's scope-field note), the one shape genuinely shared across
 * 15 of the 16 kb_* request schemas, is mixed in via OBJECT SPREAD at each
 * call site in src/tools/*.ts, not by re-using one shared zod object
 * reference. Spread produces 15 structurally-identical but reference-distinct
 * sub-schemas, so there is no single shared sub-schema for the dedupe
 * mechanism to find -- each tool's request document legitimately inlines its
 * own copy. This is a property of how the source schemas are authored, not a
 * gap in this generator: any tool whose zod schema DOES reference the same
 * sub-schema object more than once (recursive shapes, or a future refactor
 * that shares an object reference instead of spreading) is deduped into
 * $defs automatically, with no change needed here.
 */
function buildDoc(tool, kind, zodSchema) {
  const name = `v1-${tool}-${kind}`;
  const raw = zodToJsonSchema(zodSchema, { target: 'jsonSchema7', definitionPath: '$defs', name });
  const normalised = postprocessTo2020_12(raw);
  const { $schema, ...rest } = normalised;

  const invariants =
    kind === 'request'
      ? REQUEST_INVARIANTS[tool] ?? []
      : ['INV-09', ...(RESPONSE_INVARIANTS_EXTRA[tool] ?? [])];

  // Fixed key order: $schema, $id, [x-invariant], then the rest of the
  // postprocessed document (unchanged order) -- this is what keeps two
  // consecutive runs byte-identical.
  const doc = { $schema, $id: `${ID_BASE}/${tool}.${kind}.json#` };
  if (invariants.length > 0) doc['x-invariant'] = invariants;
  Object.assign(doc, rest);

  validateOrThrow(tool, kind, doc);
  return doc;
}

function writeDoc(tool, kind, doc) {
  return emit(SCHEMAS_DIR, `${tool}.${kind}.json`, doc);
}

/**
 * Load taxonomy.json (T1.3.2, sole source of truth for the error code set)
 * itself, parsed once so both loadProjectableCodes() and the AC5(a) absence
 * scan (checkDirectiveActivationAbsence) work from the exact same parse.
 */
function loadTaxonomy() {
  return JSON.parse(readFileSync(TAXONOMY_PATH, 'utf8'));
}

/**
 * Flatten a parsed taxonomy.json into the ordered list of PROJECTABLE codes
 * -- this task (T1.3.3) does not decide the code set, only projects it.
 *
 * AC1's definition is an ALLOWLIST ("surfaced is thrown or response-field"),
 * not the denylist ("surfaced is not silent") this used to test: those two
 * are equivalent ONLY as long as taxonomy.json's `_meta.surfaced_enum` stays
 * closed at exactly {thrown, response-field, silent}. Coding the allowlist
 * directly, and throwing on any other value, means a future fourth enum
 * value fails loudly here instead of being silently over-projected into both
 * wire projections.
 *
 * `excluded_from_closed_set` codes are never in `groups`, so they are already
 * absent from this list without any extra filtering (directive-activation
 * absence, taxonomy.json `_meta.directive_activation_absence`).
 *
 * Order is the taxonomy file's own group/array order (JSON object key order
 * is preserved by JSON.parse, and taxonomy.json is a static committed file),
 * so this list -- and everything derived from it -- is deterministic across
 * runs without any sort step of its own.
 */
function loadProjectableCodes(taxonomy) {
  const codes = [];
  for (const [group, body] of Object.entries(taxonomy.groups)) {
    body.codes.forEach((entry) => {
      if (entry.surfaced !== 'thrown' && entry.surfaced !== 'response-field') {
        if (entry.surfaced !== 'silent') {
          throw new Error(
            `${entry.code}: unrecognised surfaced value "${entry.surfaced}" -- taxonomy.json ` +
              '_meta.surfaced_enum only defines thrown, response-field, silent; add support here before generating',
          );
        }
        return;
      }
      if (entry.$anchor !== entry.code) {
        throw new Error(
          `${entry.code}: taxonomy.json entry has $anchor "${entry.$anchor}" -- every groups code must carry ` +
            '$anchor equal to its code (taxonomy.json _meta.ref_rule), because projections reference codes by id',
        );
      }
      const tools = [...new Set(entry.raising_methods.map((m) => m.tool))];
      codes.push({ code: entry.code, group, meaning: entry.meaning, tools });
    });
  }
  return codes;
}

/**
 * AC5(a) / AC7: a literal-string absence search over the generated bindings/
 * documents for every taxonomy.json `excluded_from_closed_set` code (the
 * three CLI-only directive-activation codes today). Driven off taxonomy.json
 * itself rather than a hardcoded list, so a future addition/removal from
 * excluded_from_closed_set is picked up automatically. Runs against the
 * SAME in-memory documents `emit()` would write -- not whatever happens to
 * already be on disk -- so this check reflects what this run of the
 * generator actually produces, and (--check mode) is exercised by the same
 * single `contract:check` command AC7 requires.
 */
function checkDirectiveActivationAbsence(taxonomy, bindingDocs, openApiDoc) {
  const excludedCodes = (taxonomy.excluded_from_closed_set?.codes ?? []).map((entry) => entry.code);
  const documents = [
    ...bindingDocs.map((doc) => [`bindings/mcp/${doc.name}.json`, doc]),
    ['bindings/openapi/openapi.yaml', openApiDoc],
  ];
  for (const [label, doc] of documents) {
    const content = JSON.stringify(doc, null, 2);
    for (const code of excludedCodes) {
      if (content.includes(code)) {
        MISMATCHES.push(`directive-activation absence: excluded code ${code} found in ${label}`);
      }
    }
  }
}

/**
 * The taxonomy.json reference URI for one projectable code -- a plain-name
 * fragment (the code's own `$anchor` in taxonomy.json, which always equals its
 * `code` string; see taxonomy.json `_meta.ref_rule`) appended to
 * TAXONOMY_ID_BASE. This is how both projections point AT taxonomy.json's own
 * entry. The reference is BY ID, never a positional JSON Pointer
 * (#/groups/<group>/codes/<index>): a positional pointer silently changes
 * meaning when a code is inserted mid-array, whereas an id reference keeps
 * meaning the same code under any insertion, removal or reorder.
 * loadProjectableCodes refuses an entry whose `$anchor` is missing or differs
 * from its code, so the fragment always resolves.
 */
function taxonomyCodeRef(entry) {
  return `${TAXONOMY_ID_BASE}#${entry.code}`;
}

/**
 * Build one MCP binding definition for a tool (T1.2.3). Naming and ref scheme
 * are hand-recorded in memory-contract/v1/tests/BINDING-SCHEME.md -- this
 * function is the implementation of that recorded decision, not a second
 * place the decision is made. Fixed key order ($id, name, description,
 * request, response) keeps two consecutive runs byte-identical.
 *
 * Deliberately NOT itself declared as a JSON Schema document ($schema is
 * omitted): a binding definition does not validate instances, it is a
 * manifest that REFERENCES the two schema documents that do, so stamping a
 * dialect on it would misstate what it is (see BINDING-SCHEME.md).
 *
 * T1.3.3 addition: `errors`, a fixed-order array of bare `{ $ref }` pointers
 * (same no-inlined-body convention as `request`/`response` above) at
 * taxonomy.json entries for every PROJECTABLE code this tool's raising_methods
 * name it under (see loadProjectableCodes/taxonomyCodeRef). A tool that raises
 * no projectable code still gets the key, as an empty array -- so every
 * binding document has the same key set and `--check`'s byte-diff stays
 * meaningful. Order follows taxonomy.json's own group/array order, never the
 * DESCRIPTIONS/roster order, so re-ordering KB_MODULES/CODE_EXPORTS can never
 * change this array's content.
 */
function buildBindingDoc(tool, projectableCodes) {
  const description = DESCRIPTIONS[tool];
  if (!description) {
    throw new Error(`${tool}: no registration description recorded in DESCRIPTIONS -- add it before generating`);
  }
  const errors = projectableCodes
    .filter((entry) => entry.tools.includes(tool))
    .map((entry) => ({ $ref: taxonomyCodeRef(entry) }));
  return {
    $id: `${BINDINGS_ID_BASE}/${tool}.json#`,
    name: tool,
    description,
    request: { $ref: `${ID_BASE}/${tool}.request.json#` },
    response: { $ref: `${ID_BASE}/${tool}.response.json#` },
    errors,
  };
}

function writeBindingDoc(tool, doc) {
  return emit(BINDINGS_MCP_DIR, `${tool}.json`, doc);
}

/**
 * Build bindings/openapi/openapi.yaml (T1.3.3): the OpenAPI RFC 9457 Problem
 * Details projection of taxonomy.json's closed error-code set. This is the
 * file's ONLY producer -- T1.1.1 created bindings/openapi/ as an empty
 * directory (see BINDING-SCHEME.md section 1), and this task fills it through
 * contract:generate rather than hand-authoring it, so a second producer of the
 * same path never exists (the exact two-producer hazard BINDING-SCHEME.md's
 * header note names for openapi.yaml specifically).
 *
 * CRITICAL, carried verbatim from taxonomy.json's `_meta.directive_activation_
 * absence`: this document names NO path, code or shape for directive
 * activation. `paths` is the fixed empty object `{}` -- the quarantine is
 * expressed by the absence of any path at all, not by a 403 on one.
 *
 * Content, not filename, decides the format here: the document below is
 * emitted through the same `emit()` (JSON.stringify, sorted/fixed key order,
 * trailing newline) as every other generated file in this script, for the
 * same byte-stability/idempotency guarantee `contract:check` relies on. A
 * JSON document is valid YAML 1.2 (YAML's flow-mapping grammar is a superset
 * of JSON), so `openapi.yaml` parses correctly under any RFC 9457/OpenAPI YAML
 * tooling while staying on the exact same deterministic emit path as
 * `schemas/` and `bindings/mcp/` -- no second serializer, no YAML-specific
 * dependency, no risk of the JSON and YAML copies drifting from each other.
 *
 * `x-error-catalog` carries the "one type URI, title and HTTP status per
 * code" the acceptance criteria ask for, one entry per PROJECTABLE taxonomy
 * code (see loadProjectableCodes): `type` is the taxonomy.json reference URI
 * itself (RFC 9457 already requires `type` to be a URI identifying the
 * problem; reusing taxonomyCodeRef for it is what "references taxonomy.json
 * rather than restating code strings" means here -- the identifier is a
 * structural pointer, not a hand-typed copy of the code string), `title` is
 * the code's own `meaning` text (read from taxonomy.json, not re-authored),
 * and `status` is this task's GROUP_HTTP_STATUS mapping.
 *
 * `components.schemas.ProblemDetails` is the reusable RFC 9457 shape every
 * catalog entry conforms to; kept generic (no enum of code strings) so it
 * stays valid regardless of which codes taxonomy.json adds or removes later.
 */
function buildOpenApiDoc(projectableCodes) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'apra-fleet memory-contract v1 -- error catalog',
      version: '1.1.0',
      description:
        'RFC 9457 Problem Details projection of memory-contract/v1/taxonomy.json (the closed error-code set; source of truth, not restated here). ' +
        'Generated by memory-contract/v1/generate-contract.mjs (contract:generate) -- do not hand-edit. ' +
        'This document intentionally declares zero paths: it exists to carry the error catalog, not a route surface, and per taxonomy.json ' +
        '_meta.directive_activation_absence it names no path, code, or shape for directive activation (approve/reject/activate a user-directive is CLI-only).',
    },
    paths: {},
    components: {
      schemas: {
        ProblemDetails: {
          $id: `${OPENAPI_ID_BASE}/openapi.yaml#/components/schemas/ProblemDetails`,
          type: 'object',
          description: 'RFC 9457 (application/problem+json) Problem Details shape.',
          properties: {
            type: { type: 'string', format: 'uri-reference', description: 'A URI identifying the problem type -- for this catalog, a taxonomy.json reference (see x-error-catalog).' },
            title: { type: 'string', description: "Short human-readable summary of the problem type, taken from the taxonomy.json code's meaning." },
            status: { type: 'integer', description: 'The HTTP status code for this occurrence of the problem.' },
          },
          required: ['type', 'title', 'status'],
        },
      },
    },
    'x-error-catalog': projectableCodes.map((entry) => ({
      type: taxonomyCodeRef(entry),
      title: entry.meaning,
      status: GROUP_HTTP_STATUS[entry.group],
    })),
  };
}

function writeOpenApiDoc(doc) {
  return emit(BINDINGS_OPENAPI_DIR, 'openapi.yaml', doc);
}

// --- write-or-check primitive -----------------------------------------------
//
// In normal mode, emit() writes the file. In --check mode, it writes nothing
// and instead records a mismatch (missing file, or content that differs byte-
// for-byte from what generation would produce now) into MISMATCHES, so main()
// can report every mismatch at once and exit nonzero -- rather than stopping
// at the first one.
const MISMATCHES = [];

function emit(dir, filename, doc) {
  const filePath = path.join(dir, filename);
  const content = `${JSON.stringify(doc, null, 2)}\n`;
  if (CHECK_MODE) {
    let existing = null;
    try {
      existing = readFileSync(filePath, 'utf8');
    } catch {
      existing = null;
    }
    if (existing === null) {
      MISMATCHES.push(`${filePath}: MISSING (would be created)`);
    } else if (existing !== content) {
      MISMATCHES.push(`${filePath}: CONTENT DIFFERS from what generation produces now`);
    }
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, content, 'utf8');
  }
  return filePath;
}

/**
 * Parity check (--check mode only): every file actually present under `dir`
 * must be one of `expectedNames` -- an extra/stray file is as much a parity
 * violation as a missing one (acceptance: "no extras, no gaps").
 */
function checkNoExtraFiles(dir, expectedNames) {
  let present;
  try {
    present = readdirSync(dir);
  } catch {
    present = [];
  }
  const expected = new Set(expectedNames);
  for (const name of present) {
    if (name === '.gitkeep') continue;
    if (!expected.has(name)) {
      MISMATCHES.push(`${path.join(dir, name)}: EXTRA (not produced by generation, no matching tool)`);
    }
  }
}

async function loadRequestSchemas() {
  const entries = [];
  for (const [tool, file, exportName] of KB_MODULES) {
    const modUrl = pathToFileURL(path.join(DIST_TOOLS_DIR, file)).href;
    const mod = await import(modUrl);
    entries.push([tool, mod[exportName]]);
  }
  const codeUrl = pathToFileURL(path.join(DIST_TOOLS_DIR, 'code-intelligence.js')).href;
  const code = await import(codeUrl);
  for (const [tool, exportName] of CODE_EXPORTS) entries.push([tool, code[exportName]]);
  return entries;
}

async function main() {
  const entries = await loadRequestSchemas();
  if (entries.length !== EXPECTED_TOOL_COUNT) {
    throw new Error(
      `expected ${EXPECTED_TOOL_COUNT} tools per INVENTORY.md, loaded ${entries.length} -- ` +
        'did the tool roster change without updating this script and INVENTORY.md together?',
    );
  }

  // T1.3.3: the ordered, PROJECTABLE (non-silent) slice of taxonomy.json's
  // closed error-code set -- the single computation both projections below
  // are built from, so they can never disagree with each other about which
  // codes exist.
  const taxonomy = loadTaxonomy();
  const projectableCodes = loadProjectableCodes(taxonomy);

  let written = 0;
  const expectedSchemaFiles = [];
  const expectedBindingFiles = [];
  const bindingDocs = [];
  for (const [tool, zodRequestSchema] of entries) {
    if (!zodRequestSchema) {
      throw new Error(`${tool}: request schema export missing from dist/tools -- run "npm run build" first`);
    }
    const requestDoc = buildDoc(tool, 'request', zodRequestSchema);
    writeDoc(tool, 'request', requestDoc);
    expectedSchemaFiles.push(`${tool}.request.json`);
    written += 1;

    const responseDoc = buildDoc(tool, 'response', responseSchema(tool));
    writeDoc(tool, 'response', responseDoc);
    expectedSchemaFiles.push(`${tool}.response.json`);
    written += 1;

    // T1.2.3/T1.3.3: one MCP binding definition per tool, ref-ing the schema
    // pair above plus (T1.3.3) the taxonomy.json error codes it can raise.
    const bindingDoc = buildBindingDoc(tool, projectableCodes);
    writeBindingDoc(tool, bindingDoc);
    bindingDocs.push(bindingDoc);
    expectedBindingFiles.push(`${tool}.json`);
    written += 1;
  }

  // T1.3.3: the OpenAPI RFC 9457 projection of the same closed code set.
  const openApiDoc = buildOpenApiDoc(projectableCodes);
  writeOpenApiDoc(openApiDoc);
  written += 1;

  if (CHECK_MODE) {
    // Three-way parity (acceptance criteria): registered tool <-> exactly one
    // bindings/mcp definition <-> one request/response schema pair. `entries`
    // is the hardcoded KB_MODULES/CODE_EXPORTS roster (validated against
    // EXPECTED_TOOL_COUNT above), NOT the live tool-registry.ts -- so the
    // check below is no extras, no gaps between that roster and the emitted
    // schema/binding files (catches deletions and strays, NOT a newly
    // registered tool). The registered-tool set-equality leg lives in
    // tests/memory-contract-roster-guard.test.ts.
    checkNoExtraFiles(SCHEMAS_DIR, expectedSchemaFiles);
    checkNoExtraFiles(BINDINGS_MCP_DIR, expectedBindingFiles);
    checkNoExtraFiles(BINDINGS_OPENAPI_DIR, ['openapi.yaml']);

    // T1.3.3 taxonomy-to-projection parity, in both directions (acceptance
    // criteria: "no code without a projection, no projected code absent from
    // taxonomy.json"), demonstrable by this same single `--check` command so
    // T1.5.1 can wrap it as a CI assertion.
    const expectedRefs = new Set(projectableCodes.map((entry) => taxonomyCodeRef(entry)));
    const catalogRefs = new Set(openApiDoc['x-error-catalog'].map((entry) => entry.type));
    const bindingRefs = new Set(bindingDocs.flatMap((doc) => doc.errors.map((e) => e.$ref)));

    for (const ref of expectedRefs) {
      if (!catalogRefs.has(ref)) {
        MISMATCHES.push(`taxonomy-to-projection parity: ${ref} missing from bindings/openapi/openapi.yaml x-error-catalog`);
      }
      if (!bindingRefs.has(ref)) {
        MISMATCHES.push(`taxonomy-to-projection parity: ${ref} missing from every bindings/mcp/*.json errors array`);
      }
    }
    for (const ref of catalogRefs) {
      if (!expectedRefs.has(ref)) {
        MISMATCHES.push(`taxonomy-to-projection parity: bindings/openapi/openapi.yaml x-error-catalog cites ${ref}, absent from taxonomy.json's projectable codes`);
      }
    }
    for (const ref of bindingRefs) {
      if (!expectedRefs.has(ref)) {
        MISMATCHES.push(`taxonomy-to-projection parity: a bindings/mcp/*.json errors array cites ${ref}, absent from taxonomy.json's projectable codes`);
      }
    }

    // AC5(a) / AC7: directive-activation absence search, part of the same
    // single contract:check command.
    checkDirectiveActivationAbsence(taxonomy, bindingDocs, openApiDoc);

    if (MISMATCHES.length > 0) {
      console.error(`contract:generate --check: ${MISMATCHES.length} mismatch(es):`);
      for (const m of MISMATCHES) console.error(`  - ${m}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `contract:generate --check: OK -- ${entries.length} tools, ${expectedSchemaFiles.length} schema files, ` +
        `${expectedBindingFiles.length} binding files, 1 openapi file, ${projectableCodes.length} projectable ` +
        'taxonomy codes, all match and cross-reference cleanly.',
    );
    return;
  }

  console.log(
    `contract:generate: wrote ${written} files (${entries.length} tools x [request, response, binding], plus 1 openapi.yaml) -- ` +
      `${expectedSchemaFiles.length} schema files to ${SCHEMAS_DIR}, ${expectedBindingFiles.length} binding files to ${BINDINGS_MCP_DIR}, ` +
      `1 openapi file to ${BINDINGS_OPENAPI_DIR} (${projectableCodes.length} projectable taxonomy codes).`,
  );
}

// Export the roster for test consumption (my-beads-db-27m.39: a roster-drift
// test needs to read the SAME KB_MODULES/CODE_EXPORTS this script generates
// from, not a fourth hand-copied list). Guarded below so importing this
// module for its exports does not also run main() as a side effect.
export { KB_MODULES, CODE_EXPORTS, SCHEMAS_DIR, BINDINGS_MCP_DIR };

// Only run when invoked directly (`node generate-contract.mjs[.--check]`),
// not when imported as a module (e.g. by a test reading the exports above).
const isMainModule = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMainModule) {
  main().catch((err) => {
    console.error('contract:generate failed:', err);
    process.exitCode = 1;
  });
}
