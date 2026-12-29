/**
 * Cloud beads sync (device side of the cloud beads viewer): the device that
 * holds a project's supervisor member uploads that project's backlog as a
 * gzipped snapshot, and reports setup and freshness on device/supervisor.
 *
 * Runs only inside the cloud device sync (cloud-secret-sync.ts starts it), so
 * only on a joined device with cloud.deviceSync=true. A device without both
 * sends nothing and writes no file.
 *
 * Cloud contract ("Beads snapshots"):
 *  - beadsSeq, a marker separate from changeSeq, arrives on the heartbeat
 *    reply and the websocket pong (the change channels hand it here through
 *    hint()). On any difference: one GET device/beads after a 0-5 s jitter,
 *    single flight. The same detection also runs with the periodic manifest
 *    pull (every 25-35 minutes, detect()); there is no poller of its own.
 *  - No command starts in a clone that a sprint uses (cloud-clone-use.ts). A
 *    pass held back that way is not made up for: it runs at its next normal
 *    time (a marker change or a periodic pull).
 *  - A project whose supervisor member works in the clone of this computer's
 *    running supervisor is read from the supervisor's backlog export in the
 *    cloud outbox (cloud-outbox.ts) instead: no bd command runs for it, so
 *    a sprint never holds it back. A normal pass asks the supervisor for a
 *    fresh export first; a new export file starts a pass of its own (only
 *    for such projects, without asking). Version, prefix, remote tip,
 *    checkedAt and exportedAt come from the file's header. Without a running
 *    supervisor or a file of that clone, the project is read with bd as
 *    above.
 *  - GET device/beads -> {beadsSeq, projects: [{projectId,
 *    supervisorMemberId, generation, beadsRepositoryId, prefix,
 *    siblingPrefixes, refreshSeq, setup}]}. The device reports once per pass
 *    (each beadsSeq change, and every 25-35 minutes without one).
 *  - POST device/projects/{pid}/beads/upload-link -> {unchanged: true} or a
 *    presigned PUT {url, headers, expiresAt} (valid 120 s). The PUT sends
 *    exactly those headers and the gzipped bytes, and never the device
 *    credential. The URL is a bearer credential: it is never logged; log
 *    lines carry the project id and an 8-character hash prefix.
 *  - POST device/supervisor {projectId, generation, beads: {requestedAt?,
 *    state, error?, prefixesFound?, handledRefreshSeq, checkedAt?,
 *    contentHash?}}. requestedAt echoes the setup request the report
 *    answers; without it the cloud stores only checkedAt and
 *    handledRefreshSeq.
 *
 * Device rules:
 *  - Which project: by the cloud project id only. Its supervisor member is
 *    the project's supervisorMemberId (an older cloud without it: read from
 *    the bootstrap, projects[].supervisor.memberId), mapped to the local
 *    member whose cloudMember is that id on this device. Never by name or
 *    folder. An edge to an issue outside the prefix keeps its target id and
 *    its type.
 *  - What is uploaded: `bd export` (issues only: no memories, no
 *    infrastructure beads; never --all) run in that member's work folder,
 *    through the member's own shell (local or remote, POSIX or PowerShell),
 *    filtered to the project's prefix, with known secret
 *    values and token shapes replaced, best effort (cloud-beads-snapshot.ts).
 *  - Upload only when the content hash changed AND at least the minimum
 *    interval (cloud.beadsMinUploadIntervalSec, default 60 s) passed since
 *    the last upload. A change inside the interval is held; later changes
 *    replace it; a change back to the uploaded hash cancels it. Nothing is
 *    uploaded because time passed. A new supervisor generation or a new setup
 *    request forgets the last hash, so the first upload re-stamps.
 *  - Setup (checkout): runs when the request is queued, AND when this device
 *    has not answered the current request itself (a reassigned supervisor
 *    with no local record), even if the cloud says ready. Steps:
 *    checking-tools (bd version), cloning (bd bootstrap, only when bd plans a
 *    clone from its configured remote), pulling (bd dolt pull), uploading,
 *    ready; or a stop state (tool_version_mismatch, no_beads_found,
 *    prefix_empty, too_large, upload_failed). A seed request is not run on
 *    this version: it is reported as the state `unsupported`, echoing its
 *    requestedAt, once per request.
 *  - The project's prefix: a project whose repository already has beads is
 *    listed with prefix null. After the pull the device reads issue_prefix
 *    with bd in its checkout and sends it as beads.prefix with the state
 *    `pulling`; only a value that matches BEADS_PREFIX_RE is ever sent, no
 *    other text, also not in `error`. The answer's beadsPrefix set: device/beads
 *    is read again (at most once per pass) and the upload goes on. Null with
 *    reason taken: nothing more, the prefix is sent again on a later normal
 *    pass. Null with stale_request: device/beads is read again. No usable
 *    value: `no_prefix`. While the prefix is null the device never reports
 *    uploading, ready or prefix_empty.
 *  - A snapshot belongs to the prefix it was built for: upload-link names it,
 *    a prefix that changes or turns null (and a new setup request) drops a held
 *    upload, and an unchanged check compares prefix and hash. 409 stale_prefix
 *    or prefix_unknown there means: read device/beads again.
 *  - No issue with the project's prefix: when bd's own prefix is exactly that
 *    one, the backlog is simply empty (an empty snapshot, `ready`), else
 *    prefix_empty with the prefixes found.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from '../types.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { getOsCommands } from '../os/index.js';
import type { CloneUse } from './cloud-clone-use.js';
import type { DeviceCredentials } from './cloud-device.js';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { logSafe, readJsonCapped } from './cloud-http.js';
import { checkPinnedVersion } from '../cli/version-pin.js';
import { BEADS_VERSION } from '../cli/beads-pin.js';
import { commandInWorkFolder, resolveCommandShell } from '../tools/execute-command.js';
import {
  BEADS_PREFIX_RE,
  buildSnapshot,
  decideUpload,
  parseExport,
  prefixesFound,
  projectBacklog,
  resolveMinUploadIntervalMs,
  type BuiltSnapshot,
} from './cloud-beads-snapshot.js';
import { SPILL_RE, removeSpillFiles } from './spill-files.js';
import type { SupervisedExport } from './cloud-outbox.js';

export const CLOUD_BEADS_STATE_FILE = 'cloud-beads-state.json';
/** The jitter before a beadsSeq-triggered GET device/beads. */
export const BEADS_HINT_JITTER_MS = 5 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const PUT_TIMEOUT_MS = 100 * 1000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The fixed member commands (static arguments only; never built from cloud or issue text). */
export const BEADS_COMMANDS = Object.freeze({
  version: 'bd version',
  plan: 'bd bootstrap --dry-run --json',
  bootstrap: 'bd bootstrap --yes',
  pull: 'bd dolt pull',
  export: 'bd export',
  prefix: 'bd config get issue_prefix --json',
  tip: 'git rev-parse --verify -q refs/dolt/data',
});
const COMMAND_TIMEOUT_MS = 120 * 1000;
const LONG_COMMAND_TIMEOUT_MS = 600 * 1000;
/**
 * The longest an export may take, output or not. It only reads, so it can be
 * stopped, and a sprint that starts meanwhile does not wait long for its lock.
 * A pull writes and is never cut short.
 */
