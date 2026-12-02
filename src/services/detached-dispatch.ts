/**
 * Dispatches whose MCP caller disconnected and that kept running on the
 * member. One record per member (the latest), in memory for this server
 * process: enough for a reconnected caller to see, via member_detail
 * (session.detachedDispatch) or a busy rejection, that the work continued
 * and how it ended. Outcome metadata only -- never output, which may carry
 * secrets. An execute_prompt that finished this way also left its session
 * id stored, so `resume: true` continues that conversation.
 */
export interface DetachedDispatch {
  tool: 'execute_prompt' | 'execute_command';
  /** Log invocation id: the fleet log lines for this dispatch carry it. */
  inv: string;
  disconnectedAt: string;
  /** Set when the dispatch ended; absent while it still runs. */
  finishedAt?: string;
  /** 'ok' | 'failed' (with exitCode and/or reason). */
  outcome?: 'ok' | 'failed';
  exitCode?: number;
  reason?: string;
  sessionId?: string;
}

const records = new Map<string, DetachedDispatch>();

export function markDetached(memberId: string, tool: DetachedDispatch['tool'], inv: string): void {
  records.set(memberId, { tool, inv, disconnectedAt: new Date().toISOString() });
}

export function finishDetached(memberId: string, inv: string, end: Pick<DetachedDispatch, 'outcome' | 'exitCode' | 'reason' | 'sessionId'>): void {
  const rec = records.get(memberId);
  if (!rec || rec.inv !== inv) return;
  records.set(memberId, { ...rec, finishedAt: new Date().toISOString(), ...stripUndefined(end) });
}

export function getDetached(memberId: string): DetachedDispatch | undefined {
  return records.get(memberId);
}

/** Running (unfinished) detached dispatch for the member, if any. */
export function runningDetached(memberId: string): DetachedDispatch | undefined {
  const rec = records.get(memberId);
  return rec && !rec.finishedAt ? rec : undefined;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
