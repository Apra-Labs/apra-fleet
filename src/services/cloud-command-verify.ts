/**
 * Device-side verification of signed cloud-to-device commands
 * (cloud contract: docs/api-contract.md "Signed commands").
 *
 * Pure: the key set, the clock, the nonce store, the supervised projects and
 * the command registry are all injected. Node's built-in crypto only.
 *
 * Contract summary (the contract wins over this comment):
 *  - Keys: [{kid, alg: "ES256", publicKey}], publicKey = SPKI DER, standard
 *    base64; kid = base64url (no padding) SHA-256 of the SPKI DER. A key whose
 *    kid does not recompute, whose alg is not ES256, or that does not parse
 *    is ignored.
 *  - Payload: {body, sig, kid}. body = {cmd, v, args, requestId, workspaceId,
 *    projectId, targetDeviceId, generation, issuedAt, expiresAt, nonce, kid}.
 *    The signed bytes are the UTF-8 of the RFC 8785 (JCS) canonical JSON of
 *    body; sig is ECDSA P-256 / SHA-256, DER-encoded, standard base64.
 *  - Refusal codes, in order (the first failing check names the code):
 *    malformed, unknown_kid, bad_signature, wrong_command_id, wrong_workspace,
 *    wrong_device,
 *    unknown_project, stale_generation, clock_skew, expired, expiry_too_long,
 *    replay_store_unavailable / replay, unknown_command, unsupported_version,
 *    bad_args. replay_store_unavailable: the replay cache cannot be read or
 *    written, so no command can be shown to be new (fail closed).
 *  - wrong_command_id: the envelope's msg_id is not commandIdOf(body). The
 *    msg_id is not signed, and a command's result is posted under it, so a
 *    relabelled command must be found before any refusal that is reported.
 *    malformed, unknown_kid, bad_signature, wrong_command_id and replay are
 *    only ever logged, never reported to the cloud.
 *  - unknown_kid (a well-formed payload whose kid is not in the key set)
 *    triggers one authenticated bootstrap re-read of the keys, at most once
 *    per KEY_REFRESH_INTERVAL_MS, then the payload is verified again. A key
 *    is never taken from the command itself.
 *  - Nonces are kept until expiresAt + 60 s and recorded only once every
 *    check passed.
 *  - Signatures: DER, strict standard base64. High-S signatures are accepted
 *    (the contract has no low-S rule and the cloud's signer does not
 *    normalise), so a signature is malleable: nothing may ever be keyed on
 *    the signature bytes; replay is keyed on the signed nonce.
 *
 * Sprint orders (contract "Sprint orders") are verified by verifyOrder: the
 * same checks and codes in the same order, but issuedBy is required (part of
 * malformed), each cmd has its own lifetime, only ORDER_REGISTRY is looked at,
 * and the nonce is only looked up: it counts as used when the order is
 * applied. The two registries never mix, so a live command is never taken as
 * an order, nor an order as a live command.
 *
 * Member orders (contract "Member orders") are verified by verifyMemberOrder:
 * the checks of a sprint order without a project, with an id text of their own,
 * and last of all the order number (order_superseded).
 *
 * Logging: never the args or the signature; only the refusal code, the
 * requestId and the cmd (sanitised, since they are untrusted until verified).
 */
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { logSafe } from './cloud-http.js';
import { addMemberV1Args, removeMemberV1Args, type AddMemberArgs, type MemberOrderCmd, type RemoveMemberArgs } from './cloud-member-order-args.js';

export const CLOCK_SKEW_MS = 60_000;
export const MAX_LIFETIME_MS = 5 * 60_000;
/** At most one key refresh (bootstrap re-read) per this interval, whatever the unknown kids sent. */
export const KEY_REFRESH_INTERVAL_MS = 10 * 60_000;

