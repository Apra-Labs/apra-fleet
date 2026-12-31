import http from 'node:http';
import fs from 'node:fs';
import { runWithUsageCounting } from '../services/knowledge/kb-usage-counting.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { secretsEqual } from '../services/member-access-secret.js';
import { FLEET_DIR } from '../paths.js';
import { createKbProviders, kbEmbedderSource } from '../services/knowledge/kb-providers.js';
import { KB_CONFIG_PATH } from '../services/knowledge/kb-config.js';
import { HttpKbProvider } from '../services/knowledge/http-provider.js';
import { validateFilePaths, isAbsoluteOrTraversing } from '../services/knowledge/path-validation.js';
import { encryptPassword, decryptPassword } from '../utils/crypto.js';
import { validateAuthor } from '../tools/kb-feedback.js';
import { KbCaptureRejected } from '../services/knowledge/types.js';
import { requireSqliteProject } from '../services/knowledge/require-sqlite-project.js';
import { CitedFilterError } from '../services/knowledge/cited-filter.js';
import { KB_LOCAL_CAPABILITIES, localKbCapabilities } from '../services/knowledge/kb-local-capabilities.js';
import type { KBEntry, KBEntryInput, Confidence } from '../services/knowledge/types.js';
import { guardRequestHandler } from '../utils/http-request-guard.js';
import { holdIdleConnections } from '../utils/http-keep-alive.js';

// my-beads-db-0cd.15 (reopened): startKbServer is an exported library function
// that tests/knowledge/kb-server.test.ts imports and calls IN-PROCESS. The
// http-provider refusal used to call process.exit(1) directly, which would
// kill the vitest worker mid-suite on any host whose KB config selects
// provider=http, instead of failing a test. Throwing a named error (mirroring
// SelfHostedProductionDeployRefusedError, packages/apra-fleet-se/fleet-sprint/
// phases/deploy.mjs) keeps the refusal testable in-process while the CLI
// entry point (src/index.ts's `kb-server` branch) still exits nonzero before
// binding via its existing .catch(err => { ...; process.exit(1); }).
export class KbServerHttpProviderRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KbServerHttpProviderRefusedError';
  }
}

const MAX_BODY_SIZE = 1_048_576; // 1MB

/** Header every HttpKbProvider request carries: the project slug it is for. */
export const KB_PROJECT_HEADER = 'x-kb-project';

/**
 * What GET /api/kb/capabilities answers: every contract route (the server
 * always serves a local SQLite KB): localKbCapabilities, the answer
 * kb_capabilities returns for a SQLite project KB, so routes, filters and
 * `semantic` cannot drift. `semantic` is true only while the served provider
 * has an embedder attached and embedding is not disabled (false when it is off
 * for this process, e.g. APRA_FLEET_KB_EMBED=off, or embedding.model is none),
 * so the server never advertises a ranking it cannot do.
 */
export const KB_SERVER_CAPABILITIES = KB_LOCAL_CAPABILITIES;

export const kbServerCapabilities = localKbCapabilities;

/** A demote refusal's taxonomy code at the start of SqliteProvider.demote's message (answered 422). */
const DEMOTE_REFUSAL_CODE = /^(E-DEMOTE-[A-Z-]+):/;
/**
 * How SqliteProvider.promote's refusals of the promote ladder begin
 * (superseded, user-directive, unresolved basis; trivial reason). Only these
 * are 422 PROMOTE_REFUSED; any other promote error is a server fault (500).
 */
const PROMOTE_REFUSAL_PREFIXES = ['Cannot promote ', 'kb_promote requires a reason'];
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 100;

const TOKEN_DIR = path.join(FLEET_DIR, 'knowledge');
const TOKEN_PATH = path.join(TOKEN_DIR, 'kb-server.token');

// --- Rate limiter ---
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count++;
  return bucket.count <= RATE_LIMIT_MAX;
}

