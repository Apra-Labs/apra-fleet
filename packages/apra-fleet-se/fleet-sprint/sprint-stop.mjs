// Ending a stopped sprint's running prompts, before its members are released.
// Used by the sprint process itself (runner.js main(), wired by bin/cli.mjs)
// and by the supervisor for a sprint process it had to kill (fleet-members.mjs).

import { ApraFleet } from '@apralabs/apra-fleet-client';
import { resultText } from './mcp-result.mjs';

/** Run-state namespace the result is published under. */
export const SPRINT_STOP_NAMESPACE = 'sprint-stop';

// The limits of a stopped sprint's exit, in order. STOP_CHILD_EXIT_MS (how long
// the supervisor waits for the process) must stay above their sum plus the
// close of the connection (up to 10 s).
/** Ending the prompts, all members in parallel. Above the server's own 15 s. */
export const STOP_PROMPTS_MS = 20_000;
/** Running deploy.md's Teardown for a deploy whose teardown had not run yet (fleet-sprint/teardown.mjs), after the prompts ended. */
export const STOP_TEARDOWN_MS = 30_000;
/** Calls still open at the fleet server (a git or bd command) may finish this long, then they are cancelled. */
export const STOP_OPEN_CALLS_MS = 10_000;
/** Releasing the member reservations. */
export const STOP_RELEASE_MS = 10_000;
export const STOP_CHILD_EXIT_MS = 90_000;

const ENDED_OUTCOMES = new Set(['stopped', 'not_running', 'member_not_found']);

/** Every member a sprint can have a prompt on: its members plus those named only in the role map. */
export function sprintPromptMembers(members, roleMap) {
    return [...new Set([...(members ?? []), ...Object.values(roleMap ?? {}).flat()])]
        .filter((m) => typeof m === 'string' && m.length > 0);
}

/**
 * End the prompts that belong to `sprintId` on `members`, in parallel. Prompts
 * of anyone else are left alone: the fleet server compares the sprint id. A
 * server whose stop_prompt has no sprint_id would stop any prompt, so it is not
 * called there. Never throws.
 *
 * @param {{
 *   client: { callTool: Function, listTools: Function }, members: string[],
 *   sprintId: string, timeoutMs?: number, now?: () => string,
 * }} opts
 * @returns {Promise<{ endedAt: string, members: Array<{ member: string, outcome: string, detail: string|null }>, notEnded: string[] }>}
 *   `notEnded`: members whose prompt could not be shown to have ended. Their
 *   outcome keeps two cases apart: 'not_confirmed' (the fleet server found a
 *   prompt of this sprint and could not end it) and 'unknown' (the server could
 *   not tell, so perhaps none was running).
 */
export async function endSprintPrompts({ client, members, sprintId, timeoutMs = STOP_PROMPTS_MS, now = () => new Date().toISOString() }) {
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(1, deadline - Date.now());
    const unknown = (detail) => ({ outcome: 'unknown', detail });

    let blocked = null;
    try {
        const { tools } = await client.listTools({ timeoutMs: left() });
        const tool = (tools ?? []).find((t) => t.name === 'stop_prompt');
        if (!tool?.inputSchema?.properties?.sprint_id) {
            blocked = 'the running fleet server is too old to end only this sprint\'s prompts, so none was ended';
        }
    } catch (err) {
        blocked = `the fleet server could not be asked: ${err && err.message ? err.message : err}`;
    }

    const fleetApi = new ApraFleet(client);
    const results = await Promise.all(members.map(async (member) => {
        if (blocked) return { member, ...unknown(blocked) };
        try {
            const res = await fleetApi.stopPrompt({ member_name: member, sprint_id: sprintId, timeoutMs: left() });
            const sc = res && res.structuredContent;
            if (!sc || typeof sc.outcome !== 'string') return { member, ...unknown(resultText(res) || 'the fleet server gave no outcome') };
            return { member, outcome: sc.outcome, detail: sc.detail ?? null };
        } catch (err) {
            return { member, ...unknown(err && err.message ? err.message : String(err)) };
        }
    }));
    return {
        endedAt: now(),
        members: results,
        notEnded: results.filter((r) => !ENDED_OUTCOMES.has(r.outcome)).map((r) => r.member),
    };
}

/** The loud line for the members whose prompt may still be running; null when there is none. */
export function notEndedWarning(result) {
    if (!result || !Array.isArray(result.notEnded) || result.notEnded.length === 0) return null;
    const why = result.members
        .filter((m) => result.notEnded.includes(m.member))
        .map((m) => `${m.member} (${m.detail ?? m.outcome})`).join('; ');
    return `WARNING: the prompt could NOT be shown to have ended on ${result.notEnded.length} member(s), which may still be working: ${why}`;
}

/**
 * Runner side: when the run was stopped, end its prompts, publish and log the
 * result and mark its error, if any (a stop during a best-effort phase can end
 * without one), so that the CLI exits without the failure grace. Any other run
 * is not touched.
 */
export async function settleStoppedRun({ err, stopSignal, endPrompts, publishState, log = () => {} }) {
    if (!stopSignal || !stopSignal.aborted) return null;
    let result = null;
    if (typeof endPrompts === 'function') {
        result = await endPrompts();
        if (typeof publishState === 'function') publishState(SPRINT_STOP_NAMESPACE, result);
        log(`[sprint-stop] ${notEndedWarning(result) ?? 'no prompt of this sprint is running any more.'}`);
    }
    if (err && typeof err === 'object') {
        try { err.sprintStopped = true; } catch { /* unmarkable: keeps the grace window */ }
    }
    // The endPrompts() result (null without one): the end-of-sprint teardown
    // keeps the instance record of a member whose prompt may still be running.
    return result;
}
