#!/usr/bin/env node
// =============================================================================
// `fleet-se serve` -- always-on fleet-sprint supervisor entry point
// =============================================================================
//
// Boots the supervisor HTTP API (see ../src/supervisor/server.mjs) and keeps
// the process alive INDEFINITELY. The process exits ONLY when:
//   * a client POSTs /api/shutdown, or
//   * the operator sends SIGINT / SIGTERM.
// It never exits because a sprint finished or a child crashed (process model B:
// sprints run as detached, IPC-less children of bin/cli.mjs, spawned later by
// the eft.4.2 spawner seam).
//
// Every module seam (ledger, spawner, watchdog, dashboard/backlog/launch-form,
// the eft.4.4 sprint/member/backlog API, the id allocator, and the dolt push
// mutex) is wired to its REAL implementation below -- none of them are the
// inert server.mjs stubs anymore (eft.4.8.1).
// =============================================================================

import { parseArgs } from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSupervisor, DEFAULT_SERVICE_PORT, DEFAULT_SERVICE_HOST, SUPERVISOR_ALLOWED_HOSTS_ENV, readJsonBody, sendJson } from '../src/supervisor/server.mjs';
import { createLedger, defaultDataDir as defaultSupervisorDataDir } from '../src/supervisor/ledger.mjs';
import { detachSupervisor as realDetachSupervisor, resolveLaunchMode } from '../src/supervisor/detach.mjs';
import { createHeartbeat, resolveHeartbeatIntervalMs } from '../src/supervisor/heartbeat.mjs';
import { createHistory, HISTORY_EVENTS } from '../src/supervisor/history.mjs';
import { createSpawner } from '../src/supervisor/spawner.mjs';
import { createReconciler, registerReservationRoutes, killPid, isPidAlive } from '../src/supervisor/reconcile.mjs';
import { createChildStopper } from '../src/supervisor/stop-child.mjs';
import { createSprintNotices } from '../src/supervisor/sprint-notices.mjs';
import { createReadopter } from '../src/supervisor/readopt.mjs';
import { createLiveProxy, registerLiveRoutes } from '../src/supervisor/proxy.mjs';
import { createChildPortResolver } from '../src/supervisor/child-port.mjs';
import { createHistoryView, registerHistoryViewRoutes } from '../src/supervisor/history-view.mjs';
import { createLogView, registerLogViewRoutes } from '../src/supervisor/log-view.mjs';
import { installExitLogging } from '../src/supervisor/exit-log.mjs';
import { installSelfLogTee, createSelfLogView, registerSelfLogRoutes } from '../src/supervisor/self-log.mjs';
import { createIdAllocator, registerIdAllocatorRoutes, defaultDataDir as defaultAllocatorDataDir } from '../src/supervisor/id-allocator.mjs';
import { createDoltMutex, registerDoltMutexRoutes } from '../src/supervisor/dolt-mutex.mjs';
import { AuthConfigError, resolveAuthConfig, validateAuthConfig } from '../src/supervisor/auth.mjs';
// eft.4.8.1: the operator-facing surface -- PID-liveness watchdog (eft.4.3),
// dashboard/backlog/launch-form (eft.6.*), and the six sprint/member/backlog
// operator endpoints (eft.4.4). These were fully implemented and unit-tested
// but never imported/registered here -- this is that wiring.
import { createWatchdog, defaultHasTerminalState, defaultRecordFinished, defaultRecordTerminalError } from '../src/supervisor/watchdog.mjs';
import { createBacklogExport, registerBacklogExportRoutes } from '../src/supervisor/backlog-export.mjs';
import { createBacklog, registerBacklogRoutes } from '../src/supervisor/backlog.mjs';
// launch-form.mjs (renderLaunchFormHtml/buildLaunchRequestBody) has no
// register*Routes()/create*() seam of its own -- dashboard.mjs's
// renderIndexPageHtml() already imports it directly and falls back to
// renderLaunchFormHtml() whenever no launchFormHtml override is supplied, so
// constructing the real dashboard below (instead of the inert stub) is what
// actually wires the Launch Sprint form onto the page.
import { createDashboard, registerDashboardRoutes } from '../src/supervisor/dashboard.mjs';
import { createBeadsPushedProbe } from '../src/supervisor/beads-pushed-check.mjs';
import { createSprintController, registerSprintRoutes, defaultMemberOverlapGuard, proxyChildStop, ApiError } from '../src/supervisor/api.mjs';
import { createCloudOrders, registerCloudOrderRoutes } from '../src/supervisor/cloud-orders.mjs';
import { createScopeGuard, formatScopeConflict, formatMissingRoots } from '../src/supervisor/scope-overlap.mjs';
import { listFleetMembers, executeFleetCommand, executeFleetPrompt, registerFleetMember, updateFleetMember, releaseFleetMemberReservation, endFleetSprintPrompts, createFleetNotifyApi } from '../src/supervisor/fleet-members.mjs';
import { createCommandRegistry } from '../src/supervisor/commands/index.mjs';
import { createGenerateSprintNameCommand } from '../src/supervisor/commands/generate-sprint-name.mjs';
import { createFleetPromptRunner, resolveNamingMemberConfig, NAMING_MEMBER_ENV } from '../src/supervisor/commands/fleet-prompt.mjs';
import { registerCommandRoutes } from '../src/supervisor/command-routes.mjs';
import { ensureBacklogMember, BacklogMemberRefusedError } from '../src/supervisor/backlog-member.mjs';
import { BeadsViewUnavailableError, createBeadsView, createBeadsViewCommand, createLaunchRowsFetcher, createSnapshotRowsReader } from '../src/supervisor/beads-view.mjs';
import { createDoltOrphanSweep, normalizeMsysPathForPlatform } from '../src/supervisor/dolt-orphan-sweep.mjs';
import { resolveFleetServerConnection } from './cli.mjs';
import { createMemberCheck } from '../src/supervisor/sprint-check.mjs';
import { openFleetSession } from '../src/supervisor/fleet-members.mjs';
import {
    discoverBeadsDir, resolveBeadsDirArg, probeBeadsIdentity, createBeadsIdentityState,
    formatNoBeadsWarning, formatProbeFailedWarning,
} from '../src/supervisor/beads-identity.mjs';
import { formatBeadsIdentity, serializeExpectedIdentity } from '../fleet-sprint/beads-identity.mjs';
import { createBeadsSizeMonitor } from '../src/supervisor/beads-size.mjs';

