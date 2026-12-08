/**
 * Tests for --force flag, busy-server prompt, and unknown flag rejection (#96).
 * Uses _setSeaOverride to simulate SEA mode so the process-detection guard fires.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { execSync, execFileSync } from 'node:child_process';
import net from 'node:net';
import { runInstall, isApraFleetRunning, killApraFleet, _setSeaOverride, _setManifestOverride, _setInstallForceTimingOverride, _setServiceHealthWaitOverride, ACCESS_RESTART_NOTE } from '../src/cli/install.js';
import { SERVICE_NOTICE_PATH, showPendingServiceNotice } from '../src/services/service-notice.js';
import { _setPortHolderProbeOverride } from '../src/services/port-holder.js';
import { getServiceManager } from '../src/services/service-manager/index.js';
import { legacyTaskGuidance, WindowsServiceManager } from '../src/services/service-manager/windows.js';
import type { ServiceManager } from '../src/services/service-manager/types.js';

vi.mock('node:os', () => ({
  default: {
    homedir: vi.fn(() => '/mock/home'),
    platform: vi.fn(() => 'linux'),
  }
}));
vi.mock('node:fs');
vi.mock('node:child_process');
// node:fs is mocked and SystemRoot is absent off Windows, so pin the resolver to
// a fixed System32 (only files there exist); resolution logic stays real.
vi.mock('../src/os/windows-executable.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/os/windows-executable.js')>();
  return {
    ...actual,
    windowsExecutable: (name: string) => actual.resolveWindowsExecutable(name, {
      platform: process.platform,
      pathValue: 'C:\\Windows\\System32',
      pathext: '.EXE',
      isFile: (p: string) => /^C:\\Windows\\System32\\/i.test(p),
      systemRoot: 'C:\\Windows',
    }),
  };
});
vi.mock('../src/services/service-manager/index.js', () => ({
  getServiceManager: vi.fn(),
  gracefulStopByServerJson: vi.fn().mockResolvedValue(true),
}));

const mockHome = '/mock/home';

// Capture the real process.platform descriptor at file load to restore in afterEach blocks
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

// install --force stops servers by PID (process.kill on POSIX, taskkill /PID on
// Windows), never by process name. process.kill is ALWAYS stubbed here so no
// test can signal a real process on the host (the mocked pids are made up).
// Signal 0 (isPidAlive) reports only this test process (and `alivePids`) alive.
let killSpy: MockInstance;
let killHandler: (pid: number, sig: string) => void = () => {};
/** Every non-zero signal sent through process.kill, as "<SIG>:<pid>". */
let signalled: string[] = [];
/** Extra pids isPidAlive() reports alive (e.g. a server.json pid). */
let alivePids = new Set<number>();
/**
 * install-guard.ts runs tasklist and powershell on win32 through
 * execFileSync with an ABSOLUTE program path (windowsExecutable), never a
 * cmd.exe string. The fakes in this file answer execSync command strings, so
 * forward those two programs to the execSync fake as "<name> <args...>"
 * (e.g. "tasklist /FI ..."), asserting the program really is absolute.
 * Every other execFileSync keeps the automock's undefined result.
 */
const BRIDGED_WINDOWS_TOOLS = new Set(['tasklist', 'powershell']);
function bridgeWindowsToolsToExecSync(): void {
  vi.mocked(execFileSync).mockImplementation(((file: string, args?: readonly string[], opts?: any) => {
    const name = String(file).split(/[\\/]/).pop()!.replace(/\.exe$/i, '').toLowerCase();
    if (!BRIDGED_WINDOWS_TOOLS.has(name)) return undefined as any;
    if (!/^[A-Za-z]:[\\/]/.test(String(file))) {
      throw new Error(`${name} must be spawned by absolute path, got: ${file}`);
    }
    return execSync([name, ...(args ?? [])].join(' '), opts);
  }) as any);
}

// The fixtures use fixed "other server" pids (5678, 4321, 9999). The product
// never lists or signals its own pid, so a real worker pid equal to one of them
// (seen on a macOS runner) drops it and fails ~30 tests. Pin this process's pid
// to a value no fixture uses (forks pool: this file has its own process).
const realPidDescriptor = Object.getOwnPropertyDescriptor(process, 'pid')!;
beforeAll(() => {
  Object.defineProperty(process, 'pid', { ...realPidDescriptor, value: 424242 });
});
afterAll(() => {
  Object.defineProperty(process, 'pid', realPidDescriptor);
});

beforeEach(() => {
  bridgeWindowsToolsToExecSync();
  signalled = [];
  alivePids = new Set<number>();
  killHandler = () => {};
  killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
    const s = String(sig ?? 'SIGTERM');
    if (s === '0') {
      if (pid === process.pid || alivePids.has(pid)) return true;
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    }
    signalled.push(`${s}:${pid}`);
    killHandler(pid, s);
    return true;
  }) as any);
});
afterEach(() => {
  killSpy.mockRestore();
});
/** React to a signal the installer sends (e.g. mark the pid gone). */
function onSignal(handler: (pid: number, sig: string) => void): void {
  killHandler = handler;
}

function makeFsMock() {
  const fileState = new Map<string, string>();
  vi.mocked(fs.existsSync).mockImplementation((p: any) => {
    const ps = p.toString();
    if (ps.includes('version.json')) return true;
    if (ps.includes('hooks-config.json')) return true;
    if (fileState.has(ps)) return true;
    return false;
  });
  vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
    const ps = p.toString();
    if (fileState.has(ps)) return fileState.get(ps)!;
    if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.0' });
    if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
    return '';
  });
  vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
    fileState.set(p.toString(), content.toString());
  });
  vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
  vi.mocked(fs.chmodSync).mockImplementation(() => {});
  vi.mocked(fs.copyFileSync).mockImplementation(() => {});
}

// A working service manager with nothing registered. Without it the SEA+http
// service step fails on an unconfigured mock, which --force now reports as
// fatal (the server it stopped would otherwise be left down).
function mockNoServiceRegistered() {
  vi.mocked(getServiceManager).mockResolvedValue({
    register: vi.fn().mockResolvedValue('created'),
    unregister: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    query: vi.fn().mockResolvedValue({ installed: false, running: false }),
    isInstalled: vi.fn().mockResolvedValue(false),
  });
}

