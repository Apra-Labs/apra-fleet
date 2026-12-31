// =============================================================================
// fleet-sprint supervisor -- HTTP server skeleton (Plan Part 2.1, process model B)
// =============================================================================
//
// This module stands up the always-on `fleet-se serve` supervisor process.
// Per the confirmed design (process model B, fork()/IPC explicitly rejected):
//
//   * A single long-lived process owns the reservation ledger and an HTTP API.
//   * It spawns the existing bin/cli.mjs per sprint as a DETACHED child
//     (spawn({ detached: true, stdio: 'ignore' })) -- there is deliberately NO
//     parent-child IPC channel; children are independently-surviving orphans.
//     A crashed sprint can never take down a sibling or this supervisor.
//   * The supervisor runs INDEFINITELY. It exits ONLY on POST /api/shutdown or
//     an explicit signal (SIGINT/SIGTERM) -- never because a sprint finished,
//     and never because a child crashed.
//
// -----------------------------------------------------------------------------
// MODULE SEAMS (this is the boundary other eft.4 / eft.5 / eft.6 tasks plug in)
// -----------------------------------------------------------------------------
// `createSupervisor()` accepts four collaborators by dependency injection. This
// skeleton ships inert default stubs for each so `fleet-se serve` boots and
// stays up on its own; later tasks replace the stubs with real implementations
// without touching this file's lifecycle/HTTP-bootstrap logic:
//
//   ledger    -- the persisted reservation ledger of live sprints (eft.5). The
//                durable source of truth a restarted supervisor re-adopts from.
//   spawner   -- the detached child-per-sprint spawner (eft.4.2): allocates a
//                per-sprint --viewer-port and launches bin/cli.mjs detached.
//   watchdog  -- the PID-liveness watchdog + four-status classifier (eft.4.3):
//                running-healthy / running-unresponsive / crashed / finished.
//   dashboard -- the operator dashboard / static+proxy HTTP surface (eft.6).
//
// Each seam is a plain object; this skeleton only calls each collaborator's
// optional `start()` / `stop()` lifecycle hooks (if present) so wiring later
// implementations in is a drop-in. The richer HTTP endpoints (GET /api/members,
// /api/backlog, POST /api/sprints, etc.) are added by eft.4.4 by registering
// routes via `supervisor.route()`; this skeleton implements only the two the
// lifecycle itself owns: POST /api/shutdown and GET /api/health.
// =============================================================================

import fs from 'node:fs';
import http from 'node:http';
import { toBeadsSummary } from './beads-identity.mjs';
import { toBeadsSizeSummary } from './beads-size.mjs';
import { checkMutatingRequest, checkRequestHost, parseAllowedHosts } from '@apralabs/apra-fleet-workflow/viewer/request-guard';
import {
    AUTH_MODE_NONE, AUTH_MODE_TRUSTED_FRONT, AuthConfigError, LOCAL_IDENTITY, actorOf, authorizeRoute, createAuthenticator, parseJwks, validateAuthConfig,
} from './auth.mjs';

/**
 * Environment variable holding the optional supervisor API token. When set
 * (non-empty), a mutating request carrying `Authorization: Bearer <token>` (or
 * `X-Fleet-Token: <token>`) is admitted even from a cross-site Origin. Unset,
 * only same-origin / Origin-less JSON requests reach a mutating route.
 */
export const SUPERVISOR_TOKEN_ENV = 'FLEET_SUPERVISOR_TOKEN';

/**
 * Env var listing extra Host names (comma/space separated) the supervisor
 * answers to, beyond loopback names, IP literals and its --host. Needed only
 * for an off-box bind reached by DNS name (DNS-rebinding defence, see
 * request-guard.mjs checkRequestHost()).
 */
export const SUPERVISOR_ALLOWED_HOSTS_ENV = 'FLEET_SUPERVISOR_ALLOWED_HOSTS';

/** Default HTTP service port for the always-on supervisor. */
export const DEFAULT_SERVICE_PORT = 8787;

/**
 * Default bind host: loopback only. Off-box exposure is an explicit opt-in via
 * the `host` dep (`fleet-se serve --host <addr>`).
 */
