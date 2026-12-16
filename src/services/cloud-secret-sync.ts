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
 *  - websocket {wsUrl}, Authorization: Bearer <device credential> on the
 *    upgrade; the workspace is the credential's ws claim. Frames
 *    {"type":"changed","scope":...} mean "pull again"; unknown frames are
 *    ignored. The device sends {"action":"heartbeat"} every KEEPALIVE_MS so
 *    the gateway does not close an idle socket.
 *  - GET {server}/v1/ws/{id}/device/secrets with If-None-Match -> 304, or 200
 *    {manifestVersion, secrets:[{id,name,kind,valueVersion,expiresAt,updatedAt}]}
 *    with an ETag. Pulled once per (re)connect and on each changed signal;
 *    never on a timer.
 *  - POST {server}/v1/ws/{id}/device/secrets/{sid}/value -> {kind, value,
 *    valueVersion, ...} for a static secret. 403/404 drops the value.
 *
 * Values stay in memory (cloud-secret-store.ts). Responses are never logged:
 * log lines carry a status code, a secret's name or nothing.
 *
 * Not built yet (seams):
 *  - Uploading local secrets to the cloud (device -> cloud migration) needs
 *    the receipt contract (fresh nonce + HMAC) before a local copy may be
 *    removed. It would start from credentialList() and post here.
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
  setActiveCloudSecretStore,
  type CloudSecretEntry,
} from './cloud-secret-store.js';

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 60 * 1000;
/** After a refused credential (401/403), the local credential file is re-checked this often. */
export const REFUSED_RECHECK_MS = 5 * 60 * 1000;
export const HEALTH_REREAD_AFTER = 3;
export const KEEPALIVE_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;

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
  const ws = new WebSocket(url, { headers, handshakeTimeout: REQUEST_TIMEOUT_MS });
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
  let wrongUrlRun = 0;
  let refusedCredential: string | null = null;
  let etag: string | null = null;
  let connectedLogged = false;
  let failingLogged = false;
  let pulling: Promise<void> | null = null;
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

  function refused(c: DeviceCredentials, status: number): void {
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
      const res = await deps.fetch(`${c.server.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) { await res.body?.cancel().catch(() => {}); return null; }
      const body = await res.json().catch(() => null) as { wsUrl?: unknown } | null;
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
    const mine = deps.openSocket(url, { Authorization: `Bearer ${c.credential}` }, {
      onOpen: () => {
        if (socket !== mine || stopped) return;
        attempt = 0;
        wrongUrlRun = 0;
        failingLogged = false;
        if (!connectedLogged) deps.log('cloud secret sync connected');
        connectedLogged = true;
        keepalive = deps.setInterval(() => mine.send(JSON.stringify({ action: 'heartbeat' })), KEEPALIVE_MS);
        void pull();
      },
      onMessage: (text) => {
        if (socket !== mine || stopped) return;
        let frame: unknown;
        try { frame = JSON.parse(text); } catch { return; }
        if (frame && typeof frame === 'object' && (frame as { type?: unknown }).type === 'changed') void pull();
      },
      onEnd: (end) => {
        if (socket !== mine) return;
        socket = null;
        if (keepalive !== null) { deps.clearInterval(keepalive); keepalive = null; }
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
    const body = await res.json().catch(() => null) as { kind?: unknown; value?: unknown; valueVersion?: unknown } | null;
    if (!body || body.kind !== 'static' || typeof body.value !== 'string') {
      deps.log(`cloud secret ${entry.name}: the value reply was not a static value; skipped`);
      return;
    }
    store.setValue(entry.id, typeof body.valueVersion === 'number' ? body.valueVersion : entry.valueVersion, body.value);
  }

  async function pullOnce(): Promise<void> {
    const c = creds();
    if (!c || c.credential === refusedCredential) return;
    let res: Response;
    try {
      res = await deps.fetch(base(c), {
        headers: { ...auth(c), ...(etag ? { 'If-None-Match': etag } : {}) },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      failOnce('manifest pull failed (network)');
      return;
    }
    let toFetch: CloudSecretEntry[];
    if (res.status === 304) {
      toFetch = store.missingValues();
    } else if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      refused(c, res.status);
      return;
    } else if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      failOnce(`manifest pull failed (HTTP ${res.status})`);
      return;
    } else {
      const body = await res.json().catch(() => null) as { manifestVersion?: unknown; secrets?: unknown } | null;
      if (!body || !Array.isArray(body.secrets)) { failOnce('manifest reply was not understood'); return; }
      toFetch = store.applyManifest(body.secrets.filter(isEntry));
      const tag = res.headers?.get?.('etag');
      etag = tag ?? (typeof body.manifestVersion === 'string' ? `"${body.manifestVersion}"` : null);
    }
    for (const entry of toFetch) {
      if (stopped || creds()?.credential === refusedCredential) return;
      await fetchValue(c, entry);
    }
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
    if (keepalive !== null) deps.clearInterval(keepalive);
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
