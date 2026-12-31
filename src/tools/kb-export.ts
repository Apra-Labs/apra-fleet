import { z } from 'zod';
import { KB_REMOVED_SCOPE_KEYS_SHAPE } from '../services/knowledge/kb-removed-scope-keys.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getKbProviders } from '../services/knowledge/kb-providers.js';
import { resolveKbAnchor, type KbAnchor } from '../services/knowledge/kb-self.js';
import { logWarn } from '../utils/log-helpers.js';
import { requireSqliteProject } from '../services/knowledge/require-sqlite-project.js';
import { KB_CONFIG_PATH } from '../services/knowledge/kb-config.js';
import type { KbConfigFile } from '../services/knowledge/kb-config.js';
import { filterProjectBibleCandidates } from '../services/knowledge/bible-basis-filter.js';
import { extractBibleDemotions, standingAgainstTombstone, type BibleTombstone } from '../services/knowledge/bible-import.js';
import type { SqliteProvider } from '../services/knowledge/sqlite-provider.js';
import type { KBEntry } from '../services/knowledge/types.js';
import { gitExecutable } from '../os/git-executable.js';

// T3.4 (F8b, D8): export half of the shareable, diffable team bible. Writes
// all CONFIRMED, non-superseded, non-stale project entries to
// <repo>/.fleet/kb-canonical.json. Registered as a real MCP tool (not just an
// exported helper) so any MCP-only caller -- one with no shell/git access --
// can invoke it directly after kb_promote.
// T2.3 (F6a, D5 AMENDED -- USER DIRECTIVE 2026-07-07): the tool itself now
// commits the bible after writing it (see maybeAutoCommitBible below) -- no
// role needs a manual "commit the bible" step. This is code, not agent
// discretion: the export TOOL commits with its own dedicated identity
// (pm-kb), so no role's "no git operations" rule is violated by this
// automatic side effect.
// kb (self): the repo written to is the calling session's own folder -- the
// member's registered work folder for a member session, the server's working
// folder otherwise (src/services/knowledge/kb-self.ts). It is validated (must
// exist, be a git repo with an origin remote) or kb_export refuses with a
// typed E-SELF error; it is never a scope argument.
// T3.3 (F9a, D8): scope param -- 'project' (default, unchanged behavior) reads
// the PROJECT KB and writes .fleet/kb-canonical.json (as before); 'global'
// reads the GLOBAL KB (providers.global -- the shared kb.sqlite at
// ~/.apra-fleet/data/knowledge/global/) and writes
// .fleet/kb-canonical-global.json in the given repo path (in practice the
// apra-fleet platform repo, committed there per D8). Same stable field set,
// same asciiSafeStringify + deterministic id-sorted output, and the same
// auto-commit behavior (T2.3) applies to the global file too.
// Provenance names the TARGET BASE branch: the branch the bible's entries will
// merge into, not the (typically feature) branch the export ran on. baseBranch
// and baseCommit let the caller say so explicitly; when omitted, they fall
// back to the export folder's own HEAD branch and commit. The branch is
// written to provenance.branch; the commit is recorded in the git commit that
// writes the file (a Verified-Against trailer), never in the file itself.
export const kbExportSchema = z.object({
  scope: z.enum(['project', 'global']).optional()
    .describe('project (default, unchanged): export the project KB to .fleet/kb-canonical.json. global: export the GLOBAL KB to .fleet/kb-canonical-global.json in the calling session\'s own repo (in practice the apra-fleet platform repo, committed there so the installer can distribute it -- D8).'),
  baseBranch: z.string().min(1).optional()
    .describe('The target base branch (the branch the entries merge into). Written to provenance.branch. Omitted: the export folder HEAD branch.'),
  baseCommit: z.string().min(1).optional()
    .describe('The base commit the entries were verified against. Recorded as a Verified-Against trailer on the auto-commit, not in the file (a per-file commit line would make every two bible-changing branches conflict). Omitted: the export folder HEAD commit.'),
  // Removed pre-redesign scope keys: declared only so a caller still passing one
  // is refused with E-SCOPE-KEY-REMOVED instead of silently re-scoped.
  ...KB_REMOVED_SCOPE_KEYS_SHAPE,
});

export type KbExportInput = z.infer<typeof kbExportSchema>;

