// Transport: Azure Relay Hybrid Connections. The gateway machine dials OUT to the relay (no inbound
// port), and browsers reach https://<namespace>/<hybrid connection>/... . The hybrid connection has
// client authorization off, so anonymous senders reach the gateway: the gateway's front validates
// every request (see src/front.mjs and docs/security.md).
//
// The listener is implemented directly on `ws` from the public "Azure Relay Hybrid Connections
// protocol" guide. The npm packages hyco-https / hyco-ws are deliberately not used: they buffer
// responses and give no control over framing.
//
// Hardening kept from the live tests of this listener (do not remove without a live re-test):
//   * guardSocket() on EVERY socket we open: a reset of an underlying socket can only end that one
//     connection, never the process (the service resets the connection of a REJECTED sender socket
//     a while after answering 410, which once crashed the process);
//   * fragment framing by default for rendezvous responses (each chunk a non-FIN fragment);
//   * hybrid-connection path stripping (the service delivers "/<hyco>/..." targets);
//   * renewToken before the listener token expires, and a backoff reconnect of the control channel;
//   * the 60 s rules: a response head within firstResponseMs (else 500), never 502/504 from us;
//   * rendezvous delivery for large requests and large or streamed responses.
//
// Listener interface:
//   createAzureRelayListener({ url, tokenProvider, onRequest, onAccept, ... }) -> { start(), stop(), connected }
//   onRequest(req, res): req = { id, method, target, headers (lower-cased), body (Buffer) }
//                        res = RelayResponse: writeHead(status, headers), write(chunk), end(chunk?), fail(status, code), destroy()
//                        events: 'finish' (response complete), 'close' (sender went away / transport failed),
//                                'timeout' (no response head within firstResponseMs; a 500 was already sent)
//   onAccept(info)  : info = { id, path, query: URLSearchParams, headers }; returns (or resolves to)
//                     { accept(ws) }  -> the listener opens the data socket and calls accept(ws) once open
//                     { reject: { status, description } } -> the sender is refused
// Tokens are only ever held in memory and never logged. Rendezvous addresses are never logged either
// (they can embed a token).
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import WebSocket from 'ws';
import { CLIENT_SECRET_ENV } from '../client-secret.mjs';

export const BACKOFF_MS = [0, 1000, 2000, 5000, 10000, 30000];
const CONTROL_LIMIT = 64 * 1024; // responses on the control channel must be <= 64 kB in total
const HEADER_LIMIT = 32 * 1024; // header metadata limit
// Stripped by the relay in both directions; we never send them either.
const STRIP = new Set(['connection', 'content-length', 'host', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'keep-alive']);
const NO_BODY_STATUS = new Set([204, 205, 304]);

// ---------------------------------------------------------------- token providers

export function noneTokenProvider() {
  return { async getToken() { return null; } };
}

const AZ_COMMAND = 'az account get-access-token --resource https://relay.azure.net --output json';
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Optional AZURE_RELAY_TENANT: validated as a GUID (so nothing else can reach the shell) and appended
// as --tenant. Throws on anything that is not a GUID. AZURE_CONFIG_DIR is inherited by the child as is.
export function buildAzCommand(tenant) {
  if (tenant === undefined || tenant === null || tenant === '') return AZ_COMMAND;
  if (typeof tenant !== 'string' || !GUID_RE.test(tenant)) throw new Error('transport.tenant must be a GUID (tenant id)');
  return `${AZ_COMMAND} --tenant ${tenant}`;
}

// Runs the FIXED command string above (shell:true is needed because `az` is az.cmd on Windows;
// nothing is interpolated into the command). Resolves with stdout; rejects without including it.
function runAz(command = AZ_COMMAND) {
  return new Promise((resolve, reject) => {
    // The az helper gets the gateway's environment minus the OAuth client secret (google preset).
    const env = { ...process.env };
    delete env[CLIENT_SECRET_ENV];
    const child = spawn(command, { shell: true, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => reject(new Error(`could not run az: ${e.message}`)));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`az exited with ${code}: ${err.slice(0, 200).trim()}`))));
  });
}

