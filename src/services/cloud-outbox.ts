/**
 * The cloud outbox, fleet server side (the shared hand-off; the supervisor
 * side is packages/apra-fleet-se/src/supervisor/cloud-outbox.mjs).
 *
 *   <supervisor data dir>/cloud-outbox.on        the switch
 *   <supervisor data dir>/cloud-outbox/<kind>/   files the supervisor hands over
 *
 * While cloud device sync runs here (joined AND cloud.deviceSync on) the server
 * keeps the switch and the folder (owner-only); the supervisor of this user
 * then writes its files there (temporary name, then rename). The server
 * watches the folder (debounced) and also looks at it at its normal passes,
 * because a watch is not reliable everywhere. For each kind it handles the
 * newest file once, single flight. Off or left: the switch goes first, then
 * the folder's contents, and the supervisor writes nothing more.
 *
 * Kinds:
 *  - backlog: the supervisor's full `bd export` of its backlog clone
 *    (backlog/<clone key>.jsonl, first line a header). The cloud beads sync
 *    uploads it for a project whose supervisor member works in that clone, so
 *    no bd command runs in a clone a sprint uses. Without a running supervisor,
 *    or with no file of that clone, it reads the backlog with bd as before.
 *
 * The names are a contract with the supervisor; a test checks both sides
 * agree. Core never imports the fleet-se package, so they are restated here.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '../types.js';
import { resolveSupervisorDataDir } from '../cli/fleet-se-guard.js';
import { readSupervisorLiveness, type SupervisorLiveness } from '../cli/supervisor-liveness.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { MAX_SNAPSHOT_RAW_BYTES } from './cloud-beads-snapshot.js';

export const CLOUD_OUTBOX_SWITCH_FILE = 'cloud-outbox.on';
export const CLOUD_OUTBOX_DIR = 'cloud-outbox';
/** The kinds this server handles (one folder each). */
export const CLOUD_OUTBOX_KINDS = Object.freeze(['backlog'] as const);
export type OutboxKind = typeof CLOUD_OUTBOX_KINDS[number];
/** The wait after a change seen by the watch, so that a burst is handled once. */
export const OUTBOX_DEBOUNCE_MS = 3 * 1000;

export const BACKLOG_EXPORT_HEADER_TYPE = 'fleet-backlog-export';
export const BACKLOG_EXPORT_SCHEMA = 1;
/** POST: one backlog export round in the supervisor; it answers when the round is done. */
export const BACKLOG_EXPORT_REFRESH_ROUTE = '/api/cloud-backlog-export/refresh';
/** A round: the view's pull (bounded per step) plus a bd export of at most 60 s. */
const REFRESH_TIMEOUT_MS = 150 * 1000;
const HEADER_READ_BYTES = 64 * 1024;

export function cloudOutboxPaths(dataDir: string = resolveSupervisorDataDir()) {
  const dir = path.join(dataDir, CLOUD_OUTBOX_DIR);
  return { switchFile: path.join(dataDir, CLOUD_OUTBOX_SWITCH_FILE), dir, kindDir: (kind: string) => path.join(dir, kind) };
}

function ownerOnlyDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
}

/** Cloud device sync runs: the switch and the folders. Never throws. */
export function turnOutboxOn(log: (msg: string) => void, dataDir?: string): void {
  try {
    const p = cloudOutboxPaths(dataDir);
    ownerOnlyDir(p.dir);
    for (const k of CLOUD_OUTBOX_KINDS) ownerOnlyDir(p.kindDir(k));
    if (!fs.existsSync(p.switchFile)) {
      fs.writeFileSync(p.switchFile, '', { mode: 0o600 });
      enforceOwnerOnly(p.switchFile);
    }
  } catch (err: any) {
    log(`cloud outbox: the switch for the supervisor's cloud outbox could not be written (${err?.code ?? 'error'}); backlogs of supervised projects are read with bd as before`);
  }
}

/** Cloud device sync ended (off or left): the switch first, then the outbox. Never throws; creates nothing. */
export function turnOutboxOff(dataDir?: string): void {
  const p = cloudOutboxPaths(dataDir);
  try { fs.rmSync(p.switchFile, { force: true }); } catch { /* tried again at the next start */ }
  try { fs.rmSync(p.dir, { recursive: true, force: true }); } catch { /* tried again at the next start */ }
}

export function outboxSwitchOn(dataDir?: string): boolean {
  try { return fs.existsSync(cloudOutboxPaths(dataDir).switchFile); } catch { return false; }
}

