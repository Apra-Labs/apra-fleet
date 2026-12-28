import http from 'node:http';
import https from 'node:https';
import { runWithUsageCounting, usageCounted } from './kb-usage-counting.js';
import type { SqliteProvider } from './sqlite-provider.js';
import type {
  MemoryProvider,
  KBEntry,
  KBEntryInput,
  QueryOptions,
  EntryTrustFilter,
  KBResult,
  FileContextResult,
  PrimeOptions,
  PrimedContext,
  SyncOptions,
  SyncResult,
  AudnDecision,
  Confidence,
  ProviderStats,
  DiscardResult,
  RetireOptions,
  PromoteResult,
  PromoteUnstampedFile,
} from './types.js';

import { DEFAULT_REQUEST_TIMEOUT_MS } from './kb-config.js';
import { logWarn } from '../../utils/log-helpers.js';
import { isAbsoluteOrTraversing } from './path-validation.js';
import { CITED_FILTER_FIELDS, hasCitedFilter, normalizeCitedFilter, type CitedFilterField } from './cited-filter.js';
import { lookupServerSecret, lookupLiveSecret, type CredentialMeta, type LiveSecretRecord } from '../credential-store.js';
import { getLiveToken, dropLiveToken, liveKbCoolDownUntil, noteLiveTokenAccepted } from '../live-secret-cache.js';
import { getAgent } from '../registry.js';
import { getSessionMemberId } from '../tool-scope.js';
import { LiveSecretError } from '../live-secret-runner.js';
import { recordKbHttpSuccess, recordKbHttpRejected } from './kb-http-auth-state.js';
import { hasMemberInstallMarker } from '../../cli/install-guard.js';
import {
  REPOSITORY_HEADER,
  REPOSITORY_COMMIT_HEADER,
  REPOSITORY_BRANCH_HEADER,
  COMMIT_SHA,
  isValidRepositoryValue,
  isValidBranchValue,
  type RepositoryIdentity,
} from './repository-header.js';

export { DEFAULT_REQUEST_TIMEOUT_MS };

// Most entries one owner-tag lookup reads back. An owned entry beyond it is
// reported not-found (a refusal, never a wrong promote).
const OWNED_LOOKUP_LIMIT = 1000;
/** Ids per GET /api/kb/query?ids= request (they travel in the URL). */
const IDS_PER_LOOKUP = 50;

// Servers already warned about refusing count_usage (one WARN per server URL
// per process, not one per read).
const countUsageRefusedWarned = new Set<string>();

/**
 * Optional settings for HttpKbProvider. An options object rather than more
 * positional parameters, so new settings can be added without changing the
 * constructor signature.
 */
export interface HttpKbProviderOptions {
  /** Socket idle timeout per request, in ms; absent means DEFAULT_REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number;
  /**
   * Project slug sent as the X-KB-Project header on every request, so a KB
   * server serving a different project refuses with 409 instead of answering
   * with that project's KB. Absent means no header is sent.
   */
  projectSlug?: string;
  /**
   * The repository every request is about, sent as the X-Repository,
   * X-Repository-Commit and X-Repository-Branch headers. Filled only from
   * fleet's resolved KB anchor (kb-providers.ts), never from tool input.
   * Absent: none of these headers is sent.
   */
  repository?: RepositoryIdentity;
}

/**
 * Where the bearer token comes from. A string is a literal token fixed for the
 * provider's lifetime (the behaviour before named secrets). `{ secretName }`
 * names a fleet credential that is looked up on EVERY request: a static secret
 * updated outside fleet is used by the very next call with no restart; a live
 * secret (apra-fleet secret --live) mints the token, cached per name by
 * live-secret-cache.ts.
 */
export type KbHttpTokenSource = string | { secretName: string };

export type KbHttpAuthReason = 'missing' | 'expired' | 'rejected' | 'unreadable' | 'live-secret-failed' | 'policy-deny' | 'member-not-allowed';

/** Remediation for a live secret: fix its script's environment, or re-register it. */
export function liveSecretRemediation(name: string): string {
  return `run the script of live secret ${name} by hand on this host and fix what it reports (if it uses a CLI login, log in again as the user the fleet server runs as); ` +
    `registering it again (apra-fleet secret --live ${name} ...) also clears the retry backoff`;
}

/**
 * The remediation when the secret's value is at fault. On a remote member's own
 * install (it has the member-install marker) the value is pushed by the
 * orchestrator, so setting it by hand there is not the fix.
 */
function secretValueRemediation(name: string): string {
  return hasMemberInstallMarker()
    ? `none on this machine: secret ${name} is renewed from the orchestrator, which pushes a new value with provision_kb_auth. Report this error to the orchestrator; the next KB call after the push uses the new value, with no restart.`
    : `apra-fleet secret --set ${name} (the next KB call uses the new value; no restart needed)`;
}

/**
 * E-KB-HTTP-AUTH: the remote KB's token was not accepted. Either it comes from
 * a named fleet secret and that secret is missing, expired, unreadable,
 * refused by its own policy (deny, or not shared with the calling member), or
 * was rejected by the server (HTTP 401) on the request and on one retry after
 * re-reading it; or it is a literal token stored in the KB config and the
 * server answered 401 (no retry: the value cannot change between attempts;
 * `secretName` is then undefined). The message names the secret (if any) and
 * the reason, never the value. Nothing is queued: the caller decides whether
 * to repeat the operation once the token is fixed.
 */
export class KbHttpAuthError extends Error {
  readonly code = 'E-KB-HTTP-AUTH' as const;
  /** The fleet secret the token comes from; undefined for a literal token. */
  readonly secretName: string | undefined;
  readonly reason: KbHttpAuthReason;
  readonly remediation: string;
  /** The problem sentence, without the code prefix and remediation. */
  readonly problem: string;
  constructor(secretName: string | undefined, reason: KbHttpAuthReason, problem: string, remediation?: string) {
    remediation ??= secretName !== undefined
      ? secretValueRemediation(secretName)
      : 'run kb_setup again with a token the KB server accepts, which replaces the token stored in the KB config (the next KB call uses it)';
    super(`E-KB-HTTP-AUTH: ${problem} Remediation: ${remediation}`);
    this.name = 'KbHttpAuthError';
    this.secretName = secretName;
    this.reason = reason;
    this.remediation = remediation;
    this.problem = problem;
  }
}

/**
 * A 5xx or 429: the server (or a gateway in front of it) answered, but could
 * not serve the request now.
 */
function isServerUnavailable(err: unknown): boolean {
  const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
  return typeof code === 'string' && (code === 'HTTP_429' || /^HTTP_5\d\d$/.test(code));
}

function isHttp429(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'HTTP_429';
}

/**
 * The Retry-After header value of a 429 answer, or undefined. Only a value
 * made of printable ASCII and at most 64 characters long is kept (delta
 * seconds or an HTTP date); anything else is dropped rather than quoted.
 */
function retryAfterOf(err: unknown): string | undefined {
  const value = err instanceof Error ? (err as { retryAfter?: unknown }).retryAfter : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : undefined;
}

/**
 * A 429 or 503: the server (or a gateway in front of it) refused the request
 * before handling it -- rate limiting, a restarting server, a gateway with no
 * backend -- so the identical request is safe to repeat. Every other 5xx may
 * follow a handled request.
 */
function isRetryableStatus(err: unknown): boolean {
  const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
  return code === 'HTTP_429' || code === 'HTTP_503';
}

/** E-KB-HTTP-AUTH rejected, inside the KB's cool-down for this live secret. */
function kbCoolDownError(name: string, until: string): KbHttpAuthError {
  return new KbHttpAuthError(
    name, 'rejected',
    `the KB server rejected the token from live secret "${name}" (HTTP 401), and the token minted to replace it; no new token is minted for the KB before ${until}.`,
    liveSecretRemediation(name),
  );
}

function isHttp401(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'HTTP_401';
}

/** Defensive: a server that echoes the Authorization header must not leak the token into an error. */
function redactToken(text: string, token: string): string {
  return token ? text.split(token).join('[REDACTED]') : text;
}

/**
 * What HttpKbProvider.feedback returns: the remote server's response body as
 * is. The client never invents confidence/stale fields.
 */
export type HttpKbFeedbackResult = Record<string, unknown>;

export function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH' ||
    code === 'EAI_AGAIN' ||
    err.message.includes('ECONNREFUSED') ||
    err.message.includes('ETIMEDOUT') ||
    err.message.includes('socket hang up')
  );
}

/**
 * The secret's own policy, on every KB call and before its script runs. deny
 * refuses every caller. allowedMembers applies to a member session, by the
 * friendly name this fleet server has registered for it (a remote member
 * registers itself on its own server under its orchestrator-side id and name). A
 * session with no member identity (the operator's) has no member to check, as in
 * credentialResolve; a member this server cannot name fails a restricted secret.
 */
