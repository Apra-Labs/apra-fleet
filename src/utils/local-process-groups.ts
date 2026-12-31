/**
 * Process groups of local POSIX LLM dispatches, ended when the server exits
 * while their agent CLI still runs.
 *
 * A local execute_prompt dispatch on a POSIX host runs in a process group of
 * its own (LocalStrategy spawns it detached), so a timeout/stall/cancel kill
 * can signal the whole group. The flip side: a Ctrl+C, SIGHUP or SIGTERM
 * aimed at the server's own group no longer reaches the agent. This registry
 * keeps each such group while its leader -- the dispatch's own process -- is
 * running, and ends it on every exit path that runs JavaScript: process
 * 'exit' fires after the signal handlers' graceful shutdown (SIGINT, SIGTERM,
 * SIGHUP), after POST /shutdown and shutdown_server (both end in
 * process.exit), and on a normal exit or crash.
 *
 * Only a group whose leader is still the same process is signalled: its
 * start time is recorded when the dispatch starts and compared again at exit,
 * so a reused pid never makes the server signal someone else's group. A group
 * is forgotten as soon as its leader exits, so anything a finished agent
 * backgrounded (a service it deployed, say) survives the server as on main.
 * execute_command never comes here: it shares the server's group as on main.
 *
 * The exit handler is synchronous: SIGTERM to every live tracked group, up to
 * EXIT_GRACE_MS for them to go, then SIGKILL. No-op on Windows.
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/** How long the exit handler waits between SIGTERM and SIGKILL. */
export const EXIT_GRACE_MS = 500;
const POLL_MS = 25;

/** pgid (= leader pid) -> the leader's start time when tracked. */
const groups = new Map<number, string>();
let hookInstalled = false;

/**
 * A process's start time as an opaque string, or null when it is not running
 * or cannot be read. Linux: field 22 of /proc/<pid>/stat (clock ticks since
 * boot). Elsewhere: `ps -o lstart=`.
 */
export function processStartTime(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm (field 2) may hold spaces or ')': split after the last ')'.
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    // rest[0] is field 3 (state); field 22 is rest[19].
    if (rest[0] === 'Z') return null;
    return rest[19] ?? null;
  } catch { /* no procfs, or not running */ }
  if (process.platform === 'linux') return null;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** True while any non-zombie process of group `pgid` may be alive. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pgid: number, sig: NodeJS.Signals): void {
  try { process.kill(-pgid, sig); } catch { /* gone, or not ours */ }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Remember a local LLM dispatch's process group (its leader's pid, with the
 * leader's start time) and make sure the exit hook is installed. A leader
 * whose start time cannot be read is not tracked: without it the exit hook
 * could not tell the dispatch from a later process with the same pid.
 */
export function trackLocalProcessGroup(pgid: number | undefined): void {
  if (process.platform === 'win32' || pgid === undefined || !Number.isInteger(pgid) || pgid <= 1) return;
  if (pgid === process.pid) return;
  const started = processStartTime(pgid);
  if (started === null) return;
  groups.set(pgid, started);
  if (!hookInstalled) {
    hookInstalled = true;
    process.on('exit', () => killTrackedLocalProcessGroupsSync());
  }
}

/** Forget a group: its leader (the dispatch's own process) has exited. */
export function releaseLocalProcessGroup(pgid: number | undefined): void {
  if (pgid !== undefined) groups.delete(pgid);
}

/** The groups currently tracked (for tests and diagnostics). */
export function trackedLocalProcessGroups(): number[] {
  return [...groups.keys()];
}

/** Test seam: replace a tracked group's recorded start time (simulates pid reuse). */
export function setTrackedStartTimeForTest(pgid: number, started: string): void {
  if (groups.has(pgid)) groups.set(pgid, started);
}

/**
 * End every tracked group whose leader is still the process that was
 * tracked: SIGTERM, up to `graceMs` for the groups to exit, then SIGKILL.
 * A group whose leader exited, or whose pid now belongs to another process,
 * is dropped untouched. Synchronous so it can run inside process 'exit'.
 */
export function killTrackedLocalProcessGroupsSync(graceMs: number = EXIT_GRACE_MS): void {
  const live: number[] = [];
  for (const [pgid, started] of groups) {
    if (processStartTime(pgid) === started) live.push(pgid);
  }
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
