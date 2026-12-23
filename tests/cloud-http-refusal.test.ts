/** readRefusal (src/services/cloud-http.ts): which replies refuse the device credential, and the bounds of the read. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { readRefusal } from '../src/services/cloud-http.js';

const coded = (code: unknown, pad = '') => JSON.stringify({ error: { code, message: pad } });

describe('readRefusal', () => {
  it.each([
    ['401 without a body', new Response(null, { status: 401 }), true, null],
    ['403 forbidden', new Response(coded('forbidden'), { status: 403 }), true, 'forbidden'],
    ['403 without a body', new Response(null, { status: 403 }), false, null],
    ['403 not JSON', new Response('<html>forbidden</html>', { status: 403 }), false, null],
    ['403 JSON null', new Response('null', { status: 403 }), false, null],
    ['403 another code', new Response(coded('not_linked'), { status: 403 }), false, 'not_linked'],
    ['403 code not a string', new Response(coded(['forbidden']), { status: 403 }), false, null],
    ['403 over the size cap', new Response(coded('forbidden', 'p'.repeat(17 * 1024)), { status: 403 }), false, null],
    ['404 forbidden', new Response(coded('forbidden'), { status: 404 }), false, 'forbidden'],
  ])('%s', async (_name, res, credentialRefused, code) => {
    expect(await readRefusal(res)).toEqual({ code, credentialRefused });
  });

  it('a 401 is decided at once: a body that never ends is cancelled, not waited for', async () => {
    let cancelled = false;
    const body = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"error":')), cancel: () => { cancelled = true; } });
    expect(await readRefusal(new Response(body, { status: 401 }))).toEqual({ code: null, credentialRefused: true });
    expect(cancelled).toBe(true);
  });

  it('a 403 body that never ends stops at the request timeout and is not a refusal', async () => {
    const server = http.createServer((_req, res) => { res.writeHead(403); res.write('{"error":'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { signal: AbortSignal.timeout(500) });
      expect(await readRefusal(res)).toEqual({ code: null, credentialRefused: false });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
