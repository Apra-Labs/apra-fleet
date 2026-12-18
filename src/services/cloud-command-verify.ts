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
 *    malformed, unknown_kid, bad_signature, wrong_workspace, wrong_device,
 *    unknown_project, stale_generation, clock_skew, expired, expiry_too_long,
 *    replay, unknown_command, unsupported_version, bad_args.
 *  - Nonces are kept until expiresAt + 60 s and recorded only once every
 *    check passed.
 *
 * Logging: never the args or the signature; only the refusal code, the
 * requestId and the cmd (sanitised, since they are untrusted until verified).
 */
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { logSafe } from './cloud-http.js';

export const CLOCK_SKEW_MS = 60_000;
export const MAX_LIFETIME_MS = 5 * 60_000;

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

export type RefusalCode =
  | 'malformed'
  | 'unknown_kid'
  | 'bad_signature'
  | 'wrong_workspace'
  | 'wrong_device'
  | 'unknown_project'
  | 'stale_generation'
  | 'clock_skew'
  | 'expired'
  | 'expiry_too_long'
  | 'replay'
  | 'unknown_command'
  | 'unsupported_version'
  | 'bad_args';

export type VerifyResult = { ok: true; command: CommandBody } | { ok: false; code: RefusalCode };

/** Durable replay cache. `add` must persist before it returns, and throw when it cannot. */
export interface NonceStore {
  /** True when the nonce was accepted before and is still kept; also true when the store cannot prove otherwise. */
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
    const spki = Buffer.from(k.publicKey, 'base64');
    if (spki.length === 0 || kidOf(spki) !== k.kid) continue;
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

export interface CommandVerifierDeps {
  /** The device's current key set (pinned at join, replaced by bootstrap). Read on every verify. */
  keys(): CommandKey[];
  workspaceId: string;
  deviceId: string;
  /** projectId -> the supervisor generation this device holds (the projects it supervises). */
  supervised(): Record<string, number>;
  now(): number;
  nonces: NonceStore;
  commands: CommandRegistry;
  /** One line per refusal: code, requestId and cmd only. */
  log?(msg: string): void;
}

export interface CommandVerifier {
  verifyCommand(payload: unknown): VerifyResult;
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

  function verifyCommand(payload: unknown): VerifyResult {
    if (!isObj(payload) || !isObj(payload.body) || typeof payload.sig !== 'string' || typeof payload.kid !== 'string') {
      return refuse('malformed', payload);
    }
    const raw = payload.body;
    if (typeof raw.requestId !== 'string' || raw.requestId.length === 0
      || typeof raw.nonce !== 'string' || raw.nonce.length === 0
      || !Number.isInteger(raw.issuedAt) || !Number.isInteger(raw.expiresAt)) {
      return refuse('malformed', payload);
    }
    let bytes: Buffer;
    try {
      bytes = Buffer.from(canonicalJson(raw), 'utf8');
    } catch {
      return refuse('malformed', payload);
    }
    const body = raw as unknown as CommandBody;
    const key = acceptCommandKeys(deps.keys()).get(payload.kid);
    if (!key || body.kid !== payload.kid) return refuse('unknown_kid', payload);
    let good = false;
    try {
      good = cryptoVerify('sha256', bytes, { key, dsaEncoding: 'der' }, Buffer.from(payload.sig, 'base64'));
    } catch {
      good = false;
    }
    if (!good) return refuse('bad_signature', payload);
    if (body.workspaceId !== deps.workspaceId) return refuse('wrong_workspace', payload);
    if (body.targetDeviceId !== deps.deviceId) return refuse('wrong_device', payload);
    const supervised = deps.supervised();
    if (typeof body.projectId !== 'string' || !own(supervised, body.projectId)) return refuse('unknown_project', payload);
    if (body.generation !== supervised[body.projectId]) return refuse('stale_generation', payload);
    const now = deps.now();
    if (body.issuedAt > now + CLOCK_SKEW_MS) return refuse('clock_skew', payload);
    if (body.expiresAt + CLOCK_SKEW_MS < now) return refuse('expired', payload);
    if (body.expiresAt <= body.issuedAt || body.expiresAt - body.issuedAt > MAX_LIFETIME_MS) return refuse('expiry_too_long', payload);
    if (deps.nonces.has(body.nonce, now)) return refuse('replay', payload);
    const versions = typeof body.cmd === 'string' && own(deps.commands, body.cmd) ? deps.commands[body.cmd] : undefined;
    if (!versions) return refuse('unknown_command', payload);
    const entry = typeof body.v === 'number' && own(versions, body.v) ? versions[body.v] : undefined;
    if (!entry) return refuse('unsupported_version', payload);
    if (entry.validate(body.args) !== undefined) return refuse('bad_args', payload);
    // Recorded (durably) only once every check passed. A store that cannot
    // persist refuses: running a command whose nonce is not recorded would
    // reopen the replay window after a restart.
    try {
      deps.nonces.add(body.nonce, body.expiresAt + CLOCK_SKEW_MS, now);
    } catch {
      return refuse('replay', payload);
    }
    return { ok: true, command: body };
  }

  return { verifyCommand };
}

export type DispatchResult<R = unknown> =
  | { ok: true; command: CommandBody; result: R | undefined }
  | { ok: false; code: RefusalCode };

/**
 * The command hook: runs a command's handler only after it verified. A
 * refused command is never run. No transport calls this yet.
 */
export async function dispatchVerifiedCommand(verifier: CommandVerifier, commands: CommandRegistry, payload: unknown): Promise<DispatchResult> {
  const v = verifier.verifyCommand(payload);
  if (!v.ok) return v;
  const entry = commands[v.command.cmd]?.[v.command.v];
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
