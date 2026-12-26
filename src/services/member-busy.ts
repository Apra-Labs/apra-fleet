import { writeStatusline } from './statusline.js';

/** Commands and transfers of this server that run now, by member; a member at 0 had its work end. */
const running = new Map<string, number>();
/** Members with a long_running task: nothing here says when it is over. */
const detached = new Set<string>();

export function noteDetachedTask(memberId: string): void {
  detached.add(memberId);
}

/** 'idle' only when this server saw work on the member end, none runs and no long_running task was started. */
export function ownWork(memberId: string): 'busy' | 'idle' | 'unsure' {
  const n = running.get(memberId);
  if (n !== undefined && n > 0) return 'busy';
  return n === 0 && !detached.has(memberId) ? 'idle' : 'unsure';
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
    writeStatusline(new Map([[memberId, status]]));
  };
}