const SERVE_USAGE = `
Usage: node "${fileURLToPath(import.meta.url)}" [options]

Starts the always-on fleet-sprint supervisor. Runs until POST /api/shutdown or a
termination signal.

Launch mode: started from an interactive console (stdin or stdout is a
terminal) and given neither --detach nor --foreground, it DETACHES by default,
exactly as with --detach, so the supervisor survives that console closing.
With no terminal on either stream (systemd, launchd, a scheduled task, a
service wrapper, CI, a parent process holding pipes) it runs in the foreground,
as service managers expect.

Options:
      --port <port>         HTTP service port for the supervisor API. Default: ${DEFAULT_SERVICE_PORT}.
      --host <addr>         Interface the supervisor API binds. Default: ${DEFAULT_SERVICE_HOST}
                            (loopback only). Pass 0.0.0.0 to expose it off-box;
                            the API has no authentication, so that is an explicit
                            opt-in.
      --allowed-host <name> Extra Host header name the supervisor answers to
                            (repeatable, or comma-separated). Loopback names, IP
                            literals and --host are always accepted; any other
                            name is refused (DNS-rebinding defence), so add the
                            DNS name operators use for an off-box bind. Also
                            read from FLEET_SUPERVISOR_ALLOWED_HOSTS.
      --auth <mode>         Caller authentication: none (default; every caller is
                            the local operator, as before) or trusted-front
                            (remote users arrive through an authenticating front
                            that signs each request; see docs/supervisor-auth.md).
                            trusted-front requires a loopback --host. Also read
                            from FLEET_SUPERVISOR_AUTH.
      --front-jwks <path>   The front's public JWKS file (EC P-256 keys). Required
                            for trusted-front; re-read when it changes. Also read
                            from FLEET_SUPERVISOR_FRONT_JWKS.
      --front-issuer <iss>  Expected iss of the front's assertions. Required for
                            trusted-front. Also read from
                            FLEET_SUPERVISOR_FRONT_ISSUER.
      --front-audience <aud> Expected aud. Default: fleet-supervisor. Also read
                            from FLEET_SUPERVISOR_FRONT_AUDIENCE.
      --beads-dir <path>    Project folder (or its .beads dir) whose beads tracker
                            this supervisor runs against. Default: discovered by
                            walking up from the current directory, exactly like
                            bd does. None found: the supervisor still starts,
                            logs a WARNING and reports beads as unknown until
                            GET /api/health?refresh=1 finds one. A path that
                            does not exist is an error.
      --naming-member <name|auto>
                            Fleet member whose LLM names new sprints (the
                            generateSprintName command, one short prompt per
                            launch without a name). Recommended: a DEDICATED,
                            idle member with no permission grants -- the
                            prompt runs with that member's permissions in its
                            work folder, and each naming call replaces the
                            member's stored resume session. 'auto' picks the
                            first idle, unreserved member with an LLM (local
                            first), which may be one you use for other work.
                            Also read from ${NAMING_MEMBER_ENV}. Unset: sprint
                            names come from the bead titles, as before. Any
                            LLM failure or timeout (30s) also falls back to
                            the bead titles.
      --detach              Respawn the supervisor as a detached background process
                            (survives this terminal closing), wait until its
                            /api/health answers with the child's pid, print the
                            pid/port and exit 0. On timeout, a port already taken
                            by another process, or an early child exit it kills
                            the child it started, prints the reason and the log
                            path (<dataDir>/logs/supervisor-launch.log) and exits
                            non-zero. The wait defaults to the fleet-server
                            autostart timeout (45s, APRA_FLEET_AUTOSTART_TIMEOUT_MS)
                            plus 30s; override it with FLEET_SE_DETACH_TIMEOUT_MS
                            (ms). All other options are passed through.
                            This is the default on an interactive console.
      --foreground          Run in the foreground of this process even on an
                            interactive console (e.g. for debugging); it then
                            stops when that console closes (Ctrl-C / SIGTERM /
                            hangup). Cannot be combined with --detach.
  -h, --help                Show this help message.

Environment:
  FLEET_SE_DATA_DIR                 Service data dir (ledger/history/logs and
                                    child-id-allocator.json).
  FLEET_SE_DETACH_TIMEOUT_MS        --detach wait (ms) for the child's /api/health.
                                    Default: fleet autostart timeout + 30s.
  FLEET_SE_HEARTBEAT_INTERVAL_MS    Interval (ms) between supervisor.json liveness
                                    writes in the data dir. Default: 15000.
  FLEET_SE_SWEEP_OWNER_DATA_DIR     Scope the dolt-orphan-sweep to ephemeral
                                    dolt sql-servers whose --data-dir is under
                                    this path, so an isolated supervisor
                                    instance never kills another instance's
                                    server. Unset = machine-wide (default).
`.trim();

/**
 * The production dashboard + backlog wiring: both read the cached beads view's
 * snapshot (never spawn bd) and kick a non-blocking background refresh when the
 * cache is stale. The dashboard keeps every row (--all); the backlog keeps
 * today's default `bd list` set (closed beads excluded). Exported so the wiring
 * itself is testable (test/supervisor-dashboard-beads-cache.test.mjs): dropping
 * either `listAllBeads` injection here silently falls back to the seam's default
 * bd fetcher (dashboard.mjs / backlog.mjs), one bd list per render or SSE tick.
 *
 * @param {{ ledger: object, watchdog: object, beadsIdentity?: object, beadsView: object, resolvePort?: Function }} deps
 */
/**
 * `(ids) => { [id]: title }` over a beads rows reader (the cached beads view),
 * for the launch API's default sprint name. Ids missing from the rows are
 * simply absent from the result.
 * @param {() => object[]|Promise<object[]>} readRows
 * @returns {(ids: string[]) => Promise<Record<string, string>>}
 */
export function createBeadTitleLookup(readRows) {
    return async function beadTitles(ids) {
        const wanted = new Set(Array.isArray(ids) ? ids : []);
        const out = {};
        const rows = await readRows();
        for (const row of Array.isArray(rows) ? rows : []) {
            if (row && wanted.has(row.id) && typeof row.title === 'string') out[row.id] = row.title;
        }
        return out;
    };
}

export function createBeadsBackedViews({ ledger, watchdog, beadsIdentity, beadsView, resolvePort, ...extra }) {
    const dashboardRows = createSnapshotRowsReader(beadsView);
    const backlogRows = createSnapshotRowsReader(beadsView, { openOnly: true, emptyWhenNoRows: true });
    const backlog = createBacklog({ ledger, watchdog, listAllBeads: backlogRows });
    const dashboard = createDashboard({
        ledger, watchdog, backlog, beadsIdentity,
        listAllBeads: dashboardRows,
        beadsView,
        resolvePort,
        ...extra,
    });
    return { backlog, dashboard };
}

/**
 * The production launch overlap guard: createScopeGuard() whose one bulk fetch
 * per checkLaunch() is the cached view's forced fresh check (tip check +
 * re-list, busy-skip retried inside one wall-clock bound), made in that very
 * call -- the guard NEVER decides on cached rows. Exported so the wiring itself
 * is testable; reverting it to createScopeGuard({ ledger }) (the default
 * `bd list` fetcher) makes the poisoned-cache assertions in
 * test/supervisor-launch-fresh-beads.test.mjs fail.
 *
 * @param {{ ledger: object, beadsView: { freshForLaunch: Function }, launchFetchOpts?: object }} deps
 */
