// The cooperative half of the dashboard's Stop and Restart: ask the sprint
// process to stop, as POST /api/sprints/:id/stop does, and wait until it is
// gone. It ends its own prompts and releases its members on the way out.
// reconcile.mjs kills the process when this does not work out.

import { SPRINT_STOP_NAMESPACE, STOP_CHILD_EXIT_MS } from '../../fleet-sprint/sprint-stop.mjs';

/** What a stopped sprint reported about its prompts, from its run state; null when it has none. */
export function stopResultFromState(state) {
    const result = state && typeof state === 'object' ? state.extensions?.[SPRINT_STOP_NAMESPACE] : null;
    return result && Array.isArray(result.notEnded) ? result : null;
}

/**
 * @param {{
 *   resolvePort: (sprintId: string) => number|undefined,
 *   proxyStop: (port: number) => Promise<{ statusCode: number }>,
 *   readTerminalState: (entry: object) => object|null,
 *   isPidAlive: (pid: number) => boolean,
 *   exitTimeoutMs?: number, pollMs?: number,
 * }} deps
 * @returns {(entry: object) => Promise<{ exited: boolean, result: object|null }>}
 */
export function createChildStopper({ resolvePort, proxyStop, readTerminalState, isPidAlive, exitTimeoutMs = STOP_CHILD_EXIT_MS, pollMs = 200 }) {
    return async function stopChild(entry) {
        const notStopped = { exited: false, result: null };
        const before = readTerminalState(entry);
        // Ended by itself (it lingers for its failure grace): nothing to stop.
        if (before && !stopResultFromState(before)) return notStopped;
        // With a stop result it is already on its way out: only wait.
        if (!before) {
            const port = resolvePort(entry.sprintId);
            if (!Number.isInteger(port)) return notStopped;
            const answer = await proxyStop(port);
            if (!answer || answer.statusCode !== 200) return notStopped;
        }
        const deadline = Date.now() + exitTimeoutMs;
        while (isPidAlive(entry.childPid)) {
            // It failed by itself just before the stop arrived: it lingers.
            const state = readTerminalState(entry);
            if (state && state.status !== 'success' && !stopResultFromState(state)) return notStopped;
            if (Date.now() >= deadline) return notStopped;
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
        return { exited: true, result: stopResultFromState(readTerminalState(entry)) };
    };
}