export const DEFAULT_SERVICE_HOST = '127.0.0.1';

/**
 * An inert seam stub. Later eft tasks pass real implementations; until then the
 * supervisor boots against these no-ops so `fleet-se serve` is independently
 * runnable. Named so logs/introspection make the "not yet wired" state obvious.
 * @param {string} name
 * @returns {{ name: string, start(): Promise<void>, stop(): Promise<void> }}
 */
export function makeSeamStub(name) {
    return {
        name: `${name}:stub`,
        async start() {},
        async stop() {},
    };
}

/**
 * A request body the supervisor refuses: unparseable JSON (400) or over the
 * size cap (413). Thrown by readJsonBody; the request catch-all maps it to a
 * `{ error, field: 'body' }` answer with this status and no stack text.
 */
export class RequestBodyError extends Error {
    /** @param {string} message @param {400|413} status */
    constructor(message, status) {
        super(message);
        this.name = 'RequestBodyError';
        this.status = status;
        this.field = 'body';
    }
}

/**
 * Reads and JSON-parses a request body with a hard size cap so a hostile or
 * buggy client cannot exhaust memory. Returns `undefined` for an empty body.
 * @param {import('http').IncomingMessage} req
 * @param {{ maxBytes?: number }} [opts]
 * @returns {Promise<any>}
 */
export function readJsonBody(req, opts = {}) {
    const maxBytes = opts.maxBytes ?? 1_000_000;
    // Past the cap the rest of the body is discarded up to this many more
    // bytes and the 413 is answered at 'end', so a client that sends a
    // moderately oversized body reads the 413 before the connection closes
    // (closing on unread data sends a reset that can overtake the answer).
    // Past the budget the 413 is answered at once and the connection closed.
    const drainBytes = opts.drainBytes ?? maxBytes;
    return new Promise((resolve, reject) => {
        let size = 0;
        let tooLarge = false;
        let settled = false;
        const chunks = [];
        const tooLargeError = () => new RequestBodyError(`request body exceeds ${maxBytes} byte limit`, 413);
        req.on('data', (chunk) => {
            size += chunk.length;
            if (tooLarge) {
                if (!settled && size > maxBytes + drainBytes) { settled = true; reject(tooLargeError()); }
                return;
            }
            if (size > maxBytes) {
                tooLarge = true;
                chunks.length = 0;
                if (size > maxBytes + drainBytes) { settled = true; reject(tooLargeError()); }
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooLarge) {
                if (!settled) { settled = true; reject(tooLargeError()); }
                return;
            }
            const raw = Buffer.concat(chunks).toString('utf-8').trim();
            if (raw.length === 0) {
                resolve(undefined);
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch (err) {
                reject(new RequestBodyError(`invalid JSON request body: ${err.message}`, 400));
            }
        });
        req.on('error', reject);
    });
}

/**
 * Cuts stack-frame lines out of an error message. Linear: one pass over the
 * lines, no regex over the whole string. A frame line is one that starts with
 * "at " and looks like a frame (has "(" or a .js/.mjs/.ts file:line location).
 * Everything from the first frame line onward is dropped.
 * @param {any} v an Error, string or other value
 * @returns {string}
 */
export function messageWithoutStack(v) {
    const text = v instanceof Error ? v.message : typeof v === 'string' ? v : String(v);
    let start = 0;
    while (start <= text.length) {
        let end = text.indexOf('\n', start);
        if (end === -1) end = text.length;
        const line = text.slice(start, end).trim();
        if (line.startsWith('at ') && (line.includes('(') || /\.(?:mjs|cjs|js|ts):\d/.test(line))) {
            return text.slice(0, start).trimEnd();
        }
        start = end + 1;
    }
    return text;
}

/**
 * Error responses (status >= 400) must carry a message only, never a stack
 * trace: the `error` field is reduced to its message and any `stack` key is
 * dropped. Success payloads are never touched.
 * @param {any} payload
 */
function sanitizeErrorPayload(payload) {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const out = { ...payload };
    delete out.stack;
    if ('error' in out && out.error !== undefined && out.error !== null && typeof out.error !== 'object') {
        out.error = messageWithoutStack(out.error);
    } else if (out.error instanceof Error) {
        out.error = messageWithoutStack(out.error);
    }
    return out;
}

/**
 * Writes a JSON response. Centralized so every handler (and the error-isolation
 * wrapper) emits a consistent shape.
 * @param {import('http').ServerResponse} res
 * @param {number} status
 * @param {any} payload
 */
/** How long the supervisor keeps an idle keep-alive connection (see start()). */
export const SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;

export function sendJson(res, status, payload) {
    const body = JSON.stringify((status >= 400 ? sanitizeErrorPayload(payload) : payload) ?? {});
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
    });
    res.end(body);
}

