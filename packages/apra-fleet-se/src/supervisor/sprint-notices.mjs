// =============================================================================
// fleet-sprint supervisor -- one message when a sprint it started stalls,
// crashes or cannot start.
//
// The supervisor reports every sprint it launched: it also sees a process that
// was killed, and it knows the log path. The sprint process was told so
// (--supervised) and sends nothing itself. Text, channels, timeout and result
// checks are those of fleet-sprint/sprint-events.mjs.
//
// ONCE PER SPRINT, in this order:
//   1. claimEnd() writes a durable record (temp file, then rename), `claimed`;
//   2. the caller releases the reservation;
//   3. the caller calls send(), which nobody waits for;
//   4. the record becomes `sent` or `failed`.
// A crash before 1 leaves the reservation, so the next start reports the
// sprint. A crash after 1 never sends again: at most one message, possibly
// none; a record still `claimed` at start-up is one loud log line. A record
// that cannot be written sends nothing. A failed send is not retried.
//
// An operator's force-release takes the same record (`operator-stop`) before
// it kills, so no pass that meets the dead process reports it.
//
// Nothing here throws into, or delays, start-up, classification, the release
// or the answer of a launch.
// =============================================================================

import fsp from 'node:fs/promises';
import path from 'node:path';
import { validateDecisionNotify } from '../../fleet-sprint/decision-notify.mjs';
import {
    createSprintEventSender, lastErrorLine, MAX_RUN_WARNINGS, RUN_END, RUN_END_NAMESPACE,
} from '../../fleet-sprint/sprint-events.mjs';
import { redactCommandSecrets } from '../../fleet-sprint/vcs-providers/index.mjs';
import { redactUrlUserinfo } from '../../fleet-sprint/vcs-auth.mjs';
import { defaultDataDir } from './ledger.mjs';
import { withTimestamps } from './log-timestamp.mjs';
import { renameWithRetry } from './rename-with-retry.mjs';
import { hasStartFailureNote } from './start-failure-note.mjs';

export const NOTICES_FILENAME = 'sprint-notices.json';
export const NOTIFY_ENV = 'FLEET_SPRINT_DECISION_NOTIFY';
/** Records kept; the oldest finished ones of released sprints go first. */
export const MAX_NOTICE_RECORDS = 200;
/** An identical refusal of a launch is told again only after this time. */
export const REFUSAL_REPEAT_MS = 60 * 60 * 1000;
/** Refusals remembered for that, in memory only; the oldest go first. */
export const MAX_REFUSALS = 200;
/** How much of the end of a sprint log is read for its last error or last line. */
export const LOG_TAIL_BYTES = 16 * 1024;
/** How long stop() waits for messages still being sent. */
export const NOTICES_STOP_WAIT_MS = 3000;
/** A child that exits within this time of its reservation never really started. */
export const DEFAULT_LAUNCH_FAILED_WINDOW_MS = 60_000;

const VERSION = 1;
const EVENTS = new Set([RUN_END.STALLED, RUN_END.COULD_NOT_START, RUN_END.CRASHED]);

/**
 * Whether the child exited within the launch window. Only with a recorded exit
 * time: after a restart nobody saw the exit. A run time of 0 is no evidence.
 * @param {{ exitedAt?: string|null, reservedAt?: string|null }} entry
 * @param {number} [windowMs]
 * @returns {boolean}
 */
export function isLaunchFailed(entry, windowMs = DEFAULT_LAUNCH_FAILED_WINDOW_MS) {
    if (!entry.exitedAt || !entry.reservedAt) return false;
    const runTimeMs = new Date(entry.exitedAt).getTime() - new Date(entry.reservedAt).getTime();
    return Number.isFinite(runTimeMs) && runTimeMs > 0 && runTimeMs < windowMs;
}