// Executable path reported for the running server. Under the mocked home's
// install prefix (BIN_DIR = <home>/.apra-fleet/bin), so the scoped guard
// (apra-fleet-1aw, src/cli/install-guard.ts) classifies it as relevant to this
// install and the guard still fires.
const runningExePath = `${mockHome}/.apra-fleet/bin/apra-fleet`;

/**
 * Answer the executable-path lookups install-guard.ts issues for a running
 * server (Linux: readlink /proc/<pid>/exe, macOS: ps -o comm=, Windows:
 * Get-Process ... "<pid>|<path>"). Returns null for unrelated commands so
 * callers can fall through to their own handling.
 */
function exeLookupResult(c: string, exePath: string = runningExePath): string | null {
  if (c.startsWith('readlink -f /proc/') || c.startsWith('ps -p ')) return `${exePath}\n`;
  if (c.startsWith('powershell')) return `5678|${exePath}\n`;
  return null;
}

// Make pgrep -x succeed (server running) on Linux, fail on others
function mockServerRunning() {
  vi.mocked(execSync).mockImplementation((cmd: any) => {
    const c = cmd.toString();
    if (c === 'pgrep -x apra-fleet') return '5678\n' as any;
    if (c.startsWith('tasklist')) return '"apra-fleet.exe","5678","Console","1","14,000 K"\n' as any;
    const exe = exeLookupResult(c);
    if (exe !== null) return exe as any;
    return '' as any;
  });
}

// Make pgrep -x throw exit 1 (no server)
function mockServerNotRunning() {
  vi.mocked(execSync).mockImplementation((cmd: any) => {
    const c = cmd.toString();
    if (c === 'pgrep -x apra-fleet') {
      throw Object.assign(new Error('no match'), { status: 1 });
    }
    return '' as any;
  });
}