export interface CanonicalEntry {
  id: string;
  type: string;
  title: string;
  summary: string;
  symbols: string[];
  source_files: string[];
  confidence: string;
  updated_at: string;
  /**
   * Bible format v3: the per-file hash basis (repo-relative path -> hash) the
   * entry was admitted against, copied verbatim from the exporting provider's
   * stored basis (SqliteProvider.getSourceFileBases) -- never re-hashed at
   * write time. Keys are sorted so the file stays byte-stable. Absent on an
   * entry carried over from a v1/v2 bible, which has no basis to carry.
   */
  source_file_hashes?: Record<string, string>;
}

/** The bible format version every writer emits. */
export const BIBLE_FORMAT_VERSION = 3 as const;

/**
 * The bible envelope. v3 (current) adds per-entry source_file_hashes; v2 is
 * the same envelope without them. kb_import accepts v3, v2 and the legacy bare
 * array, selecting on Array.isArray -- an older bible must keep importing.
 */
export interface CanonicalBible {
  version: typeof BIBLE_FORMAT_VERSION;
  /**
   * MERGE-FRIENDLY: only the target base branch is written. Two branches that
   * merge into the same base write the same value, so this line never makes a
   * text conflict. A bible written before this change also carries `commit`
   * and `entry_count`; readers ignore both (the entry count is entries.length,
   * the verified commit is recorded in the git commit that wrote the file).
   * They are no longer written because two branches that each add an entry
   * rewrite both lines differently and conflict on every plain git merge.
   */
  provenance: BibleProvenance;
  entries: CanonicalEntry[];
  /**
   * OPTIONAL tombstones {id, at, reason}, sorted by id. v3 only. Absent when the
   * bible carries none, so a reader that does not know the field (and every
   * bible written before it existed) keeps working unchanged.
   */
  demotions?: BibleTombstone[];
}

/**
 * The provenance block as written today: the target base branch only (null
 * when unknown). Legacy keys a reader may still meet (`commit`,
 * `entry_count`) are read-tolerated, never written -- see CanonicalBible.
 */
export interface BibleProvenance {
  branch: string | null;
}

/** The provenance block a bible is written with. One place, so every writer agrees. */
export function bibleProvenance(branch: string | null): BibleProvenance {
  return { branch };
}

/**
 * The git trailer naming the base commit a bible's entries were verified
 * against, appended to the commit that writes the file. Empty when unknown.
 */
export function verifiedAgainstTrailer(commit: string | null | undefined): string {
  return typeof commit === 'string' && commit.length > 0 ? '\n\nVerified-Against: ' + commit : '';
}

/** Entries AND tombstones of a bible already on disk. */
export interface CanonicalBibleDocument {
  entries: CanonicalEntry[];
  demotions: BibleTombstone[];
}

/** A basis map with its keys in sorted order, so serialization is byte-stable. */
function sortedBasis(basis: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(basis).sort()) out[key] = basis[key];
  return out;
}

/**
 * A bible entry with `basis` attached as its source_file_hashes (keys sorted,
 * copied verbatim -- never re-hashed); every other field is left as it is.
 * Used by kb_bible_commit's legacy backfill.
 */
export function withSourceFileHashes(entry: CanonicalEntry, basis: Record<string, string>): CanonicalEntry {
  return { ...entry, source_file_hashes: sortedBasis(basis) };
}

/**
 * Map a KB entry to the bible's stable field set. Shared with kb_bible_commit.
 * `basis` is the entry's STORED per-file hash basis (the one the bible
 * predicate admitted it against); when given and non-empty it is written as
 * source_file_hashes (format v3). Nothing is hashed here.
 */
/**
 * `trustTime` is the row's bible trust time (SqliteProvider.getBibleTrustTimes)
 * when the caller has it, so an entry this clone imported keeps the updated_at
 * its bible carried instead of taking the local import time. null/undefined
 * falls back to promoted_at, then created_at.
 */
export function toCanonicalEntry(e: KBEntry, basis?: Record<string, string> | null, trustTime?: string | null): CanonicalEntry {
  const entry: CanonicalEntry = {
    id: e.id,
    type: e.type,
    title: e.title,
    summary: e.summary,
    symbols: e.symbols,
    source_files: e.source_files,
    confidence: e.confidence,
    updated_at: trustTime || e.promoted_at || e.created_at,
  };
  if (basis && Object.keys(basis).length > 0) entry.source_file_hashes = sortedBasis(basis);
  return entry;
}

