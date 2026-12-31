import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHttpTransport, type HttpTransportHandle } from '../src/services/http-transport.js';
import { SERVER_KEEP_ALIVE_TIMEOUT_MS } from '../src/utils/http-keep-alive.js';
import { memberSecretHeaders } from './test-helpers.js';

// A request the client has already sent on a kept-alive connection must be
// answered even when the server's event loop is stalled just then. With Node's
// default 5 s keep-alive, the overdue idle timer runs before the request is
// read, the connection is destroyed and the client gets ECONNRESET.

const STALL_MS = 7_500; // past the default 5 s + 1 s buffer, far below the server's setting
const handles: HttpTransportHandle[] = [];
afterEach(async () => { for (const h of handles.splice(0)) await h.close(); });

/** Blocks this process's event loop for `ms`, as synchronous work in the server would. */
function stall(ms: number): void {
  execFileSync(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`]);
}

const REQUEST = 'GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n';

describe('fleet server keep-alive', () => {
  it('tells clients it holds idle connections for SERVER_KEEP_ALIVE_TIMEOUT_MS', async () => {
    const handle = await createHttpTransport({ registerTools: () => {}, preferredPort: 0 });
    handles.push(handle);
    const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
    await res.text();
    expect(res.headers.get('keep-alive')).toBe(`timeout=${SERVER_KEEP_ALIVE_TIMEOUT_MS / 1000}`);
  });

  it('answers a request sent on a kept-alive connection while the server was stalled', async () => {
    const handle = await createHttpTransport({ registerTools: () => {}, preferredPort: 0 });
    handles.push(handle);
    const socket = net.connect(handle.port, '127.0.0.1');
    let text = '';
    let answers = 0;
    let onAnswer: (() => void) | undefined;
    socket.on('data', (chunk) => {
      text += chunk;
      // One /health answer ends with its JSON body.
      while (/\r\n\r\n[^]*?\}/.test(text)) {
        text = text.replace(/^[^]*?\r\n\r\n[^]*?\}/, '');
        answers++;
        onAnswer?.();
      }
    });
    const closed = new Promise<string>((resolve) => {
      socket.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? err.message));
      socket.on('close', () => resolve('closed'));
    });
    const answered = (n: number) => new Promise<void>((resolve) => {
      onAnswer = () => { if (answers >= n) resolve(); };
      onAnswer();
    });

    socket.write(REQUEST);
    await answered(1);
    socket.write(REQUEST);
    stall(STALL_MS);
    const outcome = await Promise.race([answered(2).then(() => 'answered'), closed]);
    socket.destroy();
    expect(outcome).toBe('answered');
  }, 30_000);
});

describe('fleet server close with a kept-alive client', () => {
  // A client that follows the Keep-Alive hint (Node's agent, undici) keeps its
  // connection open after close() ends the session's stream. close() must not
  // wait the keep-alive timeout for that connection.
  it('finishes within seconds although a session stream ended during close', async () => {
    const handle = await createHttpTransport({ registerTools: () => {}, preferredPort: 0 });
    const agent = new http.Agent({ keepAlive: true });
    const base = { host: '127.0.0.1', port: handle.port, path: '/mcp', agent };
    const headers = { ...memberSecretHeaders(), Accept: 'application/json, text/event-stream' };
    try {
      const sid = await new Promise<string>((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'keep-alive-close', version: '1' } } });
        const req = http.request({ ...base, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' } }, (res) => {
          res.resume();
          res.on('end', () => resolve(String(res.headers['mcp-session-id'] ?? '')));
        });
        req.on('error', reject);
        req.end(body);
      });
      expect(sid).not.toBe('');
      // The session's event stream stays open until close() ends it.
      const streamEnded = new Promise<void>((resolve, reject) => {
        const req = http.request({ ...base, method: 'GET', headers: { ...headers, 'mcp-session-id': sid } }, (res) => {
          expect(res.statusCode).toBe(200);
          res.resume();
          res.on('end', () => resolve());
          res.on('close', () => resolve());
        });
        req.on('error', reject);
        req.end();
      });
      await new Promise((r) => setTimeout(r, 200));
      const t0 = Date.now();
      await handle.close();
      const took = Date.now() - t0;
      await streamEnded;
      expect(took).toBeLessThan(3_000);
    } finally {
      agent.destroy();
    }
  }, 30_000);
});
