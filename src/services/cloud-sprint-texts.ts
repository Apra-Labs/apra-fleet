/**
 * Sprint texts, the sender (cloud contract: docs/api-contract.md "Sprint
 * texts"): the complete prompt and raw reply of every recorded prompt of a
 * sprint, and the sprint's log in numbered parts, uploaded straight to the
 * bucket over presigned links. Runs in the fleet server, inside the sprint
 * views, so only on a joined computer with cloud.deviceSync on.
 *
 * Rules:
 *  - The switch (cloud-texts-switch.ts) is the newest word of the cloud: the
 *    heartbeat's `sprintTexts` (missing: off), the state row answer's `texts`,
 *    a 403 `texts_off`. While it is on, the switch file exists and
 *    fleet-sprint records (packages/apra-fleet-se/src/sprint-texts.mjs); off,
 *    the file goes and so does every recorded text but the number counters.
 *  - Texts of a sprint are sent only after its state row was taken: run file,
 *    row, then texts. They keep their own record (cloud-sprint-texts.json), so
 *    they go on after the final row, for at most 7 days after the end.
 *  - Every text is cleaned before it leaves: every known secret value (all
 *    its forms) and the usual token shapes become `[removed]`. Names, e-mail
 *    addresses and folders stay, as the contract says. When the secrets cannot
 *    be read, nothing is sent. A value that is replaced or deleted is still
 *    looked for while texts wait; after a restart it can not be, so then the
 *    texts recorded while it was known are deleted (marks in the state file
 *    tell, kept for each sprint with texts that wait).
 *  - Its own single-flight loop and backoff: a slow upload never holds up a
 *    state row, and nothing here ever slows or stops a sprint. Every failure
 *    is contained: one log line, tried again later, or the text is dropped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { DeviceCredentials } from './cloud-device.js';
import { logSafe, readJsonCapped } from './cloud-http.js';
import { secretCleaner } from './cloud-text-cleaner.js';
import { iso, parsePhaseTitle, stepTimes, streakIds } from './cloud-sprint-view.js';
import { redactTokenShapes } from '../utils/redact-known-secrets.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { SPRINT_TEXTS_LOG_FILE, SPRINT_TEXTS_SEQ_FILE, sprintTextsDataDir, sprintTextsPaths } from './sprint-texts-files.js';
import type { TextsSwitch } from './cloud-texts-switch.js';
import { taskInstruction } from '../utils/task-instruction.js';
import { FLEET_TASK_PROMPT_FILE } from '../os/os-commands.js';
import { getProvider } from '../providers/index.js';

export const PROMPT_SCHEMA = 'fleet-sprint-prompt/1';
export const LOG_SCHEMA = 'fleet-sprint-log/1';
export const MAX_PROMPT_BYTES = 10_000_000;
/** Of a longer local log line only its first and last 8,000 characters are kept in memory (4,000 are shown). */
export const RAW_LINE_KEEP = 16_000;
const LOG_READ_CHUNK = 4 * 1024 * 1024;
export const MAX_LOG_PART_BYTES = 2_500_000;
export const PART_CLOSE_LINES = 5000;
export const PART_CLOSE_BYTES = 2_000_000;
export const MAX_LOG_PARTS = 100;
export const MAX_LINE_CHARS = 4000;
export const MAX_PROBLEM_CHARS = 500;
export const MAX_PROMPT_NUMBER = 100_000;
export const REMOVED = '[removed]';
export const CLOUD_SPRINT_TEXTS_STATE_FILE = 'cloud-sprint-texts.json';
export const POLL_MS = 15 * 1000;
export const LOG_MIN_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** So long after its end a sprint's texts are still sent (the cloud's own bound). */
export const AFTER_END_MS = 7 * DAY_MS;
/** A prompt still waiting this long after the end of its sprint gets no reply any more. */
const END_GRACE_MS = 60 * 1000;
/** Without any news for so long after its start, a sprint counts as ended. */
const NEVER_ENDED_MS = 30 * DAY_MS;
/** The secrets are looked at at least this often while a sprint runs. */
const SAMPLE_MS = 10 * 1000;
/** While no sprint runs, so that a secret removed long before a sprint is not taken for one of its own. */
const IDLE_SAMPLE_MS = 60 * 1000;
const RETRY_MIN_MS = 5 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const CLOUD_TIMEOUT_MS = 30 * 1000;
const PUT_TIMEOUT_MS = 100 * 1000;
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_LOCAL_FILE_BYTES = 64 * 1024 * 1024;
const PROMPTS_PER_PASS = 30;
/** Texts longer than this are not searched for a secret broken over lines (that search costs memory per character). */
const FLAT_SEARCH_MAX = 2_000_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 1_000_000_000) : null);

// ------------------------------------------------------------------ cleaning and shapes

export type Clean = (s: string) => string;
/** A Clean that can also work in short pieces, between which the server does its other work. */
export interface TextCleaner extends Clean { later(s: string): Promise<string> }

/** In place of a text that takes too much work to check. */
export const LEFT_OUT = '[This text was left out: it could not be checked for secrets in a reasonable time]';
/** How long cleaning holds the server at a stretch, as far as one step allows. */
const SLICE_MS = 20;
/** The most log lines that are cleaned at once when the views ask for the number of parts. */
const CLEAN_AT_ONCE = 200;

/**
 * The sentence the member's LLM CLI is started with, as its provider builds it,
 * without the log tag in front. null where it can not be told exactly: agy names
 * the task file by a path on the member, and other providers are not known here.
 */
export function memberInstruction(resumed: boolean, provider: string | null, role: string | null): string | null {
  const base = taskInstruction(`${FLEET_TASK_PROMPT_FILE} in the current directory`, resumed);
  if (provider === 'claude' || provider === 'copilot') return base;
  if (provider === 'codex') {
    if (!role) return base;
    const codex = getProvider('codex') as unknown as { roleInstruction(n: string): string };
    return `${codex.roleInstruction(role)} ${base}`;
  }
  return null;
}

/** A role file of the canonical set, as it is installed on a member of a provider. */
export interface RoleFile { relPath: string; content: string; sha256: string }
export interface RoleTextDeps {
  /** The registered member of that name; null when it is not known. */
  member(name: string): { id: string; provider: string } | null;
  canonical(provider: string, role: string): RoleFile | null;
  /** Home-relative folder of the provider's role files; null when the provider has none. */
  agentsDir(provider: string): string | null;
  /** sha256 of every file under `dir` on the member (one round trip); null when it could not be read. */
  probe(memberId: string, dir: string): Promise<Map<string, string> | null>;
  /** The text of one installed file; null when it could not be read. */
  read(memberId: string, dir: string, relPath: string): Promise<string | null>;
  now(): number;
  timeoutMs?: number;
}
const ROLE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ROLE_PROBE_TTL_MS = 60 * 60_000;
const ROLE_PROBE_FAILED_TTL_MS = 10 * 60_000;

/**
 * The text of the role a member really used: the canonical text when the
 * member's installed file has its hash, else the installed text (when what was
 * read has the hash the member reported), else null. One probe per member and
 * role version an hour (10 minutes after a failure), each bounded; it runs in
 * the texts loop, never on a dispatch.
 */
export function createRoleTextResolver(deps: RoleTextDeps): (member: string | null, provider: string | null, role: string) => Promise<string | null> {
  const limit = deps.timeoutMs ?? 20_000;
  const probes = new Map<string, { at: number; ttl: number; hashes: Promise<Map<string, string> | null> }>();
  const reads = new Map<string, Promise<string | null>>();
  const bounded = <T>(p: Promise<T>): Promise<T | null> => new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), limit);
    (t as { unref?(): void }).unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); });
  });
  const sha = (text: string) => createHash('sha256').update(text, 'utf-8').digest('hex');
  return async (memberName, _provider, role) => {
    try {
      if (!memberName || !ROLE_NAME_RE.test(role)) return null;
      const m = deps.member(memberName);
      if (!m) return null;
      const canonical = deps.canonical(m.provider, role);
      const dir = deps.agentsDir(m.provider);
      if (!canonical || !dir) return null;
      const key = `${m.id}|${m.provider}|${canonical.sha256}`;
      let entry = probes.get(key);
      if (!entry || deps.now() - entry.at > entry.ttl) {
        const hashes = bounded(deps.probe(m.id, dir));
        entry = { at: deps.now(), ttl: ROLE_PROBE_TTL_MS, hashes };
        probes.set(key, entry);
        const e = entry;
        void hashes.then((h) => { if (!h) e.ttl = ROLE_PROBE_FAILED_TTL_MS; });
      }
      const hashes = await entry.hashes;
      const installed = hashes?.get(canonical.relPath);
      if (!installed) return null;
      if (installed === canonical.sha256) return canonical.content;
      const rkey = `${m.id}|${canonical.relPath}|${installed}`;
      if (!reads.has(rkey)) reads.set(rkey, bounded(deps.read(m.id, dir, canonical.relPath)));
      const text = await reads.get(rkey)!;
      if (typeof text !== 'string') { reads.delete(rkey); return null; }
      return sha(text) === installed ? text : sha(text.replace(/\r?\n$/, '')) === installed ? text.replace(/\r?\n$/, '') : null;
    } catch {
      return null;
    }
  };
}

