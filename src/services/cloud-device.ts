/**
 * Cloud device identity: the credentials `apra-fleet join` stores, the
 * device facts it reports, and the heartbeat that keeps the device marked
 * Connected in the cloud dashboard.
 *
 * Cloud contract:
 *  - POST {server}/v1/devices/join {joinToken, installId, facts, defaultMemberFolder}
 *    -> {workspaceId, device, credential, defaultMember}. Strict: send only
 *    the fact fields below.
 *  - POST {server}/v1/ws/{workspaceId}/device/heartbeat (Bearer credential)
 *    {facts?, health?, memberStatus?} -> {serverTime, changeSeq?, ignored?,
 *    minAgentVersion?}. memberStatus: see cloud-member-status.ts.
 *    The channel advertisement (channels?, wsUrl?, pingIntervalSec?) goes to
 *    onAdvert raw on every good reply, absent fields included, so the sync
 *    can fall back to its defaults.
 *    changeSeq (and the markers beadsSeq and ordersSeq) go to the cloud device sync (onChangeSeq), which uses it
 *    only while it runs (cloud-change-tracker.ts).
 *    A tolerant cloud drops (and lists in `ignored`) any field it does not
 *    accept; an older, strict cloud refuses the whole beat with a 400, so the
 *    heartbeat then falls back to the body that cloud accepts (see
 *    startDeviceHeartbeat). Reply fields are never required.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { serverVersion } from '../version.js';
import { restrictToOwner, type OwnerOnlyDeps } from '../utils/owner-only-fs.js';
import { readInstallConfig } from '../cli/config.js';
import { memberOrdersFact } from './cloud-member-settings.js';
import { cloudDeviceSyncSwitchOn } from './user-config.js';
import { HUB_CREDENTIALS_PATH, INSTALL_ID_PATH, readDeviceCredentials, type DeviceCredentials } from './cloud-joined.js';
import { logSafe, readRefusal } from './cloud-http.js';
import { collectMemberStatus, type CloudMemberStatus } from './cloud-member-status.js';

export { HUB_CREDENTIALS_PATH, INSTALL_ID_PATH, readDeviceCredentials, type DeviceCredentials };
export const DEFAULT_CLOUD_SERVER = 'https://api.fleet.apralabs.com';
export const HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000;
/** At most one extra beat in this time for a change of the problems. */
const PROBLEMS_SOON_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 30 * 1000;
/** Logged once by the server loop when the cloud takes the first beat. Names nothing of the workspace. */
export const HEARTBEAT_CONNECTED_LINE = `cloud heartbeat: connected (sent every ${HEARTBEAT_INTERVAL_MS / 1000}s; only a failure and a recovery are logged after this)`;
/** After a strict cloud refuses the full body, the full body is tried again after this long. */
export const LEGACY_RETRY_MS = 60 * 60 * 1000;
/** Upper bound for the disk probe; a slower volume omits diskFreeBytes for that beat. */
const DISK_PROBE_TIMEOUT_MS = 2000;
const INSTALL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type DeviceOs = 'windows' | 'macos' | 'linux';

export interface DeviceFacts {
  hostname: string;
  osUser: string;
  os: DeviceOs;
  osVersion: string;
  arch: string;
  homeDir: string;
  agentVersion: string;
  llmProviders: { provider: string; version?: string }[];
  /** What this device does in the cloud device sync (only with cloud.deviceSync on). */
  attributes?: Record<string, string>;
  /** The supervisors on this device and the sprint orders each takes (cloud-orders.ts). */
  supervisors?: unknown[];
  /** The member orders this device takes, and where it makes members (cloud-member-orders.ts). */
  memberOrders?: { orders: string[]; mainFolder?: string };
}

/** This device reads a project's beads prefix (cloud-beads-sync.ts). */
export const DEVICE_SYNC_ATTRIBUTES = Object.freeze({ beadsPrefix: '1' });

export function mapPlatform(platform: NodeJS.Platform): DeviceOs | null {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return null;
}

function osUserName(): string {
  try {
    const name = os.userInfo().username;
    if (name) return name;
  } catch { /* no passwd entry */ }
  return process.env.USER || process.env.USERNAME || 'unknown';
}

