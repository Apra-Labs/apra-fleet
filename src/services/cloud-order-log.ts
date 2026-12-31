/**
 * The order log (cloud contract: docs/api-contract.md "Sprint orders"): what
 * became of every sprint order this device took, in cloud-orders.json in the
 * data dir. Only fleet servers write it, one at a time (`cloud-orders.json.lock`):
 * two can share a data dir for a moment while one takes over from the other.
 *
 * Rules:
 *  - A state is written here before what it announces: `received` before the
 *    cloud is told so, `applying` (with the nonce, in the same write) before
 *    the effect. After a crash the log says what may have happened.
 *  - No step goes back once an effect may exist: from `applying` only to
 *    `applied` or `refused`, and an end state stays (put() refuses the rest).
 *  - Bound to the device and workspace of the join. A log of another join is
 *    never used; it is copied aside before the first write of the new one.
 *  - A file that is there but damaged: a copy is kept aside, the entries that
 *    still read stay, and `lostBefore` says that something is missing from
 *    before that moment. What cannot be opened, or was written by a newer
 *    version of this format, is left alone: the log is unavailable then.
 *  - The file appears with the first order, never before.
 *  - Never in it: the signature, the claim token (the same claim again gives
 *    the same one), any credential, any text of an item. The reasons in it may
 *    name members, items, sprints and this computer.
 *
 * All states of the contract are here. An entry with a state or a command that
 * this version does not know is kept and never misread.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { writeAtomic } from './cloud-command-state.js';
import type { DeviceCredentials } from './cloud-joined.js';
import type { NonceStore, OrderIssuer } from './cloud-command-verify.js';
import type { Reason } from './cloud-order-reasons.js';

export const CLOUD_ORDER_LOG_FILE = 'cloud-orders.json';
export const ORDER_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** How long an entry stays after its end, or after the expiry of an order that only waited. */
export const ORDER_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long a write waits for the lock of another process, which is held for one
 * read and one write. The whole server waits with it, so it is short: the round
 * ends as when the log cannot be written, and the next one goes on.
 */
const LOCK_WAIT_MS = 25;
/** A lock this old was left behind, also when its process id is in use again. */
const LOCK_STALE_MS = 30 * 1000;

export type OrderState =
  /** Valid and waiting; nothing was done for it. One past its expiry is over. */
  | 'received'
  /** The claim of its run was asked for; the cloud may have reserved the members. */
  | 'claiming'
  /** The run is this device's; nothing runs yet. */
  | 'claimed'
  /** The effect may exist. */
  | 'applying'
  | 'applied'
  | 'refused'
  /** Ended by the cloud before it was applied (replaced, expired, closed, gone): never applied. */
  | 'over';

/** Work of a sprint on a member that was not seen to end. `cloudId`: the member as the cloud names it, when it is one of the run. */
export interface OpenWork { sprintId: string; memberId: string; cloudId?: string }

export interface OrderLogEntry {
  orderId: string;
  projectId: string;
  /** From here to nonce: of the signed body. Absent for an order whose content was refused. */
  cmd?: string;
  v?: number;
  runId?: string;
  orderNo?: number;
  generation?: number;
  issuedBy?: OrderIssuer;
  issuedAt?: number;
  expiresAt?: number;
  nonce?: string;
  state: OrderState;
  /** When the nonce was used: written with `applying`, never before. */
  nonceUsedAt?: number;
  /** The cloud took `received`. */
  receivedTold?: true;
  /** The reason for waiting the cloud was told last. */
  waiting?: string;
  /** The whole of it. Counts only while its code is the one in `waiting`: an older version writes only that. */
  waitingTold?: Reason;
  /** Why it was refused; for `over` the cloud's code. */
  error?: { code: string; message: string; members?: string[] };
  /** Of an applied stop: ids of the members whose work was not seen to end. */
  notEnded?: string[];
  /** With notEnded: what is left there, for a person. */
  leftMessage?: string;
  /** The same as this device sees it, until it is empty. */
  open?: OpenWork[];
  /** An end state the cloud has, or does not want any more. */
  reported: boolean;
  /** Of a start: the local sprint, and when it was asked for. */
  sprintId?: string;
  sentAt?: number;
  /** Of a start: how its run ended here, until the cloud took it. */
  runEnd?: { status: 'success' | 'failed' | 'cancelled'; at?: number; body?: Record<string, unknown>; reported: boolean };
  /** Of a start: the cloud ids of its members. */
  memberIds?: string[];
  /** Of an applied start: the cloud said that its claim is over, and the sprint was ended here. */
  lost?: true;
  receivedAt: number;
  endedAt?: number;
}