function assertKbSecretPolicy(
  name: string,
  policy: Pick<CredentialMeta, 'network_policy' | 'allowedMembers'>,
): void {
  if (policy.network_policy === 'deny') {
    throw new KbHttpAuthError(
      name, 'policy-deny',
      `the KB server token comes from fleet secret "${name}", which has network_policy=deny, so it is not sent to the KB server.`,
      `an operator can allow it: apra-fleet secret --update ${name} --allow`,
    );
  }
  if (policy.allowedMembers === '*') return;
  const memberId = getSessionMemberId();
  if (memberId === undefined) return;
  const member = getAgent(memberId)?.friendlyName;
  if (member === undefined || !policy.allowedMembers.includes(member)) {
    throw new KbHttpAuthError(
      name, 'member-not-allowed',
      `the KB server token comes from fleet secret "${name}", which is not shared with member "${member ?? memberId}".`,
      `an operator can share it: apra-fleet secret --update ${name} --members <list>`,
    );
  }
}

/** Longest server error text carried into a tool result. */
export const MAX_ERROR_TEXT_CHARS = 300;

/**
 * Server error text made safe for a tool result: markup stripped, whitespace
 * collapsed, and capped at MAX_ERROR_TEXT_CHARS (a proxy or a crashed server
 * can answer with a whole HTML page).
 */
export function boundErrorText(text: string): string {
  const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (plain.length === 0) return '(empty response body)';
  if (plain.length <= MAX_ERROR_TEXT_CHARS) return plain;
  return `${plain.slice(0, MAX_ERROR_TEXT_CHARS)}... (truncated, ${plain.length} chars)`;
}

/**
 * Human-readable text for an error-status response body. Handles
 * problem+json (title/detail/code), the plain {error} shape, and bodies
 * that are not JSON at all (never a parse failure). Always bounded.
 */
function describeErrorBody(data: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return boundErrorText(data);
  }
  if (parsed === null || typeof parsed !== 'object') return boundErrorText(data);
  const body = parsed as Record<string, unknown>;
  if (typeof body.error === 'string') {
    // A problem+json body that also carries a flat `error` string (a server
    // may send both) keeps its taxonomy `code` in the text too.
    const code = typeof body.code === 'string' && body.code.length > 0 && !body.error.includes(body.code)
      ? ` [${body.code}]` : '';
    return boundErrorText(body.error + code);
  }
  const parts = [body.title, body.code, body.detail]
    .filter((v): v is string => typeof v === 'string' && v.length > 0);
  return boundErrorText(parts.length > 0 ? parts.join(' - ') : data);
}

/** The string `code` of a JSON error body, or undefined. */
function bodyCodeOf(data: string): string | undefined {
  try {
    const body = JSON.parse(data) as unknown;
    if (body !== null && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string') {
      return (body as { code: string }).code;
    }
  } catch {
    // not JSON: no code
  }
  return undefined;
}

/** True when `text` parses as JSON. */
function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** `url` with any user:password removed, for error text. */
export function redactUrlUserinfo(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username === '' && parsed.password === '') return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return url.replace(/\/\/[^/@]*@/, '//');
  }
}

/**
 * The two project slugs of a kb-server 409 PROJECT_MISMATCH body, or null for
 * any other 409 (which is then reported as a plain HTTP error).
 */
function projectMismatchOf(data: string): { server: string; client: string } | null {
  try {
    const body = JSON.parse(data) as Record<string, unknown>;
    if (body.code !== 'PROJECT_MISMATCH') return null;
    return { server: String(body.server_project), client: String(body.client_project) };
  } catch {
    return null;
  }
}

/**
 * A promote the server answered 404: the same "Entry not found: <id>" the
 * SQLite provider throws, followed by the server's own answer (whose text
 * already carries the status and the problem+json title/code/detail). The
 * HTTP_404 code is kept.
 */
function entryNotFoundOnServer(id: string, err: NodeJS.ErrnoException): NodeJS.ErrnoException {
  const notFound = new Error(`Entry not found: ${id} (the KB server answered ${err.message})`) as NodeJS.ErrnoException;
  notFound.code = err.code;
  return notFound;
}

/** True when the entry carries `tag`; an entry without a tags array is never owned. */
function hasTag(entry: { tags?: unknown }, tag: string): boolean {
  return Array.isArray(entry.tags) && entry.tags.includes(tag);
}

/** How the KB server refused a request it answered 429 to (E-KB-HTTP-UNREACHABLE). */
export interface KbHttpRateLimit {
  /** The Retry-After header value, when the answer carried a usable one. */
  retryAfter?: string;
}

/**
 * E-KB-HTTP-UNREACHABLE: the KB server could not be reached (connection
 * refused, DNS failure, timeout, reset), its capabilities read answered a
 * 5xx or 429 (so the request itself was never sent), a write was answered
 * 429 or 503 (refused before it was handled), or a read was answered 429 or
 * any 5xx (a read writes nothing, so repeating it is safe). Over http the
 * server is the only source of truth, so nothing is answered from a local
 * store or the checkout bible instead. Nothing is queued: the error is
 * retryable, and the caller decides whether to repeat the call (the sprint
 * engine keeps its own KB write queued and repeats it on its next flush).
 * A 429 answer (`rateLimit` set) says the server rate limited the request,
 * names the Retry-After value when there is one, and never suggests starting
 * the server.
 */
export class KbHttpUnreachableError extends Error {
  readonly code = 'E-KB-HTTP-UNREACHABLE' as const;
  /** The connection error text (e.g. "connect ECONNREFUSED ...") or the HTTP answer. */
  readonly causeText: string;
  /** Set when the server answered 429; undefined for every other cause. */
  readonly rateLimit: KbHttpRateLimit | undefined;
  constructor(serverUrl: string, operation: string, causeText: string, rateLimit?: KbHttpRateLimit) {
    super(rateLimit === undefined
      ? `E-KB-HTTP-UNREACHABLE: ${operation}: the KB server at ${serverUrl} is unreachable (${causeText}); `
        + 'nothing was read or written, and no local store or bible is used instead. '
        + 'Remediation: start the KB server or restore the network path to it, then repeat the call; or use a local SQLite KB (kb_setup provider sqlite).'
      : `E-KB-HTTP-UNREACHABLE: ${operation}: the KB server at ${serverUrl} rate limited the request (${causeText}`
        + (rateLimit.retryAfter !== undefined ? `; Retry-After: ${rateLimit.retryAfter}` : '')
        + '); nothing was read or written, and no local store or bible is used instead. '
        + (rateLimit.retryAfter !== undefined
          ? `Remediation: wait for the Retry-After interval (${rateLimit.retryAfter}), then repeat the call.`
          : 'Remediation: wait, then repeat the call; if it keeps happening, lower the request rate or raise the server\'s rate limit.'),
    );
    this.name = 'KbHttpUnreachableError';
    this.causeText = causeText;
    this.rateLimit = rateLimit;
  }

  /** The same error naming `operation` instead (the caller's request, not an inner read). */
  forOperation(serverUrl: string, operation: string): KbHttpUnreachableError {
    return new KbHttpUnreachableError(serverUrl, operation, this.causeText, this.rateLimit);
  }
}

/**
 * E-KB-HTTP-SERVER-ERROR: the KB server (or a gateway in front of it) answered
 * a WRITE itself with a 5xx other than 503. The request reached the server,
 * so whether the write took effect is unknown (a 502 or 504 can follow a
 * stored write). It is not retried and nothing is queued: repeating it
 * blindly could apply it twice, and a server that always answers 500 would be
 * retried forever. A read answered 5xx is E-KB-HTTP-UNREACHABLE instead (a
 * read writes nothing, so repeating it is safe).
 *
 * Not retrying or queueing a write answered 500/502/504 is a deliberate
 * design decision, not a gap: the server may already have stored the write,
 * so a retry could apply it twice. Making such retries safe would need a
 * server-side de-duplication contract (for example an optional idempotency
 * key), which is out of scope here.
 */
export class KbHttpServerError extends Error {
  readonly code = 'E-KB-HTTP-SERVER-ERROR' as const;
  constructor(serverUrl: string, operation: string, answer: string) {
    super(
      `E-KB-HTTP-SERVER-ERROR: ${operation}: the KB server at ${serverUrl} answered ${answer}; `
      + 'whether the write took effect is unknown, so it was not retried or queued. '
      + 'Remediation: check the KB server (or the gateway in front of it); once it answers normally, read the entry back (kb_query) before repeating the write.',
    );
    this.name = 'KbHttpServerError';
  }
}

/**
 * Typed refusal for an operation the http KB provider does not support (and
 * deliberately does not emulate through a local store).
 */
export class KbHttpUnsupportedError extends Error {
  readonly code = 'E-KB-HTTP-UNSUPPORTED';
  constructor(
    operation: string,
    outcome = 'nothing was discarded',
    remediation = 'run it against a local SQLite KB (kb_setup provider sqlite), or use kb_invalidate with files.',
  ) {
    super(
      `E-KB-HTTP-UNSUPPORTED: ${operation} is not supported by the http KB provider; ${outcome}. `
      + `Remediation: ${remediation}`,
    );
    this.name = 'KbHttpUnsupportedError';
  }
}

/**
 * Typed refusal for a KB server that serves a different project than the one
 * the request is for (HTTP 409). Never answered from a local store: the
 * server is reachable, it is just the wrong one.
 */