export const EXPORT_MAX_MS = 60 * 1000;
/** Part of the message of a command that execCommand stopped at its total limit. */
const EXPORT_STOPPED = 'max total time';
export const EXPORT_PAUSE_FIRST_MS = 5 * 60 * 1000;
export const EXPORT_PAUSE_MAX_MS = 6 * 60 * 60 * 1000;

export type ReportedState =
  | 'cloning' | 'checking-tools' | 'pulling' | 'uploading' | 'ready'
  | 'no_beads_found' | 'no_prefix' | 'prefix_empty' | 'tool_version_mismatch' | 'too_large' | 'upload_failed'
  /** The requested mode (seed) is not performed by this apra-fleet version: a question for the owner, not a failure. */
  | 'unsupported';

export interface BeadsSetup { mode: string; requestedAt: number; state: string }

export interface DeviceBeadsProject {
  projectId: string;
  /** The cloud's repository that holds the project's backlog. */
  beadsRepositoryId?: string;
  /** The supervisor member's cloud id, when device/beads carries it (else the bootstrap is read). */
  supervisorMemberId?: string;
  generation: number;
  /** null: the cloud does not know it yet, the device reads it with bd. */
  prefix: string | null;
  siblingPrefixes: string[];
  refreshSeq: number;
  setup: BeadsSetup | null;
}

/** A project whose prefix the cloud knows: only its backlog can be exported. */
type KnownProject = DeviceBeadsProject & { prefix: string };
const isKnown = (p: DeviceBeadsProject): p is KnownProject => p.prefix !== null;

export interface ProjectBeadsState {
  generation: number;
  /** The last content hash the cloud holds from this device (uploaded, or answered unchanged). */
  lastHash?: string;
  /** The prefix lastHash was built for (an empty backlog has one hash for every prefix). */
  lastPrefix?: string;
  /** Epoch ms of the last upload (a PUT that landed). */
  lastUploadAt?: number;
  handledRefreshSeq?: number;
  /** The setup request (requestedAt) this device answered last. */
  setupDoneFor?: number;
  /** The setup request last seen (a new one forgets lastHash). */
  seenRequestedAt?: number;
  state?: ReportedState;
  /** A static, value-free detail of a stop state. */
  error?: string;
  checkedAt?: number;
}

export interface CloudBeadsState {
  version: 1;
  binding?: { deviceId: string; workspaceId: string };
  projects: Record<string, ProjectBeadsState>;
}

export function cloudBeadsStatePath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_BEADS_STATE_FILE);
}

