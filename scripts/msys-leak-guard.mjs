// Windows leak guard for Git Bash (MSYS) processes left running by a test run.
//
// Git Bash maps /tmp once per Windows user, from the TMP of the first MSYS
// process, and keeps that mapping while ANY MSYS process lives. A bash (or a
// `sleep` it backgrounded) that outlives its test keeps that mapping alive
// past the end of the run -- after the run's temp dir is gone -- and every
// later Git Bash on the host then fails with "could not find /tmp, please
// create!". So a leaked MSYS process is a test bug, and the runners
// (scripts/run-all-tests.mjs, scripts/with-test-sandbox.mjs) fail on it in two
// ways:
//  - after each suite, the MSYS processes attributed to the run (below) are
//    listed with their command lines; on CI (CI=true) they are also killed,
//    elsewhere they are only reported;
//  - at the end, Git Bash is asked where /tmp points (msysTmpMapsInto). If it
//    still maps into the run's temp dir, an MSYS process started with the
//    run's TMP is alive -- also one no attribution can name, such as a `sleep`
//    backgrounded by a bash that has exited. That fails the run, and the temp
//    dir is kept instead of deleted under it. (When the host already ran Git
//    Bash before the run, /tmp maps to the host's temp dir and this check
//    cannot see such a leak; it is harmless to the host then.)
//
// Attribution: an MSYS process created after `sinceMs` is the run's when its
// parent chain reaches `rootPid` ("child of the run"). A walk that reaches a
// live process older than the run (not the root) stops: not the run's. A chain
// broken by an exited parent (an orphan: its test, or the bin\bash.exe launcher
// a timeout killed, is gone) is the run's only with positive evidence: a
// process on the chain names the run's marker (the sandbox root's unique
// basename, part of every temp path of the run) in its command line
// ("orphan of the run"). Anything else is never counted, killed or printed.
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
 * The run's leaked MSYS processes in `processes` (pure): created since
 * `sinceMs` and attributed to the run (see the header). Each carries `how`:
 * 'child of the run' or 'orphan of the run'.
 * @param {{pid:number, ppid:number, name:string, path?:string, cmd?:string, created:number}[]} processes
 * @param {{ rootPid: number, sinceMs: number, marker?: string }} opts
 */
export function findLeakedMsys(processes, { rootPid, sinceMs, marker }) {
    return findRunProcesses(processes, { rootPid, sinceMs, marker }, isMsysProcess);
}

/** Interpreters and shells a test may leave behind that are not MSYS (node, PowerShell, cmd). */
const LEFTOVER_NAMES = new Set(['node.exe', 'powershell.exe', 'pwsh.exe', 'cmd.exe']);
export function isLeftoverCandidate(p) {
    return LEFTOVER_NAMES.has((p.name || '').toLowerCase()) && !isMsysProcess(p);
}

/**
 * The run's leftover node/PowerShell/cmd processes in `processes` (pure),
 * attributed exactly like findLeakedMsys: created since `sinceMs`, and a child
 * of the run or an orphan whose chain names the run's marker.
 */
export function findLeftoverChildren(processes, { rootPid, sinceMs, marker }) {
    return findRunProcesses(processes, { rootPid, sinceMs, marker }, isLeftoverCandidate);
}

function findRunProcesses(processes, { rootPid, sinceMs, marker }, wanted) {
    const byPid = new Map(processes.map((p) => [p.pid, p]));
    const out = [];
    for (const p of processes) {
        if (p.pid === rootPid || !wanted(p) || !(p.created >= sinceMs)) continue;
        const how = ownership(p, byPid, rootPid, sinceMs, marker);
        if (how) out.push({ ...p, how });
    }
    return out;
}

