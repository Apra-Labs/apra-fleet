import type http from 'node:http';

/** Above any delay a loaded CI runner adds, below vitest's 30 s test limit so
 *  the message naming the missing event is what gets reported. */
export const EVENT_LIMIT_MS = 20_000;

/** Resolves as soon as `cond` holds; throws an error naming `what` otherwise. */
export async function waitUntil(cond: () => boolean, what: string, limitMs = EVENT_LIMIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(`not within ${limitMs}ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Tracks the standalone SSE streams (GET /mcp) of an MCP HTTP server. A stream
 * counts once its 200 response headers are out: the server has registered it by
 * then, so a notification emitted afterwards is delivered. Seeing the request
 * arrive is too early, and an event emitted then can be lost.
 */
export function trackSseStreams(server: http.Server): { waitForOpen(count: number): Promise<void> } {
  const responses: http.ServerResponse[] = [];
  server.on('request', (req, res) => {
    if (req.method === 'GET' && req.url?.startsWith('/mcp')) responses.push(res);
  });
  const open = () => responses.filter((r) => r.headersSent && r.statusCode === 200).length;
  return { waitForOpen: (count) => waitUntil(() => open() >= count, `${count} open SSE stream(s) on /mcp`) };
}
