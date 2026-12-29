import type http from 'node:http';
import { logError } from './log-helpers.js';

/**
 * Wraps an async http.createServer handler so that a failure in it ends that
 * one request, never the process: http.createServer ignores the promise a
 * handler returns, so without this a throw becomes an unhandled rejection,
 * which Node turns into a crash.
 *
 * The caller gets a fixed 500 body with no internal text; the error goes to
 * the log (masked there). An answer already under way cannot change status, so
 * its connection is closed and the client sees a broken answer, not a short
 * one that looks complete.
 */
export function guardRequestHandler(
  tag: string,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>,
): http.RequestListener {
  return (req, res) => {
    void (async () => handler(req, res))().catch((err: unknown) => {
      const detail = err instanceof Error ? err.stack ?? err.message : String(err);
      const path = (req.url ?? '/').split('?')[0];
      logError(tag, `request failed: ${req.method} ${path}: ${detail}`);
      if (res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(500, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: 'internal server error' }));
    });
  };
}