export class KbHttpProjectMismatchError extends Error {
  readonly code = 'E-KB-HTTP-PROJECT-MISMATCH';
  constructor(serverUrl: string, serverProject: string, clientProject: string) {
    super(
      `E-KB-HTTP-PROJECT-MISMATCH: the KB server at ${serverUrl} serves project "${serverProject}", `
      + `not "${clientProject}"; nothing was read or written. `
      + 'Remediation: point this repo at the KB server for its own project (kb_setup provider http), '
      + 'or use a local SQLite KB (kb_setup provider sqlite).',
    );
    this.name = 'KbHttpProjectMismatchError';
  }
}

/** Routes every contract KB server serves. */
export const KB_REQUIRED_ROUTES = ['capture', 'query', 'promote'] as const;
/** Routes a contract KB server may leave out; it lists the ones it serves in its capabilities. */
export const KB_OPTIONAL_ROUTES = ['context', 'prime', 'invalidate', 'feedback', 'list', 'demote', 'withdraw'] as const;
export type KbRoute = typeof KB_REQUIRED_ROUTES[number] | typeof KB_OPTIONAL_ROUTES[number];
const KNOWN_ROUTES: readonly string[] = [...KB_REQUIRED_ROUTES, ...KB_OPTIONAL_ROUTES];

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(x => typeof x === 'string');
}

/** One tombstone sent to POST /api/kb/withdraw. */
export interface KbWithdrawalRequest {
  id: string;
  /** When trust was withdrawn (the tombstone's at); the server clamps it to now. */
  at: string;
  /** The tombstone reason, e.g. "withdrawn" or "demoted". */
  reason: string;
  note?: string;
  evidence_files?: string[];
}

/** What POST /api/kb/withdraw did for one id. */
export const KB_WITHDRAWAL_OUTCOMES = ['withdrawn', 'repromoted', 'not_confirmed', 'not_found'] as const;
export interface KbWithdrawalResult {
  id: string;
  outcome: typeof KB_WITHDRAWAL_OUTCOMES[number];
}

/** GET /api/kb/capabilities: what a KB server serves. */
export interface KbServerCapabilities {
  /** Contract version the server implements, e.g. "v1". */
  contract: string;
  /** The routes it serves (route names, not paths). */
  routes: KbRoute[];
  /** True when the server keeps entries per branch (X-Repository-Branch decides what is true). */
  branch_aware: boolean;
  /**
   * Optional kb_query request filters the server honours on GET /api/kb/query
   * (files, symbols: the cited filter). Present only when the server lists
   * any; a server that does not list a filter is never sent it.
   */
  query_filters?: CitedFilterField[];
  /**
   * True when the server ranks kb_query with semantic (embedding) recall. The
   * wire field is an optional top-level boolean (spec 2.9.1); absence or a
   * non-boolean value reads as false here. Informational only: fleet sends
   * the same kb_query request either way, so a server without it answers
   * keyword-only as it always has.
   */
  semantic: boolean;
}

/**
 * Assumed for a server that does not serve GET /api/kb/capabilities (404 or
 * 501): the route set servers had before capabilities existed. demote and
 * withdraw are not in it.
 */
export const KB_DEFAULT_CAPABILITIES: Readonly<KbServerCapabilities> = Object.freeze({
  contract: 'v1',
  routes: ['capture', 'query', 'promote', 'context', 'prime', 'invalidate', 'feedback', 'list'] as KbRoute[],
  branch_aware: false,
  semantic: false,
});

function defaultCapabilities(): KbServerCapabilities {
  return { ...KB_DEFAULT_CAPABILITIES, routes: [...KB_DEFAULT_CAPABILITIES.routes] };
}

/** Body codes meaning "no entry with that id" on a 404 from an id route. */
const ENTRY_NOT_FOUND_CODES = new Set(['ENTRY_NOT_FOUND', 'E-ENTRY-NOT-FOUND']);

/** The `code` field of an HTTP error's server body, when it had one. */
function serverCodeOf(err: unknown): string | undefined {
  return (err as { serverCode?: string }).serverCode;
}

/** kb_list options, shared with SqliteProvider.list so both halves of a split list take one shape. */
export type KbListOptions = Parameters<SqliteProvider['list']>[0];

/** Header carrying the project slug on every request (checked by kb-server). */
export const KB_PROJECT_HEADER = 'X-KB-Project';

export class HttpKbProvider implements MemoryProvider {
  private baseUrl: string;
  /** baseUrl with any user:password removed: the only form put in error text. */
  private readonly displayUrl: string;
  private readonly tokenSource: KbHttpTokenSource;
  private readonly projectSlug: string | undefined;
  private readonly requestTimeoutMs: number;
  private readonly repository: RepositoryIdentity | undefined;
  /**
   * The server's capabilities, read once per connection: cleared when a
   * request finds the server unreachable, so the first request after a
   * reconnect reads them again.
   */
  private capabilitiesRead: Promise<KbServerCapabilities> | undefined;

  // The KB server is the only source of truth: no local store or checkout
  // bible answers for it, online or offline.
  constructor(url: string, token: KbHttpTokenSource, options: HttpKbProviderOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.repository = options.repository && isValidRepositoryValue(options.repository.remote)
      ? options.repository
      : undefined;
    this.baseUrl = url.replace(/\/$/, '');
    this.displayUrl = redactUrlUserinfo(this.baseUrl);
    this.tokenSource = token;
    this.projectSlug = options.projectSlug;
  }

  // Nothing to release: the provider holds no queue, listener or handle.
  // Kept so callers that retire a provider need not know its type.
  dispose(): void {}

  // The repository headers for one request. The commit and branch are best
  // effort: an unreadable, throwing or malformed value omits that header and
  // never fails the request.
  private async repositoryHeaders(): Promise<Record<string, string>> {
    if (!this.repository) return {};
    const headers: Record<string, string> = { [REPOSITORY_HEADER]: this.repository.remote };
    let commit: string | undefined;
    try {
      commit = await this.repository.commitOf?.();
    } catch {
      commit = undefined;
    }
    if (commit && COMMIT_SHA.test(commit)) headers[REPOSITORY_COMMIT_HEADER] = commit;
    let branch: string | undefined;
    try {
      branch = await this.repository.branchOf?.();
    } catch {
      branch = undefined;
    }
    if (typeof branch === 'string' && isValidBranchValue(branch)) headers[REPOSITORY_BRANCH_HEADER] = branch;
    return headers;
  }

  /** The X-Repository value this provider sends; undefined when it sends none. */
  repositoryRemote(): string | undefined {
    return this.repository?.remote;
  }

  /**
   * The raw origin URL the local folder has now, when it no longer matches the
   * repository this provider sends; else undefined. Never blocks (see
   * RepositoryIdentity.originChange). Used by getKbProviders to re-select.
   */
  repositoryOriginChange(): string | undefined {
    try {
      return this.repository?.originChange?.();
    } catch {
      return undefined;
    }
  }

  /**
   * The token to send now, and whether a live secret minted it. A literal is
   * returned as is. A credential name is looked up: a live secret gives a
   * cached or freshly minted token; a static secret is read (an expired record
   * is reported and kept). Either way its deny and allowedMembers apply first. A
   * missing/expired/unreadable/refused secret or a failing live secret raises
   * E-KB-HTTP-AUTH before any request is sent.
   */
  private async resolveToken(): Promise<{ token: string; live?: boolean }> {
    const source = this.tokenSource;
    if (typeof source === 'string') return { token: source };
    const name = source.secretName;
    const unreadable = (): KbHttpAuthError => new KbHttpAuthError(
      // Fixed text: the underlying parser/decrypt error can quote ciphertext.
      name, 'unreadable',
      `the KB server token comes from fleet secret "${name}", which could not be read (credential store unreadable or value could not be decrypted).`,
    );
    let live: LiveSecretRecord | null;
    try {
      live = lookupLiveSecret(name);
    } catch {
      throw unreadable();
    }
    if (live) {
      assertKbSecretPolicy(name, live);
      const coolDownUntil = liveKbCoolDownUntil(name);
      if (coolDownUntil) throw kbCoolDownError(name, coolDownUntil);
      return { token: await this.liveToken(name, live), live: true };
    }
    let found: ReturnType<typeof lookupServerSecret>;
    try {
      found = lookupServerSecret(name);
    } catch {
      throw unreadable();
    }
    if (found.status === 'missing') {
      throw new KbHttpAuthError(name, 'missing', `the KB server token comes from fleet secret "${name}", which ${found.why ? `cannot be read now. ${found.why}` : 'does not exist.'}`);
    }
    // Policy before expiry: a refused caller learns of the refusal, not the expiry.
    assertKbSecretPolicy(name, found.meta);
    if (found.status === 'expired') {
      throw new KbHttpAuthError(
        name, 'expired',
        `the KB server token comes from fleet secret "${name}", which expired at ${found.expiresAt}.`,
      );
    }
    return { token: found.value };
  }

