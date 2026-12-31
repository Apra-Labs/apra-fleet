// Local FAKE of the SERVICE side of the Azure Relay Hybrid Connections protocol, for offline tests
// of the gateway's azure-relay transport (never contacts Azure).
//
// THIS IS AN APPROXIMATION built from Microsoft's public "Azure Relay Hybrid Connections protocol"
// guide, not from the real service. Behaviours that are ASSUMPTIONS (to be verified live):
//   A1  A request is announced as a TEXT frame {"request":{address,id,requestTarget,method,requestHeaders,body}}
//       on the control channel; requestTarget is "/path?query" WITHOUT the "/<hyco>" prefix.
//   A2  The request body follows as ONE binary message (inline when request JSON + body <= 64 kB);
//       otherwise the control message carries only {request:{address}} and the full request message
//       plus the body message are delivered on the rendezvous socket the listener opens.
//   A3  Responses arrive either on the control channel (text frame + one binary message) or on a
//       rendezvous socket at request.address; on a rendezvous the response ends when the socket
//       closes (1000). Each binary message OR each non-FIN fragment is flushed to the HTTP client at once.
//   A4  The service strips connection, content-length, host, te, trailer, transfer-encoding, upgrade
//       (and keep-alive) from request and response headers.
//   A5  60 s rules (configurable here): no response head within firstResponseTimeoutMs -> 504 to the
//       sender; more than idleTimeoutMs between frames after the head -> the sender connection is cut.
//   A6  A listener sending 502/504, or header metadata > 32 kB, is a violation (recorded in stats; the
//       sender gets 502). The real service's exact reaction is unknown.
//   A7  No connected listener -> HTTP 404 for HTTP senders (and for WebSocket senders).
//   A8  Sender WebSocket: the service sends {"accept":{address,id,connectHeaders}}; address contains the
//       sender's path suffix and query plus sb-hc-action=accept&sb-hc-id. Listener connecting to it accepts;
//       connecting with &sb-hc-statusCode=401&sb-hc-statusDescription=... rejects (listener gets 410, sender
//       gets that status).
//   A9  The HTTP gateway forwards Authorization and OPTIONS requests untouched (anonymous senders) and adds
//       NO CORS headers of its own.
//   A10 The control channel header ServiceBusAuthorization is checked only through the optional
//       validateToken callback; renewToken messages are recorded in stats.renewals.
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const STRIP = new Set(['connection', 'content-length', 'host', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'keep-alive']);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const stripHeaders = (h) => {
  const out = {};
  for (const [k, v] of Object.entries(h)) if (!STRIP.has(k.toLowerCase())) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  return out;
};

// ---- minimal WebSocket framing (rendezvous only: needs frame-level visibility for the fragment flush test)
function encodeFrame(opcode, payload, fin = true) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, len])
    : len < 65536 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 126, len >> 8, len & 255])
      : Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
  return Buffer.concat([head, payload]);
}

function makeParser(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = !!(buf[0] & 0x80);
      const op = buf[0] & 0xf;
      const masked = !!(buf[1] & 0x80);
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      let mask;
      if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4; }
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + len);
      onFrame({ fin, op, payload });
    }
  };
}

