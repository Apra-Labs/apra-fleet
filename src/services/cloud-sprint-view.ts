/**
 * Sprint views, the pure part (cloud contract: docs/api-contract.md "Sprint
 * views"): a fleet-sprint run as the supervisor serves it in, the cloud's
 * state row and run file (schema fleet-sprint-view/1) out. No file, no
 * request, no timer: cloud-sprint-sync.ts does those.
 *
 * What never leaves this module: prompts, replies, notes, command text,
 * command output, log lines, error messages, pause texts, item descriptions,
 * folders. Texts that do leave (names, item titles, questions for a person)
 * go through cleanText. Which single item of a streak is worked on is never
 * told: see itemRows.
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
    secrets: knownSecretForms(secretValues.filter((s) => typeof s === 'string' && s.length >= MIN_SECRET_LENGTH)),
    user: user && user.length >= 3 ? user : null,
    done: new Map(),
  };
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
export function cleanText(v: unknown, ctx: CleanContext, max: number): string | null {
  if (typeof v !== 'string' || v.length === 0) return null;
  const key = `${max}|${v}`;
  const known = ctx.done.get(key);
  if (known !== undefined) return known;
  if (ctx.done.size >= 20_000) ctx.done.clear();
  const out = cleaned(v, ctx, max);
  ctx.done.set(key, out);
  return out;
}

/** From this length on, "..." at the end is taken for a cut and not for the writer's own. */
const CUT_TEXT_MIN = 200;
/** A text that ends with this many first characters of a known secret was cut inside it. */
const MIN_SECRET_START = 6;

/** Replaces the known forms of secrets, also one of which only the beginning is there because the text ends. */
function replaceSecrets(text: string, forms: string[]): string {
  const hits: [number, number][] = [];
  const end = text.endsWith('...') ? text.length - 3 : text.length;
  for (const f of forms) {
    for (let i = text.indexOf(f); i >= 0; i = text.indexOf(f, i + 1)) hits.push([i, i + f.length]);
    for (let n = Math.min(f.length - 1, end); n >= MIN_SECRET_START; n--) {
      if (text.startsWith(f.slice(0, n), end - n)) { hits.push([end - n, end]); break; }
    }
  }
  if (hits.length === 0) return text;
  // By place, so that a short secret inside a longer one never leaves the rest of the longer.
  hits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let from = 0;
  let to = -1;
  for (const [a, b] of hits) {
    if (a >= to) { out += text.slice(from, a) + REDACTED; to = b; } else to = Math.max(to, b);
    from = to;
  }
  return out + text.slice(from);
}

function cleaned(v: string, ctx: CleanContext, max: number): string | null {
  // Far over any limit: the tail can never be sent, so it is not scanned.
  let s = replaceSecrets(v.length > 20_000 ? v.slice(0, 20_000) : v, ctx.secrets);
  // The engine cuts long texts at 400 characters. The last word may be the
  // beginning of a secret or of a token that is not recognised any more.
  if (s.length >= CUT_TEXT_MIN && s.endsWith('...') && !s.endsWith(`${REDACTED}...`)) s = s.replace(/\S+$/, '...');
  s = redactTokenShapes(s, REDACTED);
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
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim();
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
}
export interface RunContent {
  schema: typeof RUN_SCHEMA;
  viewId: string;
  truncated: boolean;
  counts: { done: number; total: number };
  steps: RunStep[];
  items: RunItem[];
  activity: RunActivity[];
  questions: { id: string; item: string | null; question: string; options: string[]; recommendation: string | null; raisedAt: string; answer: string | null }[];
  problems: { step: string | null; at: string; kind: string; text: string }[];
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

/** What a finished prompt's reply says, reduced to words of a fixed list and item ids: the only thing kept of a reply. */
export interface ReplyFacts {
  role: string | null;
  outcome: string;
  /** The step result this reply decides, when it decides one. */
  step: RunStep['result'];
  /** Ids sent back by a review. */
  sentBack: string[];
  reasons: RunReason[];
  length: number;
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
 * The facts of one reply. A reply that is not one of the known shapes is
 * "done". Only words of a fixed list, counts and ids of items are taken, and
 * each reason is a fixed sentence: the reply's own sentences (notes, findings,
 * details) are answer text and stay on the device.
 */
export function replyFacts(output: string): ReplyFacts {
  const out: ReplyFacts = { role: null, outcome: 'done', step: null, sentBack: [], reasons: [], length: output.length };
  let r: Obj;
  try { r = obj(JSON.parse(output)); } catch { return out; }
  if (typeof r.verdict === 'string' && (Array.isArray(r.findings) || Array.isArray(r.taskAssignments))) out.role = 'plan-reviewer';
  else if (Array.isArray(r.taskIds) || Array.isArray(r.featureIds)) out.role = 'planner';
  const word = r.verdict ?? r.status;
  if (word === 'APPROVED') { out.outcome = 'approved'; out.step = 'approved'; }
  else if (word === 'CHANGES_NEEDED') { out.outcome = 'sent_back'; out.step = 'sent_back'; }
  else if (word === 'NEEDS-DECISION') out.outcome = 'needs_answer';
  else if (word === 'BLOCKED') out.outcome = 'blocked';
  else if (word === 'INCONCLUSIVE') { out.outcome = 'part_not_run'; out.step = 'part_not_run'; }
  else if (r.deployed === false || r.passed === false) { out.outcome = 'failed'; out.step = 'failed'; }
  else if (r.deployed === true || r.passed === true) out.step = 'done';
  out.sentBack = strings(r.reopenIds);
  out.reasons = reasonsOf(r, out);
  return out;
}

function reasonsOf(r: Obj, f: ReplyFacts): RunReason[] {
  const out: RunReason[] = [];
  const add = (kind: ReasonKind, item: unknown, text: string) => { out.push({ kind, item: str(item), text }); };
  for (const x of objs(r.findings)) add('finding', x.id, `The plan review found: ${codeWords(x.kind) ?? 'other'}`);
  for (const id of f.sentBack) add('sent_back', id, 'Sent back by the review');
  for (const x of objs(r.newTasks)) add('new_item', null, `The review added an item${/^P[0-4]$/.test(String(x.priority)) ? ` (${String(x.priority)})` : ''}`);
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

/** A label without its repair or resume mark: the rows of one prompt share it. It can hold prompt text and is never sent. */
const baseLabel = (l: string) => l.replace(/ \[schema repair \d+\/\d+\]$/, '').replace(/ \(resume[^)]*\)$/, '');

function activityRows(input: SprintInput, b: Built, over: boolean): RunActivity[] {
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
        outcome: waiting ? null : ok ? facts?.outcome ?? 'done' : 'failed',
        asked: 1,
        costUsd: cost,
        tokens: tokensOf(obj(a.usage)),
        reasons: waiting || !ok ? [] : (facts?.reasons ?? []).map((x) => ({ ...x, item: x.item && known.has(x.item) ? x.item : null })),
        text: { sent: null, received: facts?.length ?? count(a.outputByteLength) },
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
        continue;
      }
      rows.push({ row, key });
    }
  }
  return rows.slice(-MAX_LIST).map((r) => r.row);
}