function ownership(p, byPid, rootPid, sinceMs, marker) {
    const mark = marker ? marker.toLowerCase() : '';
    let marked = false;
    let cur = p;
    for (let depth = 0; depth < 64; depth++) {
        if (mark && (cur.cmd || '').toLowerCase().includes(mark)) marked = true;
        if (cur.ppid === rootPid) return 'child of the run';
        const parent = byPid.get(cur.ppid);
        // Gone, or a reused pid (a parent created after its child): the chain is broken.
        if (!parent || (parent.created && cur.created && parent.created > cur.created)) return marked ? 'orphan of the run' : null;
        // A live process older than the run that is not the root: another session's.
        if (parent.pid === cur.pid || !(parent.created >= sinceMs)) return null;
        cur = parent;
    }
    return null;
}

// Every process: pid, parent pid, name, path, command line, creation (ms since epoch, UTC).
const PS_LIST = [
    "$ErrorActionPreference = 'Stop'",
    '$epoch = New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)',
    // Not this listing's own powershell (it would look like a child of the run).
    '$rows = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object {',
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
    if (!r || r.status !== 0 || !String(r.stdout || '').trim()) {
        throw new Error(`could not list processes (exit ${r ? r.status : 'none'}): ${r && r.error ? r.error.message : String((r && r.stderr) || '').trim()}`);
    }
    return parseProcessJson(r.stdout);
}

/**
 * Parse ConvertTo-Json output. Windows PowerShell 5.1 leaves C0 control
 * characters inside strings unescaped, which JSON.parse refuses; one such
 * command line would otherwise disable the whole scan.
 */
