import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { windowsExecutable } from '../os/windows-executable.js';

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when a process command line is an apra-fleet server: the SEA binary,
 *  or node running a dist/index.js build. */
export function isApraFleetCommandLine(cmd: string): boolean {
  return /apra-fleet/i.test(cmd) || /dist[\\/]index\.js/i.test(cmd);
}

// Non-WMI Windows reader. NtQueryInformationProcess with
// ProcessCommandLineInformation (class 60, Windows 8.1+) on a handle opened
// with only PROCESS_QUERY_LIMITED_INFORMATION works for the same user's
// processes without admin and avoids a PEB walk and the WOW64 bitness
// problem. WMI (Get-CimInstance Win32_Process) is Access denied for a key-auth
// SSH user, which is why this runs first. Prints the command line, or nothing.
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

/** The command line of a live Windows pid read without WMI, or null (no such pid, access denied, PowerShell missing). */
export function processCommandLineNative(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync(windowsExecutable('powershell.exe'), nativeArgs(pid),
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 15_000 });
    const trimmed = String(out).trim();
    return trimmed === '' ? null : trimmed;
  } catch {
    return null;
  }
}

/** The pid is interpolated only after an integer check. The script is delivered
 *  base64 (UTF-16LE) via -EncodedCommand, never as quoted -Command text. */
function nativeArgs(pid: number): string[] {
  const script = `$ProgressPreference = 'SilentlyContinue'; Add-Type -TypeDefinition @'
${NATIVE_CMDLINE_CS}
'@; $c = [FleetCmd]::Read(${pid}); if ($c) { [Console]::Out.Write($c) }`;
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

const wmiArgs = (pid: number): string[] => ['-NoProfile', '-NonInteractive', '-Command',
  `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`];
const psArgs = (pid: number): string[] => ['-p', String(pid), '-o', 'command='];

/**
 * processCommandLine() without blocking the event loop, for callers in a
 * running server: null when it cannot be read within the time limit.
 */
export async function processCommandLineAsync(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const run = (file: string, args: string[]) => new Promise<string | null>((resolve) => {
    try {
      execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 }, (err, out) => resolve(err ? null : String(out).trim() || null));
    } catch {
      resolve(null);
    }
  });
  if (process.platform !== 'win32') return run('ps', psArgs(pid));
  return await run(windowsExecutable('powershell.exe'), nativeArgs(pid)) ?? run(windowsExecutable('powershell.exe'), wmiArgs(pid));
}

function processCommandLineWmi(pid: number): string | null {
  try {
    const out = execFileSync(windowsExecutable('powershell.exe'), wmiArgs(pid),
    { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 10_000 });
    const trimmed = String(out).trim();
    return trimmed === '' ? null : trimmed;
  } catch {
    return null;
  }
}

export interface CommandLineReaders {
  platform: NodeJS.Platform;
  native: (pid: number) => string | null;
  wmi: (pid: number) => string | null;
}

/**
 * The command line of a live pid, or null when it cannot be read. On win32:
 * the non-WMI native reader first, then Get-CimInstance (WMI) only when that
 * returned null, then null. Elsewhere: `ps`. Callers fail closed on null.
 */
export function processCommandLine(
  pid: number,
  readers: CommandLineReaders = { platform: process.platform, native: processCommandLineNative, wmi: processCommandLineWmi },
): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (readers.platform === 'win32') return readers.native(pid) ?? readers.wmi(pid);
  try {
    const out = execFileSync('ps', psArgs(pid),
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 10_000 });
    const trimmed = String(out).trim();
    return trimmed === '' ? null : trimmed;
  } catch {
    return null;
  }
}

/**
 * Windows image name of a live pid from `tasklist /FI "PID eq N" /FO CSV /NH`,
 * or null when it cannot be read (no such pid, or tasklist failed).
 */
export function processImageName(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync(windowsExecutable('tasklist'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 10_000 });
    return parseTasklistImage(String(out), pid);
  } catch {
    return null;
  }
}

/** The image name from tasklist CSV output for pid, or null (e.g. the
 *  localized "INFO: No tasks are running..." line, which is not CSV). */
export function parseTasklistImage(out: string, pid: number): string | null {
  for (const line of out.split(/\r?\n/)) {
    const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (m && Number(m[2]) === pid) return m[1];
  }
  return null;
}

/** Image names an apra-fleet server runs as: the SEA binary, or node. */
export function isApraFleetImage(image: string): boolean {
  return /^(apra-fleet|node)\.exe$/i.test(image.trim());
}

export interface FleetIdentityProbes {
  platform: NodeJS.Platform;
  commandLine: (pid: number) => string | null;
  imageName: (pid: number) => string | null;
}

/**
 * GitHub #584 review: before force-killing the pid recorded in server.json,
 * confirm it is still an apra-fleet server -- pids are reused, and the port
 * owner may be a foreign app. true / false, or null when it cannot be told.
 * On Windows, when the command line is unreadable (neither the native reader nor Get-CimInstance returned
 * anything), fall back to the tasklist image name.
 */
export function isApraFleetProcess(
  pid: number,
  probes: FleetIdentityProbes = { platform: process.platform, commandLine: processCommandLine, imageName: processImageName },
): boolean | null {
  const cmd = probes.commandLine(pid);
  if (cmd !== null) return isApraFleetCommandLine(cmd);
  if (probes.platform !== 'win32') return null;
  const image = probes.imageName(pid);
  return image === null ? null : isApraFleetImage(image);
}

export async function postShutdown(url: string): Promise<void> {
  const shutdownUrl = url.replace(/\/mcp$/, '/shutdown');
  const parsed = new URL(shutdownUrl);
  // Authenticate the admin shutdown call with the same local signing key the
  // JWT service uses (~/.apra-fleet/fleet.key, mode 0o600). This is not a member
  // JWT -- it's a local-admin proof: only a process running as the same OS user
  // can read the key file, which matches the existing 127.0.0.1-only trust
  // boundary of this server. See apra-fleet-2xs.11.
  let authHeader: Record<string, string> = {};
  try {
    const { getOrCreateKey } = await import('../services/jwt.js');
    authHeader = { Authorization: `Bearer ${getOrCreateKey()}` };
  } catch {
    // If the key can't be read/created, fall through with no auth header --
    // the server will reject the request with 401, which is the safe default.
  }
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname,
        method: 'POST',
        timeout: 3000,
        headers: authHeader,
      },
      (res) => { res.resume(); resolve(); },
    );
    req.on('error', () => resolve());
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end();
  });
}
