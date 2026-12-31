// Transport: a direct HTTP (or HTTPS) listener, for a LAN or for use behind a TLS-terminating
// reverse proxy. Default bind address 127.0.0.1. Binding any other address requires `public: true`
// (CLI: --public); without TLS configured here the gateway then warns that TLS must be terminated
// in front of it, because the session cookie is Secure by default and password-equivalent
// tokens travel in requests.
//
// Requests are expected under the published prefix (default '': the root). Anything outside the
// prefix is 404. Server-sent events pass through unbuffered (sse: pass).
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);
export const isLoopbackHost = (h) => LOOPBACK_HOSTS.has(String(h).toLowerCase()) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(String(h));

/**
 * @param {{
 *   front: { handle: Function }, host?: string, port: number, public?: boolean, prefix?: string,
 *   tls?: { cert: string, key: string } | null, maxBodyBytes?: number, log?: (m: string) => void,
 * }} o
 */
export function createListenTransport({
  front, host = '127.0.0.1', port, public: isPublic = false, prefix = '', tls = null, maxBodyBytes = 5 * 1024 * 1024, log = () => {},
}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('transport.port must be a TCP port number');
  if (!isLoopbackHost(host) && !isPublic) {
    throw new Error(`transport.host ${host} is not a loopback address: set transport.public to true (CLI: --public) to accept connections from the network`);
  }

  // 413 without "Connection: close": closing while the client is still uploading resets the
  // socket and the client sees ECONNRESET instead of the 413. The unread rest of the body is
  // discarded, and a client that never finishes is cut off after a grace period.
  function refuse(req, res) {
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'payload_too_large', limit: maxBodyBytes }));
    req.resume();
    const t = setTimeout(() => req.destroy(), 10_000);
    t.unref();
    req.on('close', () => clearTimeout(t));
  }

  async function onRequest(req, res) {
    // Oversized bodies: refused by declared length before reading, otherwise while reading.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return refuse(req, res);
    }
    // -> Buffer, null (too big) or undefined (the client went away)
    const body = await new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      req.on('data', (c) => {
        if (done) return; // draining an oversized body
        size += c.length;
        if (size > maxBodyBytes) return finish(null);
        chunks.push(c);
      });
      req.on('end', () => finish(Buffer.concat(chunks)));
      req.on('error', () => finish(undefined));
      req.on('close', () => finish(undefined));
    });
    if (body === undefined) return res.destroy();
    if (body === null) {
      return refuse(req, res);
    }
    const raw = String(req.url || '/');
    let target = raw;
    if (prefix) {
      // Path and query split by hand: URL parsing would normalise dot segments and "//".
      const q = raw.indexOf('?');
      const p = q < 0 ? raw : raw.slice(0, q);
      const search = q < 0 ? '' : raw.slice(q);
      if (p === prefix) target = `/${search}`;
      else if (p.startsWith(`${prefix}/`)) target = p.slice(prefix.length) + search;
      else {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'not_found' }));
      }
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : v;
    await front.handle({ method: req.method, headers, body }, res, target);
  }

  const handler = (req, res) => { onRequest(req, res).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy(); }); };
  const server = tls
    ? https.createServer({ cert: fs.readFileSync(tls.cert), key: fs.readFileSync(tls.key) }, handler)
    : http.createServer(handler);
  server.headersTimeout = 30_000;
  server.requestTimeout = 0; // SSE responses are long-lived
  server.on('clientError', (_err, socket) => { try { socket.destroy(); } catch { /* gone */ } });

  return {
    server,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(); });
      });
      const a = server.address();
      const shown = a.family === 'IPv6' ? `[${a.address}]` : a.address;
      log(`listening on ${tls ? 'https' : 'http'}://${shown}:${a.port}${prefix}/`);
      if (!isLoopbackHost(host) && !tls) {
        log('WARNING: listening on a network address without TLS. Terminate TLS in front of the gateway (reverse proxy) or configure transport.tls; '
          + 'tokens and session cookies must never cross the network in clear text, and browsers drop Secure cookies over plain http.');
      }
    },
    get port() { return server.address()?.port; },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
