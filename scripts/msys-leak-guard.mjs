// Windows leak guard for Git Bash (MSYS) processes left running by a test run.
//
// Git Bash maps /tmp once per Windows user, from the TMP of the first MSYS
// process, and keeps that mapping while ANY MSYS process lives. A bash (or a
// `sleep` it backgrounded) that outlives its test keeps whatever mapping was
// current alive past the end of the run -- after the run's temp dir is gone --
// and every later Git Bash on the host then fails with
// "could not find /tmp, please create!". So a leaked MSYS process is a test
// bug: the runners (scripts/run-all-tests.mjs, scripts/with-test-sandbox.mjs)
// list them after each suite, print their command lines, kill them, and fail.
//
// Attribution: an MSYS process created after `sinceMs` is the run's when its
// parent chain reaches `rootPid` ("child of the run"). One whose chain breaks
// at a parent that no longer exists is an "orphan": a leaked test bash whose
// test (or whose bin\bash.exe launcher, killed by a timeout) is gone. On a dev
// box an orphan may also belong to another session, so orphans count (are
// killed and fail the run) only on CI (CI=true); elsewhere they are listed as
// unattributed. A chain that ends at a live process outside the run is not the
// run's. Before removing the run's temp dir the runners also ask Git Bash where
// /tmp points (msysTmpMapsInto) and keep the dir if it is still the mapping.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** True for Git Bash itself and for any MSYS tool (Git's usr\bin\*.exe). */
export function isMsysProcess(p) {
    const name = (p.name || '').toLowerCase();
    if (name === 'bash.exe' || name === 'sh.exe') return true;
    return /[\\/]usr[\\/]bin[\\/][^\\/]+\.exe$/i.test(p.path || '');
}

/**
 * MSYS processes in `processes` created since `sinceMs` that are the run's or
 * orphans (pure). Each carries `how`: 'child of the run' or 'orphan'.
 * @param {{pid:number, ppid:number, name:string, path?:string, cmd?:string, created:number}[]} processes
 * @param {{ rootPid: number, sinceMs: number }} opts
 */
export function findLeakedMsys(processes, { rootPid, sinceMs }) {
    const byPid = new Map(processes.map((p) => [p.pid, p]));
    const out = [];
    for (const p of processes) {
        if (p.pid === rootPid || !isMsysProcess(p) || !(p.created >= sinceMs)) continue;
        const how = ownership(p, byPid, rootPid);
        if (how) out.push({ ...p, how });
    }
    return out;
}

function ownership(p, byPid, rootPid) {
    let cur = p;
    for (let depth = 0; depth < 64; depth++) {
        if (cur.ppid === rootPid) return 'child of the run';
        const parent = byPid.get(cur.ppid);
        // A parent created after its child is a reused pid: the real parent is gone.
        if (!parent || (parent.created && cur.created && parent.created > cur.created)) return 'orphan';
        if (parent.pid === cur.pid) return null;
        cur = parent;
    }
    return null;
}

// Every process: pid, parent pid, name, path, command line, creation (ms since epoch, UTC).
const PS_LIST = [
    "$ErrorActionPreference = 'Stop'",
    '$epoch = New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)',
    '$rows = Get-CimInstance Win32_Process | ForEach-Object {',
    '  [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name;',
    '    path = [string]$_.ExecutablePath; cmd = [string]$_.CommandLine;',
    '    created = $(if ($_.CreationDate) { [int64]($_.CreationDate.ToUniversalTime() - $epoch).TotalMilliseconds } else { [int64]0 }) }',
    '}',
    'ConvertTo-Json -InputObject @($rows) -Compress -Depth 2',
].join('\n');

/** The Windows process table. Throws when it cannot be read. */
export function listProcesses() {
    const encoded = Buffer.from(PS_LIST, 'utf16le').toString('base64');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60_000,
    });
    if (r.status !== 0 || !r.stdout.trim()) {
        throw new Error(`could not list processes (exit ${r.status}): ${r.error ? r.error.message : (r.stderr || '').trim()}`);
    }
    return JSON.parse(r.stdout);
}

/** One line per process, for the failure message. */
export function formatLeaks(leaks) {
    return leaks.map((p) => `  pid ${p.pid} (parent ${p.ppid}, ${p.how}) ${p.cmd || p.path || p.name}`).join('\n');
}

