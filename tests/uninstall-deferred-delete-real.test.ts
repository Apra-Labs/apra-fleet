import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { launchDeferredDelete, deferredDeleteLauncherScript, defaultDeferredLaunchers, unixNsToFileTime, type DeferredDeleteTarget } from '../src/cli/uninstall.js';

// Exercises the REAL deferred-delete launcher (WMI launch + marker handshake)
// and the real PowerShell script, not a mock: the shipped bug was that every
// test mocked the spawn.
describe.skipIf(process.platform !== 'win32')('launchDeferredDelete (real, Windows)', () => {
  let tmp: string | undefined;
  let marker: string | undefined;
  let helper: ChildProcess | undefined;

  afterEach(() => {
    try { helper?.kill(); } catch { /* already gone */ }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    if (marker) fs.rmSync(marker, { force: true });
    tmp = marker = helper = undefined;
  });

  /** A bin/ holding only a moved-aside "exe", and a pid the script waits on. */
  function setup(helperMs: number): { bin: string; target: DeferredDeleteTarget; exited: Promise<void> } {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apra-deferred-delete-'));
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const exePath = path.join(bin, 'apra-fleet.exe.1-1.uninstalling');
    fs.writeFileSync(exePath, 'old binary bytes');
    const st = fs.statSync(exePath, { bigint: true });
    marker = path.join(os.tmpdir(), `apra-deferred-marker-${process.pid}-${Date.now()}.started`);
    helper = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${helperMs})`], { stdio: 'ignore', windowsHide: true });
    const exited = new Promise<void>(res => helper!.once('exit', () => res()));
    return {
      bin,
      exited,
      target: { pid: helper.pid!, binDir: bin, exePath, size: st.size, lastWriteFileTime: unixNsToFileTime(st.mtimeNs), markerPath: marker },
    };
  }

  const waitGone = async (p: string, ms: number) => {
    const deadline = Date.now() + ms;
    while (fs.existsSync(p) && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
  };

  it('writes the start marker, then removes the moved-aside exe and the empty bin/ after the waited-on pid exits', async () => {
    const { bin, target, exited } = setup(8000);

    const res = launchDeferredDelete(target);
    expect(res.started).toBe(true);
    // The launcher consumed the marker.
    expect(fs.existsSync(marker!)).toBe(false);
    // Still present while the waited-on pid is alive.
    expect(fs.existsSync(target.exePath)).toBe(true);

    await exited;
    await waitGone(bin, 30000);
    expect(fs.existsSync(target.exePath)).toBe(false);
    expect(fs.existsSync(bin)).toBe(false);
  }, 60000);

  it('a reinstall written into the same bin/ (an identical copy under the original name, plus a sibling) survives', async () => {
    const { bin, target, exited } = setup(8000);
    const res = launchDeferredDelete(target);
    expect(res.started).toBe(true);

    // The chained `install --force`: refill bin/ while the uninstaller's pid
    // is still alive, so the script deterministically sees the new content.
    // copyFileSync keeps size AND last-write time -- the exact case a
    // size+time check on the original name could not tell apart.
    const fresh = path.join(bin, 'apra-fleet.exe');
    fs.copyFileSync(target.exePath, fresh);
    fs.writeFileSync(path.join(bin, 'dolt.exe'), 'fresh sibling');

    await exited;
    // The moved-aside exe goes...
    await waitGone(target.exePath, 30000);
    expect(fs.existsSync(target.exePath)).toBe(false);
    // ...then wait past the script's whole retry window before asserting the
    // fresh install is intact (a late retry must not be missed).
    await new Promise(r => setTimeout(r, 15000));
    expect(fs.readFileSync(fresh, 'utf8')).toBe('old binary bytes');
    expect(fs.readFileSync(path.join(bin, 'dolt.exe'), 'utf8')).toBe('fresh sibling');
  }, 90000);

  it('launched from inside a kill-on-close job object (as under an agent or CI session), the deferred delete outlives the job', async () => {
    const { bin, target, exited } = setup(15000);
    const b64 = (s: string) => Buffer.from(s, 'utf16le').toString('base64');
    const controlPidFile = path.join(tmp!, 'control.pid');
    // A host that puts itself in a JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE job,
    // starts a control child (which the job close must kill, proving the job
    // is real), runs the SHIPPED launcher as a child powershell -- exactly how
    // launchDeferredDelete runs it -- and exits, which closes the job.
    const host = [
      "Add-Type -TypeDefinition @'",
      'using System; using System.Runtime.InteropServices;',
      'public static class FleetTestJob {',
      '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr a, string n);',
      '  [DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr h, int c, IntPtr i, uint l);',
      '  [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);',
      '  [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();',
      '}',
      "'@",
      '$job = [FleetTestJob]::CreateJobObject([IntPtr]::Zero, $null)',
      '$size = 144; $info = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)',
      'for ($i = 0; $i -lt $size; $i++) { [Runtime.InteropServices.Marshal]::WriteByte($info, $i, 0) }',
      '[Runtime.InteropServices.Marshal]::WriteInt32($info, 16, 0x2000)',
      'if (-not [FleetTestJob]::SetInformationJobObject($job, 9, $info, $size)) { Write-Error "SetInformationJobObject failed"; exit 2 }',
      'if (-not [FleetTestJob]::AssignProcessToJobObject($job, [FleetTestJob]::GetCurrentProcess())) { Write-Error "AssignProcessToJobObject failed"; exit 3 }',
      `$c = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 120' -WindowStyle Hidden -PassThru`,
      `Set-Content -LiteralPath '${controlPidFile.replace(/'/g, "''")}' -Value $c.Id`,
      `& powershell.exe -NoProfile -NonInteractive -EncodedCommand ${b64(deferredDeleteLauncherScript(target))}`,
      'exit $LASTEXITCODE',
    ].join('\n');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64(host)], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);

    // The job really killed its members: the control child is gone.
    const controlPid = Number(fs.readFileSync(controlPidFile, 'utf8').trim());
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const killDeadline = Date.now() + 10000;
    while (alive(controlPid) && Date.now() < killDeadline) await new Promise(res => setTimeout(res, 200));
    expect(alive(controlPid)).toBe(false);

    // The deferred delete survived the job: it writes its marker, then
    // removes the exe and bin/ once the waited-on pid exits.
    const markerDeadline = Date.now() + 15000;
    while (!fs.existsSync(marker!) && Date.now() < markerDeadline) await new Promise(res => setTimeout(res, 200));
    expect(fs.existsSync(marker!)).toBe(true);
    expect(fs.existsSync(bin)).toBe(true);
    await exited;
    await waitGone(bin, 30000);
    expect(fs.existsSync(bin)).toBe(false);
  }, 120000);

  it('an exe whose size or last-write time changed since the capture is not deleted', async () => {
    const { bin, target, exited } = setup(6000);
    const res = launchDeferredDelete({ ...target, size: target.size + 1n });
    expect(res.started).toBe(true);
    await exited;
    await new Promise(r => setTimeout(r, 8000));
    expect(fs.existsSync(target.exePath)).toBe(true);
    expect(fs.existsSync(bin)).toBe(true);
  }, 60000);
});

