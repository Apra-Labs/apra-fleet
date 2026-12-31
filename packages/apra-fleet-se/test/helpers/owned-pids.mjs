// Kill only processes a test still owns.
//
// Windows hands a dead process's pid to a new process within seconds (measured
// on a dev box: an exited pid came back after ~60 process starts). A cleanup
// that signals a remembered pid after that process already exited --
// `try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }` -- then
// terminates whatever unrelated process holds the number now: TerminateProcess
// with exit code 1, no output. In the concurrent test run that victim is often
// a real-bd test's `bd` command, which then "fails" with exit 1 and empty
// stderr after doing its work.
//
// So: a ChildProcess is killed through its own handle, and only while node has
// not seen it exit (the handle cannot be reused). A bare pid (a process this
// test did not spawn itself, e.g. one a supervisor reports) is killed only
// when the process running under that pid now was created no later than when
// the test recorded it; on Windows that is checked with one process-table
// query. POSIX allocates pids sequentially (reuse needs a full wrap), so there
// a bare pid is signalled as before. ASCII only.

import { spawnSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';

// Clock-granularity slack between the process table's creation time and
// Date.now(); a reused pid needs its first process to exit AND a new one to
// start inside this window to be mistaken for the original.
const CREATED_SLACK_MS = 1000;

const isChild = (x) => Boolean(x) && typeof x === 'object' && typeof x.kill === 'function' && 'exitCode' in x;
const childExited = (c) => c.exitCode !== null || c.signalCode !== null;

/**
 * Creation time (ms since epoch) of each pid that is running now. Windows only.
 * Null when the process table could not be read.
 *
 * @param {number[]} pids
 * @returns {Map<number, number>|null}
 */
function creationTimes(pids) {
    const filter = pids.map((p) => `ProcessId=${p}`).join(' OR ');
    const script = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { '{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    if (r.status !== 0) return null;
    const out = new Map();
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
        const m = /^(\d+) (\d+)$/.exec(line.trim());
        if (m) out.set(Number(m[1]), Number(m[2]));
    }
    return out;
}

function signal(pid) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

/**
 * Kill bare pids recorded at the given times, skipping any whose pid now
 * belongs to a process created after it was recorded.
 *
 * @param {Map<number, number>} recorded - pid -> Date.now() when recorded
 */
function killRecordedPids(recorded) {
    if (recorded.size === 0) return;
    if (!IS_WIN) {
        for (const pid of recorded.keys()) signal(pid);
        return;
    }
    const created = creationTimes([...recorded.keys()]);
    for (const [pid, at] of recorded) {
        if (created === null) { signal(pid); continue; } // table unreadable: the previous behavior
        const c = created.get(pid);
        if (c === undefined) continue; // not running
        if (c <= at + CREATED_SLACK_MS) signal(pid);
    }
}

/**
 * Kill one process this test owns: a ChildProcess via its handle while it has
 * not exited, or a bare pid recorded at `recordedAt` (see killRecordedPids).
 *
 * @param {import('node:child_process').ChildProcess|number} procOrPid
 * @param {number} [recordedAt] - for a bare pid: when the test learned it (Date.now())
 */
export function killOwned(procOrPid, recordedAt = Date.now()) {
    if (isChild(procOrPid)) {
        if (!childExited(procOrPid)) { try { procOrPid.kill('SIGKILL'); } catch { /* gone */ } }
        return;
    }
    if (Number.isInteger(procOrPid) && procOrPid > 0) killRecordedPids(new Map([[procOrPid, recordedAt]]));
}

/**
 * A set of processes a test file started, killed together at cleanup.
 * track() accepts a ChildProcess (preferred) or a bare pid and returns the pid;
 * forget() drops one the test already saw exit.
 */
export function createProcessTracker() {
    const children = new Set();
    const pids = new Map();
    return {
        /** @returns {number|undefined} the pid */
        track(procOrPid) {
            if (isChild(procOrPid)) {
                children.add(procOrPid);
                return procOrPid.pid;
            }
            if (Number.isInteger(procOrPid) && procOrPid > 0 && !pids.has(procOrPid)) pids.set(procOrPid, Date.now());
            return procOrPid;
        },
        forget(procOrPid) {
            if (isChild(procOrPid)) children.delete(procOrPid);
            else pids.delete(procOrPid);
        },
        /** Kill everything still owned and empty the tracker. */
        killAll() {
            for (const c of children) killOwned(c);
            const childPids = new Set([...children].map((c) => c.pid));
            for (const pid of childPids) pids.delete(pid); // already handled through the handle
            killRecordedPids(pids);
            children.clear();
            pids.clear();
        },
    };
}