/** Facts this device reports. Throws on an OS the cloud does not support. */
export function collectDeviceFacts(syncOn: () => boolean = cloudDeviceSyncSwitchOn): DeviceFacts {
  const mapped = mapPlatform(process.platform);
  if (!mapped) throw new Error(`unsupported OS "${process.platform}": the cloud accepts windows, macos or linux devices`);
  return {
    hostname: (os.hostname() || 'unknown').slice(0, 255),
    osUser: osUserName().slice(0, 255),
    os: mapped,
    osVersion: (os.release() || 'unknown').slice(0, 128),
    arch: process.arch.slice(0, 64), // x64, arm64, ...
    homeDir: os.homedir(),
    agentVersion: serverVersion.slice(0, 64),
    llmProviders: [],
    ...(syncOn() ? { attributes: { ...DEVICE_SYNC_ATTRIBUTES } } : {}),
  };
}

/** The default member folder, resolved to an absolute path for this OS. */
export function defaultMemberFolder(): string {
  return path.join(os.homedir(), '.apra-fleet', 'default-member');
}

/** This install's stable id: generated once, then reused. */
export function getOrCreateInstallId(): string {
  try {
    const existing = fs.readFileSync(INSTALL_ID_PATH, 'utf-8').trim();
    if (INSTALL_ID_RE.test(existing)) return existing;
  } catch { /* not created yet */ }
  const id = crypto.randomUUID();
  fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(INSTALL_ID_PATH, id, { mode: 0o600 });
  return id;
}

/**
 * Writes the credential through a 0600 temp file and renames it into place,
 * so an existing file is never briefly readable by others. The file is then
 * restricted to the owner (chmod on POSIX, icacls on Windows). Throws when
 * the write or the restriction fails: a credential that cannot be protected
 * must not be left behind.
 */