/** A key as the cloud advertises it in the join and bootstrap responses. */
export interface CommandKey {
  kid: string;
  alg: string;
  /** SPKI DER, standard base64. */
  publicKey: string;
}

export interface CommandBody {
  cmd: string;
  v: number;
  args: unknown;
  requestId: string;
  workspaceId: string;
  projectId: string;
  targetDeviceId: string;
  generation: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  kid: string;
}

/** Who gave a sprint order. */
export type OrderIssuer = { type: 'user' } | { type: 'device'; deviceId: string };
export type OrderCmd = 'startSprint' | 'stopSprint';
export type OrderBody = CommandBody & { cmd: OrderCmd; issuedBy: OrderIssuer };

export type RefusalCode =
  | 'malformed'
  | 'unknown_kid'
  | 'bad_signature'
  | 'wrong_command_id'
  | 'wrong_workspace'
  | 'wrong_device'
  | 'unknown_project'
  | 'stale_generation'
  | 'clock_skew'
  | 'expired'
  | 'expiry_too_long'
  | 'replay_store_unavailable'
  | 'replay'
  | 'unknown_command'
  | 'unsupported_version'
  | 'bad_args'
  | 'order_superseded';

export type VerifyResult = { ok: true; command: CommandBody } | { ok: false; code: RefusalCode };

/** Thrown by NonceStore.add when the nonce is already recorded (by another store on the same file): a replay. */
export class NonceReplayedError extends Error {
  constructor() { super('nonce already recorded'); this.name = 'NonceReplayedError'; }
}

/** Durable replay cache. `add` must persist before it returns, and throw when it cannot. */
export interface NonceStore {
  /** False while the cache cannot be read or trusted (every command is then refused as replay_store_unavailable). */
  available(now: number): boolean;
  /** True when the nonce was accepted before and is still kept. */
  has(nonce: string, now: number): boolean;
  /** Records an accepted nonce, kept until `keepUntil` (epoch ms). Throws when it cannot be persisted. */
  add(nonce: string, keepUntil: number, now: number): void;
}

/** Returns the offending field, or undefined when the args are valid. */
export type ArgsValidator = (args: unknown) => string | undefined;

export interface CommandHandlerEntry<R = unknown> {
  validate: ArgsValidator;
  /** Runs a verified command. Absent: the command is verified but this device does nothing with it yet. */
  run?(args: unknown, command: CommandBody): R | Promise<R>;
}

/** cmd -> version -> entry. */
export type CommandRegistry = Record<string, Record<number, CommandHandlerEntry>>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: object, k: string | number) => Object.prototype.hasOwnProperty.call(o, k);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * RFC 8785 (JCS) canonical JSON. Numbers use the ECMAScript number-to-string
 * rules (JSON.stringify: -0 is "0", 1e21 is "1e+21"); strings use the
 * JSON.stringify escaping (the JCS rules); object keys sort by UTF-16 code
 * units (the default Array sort). Throws on a non-finite number, a lone
 * surrogate, or anything that is not plain JSON data.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (LONE_SURROGATE.test(value)) throw new Error('lone surrogate');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObj(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new Error('not a plain object');
    return `{${Object.keys(value)
      .sort()
      .map((k) => {
        if (LONE_SURROGATE.test(k)) throw new Error('lone surrogate');
        return `${JSON.stringify(k)}:${canonicalJson(value[k])}`;
      })
      .join(',')}}`;
  }
  throw new Error(`cannot canonicalise ${typeof value}`);
}

/**
 * Strict standard base64 (RFC 4648 section 4, padded): the url alphabet,
 * whitespace, junk characters, missing padding and non-zero pad bits are
 * refused, so one byte string has exactly one accepted spelling. null when
 * the input is not that.
 */
export function strictBase64(s: unknown): Buffer | null {
  if (typeof s !== 'string' || s.length === 0 || s.length % 4 !== 0) return null;
  const b = Buffer.from(s, 'base64');
  return b.length > 0 && b.toString('base64') === s ? b : null;
}