/**
 * How a sprint whose process is gone ended: the event to report, or null. The
 * saved `run-end` record decides. The `terminal` record is never read: an
 * error the run survived may have left it. Without a saved state,
 * `neverStarted` is the word the process itself left (start-failure-note.mjs).
 *
 * @param {object} entry the reservation
 * @param {unknown} state the saved terminal state, falsy when there is none
 * @param {{ windowMs?: number, neverStarted?: boolean }} [opts]
 * @returns {{ event: string|null, lastError: string, warnings: string[], warningsOmitted: number }}
 */
export function classifySprintEnd(entry, state, { windowMs, neverStarted = false } = {}) {
    const end = (event, lastError = '', runEnd = {}) => ({
        event,
        lastError: lastErrorLine(lastError),
        warnings: (Array.isArray(runEnd.sprintWarnings) ? runEnd.sprintWarnings : []).slice(0, MAX_RUN_WARNINGS).map(lastErrorLine).filter(Boolean),
        warningsOmitted: Number.isInteger(runEnd.sprintWarningsOmitted) ? runEnd.sprintWarningsOmitted : 0,
    });
    if (!state) {
        if (entry.stoppedBy) return end(null);
        return end(neverStarted || isLaunchFailed(entry, windowMs) ? RUN_END.COULD_NOT_START : RUN_END.CRASHED);
    }
    if (typeof state !== 'object') return end(null);
    const runEnd = state.extensions && state.extensions[RUN_END_NAMESPACE];
    if (runEnd && typeof runEnd === 'object' && runEnd.outcome) {
        return end(EVENTS.has(runEnd.outcome) ? runEnd.outcome : null, runEnd.lastError ?? '', runEnd);
    }
    // No record of the end: the process was signalled, or failed outside the
    // run. Ctrl-C is an operator's stop; SIGTERM is a killed process.
    if (entry.stoppedBy) return end(null);
    if (state.terminalReason === 'SIGTERM') return end(RUN_END.CRASHED, 'the process was ended by SIGTERM');
    if (state.status === 'failed' && !state.result && state.terminalReason !== 'SIGINT') {
        return end(RUN_END.CRASHED, state.terminalReason ?? '');
    }
    return end(null);
}

const ERROR_LINE = /error|\bfatal\b|exception|\bfail(ed|ure)?\b/i;
const logLines = (text) => String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/)
    .map((l) => l.trimEnd()).filter((l) => /[A-Za-z0-9]/.test(l) && !/^\s*at\s/.test(l));

/** The last line of a log, without stack frames. '' when there is none. */
export function lastLogLine(text) {
    return (logLines(text).findLast((l) => !/^Node\.js v\d/.test(l)) ?? '').trim();
}

/**
 * The error that ended the process, from its log; '' when the log shows none.
 * An error line alone proves nothing: a run logs many it survives, and a
 * killed process leaves only those. So one counts only when
 * - the process said itself that it failed (`failedItself`), or
 * - Node.js ended the log with its report of an uncaught exception, or
 * - it is the end of the log (before its indented details), and the process
 *   exited with an error code of its own (`exitedWithError`) or ran out of memory.
 * @param {string} text
 * @param {{ failedItself?: boolean, exitedWithError?: boolean }} [opts]
 * @returns {string}
 */
export function lastErrorFromLog(text, { failedItself = false, exitedWithError = false } = {}) {
    const lines = logLines(text);
    if (failedItself || /^Node\.js v\d/.test(lines.at(-1) ?? '')) return (lines.findLast((l) => ERROR_LINE.test(l)) ?? '').trim();
    const end = lines.findLast((l) => !/^\s/.test(l) && !/^-+ .* -+$/.test(l)) ?? '';
    return end.startsWith('FATAL ERROR: ') || (exitedWithError && ERROR_LINE.test(end)) ? end : '';
}

/** The end of a file, whole lines only: half a line could hold half a secret, which no mask knows. */
async function readLogTail(filePath, maxBytes = LOG_TAIL_BYTES) {
    const handle = await fsp.open(filePath, 'r');
    try {
        const { size } = await handle.stat();
        const from = Math.max(0, size - maxBytes);
        const buffer = Buffer.alloc(size - from);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, from);
        const text = buffer.toString('utf-8', 0, bytesRead);
        if (from === 0) return text;
        const newline = text.indexOf('\n');
        return newline < 0 ? '' : text.slice(newline + 1);
    } finally {
        await handle.close();
    }
}

