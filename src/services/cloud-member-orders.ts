/**
 * Member orders (cloud contract: docs/api-contract.md "Member orders"): a
 * person makes or removes a member of this computer in the cloud console, and
 * the cloud lists the signed order beside the sprint orders. Loaded with the
 * first one, or when a log of earlier ones is there.
 *
 * Two parts that share the order log:
 *  - take(): with each list of orders. Verifies, writes `received`, answers,
 *    and sees when the cloud has ended a creation that runs. It never waits
 *    for the work.
 *  - work(): one order at a time, removals first. cloud-member-device.ts does
 *    each step; this file decides which one is next, from the log and from what
 *    is on the computer.
 *
 * Rules:
 *  - Written to the log first, done after. `applying` is on disk before `begun`
 *    is sent, and nothing is changed before the cloud answered `begun` with 200.
 *  - From `applying` on, only the record counts: after a crash the order goes
 *    on from it, or what it made is undone. Never both, never twice.
 *  - One order at a time. A creation that has begun keeps its turn until it
 *    ends; a begun removal that has to wait gives it up, and is tried again after
 *    the others.
 *  - A deletion or a move that takes too long goes on after its order: until it
 *    ends, no order begins whose folder is the same, in it or above it
 *    (`cloud-member-orders.json.folder-*`).
 *  - Only one process of this data dir works (`cloud-member-orders.json.run`).
 *  - Sprint orders never wait for any of this, and a failure here never
 *    reaches them.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { captureCommandKeys, commandKeysPath, readCommandKeys } from './cloud-command-state.js';
import { canonicalJson, KEY_REFRESH_INTERVAL_MS, verifyMemberOrder, type MemberOrderBody } from './cloud-command-verify.js';
import { isCredentialRefusal, logSafe, readJsonCapped } from './cloud-http.js';
import { sameJoin, type DeviceCredentials } from './cloud-joined.js';
import { isCertain, sameFolder } from './cloud-member-folder.js';
import type { Checked, MemberDevice, MemberJoin, OrderSecret } from './cloud-member-device.js';
import type { AddMemberArgs } from './cloud-member-order-args.js';
import {
  CLOUD_MEMBER_ORDER_LOG_FILE, CLOUD_ORDER_NUMBERS_FILE, MemberOrderLog, OrderNumbers, cloudMemberOrderLogPath, cloudOrderNumbersPath, hasBegunRecord,
  type MemberOrderEntry, type MemberOrderReport, type MemberOrderStep,
} from './cloud-member-order-log.js';
import { ORDER_ID_RE, OrderLogUnavailableError } from './cloud-order-log.js';
import { reason, type Reason } from './cloud-order-reasons.js';
import { manifestPolicy } from './cloud-secret-gate.js';
import type { CloudSecretStore } from './cloud-secret-store.js';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BOOTSTRAP_BYTES = 4 * 1024 * 1024;
const MAX_ANSWER_BYTES = 256 * 1024;
const RETRY_AFTER_MAX_MS = 60 * 60 * 1000;
/** A git server that did not answer is asked again this soon at the earliest. */
const ASK_SERVER_AGAIN_MS = 60_000;
/** The pause between two tries of a removal that waits, at the least. It is tried when a list of orders comes, so in practice every few minutes. */
const REMOVAL_AGAIN_MS = 60_000;
/** After a restart the device has its secrets again within this time; an order that has begun waits no longer for one. */
const SECRET_WAIT_MS = 10 * 60_000;
/** The process that works says so this often; one that did not for as long as RUN_STALE_MS is gone. */
const RUN_TOUCH_MS = 10_000;
const RUN_STALE_MS = 90_000;
/** The longest that one thing on this computer may take. The commands in it have shorter limits of their own; this one is for what never answers. */
const MINUTE = 60_000;
const STEP_LIMIT_MS = {
  checkAdd: 10 * MINUTE, clone: 125 * MINUTE, register: 15 * MINUTE, compose: 10 * MINUTE, signIn: 5 * MINUTE, largeFiles: 125 * MINUTE, backlogDone: 5 * MINUTE, backlog: 30 * MINUTE,
  checkRemove: 5 * MINUTE, againstDeletion: 5 * MINUTE, signOut: 5 * MINUTE, unregister: 10 * MINUTE, deleteFolder: 15 * MINUTE, moveFolder: 5 * MINUTE,
} as const;
type DeviceStep = keyof typeof STEP_LIMIT_MS;
/** What a creation is refused with when something in a step fails that has no reason of its own. */
const STEP_FAILED: Readonly<Partial<Record<MemberOrderStep, string>>> = { check: 'checkout_failed', checkout: 'checkout_failed', register: 'register_failed', 'git-sign-in': 'git_sign_in_failed', backlog: 'backlog_failed' };
const MAX_FINDINGS = 20;
const MAX_NOTES = 10;

