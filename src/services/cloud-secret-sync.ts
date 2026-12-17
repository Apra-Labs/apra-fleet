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
 *    are size-capped; authenticated requests refuse redirects. Frames
 *    {"type":"changed","scope":...} mean "pull again"; unknown frames are
 *    ignored (a scope other than "secrets" also marks the cached workspace
 *    member list stale for the upload). The device sends {"action":"heartbeat"} every KEEPALIVE_MS so
 *    the gateway does not close an idle socket.
 *  - GET {server}/v1/ws/{id}/device/secrets with If-None-Match -> 304, or 200
 *    {manifestVersion, secrets:[{id,name,kind,networkPolicy,deviceLinked,members,
 *    valueVersion,expiresAt,updatedAt}]}
 *    with an ETag. Pulled once per (re)connect and on each changed signal;
 *    never on a timer.
 *  - POST {server}/v1/ws/{id}/device/secrets/{sid}/value -> {kind, value,
 *    valueVersion, ...} for a static secret. 403/404 drops the value.
 *
 * Values stay in memory (cloud-secret-store.ts). Responses are never logged:
 * log lines carry a status code, a secret's name or nothing.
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
  manifestPolicy,
  manifestPolicyUnknown,
  manifestScopeMalformed,
  setActiveCloudSecretStore,
  type CloudSecretEntry,
} from './cloud-secret-store.js';
import { readJsonCapped } from './cloud-http.js';
import { createDeviceUploader, type DeviceUploadContext, type UploadOutcome } from './cloud-device-upload.js';
import { deleteLocalAfterCloudReceipt, intersectMembers, localSecretsForCloudUpload } from './credential-store.js';
import { getAllAgents } from './registry.js';

export { readJsonCapped };

export const RECONNECT_BASE_MS = 1000;
/** Most per-secret change lines logged for one manifest; the rest are counted. */
const MAX_CHANGE_LINES = 20;
/** A changed signal's scope is logged only when it looks like a scope name. */
const SCOPE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

interface CloudView { name: string; policy: 'allow' | 'confirm' | 'deny'; members: string }

function membersText(m: string[] | '*'): string {
  return m === '*' ? 'all' : m.length === 0 ? 'none' : m.join(', ');
}

