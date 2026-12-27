/**
 * Sprint views, the pure part (cloud contract: docs/api-contract.md "Sprint
 * views"): a fleet-sprint run as the supervisor serves it in, the cloud's
 * state row and run file (schema fleet-sprint-view/1) out. No file, no
 * request, no timer: cloud-sprint-sync.ts does those.
 *
 * What never leaves this module: prompts, command text, command output, log
 * lines, error messages, pause texts, item descriptions, folders, and the
 * replies and notes of every step but one. The exception is the final review:
 * its notes, its reopen reasons, the titles of the items it asks for and its
 * merge assessment leave in the run file (see finalReviewOf), never in the
 * state row. Every text that leaves (those, names, item titles, questions for
 * a person) goes through cleanText. Which single item of a streak is worked on
 * is never told: see itemRows. The complete prompts, replies and log lines,
 * when the workspace keeps them, are files of their own: cloud-sprint-texts.ts.
 * Here only their numbers (`prompts` of an activity row) and `logParts`.
 *
 * A field the engine does not record is left out or null ("not recorded").
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { knownSecretForms, redactTokenShapes } from '../utils/redact-known-secrets.js';

export const RUN_SCHEMA = 'fleet-sprint-view/1';
export const MAX_RUN_GZIP_BYTES = 1024 * 1024;
export const MAX_RUN_RAW_BYTES = 8 * 1024 * 1024;
export const MAX_LIST = 5000;
export const MAX_TITLE = 300;
export const MAX_REASON = 900;
export const MAX_FINAL_NOTES = 8000;
export const MAX_FINAL_TEXT = 500;
export const MAX_FINAL_LIST = 50;
/** The most of one text that is looked at. */
const MAX_SCANNED = 20_000;
const MAX_NAME = 200;
const REDACTED = '[redacted]';
/** Shorter secret values are not replaced by value (they would mangle ordinary text). */
const MIN_SECRET_LENGTH = 8;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const objs = (v: unknown): Obj[] => list(v).filter(isObj);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 1_000_000_000) : null);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === 'string' && x.length > 0);

