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

/** Every tool call still running in this process, across all sessions --
 *  including calls whose session was already closed or evicted (detached). */
const liveCalls = new Set<AbortController>();

/**
 * The fleet server is shutting down: every call still running is cancelled
 * (its member process killed, best effort) -- also one whose caller already
 * disconnected. Nothing in this process can bound it once it exits: the
 * stall detector, max_total_s and pid tracking all end with it. Call before
 * closing the session servers.
 */
export function cancelCallsForShutdown(): void {
  for (const c of [...liveCalls]) c.abort('fleet server shutting down');
}

export function installClientCancelTracker(baseServer: McpServer): ClientCancelTracker {
  const live = new Map<string | number, AbortController>();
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
      liveCalls.add(controller);
      if (requestId !== undefined) live.set(requestId, controller);
      return {
        cancelSignal: controller.signal,
        end: () => {
          liveCalls.delete(controller);
          if (requestId !== undefined && live.get(requestId) === controller) live.delete(requestId);
        },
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
 * A disconnected call can still be cancelled later (server shutdown):
 * `detached()` stays true so its outcome is still recorded.
 *
 * Without an `extra.cancelSignal` (a direct in-process caller, not an MCP
 * session) there is no transport behind `extra.signal`, so its abort is
 * the caller's explicit cancel.
 */
export function watchCaller(
  extra: { signal?: AbortSignal; cancelSignal?: AbortSignal } | undefined,
  handlers: { onCancel: (reason: string) => void; onDisconnect: () => void },
): { signal: AbortSignal | undefined; state: () => CallerAbort; detached: () => boolean; detach: () => void } {
  const cancelSignal = extra?.cancelSignal ?? extra?.signal;
  const sdkSignal = extra?.cancelSignal ? extra.signal : undefined;
  let state: CallerAbort = 'none';
  let wasDetached = false;
  const onCancel = () => {
    if (state === 'cancelled') return;
    state = 'cancelled';
    const r = cancelSignal?.reason;
    handlers.onCancel(typeof r === 'string' && r ? r.slice(0, 200) : 'cancelled by MCP client');
  };
  const onSdkAbort = () => {
    if (state !== 'none' || cancelSignal?.aborted) return;
    state = 'disconnected';
    wasDetached = true;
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
    detached: () => wasDetached,
    detach: () => {
      cancelSignal?.removeEventListener('abort', onCancel);
      sdkSignal?.removeEventListener('abort', onSdkAbort);
    },
  };
}
