// apra-fleet-eft.75.2 -- a machine-local pidfile mutex keyed on
// (branch, members), guarding against a duplicate concurrent `fleet-sprint`
// engine launch for the SAME sprint.
//
// Root incident (apra-fleet-eft.75): a duplicate concurrent runner.js engine
// dispatched against the same shared git branch/beads DB while the first was
// still alive (both alive 50+ minutes, a duplicate smoke-test sprint
// launched by the orphaned first session was itself duplicated by the
// second). The ONLY thing that had stopped a duplicate concurrent runner
// before this was an ACCIDENTAL viewer-port-8080 collision -- itself
// trivially avoided by passing a different --viewer-port, so it was never a
// real guard. This module is the explicit, always-on mutex that replaces
// that accident with a deliberate, named lock.
//
// Each launcher has its own entry, `<key>.lock.d/<start-time>-<pid>`, under
// `lockDir` (default: a fixed subdirectory of the OS tmpdir; override via
// APRA_FLEET_SPRINT_LOCK_DIR for test isolation / a non-default host
// layout). `<key>` is one per (branch, sorted-members) combination. An
// acquire attempt:
//   1. creates its own entry exclusively. No one else ever uses that name.
//   2. lists the directory and deletes the entries whose owner is dead. That
//      can never remove the entry of a live launcher, as it could when all
//      launchers shared one file name. The pid is read from the entry's name,
//      so an entry that was only just created is never seen without its pid.
//   3. wins only when its own entry is the only live one. Otherwise it removes
//      its entry and refuses with the distinct, named SprintLockHeldError
//      (never falls through to a generic error a caller could accidentally
//      swallow/retry). Launchers that start at the same instant may all
//      refuse, but two can never both win: whichever of them lists last sees
//      the other's entry.
//
// The owner of an entry:
//   - is alive when its pid is alive AND its command line is a fleet-sprint
//     engine (the fleet-sprint bin/cli.mjs entry, runner.js, or `workflow
//     fleet-sprint`) for this branch. A live pid whose command line is
//     something else is a RECYCLED pid: the entry is deleted with a log line.
//     An unreadable command line, or an engine command line that names no
//     --branch, fails closed (refuses, naming the entry).
//   - is dead when its pid is dead (a crashed process that never released
//     cleanly).
//   - is dead when its pid is our OWN and this process does not hold the
//     entry: a killed engine left it and the OS gave us its number (Windows
//     reuses pids, a restarted container repeats them).
//
// Older versions know only one shared pidfile, `<key>.lock`, whose first line is
// a bare pid. The launcher whose entry won also takes that file, so that an
// older engine or install guard sees it and an older engine that runs refuses
// the launch. A stale, unreadable or corrupt one is replaced. Only the winner
// touches it, so launchers of this version never compete over it.
//
// src/cli/fleet-se-guard.ts and src/services/cloud-clone-use.ts read both.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { SprintLockHeldError } from './errors.mjs';
import { normalizeBranchForCompare } from './sprint-args.mjs';

export { SprintLockHeldError };

function defaultLockDir() {
    return process.env.APRA_FLEET_SPRINT_LOCK_DIR
        || path.join(os.tmpdir(), 'apra-fleet-sprint-locks');
}

/** Entries of this process: only these make an entry with our own pid a live one. */
const heldHere = new Set();

/**
 * Filename-safe key for a (branch, members) pair -- deterministic
 * regardless of `members` input ORDER or duplicate entries, so the SAME
 * sprint (same branch, same member set) always maps to the SAME lock file
 * no matter which order/repetition --members were listed in on either
 * launch.
 * @param {string} branch
 * @param {string[]} members
 * @returns {string}
 */
export function sprintLockKey(branch, members) {
    const memberPart = Array.from(new Set((members || []).map(String))).sort().join('+');
    const raw = `${branch}::${memberPart}`;
    return raw.replace(/[^a-zA-Z0-9._+-]/g, '_');
}

