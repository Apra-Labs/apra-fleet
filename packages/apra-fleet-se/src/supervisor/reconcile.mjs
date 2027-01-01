// =============================================================================
// fleet-sprint supervisor -- restart reconciliation + force-release endpoint
// (apra-fleet-eft.5.4, Plan Part 2.2)
// =============================================================================
//
// Two flows that turn a reservation into a durable terminal event:
//
//   1. Restart reconciliation (pairs with eft.4.5 re-adoption). On supervisor
//      restart the ledger is reloaded from disk, but the children it recorded
//      may or may not still be alive. We PID-probe each entry:
//        * a DEAD child releases BOTH axes in ONE atomic write (ledger.release
//          deletes the whole entry -- members AND issueRoots together, never a
//          torn half-release) and its sprint is marked `aborted-by-restart` in
//          the history log;
//        * a LIVE child keeps both axes reserved -- eft.4.5 re-adopts it.
//      An entry with no recorded childPid cannot be probed and so is treated as
//      not-alive: there is no live process to re-adopt, so holding its
//      reservation forever would wedge the scope.
//
//   2. Force-release (POST /api/reservations/:sprintId/force-release) for a
//      wedged reservation an operator needs to tear down by hand. It releases
//      BOTH axes and records who/why in history. An unknown sprint id 404s.
//
// Both flows go through the SAME ledger.release() (one atomic both-axis write)
// and the SAME history log, so the audit trail is uniform.
//
// apra-fleet-3i3.1: force-release now ALSO kills the reservation's still-live
// child (if any) via the injected `killPid` collaborator, in the SAME action
// -- previously an operator had to separately hunt down and kill a wedged
// child by hand after force-releasing its reservation. `killPid` defaults to
// a SAFE NO-OP (kills nothing, always returns false): sending a real
// destructive signal to an arbitrary pid must never be something a caller
// gets by omission. Only bin/serve.mjs's production wiring injects the real
// `killPid` export below (`process.kill(pid, 'SIGKILL')`, guarded), scoped to
// pids the eft.4.2 spawner actually tracks. Every existing/other test that
// constructs createReconciler({ ledger, history }) without injecting killPid
// therefore never sends a real signal, even when a seeded reservation happens
// to carry a low/system-adjacent childPid. The real killPid kills only a pid
// whose command line still carries the sprint's `--run-id <sprintId>`
// (process-identity.mjs); any other live pid is refused, loudly, never killed.
//
// apra-fleet-3i3.3: forceRelease()'s return now ALSO echoes the released
// entry's branch/base/goal/maxCycles/dispatchTimeoutS/tierPolicy/
// tierOverrides (in addition to the members/issueRoots history.
// record() already echoed) -- release() deletes the whole ledger entry, so
// this is the last point they are readable. The Sprint Stack's new Restart
// control (dashboard.mjs) is a client-side, two-step flow: it calls THIS
// same force-release route first, then POSTs the SAME branch/base/goal/
// members/issueRoots straight back to POST /api/sprints to relaunch, without
// a dedicated server-side "restart" endpoint or any new plumbing here. Purely
// additive to forceRelease()'s existing return shape -- every pre-existing
// caller that ignores the new fields is unaffected.
// =============================================================================

import { readJsonBody, sendJson } from './server.mjs';
import { HISTORY_EVENTS } from './history.mjs';
import { withTimestamps } from './log-timestamp.mjs';
import { verifySprintChild } from './process-identity.mjs';
import { notEndedWarning } from '../../fleet-sprint/sprint-stop.mjs';