  /** A live secret's token; its typed failure or backoff becomes E-KB-HTTP-AUTH naming the secret. */
  private async liveToken(name: string, record: LiveSecretRecord): Promise<string> {
    try {
      return await getLiveToken(name, record);
    } catch (err) {
      // Only the runner's reasons are known leak-free; anything else is not quoted.
      const reason = err instanceof LiveSecretError ? err.reason : 'unexpected error while running the script';
      throw new KbHttpAuthError(
        name, 'live-secret-failed',
        `the KB server token comes from live secret "${name}", which failed: ${reason}.`,
        liveSecretRemediation(name),
      );
    }
  }

  /**
   * One authenticated request. Literal token: a 401 is E-KB-HTTP-AUTH
   * (reason rejected, no retry: the value cannot change). Secret name: the
   * secret is looked up for this request; on 401 it is looked up once more
   * and the request retried once; a second 401 raises E-KB-HTTP-AUTH.
   * Live secret: on 401 the rejected token is dropped from the cache, so the
   * retry's lookup mints once more (shared with any concurrent caller); a
   * second 401 raises E-KB-HTTP-AUTH. When the replacement was rejected too,
   * the KB is in a cool-down (live-secret-cache.ts): it raises E-KB-HTTP-AUTH
   * with no mint and no request until the cool-down ends.
   * Records the last success / last 401 for fleet_status either way.
   */
  private async request<T>(
    method: string,
    pathname: string,
    body?: unknown,
    queryParams?: Record<string, string>
  ): Promise<T> {
    const secretName = typeof this.tokenSource === 'string' ? undefined : this.tokenSource.secretName;
    const attempts = secretName === undefined ? 1 : 2;
    // Computed once, after the first secret lookup succeeds: a missing secret
    // fails before the commit and branch are read, and the 401 retry sends the
    // same commit and branch.
    let repoHeaders: Record<string, string> | undefined;
    for (let attempt = 1; ; attempt++) {
      const { token, live } = await this.resolveToken();
      repoHeaders ??= await this.repositoryHeaders();
      try {
        const result = await this.rawRequest<T>(
          token, method, pathname, body, queryParams, secretName !== undefined, repoHeaders,
        );
        recordKbHttpSuccess(this.baseUrl);
        if (live && secretName !== undefined) noteLiveTokenAccepted(secretName, token);
        return result;
      } catch (err) {
        if (isConnectionError(err)) {
          this.capabilitiesRead = undefined;
          throw new KbHttpUnreachableError(this.displayUrl, `${method} ${pathname}`, (err as Error).message);
        }
        if (!isHttp401(err)) throw err;
        recordKbHttpRejected(this.baseUrl);
        if (secretName === undefined) {
          throw new KbHttpAuthError(
            undefined, 'rejected',
            `the KB server rejected the literal token stored in the KB config (HTTP 401). Server response: ${(err instanceof Error ? err.message : String(err)).replace(/[.\s]*$/, '')}.`,
          );
        }
        if (live) {
          const drop = dropLiveToken(secretName, token);
          if (!drop.retry) throw kbCoolDownError(secretName, drop.coolDownUntil);
          if (attempt >= attempts) {
            throw new KbHttpAuthError(
              secretName, 'rejected',
              `the KB server rejected the token from live secret "${secretName}" (HTTP 401), also on one retry with a freshly minted token.`,
              liveSecretRemediation(secretName),
            );
          }
          continue;
        }
        if (attempt >= attempts) {
          throw new KbHttpAuthError(
            secretName, 'rejected',
            `the KB server rejected the token from fleet secret "${secretName}" (HTTP 401), also on one retry after re-reading the secret.`,
          );
        }
      }
    }
  }

