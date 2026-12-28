/**
 * What the member orders of this device leave on disk (cloud contract:
 * docs/api-contract.md "Member orders"), apart from the log of the sprint
 * orders, so that neither can damage the other:
 *  - cloud-member-orders.json: what became of every member order. The rules of
 *    the order log hold (cloud-order-log.ts): written before it is told, no
 *    step back once an effect may exist, bound to the join.
 *  - cloud-order-numbers.json: the highest order number begun, by workspace and
 *    member. A file of its own, so that a lost log does not lose it, and kept
 *    when the device joins again or the member is removed.
 * Both appear with the first member order, never before. Never in them: a
 * signature, a token, a login.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { writeAtomic } from './cloud-command-state.js';
import type { DeviceCredentials } from './cloud-joined.js';
import type { AddMemberArgs, MemberOrderCmd } from './cloud-member-order-args.js';
import { ORDER_ID_RE, OrderLogUnavailableError, SignedOrderLog, orderPast, type OrderLogDeps, type OrderLogKind } from './cloud-order-log.js';
import type { Reason } from './cloud-order-reasons.js';

export const CLOUD_MEMBER_ORDER_LOG_FILE = 'cloud-member-orders.json';
export const CLOUD_ORDER_NUMBERS_FILE = 'cloud-order-numbers.json';

export type MemberOrderStep = 'check' | 'checkout' | 'register' | 'git-sign-in' | 'backlog' | 'remove';

/** The body of a report (contract "Report"). */
export interface MemberOrderReport {
  state: 'received' | 'begun' | 'applied' | 'refused';
  step?: MemberOrderStep;
  waiting?: Reason;
  code?: string;
  message?: string;
  findings?: Reason[];
  onDevice?: boolean;
  workFolder?: string;
  madeByOrder?: boolean;
  notes?: string[];
}

export type MemberOrderState =
  /** Valid and waiting; nothing was done for it. */
  | 'received'
  /** The effect may exist: the record that everything goes on from. */
  | 'applying'
  | 'applied'
  | 'refused'
  /** Ended by the cloud. What this order had made is undone, or stays with the member. */
  | 'over';

/** A folder as the file system knows it (cloud-member-folder.ts, folderId): the same place with another one in it is seen. */
export type FolderId = string;

export interface MemberOrderEntry {
  orderId: string;
  memberId: string;
  /** Absent for an order whose content was refused. */
  cmd?: MemberOrderCmd;
  orderNo?: number;
  issuedAt?: number;
  expiresAt?: number;
  nonce?: string;
  state: MemberOrderState;
  nonceUsedAt?: number;
  receivedAt: number;
  endedAt?: number;
  /** What the cloud was told last, as it was. Sent again after a crash. */
  told?: MemberOrderReport;
  /** An end state the cloud has, or does not want any more. */
  reported: boolean;
  /** The cloud did not accept the last report (400): the same one is never sent again. */
  notTaken?: true;
  /** A begun removal that could not go on: it gave up its turn, and orders for other members in other folders pass it. */
  waits?: true;

  // Written with `applying`: all that is needed to go on without the order.
  /** SHA-256 of the canonical JSON of the verified {body, sig, kid}. */
  hash?: string;
  /** Of addMember. It holds the id of the secret, never a value. */
  add?: AddMemberArgs;
  /** The id of the member in the registry of this device. */
  localId?: string;
  /** The folder of the member with every link resolved. */
  workFolder?: string;
  deleteFolder?: boolean;

  /** The 200 to `begun`: nothing is changed before it. */
  begunAt?: number;
  /** Of addMember: the folder beside the target that the checkout goes to first. */
  temp?: string;
  /** Set before the complete checkout is moved to its place: which folder it is. */
  placing?: FolderId;
  /** An empty folder was there before; put back when the creation is undone. */
  emptyBefore?: true;
  /** The checkout was there before this member: never undone. */
  reused?: true;
  notes?: string[];
  /** The member is in the registry (addMember), or was taken out of it (removeMember). */
  registered?: true;
  unregistered?: true;
  /** Of removeMember: the folder to delete. */
  folderId?: FolderId;
  /** The cloud ended the creation (its code): undone, or stopped at a safe point. */
  cloudEnded?: string;
  /** What it made could not be deleted yet; tried again. */
  left?: true;
  /** Why it was refused. */
  error?: { code: string; message: string };
}

