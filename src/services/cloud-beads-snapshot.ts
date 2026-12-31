/**
 * The cloud beads snapshot (docs: the cloud contract "Beads snapshots"), pure
 * parts: parse a `bd export` (JSONL), keep one project's backlog (its
 * prefix, never a longer sibling prefix), replace known secrets (best effort:
 * secrets do not belong in beads), build the gzipped
 * fleet-beads-snapshot/1 body with its hashes, and the upload throttle.
 *
 * Nothing here runs a command, touches a file or sends a request
 * (cloud-beads-sync.ts does).
 */
import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { knownSecretForms, redactTokenShapes } from '../utils/redact-known-secrets.js';

export const SNAPSHOT_SCHEMA = 'fleet-beads-snapshot/1';
/** The cloud's limits: over any of them nothing is uploaded and the state is too_large (never truncated). */
export const MAX_SNAPSHOT_GZIP_BYTES = 16 * 1024 * 1024;
export const MAX_SNAPSHOT_RAW_BYTES = 64 * 1024 * 1024;
export const MAX_SNAPSHOT_ISSUES = 20000;
/** A project's beads prefix, as the cloud stores it. */
export const BEADS_PREFIX_RE = /^[A-Za-z0-9._-]{1,32}$/;
/** What replaces a secret in the snapshot text. */
export const SNAPSHOT_REDACTION = '[redacted]';
/** Shorter values are not redacted by value (they would mangle ordinary text); token shapes still are. */
const MIN_REDACT_LENGTH = 8;

/** How long the redaction holds the server at a stretch; one issue is not divided. */
const SLICE_MS = 20;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The id test of the contract: `^<prefix>-[A-Za-z0-9]+(\.[0-9]+)*$`, and no
 * longer sibling prefix (another project on the same beads repository) that
 * also matches. So the prefix `foo` never takes `foo-bar-x1` while `foo-bar`
 * is a sibling.
 */
export function idMatcher(prefix: string, siblingPrefixes: readonly string[]): (id: unknown) => boolean {
  const own = new RegExp(`^${escapeRe(prefix)}-[A-Za-z0-9]+(\\.[0-9]+)*$`);
  const longer = siblingPrefixes
    .filter((p) => typeof p === 'string' && p.length > prefix.length && BEADS_PREFIX_RE.test(p))
    .map((p) => new RegExp(`^${escapeRe(p)}-[A-Za-z0-9]+(\\.[0-9]+)*$`));
  return (id) => typeof id === 'string' && own.test(id) && !longer.some((re) => re.test(id));
}

export type ParsedExport = { ok: true; rows: Record<string, unknown>[] } | { ok: false; reason: string };

/**
 * `bd export` stdout -> rows. Lines that do not start with `{` are skipped
 * (a shell banner before the output); a line that starts with `{` and does
 * not parse fails the whole export, so a broken export is never uploaded as
 * a smaller backlog. Rows of another record type (memories, infrastructure
 * beads) are dropped: only `_type` "issue" (or no `_type`) is kept.
 */
export function parseExport(stdout: string): ParsedExport {
  const rows: Record<string, unknown>[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { return { ok: false, reason: 'export_unreadable' }; }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: false, reason: 'export_unreadable' };
    const r = row as Record<string, unknown>;
    if (r._type !== undefined && r._type !== 'issue') continue;
    if (typeof r.id !== 'string') continue;
    rows.push(r);
  }
  return { ok: true, rows };
}

/** The prefix of an issue id (`<prefix>-<suffix>`), or null. */
export function prefixOf(id: string): string | null {
  const m = /^(.+)-[A-Za-z0-9]+(\.[0-9]+)*$/.exec(id);
  return m && BEADS_PREFIX_RE.test(m[1]) ? m[1] : null;
}

/** The prefixes found in an export with their counts, most first, at most 50 (names and counts only). */
export function prefixesFound(rows: Record<string, unknown>[]): { prefix: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const p = typeof r.id === 'string' ? prefixOf(r.id) : null;
    if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([prefix, count]) => ({ prefix, count }))
    .sort((a, b) => b.count - a.count || (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0))
    .slice(0, 50);
}

/**
 * Every string inside `v` with secrets replaced: the given secret values
 * (`forms`: every encoded form of each, longest first, worked out once for
 * the whole backlog) and the known token shapes (redactTokenShapes). Returns the new
 * value and how many strings changed.
 */
function redactDeep(v: unknown, forms: string[], counter: { n: number }): unknown {
  if (typeof v === 'string') {
    let out = v;
    for (const f of forms) if (out.includes(f)) out = out.split(f).join(SNAPSHOT_REDACTION);
    out = redactTokenShapes(out, SNAPSHOT_REDACTION);
    if (out !== v) counter.n++;
    return out;
  }
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, forms, counter));
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = redactDeep(x, forms, counter);
    return o;
  }
  return v;
}

export interface FilteredBacklog {
  issues: Record<string, unknown>[];
  /** How many strings had a secret replaced (a count only; never what). */
  redacted: number;
}

/**
 * One project's backlog from the export rows: the ids the prefix owns
 * (idMatcher), each dependency edge to an issue outside them reduced to the
 * ids and its type, and known secrets replaced in every string. Sorted by id in
 * code point order (deterministic on every machine; the cloud treats the
 * hash as opaque). A large backlog takes seconds: between two issues the
 * server gets to its other work.
 */
