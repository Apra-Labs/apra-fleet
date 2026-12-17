/**
 * Cloud device sync of workspace secrets (cloud -> device).
 *
 * Runs only when the device is joined to the cloud (apra-fleet join) AND
 * config.json sets cloud.deviceSync to true (maybeStartCloudSecretSync). A
 * device without both opens no socket, sends no request, and resolves
 * {{secret.NAME}} from its local store exactly as before.
 *
 * Cloud contract:
 *  - GET {server}/health -> {wsUrl?}: the stage's websocket URL (per stage,
 *    not per workspace). Read at start, and again only after a run of
 *    HEALTH_REREAD_AFTER failed connects that point at a wrong URL (DNS
 *    failure, or a 4xx other than 401/403 on the upgrade).
 *  - websocket {wsUrl} (wss:// only; ws:// only for a cloud on loopback over
 *    http, see wsUrlRefusal), Authorization: Bearer <device credential> on the
 *    upgrade; the workspace is the credential's ws claim. Frames and replies
 *    are size-capped; authenticated requests refuse redirects. The device
 *    sends {"type":"ping"} once at every (re)connect and then every
 *    PING_INTERVAL_MS (cloud-change-tracker.ts), never faster than
 *    MIN_PING_GAP_MS on one socket; the cloud answers
 *    {"type":"pong","changeSeq":N}. Every other frame is ignored (the cloud
 *    pushes nothing). The socket is bound to the credential that opened it:
 *    when the stored credential changes, the device reconnects with the new
 *    one (checked at each ping and each pull).
 *  - POST {server}/v1/ws/{id}/device/heartbeat (cloud-device.ts) answers
 *    with changeSeq too; the server hands it to announce().
 *  - GET {server}/v1/ws/{id}/device/secrets with If-None-Match -> 304, or 200
 *    {changeSeq, manifestVersion, secrets:[{id,name,kind,networkPolicy,deviceLinked,members,
 *    valueVersion,expiresAt,updatedAt}]}
 *    with an ETag; changeSeq also in the X-Change-Seq header (200 and 304).
 *    When it is pulled is cloud-change-tracker.ts: at start, on a changeSeq
 *    difference (after a random wait), every 25 to 35 minutes, with a 429
 *    backoff.
 *  - POST {server}/v1/ws/{id}/device/secrets/{sid}/value -> {kind, value,
 *    valueVersion, ...} for a static secret. 403/404 drops the value.

 * Values stay in memory (cloud-secret-store.ts). Responses are never logged:
 * log lines carry a status code, a changeSeq, a secret's name and id (with
 * control characters replaced, logSafe) or nothing.
 *
 * After each successful pull the device -> cloud upload runs
 * (cloud-device-upload.ts): local members, repositories and persistent
 * secrets go up while the workspace is unlocked; a local secret is removed
 * only after its cloud copy was read back and matched.
 *
 * Not built yet (seams):
 *  - Values encrypted to a device key (X25519 keypair, private key in the OS
 *    keychain). fetchValue() is the one place a value arrives; decryption
 *    goes there.
 *  - pooled and live kinds are listed but not resolved (RESOLVABLE_KINDS).
 */
import WebSocket from 'ws';
import type { DeviceCredentials } from './cloud-device.js';
import { readDeviceCredentials, readCloudError } from './cloud-device.js';
import {
  CloudSecretStore,
  cloudDeviceSyncEnabled,
  manifestPolicyUnknown,
  manifestScopeMalformed,
  setActiveCloudSecretStore,
  type CloudSecretEntry,
} from './cloud-secret-store.js';
import { logSafe, readJsonCapped } from './cloud-http.js';
import { createDeviceUploader, type DeviceUploadContext, type UploadOutcome } from './cloud-device-upload.js';
import { cloudSidePolicy, deleteLocalAfterCloudReceipt, localSecretsForCloudUpload } from './credential-store.js';
import {
  MIN_PING_GAP_MS,
  PING_INTERVAL_MS,
  createChangeTracker,
  readChangeSeq,
  type PullReason,
  type PullResult,
} from './cloud-change-tracker.js';
import { getAllAgents } from './registry.js';