/**
 * Creates (but does not start) the always-on supervisor. Returns a handle whose
 * `start()`/`stop()` own the full lifecycle; `route()` lets later tasks register
 * additional endpoints against the same error-isolated dispatcher.
 *
 * @param {{
 *   port?: number,
 *   ledger?: object,
 *   spawner?: object,
 *   watchdog?: object,
 *   dashboard?: object,
 *   beadsIdentity?: { get: () => object|null, refresh: () => Promise<object> },
 *   backlogMember?: { get: () => { member: object|null, status: string, reason: string|null } },
 *   beadsSize?: { get: () => object|null },
 *   logger?: { log?: Function, error?: Function },
 *   createServer?: (handler: (req: any, res: any) => void) => import('http').Server,
 *   apiToken?: string|null,
 *   host?: string,
 *   allowedHosts?: string[]|string|null,
 * }} [deps]
 *
 * `apiToken`: the token that admits a cross-site mutating request (see
 * request-guard.mjs). Defaults to process.env[SUPERVISOR_TOKEN_ENV]; pass null
 * to disable the token mechanism explicitly.
 *
 * `allowedHosts`: extra Host header names admitted besides loopback names, IP
 * literals and `host` itself (DNS-rebinding defence). Defaults to
 * process.env[SUPERVISOR_ALLOWED_HOSTS_ENV].
 *
 * `auth`: caller authentication, `{ mode: 'none'|'trusted-front', jwksPath,
 * issuer, audience }` (auth.mjs, docs/supervisor-auth.md). Omitted -> `none`,
 * the pre-existing behaviour. bin/serve.mjs resolves it from flags and env.
 * Every handler's ctx carries `auth: { mode, asserted, identity, actor, base }`.
 * @returns {{
 *   route(method: string, path: string, handler: Function): void,
 *   start(): Promise<{ port: number }>,
 *   stop(reason?: string): Promise<void>,
 *   handleRequest(req: any, res: any): Promise<void>,
 *   server: import('http').Server,
 *   seams: { ledger: object, spawner: object, watchdog: object, dashboard: object },
 *   port: number,
 * }}
 */