export function writeDeviceCredentials(creds: DeviceCredentials, deps: OwnerOnlyDeps = {}): void {
  fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${HUB_CREDENTIALS_PATH}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(creds, null, 2), { mode: 0o600 });
    const tmpWhy = restrictToOwner(tmp, 'file', deps);
    if (tmpWhy) throw new Error(tmpWhy);
    fs.renameSync(tmp, HUB_CREDENTIALS_PATH);
    const why = restrictToOwner(HUB_CREDENTIALS_PATH, 'file', deps);
    if (why) {
      fs.rmSync(HUB_CREDENTIALS_PATH, { force: true });
      throw new Error(why);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Recovery when the cloud already knows this install or device. */
/** The longest wait between two tries with a refused credential. */
export const REFUSED_RETRY_MAX_MS = 30 * 60 * 1000;

export const RECOVERY_HINT =
  'Delete the old device in the cloud console (or replace it, if it is not revoked), then run apra-fleet join with a new key.';

/** The `{error:{code,message}}` the cloud returns on 4xx; nulls when the body is not that shape. */
export async function readCloudError(response: Response): Promise<{ code: string | null; message: string | null; raw: string }> {
  const raw = await response.text().catch(() => '');
  try {
    const e = JSON.parse(raw)?.error;
    if (e && typeof e === 'object') {
      return {
        code: typeof e.code === 'string' ? e.code : null,
        message: typeof e.message === 'string' ? e.message : null,
        raw,
      };
    }
  } catch { /* not JSON */ }
  return { code: null, message: null, raw };
}


// ---------------------------------------------------------------------------
// Heartbeat probes. Each one is cheap and bounded, and a failing probe only
// omits its own field: it never fails the heartbeat.
// ---------------------------------------------------------------------------

/** A provider name the cloud stores: 1-64 of letters, digits, dot, dash or underscore. */
const PROVIDER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_LLM_PROVIDERS = 20;

/**
 * The LLM providers apra-fleet was installed for on this device
 * (`apra-fleet install --llm`, recorded in install-config.json). No CLI is
 * spawned. Returns [] when none is recorded or the file is unreadable.
 */
export function installedLlmProviders(readConfig: () => { providers: Record<string, unknown> } = readInstallConfig): { provider: string }[] {
  try {
    return Object.keys(readConfig().providers ?? {})
      .filter((name) => PROVIDER_NAME_RE.test(name))
      .slice(0, MAX_LLM_PROVIDERS)
      .map((provider) => ({ provider }));
  } catch {
    return [];
  }
}

/** Facts for a heartbeat: the join facts plus the installed LLM providers and the member orders it takes. */
export function collectHeartbeatFacts(): DeviceFacts {
  return { ...collectDeviceFacts(), llmProviders: installedLlmProviders(), memberOrders: memberOrdersFact() };
}

export interface DeviceHealth {
  /** CPU busy percent (0-100) across all cores since the previous sample. */
  cpuLoad?: number;
  memUsedBytes?: number;
  memTotalBytes?: number;
  /** Free space on the volume of the default member folder. */
  diskFreeBytes?: number;
  /** When the sample was taken (epoch ms, this device's clock). */
  sampledAt?: number;
}

type CpuTimes = { idle: number; total: number };

function cpuTimes(): CpuTimes | null {
  const cpus = os.cpus();
  if (!cpus || cpus.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** The nearest existing folder at or above `p` (statfs needs an existing path). */
function existingAncestor(p: string): string {
  let cur = path.resolve(p);
  for (;;) {
    if (fs.existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

export interface HealthProbeDeps {
  cpuTimes(): CpuTimes | null;
  totalmem(): number;
  freemem(): number;
  statfs(p: string): Promise<{ bavail: number | bigint; bsize: number | bigint }>;
  folder(): string;
  now(): number;
  diskTimeoutMs?: number;
}

const realHealthProbeDeps: HealthProbeDeps = {
  cpuTimes,
  totalmem: () => os.totalmem(),
  freemem: () => os.freemem(),
  statfs: (p) => fs.promises.statfs(p),
  folder: () => existingAncestor(defaultMemberFolder()),
  now: () => Date.now(),
};

function nonNegativeInt(v: number): number | undefined {
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

/**
 * Returns a sampler for the health block. CPU load is the busy share of CPU
 * time between two samples, so the first sample has no cpuLoad. (Load
 * average is not used: it is always 0 on Windows.) The disk probe is one
 * statfs call, the same on Windows, macOS and Linux, capped in time. A
 * statfs that outlives its cap still holds a libuv worker thread, so no new
 * one starts while it is pending: that beat omits diskFreeBytes.
 */
export function createHealthSampler(deps: HealthProbeDeps = realHealthProbeDeps): () => Promise<DeviceHealth | undefined> {
  let prev: CpuTimes | null = null;
  let diskPending = false;
  return async () => {
    const health: DeviceHealth = {};
    try {
      const cur = deps.cpuTimes();
      if (cur && prev && cur.total > prev.total) {
        const busy = 1 - (cur.idle - prev.idle) / (cur.total - prev.total);
        health.cpuLoad = Math.round(Math.min(1, Math.max(0, busy)) * 1000) / 10;
      }
      prev = cur;
    } catch { /* omit cpuLoad */ }
    try {
      const total = nonNegativeInt(deps.totalmem());
      const free = nonNegativeInt(deps.freemem());
      if (total !== undefined) health.memTotalBytes = total;
      if (total !== undefined && free !== undefined && free <= total) health.memUsedBytes = total - free;
    } catch { /* omit memory */ }
    // Skipped while the previous statfs is still pending.
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!diskPending) try {
      diskPending = true;
      const probe = deps.statfs(deps.folder());
      probe.then(() => { diskPending = false; }, () => { diskPending = false; });
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), deps.diskTimeoutMs ?? DISK_PROBE_TIMEOUT_MS);
        timer.unref?.();
      });
      const st = await Promise.race([probe, timeout]);
      if (st) {
        const free = nonNegativeInt(Number(st.bavail) * Number(st.bsize));
        if (free !== undefined) health.diskFreeBytes = free;
      }
    } catch {
      diskPending = false; // statfs threw synchronously
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (Object.keys(health).length === 0) return undefined;
    health.sampledAt = deps.now();
    return health;
  };
}

// ---------------------------------------------------------------------------
// Heartbeat loop.
// ---------------------------------------------------------------------------

export interface HeartbeatDeps {
  fetch: typeof fetch;
  readCredentials(): DeviceCredentials | null;
  collectFacts(): DeviceFacts;
  /** Health block for this beat; omitted when absent, undefined or it throws. */
  collectHealth?(): Promise<DeviceHealth | undefined>;
  /** The linked members' busy/idle for this beat; omitted when absent or it throws. */
  collectMemberStatus?(deviceId: string): Record<string, CloudMemberStatus>;
  log(msg: string): void;
  /** Informational lines (basic-body fallback, ignored fields); defaults to log. */
  logInfo?(msg: string): void;
  setInterval(fn: () => void, ms: number): { unref?(): void };
  clearInterval(handle: unknown): void;
  now?(): number;
  /** Per-request timeout (default HEARTBEAT_TIMEOUT_MS). */
  timeoutMs?: number;
  /**
   * The reply's changeSeq, and its beadsSeq and ordersSeq when present, raw
   * (the cloud device sync validates them). Never sends anything itself.
   */
  onChangeSeq?(changeSeq: unknown, beadsSeq?: unknown, ordersSeq?: unknown): void;
  /** The reply's channel advertisement fields, raw (any may be undefined), on every good reply. */
  onAdvert?(advert: { channels: unknown; wsUrl: unknown; pingIntervalSec: unknown }): void;
  /** Told at each beat the configured server accepted, with the credential it used. */
  onAccepted?(credential: string): void;
  /** The reply's `sprintTexts` (raw), null when the read body has none (an older cloud: off). Not called when the body could not be read. */
  onSprintTexts?(raw: unknown): void;
  /** The sprint orders: the runs and the supervisors a beat names, and the `runs` of the reply (raw). */
  orders?: HeartbeatOrders;
  /** The sync does not run, so nothing here takes an order. True: it is switched off. A text: it is switched on, but its start failed, and why ('': it starts now). Asked only when there is no `orders`. */
  syncOff?(): boolean | string;
}

export interface HeartbeatOrders {
  heartbeat(): { runs?: unknown[]; supervisors?: unknown[]; left?: string[]; problems?: unknown[] };
  runsHint(runs: unknown): void;
  /** `tell` is called when what heartbeat() says may have changed. */
  subscribe?(tell: () => void): void;
}

export interface HeartbeatHandle {
  stop(): void;
  /** The cloud accepted this credential elsewhere: a beat that waits after a refusal of it is sent at once (keepTrying only). */
  accepted(credential: string): void;
  /** Sends one heartbeat now; resolves when it is done. */
  beat(): Promise<void>;
}

/**
 * False when the reply was redirected or its final URL has another origin
 * than the configured server. A reply without a URL (a test double) counts
 * as the server's.
 */
function fromConfiguredServer(response: Response, server: string): boolean {
  if (response.redirected === true) return false;
  const url = typeof response.url === 'string' ? response.url : '';
  if (!url) return true;
  try { return new URL(url).origin === new URL(server).origin; } catch { return false; }
}

/** Drops the reply body unread (frees the connection); never throws. */
async function discardBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* already consumed or none */ }
}

/**
 * The reply fields the device reads, from one read of the body: the `ignored`
 * list of a tolerant cloud ([] when absent) and changeSeq (raw). Any other
 * field is ignored.
 */
type ReplyAdvert = { channels: unknown; wsUrl: unknown; pingIntervalSec: unknown };
const NO_ADVERT: ReplyAdvert = { channels: undefined, wsUrl: undefined, pingIntervalSec: undefined };

/** sprintTexts is undefined only when the body could not be read: a read body without it says off (null). */
const EMPTY_REPLY = { ignored: [] as string[], memberOrdersIgnored: false, changeSeq: undefined, beadsSeq: undefined, ordersSeq: undefined, runs: undefined, advert: NO_ADVERT, sprintTexts: undefined };

async function readReply(response: Response): Promise<{ ignored: string[]; memberOrdersIgnored: boolean; changeSeq: unknown; beadsSeq: unknown; ordersSeq: unknown; runs: unknown; advert: ReplyAdvert; sprintTexts: unknown }> {
  try {
    if (typeof response.json !== 'function') return EMPTY_REPLY;
    const body = await response.json();
    if (!body || typeof body !== 'object') return EMPTY_REPLY;
    const o = body as { ignored?: unknown; changeSeq?: unknown; beadsSeq?: unknown; ordersSeq?: unknown; runs?: unknown; channels?: unknown; wsUrl?: unknown; pingIntervalSec?: unknown; sprintTexts?: unknown };
    const ignored = Array.isArray(o.ignored) ? o.ignored.filter((p): p is string => typeof p === 'string').slice(0, 10) : [];
    return { ignored, memberOrdersIgnored: Array.isArray(o.ignored) && o.ignored.includes('facts.memberOrders'), changeSeq: o.changeSeq, beadsSeq: o.beadsSeq, ordersSeq: o.ordersSeq, runs: o.runs, advert: { channels: o.channels, wsUrl: o.wsUrl, pingIntervalSec: o.pingIntervalSec }, sprintTexts: o.sprintTexts ?? null };
  } catch {
    return EMPTY_REPLY;
  }
}

/**
 * Builds the beat function shared by the server loop and `apra-fleet join`.
 *
 * Body: facts on the first accepted beat per credential and when they
 * change; health on every beat (latest only).
 *
 * An older cloud validates the body strictly and refuses unknown fields with
 * a 400. On a 400 the same beat is re-sent at once in that cloud's shape
 * (facts without llmProviders, no health), so the device
 * stays Connected; the full body is tried again after LEGACY_RETRY_MS.
 * Every other non-2xx is logged once per failure streak and retried on the
 * next interval. A refusal of the credential (readRefusal: 401, or a 403
 * "forbidden") means it was revoked or replaced: beats stop until a new join
 * stores a different credential. With the cloud device sync on (keepTrying) the
 * refusal may be a passing one, and the cloud calls a device offline that sends
 * no beat: the same credential is tried again at growing intervals, and at once
 * when the cloud accepted it elsewhere. One log line for the refusal, none per try.
 *
 * announce (the server loop): the first accepted beat, and the first one after
 * a refused credential was replaced, is one log line, so the fleet log shows
 * that the connection works. A recovery from any other failure has its own
 * line; a beat that works as the one before logs nothing.
 */
function createBeat(deps: HeartbeatDeps, announce = false, keepTrying = false): { beat(): Promise<void>; accepted(credential: string): void; stopped: { value: boolean }; busy(): boolean; said(): string } {
  let lastSentFacts: string | null = null;
  let lastCredential: string | null = null;
  let refusedCredential: string | null = null;
  let refusals = 0;
  let refusedUntil = Infinity;
  let legacyUntil = 0;
  let lastIgnored = '';
  // The fallback line is logged when the outcome changes, not on every hourly retry.
  let fallbackLogged = false;
  const info = (msg: string) => (deps.logInfo ?? deps.log)(msg);
  let failing = false;
  /** The next accepted beat is logged as the first one. */
  let announceNext = announce;
  let inFlight = false;
  /** The problems of the last beat, also when it was not accepted: the next regular beat has them again. */
  let problemsSaid = '[]';
  /** Set while replies come from another origin than the configured server (logged once per run). */
  let foreignLogged = false;
  const stopped = { value: false };
  const now = () => (deps.now ? deps.now() : Date.now());

  function fail(msg: string): void {
    if (!failing) deps.log(`cloud heartbeat failing: ${msg} (retrying every ${HEARTBEAT_INTERVAL_MS / 1000}s)`);
    failing = true;
  }

  async function post(creds: DeviceCredentials, body: object): Promise<Response> {
    const url = `${creds.server}/v1/ws/${encodeURIComponent(creds.workspaceId)}/device/heartbeat`;
    return deps.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.credential}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? HEARTBEAT_TIMEOUT_MS),
    });
  }

  async function beat(): Promise<void> {
    if (stopped.value || inFlight) return;
    const creds = deps.readCredentials();
    if (!creds || (creds.credential === refusedCredential && now() < refusedUntil)) return;
    if (creds.credential !== lastCredential) {
      lastCredential = creds.credential;
      lastSentFacts = null;
      legacyUntil = 0;
      failing = false;
    }
    inFlight = true;
    try {
      let facts: DeviceFacts | undefined;
      try { facts = deps.collectFacts(); } catch { facts = undefined; }
      let health: DeviceHealth | undefined;
      try { health = deps.collectHealth ? await deps.collectHealth() : undefined; } catch { health = undefined; }

      let memberStatus: Record<string, CloudMemberStatus> | undefined;
      try { memberStatus = deps.collectMemberStatus?.(creds.deviceId); } catch { memberStatus = undefined; }

      // The shape an older, strict cloud accepts: facts with no provider list, no attributes and no member orders, nothing else.
      const { attributes: _attributes, memberOrders: _memberOrders, ...basicFacts } = facts ?? {} as DeviceFacts;
      const legacyFacts = facts ? { ...basicFacts, llmProviders: [] } : undefined;
      const legacyJson = legacyFacts ? JSON.stringify(legacyFacts) : null;
      const legacyBody = () => (legacyJson !== null && legacyJson !== lastSentFacts ? { facts: legacyFacts } : {});

      let orders: ReturnType<HeartbeatOrders['heartbeat']> = {};
      try {
        const off = deps.orders ? false : deps.syncOff?.();
        orders = deps.orders ? deps.orders.heartbeat() : off === undefined || off === false ? {}
          : { supervisors: [], problems: off === true ? [{ code: 'device_sync_off' }] : off ? [{ code: 'device_sync_failed', message: off }] : [] };
      } catch { /* a beat without them */ }
      // Idle is never a guess: work that a sprint of an order left there may still run.
      for (const id of orders.left ?? []) if (memberStatus?.[id] === 'idle') memberStatus = { ...memberStatus, [id]: 'unknown' };
      problemsSaid = JSON.stringify(orders.problems ?? []);
      if (facts && orders.supervisors) facts = { ...facts, supervisors: orders.supervisors };
      const factsJson = facts ? JSON.stringify(facts) : null;
      const sendFacts = factsJson !== null && factsJson !== lastSentFacts;
      const fullBody = {
        ...(sendFacts ? { facts } : {}),
        ...(health ? { health } : {}),
        ...(orders.runs ? { runs: orders.runs } : {}),
        ...(memberStatus ? { memberStatus } : {}),
        ...(orders.problems?.length ? { problems: orders.problems } : {}),
      };

      let legacy = now() < legacyUntil;
      // The facts JSON this beat carries, recorded once the cloud accepts it.
      let sentFacts: string | null = null;
      const sendLegacy = () => {
        const body = legacyBody();
        sentFacts = 'facts' in body ? legacyJson : null;
        return post(creds, body);
      };
      let response: Response;
      try {
        if (legacy) {
          response = await sendLegacy();
        } else {
          sentFacts = sendFacts ? factsJson : null;
          response = await post(creds, fullBody);
        }
        if (!legacy && response.status === 400) {
          await discardBody(response);
          legacy = true;
          legacyUntil = now() + LEGACY_RETRY_MS;
          response = await sendLegacy();
          if (response.ok && !fallbackLogged) {
            fallbackLogged = true;
            info('cloud heartbeat: the cloud refused the extended body (400); sending the basic body (providers and health omitted)');
          }
        }
      } catch (err: any) {
        fail(err?.message ?? String(err));
        return;
      }
      // A redirected or foreign-origin reply is not the cloud's word: nothing
      // in it is taken, not even a refusal of the credential.
      const trusted = fromConfiguredServer(response, creds.server);
      if (!trusted && !foreignLogged) {
        foreignLogged = true;
        deps.log('cloud heartbeat: the reply came from another address than the configured server (a redirect); its change marker and channel list are ignored');
      }
      if (trusted && (response.status === 401 || response.status === 403) && (await readRefusal(response)).credentialRefused) {
        const again = refusedCredential === creds.credential;
        refusals = again ? refusals + 1 : 1;
        refusedCredential = creds.credential;
        refusedUntil = keepTrying ? now() + Math.min(REFUSED_RETRY_MAX_MS, HEARTBEAT_INTERVAL_MS * 2 ** Math.min(refusals - 1, 10)) : Infinity;
        announceNext = announce;
        if (!again) {
          deps.log(keepTrying
            ? `cloud heartbeat: the device credential was refused (${response.status}); it is tried again at growing intervals. If it stays refused, it was revoked, deleted or replaced. ${RECOVERY_HINT}`
            : `cloud heartbeat stopped: the device credential was refused (${response.status}), so it was revoked, deleted or replaced. ${RECOVERY_HINT}`);
        }
        return;
      }
      if (!response.ok) {
        await discardBody(response);
        fail(`HTTP ${response.status}`);
        return;
      }
      refusedCredential = null;
      const { ignored, memberOrdersIgnored, changeSeq, beadsSeq, ordersSeq, runs, advert, sprintTexts } = await readReply(response);
      // A reply that was redirected, or that came from another origin than
      // the configured server, still counts as a beat, but its change marker
      // and channel list (which name the socket the credential is sent to)
      // are not taken.
      if (trusted) {
        foreignLogged = false;
        try { deps.onAccepted?.(creds.credential); } catch { /* never fails the beat */ }
        // Before the markers, which start the round that uses it.
        if (runs !== undefined && deps.orders) { try { deps.orders.runsHint(runs); } catch { /* never fails the beat */ } }
        if ((changeSeq !== undefined || beadsSeq !== undefined || ordersSeq !== undefined) && deps.onChangeSeq) {
          try {
            if (ordersSeq !== undefined) deps.onChangeSeq(changeSeq, beadsSeq, ordersSeq);
            else if (beadsSeq !== undefined) deps.onChangeSeq(changeSeq, beadsSeq);
            else deps.onChangeSeq(changeSeq);
          } catch { /* never fails the beat */ }
        }
        if (deps.onAdvert) {
          try { deps.onAdvert(advert); } catch { /* never fails the beat */ }
        }
        // A late answer to the credential of an earlier join is no word of this one.
        if (sprintTexts !== undefined && deps.onSprintTexts && deps.readCredentials()?.credential === creds.credential) {
          try { deps.onSprintTexts(sprintTexts); } catch { /* never fails the beat */ }
        }
      }
      const ignoredKey = ignored.join(',');
      if (!legacy) fallbackLogged = false;
      if (ignoredKey && ignoredKey !== lastIgnored) info(`cloud heartbeat: the cloud ignored ${ignored.map(logSafe).join(', ')}`);
      lastIgnored = ignoredKey;
      // Facts without them do not count as sent: they go with every beat until the cloud takes them.
      if (memberOrdersIgnored) lastSentFacts = null;
      else if (sentFacts !== null) lastSentFacts = sentFacts;
      if (failing) deps.log('cloud heartbeat recovered');
      else if (announceNext) info(HEARTBEAT_CONNECTED_LINE);
      failing = false;
      announceNext = false;
    } finally {
      inFlight = false;
    }
  }

  /** The cloud accepted this credential elsewhere: a refusal of it here may have been a passing one. */
  function accepted(credential: string): void {
    if (!keepTrying || refusedCredential !== credential) return;
    refusedUntil = 0;
    void beat();
  }

  return { beat, accepted, stopped, busy: () => inFlight, said: () => problemsSaid };
}

