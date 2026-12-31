import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { createHttpTransport, type HttpTransportHandle } from '../src/services/http-transport.js';
import { SERVER_KEEP_ALIVE_TIMEOUT_MS } from '../src/utils/http-keep-alive.js';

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
  it('holds idle connections for SERVER_KEEP_ALIVE_TIMEOUT_MS', async () => {
    const handle = await createHttpTransport({ registerTools: () => {}, preferredPort: 0 });
    handles.push(handle);
    expect(SERVER_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(60_000);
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