/** The answers that end an order (contract, "Report"). */
const FINAL: ReadonlySet<string> = new Set(['404 not_found', '403 not_target', '409 order.expired', '409 order.replaced', '409 order.closed', '409 member.folder-taken']);
/** Never the same report again. */
const NOT_TAKEN: ReadonlySet<string> = new Set(['400 bad_args', '400 invalid_request']);
/** What a person hears; everything else that fails the check is only logged, or waits. */
const TOLD: ReadonlySet<string> = new Set(['unsupported_version', 'bad_args', 'expired', 'expiry_too_long', 'replay', 'order_superseded']);
const NOT_YET: ReadonlySet<string> = new Set(['unknown_kid', 'clock_skew', 'replay_store_unavailable']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface MemberOrdersDeps {
  fetch: typeof fetch;
  readCredentials(): DeviceCredentials | null;
  log(msg: string): void;
  device: MemberDevice;
  secrets: Pick<CloudSecretStore, 'secretById' | 'usableValue' | 'manifestKnown'>;
  /** Right after a member was registered, so that its secrets reach it at once. */
  registered?(cloudId: string, localId: string): void;
  /** One heartbeat now, awaited: the cloud hears that a member is gone. */
  heartbeat?(): Promise<void>;
  now?(): number;
  monotonic?(): number;
  /** The data dir (default: the fleet data dir). */
  dir?: string;
  syncOn?(): boolean;
  /** Tests: another limit for one thing on this computer. */
  limitMs?(what: DeviceStep): number | undefined;
  /** Tests: the write of the order log. */
  write?(file: string, data: unknown): void;
}

export interface MemberOrders {
  /** `listed`: the entries of member orders in the list. `complete`: it was the whole list. */
  take(c: DeviceCredentials, listed: Obj[], complete: boolean): void;
  /** Something is not finished: the list is to be asked for again. */
  open(): boolean;
  stop(): void;
  /** Resolves when nothing runs (tests). */
  idle(): Promise<void>;
}

type Sent = { kind: 'ok' | 'again' | 'not-taken' } | { kind: 'final'; code: string };
/** The server stops, the device joined again, or another process works: nothing more is done or written. */
class WorkOver extends Error { constructor() { super('work over'); } }
/** Something on this computer failed without a reason that the contract names, or did not end in time. `how`: for a person. */
class StepFailed extends Error { constructor(readonly how: string) { super(how); } }

/** Whether the process that wrote `text` ("pid ...") into `file` does not work any more. */
function writerGone(file: string, text: string): boolean {
  try { if (Date.now() - fs.statSync(file).mtimeMs > RUN_STALE_MS) return true; } catch { return true; }
  const pid = Number(text.split(' ')[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (err: any) { return err?.code === 'ESRCH'; }
}

/** The folders that this process deletes or moves now, by their file; also for a server that starts again in it. */
const heldHere = new Map<string, string>();
/** Says in a file that `folder` is being deleted or moved. Returns what to call when that has really ended. */
function holdFolder(prefix: string, folder: string): () => void {
  const file = `${prefix}${crypto.randomUUID()}`;
  try { fs.writeFileSync(file, `${process.pid} ${folder}`, { flag: 'wx', mode: 0o600 }); } catch (err) { fs.rmSync(file, { force: true }); throw err; }
  heldHere.set(file, folder);
  const timer = setInterval(() => { try { fs.utimesSync(file, new Date(), new Date()); } catch { /* the map has it */ } }, RUN_TOUCH_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    heldHere.delete(file);
    try { fs.rmSync(file, { force: true }); } catch { /* its process id is not in the map any more */ }
  };
}
/** The folders that are being deleted or moved, by any process; '' for one that cannot be told. What a dead process left is taken away. */
function heldFolders(prefix: string): string[] {
  const out = [...heldHere].filter(([file]) => file.startsWith(prefix)).map(([, folder]) => folder);
  for (const name of fs.readdirSync(path.dirname(prefix))) {
    const file = path.join(path.dirname(prefix), name);
    if (!file.startsWith(prefix) || heldHere.has(file)) continue;
    let text = '';
    try { text = fs.readFileSync(file, 'utf-8'); } catch { /* unknown, unless it is gone */ }
    if (text.startsWith(`${process.pid} `) || writerGone(file, text)) { try { fs.rmSync(file, { force: true }); } catch { /* next time */ } continue; }
    out.push(text.includes(' ') ? text.slice(text.indexOf(' ') + 1) : '');
  }
  return out;
}

/** Who works, among the processes that share the data dir. */
function runLock(file: string) {
  const mine = `${process.pid} ${crypto.randomUUID()}`;
  const read = (): string | null => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };
  let timer: ReturnType<typeof setInterval> | undefined;
  const held = (): boolean => read() === mine;
  return {
    held,
    get(): boolean {
      for (let i = 0; i < 2; i++) {
        try {
          fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
          timer = setInterval(() => { try { if (held()) fs.utimesSync(file, new Date(), new Date()); } catch { /* seen by held() */ } }, RUN_TOUCH_MS);
          timer.unref?.();
          return true;
        } catch { /* somebody has it */ }
        const text = read();
        if (text === null || !writerGone(file, text)) return false;
        // Moved away first, so that of two only one takes it.
        const aside = `${file}.${process.pid}`;
        try {
          fs.renameSync(file, aside);
          if (fs.readFileSync(aside, 'utf-8') !== text) { try { fs.linkSync(aside, file); } catch { /* taken again */ } }
          fs.rmSync(aside, { force: true });
        } catch { return false; }
      }
      return false;
    },
    drop(): void {
      clearInterval(timer);
      try { if (held()) fs.rmSync(file, { force: true }); } catch { /* found stale by the next one */ }
    },
  };
}

export function createMemberOrders(deps: MemberOrdersDeps): MemberOrders {
  const now = deps.now ?? Date.now;
  const mono = deps.monotonic ?? (() => performance.now());
  const { device } = deps;
  const logFile = deps.dir === undefined ? cloudMemberOrderLogPath() : path.join(deps.dir, CLOUD_MEMBER_ORDER_LOG_FILE);
  const heldPrefix = path.normalize(`${logFile}.folder-`);
  const numbersFile = deps.dir === undefined ? cloudOrderNumbersPath() : path.join(deps.dir, CLOUD_ORDER_NUMBERS_FILE);
  const keysFile = commandKeysPath(...(deps.dir === undefined ? [] : [deps.dir]));

  let stopped = false;
  let taking: Promise<void> | null = null;
  let next: { c: DeviceCredentials; listed: Obj[]; complete: boolean } | null = null;
  let working: Promise<void> | null = null;
  let workAgain = false;
  /** Breaks off the checkout of the creation that runs. */
  let current: { orderId: string; stop: AbortController; step: MemberOrderStep } | null = null;
  /** Members for which something that took too long still runs: nothing else is done for them until it ends. */
  const late = new Set<string>();

  const fresh = (c: DeviceCredentials | null) => ({
    c,
    joinedAt: null as number | null,
    readAt: -Infinity,
    /** Nothing is sent before (a 429). */
    quietUntil: -Infinity,
    /** Verified and listed: orderId -> what it says. */
    ready: new Map<string, { body: MemberOrderBody; hash: string }>(),
    /** Creations whose `begun` the cloud answered since this process works on them. */
    confirmed: new Set<string>(),
    /** orderId -> when its git server is asked again. */
    later: new Map<string, number>(),
    /** orderIds for which the value route was asked, until an entry of the secret is seen. */
    asked: new Set<string>(),
    /** orderId -> since when a creation that has begun waits for its secret. */
    secretSince: new Map<string, number>(),
    /** The list, or a report, is to be tried again. */
    again: false,
  });
  let st = fresh(null);

  const said = new Set<string>();
  const once = (key: string, msg: string): void => {
    if (said.has(key)) return;
    if (said.size > 1000) said.clear();
    said.add(key);
    deps.log(msg);
  };
  const nameOf = (e: Pick<MemberOrderEntry, 'orderId' | 'memberId' | 'cmd'>): string => `${logSafe(e.cmd ?? 'member')} order ${e.orderId} (member ${logSafe(e.memberId)})`;
  const openLog = (c: DeviceCredentials): MemberOrderLog => new MemberOrderLog(c, { file: logFile, now, log: deps.log, ...(deps.write ? { write: deps.write } : {}) });

  /**
   * Does one thing on this computer. Whatever goes wrong in it is a StepFailed, and it never takes longer than its limit.
   * `folder`: what it deletes or moves; no order for it begins until that has really ended.
   */
  async function limited<T>(memberId: string, what: DeviceStep, fn: () => T | Promise<T>, folder?: string): Promise<T> {
    if (late.has(memberId)) throw new StepFailed('an earlier step for this member still runs; if that stays so, restart the fleet server');
    const ms = deps.limitMs?.(what) ?? STEP_LIMIT_MS[what];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tooLong = false;
    const run = (async () => {
      if (folder === undefined) return fn();
      const ended = holdFolder(heldPrefix, folder);
      try { return await fn(); } finally { ended(); }
    })();
    try {
      return await Promise.race([run, new Promise<never>((_ok, no) => { timer = setTimeout(() => { tooLong = true; no(new Error('too long')); }, ms); })]);
    } catch (err: any) {
      if (tooLong) {
        late.add(memberId);
        void run.catch(() => {}).finally(() => { late.delete(memberId); });
      }
      const why = tooLong ? `no answer within ${Math.max(1, Math.round(ms / MINUTE))} minutes` : logSafe(err?.message ?? 'error');
      once(`step:${memberId}:${what}:${why}`, `cloud member orders: member ${logSafe(memberId)}: ${what} failed (${why})`);
      const code = typeof err?.code === 'string' && /^[A-Z_]{2,30}$/.test(err.code) ? ` (${err.code})` : '';
      throw new StepFailed(tooLong ? why : `the device could not do it${code}`);
    } finally { clearTimeout(timer); }
  }

  /** What one join needs. Everything in it ends with a WorkOver when the join is over. */
  function session(c: DeviceCredentials) {
    const log = openLog(c);
    const numbers = new OrderNumbers(c.workspaceId, numbersFile);
    const mine = st;
    const alive = (): void => { if (stopped || !sameJoin(deps.readCredentials(), c)) throw new WorkOver(); };

    async function call(method: string, route: string, max: number, body?: unknown): Promise<{ status: number; code: string | null; body: unknown } | null> {
      alive();
      if (mono() < mine.quietUntil) return null;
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
        const code = typeof err?.code === 'string' ? err.code : null;
        if (res.status === 429) {
          const sec = Number(err?.retryAfterSec ?? res.headers?.get?.('retry-after') ?? NaN);
          mine.quietUntil = mono() + (Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, RETRY_AFTER_MAX_MS) : 30_000);
          return null;
        }
        // It says nothing about an order.
        if (res.status >= 500 || isCredentialRefusal(res.status, code)) return null;
        return { status: res.status, code, body: read };
      } catch { return null; } finally { alive(); }
    }

    /** The command keys, and when this device joined. */
    async function bootstrap(): Promise<void> {
      mine.readAt = mono();
      const r = await call('GET', '/bootstrap', MAX_BOOTSTRAP_BYTES);
      if (r?.status !== 200 || !isObj(r.body)) return;
      const row = Array.isArray(r.body.devices) ? r.body.devices.find((d) => isObj(d) && d.id === c.deviceId) as Obj | undefined : undefined;
      if (Number.isFinite(row?.joinedAt)) mine.joinedAt = row!.joinedAt as number;
      try {
        captureCommandKeys('bootstrap', r.body.commandKeys, c, { file: keysFile, now, log: deps.log, ...(deps.syncOn ? { syncOn: deps.syncOn } : {}) });
      } catch { /* the keys that are there stay */ }
    }

    const get = (id: string): MemberOrderEntry => { const e = log.get(id); if (!e) throw new WorkOver(); return e; };
    /** Changes only what is named; read and written in one step, so that both parts can do it. */
    const change = (id: string, over: Partial<MemberOrderEntry>): MemberOrderEntry => log.put({ ...get(id), ...over });

    async function send(e: Pick<MemberOrderEntry, 'orderId' | 'memberId' | 'cmd'>, report: MemberOrderReport): Promise<Sent> {
      const r = await call('POST', `/device/members/${encodeURIComponent(e.memberId)}/orders/${e.orderId}/outcome`, MAX_ANSWER_BYTES, report);
      if (r && r.status >= 200 && r.status < 300) return { kind: 'ok' };
      if (r && FINAL.has(`${r.status} ${r.code}`)) return { kind: 'final', code: r.code! };
      if (r && NOT_TAKEN.has(`${r.status} ${r.code}`)) {
        once(`bad:${e.orderId}:${report.state}`, `cloud member orders: ${nameOf(e)}: the cloud did not accept the report "${report.state}" (${r.code})`);
        return { kind: 'not-taken' };
      }
      mine.again = true;
      if (r) once(`answer:${e.orderId}:${r.status}:${r.code}`, `cloud member orders: ${nameOf(e)}: the cloud did not take the report (HTTP ${r.status}${r.code ? ` ${logSafe(r.code)}` : ''}); reported again later`);
      return { kind: 'again' };
    }

    /** Says where an open order is, when the cloud does not know. */
    async function tell(orderId: string, report: MemberOrderReport): Promise<Sent> {
      const e = get(orderId);
      if (JSON.stringify(e.told) === JSON.stringify(report)) return { kind: 'ok' };
      const r = await send(e, report);
      if (r.kind === 'ok' || r.kind === 'not-taken') { const n = log.get(orderId); if (n && n.state === e.state) change(orderId, { told: report }); }
      return r;
    }

    /** Sends the end state in the log. */
    async function reportEnd(orderId: string): Promise<void> {
      const e = get(orderId);
      if (!e.told) return;
      // "Try again" may only make it anew when no heartbeat names it any more.
      if (e.told.state === 'refused' && e.told.onDevice === false && log.ofMember(e.memberId).some((x) => x.registered)) await deps.heartbeat?.().catch(() => {});
      const r = await send(e, e.told);
      if (r.kind !== 'again') change(orderId, { reported: true, ...(r.kind === 'not-taken' ? { notTaken: true as const } : {}) });
    }

    async function end(orderId: string, state: 'applied' | 'refused', told: MemberOrderReport, over: Partial<MemberOrderEntry> = {}): Promise<void> {
      // The cloud ended it meanwhile.
      if (get(orderId).state === 'over') return;
      const e = change(orderId, { ...over, state, told, reported: false, ...(told.code ? { error: { code: told.code, message: told.message ?? '' } } : {}) });
      deps.log(`cloud member orders: ${nameOf(e)}: ${state}${told.code ? ` (${told.code})` : ''}`);
      await reportEnd(orderId);
    }

    const join = (): MemberJoin => ({ workspaceId: c.workspaceId, deviceId: c.deviceId, joinedAt: mine.joinedAt! });

    async function refuse(orderId: string, why: Reason[], step?: MemberOrderStep, over: Partial<MemberOrderEntry> = {}): Promise<void> {
      const { memberId } = get(orderId);
      const here = mine.joinedAt === null ? null : device.find(memberId, join());
      const findings = why.slice(0, MAX_FINDINGS).map(({ code, message }) => ({ code, message: message ?? code }));
      await end(orderId, 'refused', {
        state: 'refused', ...(step ? { step } : {}), ...findings[0], findings,
        ...(here ? { onDevice: here.kind !== 'none', ...(here.kind !== 'none' ? { madeByOrder: here.kind === 'made' } : {}) } : {}),
      }, over);
    }

    return { log, numbers, mine, alive, call, bootstrap, get, change, send, tell, reportEnd, end, refuse, join };
  }
  type Session = ReturnType<typeof session>;

  // --- The list ---

  async function takeList(c: DeviceCredentials, listed: Obj[], complete: boolean): Promise<void> {
    const s = session(c);
    const { log, mine } = s;
    mine.again = false;
    // Without it no order may be judged, also none that is said to have begun.
    log.all();
    if (mine.joinedAt === null && (listed.length || log.all().some((e) => e.state === 'received' || e.state === 'applying'))) await s.bootstrap();

    const ids = new Set<string>();
    const listedNow = new Set<string>();
    for (const o of listed) {
      const { orderId, memberId } = o;
      if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId) || typeof memberId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(memberId)) { once('shape', 'cloud member orders: the cloud listed something that is not an order; skipped'); continue; }
      listedNow.add(orderId);
      await takeOne(s, orderId, memberId, o.state, o.payload);
      if (mine.ready.has(orderId)) ids.add(orderId);
    }
    if (complete) for (const id of [...mine.ready.keys()]) if (!ids.has(id)) mine.ready.delete(id);

    // A removal takes the place of the creation of the same member.
    for (const e of log.all()) {
      if (e.cmd !== 'addMember' || e.state !== 'applying' || e.cloudEnded !== undefined) continue;
      if ([...mine.ready.values()].some((r) => r.body.cmd === 'removeMember' && r.body.memberId === e.memberId)) { endedByCloud(s, e.orderId, 'order.replaced'); continue; }
      // Not in the list any more: the answer to one more `begun` says whether it is over.
      if (complete && !listedNow.has(e.orderId) && e.begunAt !== undefined) {
        const r = await s.send(e, { state: 'begun' });
        if (r.kind === 'final' && log.get(e.orderId)?.state === 'applying') endedByCloud(s, e.orderId, r.code);
      }
    }
    // An order that only waited and is not listed any more was ended by the cloud.
    if (complete) for (const e of log.all()) if (e.state === 'received' && !listedNow.has(e.orderId)) s.change(e.orderId, { state: 'over', reported: true });
  }

  function endedByCloud(s: Session, orderId: string, code: string): void {
    s.change(orderId, { cloudEnded: code });
    deps.log(`cloud member orders: ${nameOf(s.get(orderId))}: ended by the cloud (${logSafe(code)})`);
    if (current?.orderId === orderId) current.stop.abort();
  }

  const hashOf = (payload: Obj): string => crypto.createHash('sha256').update(canonicalJson({ body: payload.body, sig: payload.sig, kid: payload.kid }), 'utf8').digest('hex');

  async function takeOne(s: Session, orderId: string, memberId: string, listedAs: unknown, payload: unknown): Promise<void> {
    const { log, mine } = s;
    const known = log.get(orderId);
    if (known && (known.state === 'applied' || known.state === 'refused')) { if (known.reported && !known.notTaken) s.change(orderId, { reported: false }); return; }
    if (known && known.state === 'over') return;
    if (known && hasBegunRecord(known)) {
      let same = false;
      try { same = isObj(payload) && hashOf(payload) === known.hash; } catch { /* another one */ }
      if (!same) once(`copy:${orderId}`, `cloud member orders: ${nameOf(known)}: the cloud now lists another content; it is ignored, and the order goes on from the record here`);
      return;
    }

    const lost = listedAs === 'begun';
    const verify = () => verifyMemberOrder(payload, orderId, {
      keys: () => readCommandKeys(s_c(mine), keysFile), workspaceId: s_c(mine).workspaceId, deviceId: s_c(mine).deviceId,
      // Only reported, so its age and its number do not count.
      now: lost && isObj(payload) && isObj(payload.body) && Number.isFinite(payload.body.issuedAt) ? () => (payload.body as { issuedAt: number }).issuedAt : now,
      nonces: lost ? { available: () => true, has: () => false } : log,
      highestOrderNo: lost ? () => undefined : (m) => s.numbers.highest(m),
    });
    let v = verify();
    if (!v.ok && (v.code === 'unknown_kid' || v.code === 'clock_skew') && mono() - mine.readAt >= KEY_REFRESH_INTERVAL_MS) { await s.bootstrap(); v = verify(); }
    if (!v.ok) {
      if (NOT_YET.has(v.code)) {
        mine.again = true;
        once(`open:${orderId}:${v.code}`, `cloud member orders: order ${orderId} cannot be checked yet (${v.code}); tried again later`);
        if (v.code === 'clock_skew' && !said.has(`clock:${orderId}`) && (await s.send({ orderId, memberId }, { state: 'received', step: 'check', waiting: reason('clock_wrong', 'the clock of the device is wrong') })).kind === 'ok') once(`clock:${orderId}`, `cloud member orders: order ${orderId}: the clock of this computer is behind`);
      } else if (TOLD.has(v.code) && !lost) {
        if (mine.joinedAt === null) { mine.again = true; return; }
        // Signed by the cloud for this device; its other content is not used.
        const signed = (payload as { body: { memberId: string } }).body.memberId;
        if (!known) log.put({ orderId, memberId: signed, state: 'received', reported: false, receivedAt: now() });
        await s.refuse(orderId, [reason(v.code, v.code === 'order_superseded' ? 'the device has begun this order or a later one of the member before; give a new order' : `the order did not pass the check of the device${v.field === undefined ? '' : `: ${logSafe(v.field)}`}`)], 'check');
      } else once(`bad:${orderId}:${v.code}`, `cloud member orders: order ${orderId} ignored (${v.code})`);
      return;
    }

    const body = v.order;
    if (!known) {
      log.put({ orderId, memberId: body.memberId, cmd: body.cmd, orderNo: body.args.orderNo, issuedAt: body.issuedAt, expiresAt: body.expiresAt, nonce: body.nonce, state: 'received', reported: false, receivedAt: now() });
    }
    if (lost) { if (mine.joinedAt === null) mine.again = true; else await reportLost(s, orderId, body); return; }
    mine.ready.set(orderId, { body, hash: hashOf(payload as Obj) });
    const holding = log.all().some((e) => e.state === 'applying' && !e.waits && e.memberId !== body.memberId) ? OTHER : behind(log, body);
    if (!known?.told) await s.tell(orderId, { state: 'received', step: 'check', ...(holding ? { waiting: holding } : {}) });
  }
  const OTHER = reason('other_order', 'an order for another member is being done');
  /** Whether something of an order that is over still deletes or moves this folder, one in it or one above it. */
  const stillChanged = (folder: string): boolean => heldFolders(heldPrefix).some((held) => held === '' || device.overlaps(folder, held));
  /** Why an order stays behind: a removal that waits is for the same member or the same folder, or the folder is still being deleted. */
  function behind(log: MemberOrderLog, body: MemberOrderBody): Reason | undefined {
    const here = body.cmd === 'removeMember' ? device.find(body.memberId, { workspaceId: st.c!.workspaceId, deviceId: st.c!.deviceId, joinedAt: st.joinedAt ?? NaN }) : null;
    const folder = here && here.kind !== 'none' ? here.agent.workFolder : device.folderOf(body.args.folder);
    if (folder !== null && stillChanged(folder)) return reason('other_order', `an earlier order still deletes or moves the folder ${folder}, or one in or above it; if that stays so, restart the fleet server on the device`);
    for (const e of log.all()) {
      if (e.state !== 'applying' || !e.waits) continue;
      if (e.memberId === body.memberId) return reason('other_order', 'an earlier removal of this member has begun on the device and is not done yet; see what it waits for');
      if (folder !== null && e.workFolder && device.overlaps(folder, e.workFolder)) return reason('other_order', `the removal of another member from the folder ${e.workFolder} has begun on the device and is not done yet`);
    }
    return undefined;
  }
  const s_c = (m: typeof st): DeviceCredentials => m.c!;

  /** The cloud says it began here, and this device has no record of it: nothing is done, only said what is there. */
  async function reportLost(s: Session, orderId: string, body: MemberOrderBody): Promise<void> {
    const here = device.find(body.memberId, s.join());
    const agent = here.kind === 'made' ? here.agent : undefined;
    const folder = agent?.workFolder ?? device.folderOf(body.args.folder) ?? body.args.folder;
    const why = reason('order_log_lost', `the device lost its record of this order; look at the folder ${folder}, then try again`);
    if (body.cmd === 'removeMember') {
      if (agent) await s.refuse(orderId, [why]);
      else await s.end(orderId, 'applied', { state: 'applied', ...(path.isAbsolute(folder) && fs.existsSync(folder) ? { notes: ['folder_kept'] } : {}) });
      return;
    }
    const { args } = body;
    if (agent && device.signedIn(agent, args) && await limited(body.memberId, 'backlogDone', () => device.backlogDone(agent, args)).catch(() => false)) {
      await s.end(orderId, 'applied', { state: 'applied', workFolder: agent.workFolder, madeByOrder: true });
      return;
    }
    const findings = [why];
    await s.end(orderId, 'refused', { state: 'refused', code: why.code, message: why.message, findings, onDevice: agent !== undefined, ...(agent ? { madeByOrder: true } : {}) });
  }

  // --- The work ---

  async function work(c: DeviceCredentials): Promise<void> {
    const s = session(c);
    const { log, mine } = s;
    // Nothing is made or looked at for nothing.
    if (!log.all().some((e) => !e.reported || e.left)) return;
    const lock = runLock(`${logFile}.run`);
    if (!lock.get()) { mine.again = true; return; }
    /** Before each thing that changes something. */
    const mayGoOn = (): void => { s.alive(); if (!lock.held()) throw new WorkOver(); };
    try {
      for (const e of log.all()) {
        if ((e.state === 'applied' || e.state === 'refused') && !e.reported) await s.reportEnd(e.orderId);
        if (e.left) await undo(s, e.orderId, mayGoOn);
      }
      if (mine.joinedAt === null) { mine.again = true; return; }
      const tried = new Set<string>();
      for (;;) {
        mayGoOn();
        const all = log.all();
        const over = all.find((e) => e.state === 'applying' && e.cloudEnded !== undefined);
        if (over) { await endCreation(s, over.orderId, mayGoOn); continue; }
        const removalsFirst = (a: MemberOrderEntry, b: MemberOrderEntry): number => Number(b.cmd === 'removeMember') - Number(a.cmd === 'removeMember');
        const begun = all.filter((e) => e.state === 'applying' && !e.waits).sort(removalsFirst)[0];
        if (begun) {
          if (tried.has(begun.orderId)) {
            // It holds up the others (contract, "one member order at a time"): they say so.
            for (const o of all) if (o.state === 'received' && mine.ready.has(o.orderId) && o.memberId !== begun.memberId) await waits(s, o.orderId, OTHER);
            return;
          }
          tried.add(begun.orderId);
          await goOn(s, begun.orderId, mayGoOn);
          continue;
        }
        const waiting = all.filter((e) => e.state === 'received' && mine.ready.has(e.orderId) && !tried.has(e.orderId)).sort(removalsFirst)[0];
        if (waiting) {
          const why = behind(log, mine.ready.get(waiting.orderId)!.body);
          if (why) await waits(s, waiting.orderId, why);
          // Tried again once in this run, after it has begun.
          if (why || !await begin(s, waiting.orderId, mayGoOn)) tried.add(waiting.orderId);
          continue;
        }
        // After the others the removals that gave up their turn: each once, the one that waits longest first.
        const due = (e: MemberOrderEntry): number => mine.later.get(e.orderId) ?? -Infinity;
        const again = all.filter((e) => e.state === 'applying' && e.waits && !tried.has(e.orderId) && due(e) <= mono()).sort((a, b) => (due(a) === due(b) ? 0 : due(a) - due(b)))[0];
        if (!again) return;
        tried.add(again.orderId);
        await goOn(s, again.orderId, mayGoOn);
        // It has ended: what was behind it has its turn now.
        if (log.get(again.orderId)?.state !== 'applying') for (const e of log.all()) if (e.state === 'received') tried.delete(e.orderId);
      }
    } finally { lock.drop(); }
  }

  /** An order that has not begun waits, and the cloud hears why. */
  async function waits(s: Session, orderId: string, why: Reason): Promise<void> {
    const r = await s.tell(orderId, { state: 'received', step: 'check', waiting: why });
    if (r.kind === 'final') { s.change(orderId, { state: 'over', reported: true }); s.mine.ready.delete(orderId); }
  }

  /** begin(), and what it says when something in it fails that has no reason of its own. */
  async function begin(s: Session, orderId: string, mayGoOn: () => void): Promise<boolean> {
    const { body } = s.mine.ready.get(orderId)!;
    if (late.has(body.memberId)) { await waits(s, orderId, reason('member_busy', 'an earlier step for this member still runs on the device; if that stays so, restart the fleet server there')); return false; }
    if (body.cmd === 'removeMember' && (s.mine.later.get(orderId) ?? -Infinity) > mono()) return false;
    try { return await checkAndBegin(s, orderId, mayGoOn); } catch (err) {
      if (!(err instanceof StepFailed)) throw err;
      mayGoOn();
      if (body.cmd === 'removeMember') {
        s.mine.later.set(orderId, mono() + REMOVAL_AGAIN_MS);
        await waits(s, orderId, reason('removal_blocked', `the check before the removal did not end well: ${err.how}; the log of the fleet server on the device has more. It is tried again`));
        return false;
      }
      const made = device.find(body.memberId, s.join()).kind === 'made';
      await s.refuse(orderId, [reason(made ? 'register_failed' : 'checkout_failed', `the check on the device did not end well: ${err.how}; the log of the fleet server there has more. Then try again`)], 'check');
      return true;
    }
  }

  /** Checks an order and, when nothing is against it, writes that it begins. True: it is `applying` now, or has ended. */
  async function checkAndBegin(s: Session, orderId: string, mayGoOn: () => void): Promise<boolean> {
    const { log, mine } = s;
    const { body, hash } = mine.ready.get(orderId)!;
    const here = device.find(body.memberId, s.join());
    let record: Partial<MemberOrderEntry>;

    if (body.cmd === 'addMember') {
      const args = body.args;
      if (log.ofMember(body.memberId).some((e) => e.cmd === 'removeMember' && (e.state === 'applied' || e.unregistered))) { await s.refuse(orderId, [reason('removed', 'the member was removed from this device meanwhile')], 'check'); return true; }
      if (here.kind === 'own') { await s.end(orderId, 'applied', { state: 'applied', workFolder: here.agent.workFolder, madeByOrder: false }); return true; }
      if ((mine.later.get(orderId) ?? -Infinity) > mono()) return false;
      const { secret, wait, refused } = await secretFor(s, orderId, args);
      const checked = await limited(body.memberId, 'checkAdd', () => device.checkAdd(args, s.join(), secret));
      const findings = [...checked.findings, ...(refused ? [refused] : [])];
      if (findings.length) { await s.refuse(orderId, findings, 'check'); return true; }
      const waiting = wait ?? checked.waiting;
      if (waiting) {
        if (waiting.code === 'server_unreachable') mine.later.set(orderId, mono() + ASK_SERVER_AGAIN_MS);
        await waits(s, orderId, waiting);
        return false;
      }
      record = { add: args, localId: here.kind === 'made' ? here.agent.id : crypto.randomUUID(), workFolder: checked.folder!, notes: checked.notes, ...(checked.place === 'reuse' ? { reused: true as const } : {}) };
    } else {
      const args = body.args;
      if (here.kind === 'own') { await s.refuse(orderId, [reason('not_managed', `the member "${here.agent.friendlyName}" was not created from the console; remove it on the device`)], 'check'); return true; }
      if (here.kind === 'made') {
        const against = await limited(body.memberId, 'checkRemove', () => device.checkRemove(here.agent, args.folder, args.deleteFolder));
        if (against.length) { await s.refuse(orderId, against, 'check'); return true; }
        const folder = device.resolved(here.agent.workFolder);
        const id = device.folderId(folder);
        record = { localId: here.agent.id, workFolder: folder, deleteFolder: args.deleteFolder, ...(args.deleteFolder && id ? { folderId: id } : {}), registered: true };
      } else {
        const ours = folderOfOrders(log, body.memberId);
        const folder = ours?.folder ?? device.folderOf(args.folder) ?? '';
        const against = ours && args.deleteFolder ? await limited(body.memberId, 'againstDeletion', () => device.againstDeletion(ours.folder)) : null;
        if (against) { await s.refuse(orderId, [against], 'check'); return true; }
        record = { workFolder: folder, deleteFolder: args.deleteFolder, ...(ours && args.deleteFolder ? { folderId: ours.id } : {}), ...(ours?.removed ? { unregistered: true as const } : {}) };
      }
    }

    mayGoOn();
    // Ended while it was checked.
    if (!mine.ready.has(orderId) || log.get(orderId)?.state !== 'received') return true;
    if ((s.get(orderId).expiresAt ?? 0) <= now()) { await s.refuse(orderId, [reason('expired', 'the order was not begun in time; give a new one')], 'check'); return true; }
    if (!s.numbers.raise(body.memberId, body.args.orderNo)) { await s.refuse(orderId, [reason('order_superseded', 'the device has begun this order or a later one of the member before; give a new order')], 'check'); return true; }
    log.put({ ...s.get(orderId), ...record, state: 'applying', hash }, 'received');
    return true;
  }

  /** The folder that orders for this member made or began to delete, while it can still be that one. */
  function folderOfOrders(log: MemberOrderLog, memberId: string): { folder: string; id: string; removed: boolean } | null {
    for (const e of log.ofMember(memberId).reverse()) {
      const id = e.cmd === 'removeMember' ? e.folderId : e.placing;
      if (id !== undefined && e.workFolder && sameFolder(device.folderId(e.workFolder), id)) return { folder: e.workFolder, id, removed: e.unregistered === true };
    }
    return null;
  }

  /** From the record. Returns when the order has ended, or waits. */
  async function goOn(s: Session, orderId: string, mayGoOn: () => void): Promise<void> {
    const { mine } = s;
    let e = s.get(orderId);
    if (e.begunAt === undefined) {
      const r = await s.send(e, { state: 'begun', ...(e.cmd === 'addMember' ? { workFolder: e.workFolder! } : {}) });
      if (r.kind === 'again') return;
      mayGoOn();
      if (r.kind === 'final') { s.change(orderId, { state: 'over', reported: true }); deps.log(`cloud member orders: ${nameOf(e)}: over before it began (${logSafe(r.code)})`); return; }
      if (r.kind === 'not-taken') { await s.refuse(orderId, [reason('bad_args', 'the cloud did not accept the folder of the order')]); return; }
      e = s.change(orderId, { begunAt: now(), told: { state: 'begun' } });
      mine.confirmed.add(orderId);
    } else if (e.cmd === 'addMember' && !mine.confirmed.has(orderId)) {
      // After a restart: does it still hold?
      const r = await s.send(e, { state: 'begun' });
      if (r.kind === 'again') return;
      if (r.kind === 'final') { endedByCloud(s, orderId, r.code); return; }
      mine.confirmed.add(orderId);
    }
    if (e.cmd === 'removeMember') { await remove(s, orderId, mayGoOn); return; }
    const running = current = { orderId, stop: new AbortController(), step: 'check' as MemberOrderStep };
    try { await create(s, orderId, mayGoOn, running.stop.signal); } catch (err) {
      if (!(err instanceof StepFailed)) throw err;
      // Never a wait: it ends here, and the next order has its turn.
      mayGoOn();
      if (s.get(orderId).cloudEnded !== undefined) return;
      const made = device.find(e.memberId, s.join()).kind === 'made';
      if (!made) await undo(s, orderId, mayGoOn);
      mayGoOn();
      if (s.get(orderId).cloudEnded !== undefined) return;
      await s.refuse(orderId, [reason(made && running.step === 'check' ? 'register_failed' : STEP_FAILED[running.step] ?? 'checkout_failed', `the step "${running.step}" for the folder ${e.workFolder} did not end well: ${err.how}; the log of the fleet server on the device has more. Then try again`)], running.step);
    } finally { current = null; }
  }

  async function create(s: Session, orderId: string, mayGoOn: () => void, signal: AbortSignal): Promise<void> {
    const { log, mine } = s;
    const { memberId, add } = s.get(orderId);
    const args = add!;
    const folder = s.get(orderId).workFolder!;
    if ((mine.later.get(orderId) ?? -Infinity) > mono()) return;
    /** True: the cloud has ended it, and no other step starts. */
    const over = (): boolean => { mayGoOn(); return s.get(orderId).cloudEnded !== undefined; };
    const step = async (name: MemberOrderStep, waiting?: Reason): Promise<boolean> => {
      if (over()) return true;
      if (current) current.step = name;
      const r = await s.tell(orderId, { state: 'begun', step: name, ...(waiting ? { waiting } : {}) });
      if (r.kind === 'final' && s.get(orderId).cloudEnded === undefined) endedByCloud(s, orderId, r.code);
      return over();
    };
    const waitFor = async (name: MemberOrderStep, why: Reason): Promise<void> => {
      if (why.code === 'server_unreachable') mine.later.set(orderId, mono() + ASK_SERVER_AGAIN_MS);
      await step(name, why);
    };
    /** Before the registration: what this order made goes first, then it is said. */
    const fail = async (name: MemberOrderStep, why: Reason[]): Promise<void> => {
      if (over()) return;
      await undo(s, orderId, mayGoOn);
      if (!over()) await s.refuse(orderId, why, name);
    };
    const note = (n: string): void => { const { notes = [] } = s.get(orderId); if (!notes.includes(n) && notes.length < MAX_NOTES) s.change(orderId, { notes: [...notes, n] }); };

    // What a crash left between the two halves of the move.
    const isPlaced = (): boolean => { const e = s.get(orderId); return e.placing !== undefined && sameFolder(device.folderId(folder), e.placing); };

    if (await step('check')) return;
    const { secret, wait, refused, soon } = await secretFor(s, orderId, args);
    // From here on never a wait without end: only for what comes by itself, and not for long.
    if (soon && !mine.secretSince.has(orderId)) mine.secretSince.set(orderId, mono());
    const mayCome = soon === true && mono() - mine.secretSince.get(orderId)! < SECRET_WAIT_MS;
    const noSecret = refused ?? (mayCome ? undefined : wait);
    const placed = isPlaced();
    const checked: Checked = await limited(memberId, 'checkAdd', () => device.checkAdd(args, s.join(), secret, placed));
    let agent = checked.place === 'made' ? (device.find(args.memberId, s.join()) as { agent?: import('../types.js').Agent }).agent : undefined;
    // For a member that has its sign-in already the secret is not needed any more.
    const needed = !(agent && device.signedIn(agent, args));
    const findings = [...checked.findings, ...(noSecret && needed ? [noSecret] : [])];
    if (findings.length) {
      if (agent) { if (!over()) await s.refuse(orderId, findings, 'check'); } else await fail('check', findings);
      return;
    }
    if (wait && needed) { await waitFor('check', wait); return; }
    if (checked.waiting && !(placed && checked.waiting.code === 'server_unreachable')) { await waitFor('check', checked.waiting); return; }
    for (const n of checked.notes) note(n);

    let composed = false;
    if (!agent) {
      const reuse = !placed && checked.place === 'reuse';
      // What is there now may not be what was there when the order began.
      if (reuse !== (s.get(orderId).reused === true)) {
        if (over()) return;
        s.change(orderId, { reused: reuse ? true : undefined });
      }
      if (!placed && !reuse) {
        if (await step('checkout')) return;
        const done = await checkout(s, orderId, args, folder, checked.place === 'empty', secret, signal, mayGoOn);
        if (over()) return;
        if (done !== null) {
          if (done.code === 'server_unreachable') await waitFor('checkout', done); else await fail('checkout', [done]);
          return;
        }
      }
      if (await step('register')) return;
      const r = await limited(memberId, 'register', () => device.register(args, s.join(), s.get(orderId).localId!, folder));
      const here = device.find(args.memberId, s.join());
      if (!r.registered || here.kind !== 'made') { await fail('register', [reason('register_failed', `the member could not be registered with the folder ${folder}; the log of the fleet server on the device has more`)]); return; }
      agent = here.agent;
      composed = r.composed;
    }
    const mineNow = agent;
    /** What a person does about a step that failed after the registration. */
    const then = (): string => (fs.existsSync(mineNow.workFolder) ? 'try again' : 'the folder is not there any more: remove the member in the console and create it again');
    s.change(orderId, { registered: true, localId: agent.id });
    deps.registered?.(args.memberId, agent.id);

    if (!composed) {
      if (await step('register')) return;
      if (!await limited(memberId, 'compose', () => device.compose(mineNow))) { if (!over()) await s.refuse(orderId, [reason('register_failed', `the member is registered, but its settings could not be written to the folder ${agent.workFolder}; ${then()}`)], 'register'); return; }
    }
    if (args.git && !device.signedIn(agent, args)) {
      if (await step('git-sign-in')) return;
      if (!await limited(memberId, 'signIn', () => device.signIn(mineNow, args, secret!))) { if (!over()) await s.refuse(orderId, [reason('git_sign_in_failed', `the member in ${agent.workFolder} did not get its git sign-in; ${then()}`)], 'git-sign-in'); return; }
    }
    // Nothing of a checkout that was there before is changed.
    if (!log.ofMember(args.memberId).some((x) => x.reused)) {
      if (over()) return;
      const large = await limited(memberId, 'largeFiles', () => device.largeFiles(args, mineNow.workFolder, secret, signal)).catch((err) => { if (!(err instanceof StepFailed)) throw err; return 'missing' as const; });
      if (large === 'missing') { if (over()) return; note('large_files_missing'); }
    }
    if (args.backlog && current) current.step = 'backlog';
    if (args.backlog && !await limited(memberId, 'backlogDone', () => device.backlogDone(mineNow, args))) {
      if (await step('backlog')) return;
      if (!await limited(memberId, 'backlog', () => device.backlog(mineNow, args))) { if (!over()) await s.refuse(orderId, [reason('backlog_failed', `the backlog of the project could not be set up in ${agent.workFolder}; ${then()}`)], 'backlog'); return; }
    }
    if (over()) return;
    const { notes } = s.get(orderId);
    await s.end(orderId, 'applied', { state: 'applied', workFolder: agent.workFolder, madeByOrder: true, ...(notes?.length ? { notes } : {}) });
  }

  /** null: the complete checkout is at its place, and the log says which folder it is. */
  async function checkout(s: Session, orderId: string, args: AddMemberArgs, folder: string, wasEmpty: boolean, secret: OrderSecret | undefined, signal: AbortSignal, mayGoOn: () => void): Promise<Reason | null> {
    const host = new URL(args.repository.url).host;
    const failed = reason('checkout_failed', `the checkout to ${folder} failed`);
    let e = s.get(orderId);
    const { memberId } = e;
    const drop = (dir: string, id: string): Promise<boolean> => limited(memberId, 'deleteFolder', () => device.deleteFolder(dir, id, true));
    const complete = e.temp !== undefined && e.placing !== undefined && sameFolder(device.folderId(e.temp), e.placing);
    if (!complete) {
      // The name is in the log before the folder is there: whatever has it later is of this order.
      if (e.temp !== undefined) {
        const left = device.folderId(e.temp);
        if (left !== null && !await drop(e.temp, left)) return failed;
      } else {
        let temp = path.join(path.dirname(folder), `.af-${orderId.slice(-8).toLowerCase()}`);
        while (fs.existsSync(temp)) temp = `${temp}-${crypto.randomBytes(3).toString('hex')}`;
        e = s.change(orderId, { temp });
      }
      mayGoOn();
      const temp = e.temp!;
      const t = await limited(memberId, 'clone', () => device.clone(args, temp, secret, signal));
      if (t !== null) {
        const left = device.folderId(e.temp!);
        if (left !== null) await drop(e.temp!, left);
        return t === 'aborted' ? failed : device.gitReason(t, folder, host);
      }
      const id = device.folderId(e.temp!);
      mayGoOn();
      if (id === null) return failed;
      e = s.change(orderId, { placing: id, ...(wasEmpty ? { emptyBefore: true as const } : {}) });
    }
    const from = e.temp!;
    try { await limited(memberId, 'moveFolder', () => device.moveFolder(from, folder), folder); } catch { return failed; }
    return sameFolder(device.folderId(folder), e.placing) ? null : failed;
  }

  /**
   * Takes away what a creation made before the registration, and only that.
   * What cannot go now (a program holds it) is noted and tried again. Holds up no other order.
   */
  async function undo(s: Session, orderId: string, mayGoOn: () => void): Promise<void> {
    try { await takeBack(s, orderId, mayGoOn); } catch (err) {
      if (!(err instanceof StepFailed)) throw err;
      mayGoOn();
      s.change(orderId, { left: true });
    }
  }
  async function takeBack(s: Session, orderId: string, mayGoOn: () => void): Promise<void> {
    mayGoOn();
    const e = s.get(orderId);
    const { temp, placing, workFolder, memberId } = e;
    if (temp === undefined || !workFolder) return;
    // A late checkout or move can still make a folder: looked at when it has ended.
    if (late.has(memberId) || stillChanged(workFolder)) throw new StepFailed('an earlier step still runs');
    let done = true;
    const newer = s.log.all().some((x) => x.orderId !== orderId && (x.nonceUsedAt ?? 0) > (e.nonceUsedAt ?? 0) && x.workFolder?.toLowerCase() === workFolder.toLowerCase());
    const there = device.folderId(workFolder);
    if (placing !== undefined && sameFolder(there, placing) && !newer) {
      if (!isCertain(there) || !isCertain(placing)) {
        deps.log(`cloud member orders: ${nameOf(e)}: the checkout at ${workFolder} is kept: this file system does not tell when a folder was made, so it could be another one`);
        s.change(orderId, { left: undefined });
        return;
      }
      const against = await limited(memberId, 'againstDeletion', () => device.againstDeletion(workFolder));
      mayGoOn();
      // Somebody works in it now: it is not only of this order any more.
      if (against?.code === 'folder_in_use') { s.change(orderId, { left: undefined }); return; }
      if (against) done = false;
      else {
        // Back to its first name: a crash while deleting never costs a folder that is put there later.
        try {
          await limited(memberId, 'moveFolder', () => device.moveFolder(workFolder, temp), workFolder);
          if (e.emptyBefore) fs.mkdirSync(workFolder);
        } catch { done = false; }
      }
    }
    const left = device.folderId(temp);
    // From here on it is no complete checkout: a crash must not put the rest of it in place.
    if (left !== null && sameFolder(s.get(orderId).placing, left)) s.change(orderId, { placing: undefined });
    if (left !== null) done = await limited(memberId, 'deleteFolder', () => device.deleteFolder(temp, left, true)) && done;
    if (!done) deps.log(`cloud member orders: ${nameOf(e)}: what it had made at ${workFolder} could not be deleted yet; tried again later`);
    if (!done || e.left) s.change(orderId, { left: done ? undefined : true });
  }

  /** The cloud ended a creation that had begun. Nothing more is reported about it. */
  async function endCreation(s: Session, orderId: string, mayGoOn: () => void): Promise<void> {
    const e = s.get(orderId);
    // Registered: it stays as it is, with its mark, until the reason is known.
    if (device.find(e.memberId, s.join()).kind === 'made') s.change(orderId, { registered: true });
    else await undo(s, orderId, mayGoOn);
    s.change(orderId, { state: 'over', reported: true });
  }

  /**
   * Finished from its record, whatever the cloud says about it meanwhile.
   * Whatever stops it before the member is gone is said as what it waits for,
   * and orders for other members pass it; after that it ends.
   */
  async function remove(s: Session, orderId: string, mayGoOn: () => void): Promise<void> {
    try { await takeAway(s, orderId, mayGoOn); } catch (err) {
      if (!(err instanceof StepFailed)) throw err;
      mayGoOn();
      const e = s.get(orderId);
      const here = device.find(e.memberId, s.join());
      if (here.kind === 'made') await heldUp(s, orderId, 'removal_blocked', `the member "${here.agent.friendlyName}" could not be removed yet: ${err.how}; the log of the fleet server on the device has more`);
      else {
        if (e.registered && !e.unregistered) s.change(orderId, { unregistered: true });
        await s.refuse(orderId, [reason('folder_not_deleted', `the member is gone, but deleting the folder ${e.workFolder} did not end well: ${err.how}; close the programs that use it, then try again`)], 'remove');
      }
    }
  }
  /** A removal cannot go on: it gives up its turn, says why, and is tried again after a pause, however long it takes. */
  async function heldUp(s: Session, orderId: string, code: 'member_busy' | 'removal_blocked', message: string): Promise<void> {
    s.mine.later.set(orderId, mono() + REMOVAL_AGAIN_MS);
    if (!s.get(orderId).waits) s.change(orderId, { waits: true });
    await s.tell(orderId, { state: 'begun', step: 'remove', waiting: reason(code, message) });
    once(`remove:${orderId}:${message}`, `cloud member orders: ${nameOf(s.get(orderId))} waits: ${message}`);
  }
  async function takeAway(s: Session, orderId: string, mayGoOn: () => void): Promise<void> {
    let e = s.get(orderId);
    const here = device.find(e.memberId, s.join());
    const { memberId } = e;
    if (here.kind === 'made' && !e.unregistered) {
      const { agent } = here;
      const { workFolder } = e;
      const against = await limited(memberId, 'checkRemove', () => device.checkRemove(agent, path.basename(workFolder!), e.deleteFolder === true));
      mayGoOn();
      const lasting = against.filter((r) => r.code !== 'member_busy');
      if (lasting.length) { await s.refuse(orderId, lasting, 'remove'); return; }
      if (against.length) { await heldUp(s, orderId, 'member_busy', against[0].message!); return; }
      // A reason that was said stays until it is over.
      if (e.told?.step !== 'remove') await s.tell(orderId, { state: 'begun', step: 'remove' });
      mayGoOn();
      const held = await limited(memberId, 'signOut', () => device.signOut(agent));
      if (held.length) {
        const open = held.some((h) => h.held);
        await heldUp(s, orderId, open ? 'member_busy' : 'removal_blocked', `the git sign-in file ${held.map((h) => h.file).join(', ')} of the member "${agent.friendlyName}" cannot be deleted; ${open ? 'close the program that has it open (a git command, an editor or a terminal)' : 'look at what is there and who may change it'}`);
        return;
      }
      mayGoOn();
      if (!await limited(memberId, 'unregister', () => device.unregister(agent))) {
        const working = device.busy(agent);
        await heldUp(s, orderId, working ? 'member_busy' : 'removal_blocked', `the member "${agent.friendlyName}" could not be removed yet; ${working ? 'end the prompt or command that runs on it' : 'the list of members on the device still has it, and the log of the fleet server there says why'}`);
        return;
      }
    }
    if (e.registered && !e.unregistered) e = s.change(orderId, { unregistered: true });
    mayGoOn();
    if (e.deleteFolder && e.folderId !== undefined) {
      const { workFolder, folderId } = e;
      const against = await limited(memberId, 'againstDeletion', () => device.againstDeletion(workFolder!));
      mayGoOn();
      if (against || !await limited(memberId, 'deleteFolder', () => device.deleteFolder(workFolder!, folderId), workFolder)) {
        mayGoOn();
        const there = device.folderId(workFolder!);
        const how = there !== null && !sameFolder(there, folderId) ? `another folder is at ${workFolder} now, not that of the member; it was kept`
          : there !== null && !(isCertain(there) && isCertain(folderId)) ? `the folder ${workFolder} was kept: the device cannot tell for certain that it still is that of the member; look at it, and delete it yourself`
          : `the folder ${workFolder} or a part of it could not be deleted; close the programs that use it, then try again`;
        await s.refuse(orderId, [reason('folder_not_deleted', against ? `the folder was not deleted: ${against.message}` : how)], 'remove');
        return;
      }
    }
    const kept = !e.registered && !e.unregistered && !(e.deleteFolder && e.folderId !== undefined) && !!e.workFolder && fs.existsSync(e.workFolder);
    await s.end(orderId, 'applied', { state: 'applied', ...(kept ? { notes: ['folder_kept'] } : {}) });
  }

  // --- The secret ---

  /** The value of the order's secret; or why there is none, and whether that passes. `soon`: the device gets it by itself. */
  async function secretFor(s: Session, orderId: string, args: AddMemberArgs): Promise<{ secret?: OrderSecret; wait?: Reason; refused?: Reason; soon?: boolean }> {
    if (!args.git) return {};
    const { secretId } = args.git;
    const { mine } = s;
    const wait = reason('git_secret_missing', 'the device does not have the git credential yet');
    if (!deps.secrets.manifestKnown()) return { wait, soon: true };
    const { entry, detached } = deps.secrets.secretById(secretId);
    // No waiting brings it back, whatever the cloud says about it.
    if (detached) return { refused: reason('git_secret_missing', 'the git credential was deleted on this device (apra-fleet secret --delete) and is not used here; take it away from this device and its members in the console and link it again, or choose another one') };
    if (entry && Array.isArray(entry.members) && entry.members.includes(args.memberId)) {
      mine.asked.delete(orderId);
      if (manifestPolicy(entry) === 'deny') return { refused: reason('git_secret_denied', 'the network policy of the git credential is deny; choose another one or change it in the console') };
      if (entry.expiresAt !== null && entry.expiresAt <= now()) return { refused: reason('git_secret_expired', 'the git credential has expired; give it a new value in the console') };
      const v = deps.secrets.usableValue(secretId);
      if (v) return { secret: { value: v.value, from: { id: entry.id, name: entry.name, valueVersion: v.valueVersion, workspaceId: mine.c!.workspaceId, deviceId: mine.c!.deviceId, ...(entry.expiresAt !== null ? { expiresAt: entry.expiresAt } : {}) } } };
      return { wait, soon: true };
    }
    if (!mine.asked.has(orderId)) {
      // The list leaves an expired one out: only this answer says why. The value of a 200 is not looked at.
      const r = await s.call('POST', `/device/secrets/${encodeURIComponent(secretId)}/value`, MAX_ANSWER_BYTES);
      if (r?.status === 403 && r.code === 'expired') return { refused: reason('git_secret_expired', 'the git credential has expired; give it a new value in the console') };
      if (r?.status === 404 || (r?.status === 403 && r.code === 'not_linked')) return { refused: reason('git_secret_missing', 'the git credential was deleted, or its link to this member was taken away; choose another one') };
      mine.asked.add(orderId);
    }
    return { wait };
  }

  // --- Both running ---

  const contained = (err: unknown): void => {
    if (err instanceof WorkOver) return;
    st.again = true;
    if (err instanceof OrderLogUnavailableError) once(`log:${err.why}`, `cloud member orders: ${err.why} (${err.code}, ${logFile}); no member order is taken until it can be used`);
    else once(`error:${(err as Error)?.message}`, `cloud member orders: a step failed (${logSafe((err as Error)?.message ?? 'error')}); tried again later`);
  };

  function kickWork(c: DeviceCredentials): void {
    if (working) { workAgain = true; return; }
    working = (async () => {
      do {
        workAgain = false;
        try { await work(c); } catch (err) { contained(err); }
      } while (workAgain && !stopped && sameJoin(st.c, c));
    })().finally(() => { working = null; });
  }

  return {
    take(c, listed, complete) {
      if (stopped) return;
      next = { c, listed, complete };
      if (taking) return;
      taking = (async () => {
        while (next && !stopped) {
          const n: { c: DeviceCredentials; listed: Obj[]; complete: boolean } = next;
          next = null;
          if (!sameJoin(st.c, n.c)) { current?.stop.abort(); await working; st = fresh(n.c); said.clear(); }
          let ok = true;
          try { await takeList(n.c, n.listed, n.complete); } catch (err) { ok = !(err instanceof OrderLogUnavailableError); contained(err); }
          if (ok) kickWork(n.c);
        }
      })().finally(() => { taking = null; });
    },
    open() {
      if (stopped) return false;
      if (taking || working || st.again) return true;
      const c = deps.readCredentials();
      if (!c) return false;
      try { return openLog(c).all().some((e) => e.state === 'received' || e.state === 'applying' || (!e.reported && e.state !== 'over') || e.left); } catch { return true; }
    },
    stop() { stopped = true; current?.stop.abort(); },
    async idle() { while (taking || working) { await taking; await working; } },
  };
}
