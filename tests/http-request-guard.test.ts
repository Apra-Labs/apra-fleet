import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { guardRequestHandler } from '../src/utils/http-request-guard.js';
import { createHttpTransport, type HttpTransportHandle } from '../src/services/http-transport.js';
import { startKbServer } from '../src/commands/kb-server.js';
import { FLEET_DIR } from '../src/paths.js';
import { encryptPassword } from '../src/utils/crypto.js';
import { memberSecretHeaders } from './test-helpers.js';
import { SERVER_KEEP_ALIVE_TIMEOUT_MS } from '../src/utils/http-keep-alive.js';

// A throw in an async request handler must end that request, not the process.
// Without the guard each case leaves an unhandled rejection and the request
// never gets an answer.

const SECRET = 'internal detail C:/private/path';
const servers: http.Server[] = [];
const handles: HttpTransportHandle[] = [];
afterEach(async () => {
  for (const h of handles.splice(0)) await h.close();
  for (const s of servers.splice(0)) await new Promise<void>(r => { s.close(() => r()); s.closeAllConnections(); });
});

async function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>): Promise<string> {
  const server = http.createServer(guardRequestHandler('test', handler));
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}
const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(5000) });

describe('guardRequestHandler', () => {
  it('answers 500 without internal text, and the server keeps serving', async () => {
    const base = await listen(async (req, res) => {
      if (req.url === '/bad') throw new Error(SECRET);
      res.end('ok');
    });
    const bad = await get(`${base}/bad`);
    expect(bad.status).toBe(500);
    expect(await bad.json()).toEqual({ error: 'internal server error' });
    expect(await (await get(`${base}/good`)).text()).toBe('ok');
  });

  it('breaks the connection when the answer has already started', async () => {
    const base = await listen(async (req, res) => {
      if (req.url !== '/stream') { res.end('ok'); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: one\n\n');
      await new Promise(r => setTimeout(r, 20));
      throw new Error(SECRET);
    });
    const res = await get(`${base}/stream`);
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
    expect(await (await get(`${base}/good`)).text()).toBe('ok');
  });

  it('leaves a finished answer alone', async () => {
    const base = await listen(async (_req, res) => { res.end('done'); throw new Error(SECRET); });
    const res = await get(base);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('done');
  });
});

describe('servers survive a failing request', () => {
  it('fleet server: a failure while opening a session answers 500 and /health still answers', async () => {
    const handle = await createHttpTransport({
      registerTools: () => { throw new Error(SECRET); },
      preferredPort: 0,
    });
    handles.push(handle);
    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...memberSecretHeaders() },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('internal detail');
    expect((await get(`${base}/health`)).status).toBe(200);
  });

  it('kb serve: a malformed Host header answers 400 and /health still answers', async () => {
    const tokenPath = path.join(FLEET_DIR, 'knowledge', 'kb-server.token');
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, encryptPassword(crypto.randomBytes(16).toString('hex')), { mode: 0o600 });
    try {
      const server = await startKbServer(0, false);
      servers.push(server);
      const port = (server.address() as net.AddressInfo).port;
      // Idle connections outlast a stalled loop (see tests/http-keep-alive.test.ts).
      expect(server.keepAliveTimeout).toBe(SERVER_KEEP_ALIVE_TIMEOUT_MS);
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/health', headers: { Host: 'not a host' }, timeout: 5000 },
          res => { res.resume(); resolve(res.statusCode!); });
        req.on('timeout', () => req.destroy(new Error('no answer')));
        req.on('error', reject);
      });
      expect(status).toBe(400);
      expect((await get(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    } finally {
      fs.rmSync(tokenPath, { force: true });
    }
  });
});