/**
 * True when `pid` is a currently-running process on this machine. Mirrors
 * the fleet server's own isPidAlive (src/utils/pid-helpers.ts) but is
 * reimplemented locally -- this package never imports server TS source
 * directly. EPERM (process exists, owned by a different user) is treated as
 * alive: we could signal it but that does not mean it is dead.
 * @param {number} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err && err.code === 'EPERM';
    }
}

/**
 * The command line of a live pid on THIS machine, read synchronously, or null
 * when it cannot be read. Resolved per process.platform locally (this is the
 * local engine process, never a member command).
 * @param {number} pid
 * @returns {string | null}
 */
export function readProcessCommandLine(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const opts = { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 10_000 };
    try {
        const out = process.platform === 'win32'
            ? execFileSync(
                path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
                ['-NoProfile', '-NonInteractive', '-Command',
                    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
                opts)
            : execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], opts); // -ww: never truncate --branch
        const trimmed = String(out).trim();
        return trimmed === '' ? null : trimmed;
    } catch {
        return null;
    }
}

// Markers of a real fleet-sprint engine process: the fleet-sprint CLI entry
// (installed workflows/fleet-sprint/bin/cli.mjs or the dev
// packages/apra-fleet-se/bin/cli.mjs, or a relative bin/cli.mjs launched from
// the package folder), node running the package's `fleet-sprint` bin link
// (`ps` prints a path with spaces unquoted), the runner script, or `apra-fleet workflow
// fleet-sprint`. Deliberately NOT the fleet server, the supervisor
// (bin/serve.mjs), or any other absolute .../cli.mjs.
const ENGINE_MARKER_RE = /(?:fleet-sprint|apra-fleet-se)[\\/]+bin[\\/]+cli\.mjs\b|(?:^|[\s"'])(?:\.[\\/]+)?bin[\\/]+cli\.mjs\b|fleet-sprint[\\/]+runner\.js\b|\bworkflow["']?\s+["']?fleet-sprint\b|\bnode(?:\.exe)?["']?\s+(?:-\S+\s+)*["']?(?:(?!\s-|\.[cm]?js\b)[^"'])*[\\/]fleet-sprint(?=["']?(?:\s|$))/i;
/**
 * Whether `pid` is a running fleet-sprint engine: alive, and not another
 * program that was given the number of an engine that is gone. A command line
 * that cannot be read counts as an engine.
 * @param {number} pid
 * @param {(pid: number) => string | null} [readCommandLine]
 * @returns {boolean}
 */
export function isEngineProcessAlive(pid, readCommandLine = readProcessCommandLine) {
    if (!isPidAlive(pid)) return false;
    const cmd = readCommandLine(pid);
    if (typeof cmd !== 'string' || cmd.trim() === '') return isPidAlive(pid);
    return ENGINE_MARKER_RE.test(cmd);
}

// --branch X, --branch=X, -b X, -bX. Case-sensitive: -B is --base.
const BRANCH_FLAG_RE = /(?:^|\s)(?:--branch(?:=|\s+)|-b\s*)("[^"]*"|'[^']*'|[^\s"']\S*)/g;

// Compare branches the way the lock file is keyed: case-insensitive, ref
// prefix stripped, filename-unsafe characters folded like sprintLockKey(), so
// two spellings that share one lock file compare equal (fail closed).
function branchLockForm(branch) {
    return normalizeBranchForCompare(branch).replace(/[^a-zA-Z0-9._+-]/g, '_');
}

/**
 * Classifies a live pid's command line against this sprint's branch:
 *   'not-engine'     -- not a fleet-sprint engine (a recycled pid)
 *   'same-branch'    -- an engine for this branch (or one sharing its lock)
 *   'other-branch'   -- an engine for a different branch (a recycled pid)
 *   'unknown-branch' -- an engine whose command line names no branch (e.g.
 *                       an args file): identity cannot be verified
 * @param {string} cmd
 * @param {string} branch
 * @returns {'not-engine' | 'same-branch' | 'other-branch' | 'unknown-branch'}
 */
export function classifyEngineCommandLine(cmd, branch) {
    if (typeof cmd !== 'string' || !ENGINE_MARKER_RE.test(cmd)) return 'not-engine';
    let last = null;
    for (const m of cmd.matchAll(BRANCH_FLAG_RE)) last = m[1];
    if (last === null) return 'unknown-branch';
    const named = last.replace(/^["']|["']$/g, '');
    return branchLockForm(named) === branchLockForm(branch) ? 'same-branch' : 'other-branch';
}

// Copied in sprintLockEntryPid() in src/cli/fleet-se-guard.ts, which this
// package cannot share. tests/cloud-beads-sync.test.ts ("the readers understand
// what the engine writes") compares the two.
const ENTRY_NAME_RE = /^\d+-(\d+)$/;

function pause(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Creates this launcher's own `<start-time>-<pid>` entry in `entryDir` and returns its path. */
function createEntry(entryDir, pid) {
    let startTime = Date.now();
    for (let attempt = 1; ; attempt++) {
        const entryPath = path.join(entryDir, `${startTime}-${pid}`);
        try {
            fs.mkdirSync(entryDir, { recursive: true });
            fs.writeFileSync(entryPath, String(pid), { flag: 'wx' });
            return entryPath;
        } catch (err) {
            // EEXIST: an earlier attempt of this pid in the same millisecond.
            // Others: the last holder is removing the empty directory (macOS
            // can answer EINVAL meanwhile, Windows EPERM or EBUSY).
            if (attempt >= 20 || !['EEXIST', 'ENOENT', 'EINVAL', 'EPERM', 'EBUSY'].includes(err?.code)) throw err;
            if (err.code === 'EEXIST') startTime++;
            else if (err.code !== 'ENOENT') pause(25);
        }
    }
}

/**
 * Acquire the sprint lock for (branch, members). Synchronous (the file
 * operations are all cheap local-disk ops and every existing call site
 * in this package -- sprint launch, once, before any dispatch -- has no need
 * to await anything else concurrently).
 *
 * @param {{ branch: string, members: string[], lockDir?: string, pid?: number, readCommandLine?: (pid: number) => string | null, log?: (line: string) => void }} opts
 * @returns {{ path: string, release: () => void }}
 * @throws {SprintLockHeldError} when another live process holds, or is
 *   acquiring, the lock for this exact (branch, members) key.
 */
export function acquireSprintLock({ branch, members, lockDir = defaultLockDir(), pid = process.pid, readCommandLine = readProcessCommandLine, log = (l) => console.error(l) }) {
    const key = sprintLockKey(branch, members);
    const oldLockPath = path.join(lockDir, `${key}.lock`);
    const entryDir = path.join(lockDir, `${key}.lock.d`);
    const sprint = `Sprint branch "${branch}" (members: ${(members || []).join(', ')})`;

    /** The pid that the pidfile of older versions names, NaN when it names none. */
    function readOldLock() {
        try { return parseInt(fs.readFileSync(oldLockPath, 'utf8').trim(), 10); } catch { return NaN; }
    }

    /** Every lock file that names `ownerPid`: an engine has an entry and the pidfile. */
    function filesOf(ownerPid) {
        let names = [];
        try { names = fs.readdirSync(entryDir); } catch { /* gone */ }
        const files = names.filter((n) => Number(ENTRY_NAME_RE.exec(n)?.[1]) === ownerPid).map((n) => path.join(entryDir, n));
        if (readOldLock() === ownerPid) files.push(oldLockPath);
        return files.join(' and ');
    }

    /** Returns when the owner of `lockPath` is dead, throws SprintLockHeldError otherwise. */
    function assertStale(lockPath, existingPid) {
        if (existingPid === pid && !heldHere.has(lockPath)) {
            log(`[Sprint Lock] reclaiming stale lock ${lockPath}: it names pid ${existingPid}, which is this process, but this process does not hold it (a killed engine had the same pid).`);
            return;
        }
        if (!isPidAlive(existingPid)) return;

        const refuse = (message) => {
            if (!fs.existsSync(lockPath)) return; // its owner released it meanwhile
            throw new SprintLockHeldError(message, { branch, members, existingPid });
        };

        // A live pid is not proof of a live engine: a crashed engine's
        // pid can be recycled by an unrelated process (common on
        // Windows). Check identity; refuse when it is the engine for
        // this branch, or when identity cannot be verified.
        let cmd = null;
        try { cmd = readCommandLine(existingPid); } catch { cmd = null; }
        if (typeof cmd !== 'string' || cmd.trim() === '') {
            if (!isPidAlive(existingPid)) return; // it exited meanwhile
            return refuse(
                `[Sprint Lock] ${sprint} lock ${lockPath} ` +
                `names live pid ${existingPid}, but its identity could not be verified (command line unreadable). ` +
                `Refusing to reclaim it -- if pid ${existingPid} is not a fleet-sprint engine, remove ${filesOf(existingPid)} and relaunch.`,
            );
        }
        const identity = classifyEngineCommandLine(cmd, branch);
        if (identity === 'unknown-branch') {
            return refuse(
                `[Sprint Lock] ${sprint} lock ${lockPath} ` +
                `names live pid ${existingPid}, a fleet-sprint engine whose identity could not be verified (its ` +
                `command line names no --branch). Refusing to reclaim it -- if pid ${existingPid} is not this ` +
                `sprint's engine, remove ${filesOf(existingPid)} and relaunch.`,
            );
        }
        if (identity === 'same-branch') {
            return refuse(
                `[Sprint Lock] ${sprint} is already ` +
                `running or starting under pid ${existingPid}. Refusing to start a second concurrent engine against the ` +
                `same sprint -- wait for it to finish, or stop it first. If no sprint is running (two launches at the ` +
                `same instant refuse each other), launch again.`,
            );
        }
        log(`[Sprint Lock] reclaiming stale lock ${lockPath}: pid ${existingPid} is alive but is not a fleet-sprint engine for branch "${branch}" (recycled pid).`);
    }

    function remove(lockPath) {
        try { fs.unlinkSync(lockPath); } catch { /* already gone -- fine */ }
    }

    /** Takes the pidfile of older versions. Only for the launcher whose entry is the only live one. */
    function takeOldLock() {
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                fs.writeFileSync(oldLockPath, String(pid), { flag: 'wx' });
                return;
            } catch (err) {
                if (err?.code !== 'EEXIST') throw err;
            }
            let existingPid = readOldLock();
            if (Number.isNaN(existingPid)) {
                pause(50); // an older version creates the file first and then writes its pid
                existingPid = readOldLock();
            }
            assertStale(oldLockPath, existingPid);
            remove(oldLockPath);
        }
        throw new SprintLockHeldError(
            `[Sprint Lock] ${sprint} lock ${oldLockPath} could not be acquired: it could not be removed, or an older ` +
            `apra-fleet version keeps claiming it.`,
            { branch, members },
        );
    }

    const entryPath = createEntry(entryDir, pid);
    heldHere.add(entryPath);
    let hasOldLock = false;
    let released = false;
    const release = () => {
        // A second call must not delete the entry of a later lock with the same name.
        if (released) return;
        released = true;
        // First, while our entry still keeps other launchers away from it.
        if (hasOldLock) {
            hasOldLock = false;
            if (readOldLock() === pid) remove(oldLockPath);
        }
        heldHere.delete(entryPath);
        remove(entryPath);
        try { fs.rmdirSync(entryDir); } catch { /* another launcher's entry is in it, or it is gone -- fine */ }
    };

    try {
        for (const name of fs.readdirSync(entryDir)) {
            const other = path.join(entryDir, name);
            const match = ENTRY_NAME_RE.exec(name);
            if (!match || other === entryPath) continue;
            assertStale(other, Number(match[1]));
            remove(other);
        }
        takeOldLock();
        hasOldLock = true;
    } catch (err) {
        release();
        throw err;
    }
    return { path: entryPath, release };
}