const REVIEW_STEPS = new Set(['plan', 'replan', 'review', 're-review', 'final-review']);

function stepRows(b: Built, input: SprintInput): RunStep[] {
  return b.phases.slice(-MAX_LIST).map((p) => {
    let result: RunStep['result'] = null;
    if (p.endedAt) {
      const agents = p.events.filter((a) => a.type === 'agent' && a.duration !== undefined);
      const last = agents[agents.length - 1];
      const facts = [...agents].reverse().map((a) => input.replies.get(String(a.id))).find((f) => f?.step);
      if (last && last.success !== true) result = 'failed';
      else if (facts?.step) result = facts.step;
      // A review whose verdict was not read says nothing rather than "done".
      else result = REVIEW_STEPS.has(p.kind) && agents.length ? null : 'done';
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
  for (const p of b.phases) for (const a of p.events) {
    if (a.success !== false || a.failSoft === true || a.cancelled === true) continue;
    if (a.type !== 'agent' && a.type !== 'command') continue;
    const at = iso(Number(a.startTime) + (count(a.duration) ?? 0)) ?? p.startedAt;
    const member = cleanText(a.member, input.clean, MAX_NAME);
    out.push({ step: p.id, at, kind: a.type === 'agent' ? 'prompt' : 'command', text: `A ${a.type === 'agent' ? 'prompt' : 'command'} failed${member ? ` on ${member}` : ''}` });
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
  const lastReview = [...phases].reverse().flatMap((p) => [...p.events].reverse()).map((a) => input.replies.get(String(a.id))).find((f) => f?.step === 'approved' || f?.step === 'sent_back');
  const items = itemRows(input, b, {
    sentBack: new Set(lastReview?.sentBack ?? []),
    needsAnswer: new Set(over ? [] : objs(decisions.pending).map((d) => String(d.beadId))),
    setAside: new Set(objs(decisions.setAside).map((d) => String(d.id))),
  });
  const counting = items.filter((i) => i.counts);
  const counts = { done: counting.filter((i) => i.state === 'done').length, total: counting.length };
  const questions = questionRows(input);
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
      steps: stepRows(b, input),
      items,
      activity: activityRows(input, b, over),
      questions,
      problems: problemRows(input, b),
      details: detailsOf(input, reason),
    },
  };
}

/** The finished prompts of a run whose reply can be read. */
export function finishedPrompts(run: Obj): { id: string; output: string | null }[] {
  return phasesOf(run).flatMap((p) => p.events)
    .filter((a) => a.type === 'agent' && a.success === true && str(a.id))
    .map((a) => ({ id: String(a.id), output: typeof a.output === 'string' ? a.output : null }));
}

export interface PackedRun { gz: Buffer; contentHash: string; checksumSha256: string }

/** sha256 of the run file's JSON without `seq` and `writtenAt`. */
export function contentHashOf(run: RunContent): string {
  return createHash('sha256').update(JSON.stringify(run)).digest('hex');
}

/** The gzipped run file within both limits: the oldest reasons go first, then `truncated` says so. null: too large without any reason. */
export function packRun(content: RunContent, seq: number, writtenAt: string, maxGzip = MAX_RUN_GZIP_BYTES): PackedRun | null {
  let run = content;
  for (;;) {
    const raw = JSON.stringify({ ...run, seq, writtenAt });
    if (Buffer.byteLength(raw) <= MAX_RUN_RAW_BYTES) {
      const gz = gzipSync(raw);
      if (gz.length <= maxGzip) return { gz, contentHash: contentHashOf(run), checksumSha256: createHash('sha256').update(gz).digest('base64') };
    }
    const withReasons = run.activity.map((a, i) => (a.reasons.length ? i : -1)).filter((i) => i >= 0);
    if (withReasons.length === 0) return null;
    const drop = new Set(withReasons.slice(0, Math.ceil(withReasons.length / 2)));
    run = { ...run, truncated: true, activity: run.activity.map((a, i) => (drop.has(i) ? { ...a, reasons: [] } : a)) };
  }
}