// The launch order: WMI first, a detached child when WMI fails. WMI is Access
// denied for a non-admin key-auth SSH user, which the member-host harness hits.
describe('launchDeferredDelete launch order', () => {
  let marker: string | undefined;
  afterEach(() => { if (marker) fs.rmSync(marker, { force: true }); marker = undefined; });

  const target = (): DeferredDeleteTarget => {
    marker = path.join(os.tmpdir(), `apra-deferred-order-${process.pid}-${Date.now()}.started`);
    return { pid: 1, binDir: 'C:\\x\\bin', exePath: 'C:\\x\\bin\\apra-fleet.exe.1-1.uninstalling', size: 1n, lastWriteFileTime: 1n, markerPath: marker };
  };
  const startsProcess = (t: DeferredDeleteTarget) => { fs.writeFileSync(t.markerPath, 'started'); };
  // What execFileSync throws: the message embeds the whole (huge) command line.
  const wmiDenied = () => { throw Object.assign(new Error('Command failed: powershell.exe -EncodedCommand JAByACAAPQAgAEkAbgB2AG8AawBl'), { status: 1, stderr: Buffer.from('Win32_Process.Create: Access denied \r\n') }); };

  it('WMI works: started, no fallback, detached never tried', () => {
    const detached = vi.fn(startsProcess);
    const res = launchDeferredDelete(target(), { wmi: startsProcess, detached });
    expect(res).toEqual({ started: true });
    expect(detached).not.toHaveBeenCalled();
    expect(fs.existsSync(marker!)).toBe(false);
  });

  it('WMI denied: the detached child starts it; the reason is the launcher stderr, never the encoded command', () => {
    const res = launchDeferredDelete(target(), { wmi: wmiDenied, detached: startsProcess });
    expect(res.started).toBe(true);
    expect(res.fallbackReason).toBe('Win32_Process.Create: Access denied');
  });

  it('both fail: not started, both reasons named', () => {
    const res = launchDeferredDelete(target(), { wmi: wmiDenied, detached: () => { throw new Error('spawn EPERM'); } });
    expect(res.started).toBe(false);
    expect(res.detail).toBe('WMI: Win32_Process.Create: Access denied; detached start: spawn EPERM');
    expect(res.detail).not.toContain('JAByA');
  });
});

describe.skipIf(process.platform !== 'win32')('launchDeferredDelete detached fallback (real, Windows)', () => {
  let tmp: string | undefined;
  let helper: ChildProcess | undefined;
  afterEach(() => {
    try { helper?.kill(); } catch { /* already gone */ }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = helper = undefined;
  });

  it('with WMI unavailable, the real detached child removes the moved-aside exe and the empty bin/', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apra-deferred-fallback-'));
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const exePath = path.join(bin, 'apra-fleet.exe.1-1.uninstalling');
    fs.writeFileSync(exePath, 'old');
    const st = fs.statSync(exePath, { bigint: true });
    const markerPath = path.join(os.tmpdir(), `apra-deferred-fallback-${process.pid}-${Date.now()}.started`);
    helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore', windowsHide: true });
    const exited = new Promise<void>(res => helper!.once('exit', () => res()));
    const res = launchDeferredDelete(
      { pid: helper.pid!, binDir: bin, exePath, size: st.size, lastWriteFileTime: unixNsToFileTime(st.mtimeNs), markerPath },
      { wmi: () => { throw Object.assign(new Error('x'), { stderr: 'Win32_Process.Create: Access denied' }); }, detached: defaultDeferredLaunchers.detached },
    );
    expect(res).toEqual({ started: true, fallbackReason: 'Win32_Process.Create: Access denied' });
    await exited;
    const deadline = Date.now() + 30000;
    while (fs.existsSync(bin) && Date.now() < deadline) await new Promise(r => setTimeout(r, 250));
    expect(fs.existsSync(bin)).toBe(false);
  }, 60000);
});