/** When a file in the folder was last written; 0 when there is none. */
function lastWrite(dir: string): number {
  try { return Math.max(0, ...fs.readdirSync(dir).map((f) => fs.statSync(path.join(dir, f)).mtimeMs)); } catch { return 0; }
}

/** Every known secret value, however the text writes it, and the usual token shapes become [removed]. Line breaks stay. */
export function textCleaner(secretValues: readonly string[]): TextCleaner {
  const clean = secretCleaner(secretValues, REMOVED);
  const done = (s: string | null) => (s === null ? LEFT_OUT : redactTokenShapes(s, REMOVED));
  let since = performance.now();
  const now_ = (s: string): string => {
    const g = clean(s);
    for (;;) { const r = g.next(); if (r.done) return done(r.value); }
  };
  const later = async (s: string): Promise<string> => {
    const g = clean(s);
    for (;;) {
      if (performance.now() - since > SLICE_MS) { await new Promise<void>((go) => { setImmediate(go); }); since = performance.now(); }
      const r = g.next();
      if (r.done) return done(r.value);
    }
  };
  return Object.assign(now_, { later });
}

export interface Text { text: string; cut?: { at: number; left: number } }

/** Takes `left` characters out of the middle, never inside a surrogate pair. */
export function cutMiddle(s: string, left: number): Text {
  if (left <= 0) return { text: s };
  if (left >= s.length) return { text: '', cut: { at: 0, left: s.length } };
  let at = Math.floor((s.length - left) / 2);
  const hi = (i: number) => { const c = s.charCodeAt(i); return c >= 0xd800 && c <= 0xdbff; };
  if (at > 0 && hi(at - 1)) at--;
  let end = at + left;
  if (end < s.length && end > 0 && hi(end - 1)) end++;
  return { text: s.slice(0, at) + s.slice(end), cut: { at, left: end - at } };
}

/** One line of a local prompt file. */
interface LocalLine { kind?: unknown; [k: string]: unknown }

/** The sent and the last reply line of a local prompt file; an unfinished last line is left out. */
export function parseLocalPrompt(content: string): { sent: Obj | null; reply: Obj | null } {
  const end = content.lastIndexOf('\n');
  let sent: Obj | null = null;
  let reply: Obj | null = null;
  for (const line of (end < 0 ? '' : content.slice(0, end)).split('\n')) {
    if (!line) continue;
    let v: LocalLine;
    try { v = JSON.parse(line); } catch { continue; }
    if (!isObj(v)) continue;
    if (v.kind === 'sent' && !sent) sent = v;
    else if (v.kind === 'reply') reply = v;
  }
  return { sent, reply };
}

export interface PromptExtras {
  /** What the member's agent is started with. */
  instruction: string | null;
  /** The text of the role. */
  role: string | null;
  provider: string | null;
}

function tokensOf(u: unknown): { in: number; out: number; cacheRead: number; cacheWrite: number } | null {
  if (!isObj(u)) return null;
  if (count(u.input_tokens) === null && count(u.output_tokens) === null) return null;
  return { in: count(u.input_tokens) ?? 0, out: count(u.output_tokens) ?? 0, cacheRead: count(u.cache_read_input_tokens) ?? 0, cacheWrite: count(u.cache_creation_input_tokens) ?? 0 };
}

/** The cloud file of one prompt (schema fleet-sprint-prompt/1), cleaned, not yet made to fit. */
export function buildPromptFile(n: number, local: { sent: Obj; reply: Obj | null }, extras: PromptExtras, clean: Clean, over = false): Obj {
  const { sent, reply } = local;
  const t = (v: unknown): Text | null => (typeof v === 'string' && v.length > 0 ? { text: clean(v) } : null);
  const replyState = reply && (reply.state === 'answered' || reply.state === 'no_reply') ? reply.state : null;
  // A prompt whose sprint ended without its reply gets none any more.
  const state = replyState ?? (over ? 'no_reply' : 'waiting');
  const replyText = state === 'answered' ? t(reply?.reply) : null;
  const problemRaw = str(reply?.problem) ?? (state === 'no_reply' && !replyState ? 'The sprint ended before the reply came' : null);
  const problem = problemRaw ? cutMiddle(clean(problemRaw), Math.max(0, clean(problemRaw).length - MAX_PROBLEM_CHARS)).text : null;
  const step = parsePhaseTitle(sent.phase);
  const ids = streakIds(sent.label)?.ids ?? [];
  const name = (v: unknown, max: number) => { const s = str(v); return s ? clean(s).slice(0, max) : null; };
  return {
    schema: PROMPT_SCHEMA,
    n,
    step: step.kind ? { kind: step.kind, cycle: step.cycle, round: step.round } : null,
    role: name(sent.role, 100),
    items: ids.length ? ids.map((id) => clean(id).slice(0, 200)) : null,
    member: name(sent.member, 200),
    provider: name(extras.provider, 100),
    model: name(reply?.model, 100) ?? name(sent.model, 100),
    startedAt: iso(sent.startedAt) ?? iso(Date.now()),
    endedAt: state === 'waiting' ? null : iso(reply?.endedAt),
    sent: { instruction: t(extras.instruction), task: t(sent.task), role: t(extras.role) },
    state,
    reply: replyText,
    problem,
    tokens: tokensOf(reply?.usage),
    costUsd: typeof reply?.cost === 'number' && Number.isFinite(reply.cost) && reply.cost >= 0 ? Math.round(reply.cost * 1e6) / 1e6 : null,
  };
}

/** Within `max` bytes of JSON: the longest text is cut in its middle first, so beginning and end stay. */
export function fitPromptFile(file: Obj, max = MAX_PROMPT_BYTES): Obj {
  const sent = file.sent as Record<string, Text | null>;
  const slots: { get(): Text | null; set(t: Text): void }[] = [
    ...(['instruction', 'task', 'role'] as const).map((k) => ({ get: () => sent[k], set: (t: Text) => { sent[k] = t; } })),
    { get: () => file.reply as Text | null, set: (t: Text) => { file.reply = t; } },
  ];
  const originals = slots.map((s) => s.get()?.text ?? null);
  const taken = slots.map(() => 0);
  for (let i = 0; i < 64; i++) {
    const bytes = Buffer.byteLength(JSON.stringify(file));
    if (bytes <= max) return file;
    let k = -1;
    for (let j = 0; j < slots.length; j++) if (originals[j] !== null && (k < 0 || (slots[j].get()?.text.length ?? 0) > (slots[k].get()?.text.length ?? 0))) k = j;
    if (k < 0) return file;
    // A character is at least one byte of JSON, so this always takes enough or comes back.
    taken[k] = Math.min(originals[k]!.length, taken[k] + Math.max(1, Math.ceil((bytes - max) * 1.05)));
    slots[k].set(cutMiddle(originals[k]!, taken[k]));
  }
  return file;
}

export interface PackedText { gz: Buffer; contentHash: string; checksumSha256: string; raw: number }

export function packText(obj: unknown): PackedText {
  const raw = JSON.stringify(obj);
  const gz = gzipSync(raw);
  return { gz, contentHash: createHash('sha256').update(raw).digest('hex'), checksumSha256: createHash('sha256').update(gz).digest('base64'), raw: Buffer.byteLength(raw) };
}

/** A raw log entry of the local log file. */
/** A line of the local log. `omitted`: characters of a very long line not kept in memory (its middle). */
export interface LogEntry { atMs: number | null; msg: string; omitted?: number }
export interface LogLine { at: string | null; step: string | null; text: string; cut?: { at: number; left: number } }

/** The step whose time contains `atMs`; between two steps the one before; null before the first. */
export function stepAt(atMs: number | null, steps: { id: string; startMs: number }[]): string | null {
  if (atMs === null) return null;
  let found: string | null = null;
  for (const s of steps) { if (s.startMs <= atMs) found = s.id; else break; }
  return found;
}

