import path from 'node:path';
import {
  buildLiveInvocation,
  helperScriptAclWarning,
  helperScriptFiles,
  helperScriptWritableByOthers,
  LiveSecretError,
  runLiveSecret,
  type LiveToken,
} from './live-secret-runner.js';
import {
  credentialDataDir,
  credentialResolve,
  cloudSecretResolution,
  liveMemberExcludedByBoundText,
  lookupLiveSecret,
  readBoundSecret,
  type CredentialMeta,
  type LiveSecretRecord,
} from './credential-store.js';
import { getLiveSecretRefreshConfig } from './user-config.js';
import { jwtExpiry } from '../utils/jwt-expiry.js';
import { appendLogRecord } from '../utils/log-helpers.js';
import { secretStored } from '../utils/secret-stored.js';

/**
 * The orchestrator's in-memory cache of live secret tokens, keyed by name.
 *
 * - On access: while remaining > T the current token is handed off; from T on,
 *   or expired, a new one is minted and replaces it. T = min(refreshFraction x
 *   lifetime, refreshMaxSeconds), from config.json liveSecrets.*. A script is
 *   never run per request.
 * - Concurrent callers share one in-flight mint.
 * - After a failed mint the script is not run again until a backoff window has
 *   passed (10 s, doubling per consecutive failure, capped at 5 minutes).
 *   Inside the window every caller gets the failure again, without a run. A
 *   token that is below T but not yet expired is still served while the
 *   refresh keeps failing.
 * - A token the KB server rejects (HTTP 401) is dropped, and the KB gets one
 *   new mint, except when the rejected token replaced a rejected one: then the
 *   KB mints nothing more until a cool-down on the backoff schedule has passed
 *   since that token was minted (10 s, doubling per consecutive rejected mint,
 *   capped at 5 minutes). Other consumers mint as usual. A request the server
 *   accepts resets the count.
 * - Re-registering the live secret (a new script, program, args, bindings or
 *   created_at) starts a fresh entry: no cached token, no backoff. Updating a
 *   bound secret's value or the record's policy fields does not: the token
 *   stays cached until it is replaced.
 *
 * Process memory only, never a file. A restart means a new mint on next use.
 */

export const LIVE_BACKOFF_BASE_MS = 10_000;
export const LIVE_BACKOFF_MAX_MS = 5 * 60_000;

interface CacheEntry {
  fingerprint: string;
  token?: string;
  expiresAtMs?: number;
  refreshAtMs?: number;
  /** The script's expires_at for the cached token, as printed. */
  expiresAt?: string;
  /** exp of the cached token when it is a JWT, decoded locally. */
  jwtExp?: string | null;
  lastMintedAt?: string;
  lastMintedAtMs?: number;
  /** Consecutive minted tokens a server rejected, since one was last accepted. */
  rejectedMints: number;
  /** The KB mints no new token before this, after a replacement token was rejected too. */
  kbCoolDownUntilMs?: number;
  lastFailureAt?: string;
  lastFailureReason?: string;
  consecutiveFailures: number;
  backoffUntilMs?: number;
  inFlight?: Promise<LiveTokenDetail>;
}

/** A token and the expires_at its script printed for it, always from the same mint. */
export interface LiveTokenDetail {
  token: string;
  expiresAt: string;
  /** ISO time from which a caller that saved the token should replace it (expires_at minus T); absent when unknown. */
  refreshAt?: string;
}

const _entries = new Map<string, CacheEntry>();

function fingerprintOf(record: LiveSecretRecord): string {
  return JSON.stringify([record.inline, record.program, record.args, record.bindings, record.created_at]);
}

/** The entry for this name, replaced by a fresh one when the live secret was re-registered. */
function entryFor(name: string, record: LiveSecretRecord): CacheEntry {
  const fingerprint = fingerprintOf(record);
  let entry = _entries.get(name);
  if (!entry || entry.fingerprint !== fingerprint) {
    entry = { fingerprint, consecutiveFailures: 0, rejectedMints: 0 };
    _entries.set(name, entry);
  }
  return entry;
}