describe('install --force (#96)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    mockNoServiceRegistered();
    // Simulate SEA mode so the process-detection guard runs
    _setSeaOverride(true);
    // Provide an empty manifest so loadManifest() doesn't call getSeaAsset()
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
  });

  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('no server running — installs without prompt', async () => {
    mockServerNotRunning();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none'])).resolves.toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('server running, no --force — prints error and exits 1 (Linux)', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    mockServerRunning();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runInstall(['--skill', 'none'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const errText = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(errText).toContain('apra-fleet is currently running');
    expect(errText).toContain('--force');
    expect(errText).toContain('pkill -x apra-fleet');

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('server running, no --force -- the --force hint names THIS executable, not "apra-fleet" on PATH', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const realExecPath = process.execPath;
    Object.defineProperty(process, 'execPath', { value: '/home/u/My Downloads/apra-fleet-installer-linux-x64', configurable: true, writable: true });
    mockServerRunning();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(runInstall(['--skill', 'none'])).rejects.toThrow('exit');
      const errText = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(errText).toContain(`'/home/u/My Downloads/apra-fleet-installer-linux-x64' install --skill none --force`);
      expect(errText).not.toContain('    apra-fleet install --force');
    } finally {
      Object.defineProperty(process, 'execPath', { value: realExecPath, configurable: true, writable: true });
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('server running, no --force — prints taskkill hint on Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mockServerRunning();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runInstall(['--skill', 'none'])).rejects.toThrow('exit');
    const errText = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(errText).toContain('taskkill /F /IM apra-fleet.exe');

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('server running, --force — kills server and completes install (Linux)', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    let killed = false;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (killed) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    onSignal((pid, sig) => { if (pid === 5678 && sig === 'SIGTERM') killed = true; });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force'])).resolves.toBeUndefined();
    expect(signalled).toEqual(['SIGTERM:5678']);
    const cmds = vi.mocked(execSync).mock.calls.map(c => c[0].toString());
    expect(cmds.some(c => c.startsWith('pkill'))).toBe(false);
    expect(exitSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });

  it('win32: clears apra-fleet.exe.<pid>-<ms>.uninstalling leftovers of a deferred uninstall delete, nothing else', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mockServerNotRunning();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const leftover = 'apra-fleet.exe.4321-1700000000000.uninstalling';
    vi.mocked(fs.readdirSync).mockImplementation(((p: any) => (
      /[\\/]bin$/.test(String(p)) ? [leftover, 'apra-fleet.exe', 'dolt.exe', 'notes.uninstalling'] : []
    )) as any);
    vi.mocked(fs.unlinkSync).mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none'])).resolves.toBeUndefined();
    const unlinked = vi.mocked(fs.unlinkSync).mock.calls.map(c => String(c[0]));
    expect(unlinked.some(p => p.endsWith(leftover))).toBe(true);
    expect(unlinked.some(p => /apra-fleet\.exe$|dolt\.exe$|notes\.uninstalling$/.test(p))).toBe(false);
    exitSpy.mockRestore();
  });

  it('server running, --force — kills server and completes install (Windows)', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const killCalls: string[] = [];
    let killed = false;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c.startsWith('tasklist')) {
        return killed
          ? 'INFO: No tasks are running which match the specified criteria.' as any
          : '"apra-fleet.exe","5678","Console","1","14,000 K"\n' as any;
      }
      if (c.startsWith('taskkill')) { killCalls.push(c); killed = true; return '' as any; }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force'])).resolves.toBeUndefined();
    expect(killCalls).toEqual(['taskkill /F /PID 5678']);
    expect(exitSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });

  it('--force install success message includes "Restart Claude Code"', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    let killed = false;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (killed) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    onSignal(pid => { if (pid === 5678) killed = true; });
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });

    await runInstall(['--skill', 'none', '--force']);

    expect(logLines.join('\n')).toContain('Restart Claude Code to reload the MCP server.');
  });

  it('no --force, no running server — success message does NOT include restart note', async () => {
    mockServerNotRunning();
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });

    await runInstall(['--skill', 'none']);

    expect(logLines.join('\n')).not.toContain('Restart Claude Code to reload the MCP server.');
  });

  it('unknown flag errors with non-zero exit', async () => {
    mockServerNotRunning();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runInstall(['--typo-flag'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain('Unknown option "--typo-flag"');

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe('install --force still-running after kill (apra-fleet-l7n.3.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    mockNoServiceRegistered();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  });

  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('does NOT print "Stopped running server." and surfaces a clear error when the process is still running after kill', async () => {
    // pgrep keeps reporting the server running even after killApraFleet()'s
    // SIGTERM/SIGKILL escalation (the signals are delivered but the process
    // never exits) -- the process could not be stopped.
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') return '5678\n' as any;
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force'])).rejects.toThrow('exit');

    expect(logLines.join('\n')).not.toContain('Stopped running server.');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const errText = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(errText).toContain('could not stop the running apra-fleet server');
    expect(errText).toContain('kill 5678');
    expect(errText).toContain('pkill -x apra-fleet');
    expect(signalled).toEqual(['SIGTERM:5678', 'SIGKILL:5678']);

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('complementary case: still prints "Stopped running server." when the process does stop', async () => {
    let killed = false;
    onSignal(pid => { if (pid === 5678) killed = true; });
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (killed) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force'])).resolves.toBeUndefined();

    expect(logLines.join('\n')).toContain('Stopped running server.');
    expect(exitSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });
});

describe('install --force ETXTBSY regression: survives first SIGTERM (apra-fleet-l7n.2.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    mockNoServiceRegistered();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    // Generous, deterministic timing so the poll loop gets several iterations
    // regardless of host scheduling jitter (default TEST timing is intentionally
    // tiny to keep the rest of the suite fast).
    _setInstallForceTimingOverride({ pollIntervalMs: 5, graceMs: 30, killGraceMs: 15 });
  });

  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    _setInstallForceTimingOverride(null);
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('does not copy the binary until the process is confirmed gone, and escalates to SIGKILL after the grace window', async () => {
    // Ordered trace of every observable event so we can assert relative ordering,
    // not just presence/absence.
    const seq: string[] = [];
    let sigkillIssued = false;

    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (sigkillIssued) {
          // Only reports gone once the process has been escalated against.
          seq.push('pgrep:gone');
          throw Object.assign(new Error('no match'), { status: 1 });
        }
        seq.push('pgrep:running');
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    onSignal((pid, sig) => {
      if (pid !== 5678) return;
      if (sig === 'SIGKILL') { sigkillIssued = true; seq.push('kill:sigkill'); } else seq.push('kill:term');
    });
    vi.mocked(fs.copyFileSync).mockImplementation(() => { seq.push('copyFileSync'); });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force'])).resolves.toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();

    // (2) SIGKILL escalation occurred, and only after multiple polls during the
    // graceful-SIGTERM window -- not a single check followed by a fixed sleep.
    const runningPollsBeforeEscalation = seq.slice(0, seq.indexOf('kill:sigkill')).filter(s => s === 'pgrep:running').length;
    expect(seq).toContain('kill:term');
    expect(seq).toContain('kill:sigkill');
    expect(runningPollsBeforeEscalation).toBeGreaterThan(1);

    // (1) The binary copy never happens while isApraFleetRunning() would still
    // report true -- it only happens after the last observed check reported gone.
    const copyIdx = seq.indexOf('copyFileSync');
    const lastRunningIdx = seq.lastIndexOf('pgrep:running');
    const sigkillIdx = seq.indexOf('kill:sigkill');
    expect(copyIdx).toBeGreaterThan(-1);
    expect(copyIdx).toBeGreaterThan(lastRunningIdx);
    expect(copyIdx).toBeGreaterThan(sigkillIdx);

    exitSpy.mockRestore();
  });
});

describe('isApraFleetRunning / killApraFleet helpers (#96)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('isApraFleetRunning returns true when pgrep finds a different PID (Linux)', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.mocked(execSync).mockReturnValue('5678\n' as any);
    expect(isApraFleetRunning()).toBe(true);
  });

  it('isApraFleetRunning returns false when pgrep finds only the current PID (Linux)', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.mocked(execSync).mockReturnValue(`${process.pid}\n` as any);
    expect(isApraFleetRunning()).toBe(false);
  });

  it('isApraFleetRunning returns false when pgrep exits non-zero (Linux)', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.mocked(execSync).mockImplementation(() => { throw Object.assign(new Error('no match'), { status: 1 }); });
    expect(isApraFleetRunning()).toBe(false);
  });

  it('isApraFleetRunning returns true when tasklist CSV contains a different PID (Windows)', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.mocked(execSync).mockReturnValue('"apra-fleet.exe","5678","Console","1","14,000 K"' as any);
    expect(isApraFleetRunning()).toBe(true);
  });

  it('isApraFleetRunning returns false when tasklist CSV contains only the current PID (Windows)', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.mocked(execSync).mockReturnValue(`"apra-fleet.exe","${process.pid}","Console","1","14,000 K"` as any);
    expect(isApraFleetRunning()).toBe(false);
  });

  it('isApraFleetRunning falls back to Get-Process when tasklist fails (WMI refused over SSH) (Windows)', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c.startsWith('tasklist')) throw Object.assign(new Error('ERROR: Access denied'), { status: 1 });
      if (c.startsWith('powershell')) return '5678|C:\\Users\\u\\.apra-fleet\\bin\\apra-fleet.exe\r\n' as any;
      return '' as any;
    });
    expect(isApraFleetRunning()).toBe(true);
  });

  it('getRunningApraFleetProcesses falls back to Get-Process (pid + path) when tasklist fails (Windows)', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c.startsWith('tasklist')) throw Object.assign(new Error('ERROR: Access denied'), { status: 1 });
      if (c.startsWith('powershell')) return '5678|C:\\Users\\u\\.apra-fleet\\bin\\apra-fleet.exe\r\n' as any;
      return '' as any;
    });
    const { getRunningApraFleetProcesses } = await import('../src/cli/install-guard.js');
    expect(getRunningApraFleetProcesses()).toEqual([{ pid: 5678, exePath: 'C:\\Users\\u\\.apra-fleet\\bin\\apra-fleet.exe' }]);
  });

  describe('the live server.json pid of this data dir (Windows, tasklist sees nothing)', () => {
    const LIVE = 6789;
    let prevRead: ((...a: any[]) => any) | undefined;
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      alivePids.add(LIVE);
      prevRead = vi.mocked(fs.readFileSync).getMockImplementation();
      vi.mocked(fs.readFileSync).mockImplementation(((p: any, ...rest: any[]) => {
        if (p.toString().includes('server.json')) return JSON.stringify({ pid: LIVE, url: 'http://127.0.0.1:7523/mcp' });
        return prevRead ? prevRead(p, ...rest) : undefined;
      }) as any);
    });
    afterEach(() => {
      if (prevRead) vi.mocked(fs.readFileSync).mockImplementation(prevRead as any);
      else vi.mocked(fs.readFileSync).mockReset();
    });
    const commandLine = (line: string) => vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c.startsWith('tasklist')) return 'INFO: No tasks are running which match the specified criteria.' as any;
      if (c.startsWith('powershell')) return line as any;
      return '' as any;
    });

    it('counts when its command line is apra-fleet', () => {
      commandLine('"C:\\Users\\u\\.apra-fleet\\bin\\apra-fleet.exe" --transport http');
      expect(isApraFleetRunning()).toBe(true);
    });

    it('does not count a stale server.json whose pid now belongs to another program', () => {
      commandLine('C:\\Windows\\System32\\notepad.exe');
      expect(isApraFleetRunning()).toBe(false);
    });
  });

  it('isApraFleetRunning returns false when tasklist finds no match (Windows)', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.mocked(execSync).mockReturnValue('INFO: No tasks are running which match the specified criteria.' as any);
    expect(isApraFleetRunning()).toBe(false);
  });

  it('killApraFleet signals exactly the given pids on Linux, never by name and never itself', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const calls: string[] = [];
    vi.mocked(execSync).mockImplementation((cmd: any) => { calls.push(cmd.toString()); return '' as any; });
    killApraFleet([5678, String(process.pid), '4321'], 'SIGKILL');
    expect(signalled).toEqual(['SIGKILL:5678', 'SIGKILL:4321']);
    expect(calls).toEqual([]);
  });

  it('killApraFleet uses taskkill /PID per pid on Windows, never /IM and never itself', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const calls: string[] = [];
    vi.mocked(execSync).mockImplementation((cmd: any) => { calls.push(cmd.toString()); return '' as any; });
    killApraFleet([5678, process.pid]);
    expect(calls).toEqual(['taskkill /F /PID 5678']);
    expect(signalled).toEqual([]);
  });

  it('killApraFleet ignores a pid that already exited', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    onSignal(() => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); });
    expect(() => killApraFleet([5678])).not.toThrow();
  });
});