/**
 * Windows only: find the run's leaked MSYS processes, print them and kill them.
 * `leaks` are the ones that fail the run; `unattributed` are orphans seen off
 * CI (listed, left alone). A process table that cannot be read is returned as
 * `error`: the guard never passes silently.
 * @param {{ rootPid?: number, sinceMs: number, label: string, onCi?: boolean, log?: (s: string) => void }} opts
 * @returns {{ leaks: object[], unattributed: object[], error?: string }}
 */
export function reapLeakedMsys({ rootPid = process.pid, sinceMs, label, onCi = process.env.CI === 'true', log = (s) => console.error(s) }) {
    if (process.platform !== 'win32') return { leaks: [], unattributed: [] };
    let found;
    try {
        found = findLeakedMsys(listProcesses(), { rootPid, sinceMs });
    } catch (err) {
        log(`\n> Git Bash leak guard (${label}): ${err.message}\n`);
        return { leaks: [], unattributed: [], error: err.message };
    }
    // Test-only: tests/msys-leak-guard.test.ts narrows the guard to its own
    // stub's processes so it never touches another session's on a dev box.
    const only = process.env.APRA_TEST_MSYS_GUARD_MATCH;
    if (only) found = found.filter((p) => (p.cmd || '').includes(only));
    const leaks = found.filter((p) => onCi || p.how !== 'orphan');
    const unattributed = found.filter((p) => !leaks.includes(p));
    if (leaks.length) {
        log(`\n> Git Bash leak guard: ${label} left ${leaks.length} Git Bash (MSYS) process(es) running. ` +
            'A live MSYS process keeps the host /tmp mapping alive after the test temp dir is gone; ' +
            'each test must wait for or kill its whole bash tree (usr\\bin\\bash.exe, not only the bin\\bash.exe launcher). ' +
            `Killing:\n${formatLeaks(leaks)}\n`);
        for (const p of leaks) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
    if (unattributed.length) {
        log(`\n> Git Bash leak guard (${label}): orphaned MSYS process(es) started during the run; ` +
            `not counted off CI (they may be another session's):\n${formatLeaks(unattributed)}\n`);
    }
    return { leaks, unattributed };
}

/** Git for Windows' usr\bin, or null. */
export function findMsysUsrBin(env = process.env) {
    const bases = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')];
    for (const base of bases) {
        if (!base) continue;
        const dir = path.join(base, 'Git', 'usr', 'bin');
        if (fs.existsSync(path.join(dir, 'cygpath.exe'))) return dir;
    }
    return null;
}

/**
 * Windows only: whether Git Bash's /tmp currently maps into `dir` (the run's
 * sandbox root). The probe gets `fallbackTmp` as TMP, so when no MSYS process
 * is alive it maps /tmp there, never into `dir`. False when there is no Git Bash.
 */
export function msysTmpMapsInto(dir, fallbackTmp) {
    if (process.platform !== 'win32') return false;
    const usrBin = findMsysUsrBin();
    if (!usrBin) return false;
    const env = { ...process.env, TMP: fallbackTmp, TEMP: fallbackTmp };
    delete env.TMPDIR;
    const r = spawnSync(path.join(usrBin, 'cygpath.exe'), ['-w', '/tmp'], { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    const mapped = (r.stdout || '').trim().toLowerCase();
    const root = path.resolve(dir).toLowerCase();
    return !!mapped && (mapped === root || mapped.startsWith(root + path.sep));
}

/**
 * End of a sandboxed run: reap leaked MSYS processes, then remove the sandbox
 * unless Git Bash's /tmp still maps into it (kept, with a message).
 * @returns the reapLeakedMsys result
 */
export function reapAndCleanup({ sandbox, sinceMs, label, log = (s) => console.error(s) }) {
    const guard = reapLeakedMsys({ sinceMs, label, log });
    if (msysTmpMapsInto(sandbox.root, path.dirname(sandbox.root))) {
        log(`\n> kept the test sandbox ${sandbox.root}: Git Bash /tmp still maps into it (an MSYS process the run started is alive)\n`);
    } else {
        sandbox.cleanup();
    }
    return guard;
}
