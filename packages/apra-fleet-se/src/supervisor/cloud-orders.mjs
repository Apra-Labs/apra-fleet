// =============================================================================
// fleet-sprint supervisor -- sprints started and stopped by a cloud order
// =============================================================================
//
// The fleet server of this computer verifies a signed sprint order and asks
// here, over loopback, to carry it out. This module makes sure of one thing:
// an order starts at most one sprint process, also when the request is sent
// twice, its answer is lost, or this supervisor is killed at any point.
//
// How: `cloud-orders.json` in the supervisor's data dir. Before the process is
// spawned, the order is written there with the sprint id it will use. An order
// that is in the file is never spawned (again); what became of it is found out
// from the ledger, the history, the run state and the process itself
// (`--run-id <sprintId>`). A sprint process that is found without a
// reservation gets its reservation back. When it cannot be told, the answer
// says so (`unknown`) and nothing is started.
//
// The file appears with the first order that is checked here, never before: a
// supervisor that gets no order writes nothing and behaves as without this
// module. The ledger, the history and the watchdog know nothing of orders.
//
// Everything else is the normal launch (api.mjs): the same checks, the same
// member rules, the same ledger claim, and the same stop (force-release).
// =============================================================================

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { ApiError } from './api.mjs';
import { defaultDataDir } from './ledger.mjs';
import { HISTORY_EVENTS, isDeterministicTerminalReason } from './history.mjs';
import { findSprintChild, verifySprintChild } from './process-identity.mjs';
import { renameWithRetry } from './rename-with-retry.mjs';
import { killPid } from './reconcile.mjs';
import { readJsonBody, sendJson } from './server.mjs';
import { resolveSprintLogPath } from './spawner.mjs';
import { defaultHasTerminalState } from './watchdog.mjs';

const execFileAsync = promisify(execFile);

export const CLOUD_ORDERS_FILENAME = 'cloud-orders.json';
const FORMAT = 1;
const ORDER_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ORDER_SPRINT_ID = /^cloud-[0-9A-HJKMNP-TV-Z]{26}$/;
/** The launch fields an order may set. No field that switches a check off. */
const ORDER_LAUNCH_FIELDS = new Set(['issue', 'members', 'branch', 'base', 'roleMap', 'goal', 'maxCycles', 'budget', 'phases', 'requirementsFile']);
const MAX_REQUIREMENTS_BYTES = 256 * 1024;
const MAX_WAITING = 200;

/** The sprint id of an order: the same one every time. */
export const orderSprintId = (orderId) => `cloud-${orderId}`;

/** What a person does about a file that cannot be used. */
const DAMAGED_HELP = 'Make sure that no sprint whose id begins with "cloud-" runs on this computer, delete the file, and restart the supervisor.';

/** A refusal with a code the fleet server passes on. Nothing was started. */
export class OrderRefusedError extends ApiError {
    constructor(status, code, message, extra = {}) {
        super(status, message);
        this.code = code;
        Object.assign(this, extra);
    }
}

/**
 * Why the requirements file of an order is refused, or null. It must be an
 * ordinary file that git tracks in this repository: an order never makes a
 * sprint read another file of this computer.
 */
export async function requirementsFileProblem(repoRoot, file, exec = execFileAsync) {
    if (typeof file !== 'string' || !file || /[\\:\p{Cc}]/u.test(file) || /^[-/]/.test(file) || file.split('/').some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git')) {
        return 'the requirements file is not a path inside the repository';
    }
    try {
        await exec('git', ['ls-files', '--error-unmatch', '--', `:(literal)${file}`], { cwd: repoRoot, windowsHide: true, timeout: 15_000 });
    } catch {
        return 'the requirements file is not tracked in the repository of the supervisor';
    }
    try {
        const full = path.join(repoRoot, file);
        const stat = await fsp.lstat(full);
        const [root, real] = await Promise.all([fsp.realpath(repoRoot), fsp.realpath(full)]);
        const inside = path.relative(root, real);
        if (!stat.isFile() || inside.startsWith('..') || path.isAbsolute(inside)) return 'the requirements file is not an ordinary file inside the repository';
        if (stat.size > MAX_REQUIREMENTS_BYTES) return 'the requirements file is larger than 256 KB';
    } catch {
        return 'the requirements file cannot be read';
    }
    return null;
}

