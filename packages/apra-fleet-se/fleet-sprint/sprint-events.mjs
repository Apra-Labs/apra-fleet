// =============================================================================
// ONE MESSAGE WHEN A SPRINT STALLS, CRASHES OR COULD NOT START.
//
// Decided only when the run has ended, from how it ended (classifyRunEnd).
// At most one message per run, sent over the channels of an explicitly given
// decision_notify (same send, timeout and result checks as the decision
// notifications). No configuration: nothing is sent.
//
// ONE SENDER PER RUN: a sprint started by the supervisor is reported by the
// supervisor only, so its process builds a sender with `supervised` set, which
// never sends. bin/cli.mjs shares one sender with the runner, so a failure
// before the runner is entered and the runner's own end use one record.
//
// HARD CONTRACT, as for decisions: a send problem is one log line and never
// changes the exit code, the result or the thrown error.
//
// SAVED STATE: publishRunEnd() writes the `run-end` namespace, which tells a
// reader how the run ended.
// =============================================================================

import {
    judgeSendResult, withTimeout, DEFAULT_MESSAGE_TARGET, DEFAULT_NOTIFY_TIMEOUT_MS,
} from './decision-notify.mjs';
import { SprintBlockedOnOperatorError } from './errors.mjs';
import { redactCommandSecrets } from './vcs-providers/index.mjs';
import { redactUrlUserinfo } from './vcs-auth.mjs';

/** Run-state namespace saying how the run ended. */
export const RUN_END_NAMESPACE = 'run-end';

export const RUN_END = Object.freeze({
    STALLED: 'stalled',
    COULD_NOT_START: 'could-not-start',
    CRASHED: 'crashed',
    OPERATOR_STOP: 'operator-stop',
    BLOCKED_ON_OPERATOR: 'blocked-on-operator',
    FINISHED: 'finished',
});

const EVENT_TITLES = Object.freeze({
    [RUN_END.STALLED]: 'Sprint stalled',
    [RUN_END.COULD_NOT_START]: 'Sprint could not start',
    [RUN_END.CRASHED]: 'Sprint crashed',
});

/** Exit reasons of a returned FAIL run that mean the sprint stalled. */
const STALL_EXIT_REASONS = new Set(['no-progress', 'set-aside-carry-over']);

/** Most characters of the last error line in a message and in the state. */
export const LAST_ERROR_MAX = 300;
const LAST_ERROR_INPUT_MAX = 4000;

/**
 * Any error text as one line, secrets masked, then capped. Masking comes
 * before the cap, so the cap can never expose part of a secret.
 * @param {unknown} text
 * @returns {string} '' when there is no text
 */
export function lastErrorLine(text) {
    let line = String(text ?? '');
    if (line.length > LAST_ERROR_INPUT_MAX) line = line.slice(0, LAST_ERROR_INPUT_MAX).replace(/\S+$/, '');
    line = redactCommandSecrets(redactUrlUserinfo(line.replace(/\s+/g, ' ').trim()));
    return line.length > LAST_ERROR_MAX ? `${line.slice(0, LAST_ERROR_MAX)} [...]` : line;
}

/** Most warnings kept for the end-of-run message and state. */
export const MAX_RUN_WARNINGS = 10;

/**
 * The run's explicit list of warnings: add() is called where a warning is
 * logged. Each is one line, masked and capped like the last error line; the
 * same text is kept once; those past MAX_RUN_WARNINGS are only counted.
 * @returns {{ add: (text: unknown) => void, list: () => string[], omitted: () => number }}
 */
export function createRunWarnings() {
    const seen = new Set();
    const kept = [];
    return {
        add(text) {
            const line = lastErrorLine(text);
            if (!line || seen.has(line)) return;
            seen.add(line);
            if (kept.length < MAX_RUN_WARNINGS) kept.push(line);
        },
        list: () => [...kept],
        omitted: () => seen.size - kept.length,
    };
}

const errorText = (err) => {
    if (typeof err === 'string') return err;
    return err && typeof err.message === 'string' ? err.message : '';
};