export function logLine(e: LogEntry, steps: { id: string; startMs: number }[], clean: Clean): LogLine {
  const cleaned = clean(e.msg).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ');
  const t = cutMiddle(cleaned, Math.max(0, cleaned.length - MAX_LINE_CHARS));
  const omitted = e.omitted && e.omitted > 0 ? e.omitted : 0;
  const cut = t.cut ? { at: t.cut.at, left: t.cut.left + omitted } : null;
  return { at: e.atMs === null ? null : new Date(e.atMs).toISOString(), step: stepAt(e.atMs, steps), text: t.text, ...(cut ? { cut } : {}) };
}

const PART_OVERHEAD = Buffer.byteLength(JSON.stringify({ schema: LOG_SCHEMA, part: 100, lines: [] }));

/** How many of `lines` one part holds, and whether that part is full (closed). */
export function fillPart(lines: LogLine[], maxLines = PART_CLOSE_LINES, maxBytes = PART_CLOSE_BYTES): { take: number; full: boolean } {
  let bytes = PART_OVERHEAD;
  let take = 0;
  for (const l of lines) {
    const b = Buffer.byteLength(JSON.stringify(l)) + (take > 0 ? 1 : 0);
    if (take > 0 && bytes + b > maxBytes) return { take, full: true };
    bytes += b;
    take++;
    if (take >= maxLines) return { take, full: true };
  }
  return { take, full: false };
}

// ------------------------------------------------------------------ state

/** A closed part not taken yet: its lines by index and by bytes of the local log, so it is read again from the file, not kept. */
interface PendingPart { part: number; start: number; count: number; byteStart: number; byteEnd: number }

/** The texts record of one sprint, on disk until its texts are done. */
interface TextsRecord {
  viewId: string;
  projectId: string;
  generation: number;
  /** When the sender learned that the sprint ended (epoch ms). */
  endedAt: number | null;
  closedParts: number;
  /** Index of the first line of the open part in the local log. */
  openStart: number;
  /** Closed parts not taken yet. */
  pending: PendingPart[];
  /** The open part is in the cloud with some of its lines: if the local log begins anew, it stays a part of its own. */
  openSent?: true;
  /** The generation the cloud refused (409 stale_generation): waits for the project list. */
  staleGen?: number;
  /** Project lists seen since, that still had that generation. */
  staleLists?: number;
  /** sha256 of the first line of the local log, to tell a log that began anew after a restart. */
  logHead?: string;
  /** No more links: texts_closed, or another device's or a gone sprint. */
  shut?: true;
}

/**
 * `marks`: of the secrets known at the last look. `runs`: for each folder with texts that wait, of those
 * known since its first text. A mark is a random or running number stored with a secret or, for an
 * environment value, a keyed fingerprint; it stays in this file and goes into no upload and no log line; GONE stands for a value that is only in memory any more.
 */
interface TextsState { version: 1; binding: { deviceId: string; workspaceId: string }; sprints: Record<string, TextsRecord>; marks: string[]; runs: Record<string, string[]> }
const GONE = 'gone';

const VIEW_ID_RE = /^[0-9]{13}-[0-9a-f]{24}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function readTextsState(file: string, c: DeviceCredentials): TextsState {
  const out: TextsState = { version: 1, binding: { deviceId: c.deviceId, workspaceId: c.workspaceId }, sprints: {}, marks: [GONE], runs: {} };
  // Without readable marks nobody knows which secrets the texts that wait could show: as if one is gone.
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return out; }
  if (!isObj(raw) || !isObj(raw.binding) || raw.binding.deviceId !== c.deviceId || raw.binding.workspaceId !== c.workspaceId || !isObj(raw.sprints)) return out;
  // What is not a mark matches no secret, as GONE.
  const marksOf = (v: unknown[]) => v.map((m) => (typeof m === 'string' ? m : GONE));
  if (Array.isArray(raw.marks)) out.marks = marksOf(raw.marks);
  if (isObj(raw.runs)) for (const [dir, v] of Object.entries(raw.runs)) out.runs[dir] = Array.isArray(v) ? marksOf(v) : [GONE];
  for (const [id, r] of Object.entries(raw.sprints)) {
    if (!isObj(r) || typeof r.viewId !== 'string' || !VIEW_ID_RE.test(r.viewId) || typeof r.projectId !== 'string' || !PROJECT_ID_RE.test(r.projectId) || !Number.isInteger(r.generation)) continue;
    const int = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0);
    out.sprints[id] = {
      viewId: r.viewId, projectId: r.projectId, generation: r.generation as number,
      endedAt: typeof r.endedAt === 'number' ? r.endedAt : null,
      closedParts: Math.min(int(r.closedParts), MAX_LOG_PARTS), openStart: int(r.openStart),
      pending: Array.isArray(r.pending) ? r.pending.filter((x): x is PendingPart => isObj(x) && [x.part, x.start, x.count, x.byteStart, x.byteEnd].every((v) => Number.isInteger(v) && (v as number) >= 0)) : [],
      ...(r.shut === true ? { shut: true as const } : {}),
      ...(r.openSent === true ? { openSent: true as const } : {}),
      ...(Number.isInteger(r.staleGen) ? { staleGen: r.staleGen as number, staleLists: int(r.staleLists) } : {}),
      ...(typeof r.logHead === 'string' && /^[0-9a-f]{64}$/.test(r.logHead) ? { logHead: r.logHead } : {}),
    };
  }
  return out;
}

// ------------------------------------------------------------------ the sender