export { readJsonCapped };

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 60 * 1000;
/** After a refused credential (401/403), the local credential file is re-checked this often. */
export const REFUSED_RECHECK_MS = 5 * 60 * 1000;
export const HEALTH_REREAD_AFTER = 3;
/** Most per-secret change lines logged for one manifest; the rest are counted. */
export const MAX_CHANGE_LINES = 20;

interface CloudView { name: string; policy: 'allow' | 'confirm' | 'deny'; members: string }

function membersText(m: string[] | '*'): string {
  return m === '*' ? 'all' : m.length === 0 ? 'none' : m.map(logSafe).join(', ');
}

/** A manifest version for a log line: printable characters only, at most 64. */
function versionText(etag: string | null): string {
  if (!etag) return 'without a version';
  const v = etag.replace(/^W\//, '').replace(/^"|"$/g, '');
  return /^[\x21-\x7e]{1,64}$/.test(v) ? v : 'with an unreadable version';
}
/** A socket must stay open this long before the reconnect backoff starts over. */
export const STABLE_OPEN_MS = 30 * 1000;
/** Largest websocket frame accepted (a pong is a few dozen bytes). */
export const MAX_FRAME_BYTES = 64 * 1024;
/** Largest manifest or value reply read; a bigger one is refused unread. */
export const MAX_REPLY_BYTES = 1024 * 1024;
const MAX_HEALTH_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 30 * 1000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The device credential goes only over TLS: wsUrl must be wss://. ws:// is
 * accepted only for a local cloud, when the server itself is http on a
 * loopback host and so is the websocket (the rule apra-fleet join applies to
 * --server). Returns the refusal text, or null when the URL may be used.
 */
export function wsUrlRefusal(wsUrl: string, server: string): string | null {
  let ws: URL;
  let srv: URL;
  try { ws = new URL(wsUrl); srv = new URL(server); } catch { return 'the websocket URL from the cloud /health is not a valid URL'; }
  if (ws.protocol === 'wss:') return null;
  if (ws.protocol === 'ws:' && srv.protocol === 'http:' && LOOPBACK_HOSTS.has(srv.hostname) && LOOPBACK_HOSTS.has(ws.hostname)) return null;
  return `the cloud /health gave a websocket URL that is not wss:// (${ws.protocol}//${ws.host}); the device credential is sent only over wss:// (ws:// only for a cloud on localhost over http)`;
}

/** How a socket attempt ended. */
export type SocketEnd =
  | { kind: 'closed' }
  | { kind: 'dns' }
  | { kind: 'network' }
  | { kind: 'http'; status: number };

export interface SocketHandlers {
  onOpen(): void;
  onMessage(text: string): void;
  /** Called once per socket, whatever ended it. */
  onEnd(end: SocketEnd): void;
}

export interface SocketHandle {
  send(text: string): void;
  close(): void;
}

export interface CloudSecretSyncDeps {
  fetch: typeof fetch;
  openSocket(url: string, headers: Record<string, string>, handlers: SocketHandlers): SocketHandle;
  readCredentials(): DeviceCredentials | null;
  store: CloudSecretStore;
  log(msg: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  /** 0..1, for backoff jitter and the change-detection waits (default Math.random). */
  random?(): number;
  /** Backoff base and cap (default RECONNECT_BASE_MS, RECONNECT_MAX_MS). */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Default STABLE_OPEN_MS. */
  stableOpenMs?: number;
  /** Default PING_INTERVAL_MS (tests only). */
  pingIntervalMs?: number;
  now?(): number;
  /**
   * The device -> cloud upload (cloud-device-upload.ts), run after each
   * successful manifest pull. Absent: nothing is uploaded.
   */
  upload?(ctx: DeviceUploadContext): Promise<UploadOutcome>;
}

export interface CloudSecretSyncHandle {
  stop(): void;
  /** Pulls the manifest now (tests); resolves when the pull and its value fetches are done. */
  pull(): Promise<void>;
  /** Resolves when the pull made at start (and its upload pass) is done. */
  firstPull: Promise<void>;
  /** A changeSeq the device read elsewhere (the HTTP heartbeat reply). */
  announce(changeSeq: unknown, source: 'heartbeat' | 'pong'): void;
}

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_NODATA']);

/** The real socket: the `ws` client, normalized to SocketHandlers. */
export function realOpenSocket(url: string, headers: Record<string, string>, h: SocketHandlers): SocketHandle {
  let ended = false;
  const end = (e: SocketEnd) => { if (!ended) { ended = true; h.onEnd(e); } };
  const ws = new WebSocket(url, { headers, handshakeTimeout: REQUEST_TIMEOUT_MS, maxPayload: MAX_FRAME_BYTES, followRedirects: false });
  ws.on('open', () => h.onOpen());
  ws.on('message', (data) => h.onMessage(data.toString()));
  ws.on('unexpected-response', (req, res) => {
    const status = res.statusCode ?? 0;
    res.resume();
    req.destroy();
    end({ kind: 'http', status });
  });
  ws.on('error', (err: NodeJS.ErrnoException) => end(DNS_CODES.has(err?.code ?? '') ? { kind: 'dns' } : { kind: 'network' }));
  ws.on('close', () => end({ kind: 'closed' }));
  return {
    send: (text) => { if (ws.readyState === WebSocket.OPEN) ws.send(text); },
    close: () => { ended = true; try { ws.terminate(); } catch { /* already closed */ } },
  };
}

function isEntry(e: unknown): e is CloudSecretEntry {
  if (!e || typeof e !== 'object') return false;
  const x = e as Record<string, unknown>;
  return typeof x.id === 'string' && x.id.length > 0
    && typeof x.name === 'string'
    && typeof x.kind === 'string'
    && typeof x.valueVersion === 'number'
    && (x.expiresAt === null || typeof x.expiresAt === 'number')
    && typeof x.updatedAt === 'number';
}

/** Starts the sync. Never throws; see the module comment for the contract. */
export function startCloudSecretSync(deps: CloudSecretSyncDeps): CloudSecretSyncHandle {
  const store = deps.store;
  setActiveCloudSecretStore(store);
  const random = deps.random ?? Math.random;

  let stopped = false;
  let wsUrl: string | null = null;
  let socket: SocketHandle | null = null;
  let retryTimer: unknown = null;
  let pingTimer: unknown = null;
  /** The credential the current socket was opened with. */
  let socketCredential: string | null = null;
  let attempt = 0;
  let openedAt: number | null = null;
  let refusedUrlLogged: string | null = null;
  const now = () => (deps.now ? deps.now() : Date.now());
  let wrongUrlRun = 0;
  let refusedCredential: string | null = null;
  let etag: string | null = null;
  let connectedLogged = false;
  let failingLogged = false;
  /** Set at start and by each changeSeq-triggered or periodic pull; handed to the upload once. */
  let membersStale = true;
  const policyWarned = new Set<string>();
  const scopeWarned = new Set<string>();

  const creds = () => deps.readCredentials();
  const base = (c: DeviceCredentials) => `${c.server.replace(/\/+$/, '')}/v1/ws/${encodeURIComponent(c.workspaceId)}/device/secrets`;
  const auth = (c: DeviceCredentials) => ({ Authorization: `Bearer ${c.credential}`, Accept: 'application/json' });

  function failOnce(msg: string): void {
    if (!failingLogged) deps.log(`cloud secret sync: ${msg}; retrying with backoff`);
    failingLogged = true;
  }

  function schedule(ms: number): void {
    if (stopped) return;
    if (retryTimer !== null) deps.clearTimeout(retryTimer);
    retryTimer = deps.setTimeout(() => { retryTimer = null; void connect(); }, ms);
  }

  function backoffMs(): number {
    const exp = Math.min(deps.reconnectMaxMs ?? RECONNECT_MAX_MS, (deps.reconnectBaseMs ?? RECONNECT_BASE_MS) * 2 ** Math.min(attempt, 16));
    attempt++;
    return Math.round(exp / 2 + (exp / 2) * random());
  }

  function stopPing(): void {
    if (pingTimer !== null) { deps.clearInterval(pingTimer); pingTimer = null; }
  }

  /**
   * The socket is bound to the credential that opened it: when the stored
   * credential changed (a new join or a renew), reconnect with the new one at
   * once; the new socket pings at open. True when it swapped.
   */
  function swapIfCredentialChanged(): boolean {
    if (stopped || socket === null) return false;
    const c = creds();
    if (!c || c.credential === socketCredential || c.credential === refusedCredential) return false;
    deps.log('cloud secret sync: the device credential changed; reconnecting with the new one');
    stopPing();
    socket.close();
    socket = null;
    socketCredential = null;
    openedAt = null;
    attempt = 0;
    schedule(0);
    return true;
  }

  /** The credential the held manifest and values were pulled with. */
  let heldFor: string | null = null;

  /**
   * Values pulled with another credential (a re-join, possibly to another
   * device or workspace) are dropped before the pull with the new one, and
   * the handled changeSeq with them, so nothing from before resolves while
   * the new pull runs and the new device's marker is compared from scratch.
   */
  function forgetIfCredentialChanged(c: DeviceCredentials): void {
    if (heldFor !== null && heldFor !== c.credential) {
      deps.log('cloud secret sync: the device credential changed; cloud secrets pulled with the old one were dropped and are pulled again');
      tracker.reset();
      etag = null;
      store.clear();
    }
    heldFor = c.credential;
  }

  function refused(c: DeviceCredentials, status: number): void {
    stopPing();
    refusedCredential = c.credential;
    etag = null;
    tracker.reset();
    store.clear();
    deps.log(`cloud secret sync stopped: the device credential was refused (${status}); cloud secrets are not available until apra-fleet join stores a new credential`);
    socket?.close();
    socket = null;
    schedule(REFUSED_RECHECK_MS);
  }

  async function readWsUrl(c: DeviceCredentials): Promise<string | null> {
    try {
      const res = await deps.fetch(`${c.server.replace(/\/+$/, '')}/health`, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) { await res.body?.cancel().catch(() => {}); return null; }
      const body = await readJsonCapped(res, MAX_HEALTH_BYTES) as { wsUrl?: unknown } | null;
      const url = body?.wsUrl;
      return typeof url === 'string' && /^wss?:\/\//.test(url) ? url : null;
    } catch {
      return null;
    }
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const c = creds();
    if (!c) { schedule(REFUSED_RECHECK_MS); return; }
    if (c.credential === refusedCredential) { schedule(REFUSED_RECHECK_MS); return; }
    if (refusedCredential !== null) {
      // A new credential after a refusal: pull at once, as at start.
      refusedCredential = null; attempt = 0; wsUrl = null;
      void tracker.pullNow('start');
    }
    if (wsUrl === null) {
      wsUrl = await readWsUrl(c);
      if (stopped) return;
      if (wsUrl === null) { failOnce('the cloud /health gave no websocket URL'); schedule(backoffMs()); return; }
    }
    const url = wsUrl;
    const why = wsUrlRefusal(url, c.server);
    if (why) {
      // Loud, once per URL; the credential is never sent. /health is read again after the backoff.
      if (refusedUrlLogged !== url) deps.log(`cloud secret sync refused to connect: ${why}`);
      refusedUrlLogged = url;
      wsUrl = null;
      schedule(backoffMs());
      return;
    }
    let lastPingAt = -Infinity;
    const ping = () => {
      // At most one ping per MIN_PING_GAP_MS on a socket: the cloud answers no
      // faster and closes a socket that keeps sending unanswered pings.
      if (now() - lastPingAt < MIN_PING_GAP_MS) return;
      lastPingAt = now();
      mine.send(JSON.stringify({ type: 'ping' }));
    };
    const mine = deps.openSocket(url, { Authorization: `Bearer ${c.credential}` }, {
      onOpen: () => {
        if (socket !== mine || stopped) return;
        // The backoff starts over only after the socket stays open (onEnd), so a
        // gateway that accepts and then closes at once still backs off.
        openedAt = now();
        wrongUrlRun = 0;
        failingLogged = false;
        if (!connectedLogged) deps.log('cloud secret sync connected');
        connectedLogged = true;
        stopPing();
        // Ping once at every (re)connect; the pong carries changeSeq. No pull
        // here: a reconnect is not a change, so a cloud-wide reconnect does
        // not make every device pull at once.
        ping();
        pingTimer = deps.setInterval(() => {
          // A new credential: reconnect, and pull now with it (the pull drops what the old one pulled).
          if (swapIfCredentialChanged()) { void tracker.pullNow('start'); return; }
          if (socket === mine) ping();
        }, deps.pingIntervalMs ?? PING_INTERVAL_MS);
      },
      onMessage: (text) => {
        if (socket !== mine || stopped) return;
        let frame: unknown;
        try { frame = JSON.parse(text); } catch { return; }
        // Only a pong is read; every other frame (including the old changed
        // frame, which the cloud no longer sends) is ignored.
        if (frame && typeof frame === 'object' && (frame as { type?: unknown }).type === 'pong') {
          announce((frame as { changeSeq?: unknown }).changeSeq, 'pong');
        }
      },
      onEnd: (end) => {
        if (socket !== mine) return;
        socket = null;
        socketCredential = null;
        stopPing();
        if (openedAt !== null && now() - openedAt >= (deps.stableOpenMs ?? STABLE_OPEN_MS)) attempt = 0;
        openedAt = null;
        if (stopped) return;
        connectedLogged = false;
        if (end.kind === 'http' && (end.status === 401 || end.status === 403)) { refused(c, end.status); return; }
        if (end.kind === 'dns' || (end.kind === 'http' && end.status >= 400 && end.status < 500)) {
          wrongUrlRun++;
          if (wrongUrlRun >= HEALTH_REREAD_AFTER) { wrongUrlRun = 0; wsUrl = null; }
        }
        failOnce(end.kind === 'http' ? `websocket upgrade refused (HTTP ${end.status})` : end.kind === 'closed' ? 'websocket closed' : `websocket ${end.kind} failure`);
        schedule(backoffMs());
      },
    });
    socket = mine;
    socketCredential = c.credential;
  }

  function announce(v: unknown, source: 'heartbeat' | 'pong'): void {
    if (stopped) return;
    const seq = readChangeSeq(v);
    if (seq === null) return;
    // An announcement read with a new credential (the heartbeat re-reads the
    // file): its marker belongs to another device, so pull now whatever it says.
    const c = creds();
    if (c && heldFor !== null && c.credential !== heldFor && c.credential !== refusedCredential) { void tracker.pullNow('start'); return; }
    tracker.announce(seq, source);
  }

  /** ok: the value is in memory, or definitively refused (dropped). retry: try again at the next pull. */
  async function fetchValue(c: DeviceCredentials, entry: CloudSecretEntry): Promise<'ok' | 'retry' | 'throttled' | 'refused'> {
    const name = logSafe(entry.name);
    let res: Response;
    try {
      res = await deps.fetch(`${base(c)}/${encodeURIComponent(entry.id)}/value`, {
        method: 'POST',
        headers: auth(c),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      deps.log(`cloud secret ${name}: value fetch failed (network); retried at the next pull`);
      return 'retry';
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      const why = await readCloudError(res);
      // 403 not_linked/expired and 404 are about this secret; any other 401/403 is the credential.
      if (res.status !== 404 && why.code !== 'not_linked' && why.code !== 'expired') { refused(c, res.status); return 'refused'; }
      store.dropValue(entry.id);
      deps.log(`cloud secret ${name}: value refused (${typeof why.code === 'string' && why.code ? logSafe(why.code) : `HTTP ${res.status}`})`);
      return 'ok';
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return 'throttled';
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      deps.log(`cloud secret ${name}: value fetch failed (HTTP ${res.status}); retried at the next pull`);
      return 'retry';
    }
    const body = await readJsonCapped(res, MAX_REPLY_BYTES) as { kind?: unknown; value?: unknown; valueVersion?: unknown } | null;
    if (!body || body.kind !== 'static' || typeof body.value !== 'string') {
      // Definitive: asking again gets the same reply, so the pull counts as
      // applied and the value is tried again only at the next pull (a changeSeq
      // move or the periodic pull), not at every heartbeat.
      store.dropValue(entry.id);
      deps.log(`cloud secret ${name}: the value reply was not a static value (or was too large); skipped until the next pull`);
      return 'ok';
    }
    store.setValue(entry.id, typeof body.valueVersion === 'number' ? body.valueVersion : entry.valueVersion, body.value);
    return 'ok';
  }

  /** What the cloud side gives each listed secret now: policy and member scope (local limits not included). */
  function cloudView(): Map<string, CloudView> {
    const out = new Map<string, CloudView>();
    for (const e of store.manifestEntries()) {
      const side = cloudSidePolicy(store, e);
      out.set(e.id, { name: e.name, policy: side.policy, members: membersText(side.members) });
    }
    return out;
  }

  /** One line per added, removed or changed secret (names, ids and policies only), capped. */
  function logChanges(before: Map<string, CloudView>, after: Map<string, CloudView>): void {
    const lines: string[] = [];
    for (const [id, a] of after) {
      const b = before.get(id);
      if (!b) { lines.push(`cloud secret ${logSafe(a.name)} (${logSafe(id)}) added: policy ${a.policy}, members ${a.members}`); continue; }
      const parts: string[] = [];
      if (b.policy !== a.policy) parts.push(`policy changed from ${b.policy} to ${a.policy}`);
      if (b.members !== a.members) parts.push(`members changed from ${b.members} to ${a.members}`);
      if (parts.length) lines.push(`cloud secret ${logSafe(a.name)} (${logSafe(id)}): ${parts.join(', ')}`);
    }
    for (const [id, b] of before) if (!after.has(id)) lines.push(`cloud secret ${logSafe(b.name)} (${logSafe(id)}) removed`);
    for (const l of lines.slice(0, MAX_CHANGE_LINES)) deps.log(l);
    if (lines.length > MAX_CHANGE_LINES) deps.log(`cloud secret sync: ${lines.length - MAX_CHANGE_LINES} more secret changes not listed`);
  }

  /**
   * Manifest pull plus value fetches. applied (with the manifest's changeSeq)
   * when the manifest is current (200 or 304) and every value it needed is
   * in memory or definitively refused.
   */
  async function pullManifest(c: DeviceCredentials, report = false): Promise<PullResult> {
    let res: Response;
    try {
      res = await deps.fetch(base(c), {
        headers: { ...auth(c), ...(etag ? { 'If-None-Match': etag } : {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      failOnce('manifest pull failed (network)');
      return { kind: 'failed' };
    }
    const headerSeq = readChangeSeq(res.headers?.get?.('x-change-seq') ?? undefined);
    let seq: number | null = headerSeq;
    let toFetch: CloudSecretEntry[];
    if (res.status === 304) {
      if (report) deps.log('cloud secret sync: manifest unchanged (304)');
      toFetch = store.missingValues();
    } else if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      refused(c, res.status);
      return { kind: 'failed' };
    } else if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return { kind: 'throttled' };
    } else if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      failOnce(`manifest pull failed (HTTP ${res.status})`);
      return { kind: 'failed' };
    } else {
      const body = await readJsonCapped(res, MAX_REPLY_BYTES) as { changeSeq?: unknown; manifestVersion?: unknown; secrets?: unknown } | null;
      if (!body || !Array.isArray(body.secrets)) { failOnce('manifest reply was not understood'); return { kind: 'failed' }; }
      seq = readChangeSeq(body.changeSeq) ?? headerSeq;
      const entries = body.secrets.filter(isEntry);
      for (const e of entries) {
        // Logged once per secret; the unknown value itself is not printed.
        if (manifestPolicyUnknown(e) && !policyWarned.has(e.id)) {
          policyWarned.add(e.id);
          deps.log(`cloud secret ${logSafe(e.name)}: the cloud sent ${e.networkPolicy === undefined ? 'no network policy' : 'a network policy this device does not know'}; treated as deny`);
        }
        if (manifestScopeMalformed(e) && !scopeWarned.has(e.id)) {
          scopeWarned.add(e.id);
          deps.log(`cloud secret ${logSafe(e.name)}: the cloud sent ${e.deviceLinked === undefined && e.members === undefined ? 'no member scope' : 'a member scope this device cannot read'}; no member may use it`);
        }
      }
      const before = cloudView();
      toFetch = store.applyManifest(entries);
      const tag = res.headers?.get?.('etag');
      const newEtag = tag ?? (typeof body.manifestVersion === 'string' ? `"${body.manifestVersion}"` : null);
      if (newEtag !== etag) deps.log(`cloud secret sync: new manifest ${versionText(newEtag)} (${entries.length} secrets)`);
      etag = newEtag;
      logChanges(before, cloudView());
    }
    let complete = true;
    for (const entry of toFetch) {
      if (stopped || creds()?.credential === refusedCredential) return { kind: 'failed' };
      const r = await fetchValue(c, entry);
      if (r === 'refused') return { kind: 'failed' };
      // A 429 ends the pass: the next pull waits for the backoff (rule 7).
      if (r === 'throttled') return { kind: 'throttled' };
      if (r === 'retry') complete = false;
    }
    // A value still missing leaves the old changeSeq, so the next announcement pulls again.
    return complete ? { kind: 'applied', seq } : { kind: 'failed' };
  }

  let stateErrorLogged: string | null = null;

  async function pullOnce(reason: PullReason): Promise<PullResult> {
    if (stopped) return { kind: 'failed' };
    swapIfCredentialChanged();
    const c = creds();
    if (!c || c.credential === refusedCredential) return { kind: 'failed' };
    forgetIfCredentialChanged(c);
    // Anything a changeSeq or the periodic pull reports may include a member change.
    if (reason === 'change' || reason === 'follow-up' || reason === 'periodic') membersStale = true;
    // An unreadable upload state file blocks cloud values (fail closed); it is
    // read again here, so fixing it needs no restart.
    const stateError = store.retryUploadState();
    if (stateError) {
      if (stateErrorLogged !== stateError.message) deps.log(`cloud secret sync: ${stateError.message}`);
      stateErrorLogged = stateError.message;
    } else if (stateErrorLogged !== null) {
      stateErrorLogged = null;
      deps.log('cloud secret sync: the upload state file reads again; cloud secrets resolve');
    }
    let result: PullResult;
    try { result = await pullManifest(c, true); } catch { failOnce('manifest pull failed'); return { kind: 'failed' }; }
    // The upload runs inside the serialized pull, so it always sees a fresh
    // manifest, and only when the cloud answered: a lock or a failure ends
    // the pass and the next pull tries again.
    if (result.kind !== 'applied' || !deps.upload || stopped || creds()?.credential !== c.credential) return result;
    const stale = membersStale;
    membersStale = false;
    let outcome: UploadOutcome = 'done';
    let refreshThrottled = false;
    try {
      outcome = await deps.upload({
        creds: c,
        store,
        refreshManifest: async () => {
          if (stopped) return;
          if ((await pullManifest(c)).kind === 'throttled') refreshThrottled = true;
        },
        membersStale: stale,
        throttled: () => refreshThrottled,
      });
    } catch { /* the uploader never throws; a throw ends its pass only */ }
    return outcome === 'throttled' || refreshThrottled ? { ...result, throttled: true } : result;
  }

  const tracker = createChangeTracker({
    pull: (reason) => pullOnce(reason),
    log: deps.log,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
    random,
  });

  function stop(): void {
    stopped = true;
    if (retryTimer !== null) deps.clearTimeout(retryTimer);
    tracker.stop();
    stopPing();
    socket?.close();
    socket = null;
    store.clear();
    setActiveCloudSecretStore(null);
  }

  const firstPull = tracker.start();
  void connect();
  return { stop, pull: () => tracker.pullNow('manual'), announce, firstPull };
}

export interface MaybeStartDeps {
  enabled(): boolean;
  start(): CloudSecretSyncHandle;
  log(msg: string): void;
}

/**
 * The guard: starts the sync only when cloud device sync applies to this
 * device (joined AND cloud.deviceSync on). Returns null otherwise, having
 * opened nothing and sent nothing.
 */
export function maybeStartCloudSecretSync(deps: MaybeStartDeps): CloudSecretSyncHandle | null {
  if (!deps.enabled()) return null;
  try {
    return deps.start();
  } catch (err: any) {
    deps.log(`cloud secret sync did not start: ${err?.message ?? String(err)}`);
    return null;
  }
}

export const realCloudSecretSyncDeps = (log: (msg: string) => void): CloudSecretSyncDeps => ({
  upload: createDeviceUploader({
    fetch: (...a) => globalThis.fetch(...a),
    log,
    listLocalSecrets: () => localSecretsForCloudUpload(),
    deleteLocal: deleteLocalAfterCloudReceipt,
    listAgents: getAllAgents,
  }).run,
  fetch: (...a) => globalThis.fetch(...a),
  openSocket: realOpenSocket,
  readCredentials: readDeviceCredentials,
  store: new CloudSecretStore(),
  log,
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
});

/** Server startup: the guarded start with the real dependencies. */
export function startCloudSecretSyncIfEnabled(log: (msg: string) => void): CloudSecretSyncHandle | null {
  return maybeStartCloudSecretSync({
    enabled: () => cloudDeviceSyncEnabled(),
    start: () => startCloudSecretSync(realCloudSecretSyncDeps(log)),
    log,
  });
}