/**
 * The time a token should be replaced: expires_at minus T, in whole milliseconds, so
 * that a caller that keeps it as an ISO time has the same moment as this cache. A
 * token is due from that moment on (now >= refreshAt), for the cache and for callers.
 */
export function liveRefreshAt(
  obtainedAtMs: number,
  expiresAtMs: number,
  config: { refreshFraction: number; refreshMaxSeconds: number } = getLiveSecretRefreshConfig(),
): number {
  const lifetime = Math.max(0, expiresAtMs - obtainedAtMs);
  return Math.floor(expiresAtMs - Math.min(config.refreshFraction * lifetime, config.refreshMaxSeconds * 1000));
}

/** Backoff after the n-th consecutive failure (n >= 1). */
export function liveBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.min(Math.max(consecutiveFailures, 1) - 1, 16);
  return Math.min(LIVE_BACKOFF_MAX_MS, LIVE_BACKOFF_BASE_MS * 2 ** exponent);
}

function hasUnexpiredToken(entry: CacheEntry, nowMs: number): boolean {
  return entry.token !== undefined && entry.expiresAtMs !== undefined && nowMs < entry.expiresAtMs;
}

function cachedDetail(entry: CacheEntry): LiveTokenDetail {
  return {
    token: entry.token as string,
    expiresAt: entry.expiresAt as string,
    ...(entry.refreshAtMs !== undefined ? { refreshAt: new Date(entry.refreshAtMs).toISOString() } : {}),
  };
}

function backoffError(name: string, entry: CacheEntry): LiveSecretError {
  const retryAt = new Date(entry.backoffUntilMs ?? Date.now()).toISOString();
  return new LiveSecretError(
    name,
    'backoff',
    `the last run at ${entry.lastFailureAt} failed (${entry.lastFailureReason}); not run again until ${retryAt}`,
  );
}

/** Script-file helpers warned about (Windows ACL) in this process. */
const aclWarned = new Set<string>();

/**
 * Before every run of a script-file helper: on Linux/macOS a script (or its
 * folder) another user can write is refused (script-unsafe), because it runs
 * with the bound secrets in its environment. On Windows the ACL check is
 * best-effort: a warning in the fleet log, once per secret per process (the
 * CLI prints it at registration).
 */
function checkHelperScriptPermissions(record: LiveSecretRecord): void {
  if (record.inline !== undefined || !record.program) return;
  for (const file of helperScriptFiles(record.program, record.args ?? [])) {
    if (process.platform === 'win32') {
      if (aclWarned.has(record.name)) return;
      const warning = helperScriptAclWarning(file);
      if (warning) {
        aclWarned.add(record.name);
        appendLogRecord('warn', { tag: 'live-secret', msg: `live secret "${record.name}": ${warning}` });
      }
      continue;
    }
    const reason = helperScriptWritableByOthers(file);
    if (reason) throw new LiveSecretError(record.name, 'script-unsafe', reason);
  }
}

/**
 * Run the live secret's script once, with its bound secrets in env. Used by the
 * registration test and by the cache. A bound secret that has expired is still
 * used (the binding is to the name, not the value), with a warning in the log;
 * the warning goes to the log file only, so the CLI prints nothing extra.
 */
export async function mintLiveSecret(record: LiveSecretRecord): Promise<LiveToken> {
  const name = record.name;
  checkHelperScriptPermissions(record);
  const env: Record<string, string> = {};
  for (const { env: envName, secret } of record.bindings) {
    let bound: ReturnType<typeof readBoundSecret>;
    try {
      bound = readBoundSecret(secret);
    } catch {
      // The underlying message can quote ciphertext, so it is not repeated.
      throw new LiveSecretError(name, 'bound-secret-unreadable', `bound secret "${secret}" could not be read`);
    }
    if (bound.status !== 'ok') {
      throw new LiveSecretError(name, 'bound-secret-missing', `bound secret "${secret}" does not exist as a persistent static secret`);
    }
    if (bound.expiresAt && Date.now() > new Date(bound.expiresAt).getTime()) {
      appendLogRecord('warn', {
        tag: 'live-secret',
        msg: `live secret "${name}" used bound secret "${secret}", which expired at ${bound.expiresAt}. Update its value: apra-fleet secret --set ${secret}`,
      });
    }
    env[envName] = bound.value;
  }
  let invocation: ReturnType<typeof buildLiveInvocation>;
  try {
    invocation = buildLiveInvocation(record, process.platform);
  } catch (err) {
    throw new LiveSecretError(name, 'start-failed', `cannot launch: ${(err as Error).message}`);
  }
  // A fixed working folder, so a run from the CLI and a run in the server see
  // the same relative paths, and neither runs from an arbitrary folder.
  return runLiveSecret({ credential: name, invocation, env, cwd: path.resolve(credentialDataDir()) });
}