/** How a sprint ended, from its saved run state, else from the history. Null: nothing says that it ended. */
function endOf(state, events) {
    if (state && typeof state === 'object') {
        const terminal = state.extensions?.terminal ?? {};
        const result = state.result ?? {};
        return {
            status: state.status ?? null,
            verdict: terminal.verdict ?? result.verdict ?? null,
            terminalReason: terminal.terminalReason ?? state.terminalReason ?? result.terminalReason ?? null,
            prUrl: terminal.prUrl ?? result.prUrl ?? null,
            endedAt: state.endedAt ?? null,
        };
    }
    // The event with the reason, not the release that followed it.
    const last = [HISTORY_EVENTS.FORCE_RELEASED, HISTORY_EVENTS.FINISHED, HISTORY_EVENTS.LAUNCH_FAILED].map((kind) => events.filter((e) => e.event === kind).pop()).find(Boolean) ?? events[events.length - 1];
    if (!last) return null;
    const released = last.event === HISTORY_EVENTS.FORCE_RELEASED;
    return { status: released ? 'cancelled' : 'failed', verdict: last.verdict ?? null, terminalReason: released ? 'stopped' : (last.terminalReason ?? last.event), prUrl: null, endedAt: last.at ?? null };
}

/**
 * @param {{
 *   controller: { launch: Function, checkSetup: Function },
 *   ledger: { get: Function, list: Function, claim: Function },
 *   history: { forSprint: Function, latestForIssueRoot: Function },
 *   reconciler: { forceRelease: Function },
 *   backlogMember?: { get: Function },
 *   repoRoot?: string, dataDir?: string,
 *   verifyChild?: typeof verifySprintChild, findChild?: typeof findSprintChild, kill?: typeof killPid,
 *   readTerminalState?: (sprintId: string) => object|null,
 *   logExists?: (sprintId: string) => boolean,
 *   checkRequirementsFile?: (file: string) => Promise<string|null>,
 *   fs?: object, now?: () => string, logger?: object, killWaitMs?: number,
 * }} deps
 */
