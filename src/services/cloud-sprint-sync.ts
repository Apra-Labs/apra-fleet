/**
 * Sprint views, the sender (cloud contract: docs/api-contract.md "Sprint
 * views"): shows the fleet-sprint runs of this device in the cloud. Runs in
 * the fleet server, started by the cloud secret sync, so only on a joined
 * device with cloud.deviceSync on.
 *
 * Rules:
 *  - The sprints are read over the local HTTP API of the supervisor, GET only,
 *    with a timeout. The live state file of a run is never opened: on Windows
 *    a reader makes the engine's own replace and final move of that file fail.
 *    Nothing in the supervisor or a sprint waits for this module.
 *  - Nothing is polled while no project of `GET device/beads` has a prefix and
 *    no begun sprint is open. The project list comes from the beads sync.
 *  - A sprint is begun only when it was seen alive (no backfill) and when its
 *    backlog has the prefix AND the git repository of exactly one project: a
 *    prefix alone is no identity (a fork or another repository can have the
 *    same). Unknown is no match. It keeps its project.
 *  - First the run file, then the state row that names its hash. Row: on a
 *    change at most every 15 s, else every 5 minutes. Run file: at most every
 *    60 s. At the end both at once; the final row stays on disk until it is
 *    answered 200. Always the newest state, never a queue.
 *  - Every failure is contained here: one log line, tried again later.
 *
 * What the pieces hold and what never leaves the device: cloud-sprint-view.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DeviceCredentials } from './cloud-device.js';
import type { CloudSprintTexts } from './cloud-sprint-texts.js';
import { repositoryKey } from './cloud-device-upload.js';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { logSafe, readJsonCapped } from './cloud-http.js';
import {
  backlogPrefixOf, backlogRemoteOf, buildSprintView, ENDED, finishedPrompts, packRun, endWordOf, prepareClean, replyFacts, stateWord, viewIdOf,
  type BuiltView, type CleanContext, type ReplyFacts, type SprintRow, type SprintWord,
} from './cloud-sprint-view.js';

export const CLOUD_SPRINT_STATE_FILE = 'cloud-sprint-views.json';
export const POLL_MS = 15 * 1000;
export const ROW_MIN_MS = 15 * 1000;
export const ROW_REPEAT_MS = 5 * 60 * 1000;
export const RUN_MIN_MS = 60 * 1000;
const LOCAL_TIMEOUT_MS = 10 * 1000;
const CLOUD_TIMEOUT_MS = 30 * 1000;
const PUT_TIMEOUT_MS = 100 * 1000;
const RETRY_MIN_MS = 5 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const MAX_LOCAL_BYTES = 64 * 1024 * 1024;
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_BOOTSTRAP_BYTES = 4 * 1024 * 1024;
const GIVE_UP_MS = 30 * 24 * 60 * 60 * 1000;
/** Answers after which nothing is sent until beadsSeq is another one. */
const STOP_CODES = new Set(['not_supervisor', 'not_found', 'project_not_found', 'stale_generation']);
/** Replies read per sprint and poll. */
const MAX_REPLIES = 20;
/** Polls without a summary before a live sprint is unresponsive. */
const SILENT_POLLS = 2;
/** Polls without the sprint, its end record or a word of its end before it has crashed: a restarting supervisor may miss it once. */
const GONE_POLLS = 2;
/** Answers in one attempt that change what is sent (seq, a field, a shorter text). */
const MAX_CORRECTIONS = 4;
/** Row fields that may be left out when the cloud refuses them. */
const OPTIONAL_FIELDS = new Set<string>(['cloudRunId', 'pause', 'now', 'items', 'questions', 'endedAt', 'cost', 'goal', 'maxCycles', 'branch', 'base', 'result', 'reason', 'prUrl', 'run']);
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VIEW_ID_RE = /^[0-9]{13}-[0-9a-f]{24}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One project of GET device/beads, as far as this module needs it. */
export interface SprintProject { projectId: string; generation: number; prefix: string | null; beadsRepositoryId?: string }