/** Reads the state. A missing or unreadable file is an empty state: the cloud's unchanged answer covers a lost hash. */
export function readBeadsState(file: string, c: DeviceCredentials): CloudBeadsState {
  const empty: CloudBeadsState = { version: 1, binding: { deviceId: c.deviceId, workspaceId: c.workspaceId }, projects: {} };
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return empty; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const o = raw as Record<string, unknown>;
  const b = o.binding as Record<string, unknown> | undefined;
  // A state from another join (device or workspace) is never reused.
  if (!b || b.deviceId !== c.deviceId || b.workspaceId !== c.workspaceId) return empty;
  const projects: Record<string, ProjectBeadsState> = {};
  const src = o.projects && typeof o.projects === 'object' ? o.projects as Record<string, Record<string, unknown>> : {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  for (const [pid, p] of Object.entries(src)) {
    if (!PROJECT_ID_RE.test(pid) || !p || typeof p !== 'object' || typeof p.generation !== 'number') continue;
    const ps: ProjectBeadsState = { generation: p.generation };
    if (typeof p.lastHash === 'string' && /^[0-9a-f]{64}$/.test(p.lastHash)) ps.lastHash = p.lastHash;
    if (typeof p.lastPrefix === 'string' && BEADS_PREFIX_RE.test(p.lastPrefix)) ps.lastPrefix = p.lastPrefix;
    for (const k of ['lastUploadAt', 'handledRefreshSeq', 'setupDoneFor', 'seenRequestedAt', 'checkedAt'] as const) {
      const v = num(p[k]);
      if (v !== undefined) ps[k] = v;
    }
    if (typeof p.state === 'string') ps.state = p.state as ReportedState;
    if (typeof p.error === 'string') ps.error = p.error.slice(0, 500);
    projects[pid] = ps;
  }
  return { version: 1, binding: empty.binding, projects };
}

export function writeBeadsState(file: string, state: CloudBeadsState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    enforceOwnerOnly(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface MemberRun { code: number; stdout: string; stderr: string }

type MemberExec = (command: string, timeoutMs?: number, maxTotalMs?: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/**
 * The beads sync's member runner: a fixed command in the member's work folder
 * through the member's own shell. A spilled output (over the exec cap) is
 * always deleted afterwards: it is unredacted backlog text.
 */
export function beadsMemberRunner(execFor: (agent: Agent) => MemberExec): (agent: Agent, command: string, timeoutMs: number, maxTotalMs?: number) => Promise<{ code: number; stdout: string; stderr: string }> {
  return async (agent, command, timeoutMs, maxTotalMs) => {
    let r: { code: number | null; stdout: string; stderr: string } | undefined;
    try {
      const full = commandInWorkFolder(resolveCommandShell(agent), agent.workFolder, command);
      // A time limit ends the process only when the command says its pid: over
      // SSH, closing the channel leaves it running. execCommand takes the line out.
      r = await (maxTotalMs === undefined ? execFor(agent)(full, timeoutMs)
        : execFor(agent)(getOsCommands(getAgentOS(agent), getAgentShell(agent)).wrapPidCapture(full), timeoutMs, maxTotalMs));
      return { code: r.code ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    } catch (err: any) {
      // Stopped at a limit: the files are named by the error instead of the output.
      if (err?.spillFile) removeSpillFiles([`[OUTPUT TRUNCATED -- full stdout saved to ${err.spillFile}]`]);
      throw err;
    } finally {
      if (r) removeSpillFiles([r.stdout ?? '', r.stderr ?? '']);
    }
  };
}

export interface CloudBeadsDeps {
  fetch: typeof fetch;
  readCredentials(): DeviceCredentials | null;
  log(msg: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  random?(): number;
  now?(): number;
  listAgents(): Agent[];
  /** Runs a fixed command in the member's work folder, in the member's own shell. */
  runOnMember(agent: Agent, command: string, timeoutMs: number, maxTotalMs?: number): Promise<MemberRun>;
  /** Whether a sprint uses the member's clone (cloud-clone-use.ts). No command runs in it unless it is 'free'. */
  cloneUse(agent: Agent): Promise<CloneUse>;
  /** Known secret values to replace in the snapshot (in memory only). Best effort. */
  secretValues(): string[];
  /**
   * True only when the secret values are complete in this process (the cloud
   * secret manifest and every value it lists were pulled with the current
   * credential). Until then no pass runs. Absent: always ready.
   */
  secretsReady?(): boolean;
  /** cloud.beadsMinUploadIntervalSec (raw). */
  minUploadIntervalSec?: unknown;
  stateFile?: string;
  /** The projects of each GET device/beads and its beadsSeq (the sprint views need no poller of their own). Its errors are ignored. */
  onProjects?(projects: DeviceBeadsProject[], beadsSeq: number | null): void;
  /**
   * The supervisor's backlog export of the member's clone (cloud-outbox.ts),
   * or null: then bd runs in the clone as before. `refresh`: ask the
   * supervisor for a new export first. Absent: never (tests, older wiring).
   */
  supervisedBacklog?(agent: Agent, opts: { refresh: boolean }): Promise<SupervisedExport | null>;
}

export interface CloudBeadsSync {
  /** A beadsSeq from a change channel (raw; validated here). */
  hint(beadsSeq: unknown): void;
  /** The periodic detection (runs with the periodic manifest pull). */
  detect(): void;
  /** A new backlog export file in the cloud outbox: a pass for the projects it serves, nothing asked of the supervisor. */
  exportFile(): Promise<void>;
  stop(): void;
  /** Resolves when every scheduled and running pass is done (tests). */
  idle(): Promise<void>;
}

function readSeq(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function readProject(v: unknown): DeviceBeadsProject | null {
  if (!v || typeof v !== 'object') return null;
  const p = v as Record<string, unknown>;
  if (typeof p.projectId !== 'string' || !PROJECT_ID_RE.test(p.projectId)) return null;
  if (typeof p.generation !== 'number' || !Number.isSafeInteger(p.generation) || p.generation < 1) return null;
  if (p.prefix !== null && (typeof p.prefix !== 'string' || !BEADS_PREFIX_RE.test(p.prefix))) return null;
  const siblings = Array.isArray(p.siblingPrefixes) ? p.siblingPrefixes.filter((s): s is string => typeof s === 'string' && BEADS_PREFIX_RE.test(s)) : [];
  const refreshSeq = readSeq(p.refreshSeq) ?? 0;
  let setup: BeadsSetup | null = null;
  if (p.setup && typeof p.setup === 'object') {
    const s = p.setup as Record<string, unknown>;
    if (typeof s.mode === 'string' && readSeq(s.requestedAt) !== null && typeof s.state === 'string') setup = { mode: s.mode, requestedAt: s.requestedAt as number, state: s.state };
  }
  const sup = typeof p.supervisorMemberId === 'string' && p.supervisorMemberId.length > 0 && p.supervisorMemberId.length <= 128 ? { supervisorMemberId: p.supervisorMemberId } : {};
  const repo = typeof p.beadsRepositoryId === 'string' && PROJECT_ID_RE.test(p.beadsRepositoryId) ? { beadsRepositoryId: p.beadsRepositoryId } : {};
  return { projectId: p.projectId, ...sup, ...repo, generation: p.generation, prefix: p.prefix, siblingPrefixes: siblings, refreshSeq, setup };
}

type UploadOutcome =
  | { kind: 'uploaded' | 'unchanged' | 'same'; hash: string }
  | { kind: 'held'; hash: string }
  | { kind: 'too_large'; detail: string }
  /** The cloud has another prefix for the project now, or none. */
  | { kind: 'stale_prefix' }
  | { kind: 'failed'; status: number };

/**
 * One pass: the projects as last read, and what may happen at most once in
 * it. `file`: started by a new export file (only projects read from it).
 */
interface Pass { projects: Map<string, DeviceBeadsProject>; bootstrapRead: boolean; reread: boolean; file: boolean; sources: Map<string, Source> }

/**
 * Where a project's backlog is read: bd in the member's clone, or the
 * supervisor's export file. Same answers, so the steps above do not know which.
 */
interface Source {
  kind: 'member' | 'file';
  version(): Promise<{ ok: true; version: string } | { ok: false; error: string }>;
  /** Clones when the clone is missing; false after a stop was reported. */
  ensureClone(rep: { step(s: ReportedState): Promise<void>; stop(s: ReportedState, e: string): Promise<void> }): Promise<boolean>;
  /** checkedAt after a pull that succeeded (the clone is current as of it), else null. */
  pull(): Promise<number | null>;
  prefix(): Promise<{ kind: 'prefix'; prefix: string } | { kind: 'none' } | { kind: 'failed' }>;
  /** The export's stdout, or a stop. */
  exportText(projectId: string): Promise<{ ok: true; stdout: string } | { ok: false; state: ReportedState; error: string }>;
  tip(): Promise<string>;
  exportedAt(): string;
  /** File source: whether the export can hold the project's prefix (null: can not tell). */
  holdsPrefix?(prefix: string): boolean | null;
}

interface Pending { snap: BuiltSnapshot; generation: number; setupFor?: number; refreshSeq: number; timer: unknown }

export function createCloudBeadsSync(deps: CloudBeadsDeps): CloudBeadsSync {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const minIntervalMs = resolveMinUploadIntervalMs(deps.minUploadIntervalSec);
  const stateFile = deps.stateFile ?? cloudBeadsStatePath();
  let stopped = false;
  let lastSeq: number | null = null;
  let scheduled: unknown = null;
  /** The projects of the last GET device/beads (a pass started by an export file reads no list). */
  let lastProjects: Map<string, DeviceBeadsProject> | null = null;
  let chain: Promise<void> = Promise.resolve();
  const pending = new Map<string, Pending>();
  /** projectId -> its supervisor member's cloud id at a generation (from the bootstrap). */
  const supervisors = new Map<string, { memberId: string; generation: number }>();
  const logged = new Set<string>();
  const once = (key: string, msg: string) => { if (!logged.has(key)) { logged.add(key); deps.log(msg); } };

  const base = (c: DeviceCredentials) => `${c.server.replace(/\/+$/, '')}/v1/ws/${encodeURIComponent(c.workspaceId)}`;
  const auth = (c: DeviceCredentials) => ({ Authorization: `Bearer ${c.credential}`, Accept: 'application/json' });

  async function call(c: DeviceCredentials, method: string, route: string, body?: unknown): Promise<{ status: number; body: any } | null> {
    try {
      const res = await deps.fetch(`${base(c)}${route}`, {
        method,
        headers: { ...auth(c), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const parsed = res.status === 204 ? null : await readJsonCapped(res, MAX_REPLY_BYTES);
      return { status: res.status, body: parsed };
    } catch {
      return null;
    }
  }

  function serial(fn: () => Promise<void>): Promise<void> {
    chain = chain.then(() => (stopped ? undefined : fn())).catch(() => { /* a pass never breaks the chain */ });
    return chain;
  }

  function schedule(delayMs: number): void {
    if (stopped || scheduled !== null) return;
    scheduled = deps.setTimeout(() => { scheduled = null; void serial(runPass); }, delayMs);
  }

  /** The state, read from the file once per join and kept in memory, so an unwritable file never loses the throttle. */
  let stateCache: CloudBeadsState | null = null;
  const load = (c: DeviceCredentials): CloudBeadsState => {
    if (!stateCache || stateCache.binding?.deviceId !== c.deviceId || stateCache.binding?.workspaceId !== c.workspaceId) stateCache = readBeadsState(stateFile, c);
    return stateCache;
  };
  const save = (state: CloudBeadsState) => {
    stateCache = state;
    try { writeBeadsState(stateFile, state); } catch (err: any) { once(`state:${err?.code ?? 'error'}`, `cloud beads: the beads state file could not be written (${err?.code ?? 'error'}); the last uploaded hashes are kept in memory until the server restarts`); }
  };

  async function readBootstrap(c: DeviceCredentials): Promise<void> {
    const r = await call(c, 'GET', '/bootstrap');
    if (!r || r.status !== 200 || !r.body || !Array.isArray(r.body.projects)) {
      once(`bootstrap:${r?.status ?? 'network'}`, `cloud beads: could not read the workspace projects (${r ? `HTTP ${r.status}` : 'network'}); the supervisor member of a project stays unknown until a later pass`);
      return;
    }
    for (const p of r.body.projects) {
      const s = p?.supervisor;
      if (typeof p?.id === 'string' && s && typeof s.memberId === 'string' && typeof s.generation === 'number') supervisors.set(p.id, { memberId: s.memberId, generation: s.generation });
    }
  }

  /** Throws unless no sprint uses the member's clone. */
  async function mustBeFree(agent: Agent): Promise<void> {
    if (await deps.cloneUse(agent) !== 'free') throw Object.assign(new Error('a sprint may use the clone'), { code: 'clone_in_use' });
  }

  /** Every command in a member's clone, checked right before it runs. */
  async function runOnMember(agent: Agent, command: string, timeoutMs: number, maxTotalMs?: number): Promise<MemberRun> {
    await mustBeFree(agent);
    return maxTotalMs === undefined ? deps.runOnMember(agent, command, timeoutMs) : deps.runOnMember(agent, command, timeoutMs, maxTotalMs);
  }

  async function memberFor(c: DeviceCredentials, p: DeviceBeadsProject, pass: Pass): Promise<Agent | null> {
    if (p.supervisorMemberId) supervisors.set(p.projectId, { memberId: p.supervisorMemberId, generation: p.generation });
    let sup = supervisors.get(p.projectId);
    if ((!sup || sup.generation !== p.generation) && !pass.bootstrapRead) {
      pass.bootstrapRead = true;
      await readBootstrap(c);
      sup = supervisors.get(p.projectId);
    }
    if (!sup || sup.generation !== p.generation) {
      once(`nosup:${p.projectId}:${p.generation}`, `cloud beads: project ${logSafe(p.projectId)}: its supervisor member at generation ${p.generation} is not in the workspace projects yet; skipped until a later pass`);
      return null;
    }
    const agent = deps.listAgents().find((a) => a.cloudMember?.id === sup!.memberId && a.cloudMember.deviceId === c.deviceId);
    if (!agent || !agent.workFolder) {
      once(`nomember:${p.projectId}:${sup.memberId}`, `cloud beads: project ${logSafe(p.projectId)}: no local member is linked to its supervisor member (${logSafe(sup.memberId)}); nothing is uploaded for it`);
      return null;
    }
    return agent;
  }

  async function report(c: DeviceCredentials, p: DeviceBeadsProject, beads: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const r = await call(c, 'POST', '/device/supervisor', { projectId: p.projectId, generation: p.generation, beads });
    if (r && (r.status === 403 || r.status === 409)) supervisors.delete(p.projectId);
    if (!r || r.status !== 200) once(`report:${p.projectId}:${r?.status ?? 'network'}`, `cloud beads: project ${logSafe(p.projectId)}: the supervisor report was not accepted (${r ? `HTTP ${r.status}` : 'network'})`);
    return r && r.status === 200 && r.body && typeof r.body === 'object' ? r.body as Record<string, unknown> : null;
  }

  /** GET device/beads: the projects by id, or null (logged once per reason). */
  async function readProjects(c: DeviceCredentials): Promise<Map<string, DeviceBeadsProject> | null> {
    const r = await call(c, 'GET', '/device/beads');
    if (!r) { once('beads:network', 'cloud beads: GET device/beads failed (network); tried again at the next change or periodic pull'); return null; }
    if (r.status !== 200 || !r.body || !Array.isArray(r.body.projects)) {
      once(`beads:${r.status}`, `cloud beads: GET device/beads was not answered (HTTP ${r.status}); tried again at the next change or periodic pull`);
      return null;
    }
    logged.delete('beads:network');
    const seq = readSeq(r.body.beadsSeq);
    if (seq !== null) lastSeq = seq;
    const out = new Map<string, DeviceBeadsProject>();
    for (const raw of r.body.projects.slice(0, 500)) {
      const p = readProject(raw);
      if (p) out.set(p.projectId, p);
    }
    lastProjects = out;
    try { deps.onProjects?.([...out.values()], lastSeq); } catch { /* the backlog does not depend on it */ }
    return out;
  }

  /** Reads device/beads again, at most once per pass; true when `pass` holds a new answer. */
  async function reread(c: DeviceCredentials, pass: Pass): Promise<boolean> {
    if (pass.reread) return false;
    pass.reread = true;
    const again = await readProjects(c);
    if (!again) return false;
    pass.projects = again;
    return true;
  }

  async function send(c: DeviceCredentials, pid: string, ps: ProjectBeadsState, snap: BuiltSnapshot): Promise<UploadOutcome> {
    const hash8 = snap.contentHash.slice(0, 8);
    const r = await call(c, 'POST', `/device/projects/${encodeURIComponent(pid)}/beads/upload-link`, {
      generation: snap.meta.generation,
      contentHash: snap.contentHash,
      checksumSha256: snap.checksumSha256,
      bytes: snap.bytes,
      issueCount: snap.issueCount,
      remoteTip: snap.meta.remoteTip,
      exportedAt: snap.meta.exportedAt,
      bdVersion: snap.meta.bdVersion,
      prefix: snap.meta.prefix,
    });
    if (!r) return { kind: 'failed', status: 0 };
    if (r.status === 413) return { kind: 'too_large', detail: 'refused by the cloud (413)' };
    if (r.status === 409 && (r.body?.error?.code === 'stale_prefix' || r.body?.error?.code === 'prefix_unknown')) {
      deps.log(`cloud beads: project ${logSafe(pid)}: snapshot ${hash8} was not taken, the project's prefix changed in the cloud; read again`);
      return { kind: 'stale_prefix' };
    }
    if (r.status === 403 || r.status === 409) supervisors.delete(pid);
    if (r.status !== 200 || !r.body) return { kind: 'failed', status: r.status };
    if (r.body.unchanged === true) {
      ps.lastHash = snap.contentHash;
      ps.lastPrefix = snap.meta.prefix;
      deps.log(`cloud beads: project ${logSafe(pid)}: snapshot ${hash8} already in the cloud`);
      return { kind: 'unchanged', hash: snap.contentHash };
    }
    const url = r.body.url;
    const headers = r.body.headers;
    if (typeof url !== 'string' || !/^https:\/\//.test(url) || !headers || typeof headers !== 'object'
      || !Object.values(headers).every((v) => typeof v === 'string')) {
      return { kind: 'failed', status: 502 };
    }
    let status: number;
    try {
      // Exactly the signed headers; never the device credential.
      const res = await deps.fetch(url, { method: 'PUT', headers: headers as Record<string, string>, body: new Uint8Array(snap.gz), redirect: 'error', signal: AbortSignal.timeout(PUT_TIMEOUT_MS) });
      status = res.status;
      await res.body?.cancel().catch(() => {});
    } catch {
      return { kind: 'failed', status: 0 };
    }
    if (status < 200 || status >= 300) {
      deps.log(`cloud beads: project ${logSafe(pid)}: snapshot ${hash8} upload refused (HTTP ${status})${status === 412 ? '; another upload won, tried again at the next change' : ''}`);
      return { kind: 'failed', status };
    }
    ps.lastHash = snap.contentHash;
    ps.lastPrefix = snap.meta.prefix;
    ps.lastUploadAt = now();
    deps.log(`cloud beads: project ${logSafe(pid)}: uploaded snapshot ${hash8} (${snap.issueCount} issues)`);
    return { kind: 'uploaded', hash: snap.contentHash };
  }

  function cancelPending(pid: string): void {
    const p = pending.get(pid);
    if (p) { deps.clearTimeout(p.timer); pending.delete(pid); }
  }

  function hold(pid: string, p: DeviceBeadsProject, snap: BuiltSnapshot, waitMs: number, setupFor: number | undefined): void {
    cancelPending(pid);
    const timer = deps.setTimeout(() => { void serial(() => flushPending(pid)); }, waitMs);
    pending.set(pid, { snap, generation: p.generation, setupFor, refreshSeq: p.refreshSeq, timer });
  }

  /** The held upload, when its interval ended: the latest content held, nothing re-exported. */
  async function flushPending(pid: string): Promise<void> {
    const waiting = pending.get(pid);
    if (!waiting) return;
    // Secrets not complete (a credential change since): hold again rather than send.
    if (deps.secretsReady && !deps.secretsReady()) { deps.clearTimeout(waiting.timer); waiting.timer = deps.setTimeout(() => { void serial(() => flushPending(pid)); }, minIntervalMs); return; }
    const held = waiting;
    pending.delete(pid);
    const c = deps.readCredentials();
    if (!c) return;
    const state = load(c);
    const ps = state.projects[pid];
    if (!ps || ps.generation !== held.generation) return;
    const p: DeviceBeadsProject = { projectId: pid, generation: held.generation, prefix: held.snap.meta.prefix, siblingPrefixes: [], refreshSeq: held.refreshSeq, setup: null };
    const out = await upload(c, p, ps, held.snap, held.setupFor);
    // The prefix changed since: the held content is dropped and a new pass reads the project again.
    if (out.kind === 'stale_prefix') { save(state); schedule(0); return; }
    if (held.setupFor !== undefined && out.kind !== 'held') {
      finishState(ps, held.setupFor, out);
      await report(c, p, beadsReport(ps, held.setupFor, held.refreshSeq));
    }
    save(state);
  }

  async function upload(c: DeviceCredentials, p: DeviceBeadsProject, ps: ProjectBeadsState, snap: BuiltSnapshot, setupFor: number | undefined): Promise<UploadOutcome> {
    const d = decideUpload(snap.contentHash, { hash: ps.lastPrefix === snap.meta.prefix ? ps.lastHash : undefined, at: ps.lastUploadAt }, now(), minIntervalMs);
    if (d.kind === 'same') { cancelPending(p.projectId); return { kind: 'same', hash: snap.contentHash }; }
    if (d.kind === 'hold') { hold(p.projectId, p, snap, d.waitMs, setupFor); return { kind: 'held', hash: snap.contentHash }; }
    cancelPending(p.projectId);
    const out = await send(c, p.projectId, ps, snap);
    // The cloud's own rate limit: hold the content for one interval, never spin.
    if (out.kind === 'failed' && out.status === 429) { hold(p.projectId, p, snap, minIntervalMs, setupFor); return { kind: 'held', hash: snap.contentHash }; }
    return out;
  }

  function finishState(ps: ProjectBeadsState, setupFor: number | undefined, out: UploadOutcome): void {
    if (setupFor !== undefined) ps.setupDoneFor = setupFor;
    ps.state = out.kind === 'too_large' ? 'too_large' : out.kind === 'failed' ? 'upload_failed' : out.kind === 'held' ? 'uploading' : 'ready';
    ps.error = out.kind === 'failed' ? `HTTP ${out.status}` : out.kind === 'too_large' ? out.detail : undefined;
  }

  function beadsReport(ps: ProjectBeadsState, requestedAt: number | undefined, refreshSeq: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const err = ps.error;
    return {
      ...(requestedAt !== undefined ? { requestedAt } : {}),
      state: ps.state ?? 'ready',
      ...(err ? { error: err.slice(0, 500) } : {}),
      handledRefreshSeq: refreshSeq,
      ...(ps.checkedAt !== undefined ? { checkedAt: ps.checkedAt } : {}),
      ...(ps.lastHash ? { contentHash: ps.lastHash } : {}),
      ...extra,
    };
  }

  type Exported = { ok: true; snap: BuiltSnapshot; rows: number; found: { prefix: string; count: number }[] } | { ok: false; state: ReportedState; error: string };

  /** An export without one issue of the project: true when its backlog is simply empty (bd has exactly this prefix). */
  async function isEmptyBacklog(src: Source, p: KnownProject): Promise<boolean> {
    const own = await src.prefix();
    return own.kind === 'prefix' && own.prefix === p.prefix;
  }

  /** Projects whose export was stopped at its limit: left out for a pause that doubles. No timer runs. */
  const slow = new Map<string, { pauseMs: number; until: number }>();

  function pauseExports(projectId: string): void {
    const pauseMs = Math.min((slow.get(projectId)?.pauseMs ?? EXPORT_PAUSE_FIRST_MS / 2) * 2, EXPORT_PAUSE_MAX_MS);
    slow.set(projectId, { pauseMs, until: now() + pauseMs });
    deps.log(`cloud beads: project ${logSafe(projectId)}: bd export did not finish within ${EXPORT_MAX_MS / 1000} seconds and was stopped; not run again for ${pauseMs / 60_000} minutes`);
  }

  async function exportSnapshot(src: Source, p: KnownProject, bdVersion: string): Promise<Exported> {
    const exp = await src.exportText(p.projectId);
    if (!exp.ok) return exp;
    const parsed = parseExport(exp.stdout);
    if (!parsed.ok) return { ok: false, state: 'upload_failed', error: 'the bd export output could not be read' };
    // The secret values can go incomplete mid-pass (a re-join clears them): checked again right before use.
    // Nothing is reported or uploaded: the pass ends here and the next one tries again.
    if (deps.secretsReady && !deps.secretsReady()) throw Object.assign(new Error('the cloud secret values are not complete'), { code: 'secrets_incomplete' });
    const backlog = await projectBacklog(parsed.rows, p.prefix, p.siblingPrefixes, deps.secretValues());
    if (backlog.redacted > 0) deps.log(`cloud beads: project ${logSafe(p.projectId)}: ${backlog.redacted} text fields had a secret replaced before upload`);
    const tip = await src.tip();
    const built = buildSnapshot(backlog.issues, {
      prefix: p.prefix,
      generation: p.generation,
      exportedAt: src.exportedAt(),
      remoteTip: /^[0-9a-f]{1,64}$/.test(tip) ? tip : '',
      bdVersion,
    });
    if (!built.ok) return { ok: false, state: 'too_large', error: built.detail };
    return { ok: true, snap: built.snapshot, rows: parsed.rows.length, found: backlog.issues.length === 0 ? prefixesFound(parsed.rows) : [] };
  }

  /** bd in the member's clone, every command checked right before it runs (today's path). */
  function memberSource(agent: Agent): Source {
    return {
      kind: 'member',
      async version() {
        const r = await runOnMember(agent, BEADS_COMMANDS.version, COMMAND_TIMEOUT_MS);
        if (r.code !== 0) return { ok: false, error: 'bd is not installed on the supervisor member or did not report its version' };
        const pin = checkPinnedVersion(r.stdout, BEADS_VERSION);
        if (!pin.ok) return { ok: false, error: `bd on the supervisor member is not the pinned version ${pin.expected.replace(/\.\d+$/, '.x')}` };
        return { ok: true, version: pin.found };
      },
      async ensureClone(rep) {
        const plan = await runOnMember(agent, BEADS_COMMANDS.plan, COMMAND_TIMEOUT_MS);
        const planObj = plan.code === 0 ? firstJson(plan.stdout) : null;
        if (planObj?.has_existing === true) return true;
        // Only a clone of the configured remote; never a fresh or imported database.
        if (planObj?.action !== 'sync') { await rep.stop('no_beads_found', 'the supervisor member work folder has no beads database and bd would not clone one from its remote'); return false; }
        await rep.step('cloning');
        const boot = await runOnMember(agent, BEADS_COMMANDS.bootstrap, LONG_COMMAND_TIMEOUT_MS);
        if (boot.code !== 0) { await rep.stop('no_beads_found', 'bd bootstrap could not clone the backlog into the supervisor member work folder'); return false; }
        return true;
      },
      async pull() {
        const pull = await runOnMember(agent, BEADS_COMMANDS.pull, LONG_COMMAND_TIMEOUT_MS);
        return pull.code === 0 ? now() : null;
      },
      async prefix() {
        // bd's own prefix in the member's checkout. Its text is checked against the rule and never passed on otherwise.
        const r = await runOnMember(agent, BEADS_COMMANDS.prefix, COMMAND_TIMEOUT_MS);
        const o = r.code === 0 ? firstJson(r.stdout) : null;
        if (!o) return { kind: 'failed' };
        return typeof o.value === 'string' && BEADS_PREFIX_RE.test(o.value) ? { kind: 'prefix', prefix: o.value } : { kind: 'none' };
      },
      async exportText(projectId) {
        let exp: MemberRun;
        try {
          exp = await runOnMember(agent, BEADS_COMMANDS.export, COMMAND_TIMEOUT_MS, EXPORT_MAX_MS);
        } catch (err: any) {
          if (!String(err?.message).includes(EXPORT_STOPPED)) throw err;
          pauseExports(projectId);
          return { ok: false, state: 'upload_failed', error: `bd export did not finish within ${EXPORT_MAX_MS / 1000} seconds on the supervisor member` };
        }
        slow.delete(projectId);
        if (exp.code !== 0) return { ok: false, state: 'upload_failed', error: 'bd export failed on the supervisor member' };
        if (exp.stdout.startsWith('[OUTPUT TRUNCATED') || SPILL_RE.test(exp.stdout.slice(0, 4096))) return { ok: false, state: 'too_large', error: 'the export is over the 10 MB command output limit' };
        return { ok: true, stdout: exp.stdout };
      },
      async tip() {
        const tipRun = await runOnMember(agent, BEADS_COMMANDS.tip, COMMAND_TIMEOUT_MS);
        return tipRun.code === 0 ? (tipRun.stdout.trim().split(/\s+/).pop() ?? '') : '';
      },
      exportedAt: () => new Date(now()).toISOString(),
    };
  }

  /** The supervisor's export file: no command at all. */
  function fileSource(exp: SupervisedExport): Source {
    const h = exp.header;
    return {
      kind: 'file',
      async version() {
        const pin = h.bdVersion ? checkPinnedVersion(`bd version ${h.bdVersion}`, BEADS_VERSION) : null;
        if (!pin) return { ok: false, error: 'the supervisor did not report the version of bd on the supervisor member' };
        if (!pin.ok) return { ok: false, error: `bd on the supervisor member is not the pinned version ${pin.expected.replace(/\.\d+$/, '.x')}` };
        return { ok: true, version: pin.found };
      },
      // The supervisor works in the clone: it exists.
      async ensureClone() { return true; },
      async pull() { return h.checkedAt ? Date.parse(h.checkedAt) : null; },
      async prefix() {
        if (!h.issuePrefix) return { kind: 'failed' };
        return BEADS_PREFIX_RE.test(h.issuePrefix) ? { kind: 'prefix', prefix: h.issuePrefix } : { kind: 'none' };
      },
      async exportText() {
        if (exp.text === null) return { ok: false, state: 'too_large', error: 'the supervisor\'s backlog export is over the snapshot size limit' };
        return { ok: true, stdout: exp.text };
      },
      async tip() { return h.remoteTip; },
      exportedAt: () => h.exportedAt,
      holdsPrefix(prefix: string) {
        if (h.issuePrefix === prefix) return true;
        if (exp.text === null) return null;
        return exp.text.includes(`"id":"${prefix}-`) || new RegExp(`"id"\\s*:\\s*"${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-`).test(exp.text);
      },
    };
  }

  /** Where the member's backlog is read in this pass (asked once per pass). */
  async function sourceFor(agent: Agent, pass: Pass): Promise<Source> {
    const known = pass.sources.get(agent.id);
    if (known) return known;
    let exp: SupervisedExport | null = null;
    if (deps.supervisedBacklog) {
      try { exp = await deps.supervisedBacklog(agent, { refresh: !pass.file }); } catch { exp = null; }
    }
    const src = exp ? fileSource(exp) : memberSource(agent);
    pass.sources.set(agent.id, src);
    return src;
  }

  function firstJson(text: string): Record<string, unknown> | null {
    const i = text.indexOf('{');
    if (i < 0) return null;
    try { const v = JSON.parse(text.slice(i)); return v && typeof v === 'object' ? v : null; } catch { return null; }
  }

  /**
   * Reports of one setup request. `quiet`: only the outcome is reported, not
   * the steps (a repeat, so the state in the console does not flicker).
   */
  function reporter(c: DeviceCredentials, p: DeviceBeadsProject, ps: ProjectBeadsState, requestedAt: number, quiet: boolean) {
    return {
      step: async (state: ReportedState): Promise<void> => {
        ps.state = state;
        ps.error = undefined;
        if (!quiet) await report(c, p, beadsReport(ps, requestedAt, p.refreshSeq));
      },
      stop: async (state: ReportedState, error: string, extra: Record<string, unknown> = {}): Promise<void> => {
        ps.state = state;
        ps.error = error;
        ps.setupDoneFor = requestedAt;
        ps.handledRefreshSeq = p.refreshSeq;
        if (!quiet) deps.log(`cloud beads: project ${logSafe(p.projectId)}: setup stopped: ${state}`);
        await report(c, p, beadsReport(ps, requestedAt, p.refreshSeq, extra));
      },
    };
  }
  type Reporter = ReturnType<typeof reporter>;

  /** Tools, clone when needed, pull: bd's version, or null after a stop was reported. */
  async function prepare(p: DeviceBeadsProject, ps: ProjectBeadsState, agent: Agent, src: Source, rep: Reporter): Promise<string | null> {
    await rep.step('checking-tools');
    const bd = await src.version();
    if (!bd.ok) { await rep.stop('tool_version_mismatch', bd.error); return null; }
    if (!await src.ensureClone(rep)) return null;
    await rep.step('pulling');
    const checkedAt = await src.pull();
    if (checkedAt !== null) ps.checkedAt = checkedAt;
    else deps.log(`cloud beads: project ${logSafe(p.projectId)}: bd dolt pull failed on member ${logSafe(agent.friendlyName)}; the local backlog is used`);
    return bd.version;
  }

  /** Export and upload for request `requestedAt`, after prepare(). */
  async function finishCheckout(c: DeviceCredentials, state: CloudBeadsState, p: KnownProject, ps: ProjectBeadsState, src: Source, requestedAt: number, version: string, pass: Pass): Promise<void> {
    const rep = reporter(c, p, ps, requestedAt, false);
    const exp = await exportSnapshot(src, p, version);
    if (!exp.ok) return rep.stop(exp.state, exp.error);
    if (exp.snap.issueCount === 0 && !await isEmptyBacklog(src, p)) return rep.stop('prefix_empty', `no issues with prefix ${p.prefix}`, { prefixesFound: exp.found });
    await rep.step('uploading');
    ps.handledRefreshSeq = p.refreshSeq;
    const out = await upload(c, p, ps, exp.snap, requestedAt);
    if (out.kind === 'stale_prefix') return again(c, state, p.projectId, pass);
    if (out.kind === 'held') { ps.state = 'uploading'; return; }
    finishState(ps, requestedAt, out);
    await report(c, p, beadsReport(ps, requestedAt, p.refreshSeq));
  }

  /** The checkout sequence for request `requestedAt`; reports each step against it. */
  async function checkout(c: DeviceCredentials, state: CloudBeadsState, p: KnownProject, ps: ProjectBeadsState, agent: Agent, src: Source, requestedAt: number, pass: Pass): Promise<void> {
    deps.log(`cloud beads: project ${logSafe(p.projectId)}: running the backlog checkout on member ${logSafe(agent.friendlyName)}${src.kind === 'file' ? " from the supervisor's export" : ''}`);
    const version = await prepare(p, ps, agent, src, reporter(c, p, ps, requestedAt, false));
    if (version !== null) await finishCheckout(c, state, p, ps, src, requestedAt, version, pass);
  }

  /** The cloud knows no prefix for the project: read bd's and send it, then go on when the cloud took it. */
  async function readPrefix(c: DeviceCredentials, state: CloudBeadsState, p: DeviceBeadsProject, ps: ProjectBeadsState, agent: Agent, src: Source, requestedAt: number, pass: Pass): Promise<void> {
    const repeat = ps.setupDoneFor === requestedAt;
    if (!repeat) deps.log(`cloud beads: project ${logSafe(p.projectId)}: reading the backlog's prefix on member ${logSafe(agent.friendlyName)}`);
    const rep = reporter(c, p, ps, requestedAt, repeat);
    const version = await prepare(p, ps, agent, src, rep);
    if (version === null) return;
    const own = await src.prefix();
    if (own.kind === 'failed') return rep.stop('tool_version_mismatch', 'bd on the supervisor member did not report the prefix of its database');
    if (own.kind === 'none') return rep.stop('no_prefix', 'the beads database on the supervisor member has no usable issue prefix');
    const answer = await report(c, p, beadsReport(ps, requestedAt, p.refreshSeq, { prefix: own.prefix }));
    if (!answer) return;
    if (typeof answer.beadsPrefix === 'string') {
      if (!await reread(c, pass)) return;
      const next = pass.projects.get(p.projectId);
      // The same request: the checkout is prepared, so only export and upload are left.
      if (next && isKnown(next) && next.generation === p.generation && next.setup?.requestedAt === requestedAt) return finishCheckout(c, state, next, ps, src, requestedAt, version, pass);
      if (next) return project(c, state, next, pass);
      return;
    }
    if (answer.beadsPrefixReason === 'stale_request') return again(c, state, p.projectId, pass);
    ps.setupDoneFor = requestedAt;
    ps.handledRefreshSeq = p.refreshSeq;
    once(`taken:${p.projectId}:${requestedAt}`, `cloud beads: project ${logSafe(p.projectId)}: ${answer.beadsPrefixReason === 'taken' ? "the backlog's prefix belongs to another project of the workspace on this repository" : 'the cloud did not take the prefix'}; it is sent again on a later pass`);
  }

  /** The cloud's view of the project moved: reads device/beads again (once per pass) and runs the project from it. */
  async function again(c: DeviceCredentials, state: CloudBeadsState, projectId: string, pass: Pass): Promise<void> {
    if (!await reread(c, pass)) return;
    const next = pass.projects.get(projectId);
    if (next) await project(c, state, next, pass);
  }

  /** A project with its setup answered: refresh when asked, detect, upload on change. */
  async function routine(c: DeviceCredentials, state: CloudBeadsState, p: KnownProject, ps: ProjectBeadsState, agent: Agent, src: Source, pass: Pass): Promise<void> {
    const answered = p.setup && ps.setupDoneFor === p.setup.requestedAt ? p.setup.requestedAt : undefined;
    const bd = await src.version();
    if (!bd.ok) {
      ps.state = 'tool_version_mismatch';
      ps.error = bd.error;
      await report(c, p, beadsReport(ps, answered, p.refreshSeq));
      return;
    }
    // Every pass pulls: checkedAt says the clone is current, so it moves
    // only after a pull that succeeded (a failed pull keeps the old one).
    const checkedAt = await src.pull();
    if (checkedAt !== null) ps.checkedAt = checkedAt;
    else deps.log(`cloud beads: project ${logSafe(p.projectId)}: bd dolt pull failed on member ${logSafe(agent.friendlyName)}; the local backlog is used and checkedAt is not moved`);
    ps.handledRefreshSeq = p.refreshSeq;
    const exp = await exportSnapshot(src, p, bd.version);
    if (!exp.ok) {
      ps.state = exp.state;
      ps.error = exp.error;
    } else if (exp.snap.issueCount === 0 && !await isEmptyBacklog(src, p)) {
      cancelPending(p.projectId);
      ps.state = 'prefix_empty';
      ps.error = `no issues with prefix ${p.prefix}`;
      await report(c, p, beadsReport(ps, answered, p.refreshSeq, { prefixesFound: exp.found }));
      return;
    } else {
      const out = await upload(c, p, ps, exp.snap, undefined);
      if (out.kind === 'stale_prefix') return again(c, state, p.projectId, pass);
      finishState(ps, undefined, out);
      if (out.kind === 'held') ps.state = 'ready';
    }
    await report(c, p, beadsReport(ps, answered, p.refreshSeq));
  }

  async function project(c: DeviceCredentials, state: CloudBeadsState, p: DeviceBeadsProject, pass: Pass): Promise<void> {
    let ps = state.projects[p.projectId];
    if (!ps || ps.generation !== p.generation) {
      // A new supervisor generation: the first upload re-stamps, even unchanged content.
      cancelPending(p.projectId);
      ps = { generation: p.generation };
      state.projects[p.projectId] = ps;
    }
    const setup = p.setup;
    if (setup && ps.seenRequestedAt !== setup.requestedAt) {
      ps.seenRequestedAt = setup.requestedAt;
      delete ps.lastHash;
      cancelPending(p.projectId);
    }
    // Content of another prefix (or of a prefix the cloud no longer has) is not this project's.
    if (p.prefix === null || (ps.lastPrefix !== undefined && ps.lastPrefix !== p.prefix)) delete ps.lastHash;
    if (pending.has(p.projectId) && pending.get(p.projectId)!.snap.meta.prefix !== p.prefix) cancelPending(p.projectId);
    if (!setup) return;
    if (setup.mode !== 'checkout' && setup.mode !== 'seed') return;
    const agent = await memberFor(c, p, pass);
    if (!agent) return;
    let src = await sourceFor(agent, pass);
    // An export that holds nothing of this project (the supervisor's backlog
    // is another one): read with bd, as without a supervisor.
    if (src.kind === 'file' && p.prefix && src.holdsPrefix?.(p.prefix) === false) {
      once(`file-prefix:${p.projectId}:${p.prefix}`, `cloud beads: project ${logSafe(p.projectId)}: the supervisor's backlog export holds no issue with the project's prefix; the backlog is read with bd`);
      src = memberSource(agent);
    }
    // A pass started by an export file touches only projects read from it.
    if (pass.file && src.kind !== 'file') return;
    // A new request or a refresh from the console tries at once.
    if (ps.handledRefreshSeq !== p.refreshSeq || ps.setupDoneFor !== setup.requestedAt) slow.delete(p.projectId);
    else if (now() < (slow.get(p.projectId)?.until ?? 0)) return;
    // A pass started by an export file works from the last list, which still
    // shows a request this device has answered since as queued.
    const answered = ps.setupDoneFor === setup.requestedAt;
    if (setup.mode === 'seed' && setup.state !== 'ready') {
      if (pass.file && answered) return;
      // Answered once per request: the owner then picks checkout or updates apra-fleet.
      if (ps.setupDoneFor === setup.requestedAt && setup.state === 'unsupported') return;
      ps.state = 'unsupported';
      ps.error = undefined;
      ps.setupDoneFor = setup.requestedAt;
      ps.handledRefreshSeq = p.refreshSeq;
      deps.log(`cloud beads: project ${logSafe(p.projectId)}: a new backlog (seed) was requested; this apra-fleet version does not seed a backlog, reported as unsupported`);
      await report(c, p, beadsReport(ps, setup.requestedAt, p.refreshSeq));
      return;
    }
    // Before any step is reported for it. The supervisor's export runs no command.
    if (src.kind === 'member') await mustBeFree(agent);
    // Setup runs on a queued request, and on any request this device has not
    // answered itself (a newly assigned supervisor), whatever state it shows.
    if ((setup.state === 'queued' && !(pass.file && answered)) || !answered) {
      if (isKnown(p)) await checkout(c, state, p, ps, agent, src, setup.requestedAt, pass);
      else await readPrefix(c, state, p, ps, agent, src, setup.requestedAt, pass);
      return;
    }
    if (ps.state === 'no_beads_found' || ps.state === 'unsupported') return;
    // Not answered yet (no_prefix, or a prefix another project has): looked at again on every normal pass.
    if (!isKnown(p)) { await readPrefix(c, state, p, ps, agent, src, setup.requestedAt, pass); return; }
    await routine(c, state, p, ps, agent, src, pass);
  }

  /** Projects a sprint keeps from their pass, so that each is logged once. */
  const busy = new Set<string>();

  async function runPass(): Promise<void> {
    const c = deps.readCredentials();
    if (!c) return;
    // No export while the sync has not reported the cloud secret values complete.
    if (deps.secretsReady && !deps.secretsReady()) {
      once('secrets-not-ready', 'cloud beads: waiting for the cloud secret values before any backlog export');
      return;
    }
    logged.delete('secrets-not-ready');
    const projects = await readProjects(c);
    if (!projects) return;
    const state = load(c);
    const ctx: Pass = { projects, bootstrapRead: false, reread: false, file: false, sources: new Map() };
    for (const pid of [...projects.keys()]) {
      if (stopped) break;
      // From the newest answer: another project may have read device/beads again in this pass.
      const p = ctx.projects.get(pid);
      if (!p) continue;
      try {
        await project(c, state, p, ctx);
        busy.delete(pid);
      } catch (err: any) {
        if (err?.code === 'clone_in_use') {
          if (!busy.has(pid)) deps.log(`cloud beads: project ${logSafe(pid)}: a sprint uses the backlog clone, or that can not be told; no bd command runs in it, a later pull looks again`);
          busy.add(pid);
          save(state);
          continue;
        }
        once(`project:${p.projectId}:${err?.code ?? 'error'}`, `cloud beads: project ${logSafe(p.projectId)}: the pass failed (${logSafe(err?.code ?? err?.message ?? 'error')})`);
      }
      save(state);
    }
    // A project no longer supervised here: forget it and drop its held upload.
    let pruned = false;
    for (const pid of Object.keys(state.projects)) {
      if (!ctx.projects.has(pid) && !stopped) { delete state.projects[pid]; cancelPending(pid); supervisors.delete(pid); pruned = true; }
    }
    if (pruned) save(state);
  }

  /** A new export file: the projects of the last list that it serves, nothing asked of the supervisor; no list read, nothing pruned. */
  async function filePass(): Promise<void> {
    if (!deps.supervisedBacklog) return;
    const c = deps.readCredentials();
    if (!c) return;
    if (deps.secretsReady && !deps.secretsReady()) return;
    // No list yet: a normal pass reads it (and the file).
    if (!lastProjects) { schedule(0); return; }
    const state = load(c);
    const ctx: Pass = { projects: new Map(lastProjects), bootstrapRead: false, reread: false, file: true, sources: new Map() };
    for (const pid of [...ctx.projects.keys()]) {
      if (stopped) break;
      const p = ctx.projects.get(pid);
      if (!p) continue;
      try {
        await project(c, state, p, ctx);
      } catch (err: any) {
        once(`project:${p.projectId}:${err?.code ?? 'error'}`, `cloud beads: project ${logSafe(p.projectId)}: the pass failed (${logSafe(err?.code ?? err?.message ?? 'error')})`);
      }
      save(state);
    }
  }

  return {
    exportFile: () => serial(filePass),
    hint(raw) {
      const seq = readSeq(raw);
      if (seq === null || stopped) return;
      if (lastSeq !== null && seq === lastSeq) return;
      schedule(Math.floor(random() * BEADS_HINT_JITTER_MS));
    },
    detect() { schedule(0); },
    stop() {
      stopped = true;
      if (scheduled !== null) deps.clearTimeout(scheduled);
      scheduled = null;
      for (const pid of [...pending.keys()]) cancelPending(pid);
    },
    async idle() {
      for (let i = 0; i < 50; i++) {
        const before = chain;
        await before;
        if (scheduled === null && chain === before) return;
        await new Promise((r) => setTimeout(r, 5));
      }
    },
  };
}
