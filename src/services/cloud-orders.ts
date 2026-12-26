/**
 * Sprint orders, the receiver (cloud contract: docs/api-contract.md "Sprint
 * orders"): fetches the signed orders for this device, verifies them, keeps
 * the order log and answers. Loaded by the cloud secret sync at the first
 * ordersSeq, so only on a joined device with cloud.deviceSync on.
 *
 * This version carries out no order. ORDERS_TAKEN is empty, the heartbeat
 * names no orders this device takes, and the cloud gives it none. One can
 * still arrive (the cloud keeps what a newer version once said, and signs a
 * stop whatever the device says):
 *  - a start is answered `refused` (start_not_supported). It was never
 *    claimed, so its run ends in the cloud as not started, and frees nothing
 *    and holds nothing;
 *  - a stop stays open with the reason stop_not_supported. It is never
 *    answered `applied`: only another version can have started that sprint, it
 *    may still run, and `applied` would free its members.
 * An entry another version left between claim and outcome is not touched.
 *
 * Rules:
 *  - No timer and no poller. A round runs when a heartbeat or a pong carries
 *    an ordersSeq: when it differs from the last fetch, after a restart, and
 *    while an order is open, the last answer had more, or something failed.
 *    One round at a time; after a failure none before a growing wait is over
 *    (a 429 may name it). An unreachable cloud sends no marker, so nothing is
 *    asked.
 *  - Written to the log first, told to the cloud after.
 *  - An answer to a report is final only with a code the contract lists. After
 *    a 401, 429, 5xx, no answer or an unknown code it is reported again later.
 *  - What does not prove genuine is logged once and not stored: an entry under
 *    its id could stand in the way of the genuine order.
 *  - Log lines: ids, command, order number, who gave it (a person, or a device
 *    id) and codes; never the signature, the nonce or a text of the order.
 */
import path from 'node:path';
import { captureCommandKeys, commandKeysPath, readCommandKeys } from './cloud-command-state.js';
import { CLOCK_SKEW_MS, KEY_REFRESH_INTERVAL_MS, verifyOrder, type OrderBody, type OrderCmd, type OrderVerifyResult, type RefusalCode } from './cloud-command-verify.js';
import { isCredentialRefusal, logSafe, readJsonCapped } from './cloud-http.js';
import { sameJoin, type DeviceCredentials } from './cloud-joined.js';
import { ORDER_ID_RE, OrderLog, OrderLogUnavailableError, cloudOrderLogPath, type OrderLogEntry } from './cloud-order-log.js';

/**
 * The orders this device carries out: none. The one switch of the ability.
 * Before a command is named here, it must be carried out, and the heartbeat
 * must say so (facts.supervisors[].orders), else the cloud gives none.
 */
export const ORDERS_TAKEN: readonly OrderCmd[] = Object.freeze([]);

