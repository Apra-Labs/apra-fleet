import type http from 'node:http';

/**
 * How long a server keeps an idle keep-alive connection open.
 *
 * Node's default is 5 s (plus a 1 s buffer). When the server's event loop is
 * stalled past that point -- any synchronous work, or a busy machine -- the
 * overdue idle timer runs before the server reads a request the client has
 * already sent on that connection. The connection is destroyed with the
 * request unread and the client gets ECONNRESET, although it did nothing
 * wrong. A long timeout makes that window small; it cannot remove it.
 * server.close() still closes idle connections at once (Node 19 and later).
 */
export const SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;

/**
 * Applies SERVER_KEEP_ALIVE_TIMEOUT_MS. headersTimeout is set just above it, so
 * a kept-alive connection that starts its next request late is not cut off
 * by the header timer first. A server using this must drop connections that
 * go idle during its close (closeIdleConnections), or close waits this long.
 */
export function holdIdleConnections<T extends http.Server>(server: T): T {
  server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS + 1_000;
  return server;
}