/** The log cannot be read or written now: no order may be taken. `code` is for a log line. */
export class OrderLogUnavailableError extends Error {
  constructor(readonly code: string, readonly why: string) { super(`order log unavailable: ${why} (${code})`); this.name = 'OrderLogUnavailableError'; }
}

/** What the logs of all kinds of orders need of an entry. */
export interface SignedOrderEntry<S extends string = string> {
  orderId: string;
  state: S;
  nonce?: string;
  nonceUsedAt?: number;
  receivedAt: number;
  endedAt?: number;
}

/** What is different between the log of sprint orders and that of member orders. */
export interface OrderLogKind<E extends SignedOrderEntry> {
  /** The states that may follow each one. An entry this version does not know the state of is never changed. */
  next: Readonly<Record<string, readonly string[]>>;
  /** The states a new entry may have. */
  first: readonly string[];
  /** The states that stay: written with `endedAt`. */
  ends: readonly string[];
  /** Only the shape that the rules here rest on; unknown fields and states of a later version stay. */
  readEntry(id: string, v: unknown): E | null;
  /** Long past any use. An order whose effect may exist never is. */
  old(e: E, now: number): boolean;
  damaged(file: string): string;
}

const NEXT: Readonly<Record<OrderState, readonly OrderState[]>> = {
  received: ['received', 'claiming', 'applying', 'refused', 'over'],
  claiming: ['claiming', 'received', 'claimed', 'refused', 'over'],
  claimed: ['claimed', 'applying', 'refused'],
  applying: ['applying', 'applied', 'refused'],
  applied: ['applied'],
  refused: ['refused'],
  over: ['over'],
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const FORMAT = 1;

interface LogFile<E> {
  version: 1;
  binding: { deviceId: string; workspaceId: string };
  lostBefore?: number;
  orders: Record<string, E>;
}

export function cloudOrderLogPath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_ORDER_LOG_FILE);
}

function readEntry(id: string, v: unknown): OrderLogEntry | null {
  if (!ORDER_ID_RE.test(id) || !isObj(v) || v.orderId !== id || typeof v.projectId !== 'string' || typeof v.state !== 'string' || typeof v.reported !== 'boolean') return null;
  for (const f of ['cmd', 'runId', 'nonce'] as const) if (v[f] !== undefined && typeof v[f] !== 'string') return null;
  for (const f of ['orderNo', 'generation', 'issuedAt', 'expiresAt', 'nonceUsedAt', 'endedAt'] as const) if (v[f] !== undefined && !Number.isFinite(v[f])) return null;
  if (!Number.isFinite(v.receivedAt)) return null;
  if (v.state === 'refused' && !(isObj(v.error) && typeof v.error.code === 'string' && typeof v.error.message === 'string')) return null;
  return v as unknown as OrderLogEntry;
}

export interface OrderLogDeps {
  file?: string;
  now?(): number;
  /** Told once per damage found. */
  log?(msg: string): void;
  /** After each write that went well. */
  written?(): void;
  /** The write of the whole file (tests stop it). */
  write?(file: string, data: unknown): void;
}

/** Deletes a lock whose process is gone, or that is older than any write. True when the caller may try again at once. */
function dropStaleLock(lock: string): boolean {
  try {
    const text = fs.readFileSync(lock, 'utf-8');
    const pid = Number(text.split(' ')[0]);
    let gone = Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
    if (!gone && Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); } catch (err: any) { gone = err?.code === 'ESRCH'; }
    }
    if (!gone) return false;
    // Moved away first: of two that find it stale, one gets it, and a lock
    // taken in between is seen by its content and put back.
    const aside = `${lock}.${process.pid}`;
    fs.renameSync(lock, aside);
    if (fs.readFileSync(aside, 'utf-8') !== text) { try { fs.linkSync(aside, lock); } catch { /* taken again */ } }
    fs.rmSync(aside, { force: true });
    return true;
  } catch { return false; }
}

/** The log of one kind of order and one join. Read from the file at every use, replaced as a whole. */
export class SignedOrderLog<E extends SignedOrderEntry> implements Pick<NonceStore, 'available' | 'has'> {
  private readonly file: string;
  private readonly now: () => number;
  private readonly write: (file: string, data: unknown) => void;
  private locked = false;

  constructor(private readonly kind: OrderLogKind<E>, file: string, private readonly creds: Pick<DeviceCredentials, 'deviceId' | 'workspaceId'>, private readonly deps: OrderLogDeps = {}) {
    this.file = file;
    this.now = deps.now ?? Date.now;
    this.write = deps.write ?? ((file, data) => writeAtomic(file, data, { flush: true }));
  }

  private empty(lostBefore?: number): LogFile<E> {
    return { version: FORMAT, binding: { deviceId: this.creds.deviceId, workspaceId: this.creds.workspaceId }, ...(lostBefore !== undefined ? { lostBefore } : {}), orders: {} };
  }

