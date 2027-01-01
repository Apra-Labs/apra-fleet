/**
 * Asks the fleet-sprint supervisor of this computer about the sprints of cloud
 * orders (packages/apra-fleet-se/docs/supervisor-api.md, "Sprint orders of the
 * cloud"). Loopback only, JSON bodies only.
 */
import { readJsonCapped } from './cloud-http.js';
import type { OrderLaunchRequest } from './cloud-order-map.js';

/** `sentence`: for a person at this computer; cloud-order-reasons.ts decides whether it may leave it. */
export interface SupervisorFinding { level: string; code: string; sentence?: string; member?: string; members?: string[] }
export type SupervisorAnswer<T> =
  | { ok: true; body: T }
  /** status 0: no usable answer. */
  | { ok: false; status: number; code: string | null; findings: SupervisorFinding[]; failedItems: string[] };

/** `damaged`: the path of its record of orders, when that cannot be used. */
export interface SupervisorOverview { storeId: string | null; supervisor: string | null; reserved: { sprintId: string; members: string[] }[]; strays: string[]; damaged?: string; /** With `supervisor` null: there is no backlog that it could run for. */ noBacklog?: boolean }
export interface SprintEnd { status: string | null; verdict: string | null; terminalReason: string | null; prUrl: string | null; endedAt: string | null }
export interface SprintPhase { phase: 'none' | 'starting' | 'not_started' | 'running' | 'ended' | 'unknown'; sprintId?: string; end?: SprintEnd | null }
export interface OrderStartRequest { runId: string; supervisor: string; launch: OrderLaunchRequest; retryFailed?: true }
export interface StopAnswer { ended: boolean; sprints: { orderId: string; sprintId: string; stop: { notEnded?: unknown } | null }[]; strays?: string[] }

export interface OrderSupervisor {
  overview(): Promise<SupervisorAnswer<SupervisorOverview>>;
  state(orderId: string): Promise<SupervisorAnswer<SprintPhase>>;
  /** Whether the start would go through now; starts nothing. */
  check(orderId: string, req: OrderStartRequest): Promise<SupervisorAnswer<{ ok: boolean; findings: SupervisorFinding[]; storeId: string }>>;
  /** At most one process per order, however often it is asked. */
  start(orderId: string, req: OrderStartRequest & { storeId: string }): Promise<SupervisorAnswer<SprintPhase>>;
  /** The order will not be started any more: a message about it that waited for this is sent now. An older supervisor does not know the question. */
  gaveUp(orderId: string): Promise<SupervisorAnswer<{ reported: boolean }>>;
  stopRun(runId: string, orderIds: string[]): Promise<SupervisorAnswer<StopAnswer>>;
}

const QUICK_MS = 10 * 1000;
/** A check asks every member, a stop waits for the prompts to end. */
const SLOW_MS = 180 * 1000;
const MAX_BYTES = 4 * 1024 * 1024;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const PHASES = new Set(['none', 'starting', 'not_started', 'running', 'ended', 'unknown']);
const findingsOf = (v: unknown): SupervisorFinding[] => (Array.isArray(v) ? v : []).filter((f) => isObj(f) && typeof f.level === 'string' && typeof f.code === 'string').map((f) => ({
  level: f.level, code: f.code, ...(typeof f.sentence === 'string' ? { sentence: f.sentence } : {}), ...(typeof f.member === 'string' ? { member: f.member } : {}), ...(strings(f.members) ? { members: f.members } : {}),
}));

export function createOrderSupervisor(deps: { fetch: typeof fetch; port(): number | null }): OrderSupervisor {
  async function ask<T>(method: 'GET' | 'POST', route: string, timeoutMs: number, valid: (b: Obj) => boolean, body?: unknown): Promise<SupervisorAnswer<T>> {
    const none = (status = 0): SupervisorAnswer<T> => ({ ok: false, status, code: null, findings: [], failedItems: [] });
    let port: number | null = null;
    try { port = deps.port(); } catch { /* reads as not running */ }
    if (!port) return none();
    try {
      const res = await deps.fetch(`http://127.0.0.1:${port}${route}`, {
        method, headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      });
      const read = await readJsonCapped(res, MAX_BYTES);
      if (!isObj(read)) return none(res.status);
      if (res.status === 200) return valid(read) ? { ok: true, body: ('findings' in read ? { ...read, findings: findingsOf(read.findings) } : read) as T } : none(200);
      return { ok: false, status: res.status, code: typeof read.code === 'string' ? read.code : null, findings: findingsOf(read.findings), failedItems: strings(read.failedItems) ? read.failedItems : [] };
    } catch { return none(); }
  }
  const isPhase = (b: Obj): boolean => typeof b.phase === 'string' && PHASES.has(b.phase);
  const at = (orderId: string): string => `/api/cloud-orders/${encodeURIComponent(orderId)}`;
  return {
    overview: () => ask('GET', '/api/cloud-orders', QUICK_MS, (b) => b.version === 1 && (b.supervisor === null || typeof b.supervisor === 'string')
      && Array.isArray(b.reserved) && b.reserved.every((r) => isObj(r) && typeof r.sprintId === 'string' && strings(r.members)) && strings(b.strays) && (b.damaged === undefined || typeof b.damaged === 'string')),
    state: (orderId) => ask('GET', at(orderId), QUICK_MS, isPhase),
    check: (orderId, req) => ask('POST', `${at(orderId)}/check`, SLOW_MS, (b) => typeof b.ok === 'boolean' && Array.isArray(b.findings) && typeof b.storeId === 'string', req),
    start: (orderId, req) => ask('POST', `${at(orderId)}/start`, SLOW_MS, isPhase, req),
    gaveUp: (orderId) => ask('POST', `${at(orderId)}/gave-up`, QUICK_MS, (b) => typeof b.reported === 'boolean', {}),
    stopRun: (runId, orderIds) => ask('POST', `/api/cloud-runs/${encodeURIComponent(runId)}/stop`, SLOW_MS, (b) => typeof b.ended === 'boolean' && Array.isArray(b.sprints)
      && b.sprints.every((s) => isObj(s) && typeof s.sprintId === 'string'), { orderIds }),
  };
}
