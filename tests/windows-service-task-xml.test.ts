/**
 * GitHub #585 recovery: the Windows user-level task definition and its
 * lifecycle. A standard (non-admin) user can only register a task whose
 * LogonTrigger is scoped to their own account, so register() writes a UTF-16
 * task XML and runs schtasks /create /xml; a repeating TimeTrigger revives a
 * dead server (Task Scheduler's RestartOnFailure never fires for a killed or
 * non-zero-exit process); stop disables the task so the trigger cannot undo
 * a deliberate stop; start re-enables it; HKCU Run is the last resort.
 *
 * Everything goes through injected runners -- no real schtasks/reg call, no
 * scheduled task, no registry write. The wrapper and XML land in a temp dir.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { mockGracefulStop, order } = vi.hoisted(() => ({
  mockGracefulStop: vi.fn<(fallback?: (pid: number) => void) => Promise<boolean>>(),
  order: [] as string[],
}));
// Host-independent: windowsExecutable resolves to a fixed absolute System32 path (as it does on win32).
vi.mock('../src/os/windows-executable.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/os/windows-executable.js')>()),
  windowsExecutable: (name: string) => `C:/Windows/System32/${name.replace(/\.exe$/i, '')}.exe`,
}));
vi.mock('../src/services/service-manager/index.js', () => ({
  gracefulStopByServerJson: mockGracefulStop,
}));
// Never touch the real data dir's backoff file from a unit test.
vi.mock('../src/services/service-start-guard.js', () => ({
  clearServiceStartFailures: vi.fn(),
}));

import {
  WindowsServiceManager, buildTaskXml, resolveTaskUserId, localStartBoundary, repeatMinutesFrom,
  RUN_KEY, RUN_VALUE, buildWrapperBat, buildLauncherJs, launcherPathFor, launcherArguments, wscriptPath, asciiJsString,
  schtasksErrorReason, parseTaskRunInfo, taskDidNotRun, TASK_HAS_NOT_RUN, TASK_IS_RUNNING, TASK_RUN_WAIT_MS,
  parseBreakawayLaunch, breakawayLaunchScript,
} from '../src/services/service-manager/windows.js';
import { spawnSync } from 'node:child_process';
import { formatServiceLabel } from '../src/cli/status.js';

const USER_ENV = { USERDOMAIN: 'BOX', USERNAME: 'alice' };
const NOW = new Date(2026, 9, 2, 14, 7, 31);

function between(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(m => m[1]);
}

describe('buildTaskXml', () => {
  const xml = buildTaskXml({ command: 'C:\\b\\w.bat', userId: 'BOX\\alice', startBoundary: '2026-10-02T14:07:00', repeatMinutes: 5 });

  it('scopes the LogonTrigger to the current user (the only form a standard user may register)', () => {
    const [logon] = between(xml, 'LogonTrigger');
    expect(logon).toContain('<UserId>BOX\\alice</UserId>');
    expect(logon).toContain('<Enabled>true</Enabled>');
  });

  it('adds an indefinitely repeating TimeTrigger as the revive mechanism', () => {
    const [time] = between(xml, 'TimeTrigger');
    expect(time).toContain('<Interval>PT5M</Interval>');
    expect(time).toContain('<StopAtDurationEnd>false</StopAtDurationEnd>');
    expect(time).not.toContain('<Duration>'); // no Duration = repeat forever
    expect(time).toContain('<StartBoundary>2026-10-02T14:07:00</StartBoundary>');
  });

  it('IgnoreNew + no time limit + start when available + no battery stops', () => {
    const [settings] = between(xml, 'Settings');
    expect(settings).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(settings).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(settings).toContain('<StartWhenAvailable>true</StartWhenAvailable>');
    expect(settings).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(settings).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(settings).toContain('<Enabled>true</Enabled>');
  });

  it('never relies on RestartOnFailure and never runs elevated or as a system account', () => {
    expect(xml).not.toMatch(/RestartOnFailure/);
    expect(xml).not.toMatch(/HighestAvailable|S-1-5-18|SYSTEM|ServiceAccount|Password|S4U/);
    const [principal] = between(xml, 'Principals');
    expect(principal).toContain('<UserId>BOX\\alice</UserId>');
    expect(principal).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(principal).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(between(xml, 'Command')).toEqual(['C:\\b\\w.bat']);
  });

  it('XML-escapes every interpolated value', () => {
    const evil = buildTaskXml({
      command: `C:\\Users\\O'Neil & <Co>\\"w".bat`, userId: 'R&D\\a<b>', startBoundary: '2026-01-01T00:00:00', repeatMinutes: 5,
    });
    expect(evil).toContain('<Command>C:\\Users\\O&apos;Neil &amp; &lt;Co&gt;\\&quot;w&quot;.bat</Command>');
    expect(evil).toContain('<UserId>R&amp;D\\a&lt;b&gt;</UserId>');
    // Exactly one raw '&' per escape sequence -- no unescaped ampersand.
    expect(evil.replace(/&(amp|lt|gt|quot|apos);/g, '')).not.toContain('&');
  });
});

describe('task user, start boundary, repeat interval', () => {
  it('resolves DOMAIN\\user from the process token (whoami), never env USERDOMAIN (WORKGROUP under SSH)', () => {
    const saved = { d: process.env.USERDOMAIN, u: process.env.USERNAME };
    process.env.USERDOMAIN = 'WORKGROUP';
    process.env.USERNAME = 'alice';
    try {
      expect(resolveTaskUserId(() => 'box\\alice\r\n')).toBe('box\\alice');
    } finally {
      if (saved.d === undefined) delete process.env.USERDOMAIN; else process.env.USERDOMAIN = saved.d;
      if (saved.u === undefined) delete process.env.USERNAME; else process.env.USERNAME = saved.u;
    }
  });

  it('keeps a domain account from whoami', () => {
    expect(resolveTaskUserId(() => 'corp\\alice')).toBe('corp\\alice');
  });

  it('falls back to the bare token user name when whoami fails', () => {
    const name = resolveTaskUserId(() => { throw new Error('denied'); });
    expect(name).not.toContain('\\');
    expect(name.length).toBeGreaterThan(0);
  });

  it('formats a local StartBoundary', () => {
    expect(localStartBoundary(NOW)).toBe('2026-10-02T14:07:00');
  });

  it('honours the test-only interval override within 1..1440, else 5', () => {
    expect(repeatMinutesFrom({})).toBe(5);
    expect(repeatMinutesFrom({ APRA_FLEET_TASK_REPEAT_MINUTES: '1' })).toBe(1);
    expect(repeatMinutesFrom({ APRA_FLEET_TASK_REPEAT_MINUTES: '0' })).toBe(5);
    expect(repeatMinutesFrom({ APRA_FLEET_TASK_REPEAT_MINUTES: 'abc' })).toBe(5);
  });
});

describe('WindowsServiceManager lifecycle', () => {
  let dir: string;
  let wrapper: string;
  let schtasks: ReturnType<typeof vi.fn>;
  let reg: ReturnType<typeof vi.fn>;
  let spawned: Array<[string, string[]]>;
  let taskExists: boolean;
  let runKey: boolean;
  let createXml: Buffer | null;
  let createFails: boolean;
  let wsh: boolean;
  let stoppedByUser: boolean;
  let verbatim: boolean[];
  let sleeps: number;
  let breakawayLaunches: string[];
  let breakawayResult: { pid: number; breakaway: boolean } | { error: string };

  function mgr(env: Record<string, string | undefined> = USER_ENV) {
    return new WindowsServiceManager(schtasks as any, wrapper, {
      runReg: reg as any, env, now: () => NOW, whoami: () => 'BOX\\alice',
      spawnDetached: (c, a, v) => { spawned.push([c, a]); verbatim.push(!!v); order.push(`spawn ${c} ${a.join(' ')}`); },
      probeWsh: () => wsh, stoppedByUser: () => stoppedByUser,
      sleep: async () => { sleeps++; },
      launchBreakaway: (cmdLine, cwd) => { breakawayLaunches.push(cmdLine); void cwd; return breakawayResult; },
    });
  }

  let cwdBefore: string[];

  beforeEach(() => {
    cwdBefore = fs.readdirSync(process.cwd());
    vi.clearAllMocks();
    order.length = 0;
    wsh = true;
    stoppedByUser = true;
    verbatim = [];
    sleeps = 0;
    breakawayLaunches = [];
    breakawayResult = { pid: 4242, breakaway: true };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-wintask-'));
    wrapper = path.join(dir, 'apra-fleet-service.bat');
    spawned = [];
    taskExists = true;
    runKey = false;
    createXml = null;
    createFails = false;
    schtasks = vi.fn((args: string[]) => {
      order.push(`schtasks ${args.join(' ')}`);
      if (args[0] === '/create') {
        if (createFails) throw new Error('ERROR: Access is denied.');
        createXml = fs.readFileSync(args[4]);
        taskExists = true;
        return 'SUCCESS';
      }
      if (args[0] === '/query' || args[0] === '/change' || args[0] === '/delete') {
        if (!taskExists) throw new Error('ERROR: The system cannot find the file specified.');
        if (args.includes('csv')) return '"\\ApraFleet","N/A","Ready"\r\n';
        return '';
      }
      return '';
    });
    reg = vi.fn((args: string[]) => {
      order.push(`reg ${args.join(' ')}`);
      if (args[0] === 'add') { runKey = true; return ''; }
      if (!runKey) throw new Error('ERROR: The system was unable to find the specified registry key or value.');
      if (args[0] === 'delete') runKey = false;
      return '';
    });
    mockGracefulStop.mockImplementation(async () => { order.push('graceful-stop'); return true; });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    // Nothing may leak into the cwd (relative '\\tmp\\fleet-wintask-*' launcher, 'C:\\' log dir).
    const leaked = fs.readdirSync(process.cwd()).filter(n => !cwdBefore.includes(n));
    for (const n of leaked) fs.rmSync(path.join(process.cwd(), n), { recursive: true, force: true });
    expect(leaked).toEqual([]);
    // Backslash-named leftovers ('\\tmp\\fleet-wintask-XXXX\\apra-fleet-service.js') are
    // cwd-relative files, so check by name too, independent of the before-snapshot.
    expect(fs.readdirSync(process.cwd()).filter(n => n.includes('fleet-wintask'))).toEqual([]);
  });

  it('launcherPathFor keeps a real tmp-dir wrapper absolute and inside that dir (never a cwd-relative backslash path)', () => {
    const launcher = launcherPathFor(wrapper);
    expect(path.isAbsolute(launcher)).toBe(true);
    expect(path.dirname(launcher)).toBe(dir);
    if (process.platform === 'win32') {
      // A real Windows tmp dir is C:\...\Temp, so backslashes are expected there; it must
      // still be drive-rooted, never a cwd-relative '\tmp\...' style path.
      expect(launcher).toMatch(/^[A-Za-z]:\\/);
    } else {
      // On POSIX a backslash means path.win32 was applied to a POSIX tmp wrapper -- the leak.
      expect(launcher).not.toContain('\\');
    }
  });

  it('launcherPathFor keeps the launcher beside the wrapper for POSIX and Windows paths', () => {
    expect(launcherPathFor('/tmp/x/apra-fleet-service.bat')).toBe('/tmp/x/apra-fleet-service.js');
    expect(launcherPathFor('C:\\a\\apra-fleet-service.bat')).toBe('C:\\a\\apra-fleet-service.js');
  });

  it('register writes a UTF-16LE (BOM) task XML for the current user, /create /xml /f, then removes the XML', async () => {
    expect(await mgr().register('C:\\bin\\apra-fleet.exe', ['--transport', 'http'], 'C:\\log.txt')).toBe('created');
    expect(createXml).not.toBeNull();
    expect([createXml![0], createXml![1]]).toEqual([0xff, 0xfe]);
    const xml = createXml!.subarray(2).toString('utf16le');
    expect(xml).toContain('encoding="UTF-16"');
    expect(xml).toContain('<UserId>BOX\\alice</UserId>');
    // Hidden launch: wscript runs the JScript launcher, never the .bat directly.
    expect(xml).toContain('<Command>C:\\Windows\\System32\\wscript.exe</Command>');
    expect(xml).toContain(`<Arguments>//B //Nologo //E:JScript &quot;${launcherPathFor(wrapper)}&quot;</Arguments>`);
    expect(xml).not.toContain(`<Command>${wrapper}</Command>`);
    expect(fs.readFileSync(launcherPathFor(wrapper), 'utf8')).toContain(JSON.stringify(wrapper));
    expect(xml).toContain('<Interval>PT5M</Interval>');
    expect(xml).toContain('<StartBoundary>2026-10-02T14:07:00</StartBoundary>');
    const create = schtasks.mock.calls.find(c => c[0][0] === '/create')![0];
    expect(create).toEqual(['/create', '/tn', 'ApraFleet', '/xml', path.join(dir, 'apra-fleet-task.xml'), '/f']);
    expect(fs.existsSync(path.join(dir, 'apra-fleet-task.xml'))).toBe(false);
    expect(fs.readFileSync(wrapper, 'utf8')).toContain('set APRA_FLEET_SERVICE=1');
  });

  it('the interval override reaches the registered XML', async () => {
    await mgr({ ...USER_ENV, APRA_FLEET_TASK_REPEAT_MINUTES: '1' }).register('x.exe', [], 'l');
    expect(createXml!.subarray(2).toString('utf16le')).toContain('<Interval>PT1M</Interval>');
  });

  it('a created task removes a stale HKCU Run fallback entry', async () => {
    runKey = true;
    await mgr().register('x.exe', [], 'l');
    expect(reg).toHaveBeenCalledWith(['delete', RUN_KEY, '/v', RUN_VALUE, '/f']);
    expect(runKey).toBe(false);
  });

  it('stop disables the task BEFORE shutting the server down', async () => {
    await mgr().stop();
    expect(schtasks).toHaveBeenCalledWith(['/change', '/tn', 'ApraFleet', '/disable']);
    const disableAt = order.indexOf('schtasks /change /tn ApraFleet /disable');
    expect(disableAt).toBeGreaterThanOrEqual(0);
    expect(disableAt).toBeLessThan(order.indexOf('graceful-stop'));
  });

  it('stop still shuts the server down (and warns) when the task cannot be disabled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    schtasks.mockImplementation((args: string[]) => {
      if (args[0] === '/change') throw new Error('ERROR: Access is denied.');
      return '';
    });
    expect(await mgr().stop()).toBe(true);
    expect(mockGracefulStop).toHaveBeenCalled();
    expect(warn.mock.calls.join(' ')).toMatch(/Could not disable the ApraFleet task/);
    warn.mockRestore();
  });

  it('start re-enables the task, then runs it', async () => {
    await mgr().start();
    const enableAt = order.indexOf('schtasks /change /tn ApraFleet /enable');
    expect(enableAt).toBeGreaterThanOrEqual(0);
    expect(spawned).toEqual([['C:/Windows/System32/schtasks.exe', ['/run', '/tn', 'ApraFleet']]]);
    expect(enableAt).toBeLessThan(order.indexOf('spawn C:/Windows/System32/schtasks.exe /run /tn ApraFleet'));
  });

  it('query reports a disabled task as stopped by the user', async () => {
    schtasks.mockImplementation((args: string[]) => (args.includes('/xml')
      ? '<Task><Settings><Enabled>false</Enabled></Settings></Task>'
      : '"\\ApraFleet","N/A","Disabled"\r\n'));
    const st = await mgr().query();
    expect(st).toMatchObject({ installed: true, running: false, enabled: false });
    expect(formatServiceLabel(st)).toBe("installed (disabled -- stopped by user -- 'apra-fleet start' re-enables it)");
    expect(formatServiceLabel({ installed: true, running: true, enabled: true })).toBe('installed (enabled)');
  });

  it('a disabled task without the stopped-by-user marker is not labelled "stopped by user"', async () => {
    stoppedByUser = false;
    schtasks.mockImplementation((args: string[]) => (args.includes('/xml')
      ? '<Task><Settings><Enabled>false</Enabled></Settings></Task>'
      : '"\\ApraFleet","N/A","Disabled"\r\n'));
    const label = formatServiceLabel(await mgr().query());
    expect(label).not.toContain('stopped by user');
    expect(label).toBe("installed (disabled -- task disabled outside apra-fleet -- 'apra-fleet start' re-enables it)");
  });

  it('Windows Script Host unavailable -> the task runs the .bat directly (visible) and install is warned', async () => {
    wsh = false;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mgr().register('x.exe', [], 'l');
    const xml = createXml!.subarray(2).toString('utf16le');
    expect(xml).toContain(`<Command>${wrapper}</Command>`);
    expect(xml).not.toContain('<Arguments>');
    expect(warn.mock.calls.join(' ')).toMatch(/Windows Script Host is unavailable.*visible console window/);
    warn.mockRestore();
  });

  describe('task that does not run (no interactive logon, e.g. an SSH-only host)', () => {
    // schtasks /query /fo csv /v /nh row: HostName, TaskName, Next Run Time, Status, Logon Mode, Last Run Time, Last Result, ...
    const row = (lastRun: string, result: string) =>
      `"BOX","\\ApraFleet","N/A","Ready","Interactive only","${lastRun}","${result}","BOX\\alice"\r\n`;
    let verbose: () => string;
    beforeEach(() => {
      const base = schtasks.getMockImplementation()!;
      schtasks.mockImplementation((args: string[]) => (args[0] === '/query' && args.includes('/v') ? verbose() : base(args)));
    });

    it('never ran after /run -> launches the hidden launcher out of the session job and names the no-logon cause', async () => {
      verbose = () => row('11/30/1999 12:00:00 AM', TASK_HAS_NOT_RUN);
      await mgr().register('x.exe', [], 'l');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().start();
      expect(spawned).toEqual([['C:/Windows/System32/schtasks.exe', ['/run', '/tn', 'ApraFleet']]]);
      expect(breakawayLaunches).toEqual([`"C:\\Windows\\System32\\wscript.exe" //B //Nologo //E:JScript "${launcherPathFor(wrapper)}"`]);
      const text = warn.mock.calls.join(' ');
      expect(text).toMatch(/did not run: it runs only in an interactive logon session/);
      expect(text).toMatch(/It outlives this session/);
      warn.mockRestore();
    });

    it('waits the bound (taskRunWaitMs / 500 ms sleeps) before launching', async () => {
      verbose = () => row('N/A', TASK_HAS_NOT_RUN);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().start();
      expect(sleeps).toBe(TASK_RUN_WAIT_MS / 500);
      expect(breakawayLaunches).toHaveLength(1);
      warn.mockRestore();
    });

    it('not run at first, ran mid-wait -> stops waiting, no direct launch', async () => {
      verbose = () => (sleeps < 3 ? row('N/A', TASK_HAS_NOT_RUN) : row('12/3/2026 9:00:01 AM', TASK_IS_RUNNING));
      await mgr().start();
      expect(sleeps).toBe(3);
      expect(breakawayLaunches).toEqual([]);
      expect(spawned).toHaveLength(1);
    });

    it('already running (Last Result 267009, Last Run Time unchanged: /run ignored) -> no direct launch, no warning', async () => {
      verbose = () => row('12/3/2026 9:00:00 AM', TASK_IS_RUNNING);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().start();
      expect(breakawayLaunches).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('Last Run Time unchanged with another result -> neutral message; WSH unavailable -> cmd with the wrapper', async () => {
      wsh = false;
      verbose = () => row('5/1/2026 9:00:00 AM', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().register('x.exe', [], 'l');
      await mgr().start();
      expect(breakawayLaunches).toEqual([`"C:/Windows/System32/cmd.exe" /d /s /c ""${wrapper}""`]);
      const text = warn.mock.calls.join(' ');
      expect(text).toMatch(/did not run within 5 s \(Last Result 1\)/);
      expect(text).not.toMatch(/interactive logon/);
      warn.mockRestore();
    });

    it('breakaway refused by the job -> says the server stops with this session', async () => {
      verbose = () => row('N/A', TASK_HAS_NOT_RUN);
      breakawayResult = { pid: 7, breakaway: false };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().start();
      expect(warn.mock.calls.join(' ')).toMatch(/stops when this session ends/);
      expect(spawned).toHaveLength(1);
      warn.mockRestore();
    });

    it('breakaway launcher unavailable -> falls back to a plain detached launch, still tied to the session', async () => {
      verbose = () => row('N/A', TASK_HAS_NOT_RUN);
      breakawayResult = { error: 'powershell launcher failed: blocked' };
      await mgr().register('x.exe', [], 'l');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().start();
      expect(spawned[1]).toEqual(['C:\\Windows\\System32\\wscript.exe', ['//B', '//Nologo', '//E:JScript', launcherPathFor(wrapper)]]);
      expect(warn.mock.calls.join(' ')).toMatch(/stops when this session ends/);
      warn.mockRestore();
    });

    it('unreadable task info never launches anything extra', async () => {
      verbose = () => 'garbage';
      await mgr().register('x.exe', [], 'l');
      await mgr().start();
      expect(spawned).toHaveLength(1);
      expect(breakawayLaunches).toEqual([]);
    });

    it('parseTaskRunInfo reads columns by position from the first of several rows and UTF-16 output', () => {
      expect(parseTaskRunInfo(row('N/A', '267011'))).toEqual({ lastRunTime: 'N/A', lastResult: '267011' });
      const twoRows = row('12/3/2026 9:00:00 AM', '0') + row('12/3/2026 9:00:00 AM', '0');
      expect(parseTaskRunInfo(twoRows)).toEqual({ lastRunTime: '12/3/2026 9:00:00 AM', lastResult: '0' });
      const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(twoRows, 'utf16le')]);
      expect(parseTaskRunInfo(utf16)).toEqual({ lastRunTime: '12/3/2026 9:00:00 AM', lastResult: '0' });
      expect(parseTaskRunInfo('"\\ApraFleet","N/A","Ready"\r\n')).toBeNull();
      expect(parseTaskRunInfo('')).toBeNull();
    });

    it('taskDidNotRun: never claims on missing info; 267009 counts as ran; 267011 or an unchanged time does not', () => {
      expect(taskDidNotRun(null, null)).toBe(false);
      expect(taskDidNotRun(null, { lastRunTime: 'x', lastResult: '0' })).toBe(false);
      expect(taskDidNotRun({ lastRunTime: 'x', lastResult: '0' }, { lastRunTime: 'y', lastResult: '0' })).toBe(false);
      expect(taskDidNotRun({ lastRunTime: 'x', lastResult: '0' }, { lastRunTime: 'x', lastResult: TASK_IS_RUNNING })).toBe(false);
      expect(taskDidNotRun({ lastRunTime: 'x', lastResult: '0' }, { lastRunTime: 'x', lastResult: '0' })).toBe(true);
      expect(taskDidNotRun(null, { lastRunTime: 'N/A', lastResult: TASK_HAS_NOT_RUN })).toBe(true);
    });

    it('breakaway launch output parsing', () => {
      expect(parseBreakawayLaunch('LAUNCHED rc=0 pid=12 breakaway=yes\r\n')).toEqual({ pid: 12, breakaway: true });
      expect(parseBreakawayLaunch('LAUNCHED rc=0 pid=12 breakaway=no')).toEqual({ pid: 12, breakaway: false });
      expect(parseBreakawayLaunch('LAUNCHED rc=5 pid=0')).toBeNull();
      expect(parseBreakawayLaunch('')).toBeNull();
      // Every value travels base64 (UTF-16LE): no quote of any kind reaches the script text.
      const cmdLine = `"C:\\a b\\w.exe" "it's" O\u2019Brien`;
      const cwd = 'C:\\Users\\O\u2018Neil';
      const script = breakawayLaunchScript(cmdLine, cwd);
      expect(script).not.toContain("it's");
      expect(script).not.toMatch(/[\u2018\u2019]/);
      expect(/[^\x00-\x7f]/.test(script)).toBe(false);
      const decoded = [...script.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)].map(m => Buffer.from(m[1], 'base64').toString('utf16le'));
      expect(decoded).toHaveLength(3);
      expect(decoded[0]).toContain('0x01000000u');
      expect(decoded.slice(1)).toEqual([cmdLine, cwd]);
    });

    it('a failed breakaway launcher names its reason in the message', async () => {
      verbose = () => row('N/A', TASK_HAS_NOT_RUN);
      breakawayResult = { error: 'powershell launcher failed: Cannot add type. Definition of new types is not supported' };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().start();
      expect(warn.mock.calls.join(' ')).toMatch(/could not be started outside this session \(powershell launcher failed: Cannot add type/);
      expect(spawned).toHaveLength(2);
      warn.mockRestore();
    });
  });

  describe('HKCU Run last-resort fallback', () => {
    beforeEach(() => { taskExists = false; createFails = true; });

    it('without a launcher (WSH unavailable) start runs cmd with the wrapper quoted verbatim, so & in the path is safe', async () => {
      wsh = false;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().register('x.exe', [], 'l');
      expect(reg).toHaveBeenCalledWith(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `"${wrapper}"`, '/f']);
      // register() itself must leave no launcher behind, or start() would use wscript.
      expect(fs.existsSync(launcherPathFor(wrapper))).toBe(false);
      await mgr().start();
      expect(spawned).toEqual([['C:/Windows/System32/cmd.exe', ['/d', '/s', '/c', `""${wrapper}""`]]]);
      expect(verbatim).toEqual([true]);
      warn.mockRestore();
    });

    it('a launcher left by an earlier install is removed when WSH is now unavailable, so start runs the .bat', async () => {
      await mgr().register('x.exe', [], 'l'); // WSH available: launcher written
      expect(fs.existsSync(launcherPathFor(wrapper))).toBe(true);
      wsh = false;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await mgr().register('x.exe', [], 'l');
      expect(fs.existsSync(launcherPathFor(wrapper))).toBe(false);
      spawned.length = 0; verbatim.length = 0;
      await mgr().start();
      expect(spawned).toEqual([['C:/Windows/System32/cmd.exe', ['/d', '/s', '/c', `""${wrapper}""`]]]);
      warn.mockRestore();
    });

    it('WSH probe false negative + /create denied + existing wscript launcher task -> reused, launcher kept, no console warning', async () => {
      taskExists = true;
      const existingXml = '<Task><Actions><Exec><Command>C:\\Windows\\System32\\wscript.exe</Command>'
        + `<Arguments>//B //Nologo //E:JScript "${launcherPathFor(wrapper)}"</Arguments></Exec></Actions></Task>`;
      const base = schtasks.getMockImplementation()!;
      schtasks.mockImplementation((args: string[]) => (args[0] === '/query' && args.includes('/xml') ? existingXml : base(args)));
      wsh = false;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await mgr().register('x.exe', [], 'l')).toBe('reused');
      expect(fs.readFileSync(launcherPathFor(wrapper), 'utf8')).toContain(JSON.stringify(wrapper));
      expect(warn.mock.calls.join(' ')).not.toMatch(/Windows Script Host is unavailable/);
      warn.mockRestore();
    });

    it('says why the task could not be created before falling back to the Run entry', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await mgr().register('x.exe', [], 'l')).toBe('run-key');
      expect(warn.mock.calls.join(' ')).toMatch(/schtasks \/create failed: ERROR: Access is denied\./);
      warn.mockRestore();
    });

    it('drops the execFileSync command-line prefix from the reason', () => {
      expect(schtasksErrorReason('Command failed: schtasks /create /tn ApraFleet /xml C:\\x.xml /f\nERROR: The task XML is malformed.\r\n(8,4):UserId:\r\n'))
        .toBe('ERROR: The task XML is malformed. (8,4):UserId:');
    });

    it('XML create denied and no task to reuse -> per-user Run entry for the wrapper, result run-key', async () => {
      expect(await mgr().register('x.exe', [], 'l')).toBe('run-key');
      expect(reg).toHaveBeenCalledWith(['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d',
        `"C:\\Windows\\System32\\wscript.exe" //B //Nologo //E:JScript "${launcherPathFor(wrapper)}"`, '/f']);
      expect(RUN_KEY.startsWith('HKCU\\')).toBe(true);
    });

    it('start launches the wrapper directly (no task), status/isInstalled report it, uninstall removes it', async () => {
      await mgr().register('x.exe', [], 'l');
      const m = mgr();
      expect(await m.isInstalled()).toBe(true);
      const st = await m.query();
      expect(st).toMatchObject({ installed: true, enabled: true });
      expect(formatServiceLabel(st)).toMatch(/HKCU Run -- no automatic restart/);
      await m.start();
      // Same hidden launcher as the Run entry (a cmd /c of the raw path broke on &).
      expect(spawned).toEqual([['C:\\Windows\\System32\\wscript.exe', ['//B', '//Nologo', '//E:JScript', launcherPathFor(wrapper)]]]);
      await m.unregister();
      expect(runKey).toBe(false);
      expect(await m.isInstalled()).toBe(false);
      expect(fs.existsSync(wrapper)).toBe(false);
    });

    it('stop with only a Run entry does not try to disable a task', async () => {
      await mgr().register('x.exe', [], 'l');
      await mgr().stop();
      expect(schtasks.mock.calls.some(c => c[0][0] === '/change')).toBe(false);
      expect(mockGracefulStop).toHaveBeenCalled();
    });
  });
});

describe('service wrapper and hidden launcher', () => {
  it('the wrapper re-creates a missing log dir before the >> redirect, after setting the service marker', () => {
    const bat = buildWrapperBat('C:\\b\\apra-fleet.exe', ['--transport', 'http'], 'C:\\Users\\a\\.apra-fleet\\data\\fleet.log');
    const lines = bat.split('\r\n');
    expect(lines).toEqual([
      '@echo off',
      'chcp 65001>nul',
      'set APRA_FLEET_SERVICE=1',
      'if not exist "C:\\Users\\a\\.apra-fleet\\data\\" mkdir "C:\\Users\\a\\.apra-fleet\\data"',
      '"C:\\b\\apra-fleet.exe" "--transport" "http" >> "C:\\Users\\a\\.apra-fleet\\data\\fleet.log" 2>&1',
    ]);
  });

  it('the launcher runs the wrapper with window style 0, waits, and returns its exit code; path escaped', () => {
    const js = buildLauncherJs('C:\\Users\\O\'N "x"\\b\\apra-fleet-service.bat');
    expect(js).toContain('var wrapper = "C:\\\\Users\\\\O\'N \\"x\\"\\\\b\\\\apra-fleet-service.bat";');
    expect(js).toContain("WScript.Quit(shell.Run('\"' + wrapper + '\"', 0, true));");
  });

  it('wscript is resolved from SystemRoot and the launcher arguments quote its path', () => {
    expect(wscriptPath({ SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\wscript.exe');
    expect(launcherArguments('C:\\a b\\l.js')).toBe('//B //Nologo //E:JScript "C:\\a b\\l.js"');
    expect(launcherPathFor('C:\\x y\\bin\\apra-fleet-service.bat')).toBe('C:\\x y\\bin\\apra-fleet-service.js');
  });

  it('register creates a missing log dir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-logdir-'));
    try {
      const m = new WindowsServiceManager((() => 'SUCCESS') as any, path.join(dir, 'bin', 'apra-fleet-service.bat'), {
        runReg: (() => { throw new Error('absent'); }) as any, env: USER_ENV, now: () => NOW, spawnDetached: () => {},
      });
      const log = path.join(dir, 'data', 'nested', 'fleet.log');
      await m.register('x.exe', [], log);
      expect(fs.existsSync(path.dirname(log))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Real wscript run (no scheduled task): the generated launcher + wrapper run
  // hidden, the server inherits the service marker, a deleted log dir is
  // re-created, and the server's exit code reaches the caller (Task
  // Scheduler's Last Result). Paths contain spaces, & and an apostrophe.
  it('the launcher is pure ASCII: non-ASCII path chars are \\u-escaped (WSH reads .js in the ANSI code page)', () => {
    const p = 'C:\\Users\\Jos\u00e9 \u4e2d\\bin\\apra-fleet-service.bat';
    const js = buildLauncherJs(p);
    expect(/^[\x00-\x7f]*$/.test(js)).toBe(true);
    expect(js).toContain('Jos\\u00e9 \\u4e2d');
    expect(asciiJsString('a\u00e9"b')).toBe('"a\\u00e9\\"b"');
    // Evaluating the literal gives the original path back.
    expect(JSON.parse(asciiJsString(p))).toBe(p);
  });

  // The same run from a profile path with non-ASCII characters (created via
  // \u escapes so this file stays ASCII): both the launcher and the UTF-8
  // .bat must resolve the path.
  it.runIf(process.platform === 'win32')('real wscript from a non-ASCII path (Jos\\u00e9, \\u4e2d): runs, exit code and log dir intact', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet Jos\u00e9 \u4e2d '));
    try {
      const script = path.join(dir, 'server.js');
      fs.writeFileSync(script, "process.stdout.write('marker=' + process.env.APRA_FLEET_SERVICE); process.exit(7);");
      const wrapper = path.join(dir, 'bin', 'apra-fleet-service.bat');
      const log = path.join(dir, 'data \u00e9', 'fleet.log');
      fs.mkdirSync(path.dirname(wrapper), { recursive: true });
      fs.writeFileSync(wrapper, buildWrapperBat(process.execPath, [script], log), 'utf8');
      fs.writeFileSync(launcherPathFor(wrapper), buildLauncherJs(wrapper), 'utf8');
      const r = spawnSync(wscriptPath(process.env), ['//B', '//Nologo', '//E:JScript', launcherPathFor(wrapper)], { encoding: 'utf8', timeout: 60_000 });
      expect(r.status).toBe(7);
      expect(fs.readFileSync(log, 'utf8')).toContain('marker=1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it.runIf(process.platform === 'win32')('real wscript: hidden run propagates the exit code, marker and log dir', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet wsh & o'k "));
    try {
      const script = path.join(dir, 'server.js');
      fs.writeFileSync(script, "process.stdout.write('marker=' + process.env.APRA_FLEET_SERVICE); process.exit(7);");
      const wrapper = path.join(dir, 'bin', 'apra-fleet-service.bat');
      const log = path.join(dir, 'data', 'fleet.log');
      fs.mkdirSync(path.dirname(wrapper), { recursive: true });
      fs.writeFileSync(wrapper, buildWrapperBat(process.execPath, [script], log));
      fs.writeFileSync(launcherPathFor(wrapper), buildLauncherJs(wrapper));
      expect(fs.existsSync(path.dirname(log))).toBe(false); // the wrapper must create it
      const args = launcherArguments(launcherPathFor(wrapper)).split(' ').slice(0, 3).concat(launcherPathFor(wrapper));
      const r = spawnSync(wscriptPath(process.env), args, { encoding: 'utf8', timeout: 60_000 });
      expect(r.status).toBe(7);
      expect(fs.readFileSync(log, 'utf8')).toContain('marker=1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