export function createLaunchScopeGuard({ ledger, beadsView, launchFetchOpts }) {
    return createScopeGuard({ ledger, listAllBeads: createLaunchRowsFetcher(beadsView, launchFetchOpts) });
}

/**
 * apra-fleet-k06.1: compose BOTH launch-time overlap guards api.mjs's own
 * header comment (eft.5.2/eft.5.3) already describes as meant to run
 * together, as a standalone/exported factory so the composition itself --
 * not just each guard in isolation -- is directly unit-testable without
 * booting the real supervisor process (serveMain constructs its real
 * defaultMemberOverlapGuard/createScopeGuard collaborators and passes them
 * here; a test can inject fakes/stubs of the SAME shape instead).
 *
 * Member axis runs FIRST, preserving its exact pre-existing
 * behavior/message/status (409, field 'members') for every case it already
 * covered. The issue-scope axis runs second, over the SAME ledger; a
 * conflict throws the same ApiError(409, ...) shape the member guard uses
 * (field 'issue', a formatScopeConflict() message naming the conflicting
 * sprint(s) and overlapping bead ids) rather than an unhandled 500 --
 * registerSprintRoutes' onApiError only translates ApiError instances into a
 * clean JSON error response. Either guard failing rejects the whole launch; a
 * launch overlapping on neither axis still succeeds.
 *
 * @param {{
 *   memberOverlapGuard: (ctx: { members: string[], issueRoots: string[] }) => Promise<void>|void,
 *   scopeGuard: { checkLaunch: (issueRoots: string[]) => Promise<{ ok: boolean, conflicts: Array<{sprintId: string, overlappingIds: string[]}> }> },
 * }} deps
 * @returns {(ctx: { members: string[], issueRoots: string[] }) => Promise<void>}
 */
export function composeBeforeLaunch({ memberOverlapGuard, scopeGuard }) {
    return async ({ members, issueRoots, membersList }) => {
        // membersList: launch()'s one member-list read (with any stale
        // reservation it just released cleared), so the guard judges the same
        // view instead of re-reading the fleet server.
        await memberOverlapGuard({ members, issueRoots, membersList });
        let scopeResult;
        try {
            scopeResult = await scopeGuard.checkLaunch(issueRoots);
        } catch (err) {
            // The forced fresh beads check failed (timeout, pull/list error,
            // busy that outlasted its retries, degraded backlog member): the
            // overlap guard cannot decide, so the launch is refused with 503
            // naming the reason -- never a 409 (no conflict) or a 500.
            if (err instanceof BeadsViewUnavailableError) {
                throw new ApiError(503, `cannot verify issue-scope overlap: ${err.reason}`, 'issue');
            }
            throw err;
        }
        // A root absent from the guard's own backlog snapshot is a loud 400,
        // never a silent "expands to itself" launch (zero extra bd calls).
        if (Array.isArray(scopeResult.missingRoots) && scopeResult.missingRoots.length > 0) {
            throw new ApiError(400, formatMissingRoots(scopeResult.missingRoots, scopeResult.suggestions), 'issue');
        }
        if (!scopeResult.ok) {
            throw new ApiError(409, formatScopeConflict(scopeResult.conflicts), 'issue');
        }
    };
}

export function parseServeArgs(argv) {
    let parsed;
    try {
        parsed = parseArgs({
            args: argv,
            options: {
                port: { type: 'string' },
                host: { type: 'string' },
                'allowed-host': { type: 'string', multiple: true },
                'beads-dir': { type: 'string' },
                'naming-member': { type: 'string' },
                auth: { type: 'string' },
                'front-jwks': { type: 'string' },
                'front-issuer': { type: 'string' },
                'front-audience': { type: 'string' },
                detach: { type: 'boolean' },
                foreground: { type: 'boolean' },
                help: { type: 'boolean', short: 'h' },
            },
            strict: true,
            allowPositionals: false,
        });
    } catch (err) {
        throw new Error(`Invalid command-line arguments: ${err.message}\n\n${SERVE_USAGE}`);
    }
    if (parsed.values.detach && parsed.values.foreground) {
        throw new Error(`Invalid command-line arguments: --detach and --foreground cannot be used together\n\n${SERVE_USAGE}`);
    }
    return parsed;
}

/**
 * The production ensureBacklogMember wiring: every fleet call uses the same
 * short-lived-connection helpers as listFleetMembers (the supervisor holds no
 * standing fleet transport). serveMain's `deps.ensureBacklogMember` replaces
 * this whole function, so tests never need a live fleet server.
 * @param {{ beadsDir: string|null }} opts
 */
export function defaultEnsureBacklogMember({ beadsDir }) {
    const resolveConnection = resolveFleetServerConnection;
    return ensureBacklogMember({
        beadsDir,
        listMembers: () => listFleetMembers({ resolveConnection }),
        registerMember: (options) => registerFleetMember({ options, resolveConnection }),
        updateMember: (options) => updateFleetMember({ options, resolveConnection }),
    });
}

/**
 * @param {string[]} [argv]
 * @param {{ ensureBacklogMember?: (opts: { beadsDir: string|null }) => Promise<{ get: Function, stop?: Function }>, createBeadsView?: (deps: object) => { refreshIfStale: Function, stop: Function } }} [deps]
 */