function startMint(name: string, record: LiveSecretRecord, entry: CacheEntry): Promise<LiveTokenDetail> {
  const run = mintLiveSecret(record)
    .then((minted) => {
      const obtainedAtMs = Date.now();
      const expiresAtMs = Date.parse(minted.expiresAt);
      entry.token = minted.token;
      entry.expiresAt = minted.expiresAt;
      entry.expiresAtMs = expiresAtMs;
      entry.refreshAtMs = liveRefreshAt(obtainedAtMs, expiresAtMs);
      entry.jwtExp = jwtExpiry(minted.token);
      entry.lastMintedAt = new Date(obtainedAtMs).toISOString();
      entry.lastMintedAtMs = obtainedAtMs;
      entry.consecutiveFailures = 0;
      entry.backoffUntilMs = undefined;
      secretStored();
      return cachedDetail(entry);
    }, (err: unknown) => {
      const failedAtMs = Date.now();
      // A non-runner error is not quoted: only the runner's reasons are known leak-free.
      const reason = err instanceof LiveSecretError ? err.reason : 'unexpected error while running the script';
      entry.consecutiveFailures += 1;
      entry.lastFailureAt = new Date(failedAtMs).toISOString();
      entry.lastFailureReason = reason;
      entry.backoffUntilMs = failedAtMs + liveBackoffMs(entry.consecutiveFailures);
      if (hasUnexpiredToken(entry, failedAtMs)) return cachedDetail(entry);
      throw err instanceof LiveSecretError ? err : new LiveSecretError(name, 'unexpected', reason);
    });
  const shared = run.finally(() => {
    if (entry.inFlight === shared) entry.inFlight = undefined;
  });
  entry.inFlight = shared;
  return shared;
}

/**
 * The token for live secret `name` with its expiry, from the cache or from one
 * mint shared by every concurrent caller. The two come from one mint, so a caller
 * that stores the expiry next to the token (a push to a member) cannot pair a token
 * with a later mint's expiry. Rejects with a LiveSecretError (leak-free) when the
 * script fails or is backing off.
 */
export function getLiveTokenDetail(name: string, record: LiveSecretRecord): Promise<LiveTokenDetail> {
  const entry = entryFor(name, record);
  if (entry.inFlight) return entry.inFlight;
  const nowMs = Date.now();
  if (entry.token !== undefined && entry.refreshAtMs !== undefined && nowMs < entry.refreshAtMs) {
    return Promise.resolve(cachedDetail(entry));
  }
  if (entry.backoffUntilMs !== undefined && nowMs < entry.backoffUntilMs) {
    if (hasUnexpiredToken(entry, nowMs)) return Promise.resolve(cachedDetail(entry));
    return Promise.reject(backoffError(name, entry));
  }
  return startMint(name, record, entry);
}

/**
 * The helper handed out `token` again although it was due: let it run again from
 * `atMs`, not only when that token is due the next time. The token stays in use.
 */
export function askLiveHelperAgain(name: string, token: string, atMs: number): void {
  const entry = _entries.get(name);
  if (entry?.token === token && entry.refreshAtMs !== undefined) entry.refreshAtMs = Math.min(entry.refreshAtMs, atMs);
}

/** The token alone: see getLiveTokenDetail. */
export function getLiveToken(name: string, record: LiveSecretRecord): Promise<string> {
  return getLiveTokenDetail(name, record).then((detail) => detail.token);
}