/**
 * How the run ended. `event` is the message to send, or null for none.
 *
 * @param {{ result?: object, err?: unknown, failed?: boolean, stopped?: boolean,
 *   initFailure?: boolean, atGoalCarriedOver?: string[], survivedError?: unknown }} o
 *   `failed`: the run threw (`err` is what it threw, whatever its type).
 * @returns {{ outcome: string, event: string|null, exitReason: string|null,
 *   atGoalCarriedOver: boolean, initFailure: boolean, lastError: string }}
 */
export function classifyRunEnd({ result, err, failed = err !== undefined, stopped = false, initFailure = false, atGoalCarriedOver = [], survivedError } = {}) {
    const exitReason = (result && result.exitReason) || null;
    const carried = Array.isArray(atGoalCarriedOver) && atGoalCarriedOver.length > 0;
    const isInit = failed && (initFailure || Boolean(err && typeof err === 'object' && err.sprintInitFailure === true));
    let outcome = RUN_END.FINISHED;
    let text = '';
    if (stopped || (failed && err && typeof err === 'object' && (err.sprintStopped === true || err.code === 'CANCELLED'))) {
        outcome = RUN_END.OPERATOR_STOP;
    } else if (failed && err instanceof SprintBlockedOnOperatorError) {
        outcome = RUN_END.BLOCKED_ON_OPERATOR;
    } else if (failed) {
        if (err && typeof err === 'object' && err.code === 'SPRINT_STALLED') outcome = RUN_END.STALLED;
        else outcome = isInit ? RUN_END.COULD_NOT_START : RUN_END.CRASHED;
        text = errorText(err) || errorText(survivedError);
    } else if (result && result.verdict === 'FAIL' && STALL_EXIT_REASONS.has(exitReason) && carried) {
        outcome = RUN_END.STALLED;
        const entries = Array.isArray(result.carryOver) ? result.carryOver : [];
        const items = entries.filter((e) => atGoalCarriedOver.includes(e.id)).map((e) => `${e.id} -- ${e.reason}`);
        text = `${exitReason}: ${items.join('; ') || atGoalCarriedOver.join(', ')}`;
    }
    const event = Object.hasOwn(EVENT_TITLES, outcome) ? outcome : null;
    return { outcome, event, exitReason, atGoalCarriedOver: carried, initFailure: isInit, lastError: lastErrorLine(text) };
}

/**
 * The plain-text message of one event. An unknown field says so.
 * @param {{ event: string, sprintId?: string, branch?: string, issueRoots?: string[],
 *   lastError?: string, lastLogLine?: string, logPath?: string, noLog?: string, dashboardUrl?: string,
 *   warnings?: string[], warningsOmitted?: number }} o
 *   `lastLogLine`: given when the log shows no error that ended the process.
 *   `noLog`: what to say without a log path.
 * @returns {{ subject: string, body: string }}
 */
export function formatSprintEventMessage({ event, sprintId, branch, issueRoots, lastError, lastLogLine, logPath, noLog = 'unknown (a directly started sprint has no log file; see its console output)', dashboardUrl, warnings = [], warningsOmitted = 0 }) {
    const known = (v) => (v ? String(v) : 'unknown');
    const subject = `${EVENT_TITLES[event]}: ${known(sprintId)}`;
    const body = [
        `${EVENT_TITLES[event]}.`,
        `Sprint: ${known(sprintId)}`,
        `Branch: ${known(branch)}`,
        `Issues: ${known((issueRoots || []).join(', '))}`,
        `Last error: ${known(lastError)}`,
        ...(lastLogLine ? [`Last log line: ${lastLogLine}`] : []),
        `Log: ${logPath || noLog}`,
        `Dashboard: ${dashboardUrl ? redactUrlUserinfo(dashboardUrl) : 'unknown'}`,
        ...(warnings.length > 0 ? ['Warnings:', ...warnings.map((w) => `- ${w}`)] : []),
        ...(warningsOmitted > 0 ? [`(${warningsOmitted} more warning(s) left out)`] : []),
    ].join('\n');
    return { subject, body };
}