export function createCloudOrders(deps) {
    const { controller, ledger, history, reconciler } = deps;
    const dataDir = deps.dataDir ?? defaultDataDir();
    const filePath = path.join(dataDir, CLOUD_ORDERS_FILENAME);
    const fs = deps.fs ?? fsp;
    const now = deps.now ?? (() => new Date().toISOString());
    const logger = deps.logger ?? console;
    const verifyChild = deps.verifyChild ?? verifySprintChild;
    const findChild = deps.findChild ?? findSprintChild;
    const kill = deps.kill ?? killPid;
    const readTerminalState = deps.readTerminalState ?? ((sprintId) => defaultHasTerminalState(sprintId));
    const logExists = deps.logExists ?? ((sprintId) => fsSync.existsSync(resolveSprintLogPath(dataDir, sprintId)));
    const checkRequirementsFile = deps.checkRequirementsFile ?? ((file) => requirementsFileProblem(deps.repoRoot ?? process.cwd(), file));
    const killWaitMs = deps.killWaitMs ?? 5000;

    /** The file as it is on disk; replaced only after a write that worked. */
    let store = { version: FORMAT, storeId: null, orders: {}, stoppedRuns: {} };
    /** null: not started yet. A string: why the file cannot be used. */
    let problem = null;
    let ready = false;
    let chain = Promise.resolve();
    /** orderId -> the launch that runs now, in this process. */
    const starting = new Map();
    /**
     * orderId -> { runId, report }: orders refused because another sprint has a
     * member or an item. They may still start, so the message about them waits
     * for gaveUp(). In memory only: after a restart it is not sent.
     */
    const waiting = new Map();

    /** Changes the file; it is on disk, flushed, when this resolves. */
    function change(edit) {
        const run = chain.then(async () => {
            const next = structuredClone(store);
            next.storeId ??= randomUUID();
            edit(next);
            const tmp = `${filePath}.tmp`;
            await fs.mkdir(dataDir, { recursive: true });
            await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600, flush: true });
            await renameWithRetry(fs, tmp, filePath, {});
            store = next;
        });
        chain = run.catch(() => {});
        return run;
    }

    async function start() {
        try {
            const doc = JSON.parse(await fs.readFile(filePath, 'utf-8'));
            const isMap = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
            if (!isMap(doc) || doc.version !== FORMAT || typeof doc.storeId !== 'string' || !isMap(doc.orders) || !isMap(doc.stoppedRuns)
                || !Object.values(doc.orders).every((o) => isMap(o) && typeof o.sprintId === 'string' && typeof o.runId === 'string')) throw new Error('it is damaged, or a newer version wrote it');
            store = doc;
        } catch (err) {
            if (err && err.code === 'ENOENT') problem = null;
            else {
                problem = `${filePath} cannot be used: ${err && err.message ? err.message : err}`;
                // Never replaced: it is what keeps an order from starting twice.
                (logger.error ?? logger.log)?.(`[cloud-orders] ${problem}. No sprint is started or stopped for the cloud until it can be read; sprints started here are not affected. ${DAMAGED_HELP}`);
            }
        }
        // Killed in the middle of a start: its sprint gets its reservation back.
        // Only a start without an outcome is looked at, not every order ever.
        for (const rec of Object.values(store.orders)) {
            // Contained: nothing here may keep the supervisor from starting.
            try {
                if (rec.phase !== 'starting' || ledger.get(rec.sprintId) || history.forSprint(rec.sprintId).length > 0) continue;
                // eslint-disable-next-line no-await-in-loop
                await stateOf(rec.orderId);
            } catch (err) { (logger.error ?? logger.log)?.(`[cloud-orders] '${rec.sprintId}': ${err && err.message ? err.message : err}`); }
        }
        ready = true;
    }

    function usable() {
        if (!ready) throw new OrderRefusedError(503, 'supervisor_starting', 'the supervisor is starting');
        if (problem) throw new OrderRefusedError(503, 'orders_damaged', problem);
    }

    const recordOf = (orderId) => (Object.hasOwn(store.orders, orderId) ? store.orders[orderId] : undefined);
    /**
     * The same, or a stand-in for an order that is not in the file although its
     * sprint left a reservation or a run log here: the file was lost.
     */
    const traceOf = (orderId) => {
        const rec = recordOf(orderId);
        if (rec) return rec;
        const sprintId = orderSprintId(orderId);
        return ledger.get(sprintId) || logExists(sprintId) ? { orderId, runId: null, sprintId, phase: 'started', at: null, claim: null } : undefined;
    };
    const backlogName = () => {
        const st = deps.backlogMember?.get?.();
        return st && st.status === 'ready' && st.member && st.member.name ? st.member.name : null;
    };

    /**
     * What became of an order, never by a guess:
     *   none         not in the file, and no trace of its sprint: nothing was spawned for it
     *   starting     its launch runs now, in this process
     *   not_started  its launch ended before a process was spawned
     *   running | ended (with `end`, null when nothing says how); in the file
     *                `gone` for a sprint that was looked for and left no word
     *   unknown      it cannot be told now
     */
    async function stateOf(orderId) {
        const rec = traceOf(orderId);
        if (starting.has(orderId)) return { phase: 'starting', sprintId: orderSprintId(orderId) };
        if (!rec) return { phase: 'none' };
        const { sprintId } = rec;
        if (rec.phase === 'not_started') return { phase: 'not_started', sprintId };
        const state = readTerminalState(sprintId);
        const events = history.forSprint(sprintId);
        const end = endOf(state, events.filter((e) => e.event !== HISTORY_EVENTS.CHILD_EXITED));
        const entry = ledger.get(sprintId);
        // A failed sprint process stays for its grace; its run is over.
        if (state || rec.phase === 'gone') return { phase: 'ended', sprintId, end };
        const pid = entry?.childPid ?? rec.pid ?? null;
        if (pid != null) {
            const child = await verifyChild(pid, { sprintId });
            if (child.status === 'unverifiable') return { phase: 'unknown', sprintId };
            if (child.status === 'match') {
                if (!entry) await reserveAgain(rec, pid);
                return { phase: 'running', sprintId };
            }
            // It may have written its result between the two looks.
            return { phase: 'ended', sprintId, end: endOf(readTerminalState(sprintId), events) };
        }
        if (events.length > 0) return { phase: 'ended', sprintId, end };
        // This supervisor was killed between the note and the first word of the
        // process. The run log is opened before the spawn.
        if (!logExists(sprintId)) {
            await change((s) => { Object.assign(s.orders[orderId], notStarted(s, rec.runId)); });
            return { phase: 'not_started', sprintId };
        }
        const found = await findChild(sprintId);
        if (!found.ok) return { phase: 'unknown', sprintId };
        if (found.pid == null) {
            if (recordOf(orderId)) await change((s) => { s.orders[orderId].phase = 'gone'; });
            return { phase: 'ended', sprintId, end: endOf(readTerminalState(sprintId), []) };
        }
        if (recordOf(orderId)) await change((s) => { Object.assign(s.orders[orderId], { phase: 'started', pid: found.pid }); });
        await reserveAgain(traceOf(orderId), found.pid);
        return { phase: 'running', sprintId };
    }

    /** A running sprint whose supervisor was killed before it could write the reservation. */
    async function reserveAgain(rec, childPid) {
        if (!rec.claim || ledger.get(rec.sprintId)) return;
        await ledger.claim(rec.sprintId, { ...rec.claim, childPid, logPath: resolveSprintLogPath(dataDir, rec.sprintId) });
        logger.log?.(`[cloud-orders] sprint '${rec.sprintId}' (pid ${childPid}) runs without a reservation; reserved again`);
    }

    /** A start that ended without a process failed, unless a stop of its run was the reason. */
    const notStarted = (s, runId) => ({ phase: 'not_started', ...(Object.hasOwn(s.stoppedRuns, runId) ? {} : { failed: true }) });

    /**
     * Ids of the items whose last start failed, whoever started it. A start
     * without a process leaves no history; its record here says so.
     */
    function failedItems(orderId, issue) {
        return [...new Set(String(issue ?? '').split(',').map((s) => s.trim()).filter(Boolean))].filter((id) => {
            const last = history.latestForIssueRoot(id);
            const since = last ? Date.parse(last.at) : -Infinity;
            if (Object.values(store.orders).some((o) => o.failed === true && o.orderId !== orderId && (o.claim?.issueRoots ?? []).includes(id) && !(Date.parse(o.at) < since))) return true;
            return Boolean(last && isDeterministicTerminalReason(last));
        });
    }

    function readRequest(orderId, body) {
        usable();
        const bad = (field) => new OrderRefusedError(400, 'request_invalid', `the request has no valid ${field}`);
        if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) throw bad('order id');
        if (!body || typeof body.runId !== 'string' || !RUN_ID.test(body.runId)) throw bad('runId');
        const { launch } = body;
        if (!launch || typeof launch !== 'object' || Array.isArray(launch)) throw bad('launch');
        const extra = Object.keys(launch).find((k) => !ORDER_LAUNCH_FIELDS.has(k));
        if (extra !== undefined) throw new OrderRefusedError(400, 'request_invalid', `an order may not set ${extra}`);
        if (body.retryFailed !== undefined && body.retryFailed !== true) throw bad('retryFailed');
        const pinned = backlogName();
        if (typeof body.supervisor !== 'string' || pinned === null || pinned.toLowerCase() !== body.supervisor.toLowerCase()) {
            throw new OrderRefusedError(503, 'supervisor_other', 'the supervisor that runs here is not the one of the project');
        }
        return { runId: body.runId, launch, retryFailed: body.retryFailed === true };
    }

    /** The run was stopped, or another order started it. Null: neither. */
    function overRun(s, orderId, runId) {
        if (Object.hasOwn(s.stoppedRuns, runId)) return new OrderRefusedError(409, 'stopped', 'the run was stopped');
        const other = Object.values(s.orders).some((o) => o.runId === runId && o.orderId !== orderId && o.phase !== 'not_started');
        return other ? new OrderRefusedError(409, 'already_started', 'the run was started by an earlier order') : null;
    }

    /** The reasons that hold without a launch. Null: none. */
    async function refusalBefore(orderId, req) {
        const over = overRun(store, orderId, req.runId);
        if (over) return over;
        const failed = req.retryFailed ? [] : failedItems(orderId, req.launch.issue);
        if (failed.length) return new OrderRefusedError(409, 'last_start_failed', 'the last start of an item failed', { failedItems: failed });
        if (req.launch.requirementsFile !== undefined) {
            const why = await checkRequirementsFile(req.launch.requirementsFile);
            if (why) return new OrderRefusedError(409, 'requirements_file_refused', why);
        }
        return null;
    }

    const launchBody = (req) => ({ ...req.launch, ...(req.retryFailed ? { overrideRelaunchGate: true } : {}) });

    /** Whether a start would go through now. Starts nothing. `storeId` goes into the start. */
    async function check(orderId, body) {
        const req = readRequest(orderId, body);
        if (store.storeId === null) await change(() => {});
        const refusal = await refusalBefore(orderId, req);
        if (refusal) throw refusal;
        const { ok, findings } = await controller.checkSetup(launchBody(req), { order: true });
        return { ok, findings, storeId: store.storeId };
    }

    async function startSprint(orderId, body) {
        const req = readRequest(orderId, body);
        const rec = recordOf(orderId);
        if (rec && rec.runId !== req.runId) throw new OrderRefusedError(409, 'request_invalid', 'the order belongs to another run');
        const running = starting.get(orderId);
        if (running) return running;
        if (rec) return stateOf(orderId);
        if (traceOf(orderId)) throw new OrderRefusedError(409, 'already_started', 'the sprint of the order has a trace here, but no record');
        if (body.storeId !== store.storeId) throw new OrderRefusedError(409, 'orders_unavailable', 'the record of orders is not the one the order was checked with');
        const run = launchOnce(orderId, req).finally(() => starting.delete(orderId));
        starting.set(orderId, run);
        return run;
    }

    async function launchOnce(orderId, req) {
        const refusal = await refusalBefore(orderId, req);
        if (refusal) throw refusal;
        const sprintId = orderSprintId(orderId);
        let pid = null;
        let reportUnreserved = null;
        waiting.delete(orderId);
        const writePid = async () => {
            try {
                await change((s) => { Object.assign(s.orders[orderId], { phase: 'started', pid }); });
            } catch (err) {
                // The ledger has the pid too.
                Object.assign(store.orders[orderId], { phase: 'started', pid });
                (logger.error ?? logger.log)?.(`[cloud-orders] the start of '${sprintId}' could not be written: ${err && err.message ? err.message : err}`);
            }
        };
        try {
            await controller.launch(launchBody(req), {
                order: true,
                sprintId,
                onWaiting: (report) => {
                    waiting.set(orderId, { runId: req.runId, report });
                    if (waiting.size > MAX_WAITING) waiting.delete(waiting.keys().next().value);
                },
                // The last step before the spawn. Not written: not spawned.
                beforeSpawn: async (claim) => {
                    await change((s) => {
                        // Judged on what the file holds now, in one step with the note.
                        const why = overRun(s, orderId, req.runId);
                        if (why) throw why;
                        s.orders[orderId] = { orderId, runId: req.runId, sprintId, phase: 'starting', at: now(), claim };
                    });
                    // A stop that was written while this was: it waits for this launch.
                    if (Object.hasOwn(store.stoppedRuns, req.runId)) throw overRun(store, orderId, req.runId);
                    // A sprint started here while the note was written has the
                    // members: it stays, and the order waits, as if never noted.
                    const holder = holderOf(claim);
                    if (holder) {
                        await change((s) => { delete s.orders[orderId]; });
                        throw new OrderRefusedError(409, 'member_in_use', `sprint '${holder}' took a member or an item first`, { findings: [{ level: 'error', code: 'member_in_use' }] });
                    }
                },
                // Nothing slow between the spawn and the reservation, which has
                // the pid as well: it is written here after that.
                afterSpawn: (spawned) => { pid = spawned.pid; },
                onUnreserved: (report) => { reportUnreserved = report; },
            });
            await writePid();
        } catch (err) {
            try {
                const rec = recordOf(orderId);
                if (!rec) throw err;
                if (pid === null) {
                    await change((s) => { Object.assign(s.orders[orderId], notStarted(s, req.runId)); });
                    throw err;
                }
                await writePid();
                // Spawned, but the launch did not finish: the sprint is what counts.
                (logger.error ?? logger.log)?.(`[cloud-orders] the launch of '${sprintId}' ended with an error after its process was started: ${err && err.message ? err.message : err}`);
                starting.delete(orderId);
                return await stateOf(orderId);
            } finally {
                // With a reservation (stateOf() may have made it again) the
                // watchdog reports how the sprint ends; without one nobody does.
                if (reportUnreserved && !ledger.get(sprintId)) reportUnreserved();
            }
        }
        return { phase: 'running', sprintId };
    }

    /** Another sprint of this supervisor that holds a member or an item of the claim. */
    function holderOf(claim) {
        const lower = (list) => (list ?? []).map((x) => String(x).toLowerCase());
        const members = new Set(lower(claim.members));
        const items = new Set(claim.issueRoots ?? []);
        return ledger.list().find((r) => lower(r.members).some((m) => members.has(m)) || (r.issueRoots ?? []).some((i) => items.has(i)))?.sprintId;
    }

    /**
     * Stops what runs under a run, and remembers the run as stopped, so that a
     * start that comes later is refused. `ended: false`: something may still
     * run; ask again. `orderIds`: the starts of the run that the caller knows,
     * looked for also when the file here has lost them.
     */
    async function stopRun(runId, orderIds = []) {
        usable();
        if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw new OrderRefusedError(400, 'request_invalid', 'the request has no valid run id');
        if (!Array.isArray(orderIds) || orderIds.length > 100 || !orderIds.every((id) => typeof id === 'string' && ORDER_ID.test(id))) throw new OrderRefusedError(400, 'request_invalid', 'the request has no valid order ids');
        if (!Object.hasOwn(store.stoppedRuns, runId)) await change((s) => { s.stoppedRuns[runId] = now(); });
        const mine = () => [...Object.values(store.orders).filter((o) => o.runId === runId), ...orderIds.filter((id) => !recordOf(id)).map(traceOf).filter(Boolean)];
        await Promise.all([...starting.values()].map((p) => p.catch(() => {})));
        const sprints = [];
        // A start the caller knows and this supervisor has no trace of: its data
        // was lost. Only the processes can say whether its sprint still runs.
        for (const id of new Set(orderIds)) {
            if (traceOf(id)) continue;
            const sprintId = orderSprintId(id);
            // eslint-disable-next-line no-await-in-loop
            const found = await findChild(sprintId);
            if (!found.ok) return { ended: false, sprints };
            if (found.pid == null) continue;
            // eslint-disable-next-line no-await-in-loop
            if (!(await gone(found.pid, sprintId))) return { ended: false, sprints };
            sprints.push({ orderId: id, sprintId, stop: null });
        }
        for (const rec of mine()) {
            // eslint-disable-next-line no-await-in-loop -- one sprint after the other, there is one as a rule
            const st = await stateOf(rec.orderId);
            if (st.phase === 'unknown') return { ended: false, sprints };
            if (st.phase === 'not_started') continue;
            let pid = ledger.get(rec.sprintId)?.childPid ?? recordOf(rec.orderId)?.pid ?? null;
            if (pid == null && st.phase === 'running') {
                // eslint-disable-next-line no-await-in-loop
                const found = await findChild(rec.sprintId);
                if (!found.ok) return { ended: false, sprints };
                pid = found.pid;
            }
            let stop = recordOf(rec.orderId)?.stop ?? null;
            if (ledger.get(rec.sprintId)) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    const audit = await reconciler.forceRelease(rec.sprintId, { by: 'cloud-order', reason: 'stopped by an order of the cloud' });
                    // eslint-disable-next-line no-await-in-loop
                    if (audit.stop) {
                        stop = audit.stop;
                        // eslint-disable-next-line no-await-in-loop
                        if (recordOf(rec.orderId)) await change((s) => { s.orders[rec.orderId].stop = stop; });
                    }
                } catch (err) {
                    if (!err || err.code !== 'SPRINT_NOT_FOUND') throw err;
                }
            }
            // The release goes on when the kill failed; `ended` must not.
            // eslint-disable-next-line no-await-in-loop
            if (pid != null && !(await gone(pid, rec.sprintId))) return { ended: false, sprints };
            sprints.push({ orderId: rec.orderId, sprintId: rec.sprintId, stop });
        }
        return { ended: true, sprints, strays: strays() };
    }

    /**
     * The fleet server gave an order up: it will not ask for its start again.
     * Sends the message that waited for this, once; none for a stopped run.
     */
    async function gaveUp(orderId) {
        usable();
        const w = waiting.get(orderId);
        waiting.delete(orderId);
        const reported = Boolean(w) && !recordOf(orderId) && !Object.hasOwn(store.stoppedRuns, w.runId);
        if (reported) w.report();
        return { reported };
    }

    async function gone(pid, sprintId) {
        const deadline = Date.now() + killWaitMs;
        for (let asked = false; ;) {
            // eslint-disable-next-line no-await-in-loop
            const { status } = await verifyChild(pid, { sprintId });
            if (status === 'gone' || status === 'mismatch') return true;
            if (status === 'unverifiable') {
                // Of a sprint that wrote its result the number may be another
                // process now, one that cannot be read: look for the sprint itself.
                if (!readTerminalState(sprintId)) return false;
                // eslint-disable-next-line no-await-in-loop
                const found = await findChild(sprintId);
                return found.ok && found.pid == null;
            }
            if (Date.now() >= deadline) return false;
            // eslint-disable-next-line no-await-in-loop
            if (!asked) { asked = true; await kill(pid, { sprintId }); }
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    }

    /** Sprints with the id of an order that this file does not know: another file started them. */
    const strays = () => ledger.list().map((r) => r.sprintId).filter((id) => ORDER_SPRINT_ID.test(id) && !recordOf(id.slice('cloud-'.length)));

    return {
        filePath,
        start,
        check,
        startSprint,
        stopRun,
        gaveUp,
        async state(orderId) { usable(); return { ...(await stateOf(orderId)), storeId: store.storeId }; },
        /** `damaged`: the file that cannot be used. The rest is still right. */
        overview() {
            if (!problem) usable();
            return { version: 1, ...(problem ? { damaged: filePath } : {}), storeId: store.storeId, supervisor: backlogName(), ...(deps.backlogMember?.get?.()?.noBacklog ? { noBacklog: true } : {}), reserved: ledger.list().map((r) => ({ sprintId: r.sprintId, members: r.members })), strays: strays() };
        },
        /** True for a sprint an order started here (api.mjs: its failed start does not gate a local one). */
        isOrderSprint: (sprintId) => typeof sprintId === 'string' && ORDER_SPRINT_ID.test(sprintId) && recordOf(sprintId.slice('cloud-'.length)) !== undefined,
    };
}