/** A time (ISO text or epoch ms) as ISO 8601 UTC, or null. */
export function iso(v: unknown): string | null {
  const ms = typeof v === 'number' ? v : typeof v === 'string' && v ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

// ------------------------------------------------------------------ cleaning

export interface CleanContext {
  /** Every form of the known secret values, longest first. */
  secrets: string[];
  /** The OS user's name; null when unknown or too short to look for. */
  user: string | null;
  /** Texts already cleaned: most stay the same from one view to the next. */
  done: Map<string, string | null>;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function prepareClean(secretValues: readonly string[], user: string | null): CleanContext {
  return {
    // Once for all texts: working out the forms again for each title takes long on a large backlog.
    secrets: knownSecretForms(secretValues.flatMap(lineEndVariants)),
    user: user && user.length >= 3 ? user : null,
    done: new Map(),
  };
}

const withLf = (s: string) => s.replace(/\r\n?/g, '\n');

/** A secret as a text may quote it: with either line ends, and without the line breaks around it. */
export function lineEndVariants(secret: string): string[] {
  if (typeof secret !== 'string') return [];
  const lf = withLf(secret);
  const all = [secret, lf, lf.replace(/\n/g, '\r\n'), lf.trim(), lf.trim().replace(/\n/g, '\r\n')];
  return [...new Set(all)].filter((s) => s.length >= MIN_SECRET_LENGTH);
}

/** Cuts between two characters, never inside a surrogate pair. */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/**
 * One text made fit to leave the device (best effort, like the backlog
 * snapshot): known secret values, token shapes, sk- keys, logins in URLs,
 * passwords, e-mail addresses, home folders, the OS user's name and private
 * addresses are replaced; control characters become spaces; then it is cut.
 */
export function cleanText(v: unknown, ctx: CleanContext, max: number, opts: CleanOptions = {}): string | null {
  if (typeof v !== 'string' || v.length === 0) return null;
  const key = `${max}|${opts.lines ? 'l' : ''}${opts.paths ? 'p' : ''}|${v}`;
  const known = ctx.done.get(key);
  if (known !== undefined) return known;
  if (ctx.done.size >= 20_000) ctx.done.clear();
  const out = cleaned(v, ctx, max, opts);
  ctx.done.set(key, out);
  return out;
}

export interface CleanOptions {
  /** Keeps line breaks (\n); every other control character still becomes a space. */
  lines?: boolean;
  /** Also replaces absolute paths outside the home folders (drive letters, network shares, system roots). */
  paths?: boolean;
}

/** A folder name in a path; a name with spaces (at most four words) counts when a separator follows it. */
const PATH_NAME = '[^\\\\/\\s"\'`<>|:*?,;()\\[\\]{}]+';
const PATH_FOLDERS = `(?:${PATH_NAME}(?: ${PATH_NAME}){0,3}[\\\\/]+)*`;
/** After a drive or a share, the last name goes on over words that start a capital (C:\\Users\\Jane Doe); a file name with an extension ends it. */
const LAST_WORDS = `(?:(?<!\\.[A-Za-z0-9]{1,5})(?: [A-Z0-9]${PATH_NAME.slice(0, -1)}*)){0,3}`;
const LOCAL_PATH = new RegExp(
  // C:\..., \\server\share\..., /c/... (Git Bash), /opt/..., ~/..., $HOME/... and %VAR%\...; a repository path (src/a.ts) and a route (/api/x) stay.
  // A file: URL goes whole, and so does a drive or share path with the words of its last name.
  `(?<![A-Za-z])file:/{2,}(?:[A-Za-z]:[\\\\/]*)?${PATH_FOLDERS}(?:${PATH_NAME})?`
  + `|(?:(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]+|(?<![\\\\\\w])\\\\\\\\(?=\\w))${PATH_FOLDERS}(?:${PATH_NAME}${LAST_WORDS})?`
  + `|(?:(?<![\\w.:/-])(?:/[A-Za-z])?/(?:home|Users|root|opt|tmp|var|etc|srv|usr|mnt|media|private|Volumes|data|workspaces?|builds?|runner|Library|Applications|app|__w|nix|code|projects)/|(?<![\\w.:/-])/[a-z]/(?=[^/\\s])|(?<![\\w/])~[\\\\/]+|(?:%[A-Za-z_]+%|\\$\\{?HOME\\}?)[\\\\/]+)`
  + `${PATH_FOLDERS}(?:${PATH_NAME})?`,
  'g',
);

/** From this length on, "..." at the end is taken for a cut and not for the writer's own. */
const CUT_TEXT_MIN = 200;
/** A text that ends with this many first characters of a known secret was cut inside it. */
const MIN_SECRET_START = 6;

/**
 * Replaces the known forms of secrets, also one of which only the beginning is
 * there because the text ends. `flatMax`: the longest text that is also searched
 * for a secret broken over lines (that search keeps an index per character).
 */
export function replaceSecrets(text: string, forms: string[], mask = REDACTED, flatMax = Infinity): string {
  const hits: [number, number][] = [];
  const end = text.endsWith('...') ? text.length - 3 : text.length;
  for (const f of forms) {
    for (let i = text.indexOf(f); i >= 0; i = text.indexOf(f, i + 1)) hits.push([i, i + f.length]);
    for (let n = Math.min(f.length - 1, end); n >= MIN_SECRET_START; n--) {
      if (text.startsWith(f.slice(0, n), end - n)) { hits.push([end - n, end]); break; }
    }
  }
  // A secret of one line that the writer broke over lines: looked for without the breaks.
  if (text.length <= flatMax && text.includes('\n')) {
    const at: number[] = [];
    for (let i = 0; i < text.length; i++) if (text[i] !== '\n') at.push(i);
    const flat = text.replace(/\n/g, '');
    for (const f of forms) {
      for (let i = flat.indexOf(f); i >= 0; i = flat.indexOf(f, i + 1)) hits.push([at[i], at[i + f.length - 1] + 1]);
    }
  }
  if (hits.length === 0) return text;
  // By place, so that a short secret inside a longer one never leaves the rest of the longer.
  hits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let from = 0;
  let to = -1;
  for (const [a, b] of hits) {
    if (a >= to) { out += text.slice(from, a) + mask; to = b; } else to = Math.max(to, b);
    from = to;
  }
  return out + text.slice(from);
}

function cleaned(v: string, ctx: CleanContext, max: number, opts: CleanOptions): string | null {
  // Far over any limit: the tail can never be sent, so it is not scanned. The
  // multi-line texts have their secrets replaced in the whole text first.
  // Secrets and text are compared with the same line ends.
  let s = opts.lines
    ? replaceSecrets(withLf(v), ctx.secrets).slice(0, MAX_SCANNED)
    : replaceSecrets(withLf(v.length > MAX_SCANNED ? v.slice(0, MAX_SCANNED) : v), ctx.secrets);
  // The engine cuts long texts at 400 characters. The last word may be the
  // beginning of a secret or of a token that is not recognised any more.
  if (s.length >= CUT_TEXT_MIN && s.endsWith('...') && !s.endsWith(`${REDACTED}...`)) s = s.replace(/\S+$/, '...');
  s = redactTokenShapes(s, REDACTED);
  if (opts.paths) s = s.replace(LOCAL_PATH, '[path]');
  s = s
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, REDACTED)
    .replace(/([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@]{1,500}@/gi, `$1${REDACTED}@`)
    .replace(/\b(pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, `$1$2${REDACTED}`)
    .replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g, '[e-mail]')
    .replace(/(?:\/(?:home|Users)\/|\b[A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'`:;,)\]}]+/gi, '[home]')
    .replace(/(?<![\w.])\/root(?=\/|\s|$)/g, '[home]')
    .replace(/\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}(?:\.\d{1,3})?\b/g, '[address]')
    .replace(/\bf[cd][0-9a-f]{2}:[0-9a-f:]{2,}/gi, '[address]');
  if (ctx.user) s = s.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRe(ctx.user)}(?![A-Za-z0-9])`, 'gi'), '[user]');
  const controls = opts.lines ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g : /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
  s = s.replace(controls, ' ').trim();
  return s ? cut(s, max) : null;
}

/** A code of the engine (BEADS_SYNC_CONFLICT, member-offline) in plain words; anything that is not a code: null. */
export function codeWords(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(v) ? v.replace(/[_-]+/g, ' ').toLowerCase() : null;
}

// ------------------------------------------------------------------ shapes

export type SprintWord = 'running' | 'pausing' | 'paused' | 'unresponsive' | 'succeeded' | 'failed' | 'stopped' | 'crashed';
export const ENDED: ReadonlySet<SprintWord> = new Set(['succeeded', 'failed', 'stopped', 'crashed']);

/** The state row without generation, seq and run (cloud-sprint-sync.ts adds them). */
export interface SprintRow {
  runId: string;
  cloudRunId: string | null;
  name: string;
  state: SprintWord;
  pause: { kind: 'usage_limit' | 'question' | 'other'; member: null; since: string | null; resumeAt: string | null } | null;
  now: { step: string; cycle: number | null; round: number | null; since: string | null; streak: { name: string; member: string | null; items: number | null } | null } | null;
  items: { done: number; total: number } | null;
  questions: number | null;
  startedAt: string;
  endedAt: string | null;
  cost: { usd: number | null; unknownPrompts: number | null } | null;
  goal: string | null;
  maxCycles: number | null;
  branch: string | null;
  base: string | null;
  result: string | null;
  reason: string | null;
  prUrl: string | null;
}

export interface RunStep { id: string; kind: string; cycle: number | null; round: number | null; startedAt: string; endedAt: string | null; result: 'done' | 'approved' | 'sent_back' | 'failed' | 'part_not_run' | null }
export interface RunItem {
  id: string; title: string; type: string; priority: number;
  state: 'open' | 'given_out' | 'done' | 'deferred' | 'blocked';
  ready: boolean; parent: string | null; waits: string[];
  streak: string | null; order: number | null; tier: string | null; counts: boolean;
  marks: ('sent_back' | 'needs_answer' | 'set_aside')[];
  createdAt: string | null; closedAt: string | null; updatedAt?: string;
}
export type ReasonKind = 'finding' | 'sent_back' | 'new_item' | 'part_failed' | 'part_not_run' | 'left_open' | 'bug' | 'failed';
export interface RunReason { kind: ReasonKind; item: string | null; text: string }
export interface RunActivity {
  id: string; step: string; role: string; streak: string | null; member: string | null; model: string | null;
  startedAt: string; ms: number | null; ok: boolean; outcome: string | null; asked: number; costUsd: number | null;
  tokens: { in: number; out: number; cacheRead: number; cacheWrite: number } | null;
  reasons: RunReason[]; text: { sent: null; received: number | null };
  /** The numbers of the recorded prompts of the row (Sprint texts); left out when none was recorded. */
  prompts?: number[];
}
export interface RunContent {
  schema: typeof RUN_SCHEMA;
  viewId: string;
  truncated: boolean;
  counts: { done: number; total: number };
  steps: RunStep[];
  items: RunItem[];
  activity: RunActivity[];
  finalReview?: RunFinalReview;
  questions: { id: string; item: string | null; question: string; options: string[]; recommendation: string | null; raisedAt: string; answer: string | null }[];
  problems: { step: string | null; at: string; kind: string; text: string }[];
  /** How many parts the sprint's log has (Sprint texts); left out when none was begun. */
  logParts?: number;
  details: {
    why: string | null;
    roots: string[];
    behindBase: null;
    roles: null;
    members: { name: string; agent: string | null; os: null; fleetVersion: null; warnings: { text: string; fix: string | null }[] }[];
    tools: { member: string; role: string; tool: string; calls: number }[];
    database: { prefix?: string };
  };
}

export type MergeAssessmentKey = 'value' | 'risk' | 'defaultPathChanges' | 'blastRadius' | 'upgradeImpact' | 'proof' | 'recommendation' | 'reason';

/** What the final review of a run said, cleaned. */
export interface RunFinalReview {
  /** The engine's verdict; null when the sprint ended before there was one. */
  result: 'approved' | 'failed' | null;
  at: string;
  notes: string | null;
  reopened: { item: string | null; reason: string }[];
  newItems: { title: string; priority: number | null }[];
  mergeAssessment?: Partial<Record<MergeAssessmentKey, string>>;
  /** The engine made the verdict without an answer of a reviewer. */
  made?: 'engine';
  /** A fixed sentence: why the engine failed a sprint that the reviewer passed, or that no result was decided. */
  forced?: string;
  truncated?: true;
}

/** The engine's record of its final verdict (extension "finalReview"): codes only. */
const FORCED_SENTENCES: Record<string, string> = {
  deploy: 'The engine marked the sprint failed because the last deployment did not succeed',
  'verify-block': 'The engine marked the sprint failed because a needed verification could not run',
  'carry-over': 'The engine marked the sprint failed because work at or above the goal priority was carried over',
  'verify-carry-over': 'The engine marked the sprint failed because items still waiting for verification were carried over',
  'red-build': 'The engine marked the sprint failed because the integration test was skipped after a failing build',
  'open-work': 'The engine marked the sprint failed because work at or above the goal priority is still open',
};
export const FORCED_OTHER = 'The engine marked the sprint failed although the final review passed it';
/** The reviewer answered, the sprint ended, and the engine never recorded a final verdict. */
export const FORCED_UNDECIDED = 'The sprint ended before the result of the final review was decided';

/** Why a sprint ended without a pull request (extension "publishPr", or the run's result). */
export const PR_SKIPPED_SENTENCES: Readonly<Record<string, string>> = Object.freeze({
  host: "The repository's host cannot open a pull request",
  remote: "The repository's remote could not be read, so no pull request was opened",
  push: 'The branch could not be pushed, so no pull request was opened',
  'no-service': 'No service to open a pull request was available',
  'no-credential': 'No credential to open a pull request is deployed',
  auth: "The pull request was not opened because signing in to the repository's host failed",
  response: "The repository's host gave an answer that could not be confirmed as a pull request",
  'create-failed': 'Opening the pull request failed, so whether one exists is not known',
});
export const PR_SKIPPED_OTHER = 'Whether a pull request was opened is not known';
/** The codes after which it is certain that the publish step opened no pull request; after any other one may exist. */
const PR_NOT_OPENED: ReadonlySet<string> = new Set(['host', 'remote', 'push', 'no-service', 'no-credential', 'auth']);

/** The texts of a final review's reply, uncleaned: held in memory only. */
export interface FinalReply {
  verdict: 'PASS' | 'FAIL';
  notes: string | null;
  reopened: { id: string; reason: string }[];
  newItems: { title: string; priority: number | null }[];
  assessment: Partial<Record<MergeAssessmentKey, string>>;
}

/**
 * What a finished prompt's reply says, reduced to words of a fixed list and
 * item ids. Only the final review's reply also keeps texts (`final`).
 */
export interface ReplyFacts {
  role: string | null;
  outcome: string;
  /** The step result this reply decides, when it decides one. */
  step: RunStep['result'];
  /** Ids sent back by a review. */
  sentBack: string[];
  reasons: RunReason[];
  length: number;
  final?: FinalReply;
}

/** Everything the two pieces are built from. */
export interface SprintInput {
  /** The supervisor's sprint id, which is the engine's run id. */
  sprintId: string;
  viewId: string;
  /** The run of the cloud, for a sprint that a cloud order started. */
  cloudRunId?: string | null;
  /** The supervisor's list row (or null when the sprint is gone from it). */
  row: Obj | null;
  /** The run state: `state` of GET /api/sprints/{id}, or the persisted end record. */
  run: Obj;
  /** The final word the sender found out; null: from the run state. */
  ended: SprintWord | null;
  unresponsive: boolean;
  /** Facts of the replies that were read, by activity id. */
  replies: ReadonlyMap<string, ReplyFacts>;
  clean: CleanContext;
  /** Parts of the sprint's log begun so far (Sprint texts); 0 or missing: none. */
  logParts?: number;
}

// ------------------------------------------------------------------ helpers

/** `<start ms, 13 digits>-<first 24 hex of sha256("<deviceId>|<runId>|<startedAt>")>`, or null without a usable start. */
export function viewIdOf(deviceId: string, runId: string, startedAt: unknown): string | null {
  const ms = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN;
  if (!Number.isInteger(ms) || ms <= 0 || ms > 9_999_999_999_999) return null;
  const hash = createHash('sha256').update(`${deviceId}|${runId}|${startedAt as string}`).digest('hex').slice(0, 24);
  return `${String(ms).padStart(13, '0')}-${hash}`;
}

/** 'Develop C1 R2' -> develop, 1, 2 (the phase title rule of the supervisor's sprint summary, restated: core never imports that package). */
export function parsePhaseTitle(title: unknown): { kind: string | null; cycle: number | null; round: number | null } {
  if (typeof title !== 'string' || !title.trim()) return { kind: null, cycle: null, round: null };
  const word = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || null;
  const m = /^(.*?)\s+C(\d+)\S*(?:\s+R(\d+)\b)?/.exec(title.trim());
  if (!m) return { kind: word(title), cycle: null, round: null };
  return { kind: word(m[1]), cycle: Number(m[2]), round: m[3] !== undefined ? Number(m[3]) : null };
}

/** The backlog prefix a run works on: published by the engine once its beads check passed. */
export function backlogPrefixOf(run: Obj): string | null {
  return str(obj(obj(obj(run.extensions).beadsIdentity).expected).prefix);
}

/**
 * The git remote that the run's backlog syncs with, else the remote of its
 * checkout; null when neither is known.
 */
export function backlogRemoteOf(run: Obj): string | null {
  const expected = obj(obj(obj(run.extensions).beadsIdentity).expected);
  return str(expected.syncRemote)?.trim() || str(expected.repoRemote)?.trim() || null;
}

const RUNNING_STATUSES = new Set(['running', 'starting', 'pending']);

/** The engine's word (extension "decisions") for a run that is paused until a question is answered. */
const WAITS_FOR_ANSWER = 'paused-awaiting-decision';

/** The word for the run state's own status and pause; null when it says nothing known. */
export function stateWord(status: unknown, pauseStatus: unknown): SprintWord | null {
  if (typeof status !== 'string') return null;
  if (status.startsWith('success')) return 'succeeded';
  if (status === 'failed' || status === 'error') return 'failed';
  if (status === 'cancelled' || status === 'canceled') return 'stopped';
  if (!RUNNING_STATUSES.has(status)) return null;
  return pauseStatus === 'paused' ? 'paused' : pauseStatus === 'pausing' ? 'pausing' : 'running';
}

/**
 * How a run ended, or null while it has not. A run ended by a signal keeps the
 * status it had: only its end time says that it is over.
 */
export function endWordOf(run: Obj): SprintWord | null {
  const word = stateWord(run.status, null);
  if (word && ENDED.has(word)) return word;
  if (!iso(run.endedAt)) return null;
  return word ? 'stopped' : 'failed';
}

interface Phase { id: string; kind: string; cycle: number | null; round: number | null; startedAt: string; endedAt: string | null; events: Obj[] }

/** The steps of a run as the run file names them, with their times (Sprint texts: the step of a log line). */
export function stepTimes(run: Obj): { id: string; startedAt: string; endedAt: string | null }[] {
  return phasesOf(run).map((p) => ({ id: p.id, startedAt: p.startedAt, endedAt: p.endedAt }));
}

function phasesOf(run: Obj): Phase[] {
  const out: Phase[] = [];
  for (const g of objs(run.tree)) for (const p of objs(g.phases)) {
    const startedAt = iso(p.phaseStartedAt);
    const { kind, cycle, round } = parsePhaseTitle(p.title);
    if (!startedAt || !kind || kind === 'initialization') continue;
    out.push({ id: `s${out.length + 1}`, kind, cycle, round, startedAt, endedAt: iso(p.phaseEndedAt), events: objs(p.events).filter((e) => e.type === 'activity').map((e) => obj(e.data)) });
  }
  return out;
}

const STREAK_LABEL = /^Streak \[([^\]]*)(\]?)/;

/** The item ids of a "Streak [a, b]" label; null for any other label. `whole` is false when the label was cut. */
export function streakIds(label: unknown): { ids: string[]; whole: boolean } | null {
  const m = typeof label === 'string' ? STREAK_LABEL.exec(label) : null;
  if (!m) return null;
  const ids = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  // A cut label can end in the middle of an id.
  if (!m[2]) ids.pop();
  return { ids, whole: m[2] === ']' };
}

const ROLE_OF_STEP: Record<string, string> = {
  review: 'reviewer', 're-review': 'reviewer', 'final-review': 'reviewer', deploy: 'deployer', 'integ-test': 'integ-test-runner',
  'regression-test': 'regression-test-runner', harvest: 'harvester', develop: 'doer',
};

function roleOf(kind: string, label: string, facts: ReplyFacts | undefined, planned: boolean): string {
  if (streakIds(label)) return 'doer';
  if (/^Streak Assignment/.test(label)) return 'planner';
  if (facts?.role) return facts.role;
  if (kind === 'plan' || kind === 'replan') return planned || /review/i.test(label.slice(0, 40)) ? 'plan-reviewer' : 'planner';
  return ROLE_OF_STEP[kind] ?? 'other';
}

/**
 * What one verdict or status word of a reply means; null for a word that is not
 * known (every word of the engine's contracts is). `kind` is the step the reply
 * belongs to: PASS approves in the final review and is "done" in a test step.
 * `step` is the step result the word decides, when it decides one.
 */
export function replyWord(word: unknown, kind: string | null): { outcome: string; step: RunStep['result'] } | null {
  switch (word) {
    case 'APPROVED': return { outcome: 'approved', step: 'approved' };
    case 'CHANGES_NEEDED': return { outcome: 'sent_back', step: 'sent_back' };
    case 'NEEDS-DECISION': return { outcome: 'needs_answer', step: null };
    case 'BLOCKED': return { outcome: 'blocked', step: null };
    case 'INCONCLUSIVE': return { outcome: 'part_not_run', step: 'part_not_run' };
    case 'PASS': return kind === 'final-review' ? { outcome: 'approved', step: 'approved' } : { outcome: 'done', step: 'done' };
    case 'FAIL':
    case 'FAILED': return { outcome: 'failed', step: 'failed' };
    case 'OK':
    case 'VERIFY': return { outcome: 'done', step: null };
    // The words of a CI check, which is no step of its own: they decide no step.
    case 'green': return { outcome: 'done', step: null };
    case 'red': return { outcome: 'failed', step: null };
    case 'pending':
    case 'not_configured': return { outcome: 'part_not_run', step: null };
    default: return null;
  }
}

const PRIORITY_WORD_RE = /^\s*[Pp]?([0-4])\s*$/;
const MERGE_KEYS: readonly [string, MergeAssessmentKey][] = [
  ['value', 'value'], ['risk', 'risk'], ['default_path_changes', 'defaultPathChanges'], ['blast_radius', 'blastRadius'],
  ['upgrade_impact', 'upgradeImpact'], ['proof', 'proof'], ['recommendation', 'recommendation'], ['reason', 'reason'],
];
const RECOMMENDATIONS = new Set(['merge', 'merge_after_proof', 'do_not_merge']);

/** The final review's own answer (the engine's "finalVerdict" contract). */
function finalReplyOf(r: Obj): FinalReply {
  const assessment: FinalReply['assessment'] = {};
  const ma = obj(r.merge_assessment);
  for (const [from, to] of MERGE_KEYS) {
    const v = str(ma[from]);
    if (v && v.trim() && (to !== 'recommendation' || RECOMMENDATIONS.has(v))) assessment[to] = v;
  }
  return {
    verdict: r.verdict as 'PASS' | 'FAIL',
    notes: str(r.notes),
    reopened: objs(r.reopenIds).flatMap((x) => (str(x.id) ? [{ id: String(x.id), reason: str(x.reason) ?? '' }] : [])),
    newItems: objs(r.newTasks).flatMap((x) => {
      const m = PRIORITY_WORD_RE.exec(String(x.priority));
      return str(x.title) ? [{ title: String(x.title), priority: m ? Number(m[1]) : null }] : [];
    }),
    assessment,
  };
}

/**
 * The facts of one reply of the step `kind`. A reply that is not one of the
 * known shapes is "done". Only words of a fixed list, counts and ids of items
 * are taken, and each reason is a fixed sentence: the reply's own sentences
 * (notes, findings, details) are answer text and stay on the device. The
 * final review is the one exception: its texts are kept, for finalReviewOf.
 */
export function replyFacts(output: string, kind: string | null = null): ReplyFacts {
  const out: ReplyFacts = { role: null, outcome: 'done', step: null, sentBack: [], reasons: [], length: output.length };
  let r: Obj;
  try { r = obj(JSON.parse(output)); } catch { return out; }
  if (typeof r.verdict === 'string' && (Array.isArray(r.findings) || Array.isArray(r.taskAssignments))) out.role = 'plan-reviewer';
  else if (Array.isArray(r.taskIds) || Array.isArray(r.featureIds)) out.role = 'planner';
  const word = replyWord(r.verdict ?? r.status, kind);
  // A test report that says it did not pass is never "done", whatever its word says.
  const notPassed = r.deployed === false || r.passed === false;
  if (word) { out.outcome = word.outcome; out.step = word.step; }
  if (!word || word.outcome === 'done') {
    if (notPassed) { out.outcome = 'failed'; out.step = 'failed'; }
    else if (r.deployed === true || r.passed === true) out.step = 'done';
  }
  // A review names plain ids, the final review {id, reason} rows.
  out.sentBack = list(r.reopenIds).map((x) => str(isObj(x) ? x.id : x)).filter((x): x is string => x !== null);
  out.reasons = reasonsOf(r, out);
  if (kind === 'final-review' && (r.verdict === 'PASS' || r.verdict === 'FAIL') && r.passed === undefined) out.final = finalReplyOf(r);
  return out;
}

function reasonsOf(r: Obj, f: ReplyFacts): RunReason[] {
  const out: RunReason[] = [];
  const add = (kind: ReasonKind, item: unknown, text: string) => { out.push({ kind, item: str(item), text }); };
  for (const x of objs(r.findings)) add('finding', x.id, `The plan review found: ${codeWords(x.kind) ?? 'other'}`);
  for (const id of f.sentBack) add('sent_back', id, 'The review asked to reopen this item');
  for (const x of objs(r.newTasks)) add('new_item', null, `The review proposed an item${/^P[0-4]$/.test(String(x.priority)) ? ` (${String(x.priority)})` : ''}`);
  if (r.buildFailing === true) add('failed', null, 'The build fails');
  for (const x of objs(r.verifySetLeftOpen)) add('left_open', x.id, 'Left open by the integration test');
  for (const id of strings(r.blockedIds)) add('left_open', id, 'Left open by its streak');
  for (const id of strings(r.bugsFiled)) add('bug', id, 'The test filed a bug');
  const parts = objs(r.sections);
  const notRun = r.verdict === 'INCONCLUSIVE';
  parts.forEach((p, i) => { if (p.passed === false) add(notRun ? 'part_not_run' : 'part_failed', null, `Part ${i + 1} of ${parts.length} ${notRun ? 'was not confirmed' : 'failed'}`); });
  if (r.deployed === false) add('failed', null, 'The deployment failed');
  return out.slice(0, 200);
}

// ------------------------------------------------------------------ the pieces

interface Built { phases: Phase[]; beads: Obj[]; running: { ids: Set<string>; name: string | null; member: string | null } | null }

function runningStreak(phases: Phase[], beads: Obj[], over: boolean): Built['running'] {
  if (over) return null;
  let last: Built['running'] = null;
  const ids = new Set<string>();
  const nameOf = new Map(beads.map((b) => [String(b.id), str(obj(b.metadata).streak)]));
  for (const p of phases) for (const a of p.events) {
    if (a.type !== 'agent' || a.isRunning === false || a.duration !== undefined) continue;
    const s = streakIds(a.label);
    if (!s) continue;
    s.ids.forEach((id) => ids.add(id));
    const names = new Set(s.ids.map((id) => nameOf.get(id)).filter((n): n is string => !!n));
    // A cut label: the rest of the streak is found by its name.
    if (!s.whole) for (const [id, n] of nameOf) if (n && names.has(n)) ids.add(id);
    last = { ids, name: names.size === 1 ? [...names][0] : null, member: str(a.member) };
  }
  return last;
}

function beadsOf(run: Obj): { rows: Obj[]; parents: Set<string>; goalMax: number | null } {
  const b = obj(obj(run.extensions).beads);
  const rows = [...objs(b.sprintTasks), ...objs(b.backlogTasks)].filter((t) => str(t.id)).slice(0, MAX_LIST);
  return { rows, parents: new Set(strings(b.decomposedParentIds)), goalMax: typeof b.goalMax === 'number' ? b.goalMax : null };
}

/** The engine's own rule for what counts towards the goal (its progress bar). */
function countsFor(t: Obj, parents: Set<string>, goalMax: number | null): boolean {
  if (parents.has(String(t.id))) return false;
  if (typeof t.placement === 'string') return t.placement !== 'backlog';
  return !(goalMax !== null && typeof t.priority === 'number' && t.priority > goalMax);
}

/**
 * The items. The backlog marks one item of the running streak in_progress and
 * bd does not call that one ready, so state, `ready` and the time of the last
 * change would each tell which item the member is at. Every unfinished item of
 * the running streak is therefore given_out and ready, any other in_progress
 * is open and ready, and neither has updatedAt.
 */
function itemRows(input: SprintInput, b: Built, marks: { sentBack: Set<string>; needsAnswer: Set<string>; setAside: Set<string> }): RunItem[] {
  const { parents, goalMax } = beadsOf(input.run);
  return b.beads.map((t) => {
    const id = String(t.id);
    const status = String(t.status ?? '').toLowerCase();
    const givenOut = status !== 'closed' && status !== 'deferred' && !!b.running?.ids.has(id);
    const hide = givenOut || status === 'in_progress';
    const state: RunItem['state'] = status === 'closed' ? 'done' : status === 'deferred' ? 'deferred' : givenOut ? 'given_out' : status === 'blocked' ? 'blocked' : 'open';
    const meta = obj(t.metadata);
    const order = Number(meta.streakOrder);
    const updatedAt = hide ? null : iso(t.updated_at);
    const mk: RunItem['marks'] = [];
    if (state !== 'done') {
      if (marks.sentBack.has(id)) mk.push('sent_back');
      if (marks.needsAnswer.has(id)) mk.push('needs_answer');
      if (marks.setAside.has(id)) mk.push('set_aside');
    }
    return {
      id,
      title: cleanText(t.title, input.clean, MAX_TITLE) ?? id,
      type: codeWords(t.issue_type ?? t.type) ?? 'task',
      priority: count(t.priority) ?? 2,
      state,
      ready: hide || t.ready === true,
      parent: str(t.parent),
      waits: objs(t.dependencies).filter((d) => d.type === 'blocks').map((d) => str(d.depends_on_id)).filter((x): x is string => x !== null && x !== id),
      streak: cleanText(meta.streak, input.clean, MAX_NAME),
      order: meta.streakOrder !== undefined && Number.isInteger(order) && order >= 0 ? order : null,
      tier: codeWords(meta.model),
      counts: countsFor(t, parents, goalMax),
      marks: mk,
      createdAt: iso(t.created_at),
      closedAt: status === 'closed' ? iso(t.closed_at) : null,
      ...(updatedAt ? { updatedAt } : {}),
    };
  });
}

function costOf(run: Obj): SprintRow['cost'] {
  const s = obj(run.stats);
  const unknown = count(s.unknownCostCount);
  const usd = typeof s.totalCost === 'number' && Number.isFinite(s.totalCost) && s.totalCost >= 0 ? Math.min(Math.round(s.totalCost * 1e6) / 1e6, 1_000_000_000) : null;
  return { usd: usd === 0 && unknown ? null : usd, unknownPrompts: unknown };
}

function tokensOf(u: Obj): RunActivity['tokens'] {
  if (count(u.input_tokens) === null && count(u.output_tokens) === null) return null;
  return { in: count(u.input_tokens) ?? 0, out: count(u.output_tokens) ?? 0, cacheRead: count(u.cache_read_input_tokens) ?? 0, cacheWrite: count(u.cache_creation_input_tokens) ?? 0 };
}

/** The number of a recorded prompt (textN of an activity, 1..100000), or null. */
const promptNumber = (v: unknown): number | null => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100_000 ? (v as number) : null);

/** A label without its repair or resume mark: the rows of one prompt share it. It can hold prompt text and is never sent. */
const baseLabel = (l: string) => l.replace(/ \[schema repair \d+\/\d+\]$/, '').replace(/ \(resume[^)]*\)$/, '');

function activityRows(input: SprintInput, b: Built, over: boolean, final: FinalOutcome | null): RunActivity[] {
  const nameOf = new Map(b.beads.map((x) => [String(x.id), str(obj(x.metadata).streak)]));
  const known = new Set(nameOf.keys());
  const rows: { row: RunActivity; key: string }[] = [];
  for (const p of b.phases) {
    let planned = false;
    for (const a of p.events) {
      if (a.type !== 'agent' || !str(a.id)) continue;
      const startedAt = iso(a.startTime);
      if (!startedAt) continue;
      const waiting = !over && a.duration === undefined && a.isRunning !== false;
      const facts = input.replies.get(String(a.id));
      const label = String(a.label ?? '');
      const ok = waiting || a.success === true;
      const role = roleOf(p.kind, label, facts, planned);
      if (role === 'planner' && !waiting && ok) planned = true;
      const ids = streakIds(label)?.ids ?? [];
      const names = new Set(ids.map((id) => nameOf.get(id)).filter((n): n is string => !!n));
      const cost = typeof a.cost === 'number' && Number.isFinite(a.cost) && a.cost >= 0 ? a.cost : null;
      const row: RunActivity = {
        id: String(a.id).slice(0, 100),
        step: p.id,
        role,
        streak: names.size === 1 ? cleanText([...names][0], input.clean, MAX_NAME) : null,
        member: cleanText(a.member, input.clean, MAX_NAME),
        model: cleanText(a.model, input.clean, 100),
        startedAt,
        ms: waiting ? null : count(a.duration),
        ok,
        // The final review shows what the engine made of it, not only what the reviewer said.
        outcome: waiting ? null : !ok ? 'failed'
          : p.kind === 'final-review' && facts?.final ? (a === final?.activity ? final.result : null)
            : facts?.outcome ?? 'done',
        asked: 1,
        costUsd: cost,
        tokens: tokensOf(obj(a.usage)),
        reasons: waiting || !ok ? [] : (facts?.reasons ?? []).map((x) => ({ ...x, item: x.item && known.has(x.item) ? x.item : null })),
        text: { sent: null, received: facts?.length ?? count(a.outputByteLength) },
        ...(promptNumber(a.textN) !== null ? { prompts: [promptNumber(a.textN)!] } : {}),
      };
      const key = `${p.id}|${String(a.member)}|${baseLabel(label)}`;
      const prev = rows.length ? rows[rows.length - 1] : null;
      // A repeated or resumed prompt follows its failed row: one row, with the last answer.
      if (prev && prev.key === key && !prev.row.ok && (baseLabel(label) !== label)) {
        const q = prev.row;
        const sum = (x: number | null, y: number | null) => (x === null && y === null ? null : (x ?? 0) + (y ?? 0));
        prev.row = {
          ...row, id: q.id, startedAt: q.startedAt, asked: q.asked + 1,
          ms: row.ms === null ? null : sum(q.ms, row.ms), costUsd: sum(q.costUsd, row.costUsd),
          tokens: q.tokens && row.tokens ? { in: q.tokens.in + row.tokens.in, out: q.tokens.out + row.tokens.out, cacheRead: q.tokens.cacheRead + row.tokens.cacheRead, cacheWrite: q.tokens.cacheWrite + row.tokens.cacheWrite } : row.tokens ?? q.tokens,
        };
        const joined = [...(q.prompts ?? []), ...(row.prompts ?? [])].filter((x, i, all) => all.indexOf(x) === i);
        if (joined.length) prev.row.prompts = joined; else delete prev.row.prompts;
        continue;
      }
      rows.push({ row, key });
    }
  }
  return rows.slice(-MAX_LIST).map((r) => r.row);
}

/** The steps whose result is an answer: without one that was read there is none. */
const ANSWER_STEPS = new Set(['plan', 'replan', 'review', 're-review', 'final-review', 'integ-test', 'regression-test', 'deploy']);

interface FinalOutcome {
  /** The newest final review step. */
  phase: Phase;
  /** The activity that answered, when its reply was read. */
  activity: Obj | null;
  reply: FinalReply | null;
  /** What the engine made of it; null while that is not known. */
  result: RunFinalReview['result'] | null;
  made: boolean;
  forced: string | null;
  at: string | null;
  /** The engine recorded its verdict: the final review returned. */
  recorded: boolean;
}

/**
 * The newest final review of the run and the verdict the engine ended with,
 * which its gates can turn against the reviewer's. The engine records it
 * (extension "finalReview"); without that record it is the ended run's verdict.
 */
function finalOutcomeOf(input: SprintInput, b: Built, over: boolean): FinalOutcome | null {
  const phase = [...b.phases].reverse().find((p) => p.kind === 'final-review');
  if (!phase) return null;
  const activity = [...phase.events].reverse().find((a) => a.type === 'agent' && !!input.replies.get(String(a.id))?.final) ?? null;
  const reply = activity ? input.replies.get(String(activity.id))?.final ?? null : null;
  const record = obj(obj(input.run.extensions).finalReview);
  const recorded = record.verdict === 'PASS' || record.verdict === 'FAIL' ? record.verdict : null;
  const ended = over ? obj(obj(input.run.extensions).terminal).verdict ?? obj(input.run.result).verdict : null;
  // Only the engine decides: a reviewer's PASS alone says nothing about the gates that follow it.
  const verdict = recorded ?? (ended === 'PASS' || ended === 'FAIL' ? ended : null);
  const made = record.made === 'engine';
  const forced = verdict === 'FAIL' && !made && (typeof record.forcedBy === 'string' || reply?.verdict === 'PASS')
    ? FORCED_SENTENCES[String(record.forcedBy)] ?? FORCED_OTHER
    : verdict === null && over && reply ? FORCED_UNDECIDED : null;
  const startMs = activity ? Date.parse(iso(activity.startTime) ?? '') : NaN;
  const answeredAt = iso(startMs + (count(activity?.duration) ?? 0));
  return {
    phase, activity, reply, made, forced, recorded: recorded !== null,
    result: verdict === null ? null : verdict === 'PASS' ? 'approved' : 'failed',
    at: (made ? null : answeredAt) ?? iso(record.at) ?? phase.endedAt ?? phase.startedAt,
  };
}

/** The run file's `finalReview`, or undefined while the engine's verdict or the reviewer's answer is not known. */
function finalReviewOf(input: SprintInput, f: FinalOutcome | null, known: ReadonlySet<string>): RunFinalReview | undefined {
  if (!f?.at || (!f.result && !f.forced) || (!f.made && !f.reply)) return undefined;
  if (f.made && f.result) return { result: f.result, at: f.at, notes: null, reopened: [], newItems: [], made: 'engine' };
  const reply = f.reply!;
  let truncated = false;
  const text = (v: string, max: number, lines = false): string | null => {
    const s = cleanText(v, input.clean, MAX_SCANNED, { lines, paths: true });
    if (v.length > MAX_SCANNED || (s !== null && s.length > max)) truncated = true;
    return s === null ? null : cut(s, max);
  };
  const some = <T>(rows: T[]): T[] => {
    if (rows.length > MAX_FINAL_LIST) truncated = true;
    return rows.slice(0, MAX_FINAL_LIST);
  };
  const assessment: NonNullable<RunFinalReview['mergeAssessment']> = {};
  for (const [, key] of MERGE_KEYS) {
    const v = reply.assessment[key];
    // The reviewer's recommendation is never rewritten. It is left out when it
    // does not belong to the result: the engine forced the failure, or the
    // reviewer failed the sprint and still recommended merging it.
    if (key === 'recommendation' && (f.forced || (f.result === 'failed' && v === 'merge'))) continue;
    if (v !== undefined) assessment[key] = key === 'recommendation' ? v : text(v, MAX_FINAL_TEXT) ?? undefined;
  }
  const out: RunFinalReview = {
    result: f.result,
    at: f.at,
    notes: reply.notes === null ? null : text(reply.notes, MAX_FINAL_NOTES, true),
    reopened: some(reply.reopened).map((x) => ({ item: known.has(x.id) ? x.id : null, reason: text(x.reason, MAX_FINAL_TEXT) ?? '' })),
    newItems: some(reply.newItems).flatMap((x) => {
      const title = text(x.title, MAX_FINAL_TEXT);
      return title === null ? [] : [{ title, priority: x.priority }];
    }),
    ...(Object.keys(assessment).length > 0 ? { mergeAssessment: assessment } : {}),
    ...(f.forced ? { forced: f.forced } : {}),
  };
  return truncated ? { ...out, truncated: true } : out;
}

/**
 * Why the run ended its publish step without a confirmed pull request: the
 * sentence and whether it is certain that none was opened, or null when it
 * opened or updated one, or nothing says that it did not.
 */
function prSkippedOf(run: Obj): { text: string; none: boolean } | null {
  const result = obj(run.result);
  const reason = obj(result.prSkipped).reason;
  const code = str(obj(obj(run.extensions).publishPr).skipped)
    ?? (result.pushed === false ? 'push' : typeof reason === 'string' ? (reason === 'auth-failure' ? 'auth' : reason === 'pr-response-unmapped' ? 'response' : 'other') : null);
  return code === null ? null : { text: PR_SKIPPED_SENTENCES[code] ?? PR_SKIPPED_OTHER, none: PR_NOT_OPENED.has(code) };
}

function stepRows(b: Built, input: SprintInput, final: FinalOutcome | null, over: boolean): RunStep[] {
  const skipped = prSkippedOf(input.run);
  // A run that ended in the publish step (a failed create, an abort) records no `pushed`.
  const unpublished = over && obj(input.run.result).pushed !== true;
  // A catch-up review splits the final review's phase: the part before it has no prompt and is no step.
  const split = (p: Built['phases'][number], i: number): boolean => p.kind === 'final-review' && !!p.endedAt
    && !p.events.some((a) => a.type === 'agent' || a.success === false) && b.phases.slice(i + 1).some((q) => q.kind === p.kind);
  return b.phases.filter((p, i) => !split(p, i)).slice(-MAX_LIST).map((p) => {
    let result: RunStep['result'] = null;
    if (p.endedAt) {
      const agents = p.events.filter((a) => a.type === 'agent' && a.duration !== undefined);
      const last = agents[agents.length - 1];
      // In the final review only the final reviewer's own answer counts, not a catch-up review's.
      const facts = [...agents].reverse().map((a) => input.replies.get(String(a.id))).find((f) => f?.step && (p.kind !== 'final-review' || f.final));
      if (last && last.success !== true) result = 'failed';
      // What the final reviewer answered is not the sprint's result: that is the engine's, below.
      else if (facts?.step) result = p.kind === 'final-review' ? null : facts.step;
      else result = ANSWER_STEPS.has(p.kind) ? null : 'done';
      // A prompt that is still open may yet object.
      const open = p.events.some((a) => a.type === 'agent' && a.duration === undefined);
      if (open && ANSWER_STEPS.has(p.kind) && (result === 'done' || result === 'approved')) result = null;
      // The engine's own record, or the final reviewer's answer; an ended run's verdict alone is neither.
      if (p === final?.phase && final.result && (final.recorded || final.activity)) result = final.result;
      else if (p === final?.phase && final.forced === FORCED_UNDECIDED) result = null;
      if (p.kind === 'publish-pr' && result === 'done') {
        if (skipped) result = skipped.none ? 'part_not_run' : null;
        else if (unpublished) result = null;
      }
    }
    return { id: p.id, kind: p.kind, cycle: p.cycle, round: p.round, startedAt: p.startedAt, endedAt: p.endedAt, result };
  });
}

function questionRows(input: SprintInput): RunContent['questions'] {
  const d = obj(obj(input.run.extensions).decisions);
  const out: RunContent['questions'] = [];
  for (const q of objs(d.pending).slice(0, MAX_LIST)) {
    const id = str(q.decisionId);
    const question = cleanText(q.question, input.clean, MAX_REASON);
    const raisedAt = iso(q.raisedAt) ?? iso(d.waitingSince);
    if (!id || !question || !raisedAt) continue;
    out.push({
      id: id.slice(0, 200), item: str(q.beadId), question,
      options: list(q.options).map((o) => cleanText(isObj(o) ? o.text : o, input.clean, MAX_REASON)).filter((x): x is string => x !== null).slice(0, 50),
      recommendation: cleanText(q.recommendation, input.clean, MAX_REASON),
      raisedAt,
      answer: cleanText(q.recordedAnswer, input.clean, MAX_REASON),
    });
  }
  return out;
}

function problemRows(input: SprintInput, b: Built): RunContent['problems'] {
  const out: RunContent['problems'] = [];
  const skipped = prSkippedOf(input.run);
  for (const p of b.phases) {
    // First of its step: the console shows the first problem of a step as its reason.
    if (skipped && p.kind === 'publish-pr' && p.endedAt) out.push({ step: p.id, at: p.endedAt, kind: 'pull_request', text: skipped.text });
    for (const a of p.events) {
    if (a.success !== false || a.failSoft === true || a.cancelled === true) continue;
    if (a.type !== 'agent' && a.type !== 'command') continue;
    const at = iso(Number(a.startTime) + (count(a.duration) ?? 0)) ?? p.startedAt;
    const member = cleanText(a.member, input.clean, MAX_NAME);
    out.push({ step: p.id, at, kind: a.type === 'agent' ? 'prompt' : 'command', text: `A ${a.type === 'agent' ? 'prompt' : 'command'} failed${member ? ` on ${member}` : ''}` });
    }
  }
  return out.slice(-MAX_LIST);
}

function detailsOf(input: SprintInput, why: string | null): RunContent['details'] {
  const ext = obj(input.run.extensions);
  const tools = new Map<string, { member: string; role: string; tool: string; calls: number }>();
  for (const d of objs(obj(ext['dispatch-tool-calls']).dispatches)) {
    const member = cleanText(d.member, input.clean, MAX_NAME);
    if (!member) continue;
    const role = codeWords(d.role)?.replace(/ /g, '-') ?? 'other';
    for (const tool of ['kb', 'code'] as const) {
      const n = count(d[tool]);
      if (!n) continue;
      const k = `${member}|${role}|${tool}`;
      const e = tools.get(k) ?? { member, role, tool: tool === 'kb' ? 'knowledge' : 'code', calls: 0 };
      e.calls += n;
      tools.set(k, e);
    }
  }
  const prefix = backlogPrefixOf(input.run);
  return {
    why,
    roots: strings(input.row?.issueRoots).slice(0, MAX_LIST),
    behindBase: null,
    roles: null,
    members: objs(obj(ext.memberInit).members).slice(0, 500).flatMap((m) => {
      const name = cleanText(m.member, input.clean, MAX_NAME);
      if (!name) return [];
      const warnings = objs(m.problems).slice(0, 50).flatMap((x) => {
        const text = codeWords(x.reason);
        return text ? [{ text, fix: cleanText(x.fix, input.clean, MAX_REASON) }] : [];
      });
      return [{ name, agent: codeWords(m.provider), os: null, fleetVersion: null, warnings }];
    }),
    tools: [...tools.values()],
    database: prefix ? { prefix } : {},
  };
}

export interface BuiltView { row: SprintRow; run: RunContent }

/** Both pieces of one sprint, or null when the run has no usable start. */
export function buildSprintView(input: SprintInput): BuiltView | null {
  const { run, row } = input;
  const startedAt = iso(run.startedAt);
  if (!startedAt) return null;
  const ext = obj(run.extensions);
  const pause = obj(run.pause);
  const state: SprintWord = input.ended ?? endWordOf(run) ?? (input.unresponsive ? 'unresponsive' : stateWord(run.status, pause.status) ?? 'running');
  const over = ENDED.has(state);
  const phases = phasesOf(run);
  const beads = beadsOf(run).rows;
  const b: Built = { phases, beads, running: runningStreak(phases, beads, over) };

  const decisions = obj(ext.decisions);
  // The newest review of a running sprint decides what is marked as sent back.
  const lastReview = [...phases].reverse().flatMap((p) => [...p.events].reverse()).map((a) => input.replies.get(String(a.id))).find((f) => f?.step === 'approved' || f?.step === 'sent_back' || f?.final);
  const items = itemRows(input, b, {
    sentBack: new Set(lastReview?.sentBack ?? []),
    needsAnswer: new Set(over ? [] : objs(decisions.pending).map((d) => String(d.beadId))),
    setAside: new Set(objs(decisions.setAside).map((d) => String(d.id))),
  });
  const counting = items.filter((i) => i.counts);
  const counts = { done: counting.filter((i) => i.state === 'done').length, total: counting.length };
  const questions = questionRows(input);
  const final = finalOutcomeOf(input, b, over);
  const finalReview = finalReviewOf(input, final, new Set(beads.map((x) => String(x.id))));
  const args = obj(ext['sprint-args']);
  const terminal = obj(ext.terminal);
  const result = obj(run.result);
  const verdict = terminal.verdict ?? result.verdict;
  const branch = cleanText(args.branch ?? row?.prSourceBranch, input.clean, MAX_TITLE);
  const reasonOf = terminal.terminalReason ?? run.terminalReason ?? result.terminalReason;
  // Without an error the engine repeats the status as the reason: it says nothing more than the state.
  const reasonCode = over && reasonOf !== run.status ? codeWords(reasonOf) : null;
  const reason = reasonCode ? `Ended: ${reasonCode}` : null;
  const prUrl = [terminal.prUrl, result.prUrl].find((u): u is string => typeof u === 'string' && /^https:\/\/[^\s@]+$/.test(u) && u.length <= 2000) ?? null;
  const last = phases[phases.length - 1];
  const waiting = state === 'paused' || state === 'pausing';

  return {
    row: {
      runId: cut(input.sprintId, MAX_TITLE),
      cloudRunId: input.cloudRunId ?? null,
      name: cleanText(row?.name, input.clean, MAX_TITLE) ?? branch ?? cut(input.sprintId, MAX_TITLE),
      state,
      pause: waiting ? {
        // Only a usage limit has a time at which the run goes on by itself.
        kind: iso(pause.resumeAt) ? 'usage_limit' : decisions.state === WAITS_FOR_ANSWER ? 'question' : 'other',
        member: null, since: iso(pause.since), resumeAt: iso(pause.resumeAt),
      } : null,
      now: over || !last ? null : {
        step: last.kind, cycle: last.cycle, round: last.round, since: last.startedAt,
        streak: b.running ? { name: cleanText(b.running.name, input.clean, MAX_NAME) ?? 'streak', member: cleanText(b.running.member, input.clean, MAX_NAME), items: b.running.ids.size } : null,
      },
      items: beads.length ? counts : null,
      questions: over ? 0 : questions.length,
      startedAt,
      endedAt: over ? iso(run.endedAt) : null,
      cost: costOf(run),
      goal: cleanText(args.goal, input.clean, 100),
      maxCycles: count(args.maxCycles ?? row?.maxCycles),
      branch,
      base: cleanText(args.baseBranch ?? row?.prTargetBranch, input.clean, MAX_TITLE),
      result: over && typeof verdict === 'string' && /^[A-Za-z][A-Za-z_ -]{0,39}$/.test(verdict) ? verdict : null,
      reason,
      prUrl,
    },
    run: {
      schema: RUN_SCHEMA,
      viewId: input.viewId,
      truncated: false,
      counts,
      steps: stepRows(b, input, final, over),
      items,
      activity: activityRows(input, b, over, final),
      ...(finalReview ? { finalReview } : {}),
      ...(input.logParts && input.logParts > 0 ? { logParts: Math.min(Math.floor(input.logParts), 100) } : {}),
      questions,
      problems: problemRows(input, b),
      details: detailsOf(input, reason),
    },
  };
}

/** The finished prompts of a run whose reply can be read. */
export function finishedPrompts(run: Obj): { id: string; kind: string; output: string | null }[] {
  return phasesOf(run).flatMap((p) => p.events
    .filter((a) => a.type === 'agent' && a.success === true && str(a.id))
    .map((a) => ({ id: String(a.id), kind: p.kind, output: typeof a.output === 'string' ? a.output : null })));
}

export interface PackedRun { gz: Buffer; contentHash: string; checksumSha256: string }

/** sha256 of the run file's JSON without `seq` and `writtenAt`. */
export function contentHashOf(run: RunContent): string {
  return createHash('sha256').update(JSON.stringify(run)).digest('hex');
}

/**
 * The gzipped run file within both limits: the oldest reasons go first, then
 * `truncated` says so; `finalReview` goes last. null: too large without both.
 */
export function packRun(content: RunContent, seq: number, writtenAt: string, maxGzip = MAX_RUN_GZIP_BYTES): PackedRun | null {
  let run = content;
  for (;;) {
    const raw = JSON.stringify({ ...run, seq, writtenAt });
    if (Buffer.byteLength(raw) <= MAX_RUN_RAW_BYTES) {
      const gz = gzipSync(raw);
      if (gz.length <= maxGzip) return { gz, contentHash: contentHashOf(run), checksumSha256: createHash('sha256').update(gz).digest('base64') };
    }
    const withReasons = run.activity.map((a, i) => (a.reasons.length ? i : -1)).filter((i) => i >= 0);
    if (withReasons.length === 0) {
      if (!run.finalReview) return null;
      const { finalReview: _dropped, ...rest } = run;
      run = { ...rest, truncated: true };
      continue;
    }
    const drop = new Set(withReasons.slice(0, Math.ceil(withReasons.length / 2)));
    run = { ...run, truncated: true, activity: run.activity.map((a, i) => (drop.has(i) ? { ...a, reasons: [] } : a)) };
  }
}