/** The cached tokens, for redacting text that leaves this computer, each with a mark that says nothing about it. */
export function liveTokensForRedaction(): { value: string; mark: string }[] {
  return [..._entries].flatMap(([name, e]) => (e.token === undefined ? [] : [{ value: e.token, mark: `live@${name}@${e.lastMintedAtMs ?? ''}` }]));
}

/** What dropLiveToken did with a rejected token. */
export type LiveTokenDrop = { retry: true } | { retry: false; coolDownUntil: string };

/**
 * The KB server rejected this token (HTTP 401): forget it, so no consumer is
 * handed it again, and tell the KB caller whether to retry with a new mint.
 * When a concurrent caller already replaced it, the newer token is kept and the
 * caller retries with it. When it replaced a rejected token inside that token's
 * cool-down, the caller does not retry, and the KB starts a cool-down
 * (liveKbCoolDownUntil): a server that rejects every token costs no script run
 * per KB call. Other consumers are not held back: they mint as usual.
 */
export function dropLiveToken(name: string, rejectedToken: string): LiveTokenDrop {
  const entry = _entries.get(name);
  if (!entry || entry.token !== rejectedToken) return { retry: true };
  const untilMs = entry.rejectedMints > 0 && entry.lastMintedAtMs !== undefined
    ? entry.lastMintedAtMs + liveBackoffMs(entry.rejectedMints)
    : undefined;
  entry.rejectedMints += 1;
  clearToken(entry);
  if (untilMs !== undefined && Date.now() < untilMs) {
    entry.kbCoolDownUntilMs = untilMs;
    return { retry: false, coolDownUntil: new Date(untilMs).toISOString() };
  }
  return { retry: true };
}

/**
 * When the KB must not mint for this live secret yet (ISO time), or null. Only
 * while no token is cached or being minted: a token another consumer minted in
 * the meantime is tried.
 */
export function liveKbCoolDownUntil(name: string): string | null {
  const entry = _entries.get(name);
  if (!entry?.kbCoolDownUntilMs || entry.token !== undefined || entry.inFlight) return null;
  return Date.now() < entry.kbCoolDownUntilMs ? new Date(entry.kbCoolDownUntilMs).toISOString() : null;
}

/** A server accepted this token, so earlier rejections no longer count toward a cool-down. */
export function noteLiveTokenAccepted(name: string, acceptedToken: string): void {
  const entry = _entries.get(name);
  if (entry && entry.token === acceptedToken) {
    entry.rejectedMints = 0;
    entry.kbCoolDownUntilMs = undefined;
  }
}

/**
 * Forget the cached token whichever it is, for a rejection seen somewhere that
 * cannot name the token (a remote member's own KB call). A mint already in flight
 * is left to finish: its token is newer, and with the old one gone a failed mint
 * cannot fall back to the token that was rejected. Backoff is untouched. Returns
 * true when a token was dropped.
 */
export function dropCachedLiveToken(name: string): boolean {
  const entry = _entries.get(name);
  if (!entry || entry.token === undefined) return false;
  clearToken(entry);
  return true;
}

function clearToken(entry: CacheEntry): void {
  entry.token = undefined;
  entry.expiresAt = undefined;
  entry.expiresAtMs = undefined;
  entry.refreshAtMs = undefined;
  entry.jwtExp = undefined;
}

export type LiveTokenState = 'not run' | 'ok' | 'refreshing' | 'failed' | 'expired';

/** What fleet_status shows for a live secret. Never the token. */
export interface LiveTokenStatus {
  /**
   * not run: no mint yet in this process (or since re-registration); refreshing:
   * a mint is in progress; failed: the last mint failed; ok: the last mint
   * succeeded and its token has not expired; expired: it has.
   */
  state: LiveTokenState;
  /** When the script last returned a token; null when never. */
  lastMintedAt: string | null;
  /** The cached token's expires_at as the script printed it; null when none is cached. */
  expiresAt: string | null;
  /** exp of the cached token when it is a JWT, decoded locally; null otherwise. */
  tokenExpiry: string | null;
  /** When the last mint failed; null when none failed since the last success. */
  lastFailureAt: string | null;
  /** Why the last mint failed (the runner's leak-free reason). */
  lastFailureReason: string | null;
  /** Inside a backoff window: when the script may run again; null otherwise. */
  retryAfter: string | null;
}