export function parseProcessJson(text) {
    return JSON.parse(String(text).trim().replace(/[\u0000-\u001f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
}

/** One line per process, for the failure message. */
export function formatLeaks(leaks) {
    return leaks.map((p) => `  pid ${p.pid} (parent ${p.ppid}, ${p.how}) ${p.cmd || p.path || p.name}`).join('\n');
}

/**
 * Windows only: find the run's leaked MSYS processes and print them; on CI
 * (`kill`, default CI=true) also kill them. Processes not attributed to the
 * run are never killed or printed. A process table that cannot be read is
 * reported as a warning and counts as no leak: the guard never breaks the run.
 * @param {{ rootPid?: number, sinceMs: number, marker?: string, label: string, kill?: boolean,
 *   log?: (s: string) => void, platform?: string, list?: () => object[], killPid?: (pid: number) => void }} opts
 * @returns {{ leaks: object[], killed: boolean }}
 */
export function reapLeakedMsys({
    rootPid = process.pid, sinceMs, marker, label, kill = process.env.CI === 'true', log = (s) => console.error(s),
    platform = process.platform, list = listProcesses, killPid = taskkillTree,
}) {
    if (platform !== 'win32') return { leaks: [], killed: false };
    let leaks;
    try {
        leaks = findLeakedMsys(list(), { rootPid, sinceMs, marker });
    } catch (err) {
        // Cannot tell: say so loudly, but a leak guard never breaks the run.
        log(`\n> Git Bash leak guard (${label}): skipped, cannot read the process table: ${err.message}\n`);
        return { leaks: [], killed: false };
    }
    if (!leaks.length) return { leaks, killed: false };
    log(`\n> Git Bash leak guard: ${label} left ${leaks.length} Git Bash (MSYS) process(es) running. ` +
        'A live MSYS process keeps the host /tmp mapping alive after the test temp dir is gone; ' +
        'each test must wait for or kill its whole bash tree (usr\\bin\\bash.exe, not only the bin\\bash.exe launcher). ' +
        `${kill ? 'Killing' : 'Left running (killed only on CI)'}:\n${formatLeaks(leaks)}\n`);
    if (kill) for (const p of leaks) killPid(p.pid);
    return { leaks, killed: kill };
}

/**
 * Windows CI only: kill the node/PowerShell/cmd processes a suite left
 * running (findLeftoverChildren), so the next suite starts on a quiet
 * machine. Unlike Git Bash leaks these break nothing on the host, so they
 * are reported and killed but never fail the run. Off CI nothing is killed.
 * @param {{ rootPid?: number, sinceMs: number, marker?: string, label: string, kill?: boolean,
 *   log?: (s: string) => void, platform?: string, list?: () => object[], killPid?: (pid: number) => void }} opts
 * @returns {{ leftovers: object[], killed: boolean }}
 */
export function reapLeftoverChildren({
    rootPid = process.pid, sinceMs, marker, label, kill = process.env.CI === 'true', log = (s) => console.error(s),
    platform = process.platform, list = listProcesses, killPid = taskkillTree,
}) {
    if (platform !== 'win32' || !kill) return { leftovers: [], killed: false };
    let leftovers;
    try {
        leftovers = findLeftoverChildren(list(), { rootPid, sinceMs, marker });
    } catch (err) {
        log(`\n> leftover process reap (${label}): skipped, cannot read the process table: ${err.message}\n`);
        return { leftovers: [], killed: false };
    }
    if (!leftovers.length) return { leftovers, killed: false };
    log(`\n> ${label} left ${leftovers.length} node/PowerShell/cmd process(es) running; killing them before the next suite:\n${formatLeaks(leftovers)}\n`);
    for (const p of leftovers) killPid(p.pid);
    return { leftovers, killed: true };
}

function taskkillTree(pid) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

/** Git for Windows' usr\bin (APRA_TEST_MSYS_USR_BIN overrides it, for tests), or null. */
export function findMsysUsrBin(env = process.env) {
    if (env.APRA_TEST_MSYS_USR_BIN) return env.APRA_TEST_MSYS_USR_BIN;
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
 * is alive it maps /tmp there, never into `dir`. False when there is no Git
 * Bash or the probe gives no answer within `timeoutMs` (cannot tell: never
 * throws, never fails the run).
 */
export function msysTmpMapsInto(dir, fallbackTmp, timeoutMs = 5_000, log = (s) => console.error(s)) {
    if (process.platform !== 'win32') return false;
    try {
        const usrBin = findMsysUsrBin();
        if (!usrBin) return false;
        const env = { ...process.env, TMP: fallbackTmp, TEMP: fallbackTmp };
        delete env.TMPDIR;
        const r = spawnSync(path.join(usrBin, 'cygpath.exe'), ['-w', '/tmp'], { env, encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
        if (!r || r.error || r.status !== 0) {
            log(`\n> Git Bash leak guard: cannot tell where /tmp maps (cygpath ${r && r.error ? r.error.message : `exit ${r ? r.status : 'none'}`}); not counted\n`);
            return false;
        }
        const mapped = String(r.stdout || '').trim().toLowerCase();
        const root = path.resolve(dir).toLowerCase();
        return !!mapped && (mapped === root || mapped.startsWith(root + path.sep));
    } catch (err) {
        log(`\n> Git Bash leak guard: cannot tell where /tmp maps (${err.message}); not counted\n`);
        return false;
    }
}

/**
 * End of a sandboxed run: reap leaked MSYS processes (see reapLeakedMsys),
 * then check where Git Bash /tmp points. While it maps into the sandbox, an
 * MSYS process started with the run's TMP is alive: that is a failure
 * (`mapped`), and the sandbox is kept rather than deleted under it.
 * `quick` (a run that already failed by timeout or signal, whose suite tree
 * was killed): skip the process-table scan and bound the /tmp probe to 2 s,
 * so the guard adds at most about 2 s to that exit (typically ~0.1 s).
 * @returns {{ leaks: object[], killed: boolean, mapped: boolean }}
 */
export function reapAndCleanup({ sandbox, sinceMs, label, quick = false, log = (s) => console.error(s) }) {
    const guard = quick ? { leaks: [], killed: false } : reapLeakedMsys({ sinceMs, marker: path.basename(sandbox.root), label, log });
    const mapped = msysTmpMapsInto(sandbox.root, path.dirname(sandbox.root), quick ? 2_000 : 5_000, log);
    if (mapped) {
        log(`\n> Git Bash leak guard (${label}): Git Bash /tmp still maps into this run's temp dir, so an MSYS process ` +
            `started with the run's TMP is still alive (for example a command a test's bash backgrounded). ` +
            `Kept the test sandbox ${sandbox.root}.\n`);
    } else {
        sandbox.cleanup();
    }
    return { ...guard, mapped };
}
