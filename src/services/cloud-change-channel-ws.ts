/**
 * The websocket change channel: the socket's whole lifecycle and its
 * ping/pong hint (cloud-change-channel.ts has the interface).
 *
 *  - The URL comes only from the cloud's authenticated channel advertisement
 *    (configure, from the heartbeat reply); never from /health. No offer: no
 *    socket. A new URL reconnects; the same one changes nothing.
 *  - websocket {wsUrl} (wss:// only; ws:// only for a cloud on loopback over
 *    http, see wsUrlRefusal), Authorization: Bearer <device credential> on the
 *    upgrade. Frames are size-capped; redirects are refused.
 *  - {"type":"ping"} once at every (re)connect and then every
 *    PING_INTERVAL_MS, never faster than MIN_PING_GAP_MS on one socket; the
 *    cloud answers {"type":"pong","changeSeq":N}, delivered as a hint with the
 *    markers beadsSeq and ordersSeq when it carries them; its pingIntervalSec,
 *    when there is one, is the period from then on (onPace). Every
 *    other frame is ignored (the cloud pushes nothing).
 *  - The socket is bound to the credential that opened it: when the stored
 *    credential changes, the channel reconnects with the new one (at each
 *    ping tick, and when the sync calls refresh()).
 */
import WebSocket from 'ws';
import type { DeviceCredentials } from './cloud-device.js';
import { MIN_PING_GAP_MS, PING_INTERVAL_MS } from './cloud-change-tracker.js';
import { deliverHint, type ChangeChannel, type ChannelGate, type ChannelHealth, type HintListener } from './cloud-change-channel.js';

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 60 * 1000;
/** After a refused credential (a 401 on connect, or a refusal the sync got elsewhere), the local credential file is re-checked this often. */
export const REFUSED_RECHECK_MS = 5 * 60 * 1000;
/** A socket must stay open this long before the reconnect backoff starts over. */
export const STABLE_OPEN_MS = 30 * 1000;
/** A signed command may be this large (cloud contract, "Device rules (commands)"). */
export const MAX_COMMAND_BYTES = 128 * 1024;
/** Largest websocket frame accepted: a command of the largest size, plus room for the envelope around it. */
export const MAX_FRAME_BYTES = MAX_COMMAND_BYTES + 8 * 1024;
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
  try { ws = new URL(wsUrl); srv = new URL(server); } catch { return 'the websocket URL the cloud offered is not a valid URL'; }
  if (ws.protocol === 'wss:') return null;
  if (ws.protocol === 'ws:' && srv.protocol === 'http:' && LOOPBACK_HOSTS.has(srv.hostname) && LOOPBACK_HOSTS.has(ws.hostname)) return null;
  return `the cloud offered a websocket URL that is not wss:// (${ws.protocol}//${ws.host}); the device credential is sent only over wss:// (ws:// only for a cloud on localhost over http)`;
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

export interface WsChannelDeps {
  gate: ChannelGate;
  openSocket(url: string, headers: Record<string, string>, handlers: SocketHandlers): SocketHandle;
  log(msg: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  random?(): number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  stableOpenMs?: number;
  /** Default PING_INTERVAL_MS (tests only). */
  pingIntervalMs?: number;
  now?(): number;
}

/** The websocket channel; hints are the pongs' changeSeq (and beadsSeq and ordersSeq, when the pong carries them). */
export function createWsChannel(deps: WsChannelDeps): ChangeChannel {
  const gate = deps.gate;
  const random = deps.random ?? Math.random;
  const now = () => (deps.now ? deps.now() : Date.now());
  let hint: HintListener | null = null;
  let pace: ((pingIntervalSec: unknown) => void) | null = null;
  let started = false;
  let stopped = false;
  let wsUrl: string | null = null;
  let socket: SocketHandle | null = null;
  let socketCredential: string | null = null;
  let retryTimer: unknown = null;
  let pingTimer: unknown = null;
  let pingEveryMs = deps.pingIntervalMs ?? PING_INTERVAL_MS;
  /** The open socket's ping tick, re-armed when the period changes. */
  let pingTick: (() => void) | null = null;
  /** A one-off wait to the first ping at a new period. */
  let pingKick: unknown = null;
  /** When the current socket last pinged. */
  let lastPingAt = -Infinity;
  let attempt = 0;
  let openedAt: number | null = null;
  let refusedUrlLogged: string | null = null;
  let connectedLogged = false;
  let failingLogged = false;
  /** Set while waiting for a new credential after a refusal. */
  let waitingForCredential = false;
  let lastHintAt: number | null = null;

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
    if (pingKick !== null) { deps.clearTimeout(pingKick); pingKick = null; }
    pingTick = null;
  }

  function dropSocket(): void {
    stopPing();
    socket?.close();
    socket = null;
    socketCredential = null;
    openedAt = null;
  }

