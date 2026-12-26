// One server log line per kb_* tool call, written from the central tool
// wrapper (tool-registry.ts wrapTool), never per tool.
//
// The line names the tool, the calling member (or none for a FULL session),
// the session kind (member / full), the origin (agent session or engine-origin
// session), the clipped query text (or the files / symbols / tag filter), the
// ids returned (a clipped list plus the total), the outcome (hit / empty for a
// read, ok for a write, error with its code for a failure) and the result
// size in bytes. No entry content, title or summary is ever logged -- ids only
// -- so nothing from the KB or a secret in a query body reaches the log (the
// logger additionally masks secret tokens).
//
// This is a LOG only: it changes no use_count, last_accessed or kb_stats
// number. callerKind() is the small helper a usage-counting change can reuse.
import { getAgent } from '../registry.js';
import { logLine, logWarn } from '../../utils/log-helpers.js';
import { redactRepoFolder } from './repo-folder-redact.js';

/** Longest query text / filter text logged. */
export const KB_LOG_QUERY_MAX = 80;
/** Most ids named in the line; the rest are counted in `total`. */
export const KB_LOG_IDS_MAX = 5;
/** Longest single id logged. */
const KB_LOG_ID_MAX = 40;

export type KbCallerKind = { session: 'member' | 'full'; origin: 'agent' | 'engine' };

/** The caller of a tool call: a member or FULL session, an agent or engine-origin session. */
export function callerKind(sessionMemberId: string | undefined, engineOrigin: boolean): KbCallerKind {
  return { session: sessionMemberId ? 'member' : 'full', origin: engineOrigin ? 'engine' : 'agent' };
}

const READ_TOOLS = new Set(['kb_query', 'kb_list', 'kb_session_prime', 'kb_context']);
/** Result fields that hold lists of entry rows, in lookup order. */
const ROW_LISTS = ['l1_results', 'results', 'top_entries', 'entries'];

function clip(text: unknown, max: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  // A double quote would close the quoted field and let a value forge another.
  const ascii = flat.replace(/[^\x20-\x7e]/g, '?').replace(/"/g, "'");
  return ascii.length > max ? `${ascii.slice(0, Math.max(0, max - 3))}...` : ascii;
}

function listText(v: unknown): string {
  return Array.isArray(v) ? v.map(x => String(x)).join(',') : String(v ?? '');
}

/** The query text or filter that selected the entries, clipped; '' when the call carried none. */
function queryPart(input: unknown): string {
  const a = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof a.query === 'string' && a.query.trim()) parts.push(`query="${clip(a.query, KB_LOG_QUERY_MAX)}"`);
  if (Array.isArray(a.files) && a.files.length) parts.push(`files="${clip(listText(a.files), KB_LOG_QUERY_MAX)}"`);
  if (Array.isArray(a.symbols) && a.symbols.length) parts.push(`symbols="${clip(listText(a.symbols), KB_LOG_QUERY_MAX)}"`);
  if (typeof a.tag === 'string' && a.tag) parts.push(`tag="${clip(a.tag, KB_LOG_QUERY_MAX)}"`);
  if (typeof a.repo_folder === 'string' && a.repo_folder) parts.push(`repo_folder="${clip(redactRepoFolder(a.repo_folder), KB_LOG_QUERY_MAX)}"`);
  return parts.join(' ');
}

/** Ids of the rows a result carries (ids only), and whether it had a recognizable row list. */
function idsOf(resultText: string): { ids: string[]; listed: boolean } {
  let parsed: unknown;
  try { parsed = JSON.parse(resultText); } catch { return { ids: [], listed: false }; }
  if (!parsed || typeof parsed !== 'object') return { ids: [], listed: false };
  const obj = parsed as Record<string, unknown>;
  for (const key of ROW_LISTS) {
    const rows = obj[key];
    if (Array.isArray(rows)) {
      const ids = rows.map(r => (r && typeof r === 'object' ? (r as { id?: unknown }).id : undefined))
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      return { ids, listed: true };
    }
  }
  // kb_context answers {fresh, stale, missing} path lists: count them, name no id.
  const paths = ['fresh', 'stale', 'missing'].filter(k => Array.isArray(obj[k]));
  if (paths.length > 0) return { ids: [], listed: true };
  return { ids: [], listed: false };
}

/** The error code in a failure's text: a typed E-... code, else 'error'. */
export function errorCodeOf(err: unknown): string {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code) return clip(code, 40);
  const text = err instanceof Error ? err.message : String(err ?? '');
  const m = /\bE-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/.exec(text);
  return m ? m[0] : 'error';
}

export interface KbCallRecord {
  toolName: string;
  input: unknown;
  caller: KbCallerKind;
  memberId?: string;
  /** The handler's result text (success, or an isError result's text). */
  resultText?: string;
  /** Set when the call failed: a thrown error or an isError result's text. */
  error?: unknown;
  /** Normalised origin (host/path) of the repository a repo_folder call resolved to; absent otherwise. */
  repository?: string;
  elapsedMs: number;
}

/** The log line for one kb_* call (pure; exported for tests). */
export function formatKbCallLine(r: KbCallRecord, memberName?: string): string {
  const parts = [
    r.toolName,
    `member=${memberName ? clip(memberName, 60) : 'none'}`,
    `session=${r.caller.session}`,
    `origin=${r.caller.origin}`,
  ];
  const q = queryPart(r.input);
  if (q) parts.push(q);
  if (r.repository) parts.push(`repository="${clip(r.repository, 200)}"`);
  if (r.error !== undefined) {
    parts.push(`error=${errorCodeOf(r.error)}`);
  } else {
    const text = r.resultText ?? '';
    const { ids, listed } = idsOf(text);
    if (listed || READ_TOOLS.has(r.toolName)) {
      const shown = ids.slice(0, KB_LOG_IDS_MAX).map(id => clip(id, KB_LOG_ID_MAX));
      if (ids.length > shown.length) shown.push(`+${ids.length - shown.length} more`);
      parts.push(`ids=[${shown.join(',')}]`, `total=${ids.length}`, ids.length > 0 ? 'hit' : 'empty');
    } else {
      parts.push('ok');
    }
    parts.push(`size=${Buffer.byteLength(text, 'utf8')}`);
  }
  parts.push(`elapsed=${r.elapsedMs}ms`);
  return parts.join(' ');
}

/** Write the one line for a kb_* call: info for success, warn for a failure. Never throws. */
export function logKbCall(r: KbCallRecord): void {
  try {
    const agent = r.memberId ? getAgent(r.memberId) : undefined;
    const line = formatKbCallLine(r, agent?.friendlyName);
    const logAgent = agent ? { id: agent.id, friendlyName: agent.friendlyName } : undefined;
    if (r.error !== undefined) logWarn('kb_call', line, logAgent);
    else logLine('kb_call', line, logAgent);
  } catch { /* logging must never fail a tool call */ }
}