  private rawRequest<T>(
    token: string,
    method: string,
    pathname: string,
    body?: unknown,
    queryParams?: Record<string, string>,
    nonJson401IsAuth = false,
    extraHeaders: Record<string, string> = {},
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(this.baseUrl);
      let reqPath = parsedUrl.pathname.replace(/\/$/, '') + pathname;

      if (queryParams && Object.keys(queryParams).length > 0) {
        reqPath += '?' + new URLSearchParams(queryParams).toString();
      }

      const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...extraHeaders,
        // Set last so no extra header can replace the bearer token.
        'Authorization': `Bearer ${token}`,
      };
      if (this.projectSlug !== undefined) headers[KB_PROJECT_HEADER] = this.projectSlug;
      if (bodyStr) headers['Content-Length'] = Buffer.byteLength(bodyStr).toString();

      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port
          ? parseInt(parsedUrl.port, 10)
          : parsedUrl.protocol === 'https:' ? 443 : 80,
        path: reqPath,
        method,
        headers,
      };

      const transport = parsedUrl.protocol === 'https:' ? https : http;
      const req = transport.request(options, (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
        res.on('end', () => {
          const status = res.statusCode;
          if (status === 409) {
            const mismatch = projectMismatchOf(data);
            if (mismatch) {
              reject(new KbHttpProjectMismatchError(this.displayUrl, mismatch.server, mismatch.client));
              return;
            }
          }
          if (status !== undefined && status >= 400) {
            // An auth proxy in front of the KB answers 401 with
            // an empty or HTML body. For a named-secret token the message is
            // fixed text, so the proxy's page never reaches the tool result.
            const text = nonJson401IsAuth && status === 401 && !isJsonText(data)
              ? 'KB server rejected the token'
              : describeErrorBody(data);
            const httpErr = new Error(redactToken(`HTTP ${status}: ${text}`, token)) as NodeJS.ErrnoException & { serverCode?: string };
            httpErr.code = `HTTP_${status}`;
            if (status === 429) {
              const header = res.headers['retry-after'];
              const retryAfter = Array.isArray(header) ? header[0] : header;
              if (typeof retryAfter === 'string') (httpErr as { retryAfter?: string }).retryAfter = retryAfter;
            }
            const serverCode = bodyCodeOf(data);
            if (serverCode !== undefined) httpErr.serverCode = serverCode;
            reject(httpErr);
            return;
          }
          try {
            resolve(JSON.parse(data) as T);
          } catch {
            reject(new Error(`Invalid JSON response from KB server`));
          }
        });
        res.on('error', reject);
      });

      req.setTimeout(this.requestTimeoutMs, () => {
        const err = new Error(
          `ETIMEDOUT: KB server request timed out after ${this.requestTimeoutMs} ms`
        ) as NodeJS.ErrnoException;
        err.code = 'ETIMEDOUT';
        req.destroy(err);
      });

      req.on('error', reject);
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  }

  /**
   * GET /api/kb/capabilities, read once per connection (again after a
   * reconnect). A server without the route is assumed to serve
   * KB_DEFAULT_CAPABILITIES: it answers 404 or 501, or (a catch-all handler)
   * a body carrying none of contract/routes/branch_aware. Auth,
   * project-mismatch and connection errors are thrown as they are for any
   * route; a body that carries some of those fields but not all, well typed,
   * is E-KB-HTTP-UNSUPPORTED.
   */
  async capabilities(): Promise<KbServerCapabilities> {
    this.capabilitiesRead ??= this.readCapabilities();
    try {
      return await this.capabilitiesRead;
    } catch (err) {
      this.capabilitiesRead = undefined;
      throw err;
    }
  }

  /**
   * GET /api/kb/capabilities exactly as the server answered it (kb_capabilities):
   * the validated body, unknown route names, query_filters and extra fields
   * included (a query_filters that is not an array of strings, or a semantic that is not a boolean, is dropped),
   * never the normalized view capabilities() keeps for route gating. Same error semantics as that read: a server without the route
   * (404/501, or a body carrying none of contract/routes/branch_aware) yields
   * KB_DEFAULT_CAPABILITIES, a partially-typed body is E-KB-HTTP-UNSUPPORTED,
   * a 5xx/429 is E-KB-HTTP-UNREACHABLE, and auth or project-mismatch errors
   * pass through as on any route. Not cached: every call asks the server.
   */
  async capabilitiesBody(): Promise<Record<string, unknown>> {
    const body = await this.fetchCapabilitiesBody();
    return body ?? (defaultCapabilities() as unknown as Record<string, unknown>);
  }

  /**
   * One authenticated request, never answered from a local store: the check
   * `apra-fleet kb-setup` runs after setting up a member. Throws what a KB call
   * would (E-KB-HTTP-AUTH, HTTP_<status>, E-KB-HTTP-UNREACHABLE).
   */
  async verifyAuth(): Promise<void> {
    await this.request<unknown>('GET', '/api/kb/query', undefined, { limit: '1' });
  }

  /**
   * The validated capabilities body, or null when the server does not serve
   * the route (404/501, or a body carrying none of contract/routes/branch_aware).
   */
  private async fetchCapabilitiesBody(): Promise<Record<string, unknown> | null> {
    let body: unknown;
    try {
      body = await this.request<unknown>('GET', '/api/kb/capabilities');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'HTTP_404' || code === 'HTTP_501') return null;
      throw this.capabilitiesHttpError(err);
    }
    const caps = body as Partial<KbServerCapabilities> | null;
    const isObject = caps !== null && typeof caps === 'object' && !Array.isArray(caps);
    if (!isObject || !('contract' in caps || 'routes' in caps || 'branch_aware' in caps)) return null;
    if (typeof caps.contract !== 'string'
      || !Array.isArray(caps.routes) || !caps.routes.every(r => typeof r === 'string')
      || typeof caps.branch_aware !== 'boolean') {
      throw new KbHttpUnsupportedError(
        `GET /api/kb/capabilities (the KB server at ${this.displayUrl} answered without {contract, routes, branch_aware})`,
        'nothing was sent',
        'fix the KB server so its capabilities answer carries contract (string), routes (array of route names) and branch_aware (boolean).',
      );
    }
    // query_filters is additive (spec 2.9.1): a server without it honours no
    // optional kb_query filter, and so does one whose field is not an array of
    // strings. Such a field is dropped, so neither kb_capabilities nor route
    // gating reports a filter the server never validly listed; a well-formed
    // body is returned as the same object (byte-for-byte pass-through).
    // semantic is additive the same way: a non-boolean value is dropped (read
    // as false), never reported as a claim the server did not validly make.
    const malformedFilters = 'query_filters' in caps && !isStringArray((caps as { query_filters?: unknown }).query_filters);
    const malformedSemantic = 'semantic' in caps && typeof (caps as { semantic?: unknown }).semantic !== 'boolean';
    if (malformedFilters || malformedSemantic) {
      const rest = { ...(caps as Record<string, unknown>) };
      if (malformedFilters) delete rest.query_filters;
      if (malformedSemantic) delete rest.semantic;
      return rest;
    }
    return caps as Record<string, unknown>;
  }

  private async readCapabilities(): Promise<KbServerCapabilities> {
    const body = await this.fetchCapabilitiesBody();
    if (body === null) return defaultCapabilities();
    const caps = body as unknown as KbServerCapabilities;
    // Unknown route names are ignored: a newer server may list routes this client does not call.
    const routes = (caps.routes as string[]).filter((r): r is KbRoute => KNOWN_ROUTES.includes(r));
    const read: KbServerCapabilities = {
      contract: caps.contract,
      routes,
      branch_aware: caps.branch_aware,
      semantic: (caps as { semantic?: unknown }).semantic === true,
    };
    // query_filters is additive: absent, or not an array of strings (dropped by
    // fetchCapabilitiesBody), means the server honours no optional kb_query
    // filter. Unknown names are ignored.
    const filters = (caps as { query_filters?: unknown }).query_filters;
    if (isStringArray(filters)) {
      read.query_filters = CITED_FILTER_FIELDS.filter(f => filters.includes(f));
    }
    return read;
  }

  /**
   * A failed capabilities read as the typed error callers see. The
   * already-typed errors (E-KB-HTTP-AUTH for a 401) pass through as on any route. Any
   * other HTTP status is never a raw HTTP error: a 5xx or 429 (a restarting or
   * rate-limiting server, a gateway with no backend) is E-KB-HTTP-UNREACHABLE
   * naming the status (the caller's own request was never sent, so it is safe
   * to retry); any other status (403/405 from a gateway) is
   * E-KB-HTTP-UNSUPPORTED naming the capabilities read.
   */
  private capabilitiesHttpError(err: unknown): unknown {
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code !== 'string' || !code.startsWith('HTTP_') || code === 'HTTP_401') return err;
    const status = Number(code.slice(5));
    if (isServerUnavailable(err)) return this.serverUnavailableError('GET /api/kb/capabilities', err as Error);
    return new KbHttpUnsupportedError(
      `GET /api/kb/capabilities (the KB server at ${this.displayUrl} answered HTTP ${status})`,
      'nothing was sent',
      'fix the KB server (or the gateway in front of it) so GET /api/kb/capabilities answers {contract, routes, branch_aware}, or 404/501 when it has no such route.',
    );
  }

  /**
   * E-KB-HTTP-UNREACHABLE for a 5xx or 429 answer to the capabilities read or
   * to a read, or a 429 or 503 answer to a write: the server's state
   * (restarting, rate limiting, a gateway with no backend), never the fault
   * of the request. A 429 says the request was rate limited and carries the
   * Retry-After value when the answer had one.
   */
  private serverUnavailableError(operation: string, err: Error): KbHttpUnreachableError {
    const rateLimit = isHttp429(err) ? { retryAfter: retryAfterOf(err) } : undefined;
    return new KbHttpUnreachableError(this.displayUrl, operation, `${operation} answered ${err.message}`, rateLimit);
  }

  /** E-KB-HTTP-UNSUPPORTED naming `route`: the server does not serve it. */
  private routeUnsupported(route: KbRoute, why: string): KbHttpUnsupportedError {
    return new KbHttpUnsupportedError(
      `the ${route} route (the KB server at ${this.displayUrl} ${why})`,
      'nothing was sent',
      `use a KB server that serves the ${route} route, or a local SQLite KB (kb_setup provider sqlite).`,
    );
  }

  /** Throws E-KB-HTTP-UNSUPPORTED naming `route` unless the server's capabilities list it. */
  private async requireRoute(route: KbRoute): Promise<void> {
    const caps = await this.capabilities();
    if (!caps.routes.includes(route)) throw this.routeUnsupported(route, 'does not list it in GET /api/kb/capabilities');
  }

  /** True when the server's capabilities list `route`. */
  async servesRoute(route: KbRoute): Promise<boolean> {
    return (await this.capabilities()).routes.includes(route);
  }

  /**
   * One request to a route: refused before sending when the server's
   * capabilities do not list it. For an optional route a 404 or 501 also means
   * "not served" and becomes E-KB-HTTP-UNSUPPORTED, never a raw HTTP error --
   * except a 404 whose body code says the ENTRY is unknown (ENTRY_NOT_FOUND /
   * E-ENTRY-NOT-FOUND), which is passed on for the caller to report.
   */
  private async routeRequest<T>(
    route: KbRoute,
    method: string,
    pathname: string,
    body?: unknown,
    queryParams?: Record<string, string>,
  ): Promise<T> {
    try {
      await this.requireRoute(route);
    } catch (err) {
      // Name the operation the caller asked for, not the capabilities read.
      if (err instanceof KbHttpUnreachableError) {
        throw err.forOperation(this.displayUrl, `${method} ${pathname}`);
      }
      throw err;
    }
    try {
      return await this.request<T>(method, pathname, body, queryParams);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const optional = (KB_OPTIONAL_ROUTES as readonly string[]).includes(route);
      const entryNotFound = code === 'HTTP_404' && ENTRY_NOT_FOUND_CODES.has(serverCodeOf(err) ?? '');
      if (optional && !entryNotFound && (code === 'HTTP_404' || code === 'HTTP_501')) {
        throw this.routeUnsupported(route, `answered ${method} ${pathname} with HTTP ${code.slice(5)}`);
      }
      throw err;
    }
  }

  // Nothing to open locally: every operation is a request to the server.
  async init(): Promise<void> {}

  /**
   * One write request (capture, invalidate with files, feedback, promote,
   * demote). Nothing is queued. Never a raw HTTP error:
   *   - a 429 or 503 answering the write is E-KB-HTTP-UNREACHABLE naming the
   *     status: the server refused it before handling it, so the caller may
   *     repeat it;
   *   - any other 5xx is E-KB-HTTP-SERVER-ERROR: the request reached the
   *     server, so whether it took effect is unknown and it must not be
   *     retried blindly;
   *   - a server that cannot be reached (or whose capabilities read answers
   *     5xx/429, so the write is never sent) is E-KB-HTTP-UNREACHABLE, thrown
   *     as is for the caller to retry.
   */
  private async writeRequest<T>(route: KbRoute, pathname: string, body: unknown): Promise<T> {
    try {
      return await this.routeRequest<T>(route, 'POST', pathname, body);
    } catch (err) {
      throw this.answeredError(err, `POST ${pathname}`, 'write');
    }
  }

  /**
   * One read request (query, context, prime, list). A 5xx or 429 answering it
   * is never a raw HTTP error: every one is E-KB-HTTP-UNREACHABLE naming the
   * status (a read writes nothing, so repeating it is safe). Nothing is
   * answered from a local store or the bible instead.
   */
  private async readRequest<T>(
    route: KbRoute,
    method: string,
    pathname: string,
    body?: unknown,
    queryParams?: Record<string, string>,
  ): Promise<T> {
    try {
      return await this.routeRequest<T>(route, method, pathname, body, queryParams);
    } catch (err) {
      throw this.answeredError(err, `${method} ${pathname}`, 'read');
    }
  }

  /**
   * A 5xx or 429 answering `operation` as its typed error; any other error as
   * is. A read: every 5xx or 429 is E-KB-HTTP-UNREACHABLE. A write: 429 and
   * 503 are E-KB-HTTP-UNREACHABLE, any other 5xx is E-KB-HTTP-SERVER-ERROR.
   */
  private answeredError(err: unknown, operation: string, kind: 'write' | 'read'): unknown {
    if (kind === 'read' ? isServerUnavailable(err) : isRetryableStatus(err)) {
      return this.serverUnavailableError(operation, err as Error);
    }
    if (isServerUnavailable(err)) return new KbHttpServerError(this.displayUrl, operation, (err as Error).message);
    return err;
  }

  /**
   * One read that should carry count_usage=false when `uncounted` (spec 4.6).
   * Every server MUST accept the field; a server that still answers HTTP 400
   * to it is retried once without it (the read is then counted) and WARNed
   * about once per server, so the engine read is not lost.
   */
  private async uncountedRead<T>(uncounted: boolean, send: (withCountUsage: boolean) => Promise<T>): Promise<T> {
    if (!uncounted) return send(false);
    try {
      return await send(true);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'HTTP_400') throw err;
      const result = await send(false);
      if (!countUsageRefusedWarned.has(this.baseUrl)) {
        countUsageRefusedWarned.add(this.baseUrl);
        logWarn('kb-http', `the KB server at ${this.displayUrl} answered HTTP 400 to a read carrying count_usage (memory-contract v1 spec 4.6 requires every server to accept it); engine reads are retried without it and counted as usage on this server.`);
      }
      return result;
    }
  }

  async capture(input: KBEntryInput): Promise<{ id: string; audn_decision: AudnDecision }> {
    return this.writeRequest('capture', '/api/kb/capture', input);
  }

  async query(opts: QueryOptions): Promise<KBResult> {
    const params: Record<string, string> = {};
    if (opts.query) params.query = opts.query;
    if (opts.type) params.type = opts.type;
    if (opts.limit !== undefined) params.limit = String(opts.limit);
    if (opts.l1_only) params.l1_only = 'true';
    if (opts.include_stale) params.include_stale = 'true';
    if (opts.include_superseded) params.include_superseded = 'true';
    if (opts.confidence?.length) params.confidence = opts.confidence.join(',');
    if (opts.exclude_disputed) params.exclude_disputed = 'true';
    if (opts.flagged_only) params.flagged_only = 'true';
    // Discrete FTS terms travel as a JSON array (a term may contain a comma).
    if (opts.fts_terms?.length) params.fts_terms = JSON.stringify(opts.fts_terms);
    // Exact-id lookup (kb_query's L2 fetch), also a JSON array.
    if (opts.ids?.length) params.ids = JSON.stringify(opts.ids);
    // MEMBER own-scope: the server narrows on the owner tag when the caller
    // set no tag of its own; the result is re-filtered below either way, at
    // every tier. A MEMBER mixed-tier read gets the other members' CONFIRMED
    // entries from its CONFIRMED half (kb-self.ts getMemberSplitRead), never
    // from an owner-tagged read.
    const tag = opts.tag ?? opts.owner_tag;
    if (tag) params.tag = tag;
    // An engine read (usage counting off, kb-usage-counting.ts) asks the server
    // not to count it (spec 4.6); an agent read sends nothing.
    const uncounted = !usageCounted();
    // The cited filter (files / symbols) is sent only to a server whose
    // capabilities list it in query_filters: a server that does not would
    // ignore the unknown parameter and answer unfiltered, so the filter is
    // refused here instead (spec 2.9.1), before anything is sent.
    if (hasCitedFilter(opts.cited)) {
      const cited = normalizeCitedFilter(opts.cited);
      const needed: CitedFilterField[] = [
        ...(cited.files.length ? ['files' as const] : []),
        ...(cited.symbols.length ? ['symbols' as const] : []),
      ];
      let listed: CitedFilterField[];
      try {
        listed = (await this.capabilities()).query_filters ?? [];
      } catch (err) {
        if (err instanceof KbHttpUnreachableError) {
          throw err.forOperation(this.displayUrl, 'GET /api/kb/query');
        }
        throw err;
      }
      const missing = needed.filter(f => !listed.includes(f));
      if (missing.length) {
        throw new KbHttpUnsupportedError(
          `the kb_query ${missing.join(' and ')} filter (the KB server at ${this.displayUrl} does not list it in query_filters of GET /api/kb/capabilities)`,
          'nothing was read',
          'drop the files/symbols filter, use a KB server that lists it in query_filters, or a local SQLite KB (kb_setup provider sqlite).',
        );
      }
      if (cited.files.length) params.files = JSON.stringify(cited.files);
      if (cited.symbols.length) params.symbols = JSON.stringify(cited.symbols);
    }

    const result = await this.uncountedRead(uncounted, send => this.readRequest<KBResult>(
      'query', 'GET', '/api/kb/query', undefined, send ? { ...params, count_usage: 'false' } : params,
    ));
    return opts.owner_tag ? this.keepOwned(result, opts.owner_tag, opts.tag) : result;
  }

  async context(
    files: string[],
    confidence?: Confidence[],
    excludeDisputed?: boolean,
    ownerTag?: string,
  ): Promise<FileContextResult[]> {
    const ctxParams: Record<string, string> = { files: files.join(',') };
    if (confidence?.length) ctxParams.confidence = confidence.join(',');
    if (excludeDisputed) ctxParams.exclude_disputed = 'true';
    // MEMBER own-scope: the server picks each file's newest entry among the
    // caller's own (as the SQLite provider does in SQL), so another member's
    // newer entry cannot hide it; ownership is re-checked below.
    if (ownerTag) ctxParams.tag = ownerTag;
    const result = await this.readRequest<{ results: FileContextResult[] }>(
      'context', 'GET', '/api/kb/context', undefined, ctxParams
    );
    if (!ownerTag) return result.results;
    return this.keepOwnedSummaries(result.results, await this.ownedIds(ownerTag));
  }

  /**
   * POST /api/kb/invalidate {ids}: id-level discard through the same write
   * path as invalidate(). opts are applied here BEFORE anything is sent, so an
   * id the caller may not discard never leaves the process:
   *  - ownerTag (MEMBER own-scope): ids not among the caller's own entries are
   *    reported in not_found (indistinguishable from unknown ids, as the
   *    SQLite provider does) and not sent;
   *  - keepConfirmed: live CONFIRMED ids are reported in refused and not sent.
   * Either option looks up exactly the given ids, so the answer does not depend
   * on how many entries the KB or the member holds.
   * The reply is mapped faithfully: per-id lists ({discarded, not_found,
   * already_discarded, refused}) are used as given; a bare {invalidated: N}
   * confirms every sent id only when N covers them all, otherwise none is
   * claimed and the sent ids are reported in `unconfirmed`.
   */
  async discard(ids: string[], opts?: RetireOptions): Promise<DiscardResult> {
    const result: DiscardResult = { discarded: [], not_found: [], already_discarded: [] };
    if (opts?.keepConfirmed) result.refused = [];
    let candidates = [...new Set(ids)];
    if (opts?.ownerTag || opts?.keepConfirmed) {
      const held = await this.entriesById(candidates);
      const sendable: string[] = [];
      for (const id of candidates) {
        const entry = held.get(id);
        if (!entry || (opts.ownerTag && !hasTag(entry, opts.ownerTag))) result.not_found.push(id);
        else if (entry.superseded_at) result.already_discarded.push(id);
        else if (opts.keepConfirmed && entry.confidence === 'CONFIRMED') result.refused!.push(id);
        else sendable.push(id);
      }
      candidates = sendable;
    }
    if (candidates.length === 0) return result;

    let reply: Record<string, unknown>;
    try {
      reply = await this.writeRequest<Record<string, unknown>>('invalidate', '/api/kb/invalidate', { ids: candidates });
    } catch (err) {
      // A server whose invalidate route takes only {files} answers 400 or 422;
      // one without the route answers 404 or 501.
      if (!['HTTP_400', 'HTTP_404', 'HTTP_422', 'HTTP_501'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      throw new KbHttpUnsupportedError(
        `kb_invalidate {ids} (the KB server at ${this.displayUrl} refused it: ${(err as Error).message})`,
        'nothing was discarded',
        'upgrade the KB server if its POST /api/kb/invalidate does not accept {ids}; otherwise correct what its message names.',
      );
    }
    const strings = (v: unknown): string[] | undefined =>
      Array.isArray(v) && v.every(x => typeof x === 'string') ? v as string[] : undefined;
    const discarded = strings(reply?.discarded);
    if (discarded) {
      const sent = new Set(candidates);
      result.discarded.push(...discarded.filter(id => sent.has(id)));
      const sentOnly = (v: unknown) => (strings(v) ?? []).filter(id => sent.has(id));
      result.not_found.push(...sentOnly(reply.not_found));
      result.already_discarded.push(...sentOnly(reply.already_discarded));
      const refused = sentOnly(reply.refused);
      if (refused.length > 0) (result.refused ??= []).push(...refused);
      // An id the server's lists do not account for is not claimed as discarded.
      const accounted = new Set([...result.discarded, ...result.not_found, ...result.already_discarded, ...(result.refused ?? [])]);
      const missing = candidates.filter(id => !accounted.has(id));
      if (missing.length > 0) result.unconfirmed = missing;
      return result;
    }
    const n = reply?.invalidated;
    if (typeof n !== 'number') {
      throw new Error(
        `kb_invalidate: KB server at ${this.displayUrl} returned an ids reply with neither `
        // Only the key names: the body itself is not redacted or bounded.
        + `discarded nor invalidated (keys: ${boundErrorText(Object.keys(reply ?? {}).join(', '))})`,
      );
    }
    if (n >= candidates.length) {
      result.discarded.push(...candidates);
    } else {
      result.unconfirmed = candidates;
      result.server_invalidated = n;
    }
    return result;
  }

  /**
   * The entries the server holds for exactly these ids, any tier, stale and
   * superseded ones included. Not counted as a retrieval. Sent in chunks, since
   * the ids travel in the URL. Throws KbHttpUnsupportedError when the server
   * ignores the ids filter or returns an entry without a tags array: neither
   * ownership nor tier can be decided then.
   */
  private async entriesById(ids: string[]): Promise<Map<string, KBEntry>> {
    const held = new Map<string, KBEntry>();
    for (let i = 0; i < ids.length; i += IDS_PER_LOOKUP) {
      const chunk = ids.slice(i, i + IDS_PER_LOOKUP);
      const { results } = await runWithUsageCounting(false, () => this.query({
        ids: chunk,
        limit: chunk.length,
        confidence: ['CONFIRMED', 'INFERRED', 'UNVERIFIED'],
        include_stale: true,
        include_superseded: true,
      }));
      for (const e of results ?? []) {
        if (!chunk.includes(e.id) || !Array.isArray((e as { tags?: unknown }).tags)) {
          throw new KbHttpUnsupportedError(
            `kb_invalidate {ids} in a MEMBER session (the KB server at ${this.displayUrl} did not answer GET /api/kb/query?ids= with just those entries and their tags)`,
            'nothing was discarded',
            'use a KB server that serves the ids filter, or a local SQLite KB (kb_setup provider sqlite).',
          );
        }
        held.set(e.id, e);
      }
    }
    return held;
  }

  async invalidate(files: string[]): Promise<{ invalidated: number }> {
    return this.writeRequest('invalidate', '/api/kb/invalidate', { files });
  }

  /**
   * kb_feedback over the remote KB: POST /api/kb/feedback with the
   * memory-contract v1 kb_feedback request body {id, reason, role} (role
   * carries the already-validated author). The server owns the entry, so the
   * server decides stale/flagged; this method returns its response as is and
   * never writes or invents confidence, and never touches a local store.
   * Nothing is queued: an unreachable server or a 429/503 answer
   * (E-KB-HTTP-UNREACHABLE), any other 5xx answer (E-KB-HTTP-SERVER-ERROR)
   * or a refused token
   * (E-KB-HTTP-AUTH) is thrown for the caller to handle.
   */
  async feedback(id: string, reason: string, author: string): Promise<HttpKbFeedbackResult> {
    return this.writeRequest('feedback', '/api/kb/feedback', { id, reason, role: author });
  }

  // No remote route for the entry graph, and no local store stands in for the
  // server: an entry's links are not known here.
  async getLinked(_id: string): Promise<KBEntry[]> {
    return [];
  }

  // Delivery telemetry has no remote route. Nothing is written locally: the
  // per-repo DB is not this KB.
  async touch(_ids: string[]): Promise<number> {
    return 0;
  }

  // "Is the row I hold still live CONFIRMED" is a question about a local
  // store; over http there is none. The prime cold seed (the only caller)
  // never runs under an http provider, so reaching this is a bug: refuse
  // rather than answer from a local store.
  getLiveConfirmedState(_ids: string[]): Map<string, boolean> {
    throw new KbHttpUnsupportedError('the bible liveness check', 'nothing was read', 'this is an internal call that must not run under the http KB provider; report it.');
  }

  // No remote route for related claims: degrade to "no related claims"
  // rather than reading a local store.
  async relatedClaims(_ids: string[], _limit?: number, _filter?: EntryTrustFilter): Promise<KBEntry[]> {
    return [];
  }

  async prime(opts: PrimeOptions): Promise<PrimedContext> {
    // owner_tag is internal (never part of the contract body); it is applied
    // to the server's answer here instead.
    const { owner_tag: ownerTag, ...rest } = opts;
    // An engine read asks the server not to count it (spec 4.6).
    const primed = await this.uncountedRead(!usageCounted(), send => this.readRequest<PrimedContext>(
      'prime', 'POST', '/api/kb/prime', send ? { ...rest, count_usage: false } : rest,
    ));
    if (!ownerTag) return primed;
    const owned = await this.ownedIds(ownerTag);
    return {
      ...primed,
      top_entries: (primed.top_entries ?? []).filter(e => hasTag(e, ownerTag)),
      fresh_summaries: this.keepOwnedSummaries(primed.fresh_summaries ?? [], owned),
    };
  }

  // Remote-only: the id exists on the server, so a connection error is
  // surfaced instead of falling back to the local store.
  // Promote by id, with no list lookup first: the server refuses an unknown,
  // superseded or out-of-scope id itself, and that refusal is surfaced (a 404
  // as the same "Entry not found: <id>" the SQLite provider throws, any other
  // status with the server's own title/code/detail). opts.ownerTag (MEMBER
  // own-scope) is not checked here: which entries a caller may promote is the
  // server's scope decision, not a fleet-side tag check.
  async promote(
    id: string,
    reason?: string,
    opts?: { ownerTag?: string },
  ): Promise<PromoteResult> {
    const body: { id: string; reason?: string } = { id };
    if (reason !== undefined) body.reason = reason;
    let result: Record<string, unknown>;
    try {
      result = await this.writeRequest<Record<string, unknown>>('promote', '/api/kb/promote', body);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'HTTP_404') {
        if (ENTRY_NOT_FOUND_CODES.has(serverCodeOf(err) ?? '')) {
          throw entryNotFoundOnServer(id, err as NodeJS.ErrnoException);
        }
        // Spec 2.9.1: an unknown entry is 404 with body code ENTRY_NOT_FOUND.
        // Any other 404 is the route itself missing (a server older than
        // the capabilities route that never served promote), not the entry.
        throw new KbHttpUnsupportedError(
          `the promote route (the KB server at ${this.displayUrl} answered POST /api/kb/promote with ${(err as Error).message}, without body code ENTRY_NOT_FOUND)`,
          'nothing was promoted',
          'upgrade the KB server to one that serves POST /api/kb/promote and answers an unknown entry 404 with body code ENTRY_NOT_FOUND (memory-contract v1 spec 2.9.1).',
        );
      }
      throw err;
    }
    const before = result?.previous_confidence;
    const after = result?.new_confidence;
    if (typeof before !== 'string' || typeof after !== 'string') {
      throw new Error(
        `kb_promote: KB server at ${this.displayUrl} returned a promote response without `
        + `previous_confidence/new_confidence: ${JSON.stringify(result)}`,
      );
    }
    // Basis re-stamp at HEAD: passed through when the server reports it. A
    // reply with no basis_stamped at all comes from a server that does not
    // re-stamp (or cannot say so), which is stated explicitly, never silently.
    const out: PromoteResult = {
      id: typeof result.id === 'string' ? result.id : id,
      confidence_before: before as Confidence,
      confidence_after: after as Confidence,
    };
    if (typeof result.basis_stamped === 'boolean') out.basis_stamped = result.basis_stamped;
    if (typeof result.rebased === 'boolean') out.rebased = result.rebased;
    if (Array.isArray(result.previous_basis_files_changed)
      && result.previous_basis_files_changed.every(f => typeof f === 'string')) {
      out.previous_basis_files_changed = result.previous_basis_files_changed as string[];
    }
    if (Array.isArray(result.unstamped_files)) {
      const files = (result.unstamped_files as unknown[]).filter((f): f is PromoteUnstampedFile =>
        !!f && typeof f === 'object' && typeof (f as PromoteUnstampedFile).path === 'string'
        && ((f as PromoteUnstampedFile).reason === 'absent_at_head' || (f as PromoteUnstampedFile).reason === 'uncommitted_edit'));
      out.unstamped_files = files;
    }
    // Tolerant read of an optional deferral: the server accepted the promote
    // but did not change the tier. A reply that did change it is not deferred,
    // whatever it claims.
    if (out.confidence_before === out.confidence_after) {
      if (typeof result.deferred === 'boolean') out.deferred = result.deferred;
      if (typeof result.deferred_reason === 'string') out.deferred_reason = result.deferred_reason;
    }
    if (out.basis_stamped === undefined && out.deferred !== true) {
      out.basis_stamp_unsupported = 'E-KB-HTTP-UNSUPPORTED: re-stamping the source-file basis at HEAD is not supported by the KB server at '
        + this.displayUrl + ' (its promote reply carries no basis_stamped); the confidence change was applied, the stored basis was not re-based.';
    }
    return out;
  }

  /**
   * GET /api/kb/list, an optional route: a server that does not list it, or
   * answers it 404/501, is E-KB-HTTP-UNSUPPORTED rather than a bare HTTP error.
   */
  private async listRequest(params: Record<string, string>): Promise<{ results?: KBEntry[] }> {
    return this.readRequest<{ results?: KBEntry[] }>('list', 'GET', '/api/kb/list', undefined, params);
  }

  /**
   * Every live entry the server holds with `ownerTag`, any tier. Reads the
   * no-bump list route, so an ownership check is not counted as a retrieval.
   * Asks the server to narrow on the tag and re-checks each entry, so a server
   * that ignores the tag parameter cannot widen the result. Throws
   * KbHttpUnsupportedError when the server returns entries without a tags
   * array: ownership cannot be decided then.
   */
  private async ownedEntries(ownerTag: string): Promise<KBEntry[]> {
    const result = await this.listRequest({
      tag: ownerTag,
      confidence: 'CONFIRMED,INFERRED,UNVERIFIED',
      include_stale: 'true',
      limit: String(OWNED_LOOKUP_LIMIT),
    });
    const entries = result.results ?? [];
    if (entries.some(e => !Array.isArray((e as { tags?: unknown }).tags))) {
      throw new KbHttpUnsupportedError(
        'member own-scope (the server returned entries without tags)',
        'nothing was read',
        'use a KB server that returns entry tags, or a local SQLite KB (kb_setup provider sqlite).',
      );
    }
    return entries.filter(e => hasTag(e, ownerTag));
  }

  private async ownedIds(ownerTag: string): Promise<Set<string>> {
    return new Set((await this.ownedEntries(ownerTag)).map(e => e.id));
  }

  /**
   * kb_list over the server's no-bump GET /api/kb/list route, with the same
   * options as SqliteProvider.list. A MEMBER own-scope read (owner_tag) asks
   * the server to narrow on that tag when the caller set no tag of its own,
   * and is re-filtered on the entries' tags either way. Remote-only: the
   * listing is not answered from a local store when the server is down.
   */
  async list(opts: KbListOptions): Promise<KBEntry[]> {
    const params: Record<string, string> = {};
    if (opts.confidence?.length) params.confidence = opts.confidence.join(',');
    if (opts.type) params.type = opts.type;
    if (opts.module) params.module = opts.module;
    if (opts.symbol) params.symbol = opts.symbol;
    if (opts.exclude_disputed) params.exclude_disputed = 'true';
    if (opts.include_stale) params.include_stale = 'true';
    const tag = opts.tag ?? opts.owner_tag;
    if (tag) params.tag = tag;
    // A limit is only exact when the server applied every filter itself: with
    // both a caller tag and an owner tag, the owner filter runs here, after.
    const filteredHere = opts.owner_tag !== undefined && opts.tag !== undefined;
    if (opts.limit !== undefined && !filteredHere) params.limit = String(opts.limit);
    const result = await this.listRequest(params);
    const entries = result.results ?? [];
    if (opts.owner_tag === undefined) return entries;
    const owned = entries.filter(e => hasTag(e, opts.owner_tag!) && (opts.tag === undefined || hasTag(e, opts.tag)));
    return opts.limit !== undefined ? owned.slice(0, opts.limit) : owned;
  }

  /**
   * Query results restricted to entries carrying ownerTag (and the caller's
   * own tag filter, when it set one). Filtering happens after the server's
   * limit, so a member can get fewer results than it asked for.
   */
  private keepOwned(result: KBResult, ownerTag: string, tag?: string): KBResult {
    const results = (result.results ?? [])
      .filter(e => hasTag(e, ownerTag) && (tag === undefined || hasTag(e, tag)));
    return { ...result, results, total: results.length };
  }

  /**
   * Context summaries carry only an entry id, so ownership is decided against
   * the caller's own entry ids. A summary from another member's entry, or one
   * with no entry id (ownership unknown), is reported as missing for that
   * file, as the SQLite provider does when the caller has no entry for it.
   */
  private keepOwnedSummaries(results: FileContextResult[], owned: Set<string>): FileContextResult[] {
    return results.map(r =>
      r.entry_id === undefined || !owned.has(r.entry_id) ? { file: r.file, status: 'missing' as const } : r);
  }

  /**
   * POST /api/kb/demote {id, reason, evidence_files}: an OPTIONAL route. Only
   * sent when the server's capabilities list demote; otherwise (or on a 404 /
   * 501 from the route) E-KB-HTTP-UNSUPPORTED naming the route, and nothing
   * is changed. Like promote(), sent by id with no fleet-side tag check: the
   * server enforces which ids the caller may demote (opts.ownerTag is not
   * sent). An entry the server does not know is "Entry not found".
   * The server validates evidence_files (spec 2.9.1); fleet checks first that
   * each is repo-relative with no '..' segment and sends nothing otherwise.
   */
  async demote(
    id: string,
    reason: string,
    evidenceFiles: string[],
    _opts?: { ownerTag?: string },
  ): Promise<{ id: string; confidence_before: Confidence; confidence_after: Confidence }> {
    const outside = evidenceFiles.filter(isAbsoluteOrTraversing);
    if (outside.length > 0) {
      throw new Error(
        `E-DEMOTE-EVIDENCE-UNRESOLVED: kb_demote evidence is absolute or contains a '..' segment: ${outside.join(', ')}. `
        + `Evidence paths are repo-relative; nothing was sent to the KB server. Entry: ${id}`,
      );
    }
    let result: Record<string, unknown>;
    try {
      result = await this.writeRequest<Record<string, unknown>>('demote', '/api/kb/demote', {
        id, reason, evidence_files: evidenceFiles,
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'HTTP_404') {
        throw entryNotFoundOnServer(id, err as NodeJS.ErrnoException);
      }
      throw err;
    }
    const before = result?.previous_confidence;
    const after = result?.new_confidence;
    if (typeof before !== 'string' || typeof after !== 'string') {
      throw new Error(
        `kb_demote: KB server at ${this.displayUrl} returned a demote response without `
        + `previous_confidence/new_confidence: ${JSON.stringify(result)}`,
      );
    }
    return {
      id: typeof result.id === 'string' ? result.id : id,
      confidence_before: before as Confidence,
      confidence_after: after as Confidence,
    };
  }

  /**
   * POST /api/kb/withdraw {withdrawals: [{id, at, reason, note?, evidence_files?}]}:
   * an OPTIONAL route that applies merged-bible tombstones on the server. Only
   * sent when the server's capabilities list withdraw; otherwise (or on a 404 /
   * 501 from the route) E-KB-HTTP-UNSUPPORTED naming the route, and nothing is
   * changed. Answers one {id, outcome} per withdrawal, outcome withdrawn |
   * repromoted | not_confirmed | not_found (not_confirmed counts as done: the
   * route is idempotent). Evidence is optional; fleet checks first that each
   * path present is repo-relative with no '..' segment and sends nothing
   * otherwise (E-DEMOTE-EVIDENCE-UNRESOLVED). An empty list sends nothing.
   */
  async withdraw(withdrawals: KbWithdrawalRequest[]): Promise<KbWithdrawalResult[]> {
    if (withdrawals.length === 0) return [];
    const outside = withdrawals.flatMap(w => (w.evidence_files ?? []).filter(isAbsoluteOrTraversing));
    if (outside.length > 0) {
      throw new Error(
        `E-DEMOTE-EVIDENCE-UNRESOLVED: withdrawal evidence is absolute or contains a '..' segment: ${outside.join(', ')}. `
        + 'Evidence paths are repo-relative; nothing was sent to the KB server.',
      );
    }
    const body = { withdrawals: withdrawals.map(w => ({
      id: w.id, at: w.at, reason: w.reason,
      ...(w.note !== undefined ? { note: w.note } : {}),
      ...(w.evidence_files !== undefined ? { evidence_files: w.evidence_files } : {}),
    })) };
    const result = await this.writeRequest<Record<string, unknown>>('withdraw', '/api/kb/withdraw', body);
    const results = result?.results;
    const valid = Array.isArray(results) && results.every(r =>
      r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string'
      && (KB_WITHDRAWAL_OUTCOMES as readonly string[]).includes((r as { outcome?: unknown }).outcome as string));
    if (!valid) {
      throw new Error(
        `kb withdraw: KB server at ${this.displayUrl} returned a withdraw response without `
        + `results [{id, outcome}]: ${JSON.stringify(result)}`,
      );
    }
    return (results as KbWithdrawalResult[]).map(r => ({ id: r.id, outcome: r.outcome }));
  }

  async sync(_opts?: SyncOptions): Promise<SyncResult> {
    return { synced: false, reason: 'local-only provider' };
  }

  // T2.1 (F5, D4): no /api/kb/stats route exists on the remote KB server yet,
  // so this is a documented not-supported result -- NEVER throw. Returns a
  // shape-complete ProviderStats (all-zero/null) so callers do not need a
  // separate branch just to render an unsupported provider.
  async stats(_opts?: { symbols?: string[] }): Promise<ProviderStats> {
    return {
      supported: false,
      reason: 'kb_stats is not supported over the remote HTTP KB provider',
      totals: {
        by_confidence: { CONFIRMED: 0, INFERRED: 0, UNVERIFIED: 0 },
        by_type: { 'context-cache': 0, learning: 0, knowledge: 0, runbook: 0, 'user-directive': 0 },
        total: 0,
      },
      stale: 0,
      flagged: 0,
      superseded: 0,
      retrieval: { entries_retrieved: 0, total_uses: 0, hit_rate: null },
      promote_ratio: null,
    };
  }
}