  /** Reconnects when the stored credential is not the socket's (or closes when the socket's was refused). True when it swapped. */
  function recheck(): boolean {
    if (stopped || socket === null) return false;
    if (socketCredential !== null && gate.isRefused(socketCredential)) {
      dropSocket();
      waitingForCredential = true;
      schedule(REFUSED_RECHECK_MS);
      return false;
    }
    const c = gate.creds();
    if (!c || c.credential === socketCredential || gate.isRefused(c.credential)) return false;
    deps.log('cloud secret sync: the device credential changed; reconnecting with the new one');
    dropSocket();
    attempt = 0;
    schedule(0);
    return true;
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const c = gate.creds();
    if (!c || gate.isRefused(c.credential)) { waitingForCredential = waitingForCredential || !!c; schedule(REFUSED_RECHECK_MS); return; }
    if (waitingForCredential) {
      // A new credential after a refusal: the sync pulls with it at once.
      waitingForCredential = false; attempt = 0;
      gate.credentialChanged();
    }
    // Not offered (yet): no socket. configure() connects when an offer comes.
    if (wsUrl === null) return;
    const url = wsUrl;
    const why = wsUrlRefusal(url, c.server);
    if (why) {
      // Loud, once per URL; the credential is never sent. A new offer brings another URL.
      if (refusedUrlLogged !== url) deps.log(`cloud secret sync refused to connect: ${why}`);
      refusedUrlLogged = url;
      return;
    }
    lastPingAt = -Infinity;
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
        failingLogged = false;
        gate.accepted?.(c.credential);
        if (!connectedLogged) deps.log('cloud secret sync connected');
        connectedLogged = true;
        stopPing();
        // Ping once at every (re)connect; the pong carries changeSeq. No pull
        // here: a reconnect is not a change, so a cloud-wide reconnect does
        // not make every device pull at once.
        ping();
        pingTick = () => {
          // A new credential: reconnect, and the sync pulls with it now.
          if (recheck()) { gate.credentialChanged(); return; }
          if (socket === mine) ping();
        };
        pingTimer = deps.setInterval(pingTick, pingEveryMs);
      },
      onMessage: (text) => {
        if (socket !== mine || stopped) return;
        let frame: unknown;
        try { frame = JSON.parse(text); } catch { return; }
        // Only a pong is read; every other frame is ignored.
        if (frame && typeof frame === 'object' && (frame as { type?: unknown }).type === 'pong') {
          lastHintAt = now();
          const f = frame as { changeSeq?: unknown; beadsSeq?: unknown; ordersSeq?: unknown; pingIntervalSec?: unknown };
          if (hint) deliverHint(hint, f.changeSeq, f.beadsSeq, f.ordersSeq);
          // An older cloud's pong has no period: the one of the heartbeat reply stays.
          if (f.pingIntervalSec !== undefined) pace?.(f.pingIntervalSec);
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
        // Only a 401 is about the credential. A 403 comes from the gateway in
        // front of the cloud (e.g. an unmapped host): temporary, like any other failure.
        if (end.kind === 'http' && end.status === 401) {
          waitingForCredential = true;
          gate.refuse(c, end.status);
          schedule(REFUSED_RECHECK_MS);
          return;
        }
        failOnce(end.kind === 'http' ? `websocket upgrade refused (HTTP ${end.status})` : end.kind === 'closed' ? 'websocket closed' : `websocket ${end.kind} failure`);
        schedule(backoffMs());
      },
    });
    socket = mine;
    socketCredential = c.credential;
  }

  function health(): ChannelHealth {
    const state = stopped ? 'stopped' : !started || wsUrl === null ? 'idle' : waitingForCredential ? 'refused' : socket !== null && openedAt !== null ? 'connected' : 'connecting';
    return { name: 'ws', state, lastHintAt };
  }

  return {
    name: 'pong',
    kind: 'ws',
    start: () => { if (started || stopped) return; started = true; void connect(); },
    configure: (offer) => {
      const url = offer?.url ?? null;
      if (stopped || url === wsUrl) return;
      wsUrl = url;
      // A new or withdrawn offer: drop the old socket; connect to the new URL now.
      if (retryTimer !== null) { deps.clearTimeout(retryTimer); retryTimer = null; }
      dropSocket();
      attempt = 0;
      failingLogged = false;
      connectedLogged = false;
      if (started && url !== null) void connect();
    },
    stop: () => {
      stopped = true;
      if (retryTimer !== null) deps.clearTimeout(retryTimer);
      retryTimer = null;
      dropSocket();
    },
    onHint: (cb) => { hint = cb; },
    onPace: (cb) => { pace = cb; },
    refresh: () => { recheck(); },
    setPingIntervalMs: (ms) => {
      // In use while a websocket is offered (it pings from its next open on).
      const pinging = wsUrl !== null;
      if (ms === pingEveryMs) return pinging;
      pingEveryMs = ms;
      // On the same socket (no reconnect), timed from the last ping, so a
      // period that keeps changing can never push the next ping away for ever.
      if (pingTick !== null) {
        const tick = pingTick;
        if (pingTimer !== null) { deps.clearInterval(pingTimer); pingTimer = null; }
        if (pingKick !== null) deps.clearTimeout(pingKick);
        pingKick = deps.setTimeout(() => {
          pingKick = null;
          if (pingTick !== tick) return;
          tick();
          if (pingTick === tick) pingTimer = deps.setInterval(tick, pingEveryMs);
        }, Math.max(0, lastPingAt + ms - now()));
      }
      return pinging;
    },
    health,
  };
}