export function createSupervisor(deps = {}) {
    let port = Number.isInteger(deps.port) ? deps.port : DEFAULT_SERVICE_PORT;
    const apiToken = deps.apiToken !== undefined ? deps.apiToken : (process.env[SUPERVISOR_TOKEN_ENV] || null);
    const host = (typeof deps.host === 'string' && deps.host) ? deps.host : DEFAULT_SERVICE_HOST;
    const allowedHosts = parseAllowedHosts(deps.allowedHosts !== undefined ? deps.allowedHosts : process.env[SUPERVISOR_ALLOWED_HOSTS_ENV]);
    const logger = deps.logger ?? console;
    const log = (...a) => logger.log?.(...a);
    const logError = (...a) => (logger.error ?? logger.log)?.(...a);
    // Optional beads-identity handle (bin/serve.mjs wires the real one);
    // read by GET /api/health below. Not a seam: it has no start()/stop().
    const beadsIdentity = deps.beadsIdentity && typeof deps.beadsIdentity.get === 'function' ? deps.beadsIdentity : null;
    // The "identity unknown" warning (getWarning() is optional on the handle
    // so an older/test-only { get, refresh } stub still works).
    const beadsWarningOf = (h) => (h && typeof h.getWarning === 'function' && !h.get() ? (h.getWarning() || null) : null);
    // Optional backlog-member state handle (src/supervisor/backlog-member.mjs,
    // wired by bin/serve.mjs); surfaced on GET /api/health as `backlogMember`
    // only when wired, so an unwired health answer is unchanged.
    const backlogMember = deps.backlogMember && typeof deps.backlogMember.get === 'function' ? deps.backlogMember : null;
    // Optional beads-size monitor handle (beads-size.mjs's
    // createBeadsSizeMonitor, wired by bin/serve.mjs); surfaced on GET
    // /api/health as `beadsSize` (the cached last check, never a new
    // measurement) only when wired.
    const beadsSize = deps.beadsSize && typeof deps.beadsSize.get === 'function' ? deps.beadsSize : null;
    const backlogMemberSummary = () => {
        const st = backlogMember.get();
        return { status: st.status, name: st.member ? st.member.name : null, reason: st.reason ?? null };
    };

    // Caller authentication (docs/supervisor-auth.md). `none` (the default
    // when no auth config is passed) treats every caller as the local
    // operator and ignores identity/prefix headers; `trusted-front` verifies
    // the front's signed assertion. A bad config is reported by start(),
    // which refuses to bind.
    const authConfig = deps.auth && typeof deps.auth === 'object' ? deps.auth : { mode: AUTH_MODE_NONE };
    const authenticator = createAuthenticator({ ...authConfig, mode: authConfig.mode ?? AUTH_MODE_NONE, logger });
    const authMode = authenticator.mode;
    const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
    // A request the front forwarded was already admitted by the front: its
    // Host is the loopback address the front connects to and the browser's
    // Origin / Sec-Fetch-* were stripped. The request guard still applies its
    // content-type rule to it, but not the Host/Origin/token rules, which
    // describe the browser-to-front hop rather than this one.
    const FORWARDED_GUARD_DROP = new Set(['host', 'origin', 'referer', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user', 'authorization', 'x-fleet-token']);
    const forwardedGuardView = (req) => ({
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers || {}).filter(([k]) => !FORWARDED_GUARD_DROP.has(k))),
    });
    // One audit line per mutating request that carried an assertion; the
    // token itself is never logged.
    const auditLine = (method, path, sub, status) => log(`[audit] ${method} ${JSON.stringify(path)} sub=${JSON.stringify(sub)} status=${status}`);

    // Module seams -- inert stubs unless a real collaborator was injected.
    const seams = {
        ledger: deps.ledger ?? makeSeamStub('ledger'),
        spawner: deps.spawner ?? makeSeamStub('spawner'),
        watchdog: deps.watchdog ?? makeSeamStub('watchdog'),
        dashboard: deps.dashboard ?? makeSeamStub('dashboard'),
        // apra-fleet-eft.9.2/9.3: the cross-sprint coordination seams -- the
        // global dolt push mutex (serializes every cross-sprint `bd dolt push`)
        // and the child-id allocator (serial-per-parent id minting). Both are
        // supervisor-owned singletons whose start()/stop() lifecycle (lease
        // sweep timers, state persistence) is driven by the same seam machinery
        // as every other collaborator; their HTTP routes are registered by
        // their own register*Routes() helpers (see bin/serve.mjs).
        doltMutex: deps.doltMutex ?? makeSeamStub('doltMutex'),
        idAllocator: deps.idAllocator ?? makeSeamStub('idAllocator'),
        // docs/dolt-sync-redesign.md Part 3.3: the backstop for the one case
        // settle's own try/finally teardown cannot cover -- an orchestrator
        // process killed mid-settle, leaving a detached ephemeral
        // `dolt sql-server` holding a member's beads data-dir lock.
        doltOrphanSweep: deps.doltOrphanSweep ?? makeSeamStub('doltOrphanSweep'),
        // The terminal-event history. Its start() is driven by the caller;
        // only stop() is run here, to drain pending history writes (the
        // watchdog and spawner record fire-and-forget) before the process exits.
        history: deps.history ?? makeSeamStub('history'),
    };

    /** @type {Map<string, Function>} keyed by `METHOD path` (exact paths). */
    const routes = new Map();
    const routeKey = (method, path) => `${method.toUpperCase()} ${path}`;

    // Pattern routes carry `:param` segments (e.g. /api/reservations/:sprintId/
    // force-release). They are kept separate from the exact-match Map and only
    // consulted when an exact match misses, so existing exact routes are
    // unaffected. Each `:name` segment matches exactly one non-empty path
    // segment and is surfaced to the handler via ctx.params.
    /** @type {Array<{ method: string, regex: RegExp, paramNames: string[], handler: Function }>} */
    const patternRoutes = [];

    function compilePattern(method, path) {
        const paramNames = [];
        const source = path.split('/').map((seg) => {
            if (seg.startsWith(':')) {
                paramNames.push(seg.slice(1));
                return '([^/]+)';
            }
            // Escape regex metacharacters in literal segments.
            return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }).join('/');
        return { method: method.toUpperCase(), regex: new RegExp(`^${source}$`), paramNames };
    }

    function route(method, path, handler) {
        if (path.includes('/:')) {
            const { method: m, regex, paramNames } = compilePattern(method, path);
            patternRoutes.push({ method: m, regex, paramNames, handler });
            return;
        }
        routes.set(routeKey(method, path), handler);
    }

    function matchPattern(method, path) {
        for (const pr of patternRoutes) {
            if (pr.method !== method) continue;
            const m = pr.regex.exec(path);
            if (!m) continue;
            const params = {};
            try {
                pr.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(m[i + 1]); });
            } catch {
                // A malformed %-escape in a path segment: the caller's mistake.
                return { badAddress: true };
            }
            return { handler: pr.handler, params };
        }
        return null;
    }

    let server;
    let shutdownResolve;
    // Promise that resolves once shutdown has been requested (via /api/shutdown
    // or a signal) AND the HTTP server + seams are torn down. `start()` returns
    // only the listening info; callers keep the process alive by awaiting the
    // server, so the process exits solely on explicit shutdown -- never because
    // a sprint finished or a child crashed.
    const shutdownRequested = new Promise((resolve) => {
        shutdownResolve = resolve;
    });

    /**
     * The single request dispatcher. CRITICAL (acceptance criterion): an
     * unhandled error inside ANY one request handler is caught here and turned
     * into a 500 -- it must NEVER propagate out and exit the supervisor.
     */
    async function handleRequest(req, res) {
        const method = (req.method || 'GET').toUpperCase();
        let path = '(unparsed address)';

        try {
            let url;
            try {
                url = new URL(req.url || '/', `http://localhost:${port}`);
            } catch {
                // A request line such as `GET //` has no valid address.
                if (typeof req.resume === 'function') req.resume();
                sendJson(res, 400, { error: 'bad request address' });
                return;
            }
            path = url.pathname;
            // Authentication first (a no-op in `none` mode): a request with an
            // X-Fleet-Identity header must verify, an unsigned one must come
            // from loopback. The 401 body is constant.
            const authn = authenticator.authenticate(req);
            const mutating = !SAFE_METHODS.has(method);
            if (!authn.ok) {
                if (authn.asserted && mutating) auditLine(method, path, null, 401);
                if (typeof req.resume === 'function') req.resume();
                sendJson(res, authn.status, authn.body);
                return;
            }
            const asserted = authn.asserted;
            if (asserted && mutating) {
                res.once('close', () => auditLine(method, path, authn.identity.sub, res.statusCode));
            }
            // Cross-site request forgery guard: every mutating (non-GET/HEAD/
            // OPTIONS) request must be JSON and same-origin (or carry the
            // configured token) BEFORE any route handler runs -- one check here
            // covers every route registered through route(), including those
            // added by api.mjs, reconcile.mjs, proxy.mjs, the dolt mutex and
            // the id allocator.
            //
            // The Host header is checked on EVERY request first (GET too): a
            // DNS-rebound page controls both Origin and Host, so an origin
            // comparison alone admits it, and it could also read GET routes.
            const guardOpts = { token: apiToken, bindHost: host, allowedHosts, allowedHostsHint: `start the supervisor with --allowed-host <name> or set ${SUPERVISOR_ALLOWED_HOSTS_ENV}=<name>` };
            const guardReq = asserted ? forwardedGuardView(req) : req;
            const refused = checkRequestHost(guardReq, guardOpts) || checkMutatingRequest(guardReq, guardOpts);
            if (refused) {
                if (typeof req.resume === 'function') req.resume();
                sendJson(res, refused.status, { error: refused.error });
                return;
            }
            // Route policy (auth.mjs ROUTE_POLICY) for asserted callers only;
            // the local operator keeps full access. Enforced before any
            // handler runs; an unlisted route is denied.
            if (asserted) {
                const denied = authorizeRoute(authn.identity, method, path);
                if (denied) {
                    if (typeof req.resume === 'function') req.resume();
                    sendJson(res, denied.status, denied.body);
                    return;
                }
            }
            const auth = { mode: authMode, asserted, identity: authn.identity, actor: actorOf(authn.identity), base: authn.base };
            const handler = routes.get(routeKey(method, path));
            if (handler) {
                await handler(req, res, { url, params: {}, auth });
                return;
            }
            const matched = matchPattern(method, path);
            if (!matched) {
                sendJson(res, 404, { error: `no route for ${method} ${path}` });
                return;
            }
            if (matched.badAddress) {
                if (typeof req.resume === 'function') req.resume();
                sendJson(res, 400, { error: 'bad request address' });
                return;
            }
            await matched.handler(req, res, { url, params: matched.params, auth });
        } catch (err) {
            if (err instanceof RequestBodyError) {
                // Client error, not a supervisor fault: no stack, no 500.
                // Close the connection once the answer is flushed: after a
                // 413 the client may still be writing (or never stop), and
                // the rest of that body must not be drained without bound.
                const sock = req.socket;
                // destroySoon: flush any pending write (the answer), then destroy.
                const closeSocket = () => { if (sock && !sock.destroyed) sock.destroySoon(); };
                if (res.writableFinished) closeSocket();
                else res.once('finish', closeSocket);
                if (!res.headersSent) {
                    res.setHeader('Connection', 'close');
                    sendJson(res, err.status, { error: err.message, field: 'body' });
                } else { try { res.end(); } catch { /* already gone */ } }
                return;
            }
            // Isolate the failure: log it, answer 500 if we still can, and
            // keep the process alive.
            logError(`[supervisor] request ${method} ${path} failed:`, err && err.stack ? err.stack : err);
            if (!res.headersSent) {
                sendJson(res, 500, { error: 'internal supervisor error' });
            } else {
                try { res.end(); } catch { /* already gone */ }
            }
        }
    }

    // -- Lifecycle-owned endpoints ------------------------------------------

    // GET /api/health -- liveness probe; confirms the supervisor is up and
    // reports which seams are still inert stubs.
    //
    // `beads` is the .beads identity this process resolved at startup
    // (src/supervisor/beads-identity.mjs; { dir, prefix, syncRemote,
    // repoRemote }, or null when no beadsIdentity dep was wired -- tests,
    // the inert skeleton -- or when the identity is UNKNOWN: no .beads was
    // found, or its probe failed; then `beadsWarning` carries the reason
    // and the fix). `?refresh=1` re-runs the probes first; a probe failure
    // keeps the last good identity and is reported as `beadsRefreshError`
    // rather than failing the liveness answer.
    route('GET', '/api/health', async (req, res, ctx) => {
        let beadsRefreshError;
        const refresh = ctx && ctx.url ? ctx.url.searchParams.get('refresh') : null;
        if (beadsIdentity && refresh && refresh !== '0' && refresh !== 'false') {
            try {
                await beadsIdentity.refresh();
            } catch (err) {
                beadsRefreshError = err && err.message ? err.message : String(err);
                logError('[supervisor] beads identity refresh failed:', beadsRefreshError);
            }
        }
        sendJson(res, 200, {
            status: 'ok',
            uptimeSeconds: Math.round(process.uptime()),
            pid: process.pid,
            seams: Object.fromEntries(
                Object.entries(seams).map(([k, v]) => [k, v.name ?? 'wired']),
            ),
            beads: beadsIdentity ? toBeadsSummary(beadsIdentity.get()) : null,
            ...(beadsWarningOf(beadsIdentity) ? { beadsWarning: beadsWarningOf(beadsIdentity) } : {}),
            ...(beadsRefreshError !== undefined ? { beadsRefreshError } : {}),
            ...(backlogMember ? { backlogMember: backlogMemberSummary() } : {}),
            ...(beadsSize ? { beadsSize: toBeadsSizeSummary(beadsSize.get()) } : {}),
        });
    });

    // GET /api/whoami -- the caller's identity and roles as the supervisor
    // sees them (docs/supervisor-auth.md "Audit"). The local operator in
    // `none` mode and for unsigned loopback callers.
    route('GET', '/api/whoami', async (req, res, ctx) => {
        const id = (ctx && ctx.auth && ctx.auth.identity) || LOCAL_IDENTITY;
        sendJson(res, 200, { sub: id.sub, name: id.name ?? null, email: id.email ?? null, roles: [...(id.roles ?? [])], mode: authMode });
    });

    // POST /api/shutdown -- the ONLY clean, in-band way to stop the supervisor.
    route('POST', '/api/shutdown', async (req, res) => {
        sendJson(res, 200, { status: 'shutting-down' });
        // Defer the actual teardown until after this response flushes so the
        // caller always gets an answer.
        setImmediate(() => { stop('http:/api/shutdown').catch((e) => logError(e)); });
    });

    // Shutdown bounds. A seam whose stop() never settles (or an SSE/keep-alive
    // connection that keeps server.close() from completing) must not keep the
    // process alive: each seam gets its own bound, and a forced exit fires a
    // fixed time after shutdown starts (unref'd, so it never itself holds the
    // process open). forcedExitMs 0 disables the forced exit (library/tests).
    const seamStopTimeoutMs = Number.isFinite(deps.seamStopTimeoutMs) && deps.seamStopTimeoutMs > 0 ? deps.seamStopTimeoutMs : 3000;
    const forcedExitMs = Number.isFinite(deps.forcedExitMs) && deps.forcedExitMs > 0 ? deps.forcedExitMs : 0;
    const exitFn = deps.exit ?? ((code) => process.exit(code));
    /** @type {string[]} */
    const hungSeams = [];

    /** Resolves 'done' | 'timeout' | 'error'; never rejects, never hangs past ms. */
    function boundedStop(name, fn, ms) {
        return new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                hungSeams.push(name);
                logError(`[supervisor] shutdown: ${name} did not stop within ${ms}ms (hung); continuing without it`);
                resolve('timeout');
            }, ms);
            Promise.resolve().then(fn).then(
                () => { if (!settled) { settled = true; clearTimeout(timer); resolve('done'); } },
                (err) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    logError(`[supervisor] seam ${name} stop failed:`, err);
                    resolve('error');
                },
            );
        });
    }

    let stopping = null;
    let stopReason = null;
    let forcedExit = false;
    /**
     * Idempotent teardown: close the HTTP server and stop every seam, then
     * resolve `shutdownRequested`. Safe to call more than once.
     * @param {string} [reason]
     */
    function stop(reason = 'explicit') {
        if (stopping) return stopping;
        stopReason = reason;
        stopping = (async () => {
            log(`[supervisor] shutting down (${reason})`);
            if (forcedExitMs > 0) {
                const forced = setTimeout(() => {
                    logError(`[supervisor] shutdown did not complete within ${forcedExitMs}ms; forcing exit. Hung: ${hungSeams.length ? hungSeams.join(', ') : '(none recorded; still stopping a seam or closing the http server)'}`);
                    forcedExit = true;
                    exitFn(0);
                }, forcedExitMs);
                if (typeof forced.unref === 'function') forced.unref();
            }
            await boundedStop('http-server', () => new Promise((resolve) => {
                if (!server || !server.listening) { resolve(); return; }
                server.close(() => resolve());
                // Long-lived SSE / keep-alive connections would otherwise keep
                // close() from ever completing.
                if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            }), seamStopTimeoutMs);
            // Stop seams in reverse of a natural start order; isolate each so
            // one failing or hung seam cannot block the others' teardown.
            const ordered = [['doltOrphanSweep', seams.doltOrphanSweep], ['idAllocator', seams.idAllocator], ['doltMutex', seams.doltMutex], ['dashboard', seams.dashboard], ['watchdog', seams.watchdog], ['spawner', seams.spawner], ['history', seams.history], ['ledger', seams.ledger]];
            for (const [key, seam] of ordered) {
                await boundedStop(seam.name ?? key, () => seam.stop?.(), seamStopTimeoutMs);
            }
            shutdownResolve();
        })();
        return stopping;
    }

    /**
     * Bind the HTTP server and start every seam. Resolves once listening.
     * @returns {Promise<{ port: number }>}
     */
    async function start() {
        // Refuse to start on an unusable auth config (trusted-front off
        // loopback, or without its JWKS path / issuer) before anything runs.
        validateAuthConfig(authConfig, host);
        if (authMode === AUTH_MODE_TRUSTED_FRONT) {
            log(`[supervisor] auth: ${AUTH_MODE_TRUSTED_FRONT} (issuer ${JSON.stringify(authConfig.issuer)}, audience ${JSON.stringify(authConfig.audience || 'fleet-supervisor')}, JWKS ${JSON.stringify(authConfig.jwksPath)})`);
            // An unusable key file at startup would leave the supervisor up but
            // refusing every remote request; refuse to start instead, naming the
            // file and the fix. (A later hot-reload failure keeps the last good keys.)
            const jwksFix = 'Fix: point --front-jwks / FLEET_SUPERVISOR_FRONT_JWKS at a readable JWKS file (a JSON object with a "keys" array) that holds the public EC P-256 key of the front.';
            let jwksKeys;
            try {
                jwksKeys = parseJwks(fs.readFileSync(authConfig.jwksPath, 'utf8'));
            } catch (err) {
                throw new AuthConfigError(`front JWKS file '${authConfig.jwksPath}' cannot be loaded (${err && err.code ? err.code : (err && err.message) || 'error'}); refusing to start. ${jwksFix}`);
            }
            if (jwksKeys.size === 0) {
                throw new AuthConfigError(`front JWKS file '${authConfig.jwksPath}' holds no EC P-256 key; refusing to start. ${jwksFix}`);
            }
        }
        // Start seams first so the API never serves before its collaborators
        // are ready. Stubs are no-ops.
        for (const seam of [seams.ledger, seams.spawner, seams.watchdog, seams.dashboard, seams.doltMutex, seams.idAllocator, seams.doltOrphanSweep]) {
            await seam.start?.();
        }

        const factory = deps.createServer ?? ((h) => http.createServer(h));
        // http.createServer ignores the returned promise: anything that escapes
        // handleRequest's own catch must end this request, not the process.
        server = factory((req, res) => {
            handleRequest(req, res).catch((err) => {
                logError('[supervisor] request handling failed:', err && err.stack ? err.stack : err);
                try { res.destroy(); } catch { /* already gone */ }
            });
        });

        // Keep idle connections well past a stalled event loop: with Node's
        // 5 s default, a loop stalled at that moment drops a request a client
        // has already sent on a kept-alive connection (ECONNRESET).
        server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
        server.headersTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS + 1000;

        await new Promise((resolve, reject) => {
            const onError = (err) => {
                server.removeListener('listening', onListening);
                reject(err);
            };
            const onListening = () => {
                server.removeListener('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        });

        // port:0 asks the OS to pick a free port; reflect the port it
        // actually bound so callers (and the returned/getter `port` below)
        // see the real value instead of the literal 0 they requested.
        const bound = server.address();
        if (bound && typeof bound === 'object' && Number.isInteger(bound.port)) {
            port = bound.port;
        }

        // After bootstrap, a later server-level 'error' must not crash the
        // process; log and keep serving.
        server.on('error', (err) => logError('[supervisor] server error:', err));

        log(`[supervisor] listening on http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port} (pid ${process.pid})`);
        return { port };
    }

    return {
        route,
        start,
        stop,
        handleRequest,
        get server() { return server; },
        seams,
        get port() { return port; },
        /** Resolves once the supervisor has fully shut down. */
        get shutdownRequested() { return shutdownRequested; },
        /** Why the supervisor is exiting: the stop reason, or forced-exit-timeout. Null until stop() runs. */
        get exitCause() { return forcedExit ? 'forced-exit-timeout' : stopReason; },
        /** Names of seams whose stop() exceeded its bound during shutdown. */
        get hungSeams() { return [...hungSeams]; },
    };
}