// --- Token management ---
function getOrCreateToken(): string {
  if (!fs.existsSync(TOKEN_DIR)) {
    fs.mkdirSync(TOKEN_DIR, { recursive: true });
  }
  if (fs.existsSync(TOKEN_PATH)) {
    const encrypted = fs.readFileSync(TOKEN_PATH, 'utf-8').trim();
    return decryptPassword(encrypted);
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_PATH, encryptPassword(token), { mode: 0o600 });
  return token;
}

/**
 * `kb-server --generate-token`: write a fresh encrypted token to the token file
 * (creating its folder), and return the token and the absolute path written.
 * Never binds a port or opens the KB provider. A failure (folder not creatable,
 * file not writable) throws an Error naming the path and the reason, and leaves
 * no partial file behind (the write goes to a temp file, then a rename).
 */
export function generateNewToken(tokenPath: string = TOKEN_PATH): { token: string; path: string } {
  const abs = path.resolve(tokenPath);
  const tmp = `${abs}.${process.pid}.tmp`;
  const token = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(tmp, encryptPassword(token), { mode: 0o600 });
    fs.renameSync(tmp, abs);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    const e = err as NodeJS.ErrnoException;
    throw new Error(`cannot write KB server token file ${abs}: ${e.code ? `${e.code}: ` : ''}${e.message}`);
  }
  return { token, path: abs };
}

/** CLI entry for --generate-token: refuses --token-file, writes the file, prints token and path. */
export function runGenerateToken(tokenFile?: string): void {
  if (tokenFile) {
    throw new Error('--generate-token cannot be combined with --token-file: the token comes from the file');
  }
  const { token, path: written } = generateNewToken();
  process.stdout.write(`KB server token: ${token}\nToken file written: ${written}\n`);
}

// --- Helpers ---
function jsonResponse(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_SIZE) {
        req.destroy();
        reject(new Error('BODY_TOO_LARGE'));
      }
      body += chunk.toString();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

/**
 * A query parameter carrying a JSON array of strings: undefined when absent,
 * null when present but not such an array (the caller answers 400).
 */
function stringArrayParam(url: URL, name: string): string[] | undefined | null {
  const raw = url.searchParams.get(name);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return Array.isArray(parsed) && parsed.every(t => typeof t === 'string') ? parsed : null;
}

function getClientIp(req: http.IncomingMessage): string {
  return req.socket.remoteAddress || '0.0.0.0';
}

const TOKEN_FILE_POLL_MS = 250;

function readTokenFile(tokenFile: string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(tokenFile, 'utf-8');
  } catch {
    throw new Error(`cannot read token file ${tokenFile}`);
  }
  const token = raw.trim();
  if (!token) throw new Error(`token file ${tokenFile} is empty`);
  return token;
}

