import { inFlightAgents } from './in-flight-agents.js';
import { writeStatusline } from './statusline.js';

/** Commands and transfers of this server that run now, and members whose work it saw end. */
const running = new Map<string, number>();
const ended = new Set<string>();
/** Members with a long_running task: nothing here says when it is over. */
const detached = new Set<string>();

export function noteDetachedTask(memberId: string): void {
  detached.add(memberId);
}

/**
 * What this server knows of its own work on a member, apart from the statusline
 * word, which the last writer sets: 'idle' only when it saw work end, nothing
 * runs and no long_running task was started.
 */
export function ownWork(memberId: string): 'busy' | 'idle' | 'unsure' {
  if (inFlightAgents.has(memberId) || (running.get(memberId) ?? 0) > 0) return 'busy';
  if (detached.has(memberId)) return 'unsure';
  return ended.has(memberId) || inFlightAgents.ended.has(memberId) ? 'idle' : 'unsure';
}

/** Ends a busy period. `status` defaults to 'idle'; only the first call writes. */
export type ReleaseBusy = (status?: string) => void;

/**
 * Mark a member busy in the statusline and return its release. Call the
 * release on every exit path -- typically `release(errStatus)` in catch and
 * a bare `release()` in finally: the first call wins, so an error path's
 * 'offline' is never clobbered by the finally's 'idle'. Kept out of
 * statusline.ts so modules that mock statusline.js still get a working
 * helper (its writes go through their mocked writeStatusline).
 */
export function markBusy(memberId: string): ReleaseBusy {
  writeStatusline(new Map([[memberId, 'busy']]));
  running.set(memberId, (running.get(memberId) ?? 0) + 1);
  let released = false;
  return (status = 'idle') => {
    if (released) return;
    released = true;
    running.set(memberId, (running.get(memberId) ?? 1) - 1);
    ended.add(memberId);
    writeStatusline(new Map([[memberId, status]]));
  };
}