export async function serveMain(argv = process.argv.slice(2), deps = {}) {
    const { values } = parseServeArgs(argv);

    if (values.help) {
        console.log(SERVE_USAGE);
        return { exitCode: 0 };
    }

    // Launch mode (detach.mjs resolveLaunchMode): --detach, or no flag on an
    // interactive console, makes this process only the launcher; the real
    // supervisor is the detached child (same entry point, run --foreground).
    // The streams/platform are injectable; an in-process caller that injects
    // none (a test driving serveMain) is never treated as a console launch.
    const launchStreams = deps.stdio ?? (isMainModule() ? { stdin: process.stdin, stdout: process.stdout } : {});
    const launch = resolveLaunchMode({
        detach: values.detach, foreground: values.foreground,
        stdin: launchStreams.stdin, stdout: launchStreams.stdout,
        platform: deps.platform ?? process.platform,
    });
    if (launch.mode === 'detach') {
        const detachPort = values.port !== undefined ? Number(values.port) : DEFAULT_SERVICE_PORT;
        if (!Number.isInteger(detachPort) || detachPort < 1 || detachPort > 65535) {
            console.error(`Error: --port must be a valid TCP port number, got "${values.port}".`);
            return { exitCode: 1 };
        }
        if (launch.reason === 'interactive-console') {
            console.log(`[fleet-se serve] interactive console detected (${launch.platform}): starting the supervisor detached so it survives this console closing; pass --foreground to keep it attached.`);
        }
        const detachSupervisor = deps.detachSupervisor ?? realDetachSupervisor;
        const { exitCode } = await detachSupervisor({
            argv, scriptPath: fileURLToPath(import.meta.url), dataDir: defaultSupervisorDataDir(),
            port: detachPort, host: values.host,
        });
        return { exitCode };
    }

    // Installed before anything else logs: every console.log/warn/error from
    // this point on (including the seam-construction comments' own
    // console.error calls below) is timestamped (local time, not UTC) and
    // teed to <dataDir>/logs/supervisor.log, in addition to still reaching
    // the original console (an interactive run or a shell redirect is
    // unaffected). This is the supervisor's own equivalent of spawner.mjs's
    // per-sprint-child raw log; a dashboard link to GET /supervisor/log is
    // registered further down, once `supervisor` exists.
    const selfLog = installSelfLogTee();
    process.once('exit', () => selfLog.stop());
    // Final synchronous exit line (cause + exit code) on every observable exit
    // path, appended synchronously (bypassing the async tee stream).
    let supervisor = null;
    const onSignal = (sig) => {
        console.log(`[supervisor] received ${sig}`);
        if (supervisor) { supervisor.stop(`signal:${sig}`).catch((err) => console.error(err)); return; }
        // In-process (non-main) caller still starting up: our listener stops
        // Node's default terminate, so exit right away. (The main entry point
        // is handled inside installExitLogging via canStop.)
        if (!ownsProcessHandlers) process.exit(sig === 'SIGINT' ? 130 : 143);
    };
    const ownsProcessHandlers = Boolean(deps.installExitLog ?? isMainModule());
    // Only the real entry point owns process-level handlers; an in-process
    // caller (a test driving serveMain) keeps the plain SIGINT/SIGTERM wiring
    // so it does not gain fatal-error handlers or leak exit listeners.
    const exitLog = ownsProcessHandlers
        ? installExitLogging({ logPath: selfLog.logPath, canStop: () => supervisor !== null, causeProvider: () => (supervisor ? supervisor.exitCause : null), onSignal })
        : { exitFn: (code) => process.exit(code) };
    if (!ownsProcessHandlers) {
        process.once('SIGINT', () => onSignal('SIGINT'));
        process.once('SIGTERM', () => onSignal('SIGTERM'));
    }

    let port = DEFAULT_SERVICE_PORT;
    const host = values.host !== undefined && values.host !== '' ? values.host : DEFAULT_SERVICE_HOST;
    if (values.port !== undefined) {
        port = Number(values.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            console.error(`Error: --port must be a valid TCP port number, got "${values.port}".`);
            return { exitCode: 1 };
        }
    }

    // Caller authentication (docs/supervisor-auth.md): flags over env.
    // Checked here, before any seam is built or the port bound, so a
    // trusted-front supervisor off loopback or missing its JWKS path / issuer
    // refuses to start with the setting named. createSupervisor().start()
    // re-checks the same rule.
    const authConfig = resolveAuthConfig({
        auth: values.auth, frontJwks: values['front-jwks'], frontIssuer: values['front-issuer'], frontAudience: values['front-audience'],
    });
    try {
        validateAuthConfig(authConfig, host);
    } catch (err) {
        if (!(err instanceof AuthConfigError)) throw err;
        console.error(`Error: refusing to start: ${err.message}`);
        selfLog.stop();
        return { exitCode: 1 };
    }

    // Which .beads this supervisor runs against -- resolved ONCE, up front,
    // BEFORE any seam is built or the port is bound, so a supervisor started
    // from the wrong folder says so loudly instead of silently serving an
    // empty backlog or dispatching sprints at an unrelated tracker. Every bd
    // the supervisor itself runs (backlog/scope-overlap) resolves by walking
    // up from process.cwd(), so `--beads-dir` is honored by chdir'ing there
    // (nothing sets BEADS_DIR, nothing is persisted); the sprint children
    // below then get repoRoot as their cwd and the resolved identity as
    // --expect-beads.
    //
    // Severity: a `--beads-dir` that does not exist is an operator typo and
    // still a startup ERROR. No .beads reachable from cwd, or a failing
    // identity probe, is an environment condition: a WARNING (with the fix),
    // the identity stays "unknown" (health `beads: null` + `beadsWarning`,
    // amber dashboard header, no --expect-beads handed to sprints -- the
    // engine then verifies members against the orchestrator's own beads),
    // and GET /api/health?refresh=1 can recover it without a restart.
    if (values['beads-dir'] !== undefined) {
        let target;
        try {
            target = resolveBeadsDirArg(values['beads-dir']);
            process.chdir(target);
        } catch (err) {
            console.error(`Error: ${err && err.message ? err.message : err}`);
            return { exitCode: 1 };
        }
    }
    const discovered = discoverBeadsDir({ cwd: process.cwd() });
    const repoRoot = discovered ? discovered.repoRoot : process.cwd();
    let beadsIdentityRecord = null;
    let beadsWarning = null;
    if (!discovered) {
        beadsWarning = formatNoBeadsWarning(process.cwd());
    } else {
        try {
            beadsIdentityRecord = await probeBeadsIdentity({ cwd: repoRoot });
        } catch (err) {
            beadsWarning = formatProbeFailedWarning(repoRoot, err);
        }
    }
    const beadsIdentity = createBeadsIdentityState({ cwd: repoRoot, initial: beadsIdentityRecord, warning: beadsWarning });
    if (beadsIdentityRecord) {
        console.log(`[supervisor] ${formatBeadsIdentity(beadsIdentityRecord, { label: 'supervisor' })}`);
    } else {
        console.warn(`[supervisor] WARNING: ${beadsWarning}`);
    }

    // Beads database size (src/supervisor/beads-size.mjs): measured at
    // startup (after the port is bound, not awaited) and every few hours
    // (FLEET_BEADS_SIZE_INTERVAL_MS, default 4h). Over the threshold -> one
    // WARNING line per check, `beadsSize` on GET /api/health, a dashboard
    // banner, and the message in every launch's warnings + run log. Warn
    // only: nothing here (or anywhere) runs the maintenance playbook.
    const beadsSize = (deps.createBeadsSizeMonitor ?? createBeadsSizeMonitor)({
        getBeadsDir: () => {
            const id = beadsIdentity.get();
            return (id && id.beadsDir) || (discovered ? discovered.beadsDir : null);
        },
        getSyncRemote: () => {
            const id = beadsIdentity.get();
            return id ? id.syncRemote : undefined;
        },
    });

    // The supervisor's OWN backlog member (src/supervisor/backlog-member.mjs):
    // an LLM-less, unreservable local member whose work folder is repoRoot.
    // Ensured BEFORE any seam is built or the port is bound, so a
    // refuse-to-start condition (a name clash, an unconvertible member) exits
    // 1 without serving anything. An LLM member at repoRoot is not one: the
    // LLM-less backlog member is registered next to it. Fleet unreachable is NOT a
    // refusal: the supervisor starts degraded (launches answer 503 with the
    // reason) and the handle retries in the background until ready. No
    // .beads discovered -> degraded with a reason naming --beads-dir.
    const ensureBacklog = deps.ensureBacklogMember ?? defaultEnsureBacklogMember;
    let backlogMember;
    try {
        backlogMember = await ensureBacklog({ beadsDir: discovered ? repoRoot : null });
    } catch (err) {
        if (err instanceof BacklogMemberRefusedError) {
            console.error(`Error: refusing to start: ${err.message}`);
            selfLog.stop();
            return { exitCode: 1 };
        }
        throw err;
    }
    {
        const st = backlogMember.get();
        if (st.status === 'ready') console.log(`[supervisor] backlog member: '${st.member.name}' (ready)`);
        else console.warn(`[supervisor] WARNING: backlog member degraded -- ${st.reason}`);
    }

    // The durable reservation ledger (eft.5.1) and its terminal-event history
    // (eft.5.4) are the restart-surviving source of truth. Wire them as real
    // collaborators so a restarted supervisor reconciles against on-disk state.
    const ledger = createLedger();
    const history = createHistory();

    const serviceUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;
    // One message when a sprint stalls, crashes or cannot start. Loaded before
    // supervisor.start(), whose first watchdog pass already meets the sprints
    // that ended while no supervisor ran.
    const notices = createSprintNotices({
        dataDir: defaultSupervisorDataDir(),
        serviceUrl,
        isHeld: (sprintId) => ledger.get(sprintId) !== undefined,
        createFleetApi: () => createFleetNotifyApi({ resolveConnection: resolveFleetServerConnection }),
    });
    await notices.start();

    // The supervisor's cached beads view (src/supervisor/beads-view.mjs):
    // raw `bd list --all` rows for repoRoot, refreshed through the backlog
    // member's tip-checked D-pull. Constructed here, but its first refresh is
    // only kicked AFTER supervisor.start() below has loaded the ledger from
    // disk -- a scope-freshness write before that load would persist an
    // empty ledger over the real one. A degraded/null backlog member is not
    // fatal: the view records lastError with the reason instead of throwing.
    const buildBeadsView = deps.createBeadsView ?? createBeadsView;
    const beadsView = buildBeadsView({
        backlogMember,
        ledger,
        repoRoot,
        command: createBeadsViewCommand({ executeFleetCommand, resolveConnection: resolveFleetServerConnection }),
    });
    // The backlog export for the cloud device sync (src/supervisor/backlog-export.mjs):
    // written to <dataDir>/cloud-outbox/backlog/ only while the fleet server of
    // this computer keeps its switch file <dataDir>/cloud-outbox.on (cloud
    // device sync on); without it no trigger below runs a command or writes a file.
    const backlogExport = createBacklogExport({ dataDir: defaultSupervisorDataDir(), beadsView, repoRoot, backlogMember });
    // Dashboard and backlog read the view's cached rows (never spawn bd) and
    // kick a non-blocking background refresh when the cache is stale. The
    // dashboard keeps every row (--all); the backlog keeps today's default
    // `bd list` set (closed beads excluded).
    // apra-fleet-f34.1: pass this supervisor's OWN listening address so every
    // spawned sprint child's cli.mjs receives --service-url and threads it
    // into runner.js's HTTP-backed dolt-mutex/id-allocator clients (see
    // spawner.mjs's buildSprintArgv/createSpawner doc comments).
    //
    // apra-fleet-k7b.3: onChildExit is this SAME-INSTANCE spawner's own
    // 'exit' listener notification (Node's own exit code/signal, keyed by
    // the launch's runId -- the SAME sprintId createSprintController claims
    // in the ledger BEFORE spawning, apra-fleet-k7b.1). Persist it two
    // places: (1) history records a CHILD_EXITED audit event so the exit is
    // still visible after the reservation is eventually released; (2)
    // ledger.recordExit() annotates the still-held reservation in place (does
    // not release it) so the watchdog/dashboard can report e.g. "exited 1 at
    // ..." instead of a bare "pid gone". Both are independently best-effort --
    // a missing/already-released reservation (e.g. a force-release raced the
    // child's own exit) must never crash this listener.
    //
    // apra-fleet-xuo.6.1 -- ORDER IS LOAD-BEARING, history FIRST, ledger
    // SECOND. Both ledger.mjs and history.mjs commit their in-memory view only
    // after their atomic persist (tmp write + rename), and every observer (the
    // dashboard/log-view, and the ou7.3/k7b.7 integration tests) polls the
    // LEDGER's exitCode as the "this child has exited" readiness signal and
    // then immediately reads history. Recording the ledger first opened a
    // window one whole history-persist wide in which the ledger already showed
    // an exitCode while history still had zero CHILD_EXITED events for that
    // sprint -- the ledger/history mismatch of apra-fleet-xuo.6. Writing
    // history first makes "the ledger shows an exitCode" imply "history
    // already carries CHILD_EXITED" for every reader. Do not swap these back.
    //
    // apra-fleet-ou7.1: onChildExit also carries logPath (spawner.mjs's own
    // per-sprint raw stdout/stderr log file) through into the CHILD_EXITED
    // history event -- the ledger already has it (recorded at claim() time,
    // see createSprintController's launch()), but history's own copy stays
    // discoverable even after the reservation is eventually released.
    const spawner = createSpawner({
        serviceUrl,
        // Sprint children run from the project root (the folder holding the
        // discovered .beads, not whatever subfolder the operator started in)
        // and carry the resolved identity so the engine can verify every
        // member's own `bd where` against it (see beads-identity.mjs). Read
        // at each spawn (not captured at startup) so an identity recovered
        // by GET /api/health?refresh=1 reaches later sprints; while it is
        // unknown, --expect-beads is omitted and the engine falls back to
        // the backlog member's own identity.
        cwd: repoRoot,
        expectBeads: () => {
            const id = beadsIdentity.get();
            return id ? serializeExpectedIdentity(id) : undefined;
        },
        onChildExit: async ({ runId, exitCode, signal, at, logPath }) => {
            if (!runId) return;
            backlogExport.sprintEnded(runId);
            try {
                await history.record({ sprintId: runId, event: HISTORY_EVENTS.CHILD_EXITED, exitCode, signal, at, logPath });
            } catch (err) {
                console.error(`[spawner] history.record(CHILD_EXITED) failed for '${runId}':`, err);
            }
            try {
                await ledger.recordExit(runId, { exitCode, signal, at });
            } catch (err) {
                console.error(`[spawner] ledger.recordExit failed for '${runId}':`, err);
            }
        },
    });
    // apra-fleet-3i3.1: the real kill-signal implementation is only wired in
    // HERE -- createReconciler()'s own default is a safe no-op (see
    // reconcile.mjs's module doc) so nothing outside this production entry
    // point can accidentally send a real signal to an arbitrary pid.
    // The fleet-server collaborators let force-release clear a holder id that
    // has no ledger entry but still holds members on the fleet server.
    const releaseMemberReservation = ({ member, holder }) => releaseFleetMemberReservation({ member, holder, resolveConnection: resolveFleetServerConnection });
    const readTerminalState = (entry) => defaultHasTerminalState(entry.sprintId, entry.branch ?? null, undefined, entry.reservedAt);
    const reconciler = createReconciler({
        ledger, history, killPid, notices, readTerminalState,
        listMembers: () => listFleetMembers({ resolveConnection: resolveFleetServerConnection }),
        releaseMemberReservation,
        // Stop and Restart: the sprint process stops itself; only when it does
        // not is it killed, and its prompts are then ended from here.
        stopChild: createChildStopper({
            resolvePort: (sprintId) => resolveSprintPort(sprintId),
            proxyStop: proxyChildStop,
            readTerminalState,
            isPidAlive,
        }),
        endPrompts: ({ members, sprintId }) => endFleetSprintPrompts({ members, sprintId, resolveConnection: resolveFleetServerConnection }),
    });
    // eft.4.5: re-adopts still-live children by PID at startup (see below),
    // registering their recovered --viewer-port with the spawner seam so
    // they are tracked/watchdog-monitored/HTTP-proxyable exactly like a
    // freshly-spawned child.
    const readopter = createReadopter({ ledger, spawner, reconciler });

    // eft.9.3: the supervisor-owned global child-id allocator. Its start()/stop()
    // (load persisted high-water marks + the abandoned-reservation sweep) is
    // driven by the seam machinery; its HTTP routes let detached sprint children
    // mint collision-free child ids under a shared parent (constraint C.4).
    const idAllocator = createIdAllocator({ dataDir: defaultAllocatorDataDir() });

    // eft.9.2: the supervisor-owned global dolt push mutex -- a LOAD-BEARING v1
    // requirement (PoC constraints C.2/C.3). Every cross-sprint `bd dolt push`
    // serializes through this ONE instance so two sprints never push at the same
    // time; its lease-sweep start()/stop() is driven by the seam machinery, and
    // its HTTP routes let independent detached sprint children acquire/release
    // over the supervisor port. Without this wiring a child's acquire() would
    // POST to an unregistered route (404) and wedge the D-push bracket.
    // Each release (and reclaim) follows a sprint's push: the backlog export refreshes.
    const doltMutex = createDoltMutex({ onRelease: () => backlogExport.kick() });

    // eft.4.3: PID-liveness watchdog + four-status classifier. Its
    // resolvePort collaborator maps a sprintId -> the live --viewer-port the
    // spawner allocated for that sprint's still-tracked child pid (undefined
    // once the pid bookkeeping is gone -- classifySprint() already treats an
    // unresolvable port as "cannot verify via HTTP", never as a false
    // "crashed"). This is the one small wiring helper this task needed: every
    // other seam below is a direct construct-and-register of an
    // already-implemented module.
    const resolveSprintPort = (sprintId) => {
        const entry = ledger.get(sprintId);
        if (!entry || entry.childPid == null) return undefined;
        return spawner.getLiveEntry ? spawner.getLiveEntry(entry.childPid)?.port : undefined;
    };
    // apra-fleet-k7b.2: `history` lets the watchdog append a durable
    // FINISHED event (terminalReason/verdict) to sprint-history.json the
    // first time it observes a PID-gone sprint's persisted terminal state,
    // the same collaborator the spawner's CHILD_EXITED wiring above uses.
    // A re-adopted sprint is no child of this process: its end is seen here.
    const watchdog = createWatchdog({
        ledger, resolvePort: resolveSprintPort, history, notices,
        recordFinished: (info) => { defaultRecordFinished(info); backlogExport.sprintEnded(info.sprintId); },
        // A re-adopted sprint that crashed ended too.
        recordTerminalError: (info) => { defaultRecordTerminalError(info); backlogExport.sprintEnded(info.sprintId); },
    });

    // eft.6.2: the Backlog-last tree (full tracker minus every active
    // sprint's live-expanded scope). Reused both as the dashboard page's
    // Backlog section (below) AND as GET /api/backlog's real listing (see the
    // sprint controller wiring below), so there is exactly one "what does the
    // tracker minus claimed scope look like right now" implementation.

    // eft.6.1/6.3: the single-page operator dashboard -- Sprint Stack, then
    // Backlog, then the Launch Sprint form (launch-form.mjs attaches itself
    // via dashboard.mjs's renderIndexPageHtml default; see the import comment
    // above for why no separate launch-form seam is constructed here).
    // Sprint rows pull each child's own GET /state?summary=1; the port comes
    // from the shared ledger childPid -> spawner live-port resolver.
    const { backlog, dashboard } = createBeadsBackedViews({
        ledger, watchdog, beadsIdentity, beadsView, beadsSize,
        resolvePort: createChildPortResolver({ ledger, spawner }),
    });

    // docs/dolt-sync-redesign.md Part 3.3: kill any orphaned ephemeral
    // `dolt sql-server` a mid-settle orchestrator death left behind on a
    // member (settle's own finally covers every other path). Both
    // collaborators use the same short-lived-MCP-connection pattern as
    // listFleetMembers -- the supervisor never holds a standing fleet
    // transport.
    // apra-fleet-5co8.33: `FLEET_SE_SWEEP_OWNER_DATA_DIR` is the deps-level
    // scope seam for that sweep. Unset (production default) the probe/kill
    // command stays machine-wide -- it must be, because the ephemeral server's
    // `--data-dir` belongs to the MEMBER (dolt-settle.mjs reads it from
    // `bd dolt status` there), so a remote member's data dir has no relation to
    // this supervisor's own FLEET_SE_DATA_DIR and deriving a prefix from the
    // latter would silently make the sweep a no-op everywhere. Set (an isolated
    // instance -- e.g. regression-test-playbook.md's sandbox supervisor, whose
    // HOME and members all live under one root) it constrains candidates to
    // processes whose `--data-dir` is under that root, so this instance can
    // never kill another live supervisor's ephemeral server.
    const sweepOwnerDataDir = process.env.FLEET_SE_SWEEP_OWNER_DATA_DIR
        ? path.resolve(normalizeMsysPathForPlatform(process.env.FLEET_SE_SWEEP_OWNER_DATA_DIR))
        : null;
    if (sweepOwnerDataDir) {
        console.log(`[dolt-orphan-sweep] owner-scoped to data dirs under '${sweepOwnerDataDir}' (FLEET_SE_SWEEP_OWNER_DATA_DIR).`);
        // apra-fleet-5co8.36: a confident scope claim above is worse than
        // useless if the resolved prefix does not actually exist -- that is
        // exactly what an un-normalized MSYS path used to produce. Warn
        // loudly rather than let the sweep silently match nothing.
        if (!fs.existsSync(sweepOwnerDataDir)) {
            console.warn(`[dolt-orphan-sweep] WARNING: FLEET_SE_SWEEP_OWNER_DATA_DIR resolved to '${sweepOwnerDataDir}', which does not exist on disk -- the owner-scoped sweep will match no process and silently degrade to matching nothing.`);
        }
    }
    const doltOrphanSweep = createDoltOrphanSweep({
        listMembers: () => listFleetMembers({ resolveConnection: resolveFleetServerConnection }),
        execCommand: ({ member, command }) => executeFleetCommand({ member, command, resolveConnection: resolveFleetServerConnection }),
        ownerDataDirPrefix: sweepOwnerDataDir,
    });

    // Shutdown bounds (see server.mjs stop()): each seam's stop() is bounded and
    // the process is force-exited FORCE_EXIT ms after shutdown starts, naming any
    // hung seam. Test-only hook FLEET_SE_TEST_HANG_SEAM=<seam name> makes that
    // seam's stop() never settle so the bound can be exercised end to end.
    const envMs = (name, dflt) => {
        const n = Number(process.env[name]);
        return Number.isFinite(n) && n > 0 ? n : dflt;
    };
    const hangSeam = process.env.FLEET_SE_TEST_HANG_SEAM;
    const hangable = { dashboard, watchdog, doltOrphanSweep };
    if (hangSeam && hangable[hangSeam]) {
        hangable[hangSeam] = { ...hangable[hangSeam], name: hangSeam, stop: () => new Promise(() => {}) };
        console.warn(`[supervisor] TEST HOOK: seam '${hangSeam}' stop() will never settle`);
    }
    supervisor = createSupervisor({
        port, host,
        // CLI names add to (not replace) the env var's list.
        allowedHosts: [...(values['allowed-host'] ?? []), ...String(process.env[SUPERVISOR_ALLOWED_HOSTS_ENV] ?? '').split(/[\s,]+/).filter(Boolean)],
        auth: authConfig,
        ledger, history, spawner, watchdog: hangable.watchdog, dashboard: hangable.dashboard, idAllocator, doltMutex,
        doltOrphanSweep: hangable.doltOrphanSweep, beadsIdentity, backlogMember, beadsSize,
        seamStopTimeoutMs: envMs('FLEET_SE_SHUTDOWN_SEAM_TIMEOUT_MS', 3000),
        forcedExitMs: envMs('FLEET_SE_SHUTDOWN_FORCE_EXIT_MS', 10_000),
        exit: exitLog.exitFn,
    });
    registerIdAllocatorRoutes(supervisor, idAllocator, { readJsonBody, sendJson });
    registerDoltMutexRoutes(supervisor, doltMutex, { readJsonBody, sendJson });
    registerBacklogExportRoutes(supervisor, backlogExport, { sendJson });

    // eft.6.1: GET / -- the Sprint Stack + Backlog + Launch Sprint page.
    registerDashboardRoutes(supervisor, dashboard);

    // supervisor-viewer-parity: GET /api/backlog/tasks -- the flat,
    // filterable data source the dashboard's Backlog tab re-fetches from
    // client-side on every filter change (see backlog.mjs's
    // backlogPanelClientScript()). Additive to GET /api/backlog below (the
    // sprint controller's older nested-tree shape), not a replacement.
    registerBacklogRoutes(supervisor, backlog);

    // eft.4.4: the six operator-facing sprint/member/backlog endpoints.
    // listMembers is fleet-backed (fleet-members.mjs opens a short-lived MCP
    // connection per call -- see its module doc for why the supervisor never
    // holds a standing fleet connection); getBacklog reuses the SAME backlog
    // seam constructed above rather than re-deriving "tracker minus claimed
    // scope" a second way. ledger/spawner/history are the same collaborators
    // every other seam in this file shares.
    const listMembersForLaunch = () => listFleetMembers({ resolveConnection: resolveFleetServerConnection });

    // apra-fleet-k06.1: compose BOTH launch-time overlap guards api.mjs's own
    // header comment (eft.5.2/eft.5.3) already describes as meant to run
    // together. Before this, createSprintController() below was constructed
    // with no `beforeLaunch` override, so it silently fell back to
    // defaultMemberOverlapGuard ALONE -- the issue-scope guard
    // (createScopeGuard, live-expanded subtree overlap) was exercised only by
    // its own unit tests, never wired into the real POST /api/sprints path.
    // Two sprints with disjoint member sets but overlapping/nested issue
    // scopes (e.g. one targets an epic, another one of that epic's children)
    // could both launch and dispatch against the same beads concurrently.
    // See composeBeforeLaunch() above for the composition itself (ordering,
    // error shape) -- extracted as its own export so the composition is
    // directly unit-testable without booting this whole process.
    const memberOverlapGuard = defaultMemberOverlapGuard(ledger, listMembersForLaunch);
    // A backlog export holding the beads lock ends before the launch check's own time limit starts.
    const scopeGuard = createLaunchScopeGuard({ ledger, beadsView, launchFetchOpts: { before: () => backlogExport.exportIdle() } });
    const beforeLaunch = composeBeforeLaunch({ memberOverlapGuard, scopeGuard });

    // Supervisor commands (src/supervisor/commands/): one registry behind
    // POST /api/commands/:cmd, the launch form and the launch API's default
    // sprint name. generateSprintName's LLM runs through execute_prompt on
    // the configured naming member; with none configured it uses the bead
    // titles.
    const namingMember = resolveNamingMemberConfig({ flag: values['naming-member'] });
    const generateSprintNameCommand = createGenerateSprintNameCommand({
        runPrompt: createFleetPromptRunner({
            config: namingMember,
            listMembers: listMembersForLaunch,
            executePrompt: (opts) => executeFleetPrompt({ ...opts, resolveConnection: resolveFleetServerConnection }),
        }),
    });
    const commandRegistry = createCommandRegistry([generateSprintNameCommand]);
    console.log(namingMember
        ? `[supervisor] sprint naming: LLM via naming member '${namingMember}' (falls back to bead titles on failure)`
        : `[supervisor] sprint naming: bead titles (no naming member; set --naming-member or ${NAMING_MEMBER_ENV} to name sprints with an LLM)`);

    const sprintController = createSprintController({
        ledger,
        spawner,
        history,
        listMembers: listMembersForLaunch,
        getBacklog: async () => ({ tree: await backlog.buildTree() }),
        beforeLaunch,
        beadsIdentity,
        beadsSize,
        backlogMember,
        checkBeadsPushed: createBeadsPushedProbe({ cwd: repoRoot }),
        // A running backlog export ends before the member check's budget starts.
        beforeMemberChecks: () => backlogExport.exportIdle(),
        releaseMemberReservation,
        notices,
        checkMembers: createMemberCheck({
            openSession: () => openFleetSession({ resolveConnection: resolveFleetServerConnection }),
            expectedBeads: () => beadsIdentity.get(),
        }),
        // snapshot() alone: createSnapshotRowsReader() would start a pull.
        beadsSnapshot: () => beadsView.snapshot(),
        // The default sprint name's bead titles: read from the cached beads
        // view (never a bd spawn on the launch path). No rows yet -> the
        // controller falls back to the bead ids.
        beadTitles: createBeadTitleLookup(createSnapshotRowsReader(beadsView)),
        generateSprintName: (beads, opts) => generateSprintNameCommand.run({ beads }, opts),
        isOrderSprint: (sprintId) => cloudOrders.isOrderSprint(sprintId),
    });
    registerSprintRoutes(supervisor, sprintController);
    // Sprint orders of the cloud, brought by the fleet server of this computer.
    const cloudOrders = createCloudOrders({ controller: sprintController, ledger, history, reconciler, backlogMember, repoRoot });
    registerCloudOrderRoutes(supervisor, cloudOrders);
    registerCommandRoutes(supervisor, commandRegistry);

    // eft.5.4: operator force-release of a wedged reservation.
    registerReservationRoutes(supervisor, reconciler);

    // eft.6.5: process-free History view. Always renders a finished sprint's
    // persisted old_runs/<sprintId>.json (falling back to the legacy
    // old_sprints/<sprintId>.json, apra-fleet-eft.37.1) through the SAME HTML
    // template the live viewer serves, fed a frozen state object -- no live process, no
    // /state or /events polling, Save/Stop hidden. Constructed before the live
    // proxy below so its renderForSprint() can be wired in as that proxy's
    // history-fallthrough renderer too (see next block).
    const historyView = createHistoryView();

    // eft.6.4: live-detail reverse proxy at /sprints/:id/live. Resolves each
    // sprint's child --viewer-port from the ledger's childPid + the spawner's
    // live pid->port bookkeeping, proxies HTTP + SSE through the supervisor
    // port, and falls through to the historical view (eft.6.5's full
    // template-based renderer, not just a minimal placeholder) once a sprint
    // finishes -- so the SAME template serves live and history at the SAME
    // URL. A dedicated /sprints/:id/history link (registered below) reaches
    // the identical rendering regardless of whether the sprint is still live.
    const liveProxy = createLiveProxy({ ledger, spawner, renderHistory: (sprintId) => historyView.renderForSprint(sprintId) });
    registerLiveRoutes(supervisor, liveProxy);
    registerHistoryViewRoutes(supervisor, historyView);

    // apra-fleet-ou7.2: raw per-sprint stdout/stderr log, present for a live
    // sprint AND for an ended one (finished/crashed) -- exactly where the
    // live SSE viewer above is gone. Looks the sprint's recorded logPath up
    // by id (ledger first, then history for a released reservation); never
    // builds a path from the request's :id itself.
    const logView = createLogView({ ledger, history });
    registerLogViewRoutes(supervisor, logView);

    // GET /supervisor/log -- the supervisor's OWN stdout/stderr (see
    // installSelfLogTee() above), linked from the dashboard header.
    const selfLogView = createSelfLogView({ logPath: selfLog.logPath });
    registerSelfLogRoutes(supervisor, selfLogView);

    // Explicit signals (SIGINT/SIGTERM/SIGHUP/SIGBREAK) are the out-of-band way
    // to stop cleanly, complementing the in-band POST /api/shutdown route; they
    // are handled by installExitLogging() above, which also logs the final line.

    await supervisor.start();

    // Liveness record <dataDir>/supervisor.json (src/supervisor/heartbeat.mjs):
    // started once the port is bound, final record (stoppedAt) written last,
    // after shutdownRequested below.
    const heartbeat = createHeartbeat({
        dataDir: defaultSupervisorDataDir(),
        port: supervisor.port,
        beadsDir: discovered ? discovered.beadsDir : null,
        version: readServeVersion(),
        intervalMs: resolveHeartbeatIntervalMs(),
        log: (m) => console.error(m),
    });
    heartbeat.start();

    // Restart reconciliation (eft.5.4) + re-adoption (eft.4.5): the ledger
    // seam has now loaded from disk. Start the history log, then PID-probe
    // every reloaded entry -- dead children release both axes and are marked
    // aborted-by-restart; live children are retained AND re-adopted (their
    // --viewer-port recovered from the live process's own command line and
    // registered with the spawner seam) so they resume being tracked,
    // watchdog-monitored, and HTTP-reachable exactly like a freshly-spawned
    // child.
    await history.start();
    // Before the re-adoption, which then finds the sprint of an order whose start
    // was cut off. Never rejects; without such a start it only reads one file.
    await cloudOrders.start();
    await readopter.readopt();

    // One non-blocking startup refresh of the cached beads view (never
    // awaited, never rejects -- failures land in the view's lastError).
    beadsView.refreshIfStale();

    // First beads size check: in the background (the remote measurement can
    // take minutes on a large database), never blocking startup or a request.
    beadsSize.start();

    // Keep the process alive until an explicit shutdown resolves. Awaiting this
    // is what makes `fleet-se serve` "always-on" -- nothing else drives exit.
    await supervisor.shutdownRequested;
    heartbeat.stop();
    // Awaited: stops an in-flight size check (walk aborted, git tree killed
    // and reaped) so nothing it holds in the project dir outlives the exit.
    // Bounded: a message still being sent gets a moment to go out.
    await notices.stop();
    try { await beadsSize.stop(); } catch (err) { console.error('[supervisor] beadsSize stop failed:', err); }
    try { await backlogExport.stop(); } catch (err) { console.error('[supervisor] backlogExport stop failed:', err); }
    try { beadsView.stop(); } catch (err) { console.error('[supervisor] beadsView stop failed:', err); }
    try { if (typeof backlogMember.stop === 'function') backlogMember.stop(); } catch (err) { console.error('[supervisor] backlogMember stop failed:', err); }
    const hung = supervisor.hungSeams;
    console.log(`[supervisor] exiting (code 0)${hung.length ? `; seams that did not stop in time: ${hung.join(', ')}` : ''}`);
    return { exitCode: 0 };
}

function readServeVersion() {
    try {
        return JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version ?? null;
    } catch {
        return null;
    }
}

function isMainModule() {
    try {
        // Real paths: under a home folder that is a link, node resolves import.meta.url but not argv[1].
        return process.argv[1] !== undefined && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
    } catch {
        return false;
    }
}

if (isMainModule()) {
    serveMain().then(
        ({ exitCode }) => process.exit(exitCode),
        (err) => { console.error(err); process.exit(1); },
    );
}