const REQUEST_TIMEOUT_MS = 30 * 1000;
/** 50 orders of 64 KB, each in its envelope. */
const MAX_ORDERS_BYTES = 8 * 1024 * 1024;
const MAX_BOOTSTRAP_BYTES = 4 * 1024 * 1024;
const MAX_ANSWER_BYTES = 256 * 1024;
export const RETRY_MIN_MS = 15 * 1000;
export const RETRY_MAX_MS = 5 * 60 * 1000;
/** The longest wait a 429 may name. */
export const RETRY_AFTER_MAX_MS = 60 * 60 * 1000;
/** Bootstrap is read again for a project or generation this soon at the earliest, then twice as late each time it did not help. */
export const REREAD_MIN_MS = 30 * 1000;
/** Requests without a usable answer after which a round ends. */
const MAX_FAILURES = 3;
/** Answers "somebody else writes this order now" in a row, after which the wait grows as after an error. */
const MAX_CONFLICTS = 3;
/** End states reported in one round, beside the orders it lists. */
const MAX_LATE_REPORTS = 50;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** May be this device's own state, not the order's fault: it stays open. */
const NOT_YET: ReadonlySet<RefusalCode> = new Set<RefusalCode>(['unknown_kid', 'unknown_project', 'stale_generation', 'clock_skew', 'replay_store_unavailable']);
/** Nothing proves the order genuine and meant for this device: only logged, never reported. */
const ONLY_LOGGED: ReadonlySet<RefusalCode> = new Set<RefusalCode>(['malformed', 'bad_signature', 'wrong_command_id', 'wrong_workspace', 'wrong_device']);
/** The answers to a report that end the order (contract, step 9). Everything else is asked again. */
const FINAL_ANSWERS: ReadonlySet<string> = new Set(['409 order.replaced', '409 order.expired', '409 order.closed', '403 not_target', '404 not_found']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const readSeq = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

export interface CloudOrdersDeps {
  fetch: typeof fetch;
  readCredentials(): DeviceCredentials | null;
  log(msg: string): void;
  now?(): number;
  /** A clock that never goes back, in ms. */
  monotonic?(): number;
  random?(): number;
  /** Default ORDERS_TAKEN. */
  taken?: readonly string[];
  /** cloud.deviceSync, for storing keys (default: config.json). */
  syncOn?(): boolean;
  /** The data dir (default: the fleet data dir). */
  dir?: string;
}

export interface CloudOrders {
  /** An ordersSeq from a heartbeat reply or a pong (raw, validated here): every one, also when it has not changed. */
  marker(ordersSeq: unknown): void;
  stop(): void;
  /** Resolves when no round runs (tests). */
  idle(): Promise<void>;
}

type Report = { state: 'received'; waiting?: { code: string } } | { state: 'applied'; notEnded?: string[] } | { state: 'refused'; code: string; message: string };
interface Answer { status: number; body: unknown; code: string | null }

/** Ends a round; the next one waits at least `afterMs`, else the growing pause. */
class RoundFailed extends Error { constructor(readonly afterMs?: number) { super('round failed'); } }
/** The device joined again, or the server stops: nothing more of this round is written or sent. */
class RoundOver extends Error { constructor() { super('round over'); } }

export function createCloudOrders(deps: CloudOrdersDeps): CloudOrders {
  const now = deps.now ?? Date.now;
  const mono = deps.monotonic ?? (() => performance.now());
  const random = deps.random ?? Math.random;
  const taken = deps.taken ?? ORDERS_TAKEN;
  const logFile = deps.dir === undefined ? cloudOrderLogPath() : path.join(deps.dir, 'cloud-orders.json');
  const keysFile = commandKeysPath(...(deps.dir === undefined ? [] : [deps.dir]));

  let stopped = false;
  let running: Promise<void> | null = null;
  let askedAgain = false;
  let announced: number | null = null;

  /** What is known of the current join; another join starts from nothing. */
  const fresh = (creds: DeviceCredentials | null) => ({
    creds,
    /** ordersSeq of the last good fetch; null after a restart, so the first marker always asks. */
    seen: null as number | null,
    again: false,
    notBefore: -Infinity,
    attempt: 0,
    /** projectId -> generation, for the projects whose supervisor is on this device; null until bootstrap was read. */
    supervised: null as Record<string, number> | null,
    readAt: -Infinity,
    rereads: 0,
    /** orderId -> order.conflict answers in a row. */
    conflicts: new Map<string, number>(),
  });
  let st = fresh(null);

  const said = new Set<string>();
  const once = (key: string, msg: string): void => {
    if (said.has(key)) return;
    if (said.size > 1000) said.clear();
    said.add(key);
    deps.log(msg);
  };

  const giver = (e: Partial<OrderLogEntry>) => (e.issuedBy?.type === 'device' ? `device ${logSafe(e.issuedBy.deviceId)}` : 'a person');
  const nameOf = (e: OrderLogEntry): string => (e.runId === undefined
    ? `order ${e.orderId} (project ${logSafe(e.projectId)})`
    : `${logSafe(e.cmd)} order ${e.orderId} (project ${logSafe(e.projectId)}, run ${logSafe(e.runId)}, number ${e.orderNo}, given by ${giver(e)})`);

  /** One round. Returns the marker of the fetch, whether to ask again at the next marker, and whether to wait longer. */
  async function work(c: DeviceCredentials): Promise<{ seq: number; open: boolean; failed: boolean }> {
    const log = new OrderLog(c, { file: logFile, now, log: deps.log });
    let failures = 0;
    let failed = false;
    let open = false;
    let reread = false;

    const stillMine = (): void => { if (stopped || !sameJoin(deps.readCredentials(), c)) throw new RoundOver(); };

    /** null: no usable answer (network, 5xx). A refused credential and a 429 end the round. */
    async function call(method: string, route: string, max: number, body?: unknown): Promise<Answer | null> {
      stillMine();
      let answer: Answer | null = null;
      try {
        const res = await deps.fetch(`${c.server.replace(/\/+$/, '')}/v1/ws/${encodeURIComponent(c.workspaceId)}${route}`, {
          method,
          headers: { Authorization: `Bearer ${c.credential}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const read = await readJsonCapped(res, max);
        const err = isObj(read) && isObj(read.error) ? read.error : null;
        answer = { status: res.status, body: read, code: typeof err?.code === 'string' ? err.code : null };
        if (res.status === 429) {
          const sec = Number(err?.retryAfterSec ?? res.headers?.get?.('retry-after') ?? NaN);
          throw new RoundFailed(Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, RETRY_AFTER_MAX_MS) : undefined);
        }
      } catch (err) {
        if (err instanceof RoundFailed) throw err;
        answer = null;
      }
      stillMine();
      if (answer && isCredentialRefusal(answer.status, answer.code)) {
        // Says nothing about an order: they stay open, and it is asked again, rarely.
        once(`credential:${answer.status}`, `cloud orders: the cloud refused the credential of this device (HTTP ${answer.status}); orders are asked for again later`);
        throw new RoundFailed(RETRY_MAX_MS);
      }
      if (answer && answer.status < 500) return answer;
      failed = true;
      if (++failures >= MAX_FAILURES) throw new RoundFailed();
      return null;
    }

    /** ok: the cloud took it. final: its answer ends the order. again: report it once more later. */
    async function send(e: OrderLogEntry, report: Report): Promise<{ kind: 'ok' | 'again' } | { kind: 'final'; code: string }> {
      const r = await call('POST', `/device/projects/${encodeURIComponent(e.projectId)}/orders/${e.orderId}/outcome`, MAX_ANSWER_BYTES, report);
      const conflict = r?.status === 409 && r.code === 'order.conflict';
      if (r && !conflict) st.conflicts.delete(e.orderId);
      if (r && r.status >= 200 && r.status < 300) return { kind: 'ok' };
      if (r && FINAL_ANSWERS.has(`${r.status} ${r.code}`)) return { kind: 'final', code: r.code! };
      open = true;
      if (conflict) {
        const n = (st.conflicts.get(e.orderId) ?? 0) + 1;
        st.conflicts.set(e.orderId, n);
        if (n < MAX_CONFLICTS) return { kind: 'again' };
      }
      if (r) {
        failed = true;
        once(`answer:${e.orderId}:${r.status}:${r.code}`, `cloud orders: ${nameOf(e)}: the cloud did not take the report (HTTP ${r.status}${r.code ? ` ${logSafe(r.code)}` : ''}); reported again later`);
      }
      return { kind: 'again' };
    }

    const reportedNow = new Set<string>();
    /** Reports an end state, also one the cloud should know already. */
    async function reportEnd(e: OrderLogEntry): Promise<void> {
      reportedNow.add(e.orderId);
      const r = await send(e, e.state === 'applied'
        ? { state: 'applied', ...(e.notEnded ? { notEnded: e.notEnded } : {}) }
        : { state: 'refused', code: e.error!.code, message: e.error!.message });
      if (r.kind === 'final') once(`end:${e.orderId}`, `cloud orders: ${nameOf(e)}: ${e.state} here; the cloud has ended it another way (${logSafe(r.code)})`);
      if (r.kind !== 'again' && !e.reported) log.put({ ...e, reported: true });
    }

    async function refuse(e: OrderLogEntry, code: string, message: string): Promise<void> {
      const entry = log.put({ ...e, state: 'refused', error: { code, message }, reported: false });
      deps.log(`cloud orders: ${nameOf(entry)}: refused (${code})`);
      await reportEnd(entry);
    }

    /** It stays open; the cloud is told so, and the reason, when it does not know. */
    async function leaveOpen(e: OrderLogEntry, listedAs: unknown, waiting?: string): Promise<void> {
      open = true;
      if (listedAs === 'received' && e.receivedTold && e.waiting === waiting) return;
      const r = await send(e, { state: 'received', ...(waiting !== undefined ? { waiting: { code: waiting } } : {}) });
      if (r.kind === 'ok') {
        const { waiting: _before, ...rest } = e;
        log.put({ ...rest, receivedTold: true, ...(waiting !== undefined ? { waiting } : {}) });
        if (e.waiting !== waiting || !e.receivedTold) deps.log(`cloud orders: ${nameOf(e)}: open${waiting !== undefined ? ` (${waiting})` : ''}`);
      } else if (r.kind === 'final') {
        log.put({ ...e, state: 'over', error: { code: r.code, message: '' }, reported: true });
        deps.log(`cloud orders: ${nameOf(e)}: over (${logSafe(r.code)})`);
      }
    }

    /** Reads the keys and the supervised projects again. True when it was read. */
    async function readBootstrap(): Promise<boolean> {
      reread = true;
      st.readAt = mono();
      const r = await call('GET', '/bootstrap', MAX_BOOTSTRAP_BYTES);
      if (!r || r.status !== 200 || !isObj(r.body) || !Array.isArray(r.body.projects) || !Array.isArray(r.body.members)) {
        failed = true;
        return false;
      }
      const mine = new Set(r.body.members.filter((m) => isObj(m) && m.deviceId === c.deviceId && typeof m.id === 'string').map((m) => (m as Obj).id));
      const supervised: Record<string, number> = {};
      for (const p of r.body.projects) {
        if (!isObj(p) || typeof p.id !== 'string' || !PROJECT_ID_RE.test(p.id) || !isObj(p.supervisor)) continue;
        if (mine.has(p.supervisor.memberId) && Number.isSafeInteger(p.supervisor.generation)) supervised[p.id] = p.supervisor.generation as number;
      }
      st.supervised = supervised;
      try {
        captureCommandKeys('bootstrap', r.body.commandKeys, c, { file: keysFile, now, log: deps.log, ...(deps.syncOn ? { syncOn: deps.syncOn } : {}) });
      } catch (err: any) {
        once(`keys:${err?.code}`, `cloud orders: the command keys could not be stored (${logSafe(err?.code ?? 'error')}); the previous keys stay`);
      }
      return true;
    }

    /** Once per round, and not too soon after the last time: rarely for a key or the clock, sooner for a project. */
    function mayReread(code: RefusalCode): boolean {
      if (reread) return false;
      const wait = code === 'unknown_project' || code === 'stale_generation' ? Math.min(KEY_REFRESH_INTERVAL_MS, REREAD_MIN_MS * 2 ** Math.min(st.rereads, 10)) : KEY_REFRESH_INTERVAL_MS;
      return mono() - st.readAt >= wait;
    }

    async function verify(payload: unknown, orderId: string): Promise<OrderVerifyResult> {
      const check = () => verifyOrder(payload, orderId, {
        keys: () => readCommandKeys(c, keysFile), workspaceId: c.workspaceId, deviceId: c.deviceId, supervised: () => st.supervised ?? {}, now, nonces: log,
      });
      if (st.supervised === null && !reread) await readBootstrap();
      let r = check();
      if (!r.ok && NOT_YET.has(r.code) && mayReread(r.code)) {
        st.rereads++;
        if (await readBootstrap()) r = check();
      }
      if (r.ok) st.rereads = 0;
      return r;
    }

    async function take(o: Obj): Promise<void> {
      const orderId = o.orderId;
      if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId)) { once('shape', 'cloud orders: the cloud listed something that is not an order; skipped'); return; }
      const known = log.get(orderId);
      if (known && known.state !== 'received') {
        // Listed again after its end: the answer is what the log says, never a second effect.
        if (known.state === 'applied' || known.state === 'refused') await reportEnd(known);
        else if (known.state !== 'over') {
          open = true;
          once(`other:${orderId}`, `cloud orders: ${nameOf(known)}: another version of apra-fleet left it as ${logSafe(known.state)}; this one does not touch it`);
        }
        return;
      }

      const v = await verify(o.payload, orderId);
      if (!v.ok) {
        if (NOT_YET.has(v.code)) {
          open = true;
          const hint = v.code === 'clock_skew' ? `; the clock of this computer is behind by ${Math.max(1, Math.round((Number((o.payload as { body: OrderBody }).body.issuedAt) - now()) / 60_000))} minutes` : '';
          once(`open:${orderId}:${v.code}`, `cloud orders: order ${orderId} cannot be checked yet (${v.code})${hint}; tried again later`);
        } else if (ONLY_LOGGED.has(v.code)) {
          once(`bad:${orderId}:${v.code}`, `cloud orders: order ${orderId} ignored (${v.code})`);
        } else {
          // Signed by the cloud, for this device: its project is known, its other content is not used.
          const { projectId } = (o.payload as { body: OrderBody }).body;
          await refuse(known ?? { orderId, projectId, state: 'received', reported: false, receivedAt: now() }, v.code, v.field === undefined ? 'the order did not pass the check of the device' : `the order did not pass the check of the device: ${logSafe(v.field)}`);
        }
        return;
      }

      const { order } = v;
      const { runId, orderNo } = order.args as { runId: string; orderNo: number };
      const entry = known ?? log.put({
        orderId, projectId: order.projectId, cmd: order.cmd, v: order.v, runId, orderNo, generation: order.generation, issuedBy: order.issuedBy,
        issuedAt: order.issuedAt, expiresAt: order.expiresAt, nonce: order.nonce, state: 'received', reported: false, receivedAt: now(),
      });
      if (order.cmd === 'stopSprint') { await leaveOpen(entry, o.state, taken.includes('stopSprint') ? undefined : 'stop_not_supported'); return; }

      const lost = log.lostBefore();
      if (lost !== null && order.issuedAt <= lost + CLOCK_SKEW_MS) { await leaveOpen(entry, o.state, 'order_log_lost'); return; }
      const applied = log.all().filter((e) => e.runId === runId && e.projectId === order.projectId && e.state === 'applied');
      if (applied.some((e) => e.cmd === 'stopSprint' && (e.orderNo ?? 0) > orderNo)) { await refuse(entry, 'stopped', 'the sprint was stopped before it started'); return; }
      if (applied.some((e) => e.cmd === 'startSprint')) { await refuse(entry, 'already_started', 'the sprint was started by an earlier order'); return; }
      if (!taken.includes('startSprint')) { await refuse(entry, 'start_not_supported', 'this version of apra-fleet does not start sprints from the cloud; start it on the computer itself'); return; }
      await leaveOpen(entry, o.state);
    }

    // Read before anything is asked: without the log no order may be taken.
    log.all();
    const r = await call('GET', '/device/orders', MAX_ORDERS_BYTES);
    if (!r) throw new RoundFailed();
    const seq = r.status === 200 && isObj(r.body) ? readSeq(r.body.ordersSeq) : null;
    if (seq === null || !Array.isArray((r.body as Obj).orders)) {
      once(`fetch:${r.status}`, `cloud orders: the list of orders was not understood (HTTP ${r.status}); asked again later`);
      throw new RoundFailed();
    }
    // Stop orders come first; the cloud's order is kept.
    for (const o of ((r.body as Obj).orders as unknown[]).slice(0, 50)) if (isObj(o)) await take(o);
    // What ended here and the cloud does not know yet. After the list, so that it never holds up a stop.
    const late = log.all().filter((e) => (e.state === 'applied' || e.state === 'refused') && !e.reported && !reportedNow.has(e.orderId));
    for (const e of late.slice(0, MAX_LATE_REPORTS)) await reportEnd(e);
    return { seq, open: open || (r.body as Obj).more === true || late.length > MAX_LATE_REPORTS, failed };
  }

  function pause(afterMs?: number): void {
    const step = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(st.attempt, 10));
    st.attempt++;
    st.again = true;
    st.notBefore = mono() + (afterMs ?? 0) + step / 2 + random() * (step / 2);
  }

  async function round(): Promise<void> {
    const c = deps.readCredentials();
    if (!c || announced === null) return;
    // What was said about the join before says nothing about this one.
    if (!sameJoin(st.creds, c)) { st = fresh(c); said.clear(); }
    if ((!st.again && announced === st.seen) || mono() < st.notBefore) return;
    const at = st;
    try {
      const done = await work(c);
      at.seen = done.seq;
      at.again = done.open;
      if (done.failed) pause(); else at.attempt = 0;
      said.delete('log');
    } catch (err) {
      if (err instanceof RoundOver) return;
      if (err instanceof OrderLogUnavailableError) once('log', `cloud orders: the order log ${logFile} cannot be used: ${err.why} (${err.code}); no order is taken until it can`);
      else if (!(err instanceof RoundFailed)) once('error', `cloud orders: a round failed (${logSafe((err as Error)?.name ?? 'error')}); tried again later`);
      pause(err instanceof RoundFailed ? err.afterMs : undefined);
    }
  }

  function kick(): void {
    if (running) { askedAgain = true; return; }
    running = (async () => {
      do { askedAgain = false; await round(); } while (askedAgain && !stopped);
    })().catch(() => { /* contained: orders never disturb the server */ }).finally(() => { running = null; });
  }

  return {
    marker(raw) {
      const seq = readSeq(raw);
      if (seq === null || stopped) return;
      announced = seq;
      kick();
    },
    stop() { stopped = true; },
    async idle() { while (running) await running; },
  };
}