// Accepts `expires_on` (epoch seconds, number or numeric string) or `expiresOn`
// ("YYYY-MM-DD HH:mm:ss.ffffff" in LOCAL time, older az versions).
export function parseAzOutput(text) {
  const j = JSON.parse(text);
  const token = j.accessToken;
  if (typeof token !== 'string' || !token) throw new Error('az output has no accessToken');
  let expiresAtMs;
  if (j.expires_on !== undefined && /^\d+$/.test(String(j.expires_on))) expiresAtMs = Number(j.expires_on) * 1000;
  else if (typeof j.expiresOn === 'string') {
    expiresAtMs = Date.parse(j.expiresOn.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'));
  }
  if (!Number.isFinite(expiresAtMs)) throw new Error('az output has no parseable expiry');
  return { token, expiresAtMs };
}

export function azCliTokenProvider({ run = runAz, refreshBeforeMs = 5 * 60_000, now = Date.now } = {}) {
  let cached = null;
  let inflight = null;
  return {
    async getToken({ force = false } = {}) {
      if (!force && cached && cached.expiresAtMs - now() > refreshBeforeMs) return cached;
      inflight ??= run().then(parseAzOutput).then((t) => (cached = t)).finally(() => { inflight = null; });
      return inflight;
    },
  };
}

export function createTokenProvider(mode, opts = {}) {
  if (mode === 'azcli') {
    const command = buildAzCommand(opts.tenant);
    return azCliTokenProvider({ ...opts, run: opts.run || (() => runAz(command)) });
  }
  if (mode === 'none') return noneTokenProvider();
  throw new Error(`unknown transport.tokenMode "${mode}" (use azcli, or none for tests against a fake relay)`);
}

// ---------------------------------------------------------------- response object

// Every WebSocket we open rides on a TCP/TLS socket that the service may reset at any time.
// `ws` handles that while it owns the socket, but not in every phase (for example after a failed
// handshake). A permanent listener on the underlying socket means a reset can only ever end that
// one connection, never the process.
const ignoreSocketError = () => {};
export function guardSocket(sock) {
  const attach = (s) => { if (s && !s.listeners('error').includes(ignoreSocketError)) s.on('error', ignoreSocketError); };
  sock.on('upgrade', (res) => attach(res.socket));
  sock.on('open', () => attach(sock._socket));
  return sock;
}

const isEventStream = (h) => /text\/event-stream/i.test(h['content-type'] || '');

class RelayResponse extends EventEmitter {
  constructor({ ctx, req, rv, controlWs }) {
    super();
    this.ctx = ctx;
    this.req = req;
    this.rv = rv; // rendezvous socket (request delivered over it) or null
    this.controlWs = controlWs; // control socket the request arrived on, or null
    this.headSent = false;
    this.finished = false;
    this.dead = false;
    this.mode = null; // 'hold' | 'rv'
    this.buf = [];
    this.bufSize = 0;
    this.queue = []; // frames waiting for the rendezvous socket to open
    this.fragOpen = false;
    this.rvOpen = !!rv && rv.readyState === WebSocket.OPEN;
    if (rv) this._wireRv();
    this.firstTimer = setTimeout(() => {
      if (this.headSent || this.dead) return;
      this.emit('timeout');
      this.fail(500, 'app_timeout');
    }, ctx.firstResponseMs);
  }

  get headersSent() { return this.headSent; }

  writeHead(status, headers = {}) {
    if (this.headSent || this.dead) return;
    this.headSent = true;
    clearTimeout(this.firstTimer);
    let code = Number(status) || 500;
    const extra = {};
    // Listeners must not send 502/504 (those are the relay's own gateway errors).
    if (code === 502) { code = 503; extra['x-relay-error'] = 'upstream_502'; }
    if (code === 504) { code = 500; extra['x-relay-error'] = 'upstream_504'; }
    let out = {};
    for (const [k, v] of Object.entries(headers)) {
      const n = k.toLowerCase();
      if (STRIP.has(n) || v === undefined) continue;
      out[n] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    Object.assign(out, extra);
    if (JSON.stringify(out).length > HEADER_LIMIT) {
      out = { 'x-relay-error': 'headers_too_large' };
      code = 500;
    }
    this.status = code;
    this.headers = out;
    this.noBody = NO_BODY_STATUS.has(code) || this.req.method === 'HEAD';
    if (this.rv || isEventStream(out)) {
      this.mode = 'rv';
      this._ensureRv();
      this._rvSend('text', this._headMessage(!this.noBody));
    } else {
      this.mode = 'hold';
      this.holdTimer = setTimeout(() => this._toRendezvous(), this.ctx.holdMs);
    }
  }

  write(chunk) {
    if (this.dead || this.finished || !this.headSent || this.noBody) return true;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!b.length) return true;
    if (this.mode === 'hold') {
      this.buf.push(b);
      this.bufSize += b.length;
      if (this.bufSize > CONTROL_LIMIT - 16 * 1024) this._toRendezvous();
      return true;
    }
    this._sendChunk(b);
    const buffered = this.rv?.bufferedAmount ?? 0;
    if (buffered > 1024 * 1024) {
      const poll = setInterval(() => {
        if (this.dead || (this.rv?.bufferedAmount ?? 0) < 256 * 1024) { clearInterval(poll); this.emit('drain'); }
      }, 20);
      return false;
    }
    return true;
  }

  end(chunk) {
    if (chunk) this.write(chunk);
    if (this.dead || this.finished) return;
    if (!this.headSent) this.writeHead(200, {});
    this.finished = true;
    if (this.mode === 'hold') {
      clearTimeout(this.holdTimer);
      const body = Buffer.concat(this.buf);
      const cw = this.controlWs;
      if (cw && cw.readyState === WebSocket.OPEN) {
        cw.send(this._headMessage(body.length > 0));
        if (body.length) cw.send(body, { binary: true });
        return this._done();
      }
      // The control channel the request arrived on is gone: answer over a rendezvous socket instead.
      this.mode = 'rv';
      this.finished = false;
      this._ensureRv();
      this._rvSend('text', this._headMessage(body.length > 0));
      if (body.length) this._sendChunk(body);
      this.finished = true;
    }
    if (this.fragOpen) this._rvSend('frag-end');
    this._rvSend('close');
    this._done();
  }

  fail(status, code, message = code) {
    if (this.headSent) return this.destroy();
    this.writeHead(status, { 'content-type': 'application/json', 'x-relay-error': code });
    this.end(JSON.stringify({ error: message }));
  }

  // Abort what we can: nothing more will be sent.
  destroy() {
    if (this.dead) return;
    if (!this.headSent) return this.fail(500, 'aborted');
    if (this.mode === 'hold') return this.end();
    this.dead = true;
    this._cleanup();
    if (this.rv && this.rv.readyState <= WebSocket.OPEN) this.rv.close(1011, 'aborted');
    this.emit('close');
  }

  _done() {
    clearTimeout(this.firstTimer);
    clearTimeout(this.holdTimer);
    this.emit('finish');
  }

  _cleanup() {
    clearTimeout(this.firstTimer);
    clearTimeout(this.holdTimer);
  }

  _headMessage(body) {
    return JSON.stringify({
      response: {
        requestId: this.req.id,
        statusCode: this.status,
        statusDescription: http.STATUS_CODES[this.status] || 'Status',
        responseHeaders: this.headers,
        body: !!body,
      },
    });
  }

  _toRendezvous() {
    if (this.mode !== 'hold' || this.dead || this.finished) return;
    clearTimeout(this.holdTimer);
    this.mode = 'rv';
    this._ensureRv();
    this._rvSend('text', this._headMessage(!this.noBody));
    for (const b of this.buf) this._sendChunk(b);
    this.buf = [];
    this.bufSize = 0;
  }

  _sendChunk(b) {
    if (this.ctx.framing === 'fragments') {
      this.fragOpen = true;
      this._rvSend('frag', b);
    } else {
      this._rvSend('msg', b);
    }
  }

  _ensureRv() {
    if (this.rv) return;
    this.rv = new WebSocket(this.req.address, { perMessageDeflate: false, maxPayload: 1024 * 1024 });
    guardSocket(this.rv);
    this._wireRv();
  }

  _wireRv() {
    const rv = this.rv;
    rv.on('open', () => {
      this.rvOpen = true;
      for (const f of this.queue) this._rvWrite(f);
      this.queue = [];
    });
    rv.on('error', () => {});
    rv.on('message', () => {}); // nothing is expected from the service on a response rendezvous
    rv.on('close', () => {
      if (this.dead) return;
      if (!this.finished) {
        this.dead = true;
        this._cleanup();
        this.emit('close');
      }
    });
  }

  _rvSend(kind, data) {
    const f = { kind, data };
    if (this.rvOpen) this._rvWrite(f);
    else this.queue.push(f);
  }

  _rvWrite({ kind, data }) {
    const rv = this.rv;
    if (rv.readyState !== WebSocket.OPEN) return;
    if (kind === 'text') rv.send(data);
    else if (kind === 'msg') rv.send(data, { binary: true });
    else if (kind === 'frag') rv.send(data, { binary: true, fin: false });
    else if (kind === 'frag-end') { rv.send(Buffer.alloc(0), { binary: true, fin: true }); this.fragOpen = false; }
    else if (kind === 'close') rv.close(1000, 'done');
  }
}

// ---------------------------------------------------------------- listener

export function createAzureRelayListener({
  url, // wss://{ns}/$hc/{name}  (or a ws:// override)
  tokenProvider = noneTokenProvider(),
  tokenHeader = 'ServiceBusAuthorization',
  tokenPrefix = '',
  refreshBeforeMs = 5 * 60_000,
  framing = 'fragments', // 'fragments' (default, verified live) | 'messages'
  onRequest,
  onAccept,
  log = () => {},
  pingIntervalMs = 30_000,
  backoffMs = BACKOFF_MS,
  maxBodyBytes = 6 * 1024 * 1024, // largest request body message we will buffer (the front enforces its own 5 MB -> 413)
  holdMs = 250,
  firstResponseMs = 55_000,
}) {
  if (framing !== 'messages' && framing !== 'fragments') throw new Error('framing must be messages or fragments');
  const relayDialUrl = relayDialUrlFor(url);
  const ctx = { framing, holdMs, firstResponseMs };
  let stopped = false;
  let ws = null;
  let attempt = 0;
  let reconnectTimer = null;
  let renewTimer = null;
  let pingTimer = null;
  let connected = false;

  const header = (token) => (token ? { [tokenHeader]: tokenPrefix + token } : {});

  function scheduleRenew(t) {
    clearTimeout(renewTimer);
    if (!t?.expiresAtMs) return;
    const delay = Math.max(1000, t.expiresAtMs - Date.now() - refreshBeforeMs);
    renewTimer = setTimeout(renew, delay);
    renewTimer.unref?.();
  }

  async function renew() {
    if (stopped) return;
    try {
      const t = await tokenProvider.getToken({ force: true });
      if (t && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ renewToken: { token: tokenPrefix + t.token } }));
      scheduleRenew(t);
    } catch (e) {
      log(`token renewal failed: ${e.message}; retrying in 30 s`);
      renewTimer = setTimeout(renew, 30_000);
      renewTimer.unref?.();
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)];
    attempt++;
    log(`control channel down; reconnecting in ${delay} ms`);
    reconnectTimer = setTimeout(connect, delay);
  }

  async function connect() {
    if (stopped) return;
    let tok = null;
    try {
      tok = await tokenProvider.getToken();
    } catch (e) {
      log(`could not get a relay token: ${e.message}`);
      return scheduleReconnect();
    }
    if (stopped) return;
    const sep = url.includes('?') ? '&' : '?';
    const sock = new WebSocket(`${url}${sep}sb-hc-action=listen&sb-hc-id=${randomUUID()}`, {
      headers: header(tok?.token),
      perMessageDeflate: false,
      maxPayload: 256 * 1024,
    });
    guardSocket(sock);
    ws = sock;
    let openedAt = 0;
    let alive = true;
    let awaiting = null; // request waiting for its binary body frame on this control channel

    sock.on('open', () => {
      connected = true;
      openedAt = Date.now();
      log('control channel connected');
      scheduleRenew(tok);
      pingTimer = setInterval(() => {
        if (!alive) return sock.terminate();
        alive = false;
        sock.ping();
      }, pingIntervalMs);
      pingTimer.unref?.();
    });
    sock.on('pong', () => { alive = true; });
    sock.on('unexpected-response', (_q, res) => {
      // Having this listener means ws no longer cleans up for us: log the status, then tear the
      // connection down ourselves so it is never left open and unowned, and so 'close' fires
      // and the reconnect loop runs.
      log(`control channel refused: HTTP ${res.statusCode}`);
      res.socket?.on('error', ignoreSocketError);
      res.resume();
      sock.terminate();
    });
    sock.on('error', (e) => log(`control channel error: ${e.message}`));
    sock.on('message', (data, isBinary) => {
      if (isBinary) {
        if (awaiting) { const a = awaiting; awaiting = null; dispatch(a.request, data, sock, null); }
        return;
      }
      if (awaiting) { const a = awaiting; awaiting = null; dispatch(a.request, Buffer.alloc(0), sock, null); }
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.request) {
        const r = m.request;
        const addressOnly = r.address && !r.id && !r.method;
        if (addressOnly) fetchRendezvousRequest(r.address);
        else if (r.body) awaiting = { request: r };
        else dispatch(r, Buffer.alloc(0), sock, null);
      } else if (m.accept) {
        handleAccept(m.accept).catch((e) => log(`accept failed: ${e.message}`));
      }
    });
    sock.on('close', (code) => {
      connected = false;
      clearInterval(pingTimer);
      clearTimeout(renewTimer);
      if (code === 1008) log('control channel closed with 1008: the relay token was rejected');
      if (openedAt && Date.now() - openedAt > 5000) attempt = 0;
      if (ws === sock) ws = null;
      scheduleReconnect();
    });
  }

  function dispatch(r, body, controlWs, rv) {
    // A response may be sent over a rendezvous socket opened to r.address: only ever the relay's.
    const rvUrl = r.address === undefined ? undefined : relayDialUrl(r.address);
    if (rvUrl === null) {
      rv?.close(1008);
      return log('ignored a request whose rendezvous address is not on the relay');
    }
    const headers = {};
    for (const [k, v] of Object.entries(r.requestHeaders || {})) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    const req = { id: r.id, method: String(r.method || 'GET').toUpperCase(), target: r.requestTarget || '/', headers, body, address: rvUrl };
    const res = new RelayResponse({ ctx, req, rv, controlWs });
    Promise.resolve()
      .then(() => onRequest(req, res))
      .catch((e) => { log(`request handler error: ${e.message}`); res.fail(500, 'agent_error'); });
  }

  // Large request: the full request message (then the body) arrives on a rendezvous socket we open.
  function fetchRendezvousRequest(address) {
    const target = relayDialUrl(address);
    if (target === null) return log('ignored a request whose rendezvous address is not on the relay');
    const rv = new WebSocket(target, { perMessageDeflate: false, maxPayload: maxBodyBytes });
    guardSocket(rv);
    let request = null;
    let delivered = false;
    rv.on('error', () => {});
    rv.on('message', (data, isBinary) => {
      if (delivered) return;
      if (!request) {
        if (isBinary) return rv.close(1002);
        let m;
        try { m = JSON.parse(data.toString()); } catch { return rv.close(1002); }
        if (!m.request) return rv.close(1002);
        request = m.request;
        if (!request.body) { delivered = true; dispatch(request, Buffer.alloc(0), null, rv); }
      } else if (isBinary) {
        delivered = true;
        dispatch(request, data, null, rv);
      }
    });
  }

  async function handleAccept(a) {
    const target = relayDialUrl(a.address);
    if (target === null) return log('ignored a sender socket whose address is not on the relay');
    const parsed = new URL(target);
    const path = parsed.pathname.replace(/^\/\$hc\/[^/]+/, '') || '/';
    const query = new URLSearchParams(parsed.search);
    for (const k of [...query.keys()]) if (k.startsWith('sb-hc-')) query.delete(k);
    let decision;
    try {
      decision = await onAccept({ id: a.id, path, query, headers: a.connectHeaders || {} });
    } catch {
      decision = { reject: { status: 500, description: 'error' } };
    }
    const sep = target.includes('?') ? '&' : '?';
    if (decision?.accept) {
      const sock = new WebSocket(target, { perMessageDeflate: false });
      sock.on('error', () => {});
      guardSocket(sock);
      sock.once('open', () => decision.accept(sock));
    } else {
      const { status = 401, description = 'unauthorized' } = decision?.reject || {};
      // Connecting with these parameters is how a listener rejects; the service answers HTTP 410 on purpose.
      const sock = new WebSocket(`${target}${sep}sb-hc-statusCode=${status}&sb-hc-statusDescription=${encodeURIComponent(description)}`);
      sock.on('error', () => {});
      // Deliberately NO 'unexpected-response' listener: with one, ws leaves the 410 response's
      // connection open and unowned, and the service's later reset of it is an unhandled
      // 'error' that kills the process (seen live). Without one, ws aborts and destroys it.
      guardSocket(sock);
    }
  }

  return {
    start() { stopped = false; return connect(); },
    stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearTimeout(renewTimer);
      clearInterval(pingTimer);
      try { ws?.close(1000); } catch { /* ignore */ }
      setTimeout(() => { try { ws?.terminate(); } catch { /* ignore */ } }, 500).unref?.();
    },
    get connected() { return connected; },
  };
}

