// =============================================================================
// fleet-sprint supervisor -- process identity check before a kill
// =============================================================================
//
// A pid recorded earlier (the ledger's childPid) can be reused by an unrelated
// process once the original exits -- quickly on Windows. A signal-0 probe only
// says SOME process holds the pid. Before the supervisor kills a recorded pid
// it reads that pid's command line and requires the sprint's own
// `--run-id <sprintId>` argument (the spawner passes the ledger key as the
// child's run id). No match, or no readable command line: no kill.
//
// Command-line readers, by the OS this code runs on:
//   * Linux:   /proc/<pid>/cmdline, falling back to `ps`.
//   * Windows: a native reader without WMI -- NtQueryInformationProcess,
//              information class 60, on a PROCESS_QUERY_LIMITED_INFORMATION
//              handle, compiled with Add-Type and delivered via
//              -EncodedCommand. Same reader as the server's
//              src/utils/process-utils.ts (docs/windows-process-commandline.md);
//              this package does not import server source, so it is ported.
//   * Other (macOS, BSD): `ps -o command= -p <pid>`.
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** The argument the spawner uses to pass the sprint id to its child. */
export const RUN_ID_ARG = '--run-id';

const NATIVE_CMDLINE_CS = [
    'using System; using System.Runtime.InteropServices;',
    'public static class FleetCmd {',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);',
    '  public static string Read(int pid) {',
    '    IntPtr h = OpenProcess(0x1000, false, pid);',
    '    if (h == IntPtr.Zero) return null;',
    '    try {',
    '      int need; NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out need);',
    '      if (need <= 0 || need > 1048576) return null;',
    '      IntPtr buf = Marshal.AllocHGlobal(need);',
    '      try {',
    '        int ret; if (NtQueryInformationProcess(h, 60, buf, need, out ret) != 0) return null;',
    '        int bytes = (ushort)Marshal.ReadInt16(buf, 0);',
    '        IntPtr str = Marshal.ReadIntPtr(buf, IntPtr.Size);',
    '        return bytes == 0 ? null : Marshal.PtrToStringUni(str, bytes / 2);',
    '      } finally { Marshal.FreeHGlobal(buf); }',
    '    } finally { CloseHandle(h); }',
    '  }',
    '}',
].join('\n');

function trimmedOrNull(out) {
    const s = String(out ?? '').trim();
    return s.length > 0 ? s : null;
}

/** `ps` arguments for a pid's full command line. `-ww` lifts the column
 *  limit: a cut line would drop `--run-id` and refuse every kill. */
export function psCommandLineArgs(pid) {
    return ['-ww', '-o', 'command=', '-p', String(pid)];
}

async function readViaPs(pid, exec = execFileAsync) {
    try {
        const { stdout } = await exec('ps', psCommandLineArgs(pid), { encoding: 'utf-8', windowsHide: true, timeout: 10_000 });
        return trimmedOrNull(stdout);
    } catch {
        return null;
    }
}

async function readViaWindowsNative(pid) {
    const script = `$ProgressPreference = 'SilentlyContinue'; Add-Type -TypeDefinition @'
${NATIVE_CMDLINE_CS}
'@; $c = [FleetCmd]::Read(${pid}); if ($c) { [Console]::Out.Write($c) }`;
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    try {
        const { stdout } = await execFileAsync(powershell,
            ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
            { encoding: 'utf-8', windowsHide: true, timeout: 15_000 });
        return trimmedOrNull(stdout);
    } catch {
        return null;
    }
}

/**
 * The command line of a live pid on this machine, or null when it cannot be
 * read (no such pid, access denied, reader missing). Never uses WMI.
 * @param {number} pid
 * @param {NodeJS.Platform} [platform]
 * @param {{ execFile?: Function }} [deps] promisified execFile, for tests
 * @returns {Promise<string|null>}
 */
export async function readProcessCommandLine(pid, platform = process.platform, deps = {}) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (platform === 'win32') return readViaWindowsNative(pid);
    if (platform === 'linux') {
        try {
            const cmd = fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf-8').replace(/\0/g, ' ').trim();
            if (cmd.length > 0) return cmd;
        } catch { /* fall back to ps */ }
    }
    return readViaPs(pid, deps.execFile);
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when `commandLine` carries `arg value` (or `arg=value`) as whole
 * tokens, optionally double-quoted. `--run-id abc` never matches `abc-2`.
 * @param {string} commandLine
 * @param {string} arg
 * @param {string} value
 */