/**
 * A notification setting in the form kept on a reservation: the validated JSON
 * object as given, with any secret in the dashboard link masked.
 * @param {unknown} raw a JSON string or an object
 * @returns {object|null} null when nothing is configured; throws on an invalid value
 */
export function storableNotifyConfig(raw) {
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (!validateDecisionNotify(value)) return null;
    const config = structuredClone(typeof value === 'string' ? JSON.parse(value) : value);
    if (config.dashboard_url !== undefined) {
        config.dashboard_url = redactCommandSecrets(redactUrlUserinfo(config.dashboard_url));
        try { validateDecisionNotify(config); } catch { delete config.dashboard_url; }
    }
    return config;
}

/**
 * @param {{
 *   dataDir?: string, filePath?: string,
 *   createFleetApi: () => { sendMessage: Function, sendEmail: Function, close?: () => Promise<void> },
 *   isHeld?: (sprintId: string) => boolean,
 *   serviceUrl?: string, env?: NodeJS.ProcessEnv, runStateEnv?: NodeJS.ProcessEnv, maxRecords?: number,
 *   stopWaitMs?: number, now?: () => string, fs?: object, renameRetry?: object,
 *   logger?: { log?: Function, error?: Function },
 * }} deps
 *   `createFleetApi`: a connection for the messages of one event, opened on
 *   first use. `isHeld`: whether the ledger still holds a reservation.
 *   `serviceUrl`: for the dashboard link when the setting has none.
 *   `runStateEnv`: names the data directory of the run states (default: `env`).
 */