// --- apra-fleet-1aw: the guard is scoped to THIS install, not to the OS-global
// process name. An apra-fleet server that is neither recorded live in the data
// dir being targeted nor running from the install prefix being written must not
// block the install (that is what made ci.yml's clean-temp-prefix install step
// unreplayable on any box already running a fleet server).
describe('install running-server guard is scoped to the install target (apra-fleet-1aw)', () => {
  const originalDataDir = process.env.APRA_FLEET_DATA_DIR;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    mockNoServiceRegistered();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    delete process.env.APRA_FLEET_DATA_DIR;
  });

  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    if (originalDataDir === undefined) delete process.env.APRA_FLEET_DATA_DIR;
    else process.env.APRA_FLEET_DATA_DIR = originalDataDir;
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  /** Running server whose executable lives at `exePath` (Linux shape). */
  function mockUnrelatedServerRunning(exePath: string) {
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') return '5678\n' as any;
      const exe = exeLookupResult(c, exePath);
      if (exe !== null) return exe as any;
      return '' as any;
    });
  }

  it('unrelated running server (different data dir AND different prefix) — install completes without --force and without killing it', async () => {
    // No server.json in the targeted data dir, and the running binary lives
    // outside the install prefix: nothing to do with this install.
    mockUnrelatedServerRunning('/opt/other-prefix/bin/apra-fleet');
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none'])).resolves.toBeUndefined();

    expect(exitSpy).not.toHaveBeenCalled();
    const log = logLines.join('\n');
    expect(log).toContain('unrelated apra-fleet server');
    expect(log).toContain('5678');
    expect(log).not.toContain('Stopped running server.');
    // The unrelated server was never signalled.
    const cmds = vi.mocked(execSync).mock.calls.map(c => c[0].toString());
    expect(cmds).not.toContain('pkill -x apra-fleet');
    expect(cmds).not.toContain('pkill -9 -x apra-fleet');
    expect(signalled).toEqual([]);

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('running server whose executable path cannot be resolved is treated as unrelated (never silently reinstates the global refusal)', async () => {
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') return '5678\n' as any;
      return '' as any; // readlink yields nothing
    });
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none'])).resolves.toBeUndefined();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(logLines.join('\n')).toContain('executable path could not be determined');

    exitSpy.mockRestore();
  });

  it('live server recorded in the SAME data dir — guard still fires with the existing error and exit 1', async () => {
    mockUnrelatedServerRunning('/opt/other-prefix/bin/apra-fleet');
    // server.json in the targeted data dir records a live pid (this process).
    const prevRead = vi.mocked(fs.readFileSync).getMockImplementation()!;
    vi.mocked(fs.readFileSync).mockImplementation((p: any, ...rest: any[]) => {
      const ps = p.toString();
      if (ps.includes('server.json')) {
        return JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:9999/mcp' }) as any;
      }
      return prevRead(p, ...rest);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none'])).rejects.toThrow('exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const errText = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(errText).toContain('apra-fleet is currently running');
    expect(errText).toContain('recorded live in the data dir');

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('running server whose executable is under the install prefix — guard still fires even when the data dirs differ', async () => {
    process.env.APRA_FLEET_DATA_DIR = '/tmp/some-isolated-data-dir';
    mockUnrelatedServerRunning(`${mockHome}/.apra-fleet/bin/apra-fleet`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none'])).rejects.toThrow('exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const errText = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(errText).toContain('apra-fleet is currently running');
    expect(errText).toContain('inside the install prefix being written');

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('a sibling prefix that merely shares a name prefix does not count as "under" the install prefix', async () => {
    mockUnrelatedServerRunning(`${mockHome}/.apra-fleet/bin-old/apra-fleet`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none'])).resolves.toBeUndefined();
    expect(exitSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });
});

// apra-fleet-3swo.29: regression coverage for the --force service-aware stop
// fix (apra-fleet-3swo.22, commit 3216608d). Signalling the server (now by
// pid, apra-fleet-b4g.72) is what a launchd/systemd-supervised server just
// relaunches under a new pid -- the fix stops the registered SERVICE first
// (graceful exit, no relaunch) and only falls back to signalling the relevant
// pids when nothing is registered.
//
// One-line revert used to confirm cases (a), (b) and (d) below fail without
// the fix (case (c) keeps passing since it is the historical fallback path):
// in src/cli/install.ts, change
//   guardServiceMgr = await registeredServiceManager();
// to
//   guardServiceMgr = null;
// Verified manually: with that one-line change, (a) fails because `stop` is
// never called and `pkill -x apra-fleet` is issued instead (assertion
// `expect(stop).toHaveBeenCalledTimes(1)` fails: "Number of calls: 0"); (b)
// fails because `start` is never called and no "Restart command:"/"Restarted
// the registered service." text is printed; (d) fails because the relaunch
// is never detected -- the code falls into the plain
// "could not stop the running apra-fleet server" branch instead of the
// RELAUNCHED branch, so `expect(errText).toContain('RELAUNCHED')` fails.
describe('install --force service-aware stop (apra-fleet-3swo.22)', () => {
  function makeFakeServiceManager(overrides: Partial<ServiceManager> = {}): ServiceManager {
    return {
      register: vi.fn().mockResolvedValue(undefined),
      unregister: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue({ installed: false, running: false }),
      isInstalled: vi.fn().mockResolvedValue(false),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    mockNoServiceRegistered();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    // Default: no service registered -- matches the historical fallback
    // behaviour unless a case below overrides it.
    vi.mocked(getServiceManager).mockResolvedValue(makeFakeServiceManager());
  });

  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('(a) service registered and running -- stop() is invoked before any pkill/taskkill, and install completes', async () => {
    const callOrder: string[] = [];
    let serviceStopped = false;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (serviceStopped) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    onSignal((pid, sig) => { callOrder.push(`${sig}:${pid}`); });
    const stop = vi.fn().mockImplementation(async () => { callOrder.push('service:stop'); serviceStopped = true; });
    vi.mocked(getServiceManager).mockResolvedValue(makeFakeServiceManager({ isInstalled: vi.fn().mockResolvedValue(true), stop }));

    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force'])).resolves.toBeUndefined();

    expect(stop).toHaveBeenCalledTimes(1);
    // No pkill/taskkill call ever happened -- the service stop alone made the
    // process disappear, so callOrder contains only the stop call.
    expect(callOrder).toEqual(['service:stop']);
    expect(logLines.join('\n')).toContain('Stopped running server.');
    expect(exitSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });

  it('(b) service registered -- is started again after the binary copy (non-serviceStep transport)', async () => {
    let serviceStopped = false;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (serviceStopped) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    const stop = vi.fn().mockImplementation(async () => { serviceStopped = true; });
    const start = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getServiceManager).mockResolvedValue(makeFakeServiceManager({ isInstalled: vi.fn().mockResolvedValue(true), stop, start }));

    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    // stdio transport => serviceStep is false, so the immediate
    // guardServiceMgr.start() restart branch runs right after the binary
    // copy instead of waiting for the later register-and-start step.
    await expect(runInstall(['--skill', 'none', '--force', '--transport', 'stdio'])).resolves.toBeUndefined();

    expect(start).toHaveBeenCalledTimes(1);
    const log = logLines.join('\n');
    expect(log).toContain('Restart command:');
    expect(log).toContain('Restarted the registered service.');
    expect(exitSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });

  it('(c) no service registered -- falls back to killApraFleet unchanged, service manager stop/start never called', async () => {
    let killed = false;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (killed) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    onSignal(pid => { if (pid === 5678) killed = true; });
    const fakeMgr = makeFakeServiceManager(); // isInstalled resolves false by default
    vi.mocked(getServiceManager).mockResolvedValue(fakeMgr);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    // stdio transport keeps serviceStep false, so the unrelated final
    // register-and-start step (which runs unconditionally under HTTP
    // transport, independent of --force) never fires and can't muddy this
    // assertion about the guard path specifically.
    await expect(runInstall(['--skill', 'none', '--force', '--transport', 'stdio'])).resolves.toBeUndefined();

    expect(signalled).toEqual(['SIGTERM:5678']);
    expect(fakeMgr.stop).not.toHaveBeenCalled();
    expect(fakeMgr.start).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();

    exitSpy.mockRestore();
  });

  it('(d) launchd relaunch: pid changes after stop -- reports RELAUNCH distinctly and exits 1 without further signalling', async () => {
    let stopped = false;
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') return (stopped ? '9999\n' : '5678\n') as any;
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    });
    const stop = vi.fn().mockImplementation(async () => { stopped = true; });
    vi.mocked(getServiceManager).mockResolvedValue(makeFakeServiceManager({ isInstalled: vi.fn().mockResolvedValue(true), stop }));

    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force'])).rejects.toThrow('exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const errText = errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(errText).toContain('RELAUNCHED');
    expect(errText).toContain('5678');
    expect(errText).toContain('now 9999');
    expect(stop).toHaveBeenCalledTimes(1);
    // Signalling is deliberately skipped once a pid change proves a
    // supervisor relaunch, not a refusal to die.
    expect(signalled).toEqual([]);

    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

// apra-fleet-b4g.72: install --force stops by PID only. The member upgrade runs
// the installer as <home>/.apra-fleet/staging/apra-fleet -- a process NAMED
// apra-fleet -- so the old name-based kill (pkill -x apra-fleet) terminated the
// installer itself (exit 143), and also every unrelated apra-fleet server of
// the same user. Only the pids relevant to this install may be signalled.
describe('install --force stops only the relevant pids, never itself or unrelated servers', () => {
  const RELEVANT = 5678;
  const UNRELATED = 7777;
  const stagingExe = `${mockHome}/.apra-fleet/staging/apra-fleet`;
  const unrelatedExe = '/opt/other-prefix/bin/apra-fleet';
  const originalDataDir = process.env.APRA_FLEET_DATA_DIR;

  function exeFor(pid: number): string | null {
    if (pid === RELEVANT) return runningExePath; // under BIN_DIR
    if (pid === UNRELATED) return unrelatedExe;
    if (pid === process.pid) return stagingExe;
    return null;
  }

  /**
   * A process table holding the installer itself (process.pid, named
   * apra-fleet), the relevant server and an unrelated server of the same
   * user. Signals remove a pid from `alive`; pgrep/tasklist and the
   * executable lookups answer from it. A name-based kill throws.
   */
  function processTable(alive: Set<number>) {
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (alive.size === 0) throw Object.assign(new Error('no match'), { status: 1 });
        return [...alive].map(p => `${p}\n`).join('') as any;
      }
      if (c.startsWith('tasklist')) {
        return [...alive].map(p => `"apra-fleet.exe","${p}","Console","1","14,000 K"\n`).join('') as any;
      }
      const proc = c.match(/^readlink -f \/proc\/(\d+)\/exe$/);
      if (proc) return `${exeFor(Number(proc[1])) ?? ''}\n` as any;
      if (c.startsWith('powershell')) {
        return [...alive].map(p => `${p}|${exeFor(p) ?? ''}\n`).join('') as any;
      }
      const tk = c.match(/^taskkill \/F \/PID (\d+)$/);
      if (tk) { alive.delete(Number(tk[1])); return '' as any; }
      if (c.startsWith('pkill') || c.includes('/IM ')) throw new Error(`name-based kill issued: ${c}`);
      return '' as any;
    });
    onSignal(pid => { alive.delete(pid); });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    mockNoServiceRegistered();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    delete process.env.APRA_FLEET_DATA_DIR;
  });

  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    if (originalDataDir === undefined) delete process.env.APRA_FLEET_DATA_DIR;
    else process.env.APRA_FLEET_DATA_DIR = originalDataDir;
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('Linux: the installer named apra-fleet survives, the unrelated server is not signalled, the relevant pid is stopped', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const alive = new Set([process.pid, RELEVANT, UNRELATED]);
    processTable(alive);
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force', '--transport', 'stdio'])).resolves.toBeUndefined();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(signalled).toEqual([`SIGTERM:${RELEVANT}`]);
    expect(alive.has(process.pid)).toBe(true);
    expect(alive.has(UNRELATED)).toBe(true);
    expect(logLines.join('\n')).toContain('Stopped running server.');
    const cmds = vi.mocked(execSync).mock.calls.map(c => c[0].toString());
    expect(cmds.some(c => c.startsWith('pkill'))).toBe(false);

    exitSpy.mockRestore();
  });

  it('Linux, registered service (the member upgrade shape): an unrelated server still running neither blocks nor gets signalled', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const alive = new Set([process.pid, RELEVANT, UNRELATED]);
    processTable(alive);
    const stop = vi.fn().mockImplementation(async () => { alive.delete(RELEVANT); });
    vi.mocked(getServiceManager).mockResolvedValue({
      register: vi.fn().mockResolvedValue('created'),
      unregister: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      stop,
      query: vi.fn().mockResolvedValue({ installed: true, running: true }),
      isInstalled: vi.fn().mockResolvedValue(true),
    });
    const logLines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force', '--transport', 'stdio'])).resolves.toBeUndefined();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(signalled).toEqual([]);
    expect(alive.has(process.pid)).toBe(true);
    expect(alive.has(UNRELATED)).toBe(true);
    const log = logLines.join('\n');
    expect(log).toContain('Registered service detected');
    expect(log).toContain('Stopped running server.');

    exitSpy.mockRestore();
  });

  it('Windows: taskkill /PID for the relevant pid only -- never /IM, never the installer, never the unrelated server', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const alive = new Set([process.pid, RELEVANT, UNRELATED]);
    processTable(alive);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force', '--transport', 'stdio'])).resolves.toBeUndefined();

    expect(exitSpy).not.toHaveBeenCalled();
    const kills = vi.mocked(execSync).mock.calls.map(c => c[0].toString()).filter(c => c.startsWith('taskkill'));
    expect(kills).toEqual([`taskkill /F /PID ${RELEVANT}`]);
    expect(alive.has(process.pid)).toBe(true);
    expect(alive.has(UNRELATED)).toBe(true);

    exitSpy.mockRestore();
  });

  it('a live server recorded in the targeted data dir is stopped by its pid even when it runs from outside the prefix', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const DATA_DIR_PID = UNRELATED; // runs from unrelatedExe, outside the prefix
    const alive = new Set([process.pid, DATA_DIR_PID]);
    processTable(alive);
    alivePids.add(DATA_DIR_PID);
    onSignal(pid => { alive.delete(pid); alivePids.delete(pid); });
    const prevRead = vi.mocked(fs.readFileSync).getMockImplementation()!;
    vi.mocked(fs.readFileSync).mockImplementation((p: any, ...rest: any[]) => {
      if (p.toString().includes('server.json')) return JSON.stringify({ pid: DATA_DIR_PID }) as any;
      return prevRead(p, ...rest);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill', 'none', '--force', '--transport', 'stdio'])).resolves.toBeUndefined();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(signalled).toEqual([`SIGTERM:${DATA_DIR_PID}`]);
    expect(alive.has(process.pid)).toBe(true);

    exitSpy.mockRestore();
  });
});

// Reused elevated legacy task that refuses /run during install --force: the
// user must get the legacy-task guidance (elevated schtasks /delete, then
// install --force), not "Start it with: apra-fleet start", which would hit
// the same refusal.
describe('install --force over a reused elevated task that refuses run', () => {
  let serviceStopped = false;
  function fakeMgr(overrides: Partial<ServiceManager> = {}): ServiceManager {
    return {
      register: vi.fn().mockResolvedValue('reused'),
      unregister: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockRejectedValue(new Error('schtasks /run /tn ApraFleet failed: ERROR: Access is denied.')),
      stop: vi.fn().mockImplementation(async () => { serviceStopped = true; }),
      query: vi.fn().mockResolvedValue({ installed: true, running: false }),
      isInstalled: vi.fn().mockResolvedValue(true),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    // A server is running until the registered service is stopped.
    serviceStopped = false;
    vi.mocked(execSync).mockImplementation(((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (serviceStopped) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    }) as any);
  });
  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    vi.restoreAllMocks();
  });

  async function installAndCapture(mgr: ServiceManager): Promise<string> {
    vi.mocked(getServiceManager).mockResolvedValue(mgr);
    const lines: string[] = [];
    const grab = (...a: unknown[]) => { lines.push(a.join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(grab);
    vi.spyOn(console, 'warn').mockImplementation(grab);
    vi.spyOn(console, 'error').mockImplementation(grab);
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as any);
    await runInstall(['--skill', 'none', '--force']).catch(() => {});
    return lines.join('\n');
  }

  const GUIDANCE = legacyTaskGuidance(['elevated']);

  it('prints the legacy-task guidance, not "Start it with: apra-fleet start"', async () => {
    const out = await installAndCapture(fakeMgr({
      legacyGuidance: vi.fn().mockReturnValue(GUIDANCE),
    }));
    expect(GUIDANCE).toContain("'apra-fleet stop' cannot disable the task");
    expect(out).toContain(GUIDANCE);
    expect(out).toContain('schtasks /delete /tn ApraFleet /f');
    expect(out).toContain('install --force');
    expect(out).not.toContain('Start it with:\n    apra-fleet start');
  });

  it('guidance printed by register() on reuse is not printed a second time when /run is then refused', async () => {
    const warn = (...a: unknown[]) => console.warn(...a);
    const out = await installAndCapture(fakeMgr({
      register: vi.fn().mockImplementation(async () => { warn(GUIDANCE); return 'reused'; }),
      legacyGuidance: vi.fn().mockReturnValue(GUIDANCE),
      legacyGuidanceShown: vi.fn().mockReturnValue(true),
    }));
    expect(out.split(GUIDANCE).length - 1).toBe(1);
    expect(out).toContain('follow the steps printed above');
    expect(out).not.toContain('Start it with:\n    apra-fleet start');
  });

  // End to end with the REAL WindowsServiceManager (only schtasks is faked):
  // stop (disable refused) -> register (create refused, task reused) -> start
  // (/run refused). The legacy guidance must appear exactly once in the whole
  // install output and the sticky-stop sentence never.
  describe('real WindowsServiceManager over an elevated legacy task', () => {
    const LEGACY_XML = [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      '  <Principals><Principal id="Author"><UserId>S-1-5-21-1-2-3-1001</UserId>',
      '    <LogonType>InteractiveToken</LogonType></Principal></Principals>',
      '  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy></Settings>',
      '  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>',
      '  <Actions Context="Author"><Exec><Command>C:\\x\\apra-fleet-service.bat</Command></Exec></Actions>',
      '</Task>',
    ].join('\r\n');
    const STICKY = "A stop made with 'apra-fleet stop' still holds";
    const count = (hay: string, needle: string) => hay.split(needle).length - 1;

    function realMgr(): WindowsServiceManager {
      const schtasks = (args: string[]): string => {
        if (args[0] === '/query') return args.includes('/xml') ? LEGACY_XML : 'ApraFleet';
        throw new Error(`Command failed: schtasks ${args[0]}\r\nERROR: Access is denied.`);
      };
      const mgr = new WindowsServiceManager(schtasks, 'C:\\x\\apra-fleet-service.bat', {
        runReg: () => '', env: { USERDOMAIN: 'H', USERNAME: 'u' }, probeWsh: () => true,
        stoppedByUser: () => false, noticePath: '/mock/notice.json', interactive: () => true,
      });
      const realStop = mgr.stop.bind(mgr);
      mgr.stop = async (o) => { serviceStopped = true; return realStop(o); };
      return mgr;
    }

    it('install --force prints the guidance exactly once and no sticky-stop text', async () => {
      const out = await installAndCapture(realMgr());
      expect(count(out, 'schtasks /delete /tn ApraFleet /f')).toBe(1);
      expect(count(out, "'apra-fleet stop' cannot disable the task")).toBe(1);
      expect(out).not.toContain(STICKY);
    });
  });

  it('other start failures (no legacy problem) keep the plain restart hint', async () => {
    const out = await installAndCapture(fakeMgr({ legacyGuidance: vi.fn().mockReturnValue(null) }));
    expect(out).toContain('Start it with:');
    expect(out).not.toContain('scheduled task was registered by an older apra-fleet');
  });
});

describe('install --force stop and restart messages match the real outcome (apra-fleet-wg3h)', () => {
  let serviceStopped = false;
  function mgrWith(stop: ServiceManager['stop']): ServiceManager {
    return {
      register: vi.fn().mockResolvedValue('created'),
      unregister: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      stop,
      query: vi.fn().mockResolvedValue({ installed: true, running: false }),
      isInstalled: vi.fn().mockResolvedValue(true),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    serviceStopped = false;
    vi.mocked(execSync).mockImplementation(((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (serviceStopped) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    }) as any);
  });
  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    vi.restoreAllMocks();
  });

  async function installAndCapture(mgr: ServiceManager): Promise<string> {
    vi.mocked(getServiceManager).mockResolvedValue(mgr);
    const lines: string[] = [];
    const grab = (...a: unknown[]) => { lines.push(a.join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(grab);
    vi.spyOn(console, 'warn').mockImplementation(grab);
    vi.spyOn(console, 'error').mockImplementation(grab);
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as any);
    await runInstall(['--skill', 'none', '--force']).catch(() => {});
    return lines.join('\n');
  }

  it('unverified pid that did not exit: no "Stopped running server.", names the pid, and stop is told it is install', async () => {
    alivePids.add(5678);
    const stop = vi.fn().mockImplementation(async () => { serviceStopped = true; return false; });
    const out = await installAndCapture(mgrWith(stop));
    expect(stop).toHaveBeenCalledWith({ reason: 'install' });
    expect(out).not.toContain('Stopped running server.');
    expect(out).toMatch(/pid 5678 is still running/);
    expect(out).toContain('not force-killed');
  });

  it('unverified pid that has since exited: does not claim it is still running', async () => {
    // alivePids stays empty: pid 5678 is gone by the time install looks.
    const stop = vi.fn().mockImplementation(async () => { serviceStopped = true; return false; });
    const out = await installAndCapture(mgrWith(stop));
    expect(out).not.toMatch(/is still running/);
    expect(out).toContain('Stopped running server.');
  });

  it('genuine clean stop still prints "Stopped running server."', async () => {
    const stop = vi.fn().mockImplementation(async () => { serviceStopped = true; return true; });
    const out = await installAndCapture(mgrWith(stop));
    expect(out).toContain('Stopped running server.');
    expect(out).not.toMatch(/is still running/);
  });

  it('service the final step restarts: no unconditional restart-command line, fallback framing, summary says running', async () => {
    _setServiceHealthWaitOverride(async () => true);
    const stop = vi.fn().mockImplementation(async () => { serviceStopped = true; return true; });
    const out = await installAndCapture(mgrWith(stop));
    expect(out).not.toContain('stopped by --force. Restart command:');
    expect(out).toContain('the final install step re-registers and starts it');
    expect(out).toContain('Only if a later step fails');
    expect(out).toMatch(/Service:\s+registered and running/);
  });
});

// An update-driven install --force that rewrote the MCP registrations but then
// exits early must still leave the restart-sessions notice pending, so the next
// status/start/update (which all call showPendingServiceNotice) prints it once.
describe('access restart notice survives the early install exits', () => {
  let serviceStopped = false;
  let lines: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    _setSeaOverride(true);
    _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    serviceStopped = false;
    lines = [];
  });
  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    _setPortHolderProbeOverride(null);
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    vi.restoreAllMocks();
  });

  async function install(mgr: ServiceManager, args: string[]): Promise<void> {
    vi.mocked(getServiceManager).mockResolvedValue(mgr);
    const grab = (...a: unknown[]) => { lines.push(a.join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(grab);
    vi.spyOn(console, 'warn').mockImplementation(grab);
    vi.spyOn(console, 'error').mockImplementation(grab);
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as any);
    await runInstall(args).catch(() => {});
  }

  function pendingNotice(): { text: string; shownAt?: string } {
    return JSON.parse(String(fs.readFileSync(SERVICE_NOTICE_PATH, 'utf8')));
  }

  function printedByNextVerbs(): number {
    lines = [];
    showPendingServiceNotice();
    showPendingServiceNotice();
    return lines.filter(l => l.includes(ACCESS_RESTART_NOTE)).length;
  }

  for (const tty of [false, true]) {
    it(`successful install (stdout ${tty ? 'a console' : 'detached'}): notice ${tty ? 'recorded as shown' : 'pending, printed once'}`, async () => {
      mockServerNotRunning();
      _setServiceHealthWaitOverride(async () => true);
      const prevTty = process.stdout.isTTY;
      Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true, writable: true });
      try {
        await install({
          register: vi.fn().mockResolvedValue('created'),
          unregister: vi.fn().mockResolvedValue(undefined),
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          query: vi.fn().mockResolvedValue({ installed: false, running: false }),
          isInstalled: vi.fn().mockResolvedValue(false),
        }, ['--skill', 'none']);
      } finally {
        Object.defineProperty(process.stdout, 'isTTY', { value: prevTty, configurable: true, writable: true });
        _setServiceHealthWaitOverride(null);
      }
      expect(process.exit).not.toHaveBeenCalled();
      const n = pendingNotice();
      expect(n.text).toContain(ACCESS_RESTART_NOTE);
      expect(Boolean(n.shownAt)).toBe(tty);
      expect(printedByNextVerbs()).toBe(tty ? 0 : 1);
    });
  }

  it('service start refused under --force (exit 1): the notice is pending and printed once', async () => {
    vi.mocked(execSync).mockImplementation(((cmd: any) => {
      const c = cmd.toString();
      if (c === 'pgrep -x apra-fleet') {
        if (serviceStopped) throw Object.assign(new Error('no match'), { status: 1 });
        return '5678\n' as any;
      }
      const exe = exeLookupResult(c);
      if (exe !== null) return exe as any;
      return '' as any;
    }) as any);
    await install({
      register: vi.fn().mockResolvedValue('reused'),
      unregister: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockRejectedValue(new Error('schtasks /run /tn ApraFleet failed: ERROR: Access is denied.')),
      stop: vi.fn().mockImplementation(async () => { serviceStopped = true; }),
      query: vi.fn().mockResolvedValue({ installed: true, running: false }),
      isInstalled: vi.fn().mockResolvedValue(true),
    }, ['--skill', 'none', '--force']);
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(lines.join('\n')).toContain('the server is NOT running');
    const n = pendingNotice();
    expect(n.text).toContain(ACCESS_RESTART_NOTE);
    expect(n.shownAt).toBeUndefined();
    expect(printedByNextVerbs()).toBe(1);
  });

  it('port held by another user (early return): the notice is pending and printed once', async () => {
    mockServerNotRunning();
    // Hold a real port and point this install at it, held by "another user".
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', () => resolve()));
    const port = (holder.address() as net.AddressInfo).port;
    const prevPort = process.env.APRA_FLEET_PORT;
    process.env.APRA_FLEET_PORT = String(port);
    _setPortHolderProbeOverride(async () => ({ otherUser: true }));
    const register = vi.fn().mockResolvedValue('created');
    try {
      await install({
        register,
        unregister: vi.fn().mockResolvedValue(undefined),
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        query: vi.fn().mockResolvedValue({ installed: false, running: false }),
        isInstalled: vi.fn().mockResolvedValue(false),
      }, ['--skill', 'none']);
    } finally {
      if (prevPort === undefined) delete process.env.APRA_FLEET_PORT; else process.env.APRA_FLEET_PORT = prevPort;
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
    const exitCode = process.exitCode;
    process.exitCode = 0;
    expect(register).not.toHaveBeenCalled();
    expect(exitCode).toBe(1);
    const n = pendingNotice();
    expect(n.text).toContain(ACCESS_RESTART_NOTE);
    expect(n.shownAt).toBeUndefined();
    expect(printedByNextVerbs()).toBe(1);
  });
});

// Regression test for process.platform restoration (apra-fleet-0nd3.2)
describe('process.platform is properly restored after test override (apra-fleet-0nd3.2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    makeFsMock();
    mockNoServiceRegistered();
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
  });

  it('A: overrides process.platform to a value different from the real one', () => {
    // Choose an override platform different from the real one
    const overridePlatform = process.platform !== 'win32' ? 'win32' : 'linux';
    Object.defineProperty(process, 'platform', { value: overridePlatform, configurable: true });
    expect(process.platform).toBe(overridePlatform);
  });

  it('B: verifies process.platform is restored to the real value', () => {
    // This test runs after A and should see the real platform restored
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    expect(descriptor).toEqual(realPlatform);
    expect(process.platform).toBe(realPlatform?.value);
  });
});