/** One spelling for the ssh, https and git+ forms of a remote, without login; null when it is none of a host. */
export function remoteKey(url: string): string | null {
  const u = url.trim().replace(/^git\+/i, '');
  const key = repositoryKey(/:\/\//.test(u) || /^[^/]*@/.test(u) || !/^[\w.-]{2,}:/.test(u) ? u : `git@${u}`);
  return key && !key.startsWith('/') ? key.replace(/^([^/:]+):(?:22|443)\//, '$1/') : null;
}

type SentRow = SprintRow & { run?: { contentHash: string; bytes: number } | null };

/** One begun sprint, on disk until its final row was taken. */
interface SprintRecord {
  viewId: string;
  projectId: string;
  generation: number;
  /** Of the last row the cloud took. */
  seq: number;
  /** The newest row that was built: after a crash it is what is known of the sprint. */
  row?: SentRow;
  /** The final row waits for its 200. */
  final?: boolean;
  /** The most log parts a run file named (Sprint texts): parts in the cloud stay named, also while texts are off. */
  logParts?: number;
}

interface SprintState { version: 1; binding: { deviceId: string; workspaceId: string }; sprints: Record<string, SprintRecord> }

export function cloudSprintStatePath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_SPRINT_STATE_FILE);
}

/** A missing, unreadable or foreign (another device or workspace) state is an empty one. */
export function readSprintState(file: string, c: DeviceCredentials): SprintState {
  const out: SprintState = { version: 1, binding: { deviceId: c.deviceId, workspaceId: c.workspaceId }, sprints: {} };
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return out; }
  if (!isObj(raw) || !isObj(raw.binding) || raw.binding.deviceId !== c.deviceId || raw.binding.workspaceId !== c.workspaceId || !isObj(raw.sprints)) return out;
  for (const [id, r] of Object.entries(raw.sprints)) {
    if (!isObj(r) || typeof r.viewId !== 'string' || !VIEW_ID_RE.test(r.viewId) || typeof r.projectId !== 'string' || !PROJECT_ID_RE.test(r.projectId)
      || !Number.isInteger(r.generation) || !Number.isInteger(r.seq)) continue;
    out.sprints[id] = {
      viewId: r.viewId, projectId: r.projectId, generation: r.generation as number, seq: r.seq as number,
      ...(isObj(r.row) && typeof r.row.startedAt === 'string' ? { row: r.row as unknown as SentRow } : {}),
      ...(r.final === true ? { final: true } : {}),
      ...(Number.isInteger(r.logParts) && (r.logParts as number) > 0 ? { logParts: Math.min(r.logParts as number, 100) } : {}),
    };
  }
  return out;
}