export function getLiveTokenStatus(name: string, record: LiveSecretRecord): LiveTokenStatus {
  const entry = _entries.get(name);
  const nowMs = Date.now();
  if (!entry || entry.fingerprint !== fingerprintOf(record)) {
    return {
      state: 'not run', lastMintedAt: null, expiresAt: null, tokenExpiry: null,
      lastFailureAt: null, lastFailureReason: null, retryAfter: null,
    };
  }
  const failing = entry.consecutiveFailures > 0;
  let state: LiveTokenState;
  if (entry.inFlight) state = 'refreshing';
  else if (failing) state = 'failed';
  else if (hasUnexpiredToken(entry, nowMs)) state = 'ok';
  else if (entry.lastMintedAt) state = 'expired';
  else state = 'not run';
  const inBackoff = entry.backoffUntilMs !== undefined && nowMs < entry.backoffUntilMs;
  return {
    state,
    lastMintedAt: entry.lastMintedAt ?? null,
    expiresAt: entry.expiresAt ?? null,
    tokenExpiry: entry.jwtExp ?? null,
    lastFailureAt: failing ? entry.lastFailureAt ?? null : null,
    lastFailureReason: failing ? entry.lastFailureReason ?? null : null,
    retryAfter: inBackoff ? new Date(entry.backoffUntilMs as number).toISOString() : null,
  };
}

export type CommandSecretResolution =
  | { plaintext: string; meta: CredentialMeta }
  | { denied: string }
  | { expired: string }
  /** A failed mint. The text starts with its code (`E-LIVE-SECRET: `), so a caller adds none. */
  | { failed: string }
  | null;

/** True when `member` may use this live secret ('*' is the fleet-operator bypass). */
export function liveSecretAllowsMember(record: LiveSecretRecord, member: string): boolean {
  return member === '*' || record.allowedMembers === '*' || record.allowedMembers.includes(member);
}

/**
 * Resolve {{secret.NAME}} for a command on a member: a live secret mints (after
 * the allowedMembers check, so a refused member never causes a mint); anything
 * else is credentialResolve. A failed mint is a `failed` result, leak-free. The
 * caller checks network policy before calling, for the same reason.
 */
export async function resolveCommandSecret(name: string, callingMember: string): Promise<CommandSecretResolution> {
  // A newer cloud secret of this name (cloud device sync only; undefined otherwise).
  const cloud = cloudSecretResolution(name, callingMember);
  if (cloud) return cloud;
  const live = lookupLiveSecret(name);
  if (!live) return credentialResolve(name, callingMember);
  const allowedMembers = live.allowedMembers;
  if (!liveSecretAllowsMember(live, callingMember) && allowedMembers !== '*') {
    return {
      denied: liveMemberExcludedByBoundText(name, callingMember, allowedMembers)
        ?? `Credential '${name}' is not accessible to member '${callingMember}'. Allowed: ${allowedMembers.join(', ')}`,
    };
  }
  try {
    // The token's own expiry, from the same mint, so a long_running task that
    // keeps it can be told when it expires.
    const { token: plaintext, expiresAt, refreshAt } = await getLiveTokenDetail(name, live);
    return {
      plaintext,
      meta: {
        name, scope: 'persistent', kind: 'live', network_policy: live.network_policy,
        created_at: live.created_at, allowedMembers, expiresAt,
        ...(refreshAt ? { refreshAt } : {}),
        ...(live.migratedFrom ? { migratedFrom: live.migratedFrom } : {}),
      },
    };
  } catch (err) {
    if (err instanceof LiveSecretError) return { failed: err.message };
    return { failed: new LiveSecretError(name, 'unexpected', 'unexpected error while running the script').message };
  }
}

/** Test helper: forget every cached token and backoff. */
export function resetLiveTokenCache(): void {
  _entries.clear();
}