// ---------------------------------------------------------------- gateway transport

const HYCO_RE = /^[A-Za-z0-9._~-]+$/;

// One DNS label: an Azure Relay gateway node name such as g1-prod-xx-001-sb.
const RELAY_NODE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Returns a function that turns a rendezvous / accept address the relay hands out on the control
 * channel into the URL the gateway actually dials, or null when the address is not the relay's.
 * The gateway only ever dials back to the relay itself, so the URL is rebuilt rather than used as
 * given: scheme and host come from the configured listener URL, and only the path and query come
 * from the message. The one exception is an Azure Relay host, where the service may name another
 * gateway node in the relay's own servicebus domain: that node must be a single DNS label, and the
 * dialled host is that label plus the configured domain. Anything else is refused, so a control
 * message cannot make the gateway connect to an arbitrary address.
 * @param {string} listenUrl
 * @returns {(address: unknown) => string | null}
 */
export function relayDialUrlFor(listenUrl) {
  const base = new URL(listenUrl);
  const host = base.hostname.toLowerCase();
  const origin = `${base.protocol}//${base.host}`;
  // <namespace>.servicebus.windows.net, or a national cloud's servicebus domain: the part from
  // ".servicebus." on is the relay's own domain.
  const at = host.indexOf('.servicebus.');
  const relayDomain = at > 0 ? host.slice(at) : null;
  return (address) => {
    let u;
    try { u = new URL(String(address)); } catch { return null; }
    if (u.protocol !== base.protocol || u.username || u.password) return null;
    const rest = `${u.pathname}${u.search}`;
    const h = u.hostname.toLowerCase();
    if (h === host && u.port === base.port) return `${origin}${rest}`;
    if (relayDomain === null || u.port !== '' || !h.endsWith(relayDomain)) return null;
    const node = h.slice(0, h.length - relayDomain.length);
    if (!RELAY_NODE_RE.test(node)) return null;
    return `${base.protocol}//${encodeURIComponent(node)}${relayDomain}${rest}`;
  };
}