/**
 * The once-per-run sender.
 *
 * @param {{ config?: object, supervised?: boolean, getFleetApi?: () => (object|null), log?: Function }} o
 *   `config`: validateDecisionNotify() result; undefined = not configured.
 *   `getFleetApi` is only called when there is something to send.
 * @returns {{ settle: (event: string|null, facts?: object) => Promise<Array<{ channel: string, ok: boolean }>>, readonly settled: boolean }}
 *   The first settle() decides the run; later calls do nothing. It resolves to
 *   the outcome of each channel tried, empty when nothing was to be sent.
 */
export function createSprintEventSender({ config, supervised = false, getFleetApi = () => null, log = () => {} } = {}) {
    let settled = false;
    const send = async (event, facts) => {
        const fleetApi = getFleetApi();
        const timeoutMs = config.timeoutMs || DEFAULT_NOTIFY_TIMEOUT_MS;
        const { subject, body } = formatSprintEventMessage({ ...facts, event, dashboardUrl: config.dashboardUrl });
        const target = config.messageMember || DEFAULT_MESSAGE_TARGET;
        const channels = [
            ['message', 'sendMessage', () => fleetApi.sendMessage({ member_id: target, content: `${subject}\n\n${body}` })],
            ...(config.email ? [['email', 'sendEmail', () => fleetApi.sendEmail({ ...config.email, subject, body })]] : []),
        ];
        const outcomes = [];
        for (const [channel, method, call] of channels) {
            let reason = null;
            if (!fleetApi || typeof fleetApi[method] !== 'function') reason = 'no fleet client available';
            else {
                try {
                    const verdict = judgeSendResult(await withTimeout(Promise.resolve().then(call), timeoutMs));
                    if (!verdict.ok) reason = verdict.reason;
                } catch (err) {
                    reason = err && err.message ? err.message : String(err);
                }
            }
            log(reason
                ? `NOTIFICATION FAILED (${channel}) for the '${event}' sprint message: ${lastErrorLine(reason)}. The run's result is unchanged.`
                : `Notification sent (${channel}): ${subject}.`);
            outcomes.push({ channel, ok: !reason });
        }
        return outcomes;
    };
    return {
        get settled() { return settled; },
        async settle(event, facts = {}) {
            if (settled) return [];
            settled = true;
            if (!event || !config || supervised) return [];
            try {
                return await send(event, facts);
            } catch (err) {
                try { log(`NOTIFICATION FAILED for the '${event}' sprint message: ${err && err.message}. The run's result is unchanged.`); } catch { /* never throw */ }
                return [];
            }
        },
    };
}

/**
 * Everything done once the run has ended: save how it ended, then send the
 * event message if there is one. Never throws.
 *
 * A survived process-level error published a 'terminal' record saying
 * ABORTED while the run went on; that leftover is emptied here (a typed abort
 * publishes its own record afterwards).
 *
 * `warnings` (createRunWarnings()) go into the record, under fields of their
 * own, and into the message; an empty list adds neither.
 *
 * @param {{ end: ReturnType<typeof classifyRunEnd>, survivedError?: unknown,
 *   sender: ReturnType<typeof createSprintEventSender>, facts?: object,
 *   warnings?: ReturnType<typeof createRunWarnings>,
 *   publishState?: Function, log?: Function, now?: () => Date }} o
 */
export async function reportRunEnd({ end, survivedError, sender, facts = {}, warnings, publishState, log = () => {}, now = () => new Date() }) {
    const list = warnings ? warnings.list() : [];
    const omitted = warnings ? warnings.omitted() : 0;
    try {
        if (typeof publishState === 'function') {
            if (survivedError) publishState('terminal', {});
            const { event, ...record } = end;
            publishState(RUN_END_NAMESPACE, {
                ...record,
                lastError: record.lastError || null,
                endedAt: now().toISOString(),
                ...(list.length > 0 ? { sprintWarnings: list, sprintWarningsOmitted: omitted } : {}),
            });
        }
    } catch (err) {
        log(`[run-end] could not save how the run ended (continuing): ${err && err.message ? err.message : err}`);
    }
    await sender.settle(end.event, { ...facts, lastError: end.lastError, warnings: list, warningsOmitted: omitted });
}
