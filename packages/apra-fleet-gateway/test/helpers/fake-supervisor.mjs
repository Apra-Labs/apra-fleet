// A FAKE fleet supervisor for the gateway tests. It verifies every X-Fleet-Identity assertion
// against the gateway's published jwks.json the way the real supervisor is specified to
// (packages/apra-fleet-se/docs/supervisor-auth.md: ES256 only, kid from the JWKS file, iss, aud,
// exp - iat <= 300 s, 30 s skew, sub and roles required), with its own node:crypto code so the
// gateway's signing code is not used to check itself. It records every request it receives.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { listen } from './common.mjs';

function verifyAssertion(token, { jwksPath, issuer, audience }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  if (header.alg !== 'ES256') throw new Error('alg');
  const jwks = JSON.parse(fs.readFileSync(jwksPath, 'utf8'));
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('kid');
  if (jwk.d !== undefined) throw new Error('private key material in jwks.json');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' });
  const ok = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('signature');
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== issuer) throw new Error('iss');
  if (claims.aud !== audience) throw new Error('aud');
  if (claims.exp <= claims.iat || claims.exp - claims.iat > 300 || now >= claims.exp + 30 || claims.iat > now + 30) throw new Error('time');
  if (typeof claims.sub !== 'string' || !claims.sub || !Array.isArray(claims.roles)) throw new Error('claims');
  return { header, claims };
}

const BIG_BODY_MAX = 10 * 1024 * 1024;
let BIG_BODY = null;

/**
 * @param {{ jwksPath: string, issuer: string, audience?: string }} o
 */
export async function startFakeSupervisor({ jwksPath, issuer, audience = 'fleet-supervisor', mode = 'trusted-front' }) {
  const requests = []; // what reached the supervisor as forwarded traffic
  const localRequests = []; // unsigned local probes (GET /api/health, GET /api/whoami): not forwarded traffic
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rec = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString(), claims: null, header: null, error: null };
    // `fleet-gateway check` probes GET /api/health unsigned, as a local process (the real supervisor
    // treats an unsigned loopback caller as the local operator). Every other unsigned request is
    // recorded as an error here, so a test notices any request the gateway forwarded unsigned.
    if (req.headers['x-fleet-identity'] === undefined && req.method === 'GET' && req.url === '/api/health') {
      rec.local = true;
      localRequests.push(rec);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"status":"ok"}');
    }
    // ... and GET /api/whoami unsigned, to read the supervisor's auth mode (option mode, default
    // trusted-front; null answers 404 like a supervisor that predates the route). The gateway reads it
    // too, before forwarding, to refuse a supervisor that would not enforce roles.
    if (req.headers['x-fleet-identity'] === undefined && req.method === 'GET' && req.url === '/api/whoami') {
      rec.local = true;
      localRequests.push(rec);
      if (mode === null) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ sub: 'local', name: 'local', email: null, roles: ['admin'], mode }));
    }
    requests.push(rec);
    try {
      const v = verifyAssertion(req.headers['x-fleet-identity'], { jwksPath, issuer, audience });
      rec.claims = v.claims;
      rec.header = v.header;
    } catch (e) {
      rec.error = e.message;
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthenticated' }));
    }
    const xp = req.headers['x-forwarded-prefix'];
    const prefix = typeof xp === 'string' && /^(\/[A-Za-z0-9._~-]+)+$/.test(xp) ? xp : '';
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<a href="${prefix}/sprints/1/live">live</a><script src="${prefix}/static/app.js"></script>`);
    }
    if (u.pathname === '/redirect') { res.writeHead(302, { location: '/sprints/1/live' }); return res.end(); }
    if (u.pathname === '/redirect-prefixed') { res.writeHead(303, { location: `${prefix}/already` }); return res.end(); }
    if (u.pathname === '/redirect-abs') { res.writeHead(302, { location: 'https://elsewhere.example.test/x' }); return res.end(); }
    if (u.pathname === '/set-cookie') {
      res.writeHead(200, { 'set-cookie': ['fleet_gateway_session=evil; Path=/', 'theme=dark; Path=/'], 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (u.pathname === '/big') {
      // A slice of one preallocated buffer: the request picks how much of it is sent, never how much is allocated.
      BIG_BODY ??= Buffer.alloc(BIG_BODY_MAX, 'x');
      const n = Math.max(0, Math.min(Math.floor(Number(u.searchParams.get('bytes'))) || 0, BIG_BODY_MAX));
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(BIG_BODY.subarray(0, n));
    }
    if (u.pathname === '/events') { // a small SSE stream: 3 events 300 ms apart
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      let n = 0;
      const t = setInterval(() => {
        res.write(`data: ${JSON.stringify({ n })}\n\n`);
        if (++n === 3) { clearInterval(t); res.end(); }
      }, 300);
      res.on('close', () => clearInterval(t));
      return undefined;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ claims: rec.claims, header: rec.header, headers: req.headers, body: rec.body, url: req.url, method: req.method }));
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const port = await listen(server);
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    localRequests,
    /** Runs fn and returns how many requests reached the supervisor meanwhile. */
    async hits(fn, settleMs = 100) {
      const before = requests.length;
      const r = await fn();
      await new Promise((x) => setTimeout(x, settleMs));
      return { r, hits: requests.length - before };
    },
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