export interface CloudSprintTextsDeps {
  fetch: typeof fetch;
  readCredentials(): DeviceCredentials | null;
  log(msg: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  switch: TextsSwitch;
  /** Every secret value known now, with its mark. Throws when they can not be read: nothing is sent then. */
  secretValues(): { value: string; mark: string }[];
  secretsReady?(): boolean;
  /** How many stored values went before anybody could read them: texts that wait then could show one. */
  secretsLost?(): number;
  /** The provider of a member, by its name; null when unknown. */
  memberProvider?(member: string): string | null;
  /** The text of a role as that provider's members have it; null when unknown. */
  /** The text of the role as the member has it installed; null when it can not be told. Bounded, never throws. */
  roleText?(member: string | null, provider: string | null, role: string): Promise<string | null> | string | null;
  /** What the member's agent is started with; null when it can not be told exactly. */
  instruction?(resumed: boolean, provider: string | null, role: string | null): string | null;
  /** The end record of a run (for the steps of a sprint that left the supervisor). */
  endRecord?(runId: string): Obj | null;
  /** Reads `GET device/beads` again (single flight); its list comes back through generations(). */
  refreshProjects?(): void;
  now?(): number;
  random?(): number;
  dataDir?: string;
  stateFile?: string;
}

/** What the sprint views know of one begun sprint. */
export interface SprintTextsTarget {
  runId: string;
  viewId: string;
  projectId: string;
  generation: number;
  /** The cloud took a state row of it. */
  rowTaken: boolean;
  /** The run state the view was built from; null when not known. */
  run: Obj | null;
  ended: boolean;
}

export interface CloudSprintTexts {
  sprint(t: SprintTextsTarget): void;
  /** The state row answer's `texts`. */
  rowSaid(on: boolean): void;
  /** Parts of the sprint's log begun so far, for the run file; 0 while off or without a log. */
  logParts(runId: string, run: Obj | null): number;
  /** What changes when a prompt is numbered or a log line is written; '' while off. The views read the state again when it changes. */
  mark(runId: string): string;
  /** Log lines of a sprint held in memory (the open part only) and log lines cleaned so far; for tests and diagnostics. */
  logStats(runId: string): { held: number; cleaned: number };
  /** A secret was stored on this computer or came from the cloud. */
  secretsChanged(): void;
  /** The newest generation of each project (an ended sprint gets no other news). */
  generations(list: { projectId: string; generation: number }[]): void;
  stop(): void;
  idle(): Promise<void>;
}

type Outcome = { kind: 'done' } | { kind: 'retry'; afterMs?: number } | { kind: 'drop' } | { kind: 'too_large' } | { kind: 'shut' } | { kind: 'off' } | { kind: 'wait' } | { kind: 'stale'; generation: number };

/** A line of the open part: kept raw (for a new cleaning) and as cleaned once. */
interface LogItem extends LogEntry { byteStart: number; byteEnd: number; line?: LogLine; lineKey?: string; cleaned?: { by: Clean; text: string } }
interface LiveLog {
  /** The local file began anew and splitLog has not heard of it yet. */
  anew?: boolean;
  /** Bytes of the local log read so far, and lines in them. */
  offset: number;
  count: number;
  /** Lines from index `base` on (the open part); earlier ones are dropped. */
  base: number;
  entries: LogItem[];
  /** Line count and time of the last upload of the open part. */
  sentLines: number;
  sentAt: number;
  sentFinal: boolean;
  /** The open part as last made, and what it was made from. */
  openKey: string;
  open: LogLine[];
}

interface Live {
  rowTaken: boolean;
  run: Obj | null;
  log: LiveLog;
  /** n -> size:mtime of the version that was taken (a waiting one). */
  sentPrompts: Map<number, string>;
  retryAt: number;
  attempt: number;
}

export function createCloudSprintTexts(deps: CloudSprintTextsDeps): CloudSprintTexts {
  const now = () => (deps.now ? deps.now() : Date.now());
  const random = deps.random ?? Math.random;
  const dataDir = deps.dataDir ?? sprintTextsDataDir();
  const paths = sprintTextsPaths(dataDir);
  const stateFile = deps.stateFile ?? path.join(dataDir, CLOUD_SPRINT_TEXTS_STATE_FILE);
  const live = new Map<string, Live>();
  const said = new Set<string>();
  let state: TextsState | null = null;
  let stored = '';
  let timer: unknown = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  let limitDay = '';
  let cleanCache: { key: string; fn: TextCleaner; gen: number } | null = null;
  /** Log lines cleaned so far (each once per cleaning and step list). */
  let cleanedLines = 0;
  /** run id + n -> the role text the prompt was first sent with, so its final version says the same. */
  const roleOfPrompt = new Map<string, string | null>();

  const once = (key: string, msg: string): void => { if (!said.has(key)) { if (said.size > 1000) said.clear(); said.add(key); deps.log(msg); } };
  const liveOf = (id: string): Live => {
    let l = live.get(id);
    if (!l) { l = { rowTaken: false, run: null, log: { offset: 0, count: 0, base: 0, entries: [], sentLines: 0, sentAt: 0, sentFinal: false, openKey: '', open: [] }, sentPrompts: new Map(), retryAt: 0, attempt: 0 }; live.set(id, l); }
    return l;
  };
  function loadState(c: DeviceCredentials): TextsState {
    if (!state || state.binding.deviceId !== c.deviceId || state.binding.workspaceId !== c.workspaceId) {
      if (state) live.clear();
      state = readTextsState(stateFile, c);
    }
    return state;
  }
  function save(): void {
    if (!state) return;
    const text = JSON.stringify(state);
    if (text === stored) return;
    if (Object.keys(state.sprints).length === 0 && state.marks.length === 0 && !fs.existsSync(stateFile)) { stored = text; return; }
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${stateFile}.${process.pid}.tmp`;
      try { fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, stateFile); enforceOwnerOnly(stateFile); } finally { fs.rmSync(tmp, { force: true }); }
      stored = text;
      said.delete('state');
    } catch (err: any) {
      once('state', `cloud sprint texts: the state could not be stored (${logSafe(err?.code ?? 'error')}); after a restart the log may be sent again from its start`);
    }
  }
  /** The secrets of the last look: each value with its marks. In memory only, as all values here. */
  let known = new Map<string, string[]>();
  /** For each folder with texts that wait: every value known since its first text (and at the look before it). */
  const runValues = new Map<string, Set<string>>();
  /** The folders whose texts wait from an earlier server process, with their marks of then (null: not read yet). */
  const unchecked = new Map<string, string[] | null>([...waitingRuns()].map((d) => [d, null]));
  /** Every mark seen while some are unchecked. */
  const marksHere = new Set<string>();
  let sampledAt = -Infinity;
  let lookTimer: unknown = null;
  let lostSeen = 0;

  function waitingRuns(): Set<string> {
    let runs: string[] = [];
    try { runs = fs.readdirSync(paths.root); } catch { return new Set(); }
    return new Set(runs.filter((r) => { try { return fs.readdirSync(path.join(paths.root, r)).some((f) => f !== SPRINT_TEXTS_SEQ_FILE); } catch { return false; } }));
  }

  /** What was read of the local files is forgotten: they are deleted. `dirs`: only of these folders. */
  function forgetLive(dirs?: Set<string>): void {
    forgotten++;
    for (const [id, l] of live) {
      if (dirs && !dirs.has(path.basename(runDir(id)))) continue;
      resetLog(l.log);
      l.log.sentLines = 0;
      l.log.sentAt = 0;
      l.log.sentFinal = false;
      l.sentPrompts.clear();
    }
    if (!dirs) roleOfPrompt.clear();
  }

  /** Deletes the texts of a folder. False: some could not be deleted. */
  function dropTexts(d: string): boolean {
    let all = true;
    for (const f of fs.readdirSync(path.join(paths.root, d))) if (f !== SPRINT_TEXTS_SEQ_FILE) { try { fs.rmSync(path.join(paths.root, d, f), { force: true }); } catch { all = false; } }
    if (!all) return false;
    runValues.delete(d);
    forgetLive(new Set([d]));
    return true;
  }

  /** Deletes the texts that wait from before the start when a secret of then is not known any more. */
  function checkOld(): void {
    const lost = [...unchecked].filter(([, old]) => old?.some((m) => !marksHere.has(m))).map(([d]) => d);
    for (const d of [...unchecked.keys()]) if (!lost.includes(d)) unchecked.delete(d);
    for (const d of lost) {
      // What could not be deleted is not sent (cleaner) and tried again at the next look.
      if (!dropTexts(d)) continue;
      unchecked.delete(d);
      deps.log(`cloud sprint texts: before the server started a secret was replaced or removed, or its value was only in memory, or the record of the known secrets is gone; the texts of sprint ${logSafe(d)} recorded until now could show it and are deleted`);
    }
    if (unchecked.size === 0) marksHere.clear();
  }

  /** Takes up the secrets known now, beside the earlier ones while texts wait. Throws when they can not be read. */
  function sample(): void {
    if (!state) { const c = deps.readCredentials(); if (!c) return; loadState(c); }
    const st = state!;
    const waiting = waitingRuns();
    const lost = deps.secretsLost?.() ?? 0;
    if (lost !== lostSeen) {
      if (waiting.size) deps.log('cloud sprint texts: a cloud secret was replaced or removed before it could be read; the texts recorded until now could show it and are deleted');
      for (const d of [...waiting]) {
        if (!dropTexts(d)) throw Object.assign(new Error('texts can not be deleted'), { code: 'not_deleted' });
        waiting.delete(d);
        unchecked.delete(d);
      }
      lostSeen = lost;
    }
    const now_ = new Map<string, string[]>();
    try {
      for (const s of deps.secretValues()) now_.set(s.value, [...(now_.get(s.value) ?? []), ...(s.mark ? [s.mark] : [])]);
    } catch (err: any) {
      const code = /^[A-Za-z_]{1,40}$/.test(String(err?.code)) ? ` (${err.code})` : '';
      throw Object.assign(new Error('the secrets of this computer can not be read'), { code: `the secrets of this computer can not be read${code}` });
    }
    sampledAt = now();
    for (const d of [...runValues.keys()]) if (!waiting.has(d)) runValues.delete(d);
    for (const d of waiting) {
      // A folder that is new may hold what was removed since the last look.
      const values = runValues.get(d) ?? new Set(known.keys());
      for (const v of now_.keys()) values.add(v);
      runValues.set(d, values);
    }
    known = now_;
    if (unchecked.size) {
      for (const marks of now_.values()) for (const m of marks) marksHere.add(m);
      for (const [d, old] of [...unchecked]) {
        if (!waiting.has(d)) unchecked.delete(d);
        else if (old === null) unchecked.set(d, st.runs[d] ?? st.marks);
      }
      if (!deps.secretsReady || deps.secretsReady()) checkOld();
    }
    const marks = [...new Set([...now_.values()].flat())].sort();
    const runs: Record<string, string[]> = {};
    for (const [d, values] of runValues) runs[d] = [...new Set([...(unchecked.get(d) ?? []), ...[...values].flatMap((v) => now_.get(v) ?? [GONE])])].sort();
    st.marks = marks;
    st.runs = runs;
    // Writes only what is not stored yet, also what could not be stored the last time.
    save();
  }
  /** As sample(), where the texts can wait: the next pass tries again. */
  function trySample(minMs = 0): void {
    try { if (!stopped && deps.switch.on() && now() - sampledAt >= minMs) sample(); } catch { /* nothing is sent until they can be read */ }
  }
  /** Looks at the secrets also while no sprint runs; more often until the texts from before the start are checked. */
  function look(): void {
    if (lookTimer !== null) deps.clearTimeout(lookTimer);
    lookTimer = null;
    if (stopped || !deps.switch.on()) return;
    lookTimer = deps.setTimeout(() => { lookTimer = null; trySample(SAMPLE_MS / 2); look(); }, unchecked.size ? SAMPLE_MS / 2 : IDLE_SAMPLE_MS);
  }

  function cleaner(id: string): TextCleaner {
    sample();
    if (unchecked.has(path.basename(runDir(id)))) throw Object.assign(new Error('texts from before the start wait for a check'), { code: 'not_checked' });
    const values = [...new Set([...known.keys(), ...[...runValues.values()].flatMap((s) => [...s])])].sort();
    const key = JSON.stringify(values);
    if (!cleanCache || cleanCache.key !== key) cleanCache = { key, fn: textCleaner(values), gen: (cleanCache?.gen ?? 0) + 1 };
    return cleanCache.fn;
  }
  /** Counts each time recorded texts are deleted, so that what was read of them before is not sent. */
  let forgotten = 0;
  /** The texts of a sprint may still be sent, as they were at `seen`. */
  const goesOn = (st: TextsState, id: string, rec: TextsRecord, seen: number): boolean => !stopped && forgotten === seen && st === state && st.sprints[id] === rec && !rec.shut && deps.switch.on();
  const noteLeftOut = (rec: TextsRecord, text: string): void => {
    if (text === LEFT_OUT) once(`${rec.viewId}:leftout`, `cloud sprint texts: a text of sprint view ${rec.viewId} takes too long to check for secrets; it is left out, with a note in its place`);
  };
  /**
   * What `build` makes with cleaned texts, cleaned in short pieces beforehand. Null: the texts were
   * deleted or turned off meanwhile. Secrets that came meanwhile count: then it is done again.
   */
  async function cleaned<T>(st: TextsState, id: string, rec: TextsRecord, build: (clean: Clean) => T): Promise<T | null> {
    const seen = forgotten;
    for (;;) {
      // Before too: while off nothing looks at the secrets.
      if (!goesOn(st, id, rec, seen)) return null;
      const clean = cleaner(id);
      if (!goesOn(st, id, rec, seen)) return null;
      const texts = new Map<string, string>();
      build((s) => { texts.set(s, ''); return s; });
      for (const s of texts.keys()) { const t = await clean.later(s); noteLeftOut(rec, t); texts.set(s, t); }
      if (!goesOn(st, id, rec, seen)) return null;
      const same = cleaner(id) === clean;
      if (!goesOn(st, id, rec, seen)) return null;
      if (same) return build((s) => texts.get(s)!);
    }
  }
  /** Reads the new log lines and cleans them in short pieces, so that splitLog finds them done. False: as `cleaned` null. */
  async function cleanLog(st: TextsState, id: string, rec: TextsRecord, l: Live): Promise<boolean> {
    const seen = forgotten;
    for (;;) {
      if (!goesOn(st, id, rec, seen)) return false;
      const clean = cleaner(id);
      if (!goesOn(st, id, rec, seen)) return false;
      if (readLog(id, l.log, rec)) l.log.anew = true;
      if (rec.closedParts >= MAX_LOG_PARTS) return true;
      const todo = l.log.entries.filter((e) => e.cleaned?.by !== clean);
      if (todo.length === 0) return true;
      for (const e of todo) { const text = await clean.later(e.msg); noteLeftOut(rec, text); e.cleaned = { by: clean, text }; }
    }
  }
  const runDir = (id: string) => paths.runDir(id);
  /** Everything of a sprint goes: its folder and its record. */
  function dropSprint(st: TextsState, id: string, keepRecord = false): void {
    try { fs.rmSync(runDir(id), { recursive: true, force: true }); } catch { /* the sweep tries again */ }
    if (keepRecord && st.sprints[id]) st.sprints[id].shut = true;
    else delete st.sprints[id];
    live.delete(id);
    for (const k of [...roleOfPrompt.keys()]) if (k.startsWith(`${id}|`)) roleOfPrompt.delete(k);
    save();
  }

  // ---------------------------------------------------------------- the log

  /** A local log line as an entry; a very long one keeps only its beginning and end. */
  function entryOf(raw: string): LogEntry | null {
    try {
      const v = JSON.parse(raw);
      if (!isObj(v) || typeof v.msg !== 'string') return null;
      const ms = Date.parse(String(v.at ?? ''));
      const atMs = Number.isFinite(ms) ? ms : null;
      if (v.msg.length <= RAW_LINE_KEEP) return { atMs, msg: v.msg };
      const half = RAW_LINE_KEEP / 2;
      return { atMs, msg: `${v.msg.slice(0, half)}\n${v.msg.slice(-half)}`, omitted: v.msg.length - RAW_LINE_KEEP - 1 };
    } catch {
      return null;
    }
  }

  function resetLog(l: LiveLog): void { l.offset = 0; l.count = 0; l.base = 0; l.entries = []; l.openKey = ''; l.open = []; }

  /**
   * Reads what was appended to the local log since the last read, complete lines only, in steps of
   * at most 4 MB; keeps only the lines from `keepFrom` on. True: the file began anew (texts were off
   * meanwhile).
   */
  function readLog(id: string, l: LiveLog, rec: TextsRecord): boolean {
    const file = path.join(runDir(id), SPRINT_TEXTS_LOG_FILE);
    let fd: number | null = null;
    let reset = false;
    try {
      const size = fs.statSync(file).size;
      if (size < l.offset) { resetLog(l); reset = true; }
      fd = fs.openSync(file, 'r');
      while (l.offset < size) {
        const len = Math.min(size - l.offset, LOG_READ_CHUNK);
        const buf = Buffer.alloc(len);
        const got = fs.readSync(fd, buf, 0, len, l.offset);
        const end = buf.subarray(0, got).lastIndexOf(0x0a);
        if (end < 0) {
          // One line longer than a read: skipped whole when it ends, never kept.
          const more = Buffer.alloc(Math.min(size - l.offset - got, 64 * 1024 * 1024));
          const g2 = fs.readSync(fd, more, 0, more.length, l.offset + got);
          const e2 = more.subarray(0, g2).indexOf(0x0a);
          if (e2 < 0) break;
          const whole = Buffer.concat([buf.subarray(0, got), more.subarray(0, e2)]);
          pushLine(l, rec, whole, l.offset, l.offset + got + e2 + 1);
          l.offset += got + e2 + 1;
          continue;
        }
        let at = 0;
        const chunk = buf.subarray(0, end + 1);
        if (l.offset === 0 && l.count === 0) {
          // From the start: another first line than the one the record knows is a log that began anew.
          const first = chunk.indexOf(0x0a);
          const head = createHash('sha256').update(chunk.subarray(0, first)).digest('hex');
          if (rec.logHead !== undefined && rec.logHead !== head) reset = true;
          if (rec.logHead !== head) { rec.logHead = head; save(); }
        }
        while (at <= end) {
          const nl = chunk.indexOf(0x0a, at);
          pushLine(l, rec, chunk.subarray(at, nl), l.offset + at, l.offset + nl + 1);
          at = nl + 1;
        }
        l.offset += end + 1;
      }
      return reset;
    } catch {
      // No log (any more): when lines were read before, it begins anew.
      if (l.offset > 0) { resetLog(l); return true; }
      return reset;
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
    }
  }

  function pushLine(l: LiveLog, rec: TextsRecord, raw: Buffer, byteStart: number, byteEnd: number): void {
    const e = entryOf(raw.toString('utf-8'));
    if (!e) return;
    const index = l.count++;
    // Lines of parts already closed are not kept; they are read again from the file when needed.
    if (index < rec.openStart) { l.base = l.count; return; }
    if (l.entries.length === 0) l.base = index;
    l.entries.push({ ...e, byteStart, byteEnd });
  }

  /** The lines of a closed part, read again from the local log. */
  function readPart(id: string, p: PendingPart): LogEntry[] | null {
    const file = path.join(runDir(id), SPRINT_TEXTS_LOG_FILE);
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(p.byteEnd - p.byteStart);
      const got = fs.readSync(fd, buf, 0, buf.length, p.byteStart);
      if (got !== buf.length) return null;
      const out: LogEntry[] = [];
      let at = 0;
      while (at < buf.length) {
        let nl = buf.indexOf(0x0a, at);
        if (nl < 0) nl = buf.length;
        const e = entryOf(buf.subarray(at, nl).toString('utf-8'));
        if (e) out.push(e);
        at = nl + 1;
      }
      return out.length === p.count ? out : null;
    } catch {
      return null;
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
    }
  }

  function stepsOf(id: string, l: Live): { steps: { id: string; startMs: number }[]; limitMs: number } {
    const run = l.run ?? deps.endRecord?.(id) ?? null;
    if (run && !l.run) l.run = run;
    const steps = run ? stepTimes(run).map((s) => ({ id: s.id, startMs: Date.parse(s.startedAt) })).filter((s) => Number.isFinite(s.startMs)) : [];
    const rec = state?.sprints[id];
    // Lines after the state the steps came from could belong to a step not known yet.
    const updated = run ? Date.parse(String(run.updatedAt ?? '')) : NaN;
    const limitMs = rec?.endedAt != null || !run ? Infinity : Number.isFinite(updated) ? updated : -Infinity;
    return { steps, limitMs };
  }

  /** Closes the parts that are full; the open part is from openStart to `limit`. Each line is cleaned once per cleaning and step list. */
  function splitLog(id: string, rec: TextsRecord, l: Live): LogLine[] {
    // Here, so that the kept lines are always marked with the cleaning that made them.
    const clean = cleaner(id);
    const log = l.log;
    const reset = readLog(id, log, rec) || log.anew === true;
    delete log.anew;
    if (reset || rec.openStart > log.count) {
      // The local log began anew (texts were off meanwhile): what of the open part is in the cloud stays a part of its own.
      if (rec.openSent && rec.closedParts < MAX_LOG_PARTS) rec.closedParts++;
      delete rec.openSent;
      rec.openStart = 0;
      rec.pending = [];
      log.sentLines = 0;
      log.sentAt = 0;
      save();
      // Read again from the start with the new boundary.
      resetLog(log);
      readLog(id, log, rec);
    }
    // After the last part no line is kept or sent any more.
    if (rec.closedParts >= MAX_LOG_PARTS) { log.entries = []; log.base = log.count; log.open = []; log.openKey = ''; return log.open; }
    const { steps, limitMs } = stepsOf(id, l);
    const lineKey = `${cleanCache?.gen ?? 0}|${steps.length}`;
    const item = (i: number): LogItem => log.entries[i - log.base];
    const lineAt = (i: number): LogLine => {
      const it = item(i);
      if (it.lineKey !== lineKey || !it.line) { 
        if (it.cleaned?.by !== clean) { it.cleaned = { by: clean, text: clean(it.msg) }; noteLeftOut(rec, it.cleaned.text); }
        const { text } = it.cleaned;
        it.line = logLine(it, steps, () => text);
        it.lineKey = lineKey; cleanedLines++;
      }
      return it.line;
    };
    let limit = log.count;
    if (limitMs !== Infinity) { limit = rec.openStart; while (limit < log.count && item(limit).atMs !== null && (item(limit).atMs as number) <= limitMs) limit++; }
    let changed = false;
    while (rec.closedParts < MAX_LOG_PARTS && rec.openStart < limit) {
      const lines: LogLine[] = [];
      for (let i = rec.openStart; i < limit; i++) lines.push(lineAt(i));
      const { take, full } = fillPart(lines);
      if (!full) break;
      rec.pending.push({ part: rec.closedParts + 1, start: rec.openStart, count: take, byteStart: item(rec.openStart).byteStart, byteEnd: item(rec.openStart + take - 1).byteEnd });
      rec.closedParts++;
      rec.openStart += take;
      // The closed lines leave memory; the part is read again from the file for its upload.
      log.entries.splice(0, rec.openStart - log.base);
      log.base = rec.openStart;
      delete rec.openSent;
      log.sentLines = 0;
      log.sentAt = 0;
      changed = true;
    }
    if (changed) save();
    const key = `${rec.closedParts}|${rec.openStart}|${limit}|${lineKey}`;
    if (key !== log.openKey) {
      const open: LogLine[] = [];
      if (rec.closedParts < MAX_LOG_PARTS) for (let i = rec.openStart; i < limit; i++) open.push(lineAt(i));
      log.open = open;
      log.openKey = key;
    }
    return log.open;
  }

  function partsOf(rec: TextsRecord, openLines: number): number {
    return Math.min(MAX_LOG_PARTS, rec.closedParts + (openLines > 0 ? 1 : 0));
  }

  // ---------------------------------------------------------------- uploads

  async function cloud(c: DeviceCredentials, route: string, body: unknown): Promise<{ status: number; body: Obj | null } | null> {
    try {
      const res = await deps.fetch(`${c.server}/v1/ws/${encodeURIComponent(c.workspaceId)}${route}`, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${c.credential}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const b = await readJsonCapped(res, MAX_REPLY_BYTES);
      return { status: res.status, body: isObj(b) ? b : null };
    } catch {
      return null;
    }
  }

  /** The presigned PUT: exactly its headers, never the device credential; the URL is never logged. 0: it failed. */
  async function put(link: Obj, gz: Buffer): Promise<number> {
    if (typeof link.url !== 'string' || !/^https:\/\//.test(link.url) || !isObj(link.headers)) return 0;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(link.headers)) if (typeof v === 'string') headers[k] = v;
    try {
      const res = await deps.fetch(link.url, { method: 'PUT', redirect: 'manual', headers, body: new Uint8Array(gz), signal: AbortSignal.timeout(PUT_TIMEOUT_MS) });
      void res.body?.cancel().catch(() => {});
      return res.status;
    } catch {
      return 0;
    }
  }

  async function upload(c: DeviceCredentials, rec: TextsRecord, what: string, fields: Obj, packed: PackedText): Promise<Outcome> {
    // The link of a slower upload is answered 412, an expired one 403: one more link, then a later pass.
    for (let i = 0; i < 2; i++) {
      const generation = rec.generation;
      const r = await cloud(c, `/device/projects/${rec.projectId}/sprints/${rec.viewId}/upload-link`, {
        generation, ...fields, contentHash: packed.contentHash, checksumSha256: packed.checksumSha256, bytes: packed.gz.length,
      });
      if (!r || r.status >= 500) return { kind: 'retry' };
      if (r.status === 200 && r.body) {
        if (r.body.unchanged === true) return { kind: 'done' };
        const s = await put(r.body, packed.gz);
        if (s === 200) return { kind: 'done' };
        if (s === 412 || s === 403) continue;
        return { kind: 'retry' };
      }
      const err = isObj(r.body?.error) ? r.body.error : {};
      const code = typeof err.code === 'string' ? err.code : `HTTP ${r.status}`;
      const after = [err.retryAfterSec, r.body?.retryAfterSec].find((v): v is number => typeof v === 'number' && v >= 0 && v <= 86_400);
      if (r.status === 429) return { kind: 'retry', ...(after !== undefined ? { afterMs: after * 1000 } : {}) };
      if (r.status === 403 && code === 'texts_off') return { kind: 'off' };
      if (r.status === 403 && code === 'texts_daily_limit') {
        const day = new Date(now()).toISOString().slice(0, 10);
        if (limitDay !== day) { limitDay = day; deps.log('cloud sprint texts: the cloud refused more texts of this device for today (UTC); texts are dropped until tomorrow, sprints go on'); }
        return { kind: 'drop' };
      }
      if (code === 'texts_closed' || code === 'not_supervisor' || code === 'not_found' || code === 'project_not_found') {
        once(`${rec.viewId}:shut:${code}`, `cloud sprint texts: no more texts of sprint view ${rec.viewId} are taken (${logSafe(code)}); its recorded texts are deleted`);
        return { kind: 'shut' };
      }
      if (r.status === 409 && code === 'no_sprint') return { kind: 'wait' };
      if (r.status === 409 && code === 'stale_generation') return { kind: 'stale', generation };
      if (r.status === 413) return { kind: 'too_large' };
      if (r.status === 400) {
        once(`${rec.viewId}:400:${what}:${String(err.field ?? '')}`, `cloud sprint texts: ${what} of sprint view ${rec.viewId} was refused (${logSafe(code)}${typeof err.field === 'string' ? `, field ${logSafe(err.field)}` : ''}); it is dropped`);
        return { kind: 'drop' };
      }
      // A 401, a 403 or 404 of a gateway without a known code: later.
      return { kind: 'retry', ...(r.status === 401 ? { afterMs: RETRY_MAX_MS } : {}) };
    }
    return { kind: 'retry' };
  }

  async function promptExtras(id: string, n: number, sent: Obj): Promise<PromptExtras> {
    const member = str(sent.member);
    let provider: string | null = null;
    try { provider = member && deps.memberProvider ? deps.memberProvider(member) : null; } catch { provider = null; }
    const role = str(sent.role);
    let roleText: string | null = null;
    if (role && deps.roleText) {
      const key = `${id}|${n}`;
      if (!roleOfPrompt.has(key)) {
        let v: string | null = null;
        try { v = await deps.roleText(member, provider, role); } catch { v = null; }
        roleOfPrompt.set(key, typeof v === 'string' ? v : null);
      }
      roleText = roleOfPrompt.get(key) ?? null;
    }
    let instruction: string | null = null;
    try { instruction = deps.instruction ? deps.instruction(sent.resumed === true, provider, role) : null; } catch { instruction = null; }
    return { instruction, role: roleText, provider };
  }


  /** One sprint's prompts and log. 'stop': nothing more this pass for it. */
  async function sendSprint(c: DeviceCredentials, st: TextsState, id: string, rec: TextsRecord, l: Live): Promise<Outcome> {
    const over = rec.endedAt !== null;

    // Closed parts of the log first: they never change. The views may close the open part during an
    // upload, so the log is split again until none is left. The secrets are looked at for every text.
    if (!await cleanLog(st, id, rec, l)) return { kind: 'retry' };
    let open = splitLog(id, rec, l);
    while (rec.pending.length) {
      const p = rec.pending[0];
      const { steps } = stepsOf(id, l);
      const entries = readPart(id, p);
      if (!entries) {
        once(`${rec.viewId}:partgone:${p.part}`, `cloud sprint texts: log part ${p.part} of sprint view ${rec.viewId} can no longer be read; it is dropped`);
        rec.pending.shift();
        save();
        if (!rec.pending.length) open = splitLog(id, rec, l);
        continue;
      }
      const lines = await cleaned(st, id, rec, (clean) => entries.map((e) => logLine(e, steps, clean)));
      if (!lines) return { kind: 'retry' };
      const part = { schema: LOG_SCHEMA, part: p.part, lines };
      const packed = packText(part);
      const a = packed.raw > MAX_LOG_PART_BYTES ? { kind: 'too_large' as const } : await upload(c, rec, `log part ${p.part}`, { piece: 'log', part: p.part }, packed);
      if (a.kind === 'too_large') { once(`${rec.viewId}:part:${p.part}`, `cloud sprint texts: log part ${p.part} of sprint view ${rec.viewId} is too large; it is dropped`); }
      else if (a.kind !== 'done' && a.kind !== 'drop') return a;
      if (rec.pending[0] === p) { rec.pending.shift(); save(); }
      if (!await cleanLog(st, id, rec, l)) return { kind: 'retry' };
      if (!rec.pending.length) open = splitLog(id, rec, l);
    }
    // The open part: at most every 60 s on new lines, and once at the end.
    if (open.length > 0 && rec.closedParts < MAX_LOG_PARTS) {
      const due = over ? !l.log.sentFinal || open.length !== l.log.sentLines : open.length !== l.log.sentLines && now() - l.log.sentAt >= LOG_MIN_MS;
      if (due) {
        const n = rec.closedParts + 1;
        const start = rec.openStart;
        const packed = packText({ schema: LOG_SCHEMA, part: n, lines: open });
        const a = packed.raw > MAX_LOG_PART_BYTES ? { kind: 'too_large' as const } : await upload(c, rec, `log part ${n}`, { piece: 'log', part: n }, packed);
        if (a.kind === 'done' || a.kind === 'drop' || a.kind === 'too_large') {
          // Closed meanwhile: it goes once more, whole, as a closed part.
          if (rec.closedParts !== n - 1 || rec.openStart !== start) return { kind: 'done' };
          l.log.sentLines = open.length;
          l.log.sentAt = now();
          if (over) l.log.sentFinal = true;
          if (!rec.openSent) { rec.openSent = true; save(); }
        } else return a;
      }
    } else if (over) l.log.sentFinal = true;

    // The prompts, oldest first.
    let names: string[] = [];
    try { names = fs.readdirSync(runDir(id)); } catch { names = []; }
    const numbers = names.map((f) => /^([0-9]{1,6})\.jsonl$/.exec(f)).filter((m): m is RegExpExecArray => !!m).map((m) => Number(m[1])).filter((n) => n >= 1 && n <= MAX_PROMPT_NUMBER).sort((a, b) => a - b);
    let done = 0;
    for (const n of numbers) {
      if (stopped || done >= PROMPTS_PER_PASS) break;
      const file = path.join(runDir(id), `${n}.jsonl`);
      let stat: fs.Stats;
      try { stat = fs.statSync(file); } catch { continue; }
      const sig = `${stat.size}:${stat.mtimeMs}`;
      const settled = over && rec.endedAt !== null && now() - rec.endedAt >= END_GRACE_MS;
      if (l.sentPrompts.get(n) === sig && !settled) continue;
      if (stat.size > MAX_LOCAL_FILE_BYTES) {
        once(`${rec.viewId}:big:${n}`, `cloud sprint texts: prompt ${n} of sprint view ${rec.viewId} is too large to read; it is dropped`);
        try { fs.rmSync(file, { force: true }); } catch { /* later */ }
        continue;
      }
      let local: { sent: Obj | null; reply: Obj | null };
      try { local = parseLocalPrompt(fs.readFileSync(file, 'utf-8')); } catch { continue; }
      if (!local.sent) continue;
      done++;
      const extras = await promptExtras(id, n, local.sent);
      const { sent, reply } = local;
      const built = await cleaned(st, id, rec, (clean) => buildPromptFile(n, { sent, reply }, extras, clean, settled));
      if (!built) return { kind: 'retry' };
      const waiting = built.state === 'waiting';
      let max = MAX_PROMPT_BYTES;
      let a: Outcome = { kind: 'too_large' };
      for (let i = 0; i < 2 && a.kind === 'too_large'; i++) {
        // From the whole text each time, so `cut` counts all that is missing; the second time half of what was refused.
        const packed = packText(fitPromptFile(structuredClone(built), max));
        max = Math.floor(Math.min(max, packed.raw) / 2);
        a = packed.raw > MAX_PROMPT_BYTES ? { kind: 'too_large' } : await upload(c, rec, `prompt ${n}`, { piece: 'prompt', n, waiting }, packed);
      }
      if (a.kind === 'too_large') {
        once(`${rec.viewId}:large:${n}`, `cloud sprint texts: prompt ${n} of sprint view ${rec.viewId} does not fit even when cut; it is dropped`);
        a = { kind: 'drop' };
      }
      if (a.kind === 'done' && waiting) { l.sentPrompts.set(n, sig); continue; }
      if (a.kind === 'done' || a.kind === 'drop') {
        try { fs.rmSync(file, { force: true }); } catch { /* deleted at the next pass */ }
        l.sentPrompts.delete(n);
        continue;
      }
      return a;
    }
    return { kind: 'done' };
  }

  /** True when nothing of the sprint is left to send, and its process had time for its last lines. */
  function finished(id: string, rec: TextsRecord, l: Live): boolean {
    if (rec.endedAt === null || !l.log.sentFinal || now() - rec.endedAt < END_GRACE_MS || now() - l.log.sentAt < END_GRACE_MS) return false;
    const open = splitLog(id, rec, l);
    if (rec.pending.length || open.length !== l.log.sentLines) return false;
    try { return !fs.readdirSync(runDir(id)).some((f) => /^[0-9]+\.jsonl$/.test(f)); } catch { return true; }
  }

  async function pass(): Promise<void> {
    const c = deps.readCredentials();
    if (!c || !deps.switch.on()) return;
    // Before the secrets check: an ended sprint's texts in the state keep the loop going.
    const st = loadState(c);
    trySample();
    if (deps.secretsReady && !deps.secretsReady()) return;
    for (const [id, rec] of Object.entries(st.sprints)) {
      if (stopped || !deps.switch.on()) return;
      const l = liveOf(id);
      if (rec.shut) { try { fs.rmSync(runDir(id), { recursive: true, force: true }); } catch { /* later */ } }
      // The end of a sprint may never be heard of (its view is gone): then its start or, when later, its last text decides.
      if (rec.shut && rec.endedAt !== null && now() - rec.endedAt > AFTER_END_MS) { delete st.sprints[id]; save(); continue; }
      if (rec.endedAt === null && !l.rowTaken && now() - Math.max(Number(rec.viewId.slice(0, 13)), lastWrite(runDir(id))) > NEVER_ENDED_MS) { dropSprint(st, id); continue; }
      if (rec.shut) continue;
      if (rec.endedAt !== null && now() - rec.endedAt > AFTER_END_MS) {
        once(`${rec.viewId}:old`, `cloud sprint texts: the texts of sprint view ${rec.viewId} that were not sent within 7 days of its end are dropped`);
        dropSprint(st, id);
        continue;
      }
      // After a restart the row of an ended sprint was taken before; of a running one the views tell.
      if (!l.rowTaken && rec.endedAt === null) continue;
      if (now() < l.retryAt) continue;
      if (rec.staleGen !== undefined && l.retryAt === 0) {
        // Waiting for the project list; asked again when it did not come.
        try { deps.refreshProjects?.(); } catch { /* asked again later */ }
        l.retryAt = now() + RETRY_MAX_MS;
        continue;
      }
      let a: Outcome;
      try {
        a = await sendSprint(c, st, id, rec, l);
      } catch (err: any) {
        once(`texts:${id}`, `cloud sprint texts: texts of sprint ${logSafe(id)} could not be sent (${logSafe(err?.code ?? err?.name ?? 'error')}); tried again later`);
        a = { kind: 'retry' };
      }
      // The late answer to an earlier join says nothing about this one.
      if (a.kind === 'off') { if (deps.readCredentials()?.credential === c.credential) deps.switch.learn(false); return; }
      if (a.kind === 'shut') { dropSprint(st, id, true); continue; }
      if (a.kind === 'wait') { l.retryAt = now() + POLL_MS; continue; }
      if (a.kind === 'stale') {
        // Changed during the upload: the new one was not refused.
        if (rec.generation !== a.generation) { schedule(0); continue; }
        // The contract: read device/beads again and send with its generation.
        rec.staleGen = rec.generation;
        rec.staleLists = 0;
        save();
        try { deps.refreshProjects?.(); } catch { /* asked again later */ }
        l.retryAt = now() + RETRY_MAX_MS;
        continue;
      }
      if (a.kind === 'retry') {
        const step = Math.min(RETRY_MIN_MS * 2 ** Math.min(l.attempt, 10), RETRY_MAX_MS);
        l.attempt++;
        l.retryAt = now() + (a.afterMs ?? step / 2 + random() * (step / 2));
        continue;
      }
      l.attempt = 0;
      l.retryAt = 0;
      if (rec.staleGen !== undefined) { delete rec.staleGen; delete rec.staleLists; save(); }
      // The record stays: a line written later must not begin the sprint's log anew in the cloud.
      let over = false;
      try { over = finished(id, rec, l); } catch { /* the next pass */ }
      if (over) dropSprint(st, id, true);
    }
    // Folders of sprints never shown in the cloud are swept by the switch's own look-over (cloud-texts-switch.ts).
  }

  function wanted(): boolean {
    if (stopped || !deps.switch.on()) return false;
    if (!state) { const c = deps.readCredentials(); if (!c) return false; loadState(c); }
    // One that is shut or not heard of since the start waits for the views, not for this loop.
    return Object.entries(state!.sprints).some(([id, r]) => !r.shut && (r.endedAt !== null || live.get(id)?.rowTaken === true));
  }

  let timerAt = 0;
  let again = false;
  function schedule(ms: number): void {
    if (stopped) return;
    // Asked again while a pass runs: one more pass follows it at once.
    if (running) { if (ms === 0) again = true; return; }
    if (timer !== null) {
      if (timerAt <= now() + ms) return;
      deps.clearTimeout(timer);
      timer = null;
    }
    timerAt = now() + ms;
    timer = deps.setTimeout(() => {
      timer = null;
      running = (async () => {
        try { await pass(); } catch (err: any) { once(`pass:${err?.name}`, `cloud sprint texts: a pass failed (${logSafe(err?.code ?? err?.name ?? 'error')}); tried again later`); }
      })().finally(() => {
        running = null;
        const soon = again;
        again = false;
        let go = false;
        try { go = wanted(); } catch { go = false; }
        if (go) schedule(soon ? 0 : POLL_MS);
      });
    }, ms);
  }

  const api: CloudSprintTexts = {
    sprint(t) {
      try {
        if (stopped) return;
        const c = deps.readCredentials();
        if (!deps.switch.on()) {
          // Only the end is noted, so that a later on finds nothing to wait for.
          const known = t.ended && c ? loadState(c).sprints[t.runId] : undefined;
          if (known && known.viewId === t.viewId && known.endedAt === null) { known.endedAt = now(); save(); }
          return;
        }
        if (!c || !VIEW_ID_RE.test(t.viewId) || !PROJECT_ID_RE.test(t.projectId)) return;
        const st = loadState(c);
        let rec = st.sprints[t.runId];
        if (!rec) {
          // Only a sprint that recorded something gets a record.
          if (!fs.existsSync(runDir(t.runId))) return;
          rec = st.sprints[t.runId] = { viewId: t.viewId, projectId: t.projectId, generation: t.generation, endedAt: null, closedParts: 0, openStart: 0, pending: [] };
        }
        if (rec.viewId !== t.viewId) return;
        rec.generation = t.generation;
        if (t.ended && rec.endedAt === null) rec.endedAt = now();
        if (rec.shut) { fs.rmSync(runDir(t.runId), { recursive: true, force: true }); save(); return; }
        const l = liveOf(t.runId);
        if (t.run) l.run = t.run;
        if (t.rowTaken) l.rowTaken = true;
        save();
        if (l.rowTaken || rec.endedAt !== null) schedule(0);
      } catch (err: any) {
        once(`sprint:${t.runId}`, `cloud sprint texts: sprint ${logSafe(t.runId)} could not be taken up (${logSafe(err?.code ?? err?.name ?? 'error')})`);
      }
    },
    rowSaid(on) { try { if (on !== deps.switch.on()) deps.switch.learn(on); } catch { /* the heartbeat tells again */ } },
    logParts(runId, run) {
      try {
        if (!deps.switch.on()) return 0;
        if (!state) { const c = deps.readCredentials(); if (!c) return 0; loadState(c); }
        const rec = state!.sprints[runId];
        if (!rec || rec.shut) return 0;
        const l = liveOf(runId);
        if (run) l.run = run;
        // Many lines to clean (after a restart or a new secret): the next pass does it without holding the
        // server, and only then a part can turn out full. The last word on a sprint counts them all now.
        if (!run?.endedAt && rec.endedAt === null && rec.closedParts < MAX_LOG_PARTS) {
          const by = cleaner(runId);
          if (readLog(runId, l.log, rec)) l.log.anew = true;
          if (l.log.entries.filter((e) => e.cleaned?.by !== by).length > CLEAN_AT_ONCE) { schedule(0); return partsOf(rec, l.log.entries.length); }
        }
        return partsOf(rec, splitLog(runId, rec, l).length);
      } catch {
        return 0;
      }
    },
    logStats(runId) { return { held: live.get(runId)?.log.entries.length ?? 0, cleaned: cleanedLines }; },
    mark(runId) {
      if (!deps.switch.on()) return '';
      trySample(SAMPLE_MS);
      const dir = runDir(runId);
      let seq = '';
      let log = 0;
      try { seq = fs.readFileSync(path.join(dir, 'seq'), 'utf-8'); } catch { /* none yet */ }
      try { log = fs.statSync(path.join(dir, SPRINT_TEXTS_LOG_FILE)).size; } catch { /* none yet */ }
      return seq || log ? `${seq}|${log}` : '';
    },
    secretsChanged() { trySample(); },
    generations(list) {
      try {
        if (!state) { const c = deps.readCredentials(); if (!c) return; loadState(c); }
        if (!state) return;
        let changed = false;
        let go = false;
        for (const [id, rec] of Object.entries(state.sprints)) {
          if (rec.shut) continue;
          const p = list.find((x) => x.projectId === rec.projectId);
          if (rec.staleGen !== undefined) {
            // The list has only the projects this device supervises: without the project, or still at
            // the refused generation after two lists, this device is no longer its supervisor.
            const still = p && p.generation === rec.staleGen && (rec.staleLists ?? 0) + 1 >= 2;
            if (!p || still) {
              once(`${rec.viewId}:shut:stale`, `cloud sprint texts: this device no longer supervises the project of sprint view ${rec.viewId}; its recorded texts are deleted`);
              dropSprint(state, id, true);
              continue;
            }
            if (p.generation === rec.staleGen) { rec.staleLists = (rec.staleLists ?? 0) + 1; changed = true; continue; }
            rec.generation = p.generation;
            delete rec.staleGen;
            delete rec.staleLists;
            const l = live.get(id);
            if (l) { l.retryAt = 0; l.attempt = 0; }
            changed = true;
            go = true;
            continue;
          }
          if (p && Number.isInteger(p.generation) && p.generation !== rec.generation) { rec.generation = p.generation; changed = true; }
        }
        if (changed) save();
        if (go) schedule(0);
      } catch { /* the next list */ }
    },
    stop() { stopped = true; if (timer !== null) deps.clearTimeout(timer); timer = null; if (lookTimer !== null) deps.clearTimeout(lookTimer); lookTimer = null; },
    async idle() { while (running) await running; },
  };
  // Texts that wait from before a restart are sent without waiting for news of their sprint.
  deps.switch.subscribe((on) => {
    if (on) { trySample(); look(); schedule(0); return; }
    // Off deletes the local files: what was read of them is forgotten, so a later on starts from the new files.
    forgetLive();
  });
  if (deps.switch.on()) { trySample(); look(); schedule(0); }
  return api;
}