/** True when the relay handed out an address the gateway will dial (see relayDialUrlFor). */
export function relayAddressCheck(listenUrl) {
  const dial = relayDialUrlFor(listenUrl);
  return (address) => dial(address) !== null;
}

/** The listener URL for a namespace host and hybrid connection name. */
export function relayListenUrl(namespace, hybridConnection) {
  return `wss://${namespace}/$hc/${encodeURIComponent(hybridConnection)}`;
}

/**
 * The real relay delivers HTTP targets that still carry the hybrid connection name ("/<hyco>/...")
 * and socket paths as "/$hc/<hyco>/..."; the front must see the path relative to the published
 * prefix. Exported for tests.
 */
export function stripHybridConnection(pathname, hybridConnection) {
  const hycoPath = `/${hybridConnection}`;
  let p = pathname.startsWith('/$hc/') ? pathname.slice(4) : pathname;
  if (p === hycoPath || p.startsWith(`${hycoPath}/`)) p = p.slice(hycoPath.length) || '/';
  return p;
}

/**
 * Starts the gateway on Azure Relay.
 * @param {{
 *   front: { handle: Function },
 *   namespace?: string, hybridConnection: string, urlOverride?: string,
 *   tokenMode?: 'azcli' | 'none', tenant?: string, tokenPrefix?: string,
 *   framing?: 'fragments' | 'messages', log?: (m: string) => void,
 * }} o
 * @returns {{ start(): Promise<void>, stop(): void, readonly connected: boolean, url: string }}
 */