export async function projectBacklog(rows: Record<string, unknown>[], prefix: string, siblingPrefixes: readonly string[], secretValues: readonly string[]): Promise<FilteredBacklog> {
  const mine = idMatcher(prefix, siblingPrefixes);
  const forms = knownSecretForms(secretValues.filter((s) => typeof s === 'string' && s.length >= MIN_REDACT_LENGTH));
  const counter = { n: 0 };
  let since = performance.now();
  const issues: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!mine(row.id)) continue;
    if (performance.now() - since > SLICE_MS) { await new Promise<void>((go) => { setImmediate(go); }); since = performance.now(); }
    const copy: Record<string, unknown> = { ...row };
    if (Array.isArray(copy.dependencies)) {
      copy.dependencies = copy.dependencies.map((d) => {
        if (!d || typeof d !== 'object') return d;
        const e = d as Record<string, unknown>;
        if (mine(e.depends_on_id) && mine(e.issue_id)) return e;
        // An edge out of this project keeps only the ids and its type.
        return { issue_id: e.issue_id, depends_on_id: e.depends_on_id, ...(typeof e.type === 'string' ? { type: e.type } : {}) };
      });
    }
    issues.push(redactDeep(copy, forms, counter) as Record<string, unknown>);
  }
  issues.sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return { issues, redacted: counter.n };
}

export interface SnapshotMeta {
  prefix: string;
  generation: number;
  exportedAt: string;
  remoteTip: string;
  bdVersion: string;
}

export interface BuiltSnapshot {
  gz: Buffer;
  /** sha256 hex of JSON.stringify(issues), issues sorted by id. */
  contentHash: string;
  /** base64 sha256 of the gzipped bytes (x-amz-checksum-sha256). */
  checksumSha256: string;
  bytes: number;
  issueCount: number;
  meta: SnapshotMeta;
}

export type BuildResult = { ok: true; snapshot: BuiltSnapshot } | { ok: false; reason: 'too_large'; detail: string };

/** The content hash alone (what the throttle compares). */
export function contentHashOf(issues: Record<string, unknown>[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(issues)).digest('hex');
}

/** Builds the gzipped body. Over a cloud limit: too_large, nothing built (never truncated). */
export function buildSnapshot(issues: Record<string, unknown>[], meta: SnapshotMeta): BuildResult {
  if (issues.length > MAX_SNAPSHOT_ISSUES) return { ok: false, reason: 'too_large', detail: `${issues.length} issues (limit ${MAX_SNAPSHOT_ISSUES})` };
  const contentHash = contentHashOf(issues);
  const body = {
    schema: SNAPSHOT_SCHEMA,
    prefix: meta.prefix,
    generation: meta.generation,
    exportedAt: meta.exportedAt,
    remoteTip: meta.remoteTip,
    bdVersion: meta.bdVersion,
    issueCount: issues.length,
    contentHash,
    issues,
  };
  const raw = Buffer.from(JSON.stringify(body), 'utf-8');
  if (raw.length > MAX_SNAPSHOT_RAW_BYTES) return { ok: false, reason: 'too_large', detail: `${raw.length} bytes raw (limit ${MAX_SNAPSHOT_RAW_BYTES})` };
  const gz = gzipSync(raw);
  if (gz.length > MAX_SNAPSHOT_GZIP_BYTES) return { ok: false, reason: 'too_large', detail: `${gz.length} bytes gzipped (limit ${MAX_SNAPSHOT_GZIP_BYTES})` };
  return {
    ok: true,
    snapshot: { gz, contentHash, checksumSha256: crypto.createHash('sha256').update(gz).digest('base64'), bytes: gz.length, issueCount: issues.length, meta },
  };
}

/** Default and bounds of the minimum upload interval (cloud.beadsMinUploadIntervalSec). */
export const DEFAULT_MIN_UPLOAD_INTERVAL_SEC = 60;
export const MIN_UPLOAD_INTERVAL_MIN_SEC = 15;
export const MIN_UPLOAD_INTERVAL_MAX_SEC = 3600;

/** cloud.beadsMinUploadIntervalSec -> ms: a finite number clamped to 15-3600 s; anything else the default 60 s. */
export function resolveMinUploadIntervalMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MIN_UPLOAD_INTERVAL_SEC * 1000;
  return Math.round(Math.min(MIN_UPLOAD_INTERVAL_MAX_SEC, Math.max(MIN_UPLOAD_INTERVAL_MIN_SEC, raw)) * 1000);
}

export type UploadDecision =
  | { kind: 'same' }
  | { kind: 'upload' }
  | { kind: 'hold'; waitMs: number };

/**
 * The upload rule: upload only when the content hash differs from the last
 * one uploaded for the project AND at least the minimum interval has passed
 * since the last upload. Same hash: nothing (however long it stayed the
 * same; a held upload of other content is cancelled). Different hash inside
 * the interval: hold until it ends.
 */
export function decideUpload(contentHash: string, last: { hash?: string; at?: number }, now: number, minIntervalMs: number): UploadDecision {
  if (last.hash === contentHash) return { kind: 'same' };
  if (last.at === undefined || now < last.at) return { kind: 'upload' };
  const wait = last.at + minIntervalMs - now;
  return wait > 0 ? { kind: 'hold', waitMs: wait } : { kind: 'upload' };
}