const NEXT: OrderLogKind<MemberOrderEntry>['next'] = {
  received: ['received', 'applying', 'refused', 'applied', 'over'],
  applying: ['applying', 'applied', 'refused', 'over'],
  applied: ['applied'],
  refused: ['refused'],
  over: ['over'],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const MEMBER_ORDERS: OrderLogKind<MemberOrderEntry> = {
  next: NEXT,
  first: ['received', 'refused', 'applied'],
  ends: ['applied', 'refused', 'over'],
  readEntry(id, v) {
    if (!ORDER_ID_RE.test(id) || !isObj(v) || v.orderId !== id || typeof v.memberId !== 'string' || typeof v.state !== 'string' || typeof v.reported !== 'boolean') return null;
    for (const f of ['cmd', 'nonce', 'hash', 'localId', 'workFolder', 'temp', 'placing', 'folderId', 'cloudEnded']) if (v[f] !== undefined && typeof v[f] !== 'string') return null;
    for (const f of ['orderNo', 'issuedAt', 'expiresAt', 'nonceUsedAt', 'begunAt', 'endedAt']) if (v[f] !== undefined && !Number.isFinite(v[f])) return null;
    if (!Number.isFinite(v.receivedAt)) return null;
    // Without these nothing can go on from it: a lost record, and seen as one.
    if (v.state === 'applying' && !(typeof v.workFolder === 'string' && typeof v.hash === 'string' && (v.cmd === 'removeMember' || (v.cmd === 'addMember' && isObj(v.add))))) return null;
    return v as unknown as MemberOrderEntry;
  },
  // Something of it is still on the computer.
  old: (e, now) => !e.left && orderPast(e, now),
  damaged: (file) => `cloud member orders: the order log ${file} was damaged; a copy is kept beside it. An order that had begun and is not in it any more is only reported, never carried out again.`,
};

const dataFile = (name: string): string => path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, name);
export const cloudMemberOrderLogPath = (): string => dataFile(CLOUD_MEMBER_ORDER_LOG_FILE);
export const cloudOrderNumbersPath = (): string => dataFile(CLOUD_ORDER_NUMBERS_FILE);

/** The log of the member orders of one join. */
export class MemberOrderLog extends SignedOrderLog<MemberOrderEntry> {
  constructor(creds: Pick<DeviceCredentials, 'deviceId' | 'workspaceId'>, deps: OrderLogDeps = {}) {
    super(MEMBER_ORDERS, deps.file ?? cloudMemberOrderLogPath(), creds, deps);
  }
  ofMember(memberId: string): MemberOrderEntry[] {
    return this.all().filter((e) => e.memberId === memberId);
  }
}

/** Whether an order began here: its content is that of its own record from then on. */
export const hasBegunRecord = (e: MemberOrderEntry | undefined): boolean => e?.nonceUsedAt !== undefined;

/** The highest order number begun for each member of one workspace. */
export class OrderNumbers {
  constructor(private readonly workspaceId: string, private readonly file: string = cloudOrderNumbersPath(), private readonly write = (f: string, d: unknown) => writeAtomic(f, d, { flush: true })) {}

  private load(): Record<string, Record<string, number>> {
    let text: string;
    try { text = fs.readFileSync(this.file, 'utf-8'); } catch (err: any) {
      if (err?.code === 'ENOENT') return {};
      throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'the kept order numbers cannot be read');
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { raw = undefined; }
    const ok = isObj(raw) && raw.version === 1 && isObj(raw.highest)
      && Object.values(raw.highest).every((m) => isObj(m) && Object.values(m).every((n) => Number.isSafeInteger(n) && (n as number) >= 1));
    // Never guessed: a number that is lost could let an old order through.
    if (!ok) throw new OrderLogUnavailableError('damaged', 'the kept order numbers cannot be read');
    return (raw as { highest: Record<string, Record<string, number>> }).highest;
  }

  /** Throws OrderLogUnavailableError when it cannot be read. */
  highest(memberId: string): number | undefined {
    const mine = this.load()[this.workspaceId];
    return mine && Object.prototype.hasOwnProperty.call(mine, memberId) ? mine[memberId] : undefined;
  }

  /** On disk when this returns. False, and nothing written, when it is not above the number that is kept. */
  raise(memberId: string, orderNo: number): boolean {
    const all = this.load();
    if (orderNo <= (this.highest(memberId) ?? 0)) return false;
    try {
      this.write(this.file, { version: 1, highest: { ...all, [this.workspaceId]: { ...all[this.workspaceId], [memberId]: orderNo } } });
    } catch (err: any) { throw new OrderLogUnavailableError(String(err?.code ?? 'error'), 'the order numbers cannot be written'); }
    return true;
  }
}