/** The routes for the fleet server of this computer. Local only (auth.mjs ROUTE_POLICY). */
export function registerCloudOrderRoutes(supervisor, orders) {
    const answer = (work) => async (req, res, ctx) => {
        try {
            sendJson(res, 200, await work(req, ctx));
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            sendJson(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.failedItems ? { failedItems: err.failedItems } : {}), ...(err.findings ? { findings: err.findings } : {}) });
        }
    };
    supervisor.route('GET', '/api/cloud-orders', answer(async () => orders.overview()));
    supervisor.route('GET', '/api/cloud-orders/:orderId', answer(async (req, ctx) => orders.state(ctx.params.orderId)));
    supervisor.route('POST', '/api/cloud-orders/:orderId/check', answer(async (req, ctx) => orders.check(ctx.params.orderId, await readJsonBody(req))));
    supervisor.route('POST', '/api/cloud-orders/:orderId/start', answer(async (req, ctx) => orders.startSprint(ctx.params.orderId, await readJsonBody(req))));
    supervisor.route('POST', '/api/cloud-orders/:orderId/gave-up', answer(async (req, ctx) => orders.gaveUp(ctx.params.orderId)));
    supervisor.route('POST', '/api/cloud-runs/:runId/stop', answer(async (req, ctx) => orders.stopRun(ctx.params.runId, (await readJsonBody(req))?.orderIds)));
}