export function createAzureRelayTransport({
  front, namespace, hybridConnection, urlOverride, tokenMode = 'azcli', tenant, tokenPrefix = '', framing = 'fragments', log = () => {},
  listenerOptions = {},
}) {
  if (typeof hybridConnection !== 'string' || !HYCO_RE.test(hybridConnection) || hybridConnection === '.' || hybridConnection === '..') {
    throw new Error('transport.hybridConnection must consist of letters, digits and . _ ~ - (it becomes the published prefix)');
  }
  const url = urlOverride || (() => {
    if (typeof namespace !== 'string' || !/^[A-Za-z0-9.-]+$/.test(namespace)) throw new Error('transport.namespace must be the relay host, for example <name>.servicebus.windows.net');
    return relayListenUrl(namespace, hybridConnection);
  })();
  const tokenProvider = createTokenProvider(tokenMode, { tenant });
  let loggedShape = false;

  async function onRequest(req, res) {
    const raw = String(req.target || '/');
    let u;
    try { u = new URL(raw.startsWith('//') ? `http://x${raw}` : raw, 'http://x'); } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'bad_request' }));
    }
    if (!loggedShape) { loggedShape = true; log(`first request path as delivered by the relay: ${u.pathname}`); }
    const pathname = stripHybridConnection(u.pathname, hybridConnection);
    return front.handle({ method: req.method, headers: req.headers, body: req.body }, res, pathname + u.search);
  }

  // Sender WebSockets are not offered: a socket would reach the supervisor without a per-request
  // assertion. Every one is refused (the listener's reject path keeps the reset hardening).
  async function onAccept() {
    return { reject: { status: 404, description: 'not found' } };
  }

  const listener = createAzureRelayListener({
    url, framing, tokenProvider, tokenPrefix, onRequest, onAccept, log, ...listenerOptions,
  });
  return {
    url: urlOverride ? '(override)' : url,
    start: () => listener.start(),
    stop: () => listener.stop(),
    get connected() { return listener.connected; },
  };
}