export async function startKbServer(port: number, generateToken: boolean, dbPath?: string, tokenFile?: string): Promise<http.Server> {
  if (tokenFile && generateToken) {
    throw new Error('--generate-token cannot be combined with --token-file: the token comes from the file');
  }
  // Fail before any side effect when the token file is unusable.
  let serverToken: string;
  if (tokenFile) {
    serverToken = readTokenFile(tokenFile);
  }
  if (generateToken) {
    // --generate-token is a one-shot step handled by runGenerateToken (the CLI
    // exits after it); it must never fall through into serving.
    throw new Error('--generate-token does not start the server: use runGenerateToken');
  }

  if (!tokenFile) serverToken = getOrCreateToken();
  const providers = await createKbProviders();
  // KB server is a server, not a client: it must never silently become a
  // self-proxying HttpKbProvider just because the local KB config selects
  // provider=http. Fail fast with a single named error before binding rather
  // than accept remote hop behavior no caller of this server asked for.
  //
  // my-beads-db-u00.2: --db is a DELIBERATE escape hatch. An explicit --db
  // names the local database to serve, so the server serves that sqlite file
  // and never self-proxies -- the hazard this refusal exists for cannot arise.
  // The check therefore reads the CONFIG-selected provider, before the --db
  // override replaces it, and only refuses when there is no --db. Either way
  // the HttpKbProvider createKbProviders() already built is disposed first, as
  // every retired provider is.
  if (providers.project instanceof HttpKbProvider) {
    providers.project.dispose();
    if (!dbPath) {
      throw new KbServerHttpProviderRefusedError(
        `KB server refuses an http project provider: the KB config at ${KB_CONFIG_PATH} ` +
        `selects provider "http", and kb serve must serve a local database rather than ` +
        `proxy to a remote one. To proceed, either set provider to "sqlite" in that file ` +
        `(or re-run kb_setup with provider=sqlite), or pass --db <path> to serve an ` +
        `explicit local database.`,
      );
    }
  }
  // The --db override is built here, not taken from the shared provider cache,
  // so this server owns it and must close it on shutdown: an open sqlite
  // handle keeps the file locked (Windows refuses to delete it).
  let ownedProvider: { close(): void } | undefined;
  const releaseOwnedProvider = (): void => {
    const p = ownedProvider;
    ownedProvider = undefined;
    p?.close();
  };
  if (dbPath) {
    const { SqliteProvider } = await import('../services/knowledge/sqlite-provider.js');
    // Anchor capture basis checks at process.cwd(), the same repo root
    // createKbProviders() defaults to, so capture behaves identically with
    // and without --db.
    const overrideProvider = new SqliteProvider(dbPath, process.cwd());
    // The same embedder wiring as the config-selected provider.
    overrideProvider.attachEmbedder(kbEmbedderSource());
    await overrideProvider.init();
    // The project provider createKbProviders() built for this call is replaced
    // here and nothing else holds it (that call does not cache it), so close its
    // sqlite handle rather than leave the file locked.
    const replaced = providers.project as unknown as { close?: () => void };
    (providers as any).project = overrideProvider;
    if (!(replaced instanceof HttpKbProvider)) { try { replaced.close?.(); } catch { /* already closed */ } }
    ownedProvider = overrideProvider;
  }
  // Always a SqliteProvider here: an http config is refused above unless --db
  // replaced it, and the project provider is otherwise SQLite.
  const provider = requireSqliteProject(providers.project, 'kb serve');
  const serverProject = providers.projectSlug;
  process.stderr.write('[kb-server] project=' + serverProject + '\n');

  let lastTokenWarning: string | undefined;
  const server = http.createServer(guardRequestHandler('kb-server', async (req, res) => {
    const ip = getClientIp(req);
    const method = req.method || 'GET';

    // Rate limiting
    if (!checkRateLimit(ip)) {
      res.setHeader('Retry-After', '60');
      return jsonResponse(res, 429, { error: 'Rate limit exceeded', code: 'RATE_LIMIT' });
    }

    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      return jsonResponse(res, 400, { error: 'Bad request address or Host header', code: 'BAD_REQUEST' });
    }
    const pathname = url.pathname;

    // Health check (no auth required)
    if (pathname === '/health' && method === 'GET') {
      return jsonResponse(res, 200, { status: 'ok' });
    }

    // Auth check for all other routes
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return jsonResponse(res, 401, { error: 'Missing or invalid Authorization header', code: 'UNAUTHORIZED' });
    }
    const token = authHeader.slice(7);
    if (!secretsEqual(token, serverToken)) {
      return jsonResponse(res, 401, { error: 'Invalid token', code: 'UNAUTHORIZED' });
    }

    // One server serves one project. A request for another project (or one
    // that names none) is refused on every route, so a client pointed at the
    // wrong server never reads or writes another repo's KB.
    const clientProject = req.headers[KB_PROJECT_HEADER];
    if (clientProject !== serverProject) {
      const named = typeof clientProject === 'string' ? clientProject : '(none)';
      return jsonResponse(res, 409, {
        error: `KB project mismatch: this server serves "${serverProject}", the request is for "${named}"`,
        code: 'PROJECT_MISMATCH',
        server_project: serverProject,
        client_project: named,
      });
    }

    // GET /api/kb/capabilities -- same auth and project check as every route.
    // Lists every contract route, and keeps one KB per project
    // with no per-branch truth (X-Repository-Branch is not used).
    if (pathname === '/api/kb/capabilities' && method === 'GET') {
      // Read per request: embedding.model can change while the server runs.
      return jsonResponse(res, 200, kbServerCapabilities(provider));
    }

    try {
      // POST /api/kb/capture
      if (pathname === '/api/kb/capture' && method === 'POST') {
        const body = await readBody(req);
        const input = JSON.parse(body) as KBEntryInput;

        if (input.source_files?.length) validateFilePaths(input.source_files);

        const result = await provider.capture(input);
        return jsonResponse(res, 201, result as unknown as Record<string, unknown>);
      }

      // GET /api/kb/query
      if (pathname === '/api/kb/query' && method === 'GET') {
        const query = url.searchParams.get('query') || undefined;
        const type = url.searchParams.get('type') as any || undefined;
        const limit = url.searchParams.has('limit') ? parseInt(url.searchParams.get('limit')!, 10) : undefined;
        const l1_only = url.searchParams.get('l1_only') === 'true';
        const confidence = url.searchParams.get('confidence')
          ?.split(',')
          .filter((c): c is Confidence => c === 'CONFIRMED' || c === 'INFERRED' || c === 'UNVERIFIED');
        const exclude_disputed = url.searchParams.get('exclude_disputed') === 'true';
        // tag: exact-match tag filter (HttpKbProvider uses it for the member
        // own-scope lookup, tag=member:<uuid>); a tag alone lists every entry
        // carrying it. include_stale / include_superseded as in kb_query.
        const tag = url.searchParams.get('tag') || undefined;
        const include_stale = url.searchParams.get('include_stale') === 'true';
        const include_superseded = url.searchParams.get('include_superseded') === 'true';
        // flagged_only: list only contradiction-flagged entries (the
        // kb_query flagged_only branch); the trust filters are ignored then.
        const flagged_only = url.searchParams.get('flagged_only') === 'true';

        // fts_terms: JSON array of discrete terms, OR-joined as an FTS match
        // (the kb_session_prime neighbour query sends only these).
        const fts_terms = stringArrayParam(url, 'fts_terms');
        // ids: JSON array of entry ids, an exact-id lookup (kb_query's L2 fetch).
        const ids = stringArrayParam(url, 'ids');
        // files / symbols: JSON arrays, the kb_query cited filter (a hard
        // filter: only entries citing one of the files, or a file under one
        // of them, or naming one of the symbols). Listed in query_filters.
        const files = stringArrayParam(url, 'files');
        const symbols = stringArrayParam(url, 'symbols');
        const badParam = [['fts_terms', fts_terms], ['ids', ids], ['files', files], ['symbols', symbols]]
          .find(([, v]) => v === null);
        if (badParam) {
          return jsonResponse(res, 400, { error: `${badParam[0]} must be a JSON array of strings`, code: 'BAD_REQUEST' });
        }
        const cited = files?.length || symbols?.length
          ? { files: files ?? undefined, symbols: symbols ?? undefined }
          : undefined;

        // count_usage=false: an engine read, not counted as usage (spec 4.6) --
        // use_count/last_accessed are left alone. Absent or any other value:
        // counted, as before.
        const countUsage = url.searchParams.get('count_usage') !== 'false';

        let result;
        try {
          result = await runWithUsageCounting(countUsage, () => provider.query({
            query, type, tag, limit, l1_only, confidence, exclude_disputed, include_stale, include_superseded,
            flagged_only, fts_terms: fts_terms ?? undefined, ids: ids ?? undefined, cited,
          }));
        } catch (err) {
          if (err instanceof CitedFilterError) {
            return jsonResponse(res, 400, { error: err.message, code: 'BAD_REQUEST' });
          }
          throw err;
        }
        return jsonResponse(res, 200, result as unknown as Record<string, unknown>);
      }

      // GET /api/kb/list -- the no-bump read (provider.list): use_count and
      // last_accessed are left alone. HttpKbProvider's member own-scope lookup
      // uses it, so checking ownership is not counted as a retrieval.
      if (pathname === '/api/kb/list' && method === 'GET') {
        const confidence = url.searchParams.get('confidence')
          ?.split(',')
          .filter((c): c is Confidence => c === 'CONFIRMED' || c === 'INFERRED' || c === 'UNVERIFIED');
        // type/module/symbol/exclude_disputed: the kb_list filters, so a
        // MEMBER kb_list's own half (HttpKbProvider.list) is filtered here.
        const results = await provider.list({
          tag: url.searchParams.get('tag') || undefined,
          confidence,
          type: (url.searchParams.get('type') || undefined) as KBEntry['type'] | undefined,
          module: url.searchParams.get('module') || undefined,
          symbol: url.searchParams.get('symbol') || undefined,
          exclude_disputed: url.searchParams.get('exclude_disputed') === 'true',
          limit: url.searchParams.has('limit') ? parseInt(url.searchParams.get('limit')!, 10) : undefined,
          include_stale: url.searchParams.get('include_stale') === 'true',
        });
        return jsonResponse(res, 200, { results, total: results.length });
      }

      // POST /api/kb/promote  {id, reason} -> {id, previous_confidence, new_confidence,
      //   basis_stamped?, rebased?, previous_basis_files_changed?, unstamped_files?}
      // Same reply shape as the kb_promote tool. An unknown id is 404
      // ENTRY_NOT_FOUND (the code an optional id route such as demote needs
      // for "entry unknown" rather than "route not served"); any
      // other refusal of the promote ladder (reason, superseded, directive,
      // unresolved basis) is 422 with the provider's message.
      if (pathname === '/api/kb/promote' && method === 'POST') {
        const { id, reason } = JSON.parse(await readBody(req)) as { id?: unknown; reason?: unknown };
        if (typeof id !== 'string' || id.length === 0) {
          return jsonResponse(res, 400, { error: 'id must be a non-empty string', code: 'BAD_REQUEST' });
        }
        if (reason !== undefined && typeof reason !== 'string') {
          return jsonResponse(res, 400, { error: 'reason must be a string', code: 'BAD_REQUEST' });
        }
        try {
          const result = await provider.promote(id, reason);
          return jsonResponse(res, 200, {
            id: result.id,
            previous_confidence: result.confidence_before,
            new_confidence: result.confidence_after,
            ...(result.basis_stamped !== undefined ? { basis_stamped: result.basis_stamped } : {}),
            ...(result.rebased !== undefined ? { rebased: result.rebased } : {}),
            ...(result.previous_basis_files_changed !== undefined ? { previous_basis_files_changed: result.previous_basis_files_changed } : {}),
            ...(result.unstamped_files !== undefined ? { unstamped_files: result.unstamped_files } : {}),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.startsWith('Entry not found')) {
            return jsonResponse(res, 404, { error: message, code: 'ENTRY_NOT_FOUND' });
          }
          if (PROMOTE_REFUSAL_PREFIXES.some(prefix => message.startsWith(prefix))) {
            return jsonResponse(res, 422, { error: message, code: 'PROMOTE_REFUSED' });
          }
          // Not a refusal (e.g. a database failure): the generic 500 below.
          throw err;
        }
      }

      // POST /api/kb/demote  {id, reason, evidence_files} -> {id, previous_confidence, new_confidence}
      // Backed by SqliteProvider.demote. evidence_files are untrusted:
      // repo-relative to the repository this server serves (spec 2.9.1). An
      // absolute or '..' path is refused first, before the id is looked up,
      // whatever the platform's own path rules; the rest resolve against the
      // served checkout. An unknown id is 404 ENTRY_NOT_FOUND; every demote
      // refusal is 422 with its E-DEMOTE-* code; anything else is a 500.
      if (pathname === '/api/kb/demote' && method === 'POST') {
        const { id, reason, evidence_files: evidence } = JSON.parse(await readBody(req)) as {
          id?: unknown; reason?: unknown; evidence_files?: unknown;
        };
        if (typeof id !== 'string' || id.length === 0 || typeof reason !== 'string'
          || !Array.isArray(evidence) || !evidence.every((f): f is string => typeof f === 'string')) {
          return jsonResponse(res, 400, {
            error: 'id must be a non-empty string, reason a string and evidence_files an array of strings',
            code: 'BAD_REQUEST',
          });
        }
        const outside = evidence.filter(isAbsoluteOrTraversing);
        if (outside.length > 0) {
          return jsonResponse(res, 422, {
            error: `E-DEMOTE-EVIDENCE-UNRESOLVED: kb_demote evidence is absolute or contains a '..' segment: ${outside.join(', ')}. Entry: ${id}`,
            code: 'E-DEMOTE-EVIDENCE-UNRESOLVED',
          });
        }
        try {
          const result = await provider.demote(id, reason, evidence);
          return jsonResponse(res, 200, {
            id: result.id,
            previous_confidence: result.confidence_before,
            new_confidence: result.confidence_after,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.startsWith('Entry not found')) {
            return jsonResponse(res, 404, { error: message, code: 'ENTRY_NOT_FOUND' });
          }
          const refusal = DEMOTE_REFUSAL_CODE.exec(message);
          if (refusal) return jsonResponse(res, 422, { error: message, code: refusal[1] });
          // Not a refusal (e.g. a database failure): the generic 500 below.
          throw err;
        }
      }

      // POST /api/kb/withdraw  {withdrawals: [{id, at, reason, note?, evidence_files?}]}
      //   -> {results: [{id, outcome}]}, outcome withdrawn | repromoted | not_confirmed | not_found
      // Applies merged-bible tombstones (spec 2.9.1) through
      // SqliteProvider.applyBibleWithdrawal: the one re-promotion rule against
      // `at` (clamped to now), never raising confidence, never creating a row.
      // Idempotent: a repeat answers not_confirmed, which counts as done.
      // Evidence is optional; when present each path is checked like demote's
      // (absolute or '..' -> 422 E-DEMOTE-EVIDENCE-UNRESOLVED for the whole
      // request, before anything is applied) but not resolved, since a
      // withdrawal is often recorded because a cited file went away.
      if (pathname === '/api/kb/withdraw' && method === 'POST') {
        const { withdrawals } = JSON.parse(await readBody(req)) as { withdrawals?: unknown };
        const wellFormed = Array.isArray(withdrawals) && withdrawals.every((w): boolean => {
          if (!w || typeof w !== 'object') return false;
          const r = w as Record<string, unknown>;
          return typeof r.id === 'string' && r.id.length > 0
            && typeof r.at === 'string' && !Number.isNaN(Date.parse(r.at))
            && typeof r.reason === 'string' && r.reason.length > 0
            && (r.note === undefined || typeof r.note === 'string')
            && (r.evidence_files === undefined
              || (Array.isArray(r.evidence_files) && r.evidence_files.every(f => typeof f === 'string')));
        });
        if (!wellFormed) {
          return jsonResponse(res, 400, {
            error: 'withdrawals must be an array of {id, at (an ISO time), reason, note?, evidence_files?}',
            code: 'BAD_REQUEST',
          });
        }
        const items = withdrawals as Array<{ id: string; at: string; reason: string; note?: string; evidence_files?: string[] }>;
        const outside = items.flatMap(w => (w.evidence_files ?? []).filter(isAbsoluteOrTraversing));
        if (outside.length > 0) {
          return jsonResponse(res, 422, {
            error: `E-DEMOTE-EVIDENCE-UNRESOLVED: withdrawal evidence is absolute or contains a '..' segment: ${outside.join(', ')}`,
            code: 'E-DEMOTE-EVIDENCE-UNRESOLVED',
          });
        }
        const results = items.map(w => ({
          id: w.id,
          outcome: provider.applyBibleWithdrawal(w.id, w.at, w.reason, w.note, w.evidence_files),
        }));
        return jsonResponse(res, 200, { results });
      }

      // POST /api/kb/invalidate  {files} | {ids}
      if (pathname === '/api/kb/invalidate' && method === 'POST') {
        const body = await readBody(req);
        const { files, ids } = JSON.parse(body) as { files?: string[]; ids?: unknown };

        if ((files === undefined) === (ids === undefined)) {
          return jsonResponse(res, 400, { error: 'provide exactly one of files or ids', code: 'BAD_REQUEST' });
        }
        // {ids}: the id-level discard, answered with the per-id lists.
        if (ids !== undefined) {
          if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === 'string' && id.length > 0)) {
            return jsonResponse(res, 400, { error: 'ids must be a non-empty array of strings', code: 'BAD_REQUEST' });
          }
          return jsonResponse(res, 200, await provider.discard(ids) as unknown as Record<string, unknown>);
        }
        if (!Array.isArray(files)) {
          return jsonResponse(res, 400, { error: 'files must be an array', code: 'BAD_REQUEST' });
        }
        validateFilePaths(files);

        const result = await provider.invalidate(files);
        return jsonResponse(res, 200, result as unknown as Record<string, unknown>);
      }

      // GET /api/kb/context
      if (pathname === '/api/kb/context' && method === 'GET') {
        const filesParam = url.searchParams.get('files');
        if (!filesParam) {
          return jsonResponse(res, 400, { error: 'files query parameter required', code: 'BAD_REQUEST' });
        }
        const files = filesParam.split(',');
        validateFilePaths(files);

        const ctxConfidence = url.searchParams.get('confidence')
          ?.split(',')
          .filter((c): c is Confidence => c === 'CONFIRMED' || c === 'INFERRED' || c === 'UNVERIFIED');
        // tag: MEMBER own-scope (HttpKbProvider sends the owner tag), so each
        // file's newest entry is chosen among that member's own.
        const result = await provider.context(
          files, ctxConfidence, url.searchParams.get('exclude_disputed') === 'true',
          url.searchParams.get('tag') || undefined,
        );
        return jsonResponse(res, 200, { results: result });
      }

      // POST /api/kb/prime
      if (pathname === '/api/kb/prime' && method === 'POST') {
        const body = await readBody(req);
        // count_usage: false in the body is an engine read, not counted as
        // usage (spec 4.6); it is not a prime option and is not passed on.
        const { count_usage: countUsageField, ...opts } = JSON.parse(body);

        if (opts.session_files?.length) validateFilePaths(opts.session_files);

        const result = await runWithUsageCounting(countUsageField !== false, () => provider.prime(opts));
        return jsonResponse(res, 200, result as unknown as Record<string, unknown>);
      }

      // POST /api/kb/feedback -- same author validation and response shape as
      // the kb_feedback tool; confidence is never changed.
      if (pathname === '/api/kb/feedback' && method === 'POST') {
        const body = await readBody(req);
        const input = JSON.parse(body) as { id?: unknown; reason?: unknown; role?: unknown };
        if (typeof input.id !== 'string' || input.id.length === 0 ||
            typeof input.reason !== 'string' || input.reason.length === 0) {
          return jsonResponse(res, 400, { error: 'id and reason must be non-empty strings', code: 'BAD_REQUEST' });
        }
        const author = validateAuthor(typeof input.role === 'string' ? input.role : undefined);
        let entry;
        try {
          entry = await provider.feedback(input.id, input.reason, author);
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Entry not found')) {
            return jsonResponse(res, 404, { error: err.message, code: 'ENTRY_NOT_FOUND' });
          }
          throw err;
        }
        return jsonResponse(res, 200, {
          id: entry.id,
          stale: entry.stale,
          flagged_for_review: entry.flagged_for_review,
          confidence: entry.confidence,
        });
      }

      return jsonResponse(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    } catch (err: unknown) {
      // KB-TRUST PHASE 1: a capture refused for having no checkable basis is a
      // bad request, not a server fault. This route calls provider.capture()
      // directly, bypassing the kb_capture handler entirely, which is why the
      // rule lives in the provider and only its presentation lives here.
      if (err instanceof KbCaptureRejected) {
        return jsonResponse(res, 400, { error: err.message, code: 'CAPTURE_REJECTED', reason: err.reason });
      }
      // A request body that is not JSON is the caller's fault, on every route.
      if (err instanceof SyntaxError) {
        return jsonResponse(res, 400, { error: 'Request body is not valid JSON', code: 'BAD_REQUEST' });
      }
      if (err instanceof Error) {
        if (err.message === 'BODY_TOO_LARGE') {
          return jsonResponse(res, 413, { error: 'Request body too large (max 1MB)', code: 'PAYLOAD_TOO_LARGE' });
        }
        if (err.message.startsWith('Path traversal')) {
          return jsonResponse(res, 400, { error: err.message, code: 'PATH_TRAVERSAL' });
        }
      }
      return jsonResponse(res, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
    }
  }));

  holdIdleConnections(server);
  server.on('close', releaseOwnedProvider);

  // Poll the token file by path (stat-free content compare) so in-place writes
  // and rename-replacement are both picked up. A bad re-read keeps the last
  // good token; the token value is never logged.
  let tokenTimer: NodeJS.Timeout | undefined;
  if (tokenFile) {
    tokenTimer = setInterval(() => {
      try {
        serverToken = readTokenFile(tokenFile);
      } catch (err) {
        const msg = (err as Error).message;
        if (msg !== lastTokenWarning) {
          lastTokenWarning = msg;
          process.stderr.write(`[kb-server] warning: ${msg}; keeping the last good token\n`);
        }
        return;
      }
      lastTokenWarning = undefined;
    }, TOKEN_FILE_POLL_MS);
    tokenTimer.unref();
    server.on('close', () => { if (tokenTimer) clearInterval(tokenTimer); });
  }

  return new Promise((resolve, reject) => {
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        process.stderr.write(`KB server failed to start: port ${port} is already in use. Try --port ${port + 1}\n`);
        process.exit(1);
      }
      releaseOwnedProvider();
      if (tokenTimer) clearInterval(tokenTimer);
      reject(err);
    });

    server.listen(port, () => {
      process.stderr.write(`KB server listening on port ${port}\n`);
      resolve(server);
    });
  });
}