/** A manifest version for a log line: printable characters only, at most 64. */
function versionText(etag: string | null): string {
  if (!etag) return 'without a version';
  const v = etag.replace(/^W\//, '').replace(/^"|"$/g, '');
  return /^[\x21-\x7e]{1,64}$/.test(v) ? v : 'with an unreadable version';
}
export const RECONNECT_MAX_MS = 60 * 1000;
/** After a refused credential (401/403), the local credential file is re-checked this often. */
export const REFUSED_RECHECK_MS = 5 * 60 * 1000;
export const HEALTH_REREAD_AFTER = 3;
export const KEEPALIVE_MS = 5 * 60 * 1000;
/** A socket must stay open this long before the reconnect backoff starts over. */
export const STABLE_OPEN_MS = 30 * 1000;
/** Largest websocket frame accepted (a changed signal is a few dozen bytes). */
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
  /** 0..1, for backoff jitter (default Math.random). */
  random?(): number;
  /** Backoff base and cap (default RECONNECT_BASE_MS, RECONNECT_MAX_MS). */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Default STABLE_OPEN_MS. */
  stableOpenMs?: number;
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
  let keepalive: unknown = null;
  let attempt = 0;
  let openedAt: number | null = null;
  let refusedUrlLogged: string | null = null;
  const now = () => (deps.now ? deps.now() : Date.now());
  let wrongUrlRun = 0;
  let refusedCredential: string | null = null;
  let etag: string | null = null;
  let connectedLogged = false;
  let failingLogged = false;
  let pulling: Promise<void> | null = null;
  /** Set on (re)connect and on a changed signal not limited to secrets; handed to the upload once. */
  let membersStale = true;
  const policyWarned = new Set<string>();
  const scopeWarned = new Set<string>();
  let pullAgain = false;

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

  function stopKeepalive(): void {
    if (keepalive !== null) { deps.clearInterval(keepalive); keepalive = null; }
  }

  function refused(c: DeviceCredentials, status: number): void {
    stopKeepalive();
    refusedCredential = c.credential;
    etag = null;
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
    if (refusedCredential !== null) { refusedCredential = null; attempt = 0; wsUrl = null; }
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
        membersStale = true;
        stopKeepalive();
        keepalive = deps.setInterval(() => mine.send(JSON.stringify({ action: 'heartbeat' })), KEEPALIVE_MS);
        void pull();
      },
      onMessage: (text) => {
        if (socket !== mine || stopped) return;
        let frame: unknown;
        try { frame = JSON.parse(text); } catch { return; }
        if (frame && typeof frame === 'object' && (frame as { type?: unknown }).type === 'changed') {
          const sc = (frame as { scope?: unknown }).scope;
          deps.log(`cloud secret sync: changed signal received (scope ${typeof sc === 'string' && SCOPE_RE.test(sc) ? sc : sc === undefined ? 'none' : 'other'})`);
          // Any scope but secrets may mean a member changed: the cached member list is read again.
          if ((frame as { scope?: unknown }).scope !== 'secrets') membersStale = true;
          void pull();
        }
      },
      onEnd: (end) => {
        if (socket !== mine) return;
        socket = null;
        stopKeepalive();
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
  }

  async function fetchValue(c: DeviceCredentials, entry: CloudSecretEntry): Promise<void> {
    let res: Response;
    try {
      res = await deps.fetch(`${base(c)}/${encodeURIComponent(entry.id)}/value`, {
        method: 'POST',
        headers: auth(c),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      deps.log(`cloud secret ${entry.name}: value fetch failed (network); retried at the next pull`);
      return;
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      const why = await readCloudError(res);
      // 403 not_linked/expired and 404 are about this secret; any other 401/403 is the credential.
      if (res.status !== 404 && why.code !== 'not_linked' && why.code !== 'expired') { refused(c, res.status); return; }
      store.dropValue(entry.id);
      deps.log(`cloud secret ${entry.name}: value refused (${why.code ?? res.status})`);
      return;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      deps.log(`cloud secret ${entry.name}: value fetch failed (HTTP ${res.status}); retried at the next pull`);
      return;
    }
    const body = await readJsonCapped(res, MAX_REPLY_BYTES) as { kind?: unknown; value?: unknown; valueVersion?: unknown } | null;
    if (!body || body.kind !== 'static' || typeof body.value !== 'string') {
      deps.log(`cloud secret ${entry.name}: the value reply was not a static value (or was too large); skipped`);
      return;
    }
    store.setValue(entry.id, typeof body.valueVersion === 'number' ? body.valueVersion : entry.valueVersion, body.value);
  }

  /** Manifest pull plus value fetches. True when the manifest is current (200 or 304). */
  /** What the cloud side gives each listed secret now: policy and member scope (local limits not included). */
  function cloudView(): Map<string, CloudView> {
    const out = new Map<string, CloudView>();
    for (const e of store.manifestEntries()) {
      const up = store.uploadedPolicy(e.id);
      const m = manifestPolicy(e);
      const u = up?.networkPolicy;
      const eff = m === 'deny' || u === 'deny' ? 'deny' : m === 'confirm' || u === 'confirm' ? 'confirm' : 'allow';
      out.set(e.id, { name: e.name, policy: eff, members: membersText(intersectMembers(store.manifestScope(e), up?.members ?? '*')) });
    }
    return out;
  }

  /** One line per added, removed or changed secret (names, ids and policies only), capped. */
  function logChanges(before: Map<string, CloudView>, after: Map<string, CloudView>): void {
    const lines: string[] = [];
    for (const [id, a] of after) {
      const b = before.get(id);
      if (!b) { lines.push(`cloud secret ${a.name} (${id}) added: policy ${a.policy}, members ${a.members}`); continue; }
      const parts: string[] = [];
      if (b.policy !== a.policy) parts.push(`policy changed from ${b.policy} to ${a.policy}`);
      if (b.members !== a.members) parts.push(`members changed from ${b.members} to ${a.members}`);
      if (parts.length) lines.push(`cloud secret ${a.name} (${id}): ${parts.join(', ')}`);
    }
    for (const [id, b] of before) if (!after.has(id)) lines.push(`cloud secret ${b.name} (${id}) removed`);
    for (const l of lines.slice(0, MAX_CHANGE_LINES)) deps.log(l);
    if (lines.length > MAX_CHANGE_LINES) deps.log(`cloud secret sync: ${lines.length - MAX_CHANGE_LINES} more secret changes not listed`);
  }

  async function pullManifest(c: DeviceCredentials, report = false): Promise<boolean> {
    let res: Response;
    try {
      res = await deps.fetch(base(c), {
        headers: { ...auth(c), ...(etag ? { 'If-None-Match': etag } : {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      failOnce('manifest pull failed (network)');
      return false;
    }
    let toFetch: CloudSecretEntry[];
    if (res.status === 304) {
      if (report) deps.log('cloud secret sync: manifest unchanged (304)');
      toFetch = store.missingValues();
    } else if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      refused(c, res.status);
      return false;
    } else if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      failOnce(`manifest pull failed (HTTP ${res.status})`);
      return false;
    } else {
      const body = await readJsonCapped(res, MAX_REPLY_BYTES) as { manifestVersion?: unknown; secrets?: unknown } | null;
      if (!body || !Array.isArray(body.secrets)) { failOnce('manifest reply was not understood'); return false; }
      const entries = body.secrets.filter(isEntry);
      for (const e of entries) {
        // Logged once per secret; the unknown value itself is not printed.
        if (manifestPolicyUnknown(e) && !policyWarned.has(e.id)) { policyWarned.add(e.id); deps.log(`cloud secret ${e.name}: the cloud sent a network policy this device does not know; treated as deny`); }
        if (manifestScopeMalformed(e) && !scopeWarned.has(e.id)) { scopeWarned.add(e.id); deps.log(`cloud secret ${e.name}: the cloud sent a member scope this device cannot read; no member may use it`); }
      }
      const before = cloudView();
      toFetch = store.applyManifest(entries);
      const tag = res.headers?.get?.('etag');
      const newEtag = tag ?? (typeof body.manifestVersion === 'string' ? `"${body.manifestVersion}"` : null);
      if (newEtag !== etag) deps.log(`cloud secret sync: new manifest ${versionText(newEtag)} (${entries.length} secrets)`);
      etag = newEtag;
      logChanges(before, cloudView());
    }
    for (const entry of toFetch) {
      if (stopped || creds()?.credential === refusedCredential) return false;
      await fetchValue(c, entry);
    }
    return true;
  }

  let stateErrorLogged: string | null = null;

  async function pullOnce(): Promise<void> {
    const c = creds();
    if (!c || c.credential === refusedCredential) return;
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
    const current = await pullManifest(c, true);
    // The upload runs inside the serialized pull, so it always sees a fresh
    // manifest, and only when the cloud answered: a lock or a failure ends
    // the pass and the next pull (signal or reconnect) tries again.
    if (!current || !deps.upload || stopped || creds()?.credential !== c.credential) return;
    const stale = membersStale;
    membersStale = false;
    await deps.upload({
      creds: c,
      store,
      refreshManifest: async () => { if (!stopped) await pullManifest(c); },
      membersStale: stale,
    });
  }

  /** One pull at a time; a signal during a pull runs one more pull after it. */
  function pull(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (pulling) { pullAgain = true; return pulling; }
    pulling = (async () => {
      try {
        do {
          pullAgain = false;
          try { await pullOnce(); } catch { failOnce('manifest pull failed'); }
        } while (pullAgain && !stopped);
      } finally {
        pulling = null;
      }
    })();
    return pulling;
  }

  function stop(): void {
    stopped = true;
    if (retryTimer !== null) deps.clearTimeout(retryTimer);
    stopKeepalive();
    socket?.close();
    socket = null;
    store.clear();
    setActiveCloudSecretStore(null);
  }

  void connect();
  return { stop, pull };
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