export function kidOf(spki: Buffer): string {
  return createHash('sha256').update(spki).digest('base64url');
}

/**
 * The usable keys of an advertised list: ES256 only, kid recomputed from the
 * SPKI, and the key must parse. Anything else is dropped (never trusted).
 */
export function acceptCommandKeys(keys: unknown): Map<string, KeyObject> {
  const out = new Map<string, KeyObject>();
  if (!Array.isArray(keys)) return out;
  for (const k of keys) {
    if (!isObj(k) || k.alg !== 'ES256' || typeof k.kid !== 'string' || typeof k.publicKey !== 'string') continue;
    const spki = strictBase64(k.publicKey);
    if (!spki || kidOf(spki) !== k.kid) continue;
    try {
      const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') continue;
      out.set(k.kid, key);
    } catch { /* unparseable: ignored */ }
  }
  return out;
}

/** The well-formed entries of an advertised list, as stored (raw fields only). */
export function validCommandKeys(keys: unknown): CommandKey[] {
  const ok = acceptCommandKeys(keys);
  if (!Array.isArray(keys)) return [];
  return keys.filter((k): k is CommandKey => isObj(k) && typeof k.kid === 'string' && ok.has(k.kid))
    .map((k) => ({ kid: k.kid, alg: k.alg, publicKey: k.publicKey }));
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The first 128 bits of SHA-256 over `kind` and the parts joined by line
 * feeds, as 26 Crockford base32 digits. null when a part is not a string or
 * holds a line feed (two bodies could then share one id).
 */
function signedIdOf(kind: string, parts: unknown[]): string | null {
  if (!parts.every((x) => typeof x === 'string' && !x.includes('\n'))) return null;
  const digest = createHash('sha256').update([kind, ...parts].join('\n'), 'utf8').digest('hex');
  let n = BigInt(`0x${digest.slice(0, 32)}`);
  let out = '';
  for (let i = 0; i < 26; i++) { out = CROCKFORD[Number(n & 31n)] + out; n >>= 5n; }
  return out;
}

/** The id the cloud gives a command or a sprint order. */
export function commandIdOf(body: { workspaceId?: unknown; projectId?: unknown; requestId?: unknown }): string | null {
  return signedIdOf('supervisor-command', [body.workspaceId, body.projectId, body.requestId]);
}

/** The id the cloud gives a member order: never one of a command or a sprint order. */
export function memberOrderIdOf(body: { workspaceId?: unknown; memberId?: unknown; requestId?: unknown }): string | null {
  return signedIdOf('member-order', [body.workspaceId, body.memberId, body.requestId]);
}

/** What every kind of signed payload is checked against. */
interface VerifyBase {
  /** The device's current key set (pinned at join, replaced by bootstrap). Read on every verify. */
  keys(): CommandKey[];
  workspaceId: string;
  deviceId: string;
  /** projectId -> the supervisor generation this device holds (the projects it supervises). */
  supervised(): Record<string, number>;
  now(): number;
}

interface VerifySpec {
  nonces: Pick<NonceStore, 'available' | 'has'>;
  commands: CommandRegistry;
  /** Longest expiresAt - issuedAt for a cmd. */
  maxLifetimeMs(cmd: unknown): number;
  /** An order names who gave it. */
  issuer: boolean;
  /** Takes member orders: for a payload whose cmd is one, there is no project, and the order number is checked last. */
  member?: { highestOrderNo(memberId: string): number | undefined };
}

type Inner = { ok: true; command: CommandBody } | { ok: false; code: RefusalCode; refreshable?: boolean; field?: string };

const isIssuer = (v: unknown): v is OrderIssuer => {
  if (!isObj(v)) return false;
  const n = Object.keys(v).length;
  return (v.type === 'user' && n === 1) || (v.type === 'device' && n === 2 && typeof v.deviceId === 'string' && v.deviceId.length > 0);
};

/** Every check of the contract, in its order; records nothing. */
function verifySigned(payload: unknown, msgId: unknown, deps: VerifyBase, spec: VerifySpec): Inner {
  const refuse = (code: RefusalCode): Inner => ({ ok: false, code });
  if (!isObj(payload) || !isObj(payload.body) || typeof payload.sig !== 'string' || typeof payload.kid !== 'string') return refuse('malformed');
  const raw = payload.body;
  if (typeof raw.requestId !== 'string' || raw.requestId.length === 0
    || typeof raw.nonce !== 'string' || raw.nonce.length === 0
    || !Number.isInteger(raw.issuedAt) || !Number.isInteger(raw.expiresAt)
    || (spec.issuer && !isIssuer(raw.issuedBy))) {
    return refuse('malformed');
  }
  const member = spec.member !== undefined && isMemberOrderCmd(raw.cmd) ? spec.member : undefined;
  if (member && ((raw.issuedBy as OrderIssuer).type !== 'user' || typeof raw.memberId !== 'string'
    || !isObj(raw.args) || raw.args.memberId !== raw.memberId)) return refuse('malformed');
  let bytes: Buffer;
  try {
    bytes = Buffer.from(canonicalJson(raw), 'utf8');
  } catch {
    return refuse('malformed');
  }
  const body = raw as unknown as CommandBody;
  if (body.kid !== payload.kid) return { ok: false, code: 'unknown_kid', refreshable: false };
  const key = acceptCommandKeys(deps.keys()).get(payload.kid);
  if (!key) return { ok: false, code: 'unknown_kid', refreshable: true };
  const sig = strictBase64(payload.sig);
  let good = false;
  try {
    good = sig !== null && cryptoVerify('sha256', bytes, { key, dsaEncoding: 'der' }, sig);
  } catch {
    good = false;
  }
  if (!good) return refuse('bad_signature');
  const commandId = member ? memberOrderIdOf(raw) : commandIdOf(raw);
  if (commandId === null || msgId !== commandId) return refuse('wrong_command_id');
  if (body.workspaceId !== deps.workspaceId) return refuse('wrong_workspace');
  if (body.targetDeviceId !== deps.deviceId) return refuse('wrong_device');
  if (!member) {
    const supervised = deps.supervised();
    if (typeof body.projectId !== 'string' || !own(supervised, body.projectId)) return refuse('unknown_project');
    if (body.generation !== supervised[body.projectId]) return refuse('stale_generation');
  }
  const now = deps.now();
  if (body.issuedAt > now + CLOCK_SKEW_MS) return refuse('clock_skew');
  if (body.expiresAt + CLOCK_SKEW_MS < now) return refuse('expired');
  if (body.expiresAt <= body.issuedAt || body.expiresAt - body.issuedAt > spec.maxLifetimeMs(body.cmd)) return refuse('expiry_too_long');
  if (!spec.nonces.available(now)) return refuse('replay_store_unavailable');
  if (spec.nonces.has(body.nonce, now)) return refuse('replay');
  const versions = typeof body.cmd === 'string' && own(spec.commands, body.cmd) ? spec.commands[body.cmd] : undefined;
  if (!versions) return refuse('unknown_command');
  const entry = typeof body.v === 'number' && own(versions, body.v) ? versions[body.v] : undefined;
  if (!entry) return refuse('unsupported_version');
  const field = entry.validate(body.args);
  if (field !== undefined) return { ok: false, code: 'bad_args', field };
  if (member) {
    let highest: number;
    try { highest = member.highestOrderNo(raw.memberId as string) ?? 0; } catch { return refuse('replay_store_unavailable'); }
    if ((body.args as { orderNo: number }).orderNo <= highest) return refuse('order_superseded');
  }
  return { ok: true, command: body };
}

export interface CommandVerifierDeps extends VerifyBase {
  nonces: NonceStore;
  commands: CommandRegistry;
  /**
   * Re-reads the keys from an authenticated bootstrap response (and stores
   * them); called on unknown_kid at most once per KEY_REFRESH_INTERVAL_MS.
   * Resolves false (or throws) when the read failed. Absent: no refresh.
   */
  refreshKeys?(): Promise<boolean>;
  /** One line per refusal: code, requestId and cmd only. */
  log?(msg: string): void;
}

export interface CommandVerifier {
  /**
   * Verifies a signed command payload that came in the envelope `msgId`; on
   * unknown_kid it may refresh the keys once and verify again.
   */
  verifyCommand(payload: unknown, msgId: unknown): Promise<VerifyResult>;
  /** The registry the verifier validated against (dispatch runs handlers from this one only). */
  readonly commands: CommandRegistry;
}

export function createCommandVerifier(deps: CommandVerifierDeps): CommandVerifier {
  function refuse(code: RefusalCode, payload: unknown): VerifyResult {
    if (deps.log) {
      const body = isObj(payload) && isObj(payload.body) ? payload.body : {};
      const rid = typeof body.requestId === 'string' ? logSafe(body.requestId.slice(0, 128)) : '-';
      const cmd = typeof body.cmd === 'string' ? logSafe(body.cmd.slice(0, 64)) : '-';
      deps.log(`cloud command refused: ${code} (requestId ${rid}, cmd ${cmd})`);
    }
    return { ok: false, code };
  }

  const spec: VerifySpec = { nonces: deps.nonces, commands: deps.commands, maxLifetimeMs: () => MAX_LIFETIME_MS, issuer: false };

  /** Logs nothing, so a refreshed retry logs only its final answer. */
  function verifyOnce(payload: unknown, msgId: unknown): Inner {
    const r = verifySigned(payload, msgId, deps, spec);
    if (!r.ok) return r;
    const body = r.command;
    const now = deps.now();
    // Recorded (durably) only once every check passed. A store that cannot
    // persist refuses: running a command whose nonce is not recorded would
    // reopen the replay window after a restart.
    try {
      deps.nonces.add(body.nonce, body.expiresAt + CLOCK_SKEW_MS, now);
    } catch (err) {
      return { ok: false, code: err instanceof NonceReplayedError ? 'replay' : 'replay_store_unavailable' };
    }
    return r;
  }

  /** When the last refresh was started (in memory: one verifier per process; see createDeviceCommandVerifier). */
  let lastRefreshAt: number | null = null;

  async function verifyCommand(payload: unknown, msgId: unknown): Promise<VerifyResult> {
    let r = verifyOnce(payload, msgId);
    if (!r.ok && r.refreshable && deps.refreshKeys) {
      const now = deps.now();
      if (lastRefreshAt === null || now - lastRefreshAt >= KEY_REFRESH_INTERVAL_MS || now < lastRefreshAt) {
        lastRefreshAt = now;
        let refreshed = false;
        try { refreshed = await deps.refreshKeys(); } catch { refreshed = false; }
        if (refreshed) r = verifyOnce(payload, msgId);
      }
    }
    if (r.ok) return r;
    return refuse(r.code, payload);
  }

  return { verifyCommand, commands: deps.commands };
}

export type DispatchResult<R = unknown> =
  | { ok: true; command: CommandBody; result: R | undefined }
  | { ok: false; code: RefusalCode };

/**
 * The command hook: runs a command's handler only after it verified. A
 * refused command is never run. `msgId` is the envelope's msg_id. No transport calls this yet.
 */
export async function dispatchVerifiedCommand(verifier: CommandVerifier, payload: unknown, msgId: unknown): Promise<DispatchResult> {
  const v = await verifier.verifyCommand(payload, msgId);
  if (!v.ok) return v;
  // The verifier's own registry: the handler that runs is the one whose validator just passed.
  const entry = verifier.commands[v.command.cmd]?.[v.command.v];
  const result = entry?.run ? await entry.run(v.command.args, v.command) : undefined;
  return { ok: true, command: v.command, result };
}

/** generateSprintName v1 args: {projectId, beads: [{id, title, type?, priority?}] (1-100, titles at most 200)}. */
export function generateSprintNameV1Args(args: unknown): string | undefined {
  if (!isObj(args)) return 'args';
  for (const k of Object.keys(args)) if (k !== 'projectId' && k !== 'beads') return k;
  if (typeof args.projectId !== 'string' || args.projectId.length === 0) return 'projectId';
  if (!Array.isArray(args.beads) || args.beads.length < 1 || args.beads.length > 100) return 'beads';
  for (const [i, b] of args.beads.entries()) {
    if (!isObj(b)) return `beads.${i}`;
    for (const k of Object.keys(b)) if (!['id', 'title', 'type', 'priority'].includes(k)) return `beads.${i}.${k}`;
    if (typeof b.id !== 'string' || b.id.length === 0) return `beads.${i}.id`;
    if (typeof b.title !== 'string' || b.title.length > 200) return `beads.${i}.title`;
    if (b.type !== undefined && typeof b.type !== 'string') return `beads.${i}.type`;
    if (b.priority !== undefined && !Number.isInteger(b.priority)) return `beads.${i}.priority`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Sprint orders
// ---------------------------------------------------------------------------

const HOUR_MS = 60 * 60_000;
/**
 * How long each order may be valid (contract "Sprint orders"). Also of the
 * orders that are not available yet, so one of those is unknown_command.
 */
export const ORDER_LIFETIME_MS: Readonly<Record<string, number>> = Object.freeze({
  startSprint: 24 * HOUR_MS,
  stopSprint: 72 * HOUR_MS,
  answerQuestion: 72 * HOUR_MS,
  changeItems: 72 * HOUR_MS,
  pauseSprint: HOUR_MS,
  resumeSprint: HOUR_MS,
});

export interface OrderMember { id: string; name: string }
export interface StopSprintArgs { runId: string; orderNo: number }
export interface StartSprintArgs extends StopSprintArgs {
  items: string[];
  members: OrderMember[];
  roles: Record<string, OrderMember[]>;
  repositoryId: string;
  repositoryUrl: string;
  base: string;
  branch: string;
  goal?: string;
  limits: { budgetUsd?: number; maxCycles?: number };
  phases?: { regression: 'run' | 'skip' };
  requirementsFile?: string;
  /** Start although the last start of an item failed. For this order only. */
  retryFailed?: true;
}

const ORDER_ID_FIELD_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ORDER_MEMBERS = 95;
/** The most a signed order body holds. */
const MAX_ORDER_BODY_BYTES = 64 * 1024;
const isId = (v: unknown): boolean => typeof v === 'string' && ORDER_ID_FIELD_RE.test(v);
const isRef = (v: unknown): boolean => typeof v === 'string' && v.length <= 200 && /^[A-Za-z0-9._/-]+$/.test(v) && !/^[-/]/.test(v) && !v.includes('..');
const unknownField = (o: Record<string, unknown>, known: readonly string[]): string | undefined => Object.keys(o).find((k) => !known.includes(k));

function orderMembersField(v: unknown, min: number, at: string): string | undefined {
  if (!Array.isArray(v) || v.length < min || v.length > MAX_ORDER_MEMBERS) return at;
  for (const [i, m] of v.entries()) {
    if (!isObj(m) || unknownField(m, ['id', 'name']) !== undefined || !isId(m.id)
      || typeof m.name !== 'string' || m.name.length < 1 || m.name.length > 200) return `${at}.${i}`;
  }
  return undefined;
}

/** stopSprint v1 args: {runId, orderNo}. */
export function stopSprintV1Args(args: unknown): string | undefined {
  if (!isObj(args)) return 'args';
  const extra = unknownField(args, ['runId', 'orderNo']);
  if (extra !== undefined) return extra;
  if (!isId(args.runId)) return 'runId';
  return Number.isSafeInteger(args.orderNo) && (args.orderNo as number) >= 1 ? undefined : 'orderNo';
}

const START_FIELDS = ['runId', 'orderNo', 'items', 'members', 'roles', 'repositoryId', 'repositoryUrl', 'base', 'branch', 'goal', 'limits', 'phases', 'requirementsFile', 'retryFailed'];

/**
 * startSprint v1 args, exactly as the contract gives them. The stricter rules
 * of this device (known members, project, repository, branches) are not here
 * but in cloud-order-map.ts, with codes of their own.
 */
export function startSprintV1Args(args: unknown): string | undefined {
  if (!isObj(args)) return 'args';
  if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ORDER_BODY_BYTES) return 'args';
  const extra = unknownField(args, START_FIELDS);
  if (extra !== undefined) return extra;
  const common = stopSprintV1Args({ runId: args.runId, orderNo: args.orderNo });
  if (common !== undefined) return common;
  if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 100
    || !args.items.every((i) => typeof i === 'string' && i.length <= 200 && /^[A-Za-z0-9._-]+$/.test(i) && !i.startsWith('-'))) return 'items';
  const members = orderMembersField(args.members, 1, 'members');
  if (members !== undefined) return members;
  if (!isObj(args.roles)) return 'roles';
  for (const [role, list] of Object.entries(args.roles)) {
    if (!/^[a-z][a-z_-]{0,63}$/.test(role)) return 'roles';
    const bad = orderMembersField(list, 0, `roles.${role}`);
    if (bad !== undefined) return bad;
  }
  if (!isId(args.repositoryId)) return 'repositoryId';
  if (typeof args.repositoryUrl !== 'string' || args.repositoryUrl.length > 2048 || !/^[A-Za-z0-9][^\s\p{Cc}]*$/u.test(args.repositoryUrl)
    || /^[^/]*:\/\/[^/]*@/.test(args.repositoryUrl)) return 'repositoryUrl';
  if (!isRef(args.base)) return 'base';
  if (!isRef(args.branch)) return 'branch';
  if (args.goal !== undefined && (typeof args.goal !== 'string' || !/^P[1-3](\/P[1-3]){0,2}$/.test(args.goal))) return 'goal';
  if (!isObj(args.limits) || unknownField(args.limits, ['budgetUsd', 'maxCycles']) !== undefined) return 'limits';
  const { budgetUsd, maxCycles } = args.limits;
  if (budgetUsd !== undefined && !(typeof budgetUsd === 'number' && Number.isFinite(budgetUsd) && budgetUsd >= 0)) return 'limits.budgetUsd';
  if (maxCycles !== undefined && !(Number.isSafeInteger(maxCycles) && (maxCycles as number) >= 1)) return 'limits.maxCycles';
  if (args.phases !== undefined && (!isObj(args.phases) || unknownField(args.phases, ['regression']) !== undefined
    || (args.phases.regression !== 'run' && args.phases.regression !== 'skip'))) return 'phases';
  if (args.retryFailed !== undefined && args.retryFailed !== true) return 'retryFailed';
  const file = args.requirementsFile;
  if (file !== undefined && (typeof file !== 'string' || file.length < 1 || file.length > 500
    || /[\\:\p{Cc}]/u.test(file) || /^[-/]/.test(file) || file.split('/').includes('..'))) return 'requirementsFile';
  return undefined;
}

/** The orders this device knows, apart from every live command. */
export const ORDER_REGISTRY: CommandRegistry = Object.freeze({
  startSprint: { 1: { validate: startSprintV1Args } },
  stopSprint: { 1: { validate: stopSprintV1Args } },
});

export interface OrderVerifyContext extends VerifyBase {
  /** The nonces of the orders applied here (the order log). Looked up only, never written. */
  nonces: Pick<NonceStore, 'available' | 'has'>;
}

export type OrderVerifyResult =
  | { ok: true; order: OrderBody }
  /** `field`: the argument that does not fit (bad_args). */
  | { ok: false; code: RefusalCode; field?: string };

/**
 * Verifies one signed sprint order that the cloud listed as `orderId`. Changes
 * nothing and logs nothing: the caller re-reads its state, reports or logs.
 */
export function verifyOrder(payload: unknown, orderId: unknown, ctx: OrderVerifyContext): OrderVerifyResult {
  const r = verifySigned(payload, orderId, ctx, {
    nonces: ctx.nonces,
    commands: ORDER_REGISTRY,
    maxLifetimeMs: (cmd) => (typeof cmd === 'string' && own(ORDER_LIFETIME_MS, cmd) ? ORDER_LIFETIME_MS[cmd] : MAX_LIFETIME_MS),
    issuer: true,
  });
  if (r.ok) return { ok: true, order: r.command as OrderBody };
  return { ok: false, code: r.code, ...(r.field !== undefined ? { field: r.field } : {}) };
}

// ---------------------------------------------------------------------------
// Member orders
// ---------------------------------------------------------------------------

/** How long each member order may wait before the device begins it. */
export const MEMBER_ORDER_LIFETIME_MS: Readonly<Record<MemberOrderCmd, number>> = Object.freeze({ addMember: 72 * HOUR_MS, removeMember: 24 * HOUR_MS });

export function isMemberOrderCmd(v: unknown): v is MemberOrderCmd {
  return v === 'addMember' || v === 'removeMember';
}

/** The member orders this device knows, apart from sprint orders and live commands. */
export const MEMBER_ORDER_REGISTRY: CommandRegistry = Object.freeze({
  addMember: { 1: { validate: addMemberV1Args } },
  removeMember: { 1: { validate: removeMemberV1Args } },
});

type MemberOrderBodyOf<C extends MemberOrderCmd, A> = Omit<CommandBody, 'projectId' | 'generation' | 'cmd' | 'args'>
  & { cmd: C; args: A; memberId: string; issuedBy: { type: 'user' } };
export type MemberOrderBody = MemberOrderBodyOf<'addMember', AddMemberArgs> | MemberOrderBodyOf<'removeMember', RemoveMemberArgs>;

export interface MemberOrderVerifyContext extends Omit<VerifyBase, 'supervised'> {
  /** The nonces of the member orders begun here. Looked up only, never written. */
  nonces: Pick<NonceStore, 'available' | 'has'>;
  /** The highest order number this device has begun for a member. Throws when it cannot be read. */
  highestOrderNo(memberId: string): number | undefined;
}

export type MemberOrderVerifyResult =
  | { ok: true; order: MemberOrderBody }
  | { ok: false; code: RefusalCode; field?: string };

/**
 * Verifies one signed member order that the cloud listed as `orderId` and that
 * has not begun here (one that has goes on from its own record and is never
 * verified again). Changes nothing and logs nothing.
 */
export function verifyMemberOrder(payload: unknown, orderId: unknown, ctx: MemberOrderVerifyContext): MemberOrderVerifyResult {
  const r = verifySigned(payload, orderId, { ...ctx, supervised: () => ({}) }, {
    nonces: ctx.nonces,
    commands: MEMBER_ORDER_REGISTRY,
    maxLifetimeMs: (cmd) => (isMemberOrderCmd(cmd) ? MEMBER_ORDER_LIFETIME_MS[cmd] : 0),
    issuer: true,
    member: { highestOrderNo: ctx.highestOrderNo },
  });
  if (r.ok) return { ok: true, order: r.command as unknown as MemberOrderBody };
  return { ok: false, code: r.code, ...(r.field !== undefined ? { field: r.field } : {}) };
}
