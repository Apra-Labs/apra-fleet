/**
 * The order log (cloud contract: docs/api-contract.md "Sprint orders"): what
 * became of every sprint order this device took, in cloud-orders.json in the
 * data dir. The fleet server is its only writer.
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
 *    the same one), any credential, any text of an item, any name.
 *
 * All states of the contract are here, also those this version never writes
 * (claiming, claimed, applying): a log of a version that does is read, kept
 * and never misread.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { writeAtomic } from './cloud-command-state.js';
import type { DeviceCredentials } from './cloud-joined.js';
import type { NonceStore, OrderIssuer } from './cloud-command-verify.js';

export const CLOUD_ORDER_LOG_FILE = 'cloud-orders.json';
export const ORDER_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** How long an entry stays after its end, or after the expiry of an order that only waited. */
export const ORDER_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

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
  /** Why it was refused; for `over` the cloud's code. */
  error?: { code: string; message: string };
  /** Of an applied stop: ids of the members whose work was not seen to end. */
  notEnded?: string[];
  /** An end state the cloud has, or does not want any more. */
  reported: boolean;
  /** Of a start: the local sprint, and when it was asked for. */
  sprintId?: string;
  sentAt?: number;
  /** Of a start: how its run ended here, until the cloud took it. */
  runEnd?: { status: 'success' | 'failed'; terminalReason?: string; reported: boolean };
  /** Of an applied start: the cloud said that its claim is over, and the sprint was ended here. */
  lost?: true;
  receivedAt: number;
  endedAt?: number;
}

/** The log cannot be read or written now: no order may be taken. `code` is for a log line. */
export class OrderLogUnavailableError extends Error {
  constructor(readonly code: string, readonly why: string) { super(`order log unavailable: ${why} (${code})`); this.name = 'OrderLogUnavailableError'; }
}

/** The states that may follow each one. An entry this version does not know the state of is never changed. */
const NEXT: Readonly<Record<OrderState, readonly OrderState[]>> = {
  received: ['received', 'claiming', 'applying', 'refused', 'over'],
  claiming: ['claiming', 'received', 'claimed', 'refused', 'over'],
  claimed: ['claimed', 'applying', 'refused'],
  applying: ['applying', 'applied', 'refused'],
  applied: ['applied'],
  refused: ['refused'],
  over: ['over'],
};
const isKnownState = (s: string): s is OrderState => Object.prototype.hasOwnProperty.call(NEXT, s);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const FORMAT = 1;

interface LogFile {
  version: 1;
  binding: { deviceId: string; workspaceId: string };
  lostBefore?: number;
  orders: Record<string, OrderLogEntry>;
}

export function cloudOrderLogPath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_ORDER_LOG_FILE);
}

/** Only the shape that the rules here rest on; unknown fields and states of a later version stay. */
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
  /** The write of the whole file (tests stop it). */
  write?(file: string, data: unknown): void;
}

/** The log of one join. Read from the file at every use, replaced as a whole. */
export class OrderLog implements Pick<NonceStore, 'available' | 'has'> {
  private readonly file: string;
  private readonly now: () => number;
  private readonly write: (file: string, data: unknown) => void;

  constructor(private readonly creds: Pick<DeviceCredentials, 'deviceId' | 'workspaceId'>, private readonly deps: OrderLogDeps = {}) {
    this.file = deps.file ?? cloudOrderLogPath();
    this.now = deps.now ?? Date.now;
    this.write = deps.write ?? ((file, data) => writeAtomic(file, data, { flush: true }));
  }

  private empty(lostBefore?: number): LogFile {
    return { version: FORMAT, binding: { deviceId: this.creds.deviceId, workspaceId: this.creds.workspaceId }, ...(lostBefore !== undefined ? { lostBefore } : {}), orders: {} };
  }

  private save(data: LogFile): void {
    try { this.write(this.file, data); } catch (err: any) { throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'it cannot be written'); }
  }

  private keepAside(name: 'damaged' | 'other-join'): void {
    try { fs.copyFileSync(this.file, `${this.file}.${name}`); } catch (err: any) { throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'its old file cannot be kept aside'); }
  }

  /** Throws OrderLogUnavailableError when nothing may rest on the log now. */
  private load(): { data: LogFile; foreign: boolean } {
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
    const orders: Record<string, OrderLogEntry> = {};
    let damaged = !isObj(raw) || raw.version !== FORMAT || !b || !isObj(raw.orders) || (raw.lostBefore !== undefined && !Number.isFinite(raw.lostBefore));
    if (b && isObj(raw) && isObj(raw.orders)) {
      for (const [id, v] of Object.entries(raw.orders)) {
        const e = readEntry(id, v);
        if (e) orders[id] = e; else damaged = true;
      }
    }
    if (!damaged) return { data: { ...this.empty(), ...(raw as unknown as LogFile), orders }, foreign: false };
    // The copy first, then the new file in one step: a crash between the two finds the damage again.
    this.keepAside('damaged');
    const data = { ...this.empty(this.now()), orders };
    this.save(data);
    this.deps.log?.(`cloud orders: the order log ${this.file} was damaged; a copy is kept beside it. A sprint start ordered before now is not carried out here.`);
    return { data, foreign: false };
  }

  /** Every entry, oldest first. */
  all(): OrderLogEntry[] {
    return Object.values(this.load().data.orders).sort((a, b) => a.receivedAt - b.receivedAt);
  }

  get(orderId: string): OrderLogEntry | undefined {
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
   * rules forbid.
   */
  put(entry: OrderLogEntry): OrderLogEntry {
    const { data, foreign } = this.load();
    if (!ORDER_ID_RE.test(entry.orderId)) throw new Error('not an order id');
    const before = Object.prototype.hasOwnProperty.call(data.orders, entry.orderId) ? data.orders[entry.orderId] : undefined;
    const allowed = before === undefined ? ['received', 'refused'] : isKnownState(before.state) ? NEXT[before.state] : [];
    if (!allowed.includes(entry.state)) throw new Error(`order log: ${before?.state ?? 'a new order'} -> ${entry.state} is not a step`);
    if (before?.nonce !== undefined && entry.nonce !== before.nonce) throw new Error('order log: the nonce of an order never changes');
    const now = this.now();
    const next: OrderLogEntry = { ...entry };
    // A used nonce stays used, whatever the caller leaves out.
    if (before?.nonceUsedAt !== undefined) next.nonceUsedAt = before.nonceUsedAt;
    if (next.state === 'applying' && next.nonceUsedAt === undefined) {
      if (next.nonce === undefined || Object.values(data.orders).some((e) => e.orderId !== next.orderId && e.nonce === next.nonce && e.nonceUsedAt !== undefined)) throw new Error('order log: the nonce was used before');
      next.nonceUsedAt = now;
    }
    if (['applied', 'refused', 'over'].includes(next.state)) next.endedAt ??= now;
    const orders: Record<string, OrderLogEntry> = {};
    for (const e of Object.values(data.orders)) if (!this.old(e, now)) orders[e.orderId] = e;
    orders[next.orderId] = next;
    if (foreign) this.keepAside('other-join');
    this.save({ ...data, orders });
    return next;
  }

  /** Long past any use. An order whose effect may exist never is. */
  private old(e: OrderLogEntry, now: number): boolean {
    if (e.endedAt !== undefined && ['applied', 'refused', 'over'].includes(e.state)) return now - e.endedAt > ORDER_KEEP_MS;
    return e.state === 'received' && e.expiresAt !== undefined && now - e.expiresAt > ORDER_KEEP_MS;
  }
}