  /**
   * Runs `fn` as the only writer among all processes: what it reads is what it
   * replaces. A lock that cannot be had is an unavailable log, never a write
   * without it.
   */
  private exclusively<T>(fn: () => T): T {
    if (this.locked) return fn();
    const lock = `${this.file}.lock`;
    const mine = `${process.pid} ${crypto.randomUUID()}`;
    const until = Date.now() + LOCK_WAIT_MS;
    let dropped = 0;
    for (;;) {
      try {
        fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
        fs.writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 });
        break;
      } catch (err: any) {
        // Windows answers EPERM or EBUSY while another process deletes it.
        if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'its lock cannot be written');
        // Looked at before the time: one slow try must not make a lock left behind look held.
        if (dropped < 3 && dropStaleLock(lock)) { dropped++; continue; }
        if (Date.now() >= until) throw new OrderLogUnavailableError(err.code === 'EEXIST' ? 'locked' : err.code, err.code === 'EEXIST' ? 'another process holds its lock' : 'its lock cannot be written');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    this.locked = true;
    try {
      this.dropLeftBehind();
      return fn();
    } finally {
      this.locked = false;
      try { if (fs.readFileSync(lock, 'utf-8') === mine) fs.rmSync(lock, { force: true }); } catch { /* the next one finds it stale */ }
    }
  }

  /** The unfinished files of writers that were killed. */
  private dropLeftBehind(): void {
    const name = `${path.basename(this.file)}.`;
    try {
      for (const f of fs.readdirSync(path.dirname(this.file))) {
        if (f.startsWith(name) && /^\d+\.tmp$/.test(f.slice(name.length))) fs.rmSync(path.join(path.dirname(this.file), f), { force: true });
      }
    } catch { /* they do no harm */ }
  }

  private save(data: LogFile<E>): void {
    try { this.write(this.file, data); } catch (err: any) { throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'it cannot be written'); }
    this.deps.written?.();
  }

  private keepAside(name: 'damaged' | 'other-join'): void {
    try { fs.copyFileSync(this.file, `${this.file}.${name}`); } catch (err: any) { throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'its old file cannot be kept aside'); }
  }

  /** Throws OrderLogUnavailableError when nothing may rest on the log now. */
  private load(): { data: LogFile<E>; foreign: boolean } {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf-8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') return { data: this.empty(), foreign: false };
      throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'it cannot be read');
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { raw = undefined; }
    if (isObj(raw) && typeof raw.version === 'number' && raw.version > FORMAT) throw new OrderLogUnavailableError(`format ${raw.version}`, 'a newer version of apra-fleet wrote it');
    const b = isObj(raw) && isObj(raw.binding) ? raw.binding : null;
    if (b && typeof b.deviceId === 'string' && typeof b.workspaceId === 'string' && (b.deviceId !== this.creds.deviceId || b.workspaceId !== this.creds.workspaceId)) {
      return { data: this.empty(), foreign: true };
    }
    const orders: Record<string, E> = {};
    let damaged = !isObj(raw) || raw.version !== FORMAT || !b || !isObj(raw.orders) || (raw.lostBefore !== undefined && !Number.isFinite(raw.lostBefore));
    if (b && isObj(raw) && isObj(raw.orders)) {
      for (const [id, v] of Object.entries(raw.orders)) {
        const e = this.kind.readEntry(id, v);
        if (e) orders[id] = e; else damaged = true;
      }
    }
    if (!damaged) return { data: { ...this.empty(), ...(raw as unknown as LogFile<E>), orders }, foreign: false };
    // Repaired by one process: the other reads what the first one wrote.
    if (!this.locked) return this.exclusively(() => this.load());
    // The copy first, then the new file in one step: a crash between the two finds the damage again.
    this.keepAside('damaged');
    const data = { ...this.empty(this.now()), orders };
    this.save(data);
    this.deps.log?.(this.kind.damaged(this.file));
    return { data, foreign: false };
  }

  /** Every entry, oldest first. */
  all(): E[] {
    return Object.values(this.load().data.orders).sort((a, b) => a.receivedAt - b.receivedAt);
  }

  get(orderId: string): E | undefined {
    const { orders } = this.load().data;
    return Object.prototype.hasOwnProperty.call(orders, orderId) ? orders[orderId] : undefined;
  }

  /** The log lost something from before this moment (epoch ms), or null: a start from before it may have been carried out already. */
  lostBefore(): number | null {
    return this.load().data.lostBefore ?? null;
  }

  /** NonceStore: the nonces of the orders applied here. */
  available(): boolean {
    try { this.load(); return true; } catch { return false; }
  }
  has(nonce: string): boolean {
    return this.all().some((e) => e.nonce === nonce && e.nonceUsedAt !== undefined);
  }

  /**
   * Writes one entry; it is on disk when this returns. `applying` uses the
   * nonce in the same write. Throws OrderLogUnavailableError when it cannot be
   * written (nothing has changed then), and a plain Error for a step the
   * rules forbid. `from`: the state it must still have in the file, for a step
   * that only one process may take.
   */
  put(entry: E, from?: E['state']): E {
    return this.exclusively(() => this.putLocked(entry, from));
  }

  private putLocked(entry: E, from?: E['state']): E {
    const { data, foreign } = this.load();
    if (!ORDER_ID_RE.test(entry.orderId)) throw new Error('not an order id');
    const before = Object.prototype.hasOwnProperty.call(data.orders, entry.orderId) ? data.orders[entry.orderId] : undefined;
    const { next: steps, first, ends } = this.kind;
    const allowed = before === undefined ? first : Object.prototype.hasOwnProperty.call(steps, before.state) ? steps[before.state] : [];
    if (from !== undefined && before?.state !== from) throw new Error(`order log: the order is ${before?.state ?? 'not there'}, not ${from}`);
    if (!allowed.includes(entry.state)) throw new Error(`order log: ${before?.state ?? 'a new order'} -> ${entry.state} is not a step`);
    if (before?.nonce !== undefined && entry.nonce !== before.nonce) throw new Error('order log: the nonce of an order never changes');
    const now = this.now();
    const next: E = { ...entry };
    // A used nonce stays used, whatever the caller leaves out.
    if (before?.nonceUsedAt !== undefined) next.nonceUsedAt = before.nonceUsedAt;
    if (next.state === 'applying' && next.nonceUsedAt === undefined) {
      if (next.nonce === undefined || Object.values(data.orders).some((e) => e.orderId !== next.orderId && e.nonce === next.nonce && e.nonceUsedAt !== undefined)) throw new Error('order log: the nonce was used before');
      next.nonceUsedAt = now;
    }
    if (ends.includes(next.state)) next.endedAt ??= now;
    const orders: Record<string, E> = {};
    for (const e of Object.values(data.orders)) if (!this.kind.old(e, now)) orders[e.orderId] = e;
    orders[next.orderId] = next;
    if (foreign) this.keepAside('other-join');
    this.save({ ...data, orders });
    return next;
  }
}

