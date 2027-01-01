// The one word a supervised sprint process leaves when its command-line checks
// fail: it never started. The supervisor cannot tell that from the time it ran,
// as the checks may take minutes. It goes into the run's own file in running/,
// where no result is looked for, so how the supervisor lists the sprint and
// whether it may be launched again do not change. fleet-sprint/sprint-events.mjs
// has the record a run saves once it has begun.

import fs from 'node:fs';
import { writeJsonFileAtomic } from '@apralabs/apra-fleet-workflow/viewer/debounced-writer';
import { getRunningRunStatePath } from '@apralabs/apra-fleet-workflow/viewer/run-state-paths';
import { RUN_END, RUN_END_NAMESPACE } from '../../fleet-sprint/sprint-events.mjs';

const readRunning = (runId, env) => {
    try {
        const doc = JSON.parse(fs.readFileSync(getRunningRunStatePath(runId, env), 'utf-8'));
        return doc && typeof doc === 'object' ? doc : null;
    } catch { return null; }
};

/** Written by the sprint process as it exits, so synchronous. Never throws. */
export function noteStartFailure(runId, env = process.env) {
    try {
        const doc = readRunning(runId, env) ?? { runId };
        writeJsonFileAtomic(getRunningRunStatePath(runId, env), {
            ...doc, status: 'failed', terminalReason: 'the sprint could not start',
            extensions: { ...doc.extensions, [RUN_END_NAMESPACE]: { outcome: RUN_END.COULD_NOT_START } },
        });
    } catch (err) {
        console.warn(`[run-end] could not save that the sprint did not start: ${err && err.message ? err.message : err}`);
    }
}

/** Whether the process of `runId` said that it never started. Never throws. */
export function hasStartFailureNote(runId, env = process.env) {
    return readRunning(runId, env)?.extensions?.[RUN_END_NAMESPACE]?.outcome === RUN_END.COULD_NOT_START;
}