/** The finished files of a kind (no temporary ones), newest first. */
export function outboxFiles(kind: OutboxKind, dataDir?: string): { file: string; mtimeMs: number }[] {
  const dir = cloudOutboxPaths(dataDir).kindDir(kind);
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: { file: string; mtimeMs: number }[] = [];
  for (const n of names) {
    if (n.startsWith('.') || n.endsWith('.tmp')) continue;
    const file = path.join(dir, n);
    try { const st = fs.statSync(file); if (st.isFile()) out.push({ file, mtimeMs: st.mtimeMs }); } catch { /* gone meanwhile */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export interface OutboxWatcherDeps {
  /** Per kind: what a new newest file triggers. Its errors are logged, never thrown. */
  handlers: Partial<Record<OutboxKind, () => Promise<void>>>;
  log(msg: string): void;
  dataDir?: string;
  debounceMs?: number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** fs.watch (tests inject one). Returns the stop, or null when the watch could not be opened (tried again at the next check). */
  watch?(dir: string, onEvent: () => void): (() => void) | null;
}

export interface OutboxWatcher {
  /** A change seen (the watch, or a normal pass's look): handled after the debounce. */
  poke(): void;
  /** Handles the newest file of each kind now when it is new (a normal pass's fallback look). */
  check(): Promise<void>;
  stop(): void;
  idle(): Promise<void>;
}

function realWatch(dir: string, onEvent: () => void, onDead: () => void): (() => void) | null {
  let w: fs.FSWatcher | null = null;
  const close = () => { try { w?.close(); } catch { /* closed */ } w = null; };
  try {
    // recursive: the kind folders sit under one folder (Windows, macOS, and Linux on current Node).
    try { w = fs.watch(dir, { persistent: false, recursive: true }, () => onEvent()); } catch { w = fs.watch(path.join(dir, 'backlog'), { persistent: false }, () => onEvent()); }
    // A removed folder ends the watch with an error on some systems: never
    // thrown, and the next look opens a new watch once the folder is back.
    w.on('error', () => { close(); onDead(); });
  } catch {
    // Not open: the caller tries again at its next check (no onDead here,
    // its callback reads the stop this call has not returned yet).
    return null;
  }
  return close;
}

/**
 * Watches the outbox and handles the newest file of each kind once. Without
 * the switch nothing is handled (and the watch is not opened).
 */
export function createOutboxWatcher(deps: OutboxWatcherDeps): OutboxWatcher {
  const debounceMs = deps.debounceMs ?? OUTBOX_DEBOUNCE_MS;
  const handled = new Map<OutboxKind, string>();
  let timer: unknown = null;
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;
  let unwatch: (() => void) | null = null;
  let toldUnwatchable = false;

  const closeWatch = () => { const u = unwatch; unwatch = null; u?.(); };
  const ensureWatch = () => {
    if (stopped) return;
    if (!outboxSwitchOn(deps.dataDir)) { closeWatch(); return; }
    if (unwatch) return;
    const dir = cloudOutboxPaths(deps.dataDir).dir;
    let dead = false;
    const u = deps.watch ? deps.watch(dir, () => poke()) : realWatch(dir, () => poke(), () => { dead = true; if (unwatch === u) unwatch = null; });
    if (!u) {
      if (!toldUnwatchable) { toldUnwatchable = true; deps.log('cloud outbox: the folder can not be watched; its files are handled at the normal passes, and the watch is tried again at each'); }
      return;
    }
    toldUnwatchable = false;
    if (!dead) unwatch = u;
  };

  async function handle(): Promise<void> {
    if (stopped) return;
    if (!outboxSwitchOn(deps.dataDir)) { closeWatch(); handled.clear(); return; }
    for (const kind of CLOUD_OUTBOX_KINDS) {
      const fn = deps.handlers[kind];
      const newest = outboxFiles(kind, deps.dataDir)[0];
      if (!fn || !newest) continue;
      const mark = `${newest.file}\n${newest.mtimeMs}`;
      if (handled.get(kind) === mark) continue;
      handled.set(kind, mark);
      try { await fn(); } catch (err: any) { deps.log(`cloud outbox: handling the ${kind} file failed (${err?.message ?? 'error'})`); }
    }
  }

  function check(): Promise<void> {
    ensureWatch();
    chain = chain.then(handle, handle);
    return chain;
  }

  function poke(): void {
    if (stopped) return;
    if (timer !== null) deps.clearTimeout(timer);
    timer = deps.setTimeout(() => { timer = null; void check(); }, debounceMs);
  }

  ensureWatch();
  return {
    poke,
    check,
    stop() {
      stopped = true;
      if (timer !== null) deps.clearTimeout(timer);
      timer = null;
      closeWatch();
    },
    async idle() {
      for (let i = 0; i < 50 && (timer !== null || chain); i++) {
        const before = chain;
        await before;
        if (timer === null && chain === before) return;
        await new Promise((r) => setTimeout(r, 5));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The backlog kind
// ---------------------------------------------------------------------------

export interface BacklogExportHeader {
  workFolder: string;
  member: string | null;
  exportedAt: string;
  /** When the supervisor's view last confirmed the clone current (null: not known). */
  checkedAt: string | null;
  remoteTip: string;
  bdVersion: string | null;
  issuePrefix: string | null;
}

export interface SupervisedExport {
  header: BacklogExportHeader;
  /** The whole file (header line included; parseExport drops it), or null when it is over the snapshot's raw limit. */
  text: string | null;
}

function readHeader(line: string): BacklogExportHeader | null {
  let o: any;
  try { o = JSON.parse(line); } catch { return null; }
  if (!o || typeof o !== 'object' || o._type !== BACKLOG_EXPORT_HEADER_TYPE || o.schema !== BACKLOG_EXPORT_SCHEMA) return null;
  if (typeof o.workFolder !== 'string' || !o.workFolder || typeof o.exportedAt !== 'string' || !Number.isFinite(Date.parse(o.exportedAt))) return null;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    workFolder: o.workFolder,
    member: str(o.member),
    exportedAt: o.exportedAt,
    checkedAt: typeof o.checkedAt === 'string' && Number.isFinite(Date.parse(o.checkedAt)) ? o.checkedAt : null,
    remoteTip: typeof o.remoteTip === 'string' && /^[0-9a-f]{1,64}$/.test(o.remoteTip) ? o.remoteTip : '',
    bdVersion: str(o.bdVersion),
    issuePrefix: str(o.issuePrefix),
  };
}

/** A backlog export file, or null when it is missing or not one (bad header). */
export function readBacklogExport(file: string, maxBytes: number = MAX_SNAPSHOT_RAW_BYTES, forFolder?: string): SupervisedExport | null {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, HEADER_READ_BYTES));
    fs.readSync(fd, head, 0, head.length, 0);
    const nl = head.indexOf(0x0a);
    const header = readHeader((nl < 0 ? head : head.subarray(0, nl)).toString('utf-8'));
    if (!header) return null;
    // Another clone's file: its body is never read.
    if (forFolder !== undefined && !sameFolder(header.workFolder, forFolder)) return null;
    if (size > maxBytes) return { header, text: null };
    const all = Buffer.alloc(size);
    let off = 0;
    while (off < size) { const n = fs.readSync(fd, all, off, size - off, off); if (n <= 0) break; off += n; }
    return { header, text: all.subarray(0, off).toString('utf-8') };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A project folder in its native absolute form, as the supervisor names its
 * clone (normalizeProjectFolder in packages/apra-fleet-se/src/supervisor/backlog-member.mjs;
 * tests/cloud-outbox.test.ts checks both agree): MSYS /c/... converted on
 * win32, resolved, trailing separators dropped, a trailing .beads stripped.
 */
export function normalizeProjectFolder(folder: string, platform: NodeJS.Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  let text = String(folder);
  const m = platform === 'win32' ? /^\/([a-zA-Z])\/(.*)$/.exec(text) : null;
  if (m) text = `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}`;
  let out = p.resolve(text);
  const root = p.parse(out).root;
  while (out.length > root.length && /[\\/]$/.test(out)) out = out.slice(0, -1);
  if (p.basename(out) === '.beads') out = p.dirname(out);
  return out;
}

/** One project folder on this computer (win32 compares case-insensitively), as the supervisor matches clones. */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!a || !b) return false;
  const na = normalizeProjectFolder(a, platform);
  const nb = normalizeProjectFolder(b, platform);
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export interface SupervisedBacklogDeps {
  dataDir?: string;
  liveness?(): SupervisorLiveness;
  fetch: typeof fetch;
  log(msg: string): void;
  now?(): number;
}

/** An export whose last confirmation is older than this is not used (the backlog is read with bd). */
export const STALE_EXPORT_MS = 15 * 60_000;

/**
 * The supervisor's export of a member's clone, or null (then the backlog is
 * read with bd as before). Only for a local member, while the switch is there,
 * the supervisor of this user runs, and a backlog file of that member's clone
 * is in the outbox. `refresh`: ask the supervisor for a round first (normal
 * passes; a pass started by a new outbox file needs none). A normal pass uses
 * the file only when the supervisor answers for that same clone; any file is
 * used only while its last confirmation is recent (STALE_EXPORT_MS) and not
 * far behind the supervisor's own view. Each reason to fall back is logged
 * once.
 */
export function createSupervisedBacklog(deps: SupervisedBacklogDeps): (agent: Agent, opts: { refresh: boolean }) => Promise<SupervisedExport | null> {
  const told = new Set<string>();
  const once = (k: string, m: string) => { if (!told.has(k)) { told.add(k); deps.log(m); } };
  const now = deps.now ?? Date.now;
  return async (agent, opts) => {
    if (agent.agentType !== 'local' || !agent.workFolder) return null;
    if (!outboxSwitchOn(deps.dataDir)) return null;
    const l = (deps.liveness ?? (() => readSupervisorLiveness(deps.dataDir ? { dataDir: deps.dataDir } : {})))();
    if (l.state !== 'up' || !l.port) return null;
    const who = `member ${agent.friendlyName}`;
    // A round that found the backlog unchanged writes no file; its answer says
    // when the supervisor's view last confirmed the clone current.
    let confirmedAt: string | null = null;
    let viewAt = NaN;
    if (opts.refresh) {
      let body: { written?: unknown; reason?: unknown; workFolder?: unknown; checkedAt?: unknown; status?: { viewCheckedAt?: unknown } } | null = null;
      try {
        // The supervisor refuses a mutating request without a JSON content type (415).
        const res = await deps.fetch(`http://127.0.0.1:${l.port}${BACKLOG_EXPORT_REFRESH_ROUTE}`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}',
        });
        if (res.ok) body = await res.json().catch(() => null);
        else {
          await res.body?.cancel().catch(() => {});
          if (res.status === 404) { once('refresh:404', 'cloud beads: the supervisor of this computer keeps no backlog export (an older version); backlogs are read with bd as before'); return null; }
          once(`refresh:status:${res.status}:${agent.id}`, `cloud beads: ${who}: the supervisor refused a backlog export refresh (HTTP ${res.status}); the backlog is read with bd`);
          return null;
        }
      } catch { /* below */ }
      if (!body) { once(`refresh:failed:${agent.id}`, `cloud beads: ${who}: the supervisor did not answer a backlog export refresh; the backlog is read with bd`); return null; }
      // Only an answer for a different clone rules the file out; a busy or
      // paused round (no export now) still leaves a recent file usable.
      if (typeof body.workFolder === 'string' && !sameFolder(body.workFolder, agent.workFolder)) {
        once(`refresh:other:${agent.id}`, `cloud beads: ${who}: the supervisor works in another clone; this backlog is read with bd`);
        return null;
      }
      const confirmed = body.written === true || body.reason === 'unchanged';
      if (!confirmed) {
        const why = typeof body.reason === 'string' && body.reason ? body.reason : 'no reason given';
        once(`refresh:busy:${agent.id}:${why}`, `cloud beads: ${who}: the supervisor made no backlog export now (${why}); a recent export is used, else the backlog is read with bd`);
      }
      if (confirmed && typeof body.checkedAt === 'string' && Number.isFinite(Date.parse(body.checkedAt))) confirmedAt = body.checkedAt;
      const v = body.status && typeof body.status.viewCheckedAt === 'string' ? Date.parse(body.status.viewCheckedAt) : NaN;
      if (Number.isFinite(v)) viewAt = v;
    }
    for (const f of outboxFiles('backlog', deps.dataDir)) {
      const exp = readBacklogExport(f.file, MAX_SNAPSHOT_RAW_BYTES, agent.workFolder);
      if (!exp) continue;
      const fileAt = Date.parse(exp.header.checkedAt ?? exp.header.exportedAt ?? '');
      const at = confirmedAt && !(Date.parse(confirmedAt) <= fileAt) ? Date.parse(confirmedAt) : fileAt;
      if (!Number.isFinite(at) || now() - at > STALE_EXPORT_MS || (Number.isFinite(viewAt) && viewAt - at > STALE_EXPORT_MS)) {
        once(`stale:${agent.id}:${f.file}\n${f.mtimeMs}`, `cloud beads: ${who}: the supervisor's backlog export was last confirmed ${Number.isFinite(at) ? new Date(at).toISOString() : 'at an unknown time'}, too long ago; the backlog is read with bd`);
        return null;
      }
      return at === fileAt ? exp : { ...exp, header: { ...exp.header, checkedAt: confirmedAt } };
    }
    return null;
  };
}