const ENDS = ['applied', 'refused', 'over'];
/** Past its keep time after its end, or after the expiry of an order that only waited. */
export function orderPast(e: SignedOrderEntry & { expiresAt?: number }, now: number): boolean {
  if (e.endedAt !== undefined && ENDS.includes(e.state)) return now - e.endedAt > ORDER_KEEP_MS;
  return e.state === 'received' && e.expiresAt !== undefined && now - e.expiresAt > ORDER_KEEP_MS;
}

const SPRINT_ORDERS: OrderLogKind<OrderLogEntry> = {
  next: NEXT,
  first: ['received', 'refused'],
  ends: ENDS,
  readEntry,
  old(e, now) {
    // Work that was not seen to end is still looked after.
    if (e.open?.length) return false;
    // A sprint that was started and whose end the cloud does not know yet.
    if (e.cmd === 'startSprint' && e.state === 'applied' && !e.lost && !e.runEnd?.reported) return false;
    return orderPast(e, now);
  },
  damaged: (file) => `cloud orders: the order log ${file} was damaged; a copy is kept beside it. A sprint start ordered before now is not carried out here.`,
};

/** The log of the sprint orders. */
export class OrderLog extends SignedOrderLog<OrderLogEntry> {
  constructor(creds: Pick<DeviceCredentials, 'deviceId' | 'workspaceId'>, deps: OrderLogDeps = {}) {
    super(SPRINT_ORDERS, deps.file ?? cloudOrderLogPath(), creds, deps);
  }
}

/** One run in the `runs` of a heartbeat. */
export type RunDigest = { runId: string; status: 'running' | 'succeeded' | 'failed' | 'aborted'; terminalAt?: number };
/** The most a digest takes. */
const MAX_RUNS = 50;

/** The run digest of a heartbeat: every sprint of an order that runs, or whose end the cloud has not heard. */
export function runDigest(entries: OrderLogEntry[]): RunDigest[] {
  return entries.filter((e) => e.cmd === 'startSprint' && e.runId !== undefined && !e.lost && (e.state === 'applying' || (e.state === 'applied' && !e.runEnd?.reported)))
    .slice(-MAX_RUNS)
    .map((e) => ({
      runId: e.runId!,
      status: e.runEnd ? (e.runEnd.status === 'success' ? 'succeeded' : e.runEnd.status === 'cancelled' ? 'aborted' : 'failed') : 'running',
      ...(e.runEnd?.at !== undefined ? { terminalAt: e.runEnd.at } : {}),
    }));
}