export function commandLineHasArg(commandLine, arg, value) {
    if (typeof commandLine !== 'string' || !arg || typeof value !== 'string' || value.length === 0) return false;
    const re = new RegExp(`(?:^|\\s)"?${escapeRegExp(arg)}(?:\\s+|=)"?${escapeRegExp(value)}"?(?=\\s|$)`);
    return re.test(commandLine);
}

/**
 * The live process on this machine that carries `--run-id <sprintId>`.
 * `ok: false`: the processes could not be listed, or more than one matches.
 * @param {string} sprintId
 * @param {NodeJS.Platform} [platform]
 * @param {{ execFile?: Function }} [deps]
 * @returns {Promise<{ ok: true, pid: number|null }|{ ok: false }>}
 */
export async function findSprintChild(sprintId, platform = process.platform, deps = {}) {
    const exec = deps.execFile ?? execFileAsync;
    const opts = { encoding: 'utf-8', windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 };
    let out;
    try {
        if (platform === 'win32') {
            const script = `$ProgressPreference = 'SilentlyContinue'; Add-Type -TypeDefinition @'
${NATIVE_CMDLINE_CS}
'@; foreach ($p in Get-Process) { $c = [FleetCmd]::Read($p.Id); if ($c) { [Console]::Out.WriteLine("$($p.Id) $($c -replace '[\\r\\n]', ' ')") } }; [Console]::Out.WriteLine('end')`;
            const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            ({ stdout: out } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], opts));
            if (!/^end\s*$/m.test(out)) return { ok: false };
        } else {
            ({ stdout: out } = await exec('ps', ['-A', '-ww', '-o', 'pid=,command='], opts));
        }
    } catch {
        return { ok: false };
    }
    const pids = String(out).split(/\r?\n/)
        .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
        .filter((m) => m && commandLineHasArg(m[2], RUN_ID_ARG, sprintId))
        .map((m) => Number(m[1]));
    return pids.length > 1 ? { ok: false } : { ok: true, pid: pids[0] ?? null };
}

function defaultIsAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return !!(err && err.code === 'EPERM');
    }
}

/**
 * Decide whether `pid` is still the sprint child recorded for `sprintId`.
 *   gone          -- no process holds the pid.
 *   match         -- the pid's command line carries `--run-id <sprintId>`.
 *   mismatch      -- it does not: the pid now belongs to another process.
 *   unverifiable  -- no sprint id to check against, or the command line could
 *                    not be read.
 * @param {number} pid
 * @param {{ sprintId?: string|null }} identity
 * @param {{ isAlive?: (pid: number) => boolean, readCommandLine?: (pid: number) => Promise<string|null>|string|null }} [deps]
 * @returns {Promise<{ status: 'gone'|'match'|'mismatch'|'unverifiable', message: string }>}
 */
export async function verifySprintChild(pid, identity = {}, deps = {}) {
    const isAlive = deps.isAlive ?? defaultIsAlive;
    const readCommandLine = deps.readCommandLine ?? readProcessCommandLine;
    if (!isAlive(pid)) return { status: 'gone', message: `pid ${pid} is not running` };
    const sprintId = identity && typeof identity.sprintId === 'string' ? identity.sprintId : null;
    if (!sprintId) {
        return { status: 'unverifiable', message: `pid ${pid} has no recorded sprint identity to check -- not killed; check pid ${pid} yourself` };
    }
    const cmd = await readCommandLine(pid);
    if (cmd == null) {
        if (!isAlive(pid)) return { status: 'gone', message: `pid ${pid} is not running` };
        return { status: 'unverifiable', message: `could not read the command line of pid ${pid} to confirm it is sprint ${sprintId} -- not killed; check pid ${pid} yourself` };
    }
    if (!commandLineHasArg(cmd, RUN_ID_ARG, sprintId)) {
        return { status: 'mismatch', message: `pid ${pid} is no longer sprint ${sprintId} (its command line has no ${RUN_ID_ARG} ${sprintId}; the pid was reused) -- not killed` };
    }
    return { status: 'match', message: `pid ${pid} is sprint ${sprintId}` };
}
