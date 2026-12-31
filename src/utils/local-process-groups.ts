/**
 * Process groups of local POSIX dispatches, ended when the server exits.
 *
 * A local dispatch on a POSIX host runs in a process group of its own
 * (LocalStrategy spawns it detached), so a timeout/stall/cancel kill can
 * signal the whole group. The flip side: a Ctrl+C, SIGHUP or SIGTERM aimed at
 * the server's own group no longer reaches those agents. This registry keeps
 * every group the server started and ends them on every exit path that runs
 * JavaScript: process 'exit' fires after the signal handlers'
 * graceful shutdown (SIGINT, SIGTERM, SIGHUP), after POST /shutdown and
 * shutdown_server (both end in process.exit), and on a normal exit.
 *
 * The exit handler is synchronous: it sends SIGTERM to every live group,
 * waits up to EXIT_GRACE_MS for them to go, then SIGKILLs what is left.
 * No-op on Windows (no process groups are created there).
 */

/** How long the exit handler waits between SIGTERM and SIGKILL. */
export const EXIT_GRACE_MS = 500;
const POLL_MS = 25;

const groups = new Set<number>();
let hookInstalled = false;

/** True while any process of group `pgid` is alive. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM: the group exists but is not ours to signal -- treat as alive so
    // it is not silently forgotten; the kill attempts below are best-effort.
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function signalGroup(pgid: number, sig: NodeJS.Signals): void {
  try { process.kill(-pgid, sig); } catch { /* gone, or not ours */ }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Drop groups with no live process left (bounds the registry). */
function prune(): void {
  for (const pgid of groups) if (!groupAlive(pgid)) groups.delete(pgid);
}

/**
 * Remember a local dispatch's process group (its leader's pid) and make sure
 * the exit hook is installed. Never tracks the server's own pid or 0/1.
 */
export function trackLocalProcessGroup(pgid: number | undefined): void {
  if (process.platform === 'win32' || pgid === undefined || !Number.isInteger(pgid) || pgid <= 1) return;
  // A detached child leads a new group, so pgid is never the server's own
  // group; the server's own pid is refused anyway.
  if (pgid === process.pid) return;
  prune();
  groups.add(pgid);
  if (!hookInstalled) {
    hookInstalled = true;
    process.on('exit', () => killTrackedLocalProcessGroupsSync());
  }
}

/**
 * Forget a group once its leader closed and no process of it is left. A group
 * whose leader exited but whose descendants still run stays tracked, so the
 * exit hook still ends them.
 */
export function releaseLocalProcessGroup(pgid: number | undefined): void {
  if (pgid === undefined) return;
  if (!groupAlive(pgid)) groups.delete(pgid);
}

/** The groups currently tracked (for tests and diagnostics). */
export function trackedLocalProcessGroups(): number[] {
  return [...groups];
}

/**
 * End every tracked group: SIGTERM, up to EXIT_GRACE_MS for them to exit,
 * then SIGKILL. Synchronous so it can run inside process 'exit'.
 */
export function killTrackedLocalProcessGroupsSync(graceMs: number = EXIT_GRACE_MS): void {
  const live = [...groups].filter(groupAlive);
  groups.clear();
  if (live.length === 0) return;
  for (const pgid of live) signalGroup(pgid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  let remaining = live;
  while (remaining.length > 0 && Date.now() < deadline) {
    sleepSync(POLL_MS);
    remaining = remaining.filter(groupAlive);
  }
  for (const pgid of remaining) signalGroup(pgid, 'SIGKILL');
}
