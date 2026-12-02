import { maskSecrets } from '../utils/log-helpers.js';

/**
 * Dispatches whose MCP caller disconnected and that kept running on the
 * member. One record per member and tool (the latest), in memory for this server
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

type Tool = DetachedDispatch['tool'];
const records = new Map<string, DetachedDispatch>();
const key = (memberId: string, tool: Tool) => `${memberId}|${tool}`;

/** `sessionId`: the LLM session the dispatch runs in, when known up front. */
export function markDetached(memberId: string, tool: Tool, inv: string, sessionId?: string): void {
  records.set(key(memberId, tool), { tool, inv, disconnectedAt: new Date().toISOString(), ...(sessionId ? { sessionId } : {}) });
}

export function finishDetached(memberId: string, tool: Tool, inv: string, end: Pick<DetachedDispatch, 'outcome' | 'exitCode' | 'reason' | 'sessionId'>): void {
  const rec = records.get(key(memberId, tool));
  if (!rec || rec.inv !== inv) return;
  const reason = end.reason === undefined ? undefined : maskSecrets(end.reason).slice(0, 200);
  records.set(key(memberId, tool), { ...rec, finishedAt: new Date().toISOString(), ...stripUndefined({ ...end, reason }) });
}

/** The member's most recent detached dispatch (either tool), if any. */
export function getDetached(memberId: string): DetachedDispatch | undefined {
  const all = [records.get(key(memberId, 'execute_prompt')), records.get(key(memberId, 'execute_command'))]
    .filter((r): r is DetachedDispatch => !!r);
  return all.sort((a, b) => b.disconnectedAt.localeCompare(a.disconnectedAt))[0];
}

/** The member's still-running detached dispatch of this tool, if any. */
export function runningDetached(memberId: string, tool: Tool): DetachedDispatch | undefined {
  const rec = records.get(key(memberId, tool));
  return rec && !rec.finishedAt ? rec : undefined;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