/**
 * Default liveness probe: signal 0 tests for the process's existence without
 * actually delivering a signal. ESRCH => the pid is gone (dead). EPERM => the
 * process exists but we may not signal it (still ALIVE). Any other error is
 * treated conservatively as not-alive.
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        if (err && err.code === 'EPERM') return true;
        return false;
    }
}

/**
 * Real kill implementation: sends SIGKILL (an immediate hard kill -- distinct
 * from the cooperative POST /api/sprints/:id/stop proxy) to `pid`, but only
 * after confirming the pid is still the sprint child recorded for
 * `identity.sprintId` (process-identity.mjs): pids are reused, quickly on
 * Windows, so a live pid alone may be an unrelated process.
 *
 * Returns true when the pid is gone or was killed (ESRCH counts as gone),
 * false when the signal failed (e.g. EPERM), and
 * `{ killed: false, refused }` when the identity check failed: no sprint id,
 * an unreadable command line, or a command line without `--run-id <sprintId>`.
 * A refusal never kills. Never throws, so a kill failure never blocks the
 * reservation release that follows it in forceRelease() below.
 *
 * NOT wired as createReconciler()'s default -- see the module doc above for
 * why an accidental real kill must never happen by omission. Only
 * bin/serve.mjs's production wiring imports and injects this explicitly.
 * @param {number} pid
 * @param {{ sprintId?: string|null }} [identity]
 * @param {{ isAlive?: Function, readCommandLine?: Function }} [deps]
 * @returns {Promise<boolean|{ killed: false, refused: string }>}
 */
export async function killPid(pid, identity = {}, deps = {}) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    let check;
    try {
        check = await verifySprintChild(pid, identity, deps);
    } catch (err) {
        return { killed: false, refused: `could not verify pid ${pid}: ${err && err.message ? err.message : String(err)} -- not killed; check pid ${pid} yourself` };
    }
    if (check.status === 'gone') return true;
    if (check.status !== 'match') return { killed: false, refused: check.message };
    try {
        process.kill(pid, 'SIGKILL');
        return true;
    } catch (err) {
        if (err && err.code === 'ESRCH') return true;
        return false;
    }
}

/** Error thrown when a force-release targets a sprint with no live reservation. */
export class SprintNotFoundError extends Error {
    constructor(sprintId) {
        super(`no live reservation for sprint '${sprintId}'`);
        this.name = 'SprintNotFoundError';
        this.code = 'SPRINT_NOT_FOUND';
        this.sprintId = sprintId;
    }
}

/**
 * Create the restart-reconciler / force-release controller.
 *
 * @param {{
 *   ledger: {
 *     list: () => Array<{ sprintId: string, members: string[], issueRoots: string[], childPid: number|null }>,
 *     get: (sprintId: string) => object|undefined,
 *     release: (sprintId: string) => Promise<boolean>,
 *   },
 *   history: { record: (entry: object) => Promise<object> },
 *   isPidAlive?: (pid: number) => boolean,
 *   stopChild?: (entry: object) => Promise<{ exited: boolean, result: object|null }>,
 *   endPrompts?: (opts: { members: string[], sprintId: string }) => Promise<object>,
 *   killPid?: (pid: number, identity: { sprintId: string }) => boolean|{ killed: false, refused: string }|Promise<boolean|{ killed: false, refused: string }>,
 *   notices?: { claimEnd: Function, operatorStop: Function },
 *   readTerminalState?: (entry: object) => object|null,
 *   now?: () => string,
 *   logger?: { log?: Function, error?: Function },
 * }} deps
 */