export async function startFakeRelay(opts = {}) {
  const o = {
    hyco: 'hc1', port: 0, inlineLimit: 64 * 1024, firstResponseTimeoutMs: 60_000, idleTimeoutMs: 60_000,
    acceptTimeoutMs: 20_000, validateToken: null, rejectResetAfterMs: 400, ...opts,
  };
  const stats = {
    listenerTokens: [], renewals: [], violations: [], timeouts: [], controlConnections: 0, noListener: 0,
    inlineRequests: 0, rendezvousRequests: 0, inlineResponses: 0, rendezvousResponses: 0,
    dataPings: 0, // WebSocket pings the listener sent on accepted sender sockets (not forwarded to the sender)
    rendezvousFrames: [], // { op, fin, len } for every frame received on response rendezvous sockets
  };
  let control = null;
  const pending = new Map(); // request id -> entry
  const accepts = new Map(); // sb-hc-id -> { req, socket, head, timer }
  const sockets = new Set();
  let controlBodyFor = null; // entry waiting for the binary body of an inline control response

  const controlWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const dataWss = new WebSocketServer({ noServer: true });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const m = /^\/([^/]+)(\/.*)?$/.exec(u.pathname);
    if (!m || m[1] !== o.hyco) { res.writeHead(404); return res.end('unknown hybrid connection'); }
    if (!control || control.readyState !== 1) {
      stats.noListener++;
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('no listener connected');
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const id = crypto.randomUUID();
    const address = `ws://127.0.0.1:${o.port}/$rv/${id}`;
    const requestObj = {
      address, id, requestTarget: (m[2] || '/') + u.search, method: req.method,
      requestHeaders: stripHeaders(req.headers), body: body.length > 0,
    };
    const entry = { id, res, started: false, done: false, delivery: null, rv: null, rvRequest: null, firstTimer: null, idleTimer: null, controlOnly: control };
    pending.set(id, entry);
    const msg = JSON.stringify({ request: requestObj });
    if (Buffer.byteLength(msg) + body.length <= o.inlineLimit) {
      entry.delivery = 'inline';
      stats.inlineRequests++;
      control.send(msg);
      if (body.length) control.send(body, { binary: true });
    } else {
      entry.delivery = 'rendezvous';
      stats.rendezvousRequests++;
      entry.rvRequest = { msg, body };
      control.send(JSON.stringify({ request: { address } }));
    }
    entry.firstTimer = setTimeout(() => {
      if (entry.started) return;
      stats.timeouts.push({ id, kind: 'first-response' });
      finishError(entry, 504, 'listener did not respond in time');
    }, o.firstResponseTimeoutMs);
    res.on('close', () => {
      if (entry.done) return;
      entry.done = true;
      clearTimers(entry);
      pending.delete(id);
      entry.rv?.socket.destroy();
    });
  });

  function clearTimers(e) { clearTimeout(e.firstTimer); clearTimeout(e.idleTimer); }

  function finishError(e, status, text) {
    if (e.done) return;
    clearTimers(e);
    if (!e.started && !e.res.headersSent) {
      e.res.writeHead(status, { 'content-type': 'text/plain' });
      e.res.end(text);
    } else e.res.destroy();
    e.done = true;
    pending.delete(e.id);
    e.rv?.socket.destroy();
  }

  function armIdle(e) {
    clearTimeout(e.idleTimer);
    e.idleTimer = setTimeout(() => {
      stats.violations.push({ id: e.id, kind: 'idle' });
      stats.timeouts.push({ id: e.id, kind: 'idle' });
      finishError(e, 504, 'idle');
    }, o.idleTimeoutMs);
  }

  // Returns false when the response was refused.
  function startResponse(e, r) {
    if (e.done || e.started) return false;
    const code = Number(r?.statusCode);
    if (code === 502 || code === 504) {
      stats.violations.push({ id: e.id, kind: `listener sent ${code}` });
      finishError(e, 502, 'listener sent a forbidden status');
      return false;
    }
    if (JSON.stringify(r.responseHeaders || {}).length > 32 * 1024) {
      stats.violations.push({ id: e.id, kind: 'header metadata > 32kB' });
      finishError(e, 502, 'headers too large');
      return false;
    }
    e.started = true;
    clearTimeout(e.firstTimer);
    e.res.writeHead(code || 502, r.statusDescription || undefined, stripHeaders(r.responseHeaders || {}));
    e.res.flushHeaders();
    armIdle(e);
    return true;
  }

  function endResponse(e) {
    if (e.done) return;
    e.done = true;
    clearTimers(e);
    pending.delete(e.id);
    e.res.end();
  }

  // ---- control channel
  function onControl(ws, req) {
    const token = req.headers['servicebusauthorization'];
    stats.listenerTokens.push(token ?? null);
    stats.controlConnections++;
    if (o.validateToken && !o.validateToken(token)) return ws.close(1008, 'bad token');
    control = ws;
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const e = controlBodyFor;
        controlBodyFor = null;
        if (e && !e.done) { e.res.write(data); endResponse(e); }
        return;
      }
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.renewToken) {
        stats.renewals.push(m.renewToken.token);
        if (o.validateToken && !o.validateToken(m.renewToken.token)) ws.close(1008, 'bad token');
      } else if (m.response) {
        const e = pending.get(m.response.requestId);
        if (!e) return;
        stats.inlineResponses++;
        if (!startResponse(e, m.response)) return;
        if (m.response.body) controlBodyFor = e;
        else endResponse(e);
      }
    });
    ws.on('close', () => {
      if (control === ws) control = null;
      for (const e of [...pending.values()]) {
        if (e.delivery === 'inline' && !e.started && e.controlOnly === ws && !e.rv) finishError(e, 502, 'listener went away');
      }
    });
    ws.on('error', () => {});
  }

  // ---- rendezvous (raw sockets so each frame is visible and flushed immediately)
  function onRendezvous(req, socket, head, id) {
    const e = pending.get(id);
    if (!e || e.done) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    e.rv = { socket };
    if (e.rvRequest) {
      socket.write(encodeFrame(1, Buffer.from(e.rvRequest.msg)));
      if (e.rvRequest.body.length) socket.write(encodeFrame(2, e.rvRequest.body));
    } else stats.rendezvousResponses++;
    let text = [];
    let isResponseRv = !e.rvRequest;
    const parse = makeParser(({ fin, op, payload }) => {
      if (op === 8) { try { socket.write(encodeFrame(8, payload.subarray(0, 2))); } catch { /* ignore */ } socket.end(); return; }
      if (op === 9) { socket.write(encodeFrame(10, payload)); return; }
      if (op === 10) return;
      stats.rendezvousFrames.push({ op, fin, len: payload.length });
      armIdleIfStarted(e);
      if (op === 1 || (op === 0 && text.length)) {
        text.push(payload);
        if (fin) {
          const raw = Buffer.concat(text).toString();
          text = [];
          let m;
          try { m = JSON.parse(raw); } catch { return; }
          if (m.response) { if (e.rvRequest) isResponseRv = true; if (!e.rvRequest) { /* counted above */ } startResponse(e, m.response); }
        }
      } else if (op === 2 || op === 0) {
        if (e.started && !e.done) e.res.write(payload); // flush every message / fragment immediately
      }
    });
    if (head?.length) parse(head);
    socket.on('data', parse);
    const closed = () => {
      sockets.delete(socket);
      if (e.done) return;
      if (e.started) endResponse(e);
      else if (isResponseRv || !e.started) finishError(e, 502, 'listener closed the rendezvous without a response');
    };
    socket.on('close', closed);
    socket.on('error', () => {});
    sockets.add(socket);
  }
  const armIdleIfStarted = (e) => { if (e.started && !e.done) armIdle(e); };

  // ---- sender WebSockets (accept flow)
  function onSender(req, socket, head, u) {
    if (!control || control.readyState !== 1) {
      stats.noListener++;
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const id = crypto.randomUUID();
    const q = new URLSearchParams(u.search);
    q.delete('sb-hc-action');
    q.set('sb-hc-action', 'accept');
    q.set('sb-hc-id', id);
    const address = `ws://127.0.0.1:${o.port}${u.pathname}?${q.toString()}`;
    const timer = setTimeout(() => {
      accepts.delete(id);
      socket.end('HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n');
    }, o.acceptTimeoutMs);
    accepts.set(id, { req, socket, head, timer });
    socket.on('error', () => {});
    control.send(JSON.stringify({ accept: { address, id, connectHeaders: stripHeaders(req.headers) } }));
  }

  const closeCode = (c) => (c === 1005 || c === 1006 || c === 1015 || c === undefined ? 1000 : c);
  function onAcceptConnection(req, socket, head, u) {
    const id = u.searchParams.get('sb-hc-id');
    const a = accepts.get(id);
    if (!a) { socket.end('HTTP/1.1 410 Gone\r\n\r\n'); return; }
    accepts.delete(id);
    clearTimeout(a.timer);
    const status = u.searchParams.get('sb-hc-statusCode');
    if (status) {
      const desc = u.searchParams.get('sb-hc-statusDescription') || 'rejected';
      // Intentional: rejecting always fails the listener's connect with 410. Seen live on 2026-11-23:
      // the real service keeps this connection open and RESETS it later, so the fake does the same.
      socket.write('HTTP/1.1 410 Gone\r\nContent-Length: 0\r\n\r\n');
      const resetTimer = setTimeout(() => { if (!socket.destroyed) socket.resetAndDestroy(); }, o.rejectResetAfterMs);
      resetTimer.unref();
      socket.on('error', () => {});
      socket.on('close', () => clearTimeout(resetTimer));
      a.socket.end(`HTTP/1.1 ${status} ${desc.replace(/[\r\n]/g, ' ')}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    dataWss.handleUpgrade(req, socket, head, (wsL) => {
      dataWss.handleUpgrade(a.req, a.socket, a.head, (wsS) => {
        wsL.on('message', (d, bin) => wsS.readyState === 1 && wsS.send(d, { binary: bin }));
        wsS.on('message', (d, bin) => wsL.readyState === 1 && wsL.send(d, { binary: bin }));
        wsL.on('close', (c, r) => wsS.readyState <= 1 && wsS.close(closeCode(c), r));
        wsS.on('close', (c, r) => wsL.readyState <= 1 && wsL.close(closeCode(c), r));
        wsL.on('ping', () => { stats.dataPings++; });
        wsL.on('error', () => {});
        wsS.on('error', () => {});
      });
    });
  }

  let refuseListeners = false; // set by refuseListeners(): listen attempts are answered 404
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const u = new URL(req.url, 'http://x');
    const action = u.searchParams.get('sb-hc-action');
    let m;
    if ((m = /^\/\$rv\/([^/]+)$/.exec(u.pathname))) return onRendezvous(req, socket, head, m[1]);
    const prefix = `/$hc/${o.hyco}`;
    if (u.pathname === prefix && action === 'listen') {
      if (refuseListeners) return socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return controlWss.handleUpgrade(req, socket, head, (ws) => onControl(ws, req));
    }
    if (u.pathname.startsWith(`${prefix}/`)) {
      if (action === 'connect') return onSender(req, socket, head, u);
      if (action === 'accept') return onAcceptConnection(req, socket, head, u);
    }
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  await new Promise((r) => server.listen(o.port, '127.0.0.1', r));
  o.port = server.address().port;

  return {
    port: o.port,
    hyco: o.hyco,
    httpBase: `http://127.0.0.1:${o.port}/${o.hyco}`,
    wsBase: `ws://127.0.0.1:${o.port}/$hc/${o.hyco}`,
    listenUrl: `ws://127.0.0.1:${o.port}/$hc/${o.hyco}`,
    stats,
    hasListener: () => !!control && control.readyState === 1,
    async waitListener(timeout = 10_000) {
      const end = Date.now() + timeout;
      while (!(control && control.readyState === 1)) {
        if (Date.now() > end) throw new Error('timed out waiting for a listener');
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    // Simulates the control channel dropping (network blip).
    dropListener() { control?.terminate(); },
    // While on, listener (re)connections are refused, so a test can observe the no-listener state.
    refuseListeners(on) { refuseListeners = !!on; },
    async close() {
      control?.terminate();
      for (const s of sockets) s.destroy();
      for (const a of accepts.values()) { clearTimeout(a.timer); a.socket.destroy(); }
      for (const e of pending.values()) clearTimers(e);
      controlWss.close();
      dataWss.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}
