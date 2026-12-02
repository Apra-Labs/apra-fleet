import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CancelledNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

/**
 * Tells an EXPLICIT client cancel apart from the caller going away.
 *
 * The MCP SDK aborts a request handler's `extra.signal` in two cases that
 * look identical from inside the handler: a `notifications/cancelled` for
 * that request (the user pressed Esc, or the client gave up on it), and the
 * session's transport closing (Protocol._onclose aborts EVERY in-flight
 * handler). On the HTTP server a transport closes when the client DELETEs
 * its session -- a reconnecting client releases its old session that way --
 * or when the idle sweep evicts a session whose response stream dropped.
 * The abort reason cannot separate them: `reason` is optional in the cancel
 * notification, and both paths then abort with the same default error.
 *
 * So explicit cancels are recognised positively, where they arrive: the
 * session server's cancel handler aborts a per-request `cancelSignal` FIRST,
 * then runs the SDK's own handling (which aborts `extra.signal`). A handler
 * that sees `extra.signal` abort while `cancelSignal` has not is a caller
 * disconnect.
 */
export interface ClientCancelTracker {
  /** Signal aborted only by an explicit cancel of this request. Call end() when done. */
  begin(requestId: string | number | undefined): { cancelSignal: AbortSignal; end: () => void };
}

type CancelHandlerHost = {
  setNotificationHandler?: (schema: typeof CancelledNotificationSchema, h: (n: { params: { requestId?: string | number; reason?: string } }) => unknown) => void;
  _oncancel?: (n: unknown) => unknown;
};

const liveByServer = new WeakMap<object, Map<string | number, AbortController>>();

/**
 * The fleet server itself is shutting down this session server: its
 * in-flight calls are cancelled (their member processes killed, best
 * effort), not left running past every bound -- the stall detector,
 * max_total_s and pid tracking all end with this process. Call before
 * closing the session server.
 */
export function cancelCallsForShutdown(baseServer: object): void {
  for (const c of liveByServer.get(baseServer)?.values() ?? []) c.abort('fleet server shutting down');
}

export function installClientCancelTracker(baseServer: McpServer): ClientCancelTracker {
  const live = new Map<string | number, AbortController>();
  liveByServer.set(baseServer, live);
  const inner = (baseServer as { server?: unknown }).server as CancelHandlerHost | undefined;
  try {
    inner?.setNotificationHandler?.(CancelledNotificationSchema, (n) => {
      const id = n.params.requestId;
      if (id !== undefined) live.get(id)?.abort(n.params.reason ?? 'cancelled by MCP client');
      // The SDK's own handling: abort the request's extra.signal.
      return inner._oncancel?.call(inner, n);
    });
  } catch {
    // a test double without notification support: no explicit cancels
  }
  return {
    begin(requestId) {
      const controller = new AbortController();
      if (requestId === undefined) return { cancelSignal: controller.signal, end: () => {} };
      live.set(requestId, controller);
      return {
        cancelSignal: controller.signal,
        end: () => { if (live.get(requestId) === controller) live.delete(requestId); },
      };
    },
  };
}

export type CallerAbort = 'none' | 'cancelled' | 'disconnected';

/**
 * Watches a dispatch's caller. `onCancel` runs once on an explicit cancel
 * (the dispatch should stop); `onDisconnect` runs once when the caller went
 * away without cancelling (the dispatch should continue). `signal` is the
 * one to hand to the member exec: it aborts on an explicit cancel only.
 *
 * Without an `extra.cancelSignal` (a direct in-process caller, not an MCP
 * session) there is no transport behind `extra.signal`, so its abort is
 * the caller's explicit cancel.
 */
export function watchCaller(
  extra: { signal?: AbortSignal; cancelSignal?: AbortSignal } | undefined,
  handlers: { onCancel: (reason: string) => void; onDisconnect: () => void },
): { signal: AbortSignal | undefined; state: () => CallerAbort; detach: () => void } {
  const cancelSignal = extra?.cancelSignal ?? extra?.signal;
  const sdkSignal = extra?.cancelSignal ? extra.signal : undefined;
  let state: CallerAbort = 'none';
  const onCancel = () => {
    if (state === 'cancelled') return;
    state = 'cancelled';
    const r = cancelSignal?.reason;
    handlers.onCancel(typeof r === 'string' && r ? r.slice(0, 200) : 'cancelled by MCP client');
  };
  const onSdkAbort = () => {
    if (state !== 'none' || cancelSignal?.aborted) return;
    state = 'disconnected';
    handlers.onDisconnect();
  };
  cancelSignal?.addEventListener('abort', onCancel);
  sdkSignal?.addEventListener('abort', onSdkAbort);
  // Aborted before the watch began (e.g. during preflight).
  if (cancelSignal?.aborted) onCancel();
  else if (sdkSignal?.aborted) onSdkAbort();
  return {
    signal: cancelSignal,
    state: () => state,
    detach: () => {
      cancelSignal?.removeEventListener('abort', onCancel);
      sdkSignal?.removeEventListener('abort', onSdkAbort);
    },
  };
}