/**
 * Sends a heartbeat immediately and then every HEARTBEAT_INTERVAL_MS while
 * the server runs. Credentials are re-read on every tick, so a join done
 * while the server runs takes effect within one interval, no restart needed.
 * Never throws; see createBeat for the body and the failure handling.
 * keepTrying: the cloud device sync runs here.
 */
export function startDeviceHeartbeat(deps: HeartbeatDeps, keepTrying = false): HeartbeatHandle {
  const { beat, accepted, stopped, busy, said } = createBeat(deps, true, keepTrying);
  const timer = deps.setInterval(() => { void beat(); }, HEARTBEAT_INTERVAL_MS);
  timer.unref?.();

  // A change of the problems is told soon, not only with the next regular beat.
  let lastSoon = -Infinity;
  let soon: ReturnType<typeof setTimeout> | null = null;
  function problemsChanged(): void {
    if (stopped.value || soon) return;
    try { if (JSON.stringify(deps.orders?.heartbeat().problems ?? []) === said()) return; } catch { return; }
    const wait = Math.max(busy() ? 1000 : 0, lastSoon + PROBLEMS_SOON_MS - performance.now());
    if (wait > 0) {
      soon = setTimeout(() => { soon = null; problemsChanged(); }, wait);
      soon.unref?.();
      return;
    }
    lastSoon = performance.now();
    void beat();
  }
  deps.orders?.subscribe?.(problemsChanged);

  function stop(): void {
    stopped.value = true;
    if (soon) clearTimeout(soon);
    deps.clearInterval(timer);
  }

  void beat();
  return { stop, beat, accepted };
}

/** Sends one heartbeat and resolves when it is done (used right after join). Never throws. */
export async function sendHeartbeatOnce(deps: Omit<HeartbeatDeps, 'setInterval' | 'clearInterval'>): Promise<void> {
  const { beat } = createBeat({ ...deps, setInterval: () => ({}), clearInterval: () => {} });
  try { await beat(); } catch { /* never fails the caller */ }
}

export const realHeartbeatDeps = (
  log: (msg: string) => void,
  onChangeSeq?: (changeSeq: unknown, beadsSeq?: unknown, ordersSeq?: unknown) => void,
  onAdvert?: (advert: ReplyAdvert) => void,
  orders?: HeartbeatOrders,
): HeartbeatDeps => ({
  ...(orders ? { orders } : {}),
  ...(onChangeSeq ? { onChangeSeq } : {}),
  ...(onAdvert ? { onAdvert } : {}),
  fetch: (...a) => globalThis.fetch(...a),
  readCredentials: readDeviceCredentials,
  collectFacts: collectHeartbeatFacts,
  collectHealth: createHealthSampler(),
  collectMemberStatus,
  syncOff: () => !cloudDeviceSyncSwitchOn(),
  log,
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
});