function writeSprintState(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
    enforceOwnerOnly(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * The end record of a run: old_runs/<runId>.json in the service data
 * directory. Only for a sprint that left the supervisor's list: the engine
 * moved the file there when it ended, and nothing writes it again.
 */
export function readEndRecord(runId: string, dataDir: string = process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR): Obj | null {
  try {
    const file = path.join(dataDir, 'old_runs', `${runId.replace(/[\\/]+/g, '_')}.json`);
    if (fs.statSync(file).size > MAX_LOCAL_BYTES) return null;
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

export interface CloudSprintSyncDeps {
  fetch: typeof fetch;
  readCredentials(): DeviceCredentials | null;
  log(msg: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  random?(): number;
  now?(): number;
  /** The port of this user's running supervisor, or null. */
  supervisorPort(): number | null;
  /** The values that must never leave; false from secretsReady means they are not complete, and nothing is built. */
  secretValues(): string[];
  secretsReady?(): boolean;
  userName(): string | null;
  /** Asks the beads sync to read device/beads again. */
  refreshProjects?(): void;
  /** The run of the cloud that a sprint belongs to; null for a sprint started here. */
  cloudRunOf?(sprintId: string): string | null;
  endRecord?(runId: string): Obj | null;
  stateFile?: string;
  /** The prompts, replies and log of the sprints (cloud-sprint-texts.ts); absent: none is sent. */
  texts?: CloudSprintTexts;
}

export interface CloudSprintSync {
  /** The projects of the newest GET device/beads and its beadsSeq. */
  projects(list: SprintProject[], beadsSeq: number | null): void;
  stop(): void;
  /** Resolves when nothing is running (tests). */
  idle(): Promise<void>;
}

/** What is known of one sprint while the server runs (never on disk). */
interface Live {
  run: Obj | null;
  row: Obj | null;
  replies: Map<string, ReplyFacts>;
  unread: Map<string, number>;
  readAt: number;
  signature: string;
  silent: number;
  gone: number;
  /** The full state is not asked for again before this, after `failedReads` failures in a row. */
  nextReadAt: number;
  failedReads: number;
  ended: SprintWord | null;
  view: BuiltView | null;
  /** What `view` was built from, besides `run`. */
  built: string;
  /** The `built` whose run file needs no more work: it is in the cloud, or can not be sent. */
  packed: string;
  sentRow: string;
  sentRowAt: number;
  runHash: string;
  runBytes: number;
  sentRunAt: number;
  retryAt: number;
  attempt: number;
  /** Not sent until beadsSeq is another one. */
  blockedSeq: number | null | undefined;
  /** Waits for a newer read of device/beads. */
  needProjects: boolean;
  /** The generation the cloud called stale. */
  staleGeneration: number | null;
  dropped: Set<string>;
  short: boolean;
}

type Answer = { kind: 'done' } | { kind: 'stop' } | { kind: 'again' } | { kind: 'retry'; afterMs?: number };

export function createCloudSprintSync(deps: CloudSprintSyncDeps): CloudSprintSync {
  const now = () => (deps.now ? deps.now() : Date.now());
  const random = deps.random ?? Math.random;
  const stateFile = deps.stateFile ?? cloudSprintStatePath();
  const endRecord = deps.endRecord ?? ((id: string) => readEndRecord(id));
  const live = new Map<string, Live>();
  const said = new Set<string>();
  let projects: SprintProject[] = [];
  let beadsSeq: number | null = null;
  let port: number | null = null;
  let timer: unknown = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  let state: SprintState | null = null;
  let stored = '';
  /** Repository id -> url, from the bootstrap; a repository never changes its url. */
  const repos = new Map<string, string>();
  let reposReadAt = -Infinity;
  let clean: { values: string[]; user: string | null; ctx: CleanContext } | null = null;

  const once = (key: string, msg: string): void => { if (!said.has(key)) { if (said.size > 1000) said.clear(); said.add(key); deps.log(msg); } };

  function loadState(c: DeviceCredentials): SprintState {
    if (!state || state.binding.deviceId !== c.deviceId || state.binding.workspaceId !== c.workspaceId) {
      if (state) { live.clear(); repos.clear(); reposReadAt = -Infinity; }
      state = readSprintState(stateFile, c);
    }
    return state;
  }
  function save(): void {
    if (!state) return;
    const text = JSON.stringify(state);
    if (text === stored) return;
    try { writeSprintState(stateFile, text); stored = text; said.delete('state'); } catch (err: any) { once('state', `cloud sprints: the state could not be stored (${err?.code ?? 'error'}); a sprint that ends while the server is down may keep its last state in the cloud`); }
  }
  const liveOf = (id: string): Live => {
    let l = live.get(id);
    if (!l) {
      l = { run: null, row: null, replies: new Map(), unread: new Map(), readAt: 0, signature: '', silent: 0, gone: 0, nextReadAt: 0, failedReads: 0, packed: '', built: '', ended: null, view: null, sentRow: '', sentRowAt: 0, runHash: '', runBytes: 0, sentRunAt: 0, retryAt: 0, attempt: 0, blockedSeq: undefined, needProjects: false, staleGeneration: null, dropped: new Set(), short: false };
      live.set(id, l);
    }
    return l;
  };

  // ---------------------------------------------------------------- local reads

  async function local(onPort: number, route: string): Promise<{ status: number; body: Obj | null } | null> {
    try {
      const res = await deps.fetch(`http://127.0.0.1:${onPort}${route}`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS) });
      const body = await readJsonCapped(res, MAX_LOCAL_BYTES);
      return { status: res.status, body: isObj(body) ? body : null };
    } catch {
      return null;
    }
  }

  async function supervisor(route: string): Promise<{ status: number; body: Obj | null } | null> {
    if (port === null) port = deps.supervisorPort();
    if (port === null) return null;
    const r = await local(port, route);
    if (!r) port = null;
    return r;
  }

  // ---------------------------------------------------------------- the pass

  async function pass(): Promise<void> {
    const c = deps.readCredentials();
    if (!c) return;
    if (deps.secretsReady && !deps.secretsReady()) return;
    const st = loadState(c);
    const listed = await supervisor('/api/sprints');
    if (!listed || listed.status !== 200 || !Array.isArray(listed.body?.sprints)) {
      // Not a crash of the sprints: they may well go on. The cloud shows that it hears nothing.
      if (Object.keys(st.sprints).length > 0) once('supervisor', 'cloud sprints: the fleet-sprint supervisor of this user does not answer; sprints are shown in the cloud again once it does');
      port = null; // Something else may have the port by now.
      await withoutSupervisor(c, st);
      return;
    }
    said.delete('supervisor');
    const rows = new Map<string, Obj>();
    for (const r of listed.body.sprints) if (isObj(r) && typeof r.sprintId === 'string' && r.sprintId) rows.set(r.sprintId, r);

    for (const id of new Set([...rows.keys(), ...Object.keys(st.sprints)])) {
      if (stopped) return;
      try {
        await sprint(c, st, id, rows.get(id) ?? null);
      } catch (err: any) {
        once(`sprint:${id}`, `cloud sprints: sprint ${logSafe(id)} could not be sent (${logSafe(err?.code ?? err?.name ?? 'error')}); tried again later`);
      }
    }
    giveUpOld(st, (id) => rows.has(id));
    for (const id of live.keys()) if (!rows.has(id) && !st.sprints[id]) live.delete(id);
  }

  /** The ends that are known without the supervisor: final rows that wait, and end records on disk. */
  async function withoutSupervisor(c: DeviceCredentials, st: SprintState): Promise<void> {
    for (const [id, rec] of Object.entries(st.sprints)) {
      if (stopped) return;
      try {
        const end = rec.final || live.get(id)?.ended ? null : endRecord(id);
        if (rec.final || live.get(id)?.ended || (end && endWordOf(end))) await sprint(c, st, id, null);
      } catch (err: any) {
        once(`sprint:${id}`, `cloud sprints: sprint ${logSafe(id)} could not be sent (${logSafe(err?.code ?? err?.name ?? 'error')}); tried again later`);
      }
    }
    giveUpOld(st, () => false);
  }

  /** A final row the cloud never takes (its project is gone) is given up after a while. */
  function giveUpOld(st: SprintState, listed: (id: string) => boolean): void {
    for (const [id, rec] of Object.entries(st.sprints)) if (rec.final && !listed(id) && now() - Number(rec.viewId.slice(0, 13)) > GIVE_UP_MS) { delete st.sprints[id]; save(); }
  }

  async function sprint(c: DeviceCredentials, st: SprintState, id: string, row: Obj | null): Promise<void> {
    const l = liveOf(id);
    const rec = st.sprints[id];
    if (!rec && (row === null || row.live !== true) && l.run === null) return; // Never seen alive: not begun.
    if (rec && l.blockedSeq !== undefined) {
      if (l.blockedSeq === beadsSeq) return;
      l.blockedSeq = undefined;
    }
    if (row) l.row = row;
    await look(id, l, rec, row);
    const begun = rec ?? await begin(c, st, id, l);
    if (!begun) return;
    // After a restart the row on disk may be old: it is sent again only once its end is known.
    if (l.run === null && (!begun.row || (!l.ended && !begun.final))) return;
    if (row) await readReplies(row, l);
    const tellTexts = (rowTaken: boolean, ended: boolean): void => {
      try { deps.texts?.sprint({ runId: id, viewId: begun.viewId, projectId: begun.projectId, generation: begun.generation, rowTaken, run: l.run, ended }); } catch { /* the texts never hold up the view */ }
    };
    // Known to the texts before the first run file is built: it can be the last, and names the log parts.
    if (!rec) tellTexts(false, false);
    build(id, l, begun);
    await send(c, st, id, l, begun);
    // After the row: texts are only taken for a sprint whose state row the cloud has.
    tellTexts(begun.seq >= 1, begun.final === true || l.ended !== null);
  }

  /** Reads the newest state of one sprint, as rarely as the paces allow. */
  async function look(id: string, l: Live, rec: SprintRecord | undefined, row: Obj | null): Promise<void> {
    if (l.ended && l.run) return;
    if (rec?.final && row === null && l.run === null) {
      // After a restart: the final row is on disk; with the end record the run file can be made again too.
      l.run = endRecord(id);
      l.ended = (rec.row?.state as SprintWord) ?? 'crashed';
      readInline(l);
      return;
    }
    if (row === null) { await lookGone(id, l, rec); return; }
    l.gone = 0;
    // Not live, yet with a status: the supervisor has it from the end record.
    const over = row.live !== true && row.status != null;
    if (row.live === true) l.silent = row.status == null ? l.silent + 1 : 0;
    // A new prompt number or log line (Sprint texts) is news too; '' without texts.
    let textsMark = '';
    try { textsMark = deps.texts?.mark(id) ?? ''; } catch { textsMark = ''; }
    const signature = JSON.stringify([row.status, row.phase, row.pause, row.cost, row.tokens, textsMark]);
    const age = now() - l.readAt;
    if (!over && l.run !== null && (age < RUN_MIN_MS || (signature === l.signature && age < ROW_REPEAT_MS))) return;
    if ((!over && row.status == null) || now() < l.nextReadAt) return;
    const full = await supervisor(`/api/sprints/${encodeURIComponent(id)}`);
    const run = full?.status === 200 && isObj(full.body?.state) ? full.body.state : null;
    if (!run) {
      // The dearest question for the sprint's process: never asked more often because it is slow.
      l.nextReadAt = now() + Math.min(RUN_MIN_MS * 2 ** Math.min(l.failedReads++, 10), RETRY_MAX_MS);
      once(`read:${id}`, `cloud sprints: the state of sprint ${logSafe(id)} could not be read (${full ? `HTTP ${full.status}${full.status === 200 ? ', too large or not understood' : ''}` : 'no answer'}); tried again less often`);
      return;
    }
    l.failedReads = 0;
    said.delete(`read:${id}`);
    l.run = run;
    l.readAt = now();
    l.signature = signature;
    // The full state can be newer than the row: once it says that the run ended, it has.
    l.ended = endWordOf(run);
    readInline(l);
  }

  /** The sprint left the supervisor's list: its end record, else what the history says of it. */
  async function lookGone(id: string, l: Live, rec: SprintRecord | undefined): Promise<void> {
    const end = endRecord(id);
    const word = end ? endWordOf(end) : null;
    if (end && word) { l.run = end; l.ended = word; readInline(l); return; }
    const h = await supervisor(`/api/sprints/${encodeURIComponent(id)}`);
    // No answer, or it came back between the two calls: nothing is concluded.
    if (!h || (h.status !== 200 && h.status !== 404) || h.body?.live === true || h.body?.terminal === true) return;
    const events = Array.isArray(h.body?.history) ? h.body.history.filter(isObj) : [];
    const has = (e: string) => events.some((x) => x.event === e);
    // The supervisor may know the end record that could not be read here.
    if (typeof h.body?.cost === 'number' && h.body.cost > 0) {
      if (l.run) l.run = { ...l.run, stats: { ...(isObj(l.run.stats) ? l.run.stats : {}), totalCost: h.body.cost } };
      else if (rec?.row) rec.row = { ...rec.row, cost: { usd: h.body.cost, unknownPrompts: rec.row.cost?.unknownPrompts ?? null } };
    }
    // "finished" says that there is an end record, of a failed run too.
    const fin = events.filter((x) => x.event === 'finished').pop();
    if (fin) {
      const told = [fin.resultStatus, fin.terminalReason].map((v) => stateWord(v, null)).find((w) => w !== null && ENDED.has(w));
      l.ended = told ?? (fin.terminalReason === 'SIGTERM' || fin.terminalReason === 'SIGINT' ? 'stopped' : 'failed');
    } else if (has('force-released')) l.ended = 'stopped';
    else if (++l.gone >= GONE_POLLS) l.ended = 'crashed';
  }

  /** Replies that are in the state itself (an end record has them whole). */
  function readInline(l: Live): void {
    if (!l.run) return;
    for (const p of finishedPrompts(l.run)) if (p.output !== null) l.replies.set(p.id, replyFacts(p.output, p.kind));
  }

  /** Replies of finished prompts from the sprint's own process: each is read once, reduced to its facts (the final review's keep its texts, in memory) and dropped. */
  async function readReplies(row: Obj, l: Live): Promise<void> {
    if (!l.run || row.live !== true || !Number.isInteger(row.port)) return;
    let n = 0;
    for (const { id, kind } of finishedPrompts(l.run)) {
      if (l.replies.has(id) || (l.unread.get(id) ?? 0) >= 3) continue;
      if (++n > MAX_REPLIES || stopped) return;
      const r = await local(row.port as number, `/activities/${encodeURIComponent(id)}/output`);
      if (typeof r?.body?.output === 'string') l.replies.set(id, replyFacts(r.body.output, kind));
      else { l.unread.set(id, (l.unread.get(id) ?? 0) + 1); if (!r) return; }
    }
  }

  /** The url of a project's backlog repository. The bootstrap is read only for an id that is not known yet, at most every 5 minutes. */
  async function repositoryUrl(c: DeviceCredentials, id: string | undefined): Promise<string | null> {
    if (!id) return null;
    if (!repos.has(id) && now() - reposReadAt >= RETRY_MAX_MS) {
      reposReadAt = now();
      const r = await cloud(c, 'GET', '/bootstrap', undefined, MAX_BOOTSTRAP_BYTES);
      if (r?.status === 200 && Array.isArray(r.body?.repositories)) {
        for (const x of r.body.repositories) if (isObj(x) && typeof x.id === 'string' && typeof x.url === 'string') repos.set(x.id, x.url);
      }
    }
    return repos.get(id) ?? null;
  }

  async function begin(c: DeviceCredentials, st: SprintState, id: string, l: Live): Promise<SprintRecord | null> {
    if (!l.run) return null;
    const prefix = backlogPrefixOf(l.run);
    if (!prefix) return null; // Its beads check is not done yet.
    const skip = (why: string): null => { once(`project:${id}:${why}`, `cloud sprints: sprint ${logSafe(id)} is not shown in the cloud: ${why}`); return null; };
    const samePrefix = projects.filter((p) => p.prefix === prefix);
    if (samePrefix.length === 0) return skip('no project supervised by this device has the prefix of its backlog');
    const remote = remoteKey(backlogRemoteOf(l.run) ?? '');
    if (!remote) return skip('the git repository of its backlog is not known, so it can not be compared with that of the project');
    const hits: SprintProject[] = [];
    let unknown = false;
    for (const p of samePrefix) {
      const key = remoteKey(await repositoryUrl(c, p.beadsRepositoryId) ?? '');
      if (!key) unknown = true;
      else if (key === remote) hits.push(p);
    }
    if (hits.length === 0) return skip(unknown ? 'the backlog repository of the project with its prefix could not be read from the cloud yet' : 'the project with the prefix of its backlog has another backlog repository');
    if (hits.length > 1) return skip('more than one project supervised by this device has its backlog');
    const viewId = viewIdOf(c.deviceId, id, l.run.startedAt);
    if (!viewId || !PROJECT_ID_RE.test(hits[0].projectId)) return null;
    return (st.sprints[id] = { viewId, projectId: hits[0].projectId, generation: hits[0].generation, seq: 0 });
  }

  /** The cleaning context; the same one as long as the secret values and the user are the same. */
  function cleaner(): CleanContext {
    const values = deps.secretValues();
    const user = deps.userName();
    const same = clean !== null && clean.user === user && clean.values.length === values.length && clean.values.every((v, i) => v === values[i]);
    if (!same) clean = { values: [...values], user, ctx: prepareClean(values, user) };
    return clean!.ctx;
  }

  function build(id: string, l: Live, rec: SprintRecord): void {
    if (l.run) {
      const run = withSummary(l.run, l.row, l.ended !== null);
      // Cleaning every text of a large backlog takes a while: only when something it is built from changed.
      const cloudRunId = deps.cloudRunOf?.(id) ?? null;
      const logParts = Math.max(rec.logParts ?? 0, deps.texts ? deps.texts.logParts(id, l.run) : 0);
      if (logParts > 0) rec.logParts = logParts;
      const from = JSON.stringify([cloudRunId, l.readAt, l.ended, l.silent >= SILENT_POLLS, l.replies.size, run.status, run.pause, run.stats, l.row?.name, logParts]);
      if (l.view && rec.row && from === l.built) return;
      l.built = from;
      l.view = buildSprintView({
        sprintId: id, viewId: rec.viewId, cloudRunId, row: l.row, run, ended: l.ended,
        unresponsive: l.silent >= SILENT_POLLS, replies: l.replies, clean: cleaner(), logParts,
      });
      if (l.view) rec.row = { ...l.view.row, ...(rec.row?.run ? { run: rec.row.run } : {}) };
    } else if (rec.row && l.ended && !ENDED.has(rec.row.state)) {
      // Only the last row is known (the server was restarted): it ends without an end record.
      rec.row = { ...rec.row, state: l.ended, now: null, pause: null, questions: 0, endedAt: null };
    }
    if (rec.row && ENDED.has(rec.row.state)) rec.final = true;
  }

  // ---------------------------------------------------------------- sending

  async function send(c: DeviceCredentials, st: SprintState, id: string, l: Live, rec: SprintRecord): Promise<void> {
    if (!rec.row) return;
    // Also when nothing can be sent now: after a crash of the server the row on disk is all that is known.
    save();
    if (now() < l.retryAt || l.needProjects) return;
    const over = rec.final === true;
    if (l.view && (over || l.sentRunAt === 0 || now() - l.sentRunAt >= RUN_MIN_MS)) {
      const a = await sendRun(c, l, rec);
      if (a.kind !== 'done') return settle(st, id, l, a);
    }
    if (l.runHash) rec.row.run = { contentHash: l.runHash, bytes: l.runBytes };
    const text = JSON.stringify([rec.row, rec.generation]);
    const age = now() - l.sentRowAt;
    if (!over && l.sentRowAt !== 0 && (age < ROW_MIN_MS || (text === l.sentRow && age < ROW_REPEAT_MS))) return;
    let a: Answer = { kind: 'again' };
    for (let i = 0; i < MAX_CORRECTIONS && a.kind === 'again'; i++) a = await sendRow(c, l, rec);
    if (a.kind !== 'done') return settle(st, id, l, a);
    l.sentRow = text;
    l.sentRowAt = now();
    l.attempt = 0;
    l.retryAt = 0;
    if (over) {
      delete st.sprints[id];
      live.delete(id);
      deps.log(`cloud sprints: sprint ${logSafe(id)} ended (${rec.row.state}); its last state is in the cloud`);
    }
    save();
  }

  function settle(st: SprintState, id: string, l: Live, a: Answer): void {
    save();
    if (stopped) return;
    if (a.kind === 'stop') { l.blockedSeq = beadsSeq; return; }
    const step = Math.min(RETRY_MIN_MS * 2 ** Math.min(l.attempt, 10), RETRY_MAX_MS);
    l.attempt++;
    l.retryAt = now() + (a.kind === 'retry' && a.afterMs !== undefined ? a.afterMs : step / 2 + random() * (step / 2));
  }

  async function cloud(c: DeviceCredentials, method: string, route: string, body: unknown, maxBytes = MAX_REPLY_BYTES): Promise<{ status: number; body: Obj | null } | null> {
    try {
      const res = await deps.fetch(`${c.server}/v1/ws/${encodeURIComponent(c.workspaceId)}${route}`, {
        method, redirect: 'manual', signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${c.credential}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const b = await readJsonCapped(res, maxBytes);
      return { status: res.status, body: isObj(b) ? b : null };
    } catch {
      return null;
    }
  }

  /** The answers that both cloud routes share. */
  function refused(r: { status: number; body: Obj | null } | null, l: Live, rec: SprintRecord, what: string): Answer {
    if (!r || r.status >= 500) return { kind: 'retry' };
    const err = isObj(r.body?.error) ? r.body.error : {};
    const code = typeof err.code === 'string' ? err.code : `HTTP ${r.status}`;
    const after = [err.retryAfterSec, r.body?.retryAfterSec].find((v): v is number => typeof v === 'number' && v >= 0 && v <= 86_400);
    if (r.status === 429) return { kind: 'retry', ...(after !== undefined ? { afterMs: after * 1000 } : {}) };
    if (r.status === 409 && code === 'stale_generation' && l.staleGeneration !== rec.generation) {
      // Once per generation: a new read that brings the same one changes nothing.
      l.staleGeneration = rec.generation;
      l.needProjects = true;
      l.attempt = 0;
      deps.refreshProjects?.();
      return { kind: 'retry', afterMs: 0 };
    }
    once(`${rec.viewId}:${what}:${code}`, `cloud sprints: ${what} of sprint view ${rec.viewId} was not taken (${logSafe(code)}${typeof err.field === 'string' ? `, field ${logSafe(err.field)}` : ''})`);
    // Only the cloud's own word that this device or project is out ends it. Anything
    // else (a 403 or 404 of a gateway has no code) may pass.
    if (STOP_CODES.has(code)) return { kind: 'stop' };
    return { kind: 'retry', ...(r.status === 401 || r.status === 400 ? { afterMs: RETRY_MAX_MS } : {}) };
  }

  async function sendRun(c: DeviceCredentials, l: Live, rec: SprintRecord): Promise<Answer> {
    if (!l.view || l.packed === l.built) return { kind: 'done' };
    const packed = packRun(l.view.run, rec.seq + 1, new Date(now()).toISOString());
    if (!packed) { once(`${rec.viewId}:size`, `cloud sprints: the details of sprint view ${rec.viewId} are too large; only its state is sent`); l.packed = l.built; return { kind: 'done' }; }
    if (packed.contentHash === l.runHash) { l.packed = l.built; return { kind: 'done' }; }
    // The link of a slower upload is answered 412, an expired one 403: one more link, then a later poll.
    for (let i = 0; i < 2; i++) {
      const r = await cloud(c, 'POST', `/device/projects/${rec.projectId}/sprints/${rec.viewId}/upload-link`, {
        generation: rec.generation, piece: 'run', contentHash: packed.contentHash, checksumSha256: packed.checksumSha256, bytes: packed.gz.length,
      });
      if (r?.status === 413 || r?.status === 400) {
        // The row alone still shows the sprint.
        once(`${rec.viewId}:run:${r.status}`, `cloud sprints: the details of sprint view ${rec.viewId} were not taken (HTTP ${r.status}); its state is still sent`);
        l.sentRunAt = now();
        return { kind: 'done' };
      }
      if (r?.status !== 200 || !r.body) return refused(r?.status === 200 ? null : r, l, rec, 'the run file');
      if (r.body.unchanged !== true) {
        const put = await putRun(r.body, packed.gz);
        if (put === 412 || put === 403) continue;
        if (put !== 200) return { kind: 'retry' };
      }
      l.packed = l.built;
      l.runHash = packed.contentHash;
      l.runBytes = packed.gz.length;
      l.sentRunAt = now();
      return { kind: 'done' };
    }
    return { kind: 'retry' };
  }

  /** The presigned PUT: exactly its headers, never the device credential; the URL is never logged. 0: it failed. */
  async function putRun(link: Obj, gz: Buffer): Promise<number> {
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

  async function sendRow(c: DeviceCredentials, l: Live, rec: SprintRecord): Promise<Answer> {
    const row: Obj = { ...rec.row };
    for (const f of l.dropped) row[f] = null;
    if (l.short) { row.reason = null; row.goal = null; if (typeof row.name === 'string') row.name = [...row.name].slice(0, 100).join(''); }
    const seq = rec.seq + 1;
    const r = await cloud(c, 'PUT', `/device/projects/${rec.projectId}/sprints/${rec.viewId}`, { generation: rec.generation, seq, ...row });
    if (r?.status === 200) {
      rec.seq = seq;
      // Not the late answer to an earlier join.
      if (typeof r.body?.texts === 'boolean' && deps.readCredentials()?.credential === c.credential) { try { deps.texts?.rowSaid(r.body.texts); } catch { /* the heartbeat tells again */ } }
      return { kind: 'done' };
    }
    const err = isObj(r?.body?.error) ? r.body.error : {};
    if (r?.status === 409 && err.code === 'stale_seq') {
      const stored = [err.seq, r.body?.seq].find((v): v is number => Number.isInteger(v));
      if (stored === undefined || stored < rec.seq) return { kind: 'retry' };
      rec.seq = stored;
      return { kind: 'again' };
    }
    if (r?.status === 413 && !l.short) { l.short = true; return { kind: 'again' }; }
    if (r?.status === 400 && typeof err.field === 'string') {
      const field = err.field.split(/[.[]/)[0];
      if (OPTIONAL_FIELDS.has(field) && !l.dropped.has(field)) {
        once(`${rec.viewId}:field:${field}`, `cloud sprints: the cloud refused field ${logSafe(err.field)} of sprint view ${rec.viewId}; it is left out`);
        l.dropped.add(field);
        return { kind: 'again' };
      }
    }
    return refused(r, l, rec, 'the state');
  }

  // ---------------------------------------------------------------- scheduling

  function wanted(): boolean {
    if (projects.some((p) => p.prefix !== null)) return true;
    const c = deps.readCredentials();
    if (!c) return false;
    return Object.keys(loadState(c).sprints).some((id) => { const b = live.get(id)?.blockedSeq; return b === undefined || b !== beadsSeq; });
  }

  function schedule(ms: number): void {
    if (stopped || timer !== null || running) return;
    timer = deps.setTimeout(() => {
      timer = null;
      running = (async () => {
        try { await pass(); } catch (err: any) { once(`pass:${err?.name}`, `cloud sprints: a pass failed (${logSafe(err?.code ?? err?.name ?? 'error')}); tried again later`); }
      })().finally(() => {
        running = null;
        let go = false;
        try { go = wanted(); } catch { go = false; }
        if (go) schedule(POLL_MS);
      });
    }, ms);
  }

  return {
    projects(listNow, seq) {
      try {
        projects = listNow.map((p) => ({ projectId: p.projectId, generation: p.generation, prefix: p.prefix, ...(p.beadsRepositoryId ? { beadsRepositoryId: p.beadsRepositoryId } : {}) }));
        beadsSeq = seq;
        try { deps.texts?.generations(projects); } catch { /* the texts never hold up the view */ }
        if (state) for (const [id, rec] of Object.entries(state.sprints)) {
          const p = projects.find((x) => x.projectId === rec.projectId);
          if (p) rec.generation = p.generation;
          const l = live.get(id);
          if (l) l.needProjects = false;
        }
        if (wanted()) schedule(0);
      } catch (err: any) {
        once('projects', `cloud sprints: the project list could not be used (${logSafe(err?.code ?? err?.name ?? 'error')})`);
      }
    },
    stop() { stopped = true; if (timer !== null) deps.clearTimeout(timer); timer = null; try { deps.texts?.stop(); } catch { /* stopped either way */ } },
    async idle() { while (running) await running; },
  };
}

/** The run state with the list row's newer status, pause and cost: the row is read four times as often. */
function withSummary(run: Obj, row: Obj | null, over: boolean): Obj {
  if (over || endWordOf(run) || !row || typeof row.status !== 'string') return run;
  const cost = typeof row.cost === 'number' && isObj(run.stats) ? { stats: { ...run.stats, totalCost: row.cost } } : {};
  return { ...run, status: row.status, ...(isObj(row.pause) ? { pause: row.pause } : {}), ...cost };
}