/**
 * Duplicate-id guard shared by every bible writer: a bible is keyed by id, so
 * one about to be written with two entries sharing an id is corrupt. Throws
 * (naming the id) BEFORE anything is written, so the file on disk is untouched.
 */
export function assertNoDuplicateBibleIds(entries: Array<{ id?: unknown }>, toolName: string): void {
  const seen = new Set<string>();
  for (const e of entries) {
    const id = String(e.id);
    if (seen.has(id)) {
      throw new Error(toolName + ': refusing to write a bible with duplicate entry id ' + JSON.stringify(id)
        + ' -- the bible is keyed by id; resolve the duplicate in .fleet/kb-canonical.json first');
    }
    seen.add(id);
  }
}

/** Deterministic id ordering so re-exports produce meaningful diffs. */
export function compareById(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The entries of the bible already on disk, in either shape (legacy bare array
 * or v2/v3 envelope). null when the file is absent or unparseable.
 *
 * Entries only, exactly as before: callers that do not care about tombstones are
 * unchanged. readBibleDocument below is the sibling reader for callers that do.
 */
export function readBibleEntries(outPath: string): CanonicalEntry[] | null {
  return readBibleDocument(outPath)?.entries ?? null;
}

/**
 * The entries AND the demotion tombstones of the bible already on disk. Same
 * acceptance as readBibleEntries (both shapes; null when absent or unparseable);
 * a bible with no demotions field yields an empty tombstone list, never a
 * failure.
 */
export function readBibleDocument(outPath: string): CanonicalBibleDocument | null {
  if (!fs.existsSync(outPath)) return null;
  try {
    return parseBibleDocumentText(fs.readFileSync(outPath, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * The same lenient parse as readBibleDocument, of bible text already in hand
 * (e.g. the blob committed at HEAD). null when the text is not a bible in
 * either shape.
 */
export function parseBibleDocumentText(text: string): CanonicalBibleDocument | null {
  try {
    const parsed = JSON.parse(text);
    const existing = Array.isArray(parsed)
      ? parsed
      : (parsed && Array.isArray(parsed.entries) ? parsed.entries : null);
    if (existing === null) return null;
    return { entries: existing as CanonicalEntry[], demotions: extractBibleDemotions(parsed) };
  } catch {
    return null;
  }
}

// Cap for the bible git add/commit: long enough for a slow hook or a loaded
// machine, short enough that a hung git does not block the server for long.
const BIBLE_COMMIT_TIMEOUT_MS = 60_000;

/**
 * PATHSPEC-ONLY commit of the bible file with the dedicated pm-kb identity:
 * git add <path> then a commit scoped to -- <path>, so unrelated staged or
 * dirty working-tree state is never swept in. Throws on any git failure; the
 * caller decides whether that is fatal. Never pushes.
 * The commit runs the repo's own hooks and may take seconds.
 */
export function commitBiblePath(repoPath: string, outPath: string, message: string): void {
  execFileSync(gitExecutable(), ['add', outPath], {
    cwd: repoPath, timeout: BIBLE_COMMIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  execFileSync(
    gitExecutable(),
    ['-c', 'user.name=pm-kb', '-c', 'user.email=kb@pm.local', 'commit', '-m', message, '--', outPath],
    { cwd: repoPath, timeout: BIBLE_COMMIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
}

/**
 * Resolve HEAD, degrading gracefully to null rather than throwing: a repo with
 * no commits yet, a non-repo directory, or a machine without git must still be
 * able to export a bible.
 */
function resolveHeadCommit(repoPath: string): string | null {
  return gitOrNull(repoPath, ['rev-parse', 'HEAD']);
}

function resolveBranch(repoPath: string): string | null {
  return gitOrNull(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

/**
 * True when an existing bible already carries exactly these entries. Compares
 * the ENTRIES only, never the provenance envelope, so a moved HEAD alone never
 * counts as a change. Accepts both bible shapes: a legacy bare array compares
 * equal to the same entries, so upgrading a v1 file in place only happens when
 * its entries actually differ.
 */
function entriesUnchanged(outPath: string, nextEntriesJson: string): boolean {
  if (!fs.existsSync(outPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
    const existing = Array.isArray(parsed)
      ? parsed
      : (parsed && Array.isArray(parsed.entries) ? parsed.entries : null);
    if (existing === null) return false;
    return asciiSafeStringify(existing) === nextEntriesJson;
  } catch {
    return false;
  }
}

function gitOrNull(repoPath: string, args: string[]): string | null {
  if (!isGitRepo(repoPath)) return null;
  try {
    const out = execFileSync(gitExecutable(), args, {
      cwd: repoPath, encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

// ASCII-safe stringify: JSON.stringify already escapes the JSON-mandatory
// characters (quotes, control chars) but leaves ordinary non-ASCII text
// (e.g. an em-dash or accented letter that made it into a captured title or
// summary) as literal UTF-8 bytes. This file is committed under the repo's
// ASCII-only convention, so every UTF-16 code unit above the printable ASCII
// range gets re-escaped as a four-hex-digit unicode escape, one code unit at
// a time via charCodeAt/toString(16). Deliberately avoids putting a literal
// unicode-escape sequence in THIS source file's own text (it must stay
// ASCII too) and avoids template literals -- the pre-commit hook's
// backtick-n/t/r scan false-positives on template-literal escape sequences,
// the same gotcha T2.3's promote() fix worked around.
export function asciiSafeStringify(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  const maxAsciiCode = 127;
  const escapePrefix = String.fromCharCode(92) + 'u'; // backslash + 'u', built at runtime
  let out = '';
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    if (code > maxAsciiCode) {
      let hex = code.toString(16);
      while (hex.length < 4) hex = '0' + hex;
      out += escapePrefix + hex;
    } else {
      out += json.charAt(i);
    }
  }
  return out;
}

// The resolved anchor folder must exist on THIS host: kb_export writes the
// bible file there, so an anchor naming a folder on another host (a remote
// member's work folder) has nothing meaningful to do and must refuse.
export function requireLocalFolder(folder: string, toolName = 'kb_export'): string {
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    throw new Error(toolName + ': repo folder does not exist or is not a directory on this host: ' + folder);
  }
  return folder;
}

// T2.3 (F6a, D5 AMENDED): switch for the auto-commit below, read from the
// same KB config file kb-setup.ts writes (FLEET_DIR/knowledge/config.json),
// under a { bible: { autoCommit?: boolean } } section.
//
// USER DIRECTIVE 2026-08-11: the default is TRUE.
//
// KB-TRUST PHASE 1 (2026-08-03) had set it FALSE, reasoning that kb_import
// preserves a bible's CONFIRMED confidence as its sole exemption from the D1
// clamp -- justified in-code because "the bible is a git-reviewed, human-merged
// artifact" -- and that auto-committing as pm-kb <kb@pm.local>, mid-sprint, on
// a feature branch made that review a bot commit nobody was asked to look at.
//
// The KB audit of 2026-08-11 showed the opposite failure was the real one: with
// the default off, and nothing in the pipeline calling kb_export at all, 1 of 17
// repositories had a bible. Knowledge that never gets written down cannot be
// reviewed either, and an export left uncommitted on one machine is knowledge
// nobody else will ever see. The auto-commit lands as a diff on the sprint's own
// feature branch, which a human reads in that sprint's PR -- review later in the
// loop than Phase 1 wanted, but review nonetheless. The commit remains
// pathspec-scoped to the bible file, keeps its dedicated pm-kb identity, and is
// still NEVER pushed automatically.
//
// Missing file and missing section degrade to the default (TRUE). A MALFORMED
// config still degrades to FALSE: "I could not read your settings" must not be
// the moment the tool starts committing on the team's behalf.

// 'off'      -- explicitly disabled, or the config is unreadable.
// 'default'  -- nobody expressed a preference; commit, but refuse to commit a
//               SHRINKING export (see maybeAutoCommitBible).
// 'explicit' -- the operator set autoCommit:true. A deliberate override: it
//               commits whatever the export produced, shrink included. That is
//               the documented contract the apra-fleet-ong chain test pins.
type AutoCommitMode = 'off' | 'default' | 'explicit';

function autoCommitMode(): AutoCommitMode {
  try {
    if (!fs.existsSync(KB_CONFIG_PATH)) return 'default';
    const raw = JSON.parse(fs.readFileSync(KB_CONFIG_PATH, 'utf-8')) as KbConfigFile;
    const configured = raw.bible?.autoCommit;
    if (configured === true) return 'explicit';
    if (configured === false) return 'off';
    return 'default';
  } catch {
    // Unreadable config only: see the note above on why this one case is
    // conservative regardless of which way the default points.
    return 'off';
  }
}

function autoCommitEnabled(): boolean {
  return autoCommitMode() !== 'off';
}

// The entry count of the bible ALREADY on disk, read before we overwrite it.
// Accepts every shape (legacy bare array, v2/v3 envelope) like entriesUnchanged.
// null means "no comparable prior bible" -- absent file, or unparseable -- in
// which case there is no shrink to detect and the export is a first write.
function bibleEntryCount(outPath: string): number | null {
  if (!fs.existsSync(outPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
    const existing = Array.isArray(parsed)
      ? parsed
      : (parsed && Array.isArray(parsed.entries) ? parsed.entries : null);
    return existing === null ? null : existing.length;
  } catch {
    return null;
  }
}

/** Test seam: the default is a trust decision, so it is asserted directly. */
export function _autoCommitEnabledForTest(): boolean {
  return autoCommitEnabled();
}

export function isGitRepo(repoPath: string): boolean {
  return fs.existsSync(path.join(repoPath, '.git'));
}

// "Content actually changed" (D5): git status --porcelain against the exact
// pathspec, run AFTER the write above. Empty output means the working tree
// already matches HEAD for this one path -- re-exporting an identical bible
// is a no-op, so there is nothing to commit. Any output (modified, or a
// brand-new untracked file on the very first export) means it changed.
export function bibleContentChanged(repoPath: string, outPath: string): boolean {
  const status = execFileSync(gitExecutable(), ['status', '--porcelain', '--', outPath], {
    cwd: repoPath, encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  return status.trim().length > 0;
}

// T2.3 (F6a, D5 AMENDED -- USER DIRECTIVE 2026-07-07): auto-commit the bible
// at export time so the reviewer-verdict -> KB Agent -> promote -> export ->
// COMMIT chain is fully automatic (zero manual steps). PATHSPEC-ONLY: `git
// add <bible-path>` then a commit scoped to `-- <bible-path>` so unrelated
// staged or dirty working-tree state is NEVER swept in, exactly per D5.
// Dedicated identity (pm-kb) -- not the KB Agent's own git-less MCP session.
// Any git failure (not a repo, no git binary, hooks reject, index lock) is
// logged via log-helpers and NON-FATAL: the export itself already succeeded
// by the time this runs, and stays successful regardless of what happens
// here. Push is NOT automatic (D5: rides the existing per-turn sprint pushes).
//
// SHRINK GUARD (added with the 2026-08-11 default flip to ON). apra-fleet-ong
// was exactly this composition: import into a worktree missing cited files ->
// sweep correctly stales them -> export correctly emits only live CONFIRMED ->
// 82 of 97 entries vanish from the COMMITTED artifact other machines import
// from, with no human in the loop. The only thing standing between that
// incident and the team was the default being off, so turning it on without a
// guard would re-open it. Under the DEFAULT, an export that produces fewer
// entries than the bible it is replacing is written to disk but NOT committed:
// the loss lands as a reviewable working-tree diff, which is the outcome the
// off-default was protecting. An explicit autoCommit:true is still an operator
// override and commits the shrink -- documented behavior, not an accident.
function maybeAutoCommitBible(
  repoPath: string,
  outPath: string,
  entryCount: number,
  scope: 'project' | 'global' = 'project',
  previousEntryCount: number | null = null,
  verifiedCommit: string | null = null,
): boolean {
  const mode = autoCommitMode();
  if (mode === 'off') return false;
  if (!isGitRepo(repoPath)) return false;

  if (mode === 'default' && previousEntryCount !== null && entryCount < previousEntryCount) {
    logWarn(
      'kb-export',
      'bible SHRANK from ' + previousEntryCount + ' to ' + entryCount + ' entries -- written to disk but NOT '
      + 'auto-committed. Review the diff and commit it yourself if the loss is intended '
      + '(set { bible: { autoCommit: true } } to commit shrinking exports unattended).',
    );
    return false;
  }

  try {
    if (!bibleContentChanged(repoPath, outPath)) return false;

    const scopeLabel = scope === 'global' ? 'global knowledge bible' : 'knowledge bible';
    const message = 'chore(kb): update ' + scopeLabel + ' -- ' + entryCount + ' confirmed entries'
      + verifiedAgainstTrailer(verifiedCommit);
    commitBiblePath(repoPath, outPath, message);
    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logWarn('kb-export', 'bible auto-commit failed (non-fatal, export still succeeded): ' + reason);
    return false;
  }
}

// Id ordering for the additive project merge, whose existing bible entries are
// raw objects (never re-shaped) and so carry an id of unknown type.
function byId(a: { id?: unknown }, b: { id?: unknown }): number {
  const x = String(a.id);
  const y = String(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Entries of the bible already on disk, as raw objects (never re-shaped, so
 * they are written back byte-for-byte equivalent). Accepts the v2/v3 envelope and
 * the legacy bare array. An absent file is an empty bible. A file that exists
 * but cannot be parsed as either shape THROWS: the project export is additive
 * and must never overwrite (and so silently drop) a bible it cannot read.
 */
function readExistingBibleDocument(
  outPath: string,
): { entries: Array<Record<string, unknown>>; demotions: BibleTombstone[] } {
  if (!fs.existsSync(outPath)) return { entries: [], demotions: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
  } catch (err) {
    throw new Error('kb_export: existing bible is not valid JSON, refusing to overwrite it: ' + outPath
      + ' (' + (err instanceof Error ? err.message : String(err)) + ')');
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown }).entries)
      ? (parsed as { entries: unknown[] }).entries
      : null);
  if (list === null) {
    throw new Error('kb_export: existing bible has no entries array, refusing to overwrite it: ' + outPath);
  }
  return { entries: list as Array<Record<string, unknown>>, demotions: extractBibleDemotions(parsed) };
}


// PROJECT-SCOPE EXPORT: basis filter + additive merge.
//
// Only CONFIRMED (non-superseded, non-stale -- list() already excludes those)
// entries whose per-file hash basis matches the files in repoPath qualify (see
// qualifiesForProjectBible in services/knowledge/bible-basis-filter.ts). A
// member-local KB routinely holds entries about files the exported tree does
// not contain; publishing them would leak them into the committed artifact.
//
// The merge is ADDITIVE: every entry already in the bible is kept exactly as it
// is (curated, possibly human-edited), qualifying entries whose id is not yet
// present are added, and on an id collision the existing bible entry wins.
// Nothing is ever removed by an export -- removal is a human (or reconcile)
// edit of the file. Consequently the project bible never shrinks through this
// path and the shrink guard in maybeAutoCommitBible only matters for global.
//
// No new id to add -> the file is not touched at all (byte-identical,
// provenance untouched) and nothing is committed.
//
// `exported` in the response is the number of entries in the bible as written
// (or as left on disk when nothing was added), not the number newly added.
async function exportProjectBible(
  source: SqliteProvider,
  repoPath: string,
  outPath: string,
  input: KbExportInput,
): Promise<string> {
  const { entries: existing, demotions } = readExistingBibleDocument(outPath);
  const existingIds = new Set(existing.map(e => String(e.id)));
  const tombstones = new Map(demotions.map(d => [d.id, d]));

  const confirmed = await source.list({ confidence: ['CONFIRMED'] });
  // TOMBSTONE GATE, before the basis filter. An id another clone demoted is not
  // re-added just because this clone still holds it CONFIRMED -- that is how a
  // demotion would be silently undone on the next export. The ONE exception is a
  // row standingAgainstTombstone calls 'repromoted' -- the same rule kb_import
  // applies -- so the entry comes back and its tombstone is cleared in the same
  // write.
  const notInBible = confirmed.filter(e => !existingIds.has(e.id));
  const trustTimes = source.getBibleTrustTimes(notInBible.map(e => e.id));
  const newCandidates = notInBible.filter(e => {
    const tombstone = tombstones.get(e.id);
    if (!tombstone) return true;
    return standingAgainstTombstone(trustTimes.get(e.id) ?? null, tombstone.at) === 'repromoted';
  });
  const bases = source.getSourceFileBases(newCandidates.map(e => e.id));
  const qualifying = await filterProjectBibleCandidates(newCandidates, bases, repoPath);

  if (qualifying.length === 0) {
    return JSON.stringify({ exported: existing.length, path: outPath, scope: 'project', committed: false });
  }

  for (const e of qualifying) tombstones.delete(e.id);

  // Each added entry carries the exact stored basis it was just admitted against.
  const merged = [...existing, ...qualifying.map(e => toCanonicalEntry(e, bases.get(e.id), trustTimes.get(e.id)))].sort(byId);
  assertNoDuplicateBibleIds(merged, 'kb_export');
  const nextDemotions = Array.from(tombstones.values()).sort(compareById);
  const bible = {
    version: BIBLE_FORMAT_VERSION,
    // Branch only: a per-file commit or entry count would be a line every
    // branch rewrites differently, so two exports would always conflict.
    provenance: bibleProvenance(input.baseBranch ?? resolveBranch(repoPath)),
    entries: merged,
    // Omitted entirely when there are none, so a bible that never saw a
    // demotion is byte-identical to one written before the field existed.
    ...(nextDemotions.length > 0 ? { demotions: nextDemotions } : {}),
  };
  const fleetDir = path.dirname(outPath);
  if (!fs.existsSync(fleetDir)) fs.mkdirSync(fleetDir, { recursive: true });
  const previousEntryCount = bibleEntryCount(outPath);
  fs.writeFileSync(outPath, asciiSafeStringify(bible) + '\n', 'utf-8');

  const committed = maybeAutoCommitBible(
    repoPath, outPath, merged.length, 'project', previousEntryCount, input.baseCommit ?? resolveHeadCommit(repoPath),
  );
  return JSON.stringify({ exported: merged.length, path: outPath, scope: 'project', committed });
}

export async function kbExport(input: KbExportInput, anchor?: KbAnchor): Promise<string> {
  // kb_export WRITES <folder>/.fleet/kb-canonical.json and git-commits it, so
  // an unreachable folder has no meaningful behaviour left -- it must not
  // proceed. An invalid anchor throws here, before getKbProviders is reached,
  // so no provider is ever anchored somewhere the caller did not mean.
  const resolved = resolveKbAnchor(anchor);
  const repoPath = requireLocalFolder(resolved.folder);
  const scope = input.scope ?? 'project';

  // Read from the SAME repo we are about to write the bible into. Resolving the
  // source from process cwd while writing to repoPath is how repo A's entries
  // used to end up serialised into repo B's committed bible.
  const providers = await getKbProviders(repoPath, resolved.remoteUrl);
  const fleetDir = path.join(repoPath, '.fleet');
  const fileName = scope === 'global' ? 'kb-canonical-global.json' : 'kb-canonical.json';
  const outPath = path.join(fleetDir, fileName);

  if (scope === 'project') {
    return exportProjectBible(requireSqliteProject(providers.project, 'kb_export'), repoPath, outPath, input);
  }

  const entries = await providers.global.list({ confidence: ['CONFIRMED'] });

  // Deterministic ordering by id so re-exports produce meaningful diffs.
  const canonical: CanonicalEntry[] = entries
    .map(e => toCanonicalEntry(e))
    .sort(compareById);

  if (!fs.existsSync(fleetDir)) {
    fs.mkdirSync(fleetDir, { recursive: true });
  }

  // KB-TRUST PHASE 3a: an audit must be able to date the entries against the
  // tree they were verified on. That commit is recorded as a Verified-Against
  // trailer on the auto-commit that writes the file, NOT inside the file: a
  // per-file commit (or entry count) is one line every bible-changing branch
  // rewrites differently, so two such branches would always text-conflict.
  // The entry count is entries.length; truncation shows in the diff itself.
  //
  // THE COMMIT, NOT A TIMESTAMP. Entries are sorted by id above "so re-exports
  // produce meaningful diffs"; an exported_at timestamp would defeat exactly
  // that, producing a diff on every export even when no entry changed.
  //
  // ENTRIES-UNCHANGED IS A NO-OP. When the entry set is unchanged the file is
  // left exactly as it is: no rewrite, no commit.
  assertNoDuplicateBibleIds(canonical, 'kb_export');
  const nextEntriesJson = asciiSafeStringify(canonical);
  if (entriesUnchanged(outPath, nextEntriesJson)) {
    return JSON.stringify({ exported: canonical.length, path: outPath, scope, committed: false });
  }

  const bible: CanonicalBible = {
    version: BIBLE_FORMAT_VERSION,
    provenance: bibleProvenance(input.baseBranch ?? resolveBranch(repoPath)),
    entries: canonical,
  };
  // Read the OUTGOING count before the write below destroys it -- the shrink
  // guard in maybeAutoCommitBible compares against the bible being replaced.
  const previousEntryCount = bibleEntryCount(outPath);
  fs.writeFileSync(outPath, asciiSafeStringify(bible) + '\n', 'utf-8');

  const committed = maybeAutoCommitBible(
    repoPath, outPath, canonical.length, scope, previousEntryCount, input.baseCommit ?? resolveHeadCommit(repoPath),
  );

  return JSON.stringify({ exported: canonical.length, path: outPath, scope, committed });
}