export function createSprintNotices(deps = {}) {
    const filePath = deps.filePath ?? path.join(deps.dataDir ?? defaultDataDir(), NOTICES_FILENAME);
    const fs = deps.fs ?? fsp;
    const env = deps.env ?? process.env;
    const now = deps.now ?? (() => new Date().toISOString());
    const isHeld = deps.isHeld ?? (() => false);
    const maxRecords = deps.maxRecords ?? MAX_NOTICE_RECORDS;
    const logger = withTimestamps(deps.logger ?? console);
    const log = (m) => logger.log?.(`[sprint-notices] ${m}`);
    const loud = (m) => (logger.error ?? logger.log)?.(`[sprint-notices] ${m}`);
    const why = (err) => lastErrorLine(err && err.message ? err.message : err);

    /** @type {Map<string, { event: string|null, state: string, at: string }>} */
    let records = new Map();
    let unusable = null;
    const claiming = new Map();
    // Sprints whose record could not be written: nothing is sent for them.
    const unrecorded = new Set();
    const sending = new Set();
    /** Refused launches that were told: key -> { scope, at }. */
    const refusals = new Map();

    const issuesOf = (body) => {
        const issue = body.issue ?? body.target_issue;
        return typeof issue === 'string' ? issue.split(',').map((s) => s.trim()).filter(Boolean) : [];
    };
    const scopeOf = (body) => JSON.stringify([[...new Set(issuesOf(body))].sort(), typeof body.branch === 'string' ? body.branch.trim() : '']);

    /** Whether this refusal (same issues, branch and reason) was told within the last hour; if not, it counts as told now. */
    function toldBefore(body, reason) {
        const scope = scopeOf(body);
        const key = JSON.stringify([scope, reason]);
        const at = Date.parse(now());
        const since = at - refusals.get(key)?.at;
        if (since >= 0 && since < REFUSAL_REPEAT_MS) return true;
        refusals.delete(key);
        refusals.set(key, { scope, at });
        if (refusals.size > MAX_REFUSALS) refusals.delete(refusals.keys().next().value);
        return false;
    }

    function prune(draft, keep) {
        for (const [id, rec] of draft) {
            if (draft.size <= maxRecords) return;
            if (id !== keep && rec.state !== 'claimed' && !isHeld(id)) draft.delete(id);
        }
    }

    let chain = Promise.resolve();
    /** Apply `mutate` to the records: on disk first, then in memory. */
    function change(mutate, keep) {
        const run = chain.then(async () => {
            if (unusable) throw new Error(unusable);
            const draft = new Map(records);
            mutate(draft);
            prune(draft, keep);
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(`${filePath}.tmp`, `${JSON.stringify({ version: VERSION, records: Object.fromEntries(draft) }, null, 2)}\n`, 'utf-8');
            await renameWithRetry(fs, `${filePath}.tmp`, filePath, deps.renameRetry);
            records = draft;
        });
        chain = run.catch(() => {});
        return run;
    }

    async function load() {
        let raw;
        try {
            raw = await fs.readFile(filePath, 'utf-8');
        } catch (err) {
            if (err && err.code === 'ENOENT') return;
            unusable = `the record file ${filePath} cannot be read: ${why(err)}`;
            loud(`WARNING: ${unusable}. No stalled, crashed or could-not-start message is sent until it can be read and the supervisor is restarted.`);
            return;
        }
        try {
            const doc = JSON.parse(raw);
            if (doc.version !== VERSION || !doc.records || typeof doc.records !== 'object') throw new Error('unexpected shape or version');
            records = new Map(Object.entries(doc.records).filter(([, r]) => r && typeof r === 'object'));
        } catch (err) {
            const aside = `${filePath}.damaged-${Date.parse(now()) || 0}`;
            try {
                await fs.rename(filePath, aside);
                loud(`WARNING: the record file ${filePath} is damaged (${why(err)}); moved to ${aside} and started a new one.`);
            } catch (moveErr) {
                unusable = `the record file ${filePath} is damaged and could not be moved away: ${why(moveErr)}`;
                loud(`WARNING: ${unusable}. No stalled, crashed or could-not-start message is sent until it is moved away and the supervisor is restarted.`);
            }
            return;
        }
        const open = [...records].filter(([, r]) => r.state === 'claimed');
        if (open.length === 0) return;
        for (const [id, r] of open) {
            loud(`WARNING: the '${r.event}' message of sprint '${id}' may not have been sent: the supervisor ended while sending it. It is not sent again; check the sprint.`);
        }
        await change((draft) => { for (const [id, r] of open) draft.set(id, { ...r, state: 'failed' }); })
            .catch((err) => loud(`the records of unsent messages could not be updated: ${why(err)}`));
    }
    let loading = null;
    const start = () => (loading ??= load());

    /** Take the one record of a sprint. True for exactly one caller; the others wait until it is on disk. */
    async function take(sprintId, event, state) {
        await start();
        if (records.has(sprintId) || unrecorded.has(sprintId)) return false;
        const other = claiming.get(sprintId);
        if (other) { await other; return false; }
        const run = change((draft) => { draft.set(sprintId, { event, state, at: now() }); }, sprintId).then(() => true, (err) => {
            unrecorded.add(sprintId);
            loud(`WARNING: the record for sprint '${sprintId}' could not be written, so no message is sent for it${event ? ` (it ended '${event}')` : ''}: ${why(err)}`);
            return false;
        });
        claiming.set(sprintId, run);
        try { return await run; } finally { claiming.delete(sprintId); }
    }

    /** The setting of a sprint this supervisor has to report, or null. */
    function configOf(entry) {
        // Without the mark the child was started by an older supervisor and
        // may report itself.
        if (!entry || entry.supervised !== true || !entry.decisionNotify) return null;
        return validateDecisionNotify(entry.decisionNotify) ?? null;
    }

    /** Send one event. Never rejects. True when every channel took it. */
    async function deliver(config, event, facts) {
        let api = null;
        try {
            api = deps.createFleetApi();
            const sender = createSprintEventSender({
                config: { ...config, dashboardUrl: config.dashboardUrl ?? facts.dashboardUrl },
                getFleetApi: () => api,
                log: (m) => (m.startsWith('NOTIFICATION FAILED') ? loud(m) : log(m)),
            });
            const outcomes = await sender.settle(event, facts);
            return outcomes.length > 0 && outcomes.every((o) => o.ok);
        } catch (err) {
            loud(`NOTIFICATION FAILED for the '${event}' message of sprint '${facts.sprintId}': ${why(err)}`);
            return false;
        } finally {
            // Not waited for: a server that hangs may hang here too.
            if (api && typeof api.close === 'function') Promise.resolve().then(() => api.close()).catch(() => {});
        }
    }

    const track = (promise) => {
        sending.add(promise);
        promise.finally(() => sending.delete(promise));
    };

    async function sendEnd(entry, config, end, exitDetail) {
        let lastError = end.lastError;
        let lastLine = '';
        if (!lastError) {
            const exitedWithError = Number.isInteger(entry.exitCode) && entry.exitCode !== 0 && !entry.signal;
            try {
                const text = entry.logPath ? await readLogTail(entry.logPath) : '';
                lastError = lastErrorLine(lastErrorFromLog(text, { failedItself: end.neverStarted, exitedWithError }));
                if (!lastError) lastLine = lastErrorLine(lastLogLine(text));
            } catch { /* no readable log */ }
            if (!lastError && exitedWithError) lastError = lastErrorLine(exitDetail);
            // The process itself said that it failed, only not why: that stays unknown.
            if (!lastError && !end.saved && !end.neverStarted) lastError = lastErrorLine(`none, the process ended without an error${exitDetail ? ` (${exitDetail})` : ''}`);
        }
        const ok = await deliver(config, end.event, {
            sprintId: entry.sprintId,
            branch: entry.branch,
            issueRoots: entry.issueRoots,
            lastError,
            lastLogLine: lastLine,
            logPath: entry.logPath,
            noLog: 'unknown',
            dashboardUrl: deps.serviceUrl ? `${deps.serviceUrl}/sprints/${encodeURIComponent(entry.sprintId)}/live` : undefined,
            warnings: end.warnings,
            warningsOmitted: end.warningsOmitted,
        });
        await finish(entry.sprintId, ok);
    }

    /** Send under a record of its own, unless that record exists. Never rejects. */
    async function sendOnce(key, event, send) {
        if (await take(key, event, 'claimed')) await finish(key, await send());
    }

    /** Record whether a claimed message went out. Never rejects. */
    async function finish(key, ok) {
        await change((draft) => {
            const rec = draft.get(key);
            if (rec) draft.set(key, { ...rec, state: ok ? 'sent' : 'failed' });
        }, key).catch((err) => loud(`the record for sprint '${key}' could not be updated: ${why(err)}`));
    }

    return {
        name: 'sprint-notices',
        filePath,
        /** Load the records. Before the first watchdog pass. Never rejects. */
        start,

        /** Wait, for a bounded time, for messages still being sent. */
        async stop() {
            let timer;
            const limit = new Promise((resolve) => { timer = setTimeout(resolve, deps.stopWaitMs ?? NOTICES_STOP_WAIT_MS); });
            await Promise.race([Promise.allSettled([...sending]).then(() => chain), limit]);
            clearTimeout(timer);
        },

        /** The setting for a new launch: the request's, else the environment's. Null when none (or an unusable one). */
        launchConfig(requested) {
            const given = requested !== undefined && requested !== null && requested !== '';
            try {
                return storableNotifyConfig(given ? requested : env[NOTIFY_ENV]);
            } catch (err) {
                if (!given) loud(`WARNING: ${NOTIFY_ENV} is not usable, so no stalled, crashed or could-not-start message is sent: ${why(err)}`);
                return null;
            }
        },

        /**
         * A sprint whose process is gone, BEFORE its reservation is released.
         * Resolves to `{ send }` for the one caller that has to report it, else
         * to null. Never rejects. Call send() after the release, also when the
         * release failed; it returns at once.
         * @param {object} entry the reservation, with its sprintId
         * @param {unknown} state the saved terminal state, falsy when there is none
         * @param {{ windowMs?: number, detail?: string }} [opts]
         */
        async claimEnd(entry, state, { windowMs, detail = '' } = {}) {
            try {
                const config = configOf(entry);
                if (!config) return null;
                const neverStarted = !state && hasStartFailureNote(entry.sprintId, deps.runStateEnv ?? env);
                const end = classifySprintEnd(entry, state, { windowMs, neverStarted });
                if (!end.event || !(await take(entry.sprintId, end.event, 'claimed'))) return null;
                return { send: () => track(sendEnd(entry, config, { ...end, neverStarted, saved: Boolean(state) }, detail)) };
            } catch (err) {
                loud(`WARNING: the end of sprint '${entry && entry.sprintId}' could not be reported: ${why(err)}`);
                return null;
            }
        },

        /** An operator ends this sprint: nothing is sent for it any more. Before its process is killed. Never rejects. */
        async operatorStop(entry) {
            try {
                if (configOf(entry)) await take(entry.sprintId, null, 'operator-stop');
            } catch (err) {
                loud(`WARNING: the stop of sprint '${entry && entry.sprintId}' could not be recorded: ${why(err)}`);
            }
        },

        /**
         * A requested launch that was refused, whose process could not be
         * started, or (`startedPid`) whose process runs without a reservation,
         * so that nothing else would ever report it. Returns at once and never
         * throws. `request` is the raw body.
         * One message per call, without a record, but an identical refusal
         * only once per REFUSAL_REPEAT_MS (launchSucceeded() ends that); with `orderSprintId` (a cloud
         * order, which may be asked again with the same sprint id) one per id.
         * That record has a key of its own: the order may still start later,
         * and the end of its sprint is then reported as any other. An order
         * with a `startedPid` takes the record of the sprint itself: if it is
         * reserved again later, its end is not a second message.
         *
         * For a cloud order the callers (launch() in api.mjs, cloud-orders.mjs)
         * decide when to call this:
         * - a refusal by its last check before the start is told like any other;
         * - refused only because another sprint has a member or an item:
         *   nothing while it may still start, one message when it is given up
         *   (POST /api/cloud-orders/:orderId/gave-up, from the fleet server of
         *   this computer; not after a supervisor restart in between);
         * - a started process that gets its reservation after all: nothing, the
         *   end of its sprint is reported like that of any other.
         */
        launchFailed({ request, sprintId, orderSprintId, error, logPath, startedPid } = {}) {
            try {
                const body = request && typeof request === 'object' ? request : {};
                const config = validateDecisionNotify(this.launchConfig(body.decisionNotify));
                if (!config) return;
                if (!sprintId && !orderSprintId && toldBefore(body, why(error))) return;
                const issues = lastErrorLine(issuesOf(body).join(', '));
                const facts = {
                    sprintId: sprintId ?? orderSprintId ?? 'none yet (the launch was refused)',
                    branch: typeof body.branch === 'string' ? lastErrorLine(body.branch) : undefined,
                    issueRoots: issues ? [issues] : [],
                    lastError: startedPid === undefined ? why(error)
                        : lastErrorLine(`the sprint process (pid ${startedPid}) was started and may still run, but this supervisor has no reservation for it: ${why(error)}`),
                    logPath,
                    noLog: 'none (no sprint process was started)',
                    dashboardUrl: deps.serviceUrl,
                };
                const send = () => deliver(config, RUN_END.COULD_NOT_START, facts);
                track(orderSprintId ? sendOnce(startedPid === undefined ? `${orderSprintId}#launch` : orderSprintId, RUN_END.COULD_NOT_START, send) : send());
            } catch (err) {
                loud(`WARNING: a failed launch could not be reported: ${why(err)}`);
            }
        },

        /** A launch went through: a later refusal for its issues and branch is news again. Never throws. */
        launchSucceeded({ request } = {}) {
            if (refusals.size === 0 || !request || typeof request !== 'object') return;
            const scope = scopeOf(request);
            for (const [key, r] of refusals) if (r.scope === scope) refusals.delete(key);
        },
    };
}