export const KB_SERVER_USAGE = `Usage: apra-fleet kb-server [options]

Run the shared knowledge-base HTTP server for the repo in the current directory.

Options:
  --port <n>            Port to listen on, integer 1-65535 (default 7878)
  --generate-token      Write a fresh bearer token to <fleet dir>/knowledge/kb-server.token,
                        print it and that path, and exit (does not start the server)
  --db <path>           Serve the KB database at <path>
  --token-file <path>   Read/write the bearer token at <path>
  --help, -h            Show this help and exit`;

export interface KbServerArgs {
  port: number;
  generateToken: boolean;
  dbPath?: string;
  tokenFile?: string;
  /** True when --help / -h was given: print KB_SERVER_USAGE, exit 0, start nothing. */
  help: boolean;
  /** Set for an unknown flag, a value-less flag or an invalid --port: print it plus usage to stderr, exit non-zero, start nothing. */
  error?: string;
}

export function parseKbServerArgs(argv: string[]): KbServerArgs {
  const r: KbServerArgs = { port: 7878, generateToken: false, help: false };
  // --help wins over any other problem: show usage, start nothing.
  if (argv.includes('--help') || argv.includes('-h')) { r.help = true; return r; }
  const value = (i: number): string | undefined => {
    const v = argv[i + 1];
    return v === undefined || v.startsWith('-') ? undefined : v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--generate-token') { r.generateToken = true; continue; }
    if (a === '--port' || a === '--db' || a === '--token-file') {
      const v = value(i);
      if (v === undefined) { r.error = `${a} requires a value`; return r; }
      i++;
      if (a === '--port') {
        if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) { r.error = `--port must be an integer between 1 and 65535 (got '${v}')`; return r; }
        r.port = Number(v);
      } else if (a === '--db') r.dbPath = v;
      else r.tokenFile = v;
      continue;
    }
    r.error = `unknown argument '${a}'`;
    return r;
  }
  return r;
}