export function createReconciler(deps = {}) {
    const ledger = deps.ledger;
    const history = deps.history;
    if (!ledger || typeof ledger.list !== 'function' || typeof ledger.release !== 'function') {
        throw new TypeError('createReconciler requires a ledger with list()/get()/release()');
    }
    if (!history || typeof history.record !== 'function') {
        throw new TypeError('createReconciler requires a history with record()');
    }
    const probe = deps.isPidAlive ?? isPidAlive;
    // apra-fleet-3i3.1: safe no-op default -- see killPid()'s and the module
    // doc's explanation of why a real kill must be an explicit opt-in, never
    // an accidental default.
    const kill = deps.killPid ?? (() => false);
    // The sprint process's own cooperative stop (stop-child.mjs), tried before
    // the kill, and the way to end its prompts after a kill. Absent -> only the
    // kill, as before them.
    const stopChild = typeof deps.stopChild === 'function' ? deps.stopChild : null;
    const endPrompts = typeof deps.endPrompts === 'function' ? deps.endPrompts : null;
    const now = deps.now ?? (() => new Date().toISOString());
    // The stalled / crashed / could-not-start messages (sprint-notices.mjs).
    const notices = deps.notices ?? null;
    const readTerminalState = deps.readTerminalState ?? (() => null);
    // Optional fleet-server collaborators for force-releasing a holder id that
    // has no ledger entry (see forceReleaseServerOnly). Absent -> such an id
    // 404s exactly as before.
    const listMembers = typeof deps.listMembers === 'function' ? deps.listMembers : null;
    const releaseMemberReservation = typeof deps.releaseMemberReservation === 'function' ? deps.releaseMemberReservation : null;
    // apra-fleet-k7b.2: ISO-timestamp-prefix every log line from this module.
    const logger = withTimestamps(deps.logger ?? console);
    const log = (...a) => logger.log?.(...a);

    /**
     * PID-probe every reloaded ledger entry once, at supervisor restart. Dead
     * children release both axes and are marked aborted-by-restart; live
     * children are retained for eft.4.5 re-adoption.
     * @returns {Promise<{ released: string[], retained: string[] }>}
     */
    async function reconcile() {
        // Snapshot first: ledger.list() returns clones, so releasing during the
        // loop cannot disturb iteration.
        const entries = ledger.list();
        const released = [];
        const retained = [];
        for (const entry of entries) {
            const alive = entry.childPid != null && probe(entry.childPid);
            if (alive) {
                retained.push(entry.sprintId);
                continue;
            }
            // The watchdog's first pass normally met this sprint already; what
            // it left is reported here, with the same claim.
            // eslint-disable-next-line no-await-in-loop
            const notice = notices ? await notices.claimEnd(entry, readTerminalState(entry)) : null;
            // Dead (or unprobeable) child: release BOTH axes in one atomic write.
            try {
                // eslint-disable-next-line no-await-in-loop -- releases must be serialized through the ledger's single-writer transaction chain.
                await ledger.release(entry.sprintId);
            } finally {
                notice?.send();
            }
            // eslint-disable-next-line no-await-in-loop
            await history.record({
                sprintId: entry.sprintId,
                event: HISTORY_EVENTS.ABORTED_BY_RESTART,
                reason: entry.childPid == null
                    ? 'no recorded child pid at supervisor restart'
                    : `child pid ${entry.childPid} not alive at supervisor restart`,
                members: entry.members,
                issueRoots: entry.issueRoots,
                at: now(),
                ...(entry.name ? { name: entry.name } : {}),
            });
            released.push(entry.sprintId);
        }
        log(`[reconcile] restart: released ${released.length} dead, retained ${retained.length} live`);
        return { released, retained };
    }

    // One stop per sprint at a time: a second one joins the first.
    const stopping = new Map();
    function forceRelease(sprintId, audit = {}) {
        const current = stopping.get(sprintId);
        if (current) return current;
        const run = doForceRelease(sprintId, audit).finally(() => stopping.delete(sprintId));
        stopping.set(sprintId, run);
        return run;
    }

    /**
     * Operator force-release of a wedged reservation. A live child is first
     * asked to stop itself (`stopChild`): it ends its prompts and hands its
     * members back. If it does not, it is killed (via the injected `killPid`)
     * and its prompts are ended from here (`endPrompts`) -- after the kill, so
     * that it cannot start another one. All in the SAME action, before releasing both axes and
     * recording an audit reason -- a kill failure (or no recorded childPid at
     * all) never blocks the release that follows it. Throws
     * SprintNotFoundError for an unknown sprint.
     * @param {string} sprintId
     * @param {{ by?: string, reason?: string, actor?: { sub: string, name: string|null } }} [audit]
     *   `actor`: the authenticated caller (docs/supervisor-auth.md audit),
     *   recorded as `stoppedBy`; the entry's own `launchedBy` is carried over.
     * @returns {Promise<object>} the recorded history event, plus `childPid`,
     *   `killed` (whether the kill signal was believed to land; null when
     *   there was no recorded childPid to kill), `stop` (the prompts' outcome,
     *   when known), and (apra-fleet-3i3.3) the
     *   released entry's `branch`/`base`/`goal`/`maxCycles`/`dispatchTimeoutS`/
     *   `tierPolicy`/`tierOverrides`
     *   (each `null` when the entry never persisted it -- a pre-3i3.2 legacy
     *   entry, or an omitted launch field)
     */
    async function doForceRelease(sprintId, audit) {
        if (typeof sprintId !== 'string' || sprintId.length === 0) {
            throw new TypeError('forceRelease requires a non-empty sprintId');
        }
        const entry = ledger.get(sprintId);
        if (!entry) {
            return forceReleaseServerOnly(sprintId, audit);
        }
        // Before the process is gone: no pass may take it for a crash.
        if (notices) await notices.operatorStop({ ...entry, sprintId });
        const childPid = entry.childPid ?? null;
        let own = null;
        if (childPid != null && stopChild) {
            try {
                own = await stopChild({ ...entry, sprintId });
            } catch (err) {
                (logger.warn ?? logger.log)?.(`[reconcile] force-release '${sprintId}': the sprint process did not answer the stop (${err && err.message ? err.message : err}); killing it.`);
            }
        }
        const exited = Boolean(own && own.exited);
        // The kill is told which sprint the pid must still belong to; the
        // real killPid refuses (never kills) a pid it cannot confirm.
        let killed = null;
        let killRefused = null;
        if (exited) {
            killed = true; // gone, the same reading killPid gives a pid that already exited
        } else if (childPid != null) {
            const result = await kill(childPid, { sprintId });
            if (result && typeof result === 'object') {
                killed = result.killed === true;
                killRefused = typeof result.refused === 'string' ? result.refused : null;
            } else {
                killed = result === true;
            }
            if (killRefused) {
                (logger.warn ?? logger.error ?? logger.log)?.(`[reconcile] force-release '${sprintId}': child pid ${childPid} NOT killed: ${killRefused}. The reservation is released anyway.`);
            }
        }
        let stop = exited ? own.result : null;
        if (!stop && endPrompts) stop = await endPrompts({ members: entry.members, sprintId });
        const warning = notEndedWarning(stop);
        if (warning) (logger.warn ?? logger.error ?? logger.log)?.(`[reconcile] force-release '${sprintId}': ${warning}`);
        // apra-fleet-3i3.3: capture BEFORE release() below deletes the whole
        // entry -- this is the last point these are readable from the ledger.
        const branch = entry.branch ?? null;
        const base = entry.base ?? null;
        const goal = entry.goal ?? null;
        // The launch's maxCycles / dispatchTimeoutS / tierPolicy /
        // tierOverrides, so a Restart relaunches with them instead of the
        // engine defaults (null when not recorded).
        const maxCycles = entry.maxCycles ?? null;
        const dispatchTimeoutS = entry.dispatchTimeoutS ?? null;
        const tierPolicy = entry.tierPolicy ?? null;
        const tierOverrides = entry.tierOverrides ?? null;
        await ledger.release(sprintId);
        const recorded = await history.record({
            sprintId,
            event: HISTORY_EVENTS.FORCE_RELEASED,
            reason: audit.reason ?? 'force-released by operator',
            by: audit.by ?? null,
            members: entry.members,
            issueRoots: entry.issueRoots,
            at: now(),
            ...(entry.launchedBy ? { launchedBy: entry.launchedBy } : {}),
            ...(audit.actor ? { stoppedBy: audit.actor } : {}),
            ...(entry.name ? { name: entry.name } : {}),
            // Recorded so the launch-time stale-holder rule can tell a
            // confirmed kill from a failed one (EPERM) or no child at all.
            ...(typeof killed === 'boolean' ? { killed } : {}),
            ...(killRefused ? { killRefused } : {}),
            ...(stop ? { stop } : {}),
            launch: { branch, base, goal, maxCycles, dispatchTimeoutS, tierPolicy, tierOverrides },
        });
        return { ...recorded, childPid, killed, ...(killRefused ? { killRefused } : {}), branch, base, goal, maxCycles, dispatchTimeoutS, tierPolicy, tierOverrides, name: entry.name ?? null };
    }

    /**
     * Force-release of a holder id this ledger does not know, but that the
     * fleet server still records as `reservedBy` on one or more members (for
     * example an older version that wrote the branch name as the holder, or a
     * dead sprint launched directly from the CLI). This is an explicit
     * operator action, so every member whose holder is exactly `sprintId` is
     * released (conditional on that holder) and a FORCE_RELEASED history event
     * is recorded. Throws SprintNotFoundError when no member carries the id,
     * when the fleet member list or release collaborators are not wired, or
     * when the member list could not be read.
     */
    async function forceReleaseServerOnly(sprintId, audit) {
        if (!listMembers || !releaseMemberReservation) throw new SprintNotFoundError(sprintId);
        const raw = await listMembers();
        const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.members) ? raw.members : []);
        const held = list
            .filter((m) => m && typeof m === 'object' && m.name && m.reservedBy === sprintId)
            .map((m) => m.name);
        if (held.length === 0) throw new SprintNotFoundError(sprintId);
        const released = [];
        const failed = [];
        for (const member of held) {
            let out;
            try {
                // eslint-disable-next-line no-await-in-loop -- one fleet call per member, serialized.
                out = await releaseMemberReservation({ member, holder: sprintId });
            } catch (err) {
                out = { ok: false, error: err && err.message ? err.message : String(err) };
            }
            if (out && out.ok) released.push(member);
            else failed.push({ member, error: (out && out.error) || 'unknown error' });
        }
        (logger.warn ?? logger.log)?.(`[reconcile] force-release of fleet-server-only holder '${sprintId}': released [${released.join(', ')}]${failed.length ? `, failed [${failed.map((f) => `${f.member}: ${f.error}`).join('; ')}]` : ''}`);
        const recorded = await history.record({
            sprintId,
            event: HISTORY_EVENTS.FORCE_RELEASED,
            reason: audit.reason ?? 'force-released by operator (fleet-server reservation with no ledger entry)',
            by: audit.by ?? null,
            members: released,
            issueRoots: [],
            at: now(),
            ...(audit.actor ? { stoppedBy: audit.actor } : {}),
            // Nothing was killed: the holder may be a live CLI sprint that
            // re-reserves, so this event never proves the holder dead.
            serverOnly: true,
        });
        return {
            ...recorded,
            childPid: null, killed: null, branch: null, base: null, goal: null,
            serverOnly: true,
            releasedMembers: released,
            ...(failed.length ? { failedMembers: failed } : {}),
        };
    }

    return {
        name: 'reconciler',
        reconcile,
        forceRelease,
    };
}

/**
 * Register the force-release HTTP route against a supervisor (server.mjs).
 * The path carries the sprint id as a `:sprintId` param, matched by the
 * supervisor's pattern-route support.
 *
 * @param {{ route: (method: string, path: string, handler: Function) => void }} supervisor
 * @param {{ forceRelease: (sprintId: string, audit: object) => Promise<object> }} reconciler
 */
export function registerReservationRoutes(supervisor, reconciler) {
    supervisor.route('POST', '/api/reservations/:sprintId/force-release', async (req, res, ctx) => {
        const sprintId = ctx?.params?.sprintId;
        if (!sprintId) {
            sendJson(res, 400, { error: 'missing sprintId in path' });
            return;
        }
        const body = (await readJsonBody(req)) ?? {};
        try {
            const actor = ctx?.auth?.actor;
            const audit = await reconciler.forceRelease(sprintId, { by: body.by, reason: body.reason, ...(actor ? { actor } : {}) });
            sendJson(res, 200, { status: 'force-released', sprintId, audit });
        } catch (err) {
            if (err && err.code === 'SPRINT_NOT_FOUND') {
                sendJson(res, 404, { error: err.message });
                return;
            }
            throw err;
        }
    });
}
