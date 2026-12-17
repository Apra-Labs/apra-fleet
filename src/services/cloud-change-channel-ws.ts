/**
 * The websocket change channel: the socket, its URL rule and its limits.
 * See cloud-secret-sync.ts for the contract.
 */
import WebSocket from 'ws';

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 60 * 1000;
/** After a refused credential (401/403), the local credential file is re-checked this often. */
export const REFUSED_RECHECK_MS = 5 * 60 * 1000;
export const HEALTH_REREAD_AFTER = 3;
/** A socket must stay open this long before the reconnect backoff starts over. */
export const STABLE_OPEN_MS = 30 * 1000;
/** Largest websocket frame accepted (a pong is a few dozen bytes). */
export const MAX_FRAME_BYTES = 64 * 1024;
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
