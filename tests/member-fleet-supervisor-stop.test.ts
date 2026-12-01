/**
 * buildSupervisorStop (replace-full step 0): the Windows PowerShell form stops
 * the supervisor with the graceful POST /api/shutdown first and ends the
 * scheduled task (schtasks /End) only as a fallback when /api/health still
 * answers. The behavioural cases run the REAL emitted script in powershell
 * with function stubs shadowing Get-ScheduledTask, Invoke-RestMethod,
 * Invoke-WebRequest, Start-Sleep and schtasks.exe, so no real task or
 * supervisor is involved; every stub call is appended to a log in a temp dir.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildSupervisorStop, buildReplaceFullInstallPlan } from '../src/services/member-fleet-install.js';

const PORT = '8788';

// spawnSync blocks the vitest worker's event loop, so the per-test timeout
// cannot fire while it runs: every spawnSync here carries its own bound.
const PS_TIMEOUT_MS = 60_000;

function psAvailable(): boolean {
  if (process.platform !== 'win32') return false;
  // A timeout (r.error set, status null) is treated as "no powershell": skip.
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    encoding: 'utf8', timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  return !r.error && r.status === 0;
}
const hasPs = psAvailable();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sup-stop-'));
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('buildSupervisorStop: graceful shutdown precedes schtasks /End (order)', () => {
  it('the windows PowerShell form posts /api/shutdown before schtasks /End, which sits in a branch guarded by the health probe', () => {
    const ps = buildSupervisorStop('windows', 'powershell5' as never, PORT).manual;
    const post = ps.indexOf('/api/shutdown');
    const end = ps.indexOf('schtasks.exe /End');
    expect(post).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(-1);
    expect(post).toBeLessThan(end);
    // Exactly one /End, reached only through the "health still answers" guard.
    expect(ps.split('schtasks.exe /End')).toHaveLength(2);
    const guard = ps.indexOf('if ($alive');
    expect(guard).toBeGreaterThan(post);
    expect(guard).toBeLessThan(end);
    expect(ps.slice(guard, end)).not.toContain('}');
  });

  it('the Git Bash form (decoded -EncodedCommand) has the same order', () => {
    const forms = buildSupervisorStop('windows', 'gitbash' as never, PORT);
    // The Git Bash plain form is a posix string that runs powershell.exe -EncodedCommand.
    const outer = forms.manual;
    const m = /powershell\.exe -NoProfile -NonInteractive -EncodedCommand (\S+)/.exec(outer);
    expect(m, outer.slice(0, 120)).not.toBeNull();
    const text = Buffer.from(m![1], 'base64').toString('utf16le');
    const post = text.indexOf('/api/shutdown');
    const end = text.indexOf('schtasks.exe /End');
    expect(post).toBeGreaterThan(-1);
    expect(post).toBeLessThan(end);
    expect(text.indexOf('if ($alive')).toBeLessThan(end);
  });
});

interface StopRun { stdout: string; log: string[] }

/** Run the emitted windows stop script with stubs. `task` null = no task registered. */
export function runStop(name: string, opts: { task: string | null; healthDownAfterPost: boolean; healthDownAfterEnd?: boolean; pid?: string | null; taskUser?: string }): StopRun {
  const logFile = path.join(tmp, `${name}.log`);
  const script = path.join(tmp, `${name}.ps1`);
  const stubs = [
    `$global:posted = $false; $global:ended = $false`,
    `function Add-Log($m) { Add-Content -LiteralPath $env:STUB_LOG -Value $m }`,
    `function Start-Sleep { param($Seconds) }`,
    `function Get-ScheduledTask { param($TaskName, $TaskPath, $ErrorAction) Add-Log ('Get-ScheduledTask path=' + $TaskPath); if ($env:STUB_TASK -eq '<none>') { throw 'no such task' }; [pscustomobject]@{ State = $env:STUB_TASK; Principal = [pscustomobject]@{ UserId = $env:STUB_TASK_USER } } }`,
    `function Invoke-RestMethod { param($Method, $Uri, $ContentType, $Body, $TimeoutSec) ` +
      `if ($Method -eq 'Post') { Add-Log ('POST ' + $Uri); $global:posted = $true; return }; ` +
      `Add-Log ('GET ' + $Uri); if ($env:STUB_PID -eq '<fail>') { throw 'health failed' }; if ($env:STUB_PID -eq '<none>') { return [pscustomobject]@{ ok = $true } }; [pscustomobject]@{ pid = $env:STUB_PID } }`,
    `function Invoke-WebRequest { param($Uri, $TimeoutSec, [switch]$UseBasicParsing) ` +
      `if (($env:STUB_DOWN_AFTER_POST -eq '1' -and $global:posted) -or ($env:STUB_DOWN_AFTER_END -eq '1' -and $global:ended)) { throw 'down' }; Add-Log ('HEALTH ' + $Uri) }`,
    `function schtasks.exe { Add-Log ('schtasks ' + ($args -join ' ')); if ($args -contains '/End') { $global:ended = $true } }`,
  ].join('\n');
  const stop = buildSupervisorStop('windows', 'powershell5' as never, PORT).manual;
  fs.writeFileSync(script, `${stubs}\n${stop}\n`, 'utf8');
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      STUB_LOG: logFile,
      STUB_TASK: opts.task ?? '<none>',
      // Default: the task's principal is the current user, in DOMAIN\user form.
      STUB_TASK_USER: opts.taskUser ?? `SOMEDOMAIN\\${process.env.USERNAME ?? ''}`,
      STUB_PID: opts.pid === undefined ? '4242' : (opts.pid === null ? '<none>' : opts.pid),
      STUB_DOWN_AFTER_POST: opts.healthDownAfterPost ? '1' : '0',
      STUB_DOWN_AFTER_END: opts.healthDownAfterEnd === false ? '0' : '1',
    },
  });
  if (r.error || r.status === null || r.status !== 0) {
    const why = r.error ? `error ${r.error.message}` : (r.status === null ? `killed by ${r.signal ?? 'unknown signal'} (timeout ${PS_TIMEOUT_MS} ms?)` : `exit ${r.status}`);
    throw new Error(`stop script ${name} failed: ${why}\nstderr: ${(r.stderr ?? '').trim()}\nstdout: ${(r.stdout ?? '').trim()}`);
  }
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  return { stdout: r.stdout, log };
}

describe.skipIf(!hasPs)('buildSupervisorStop: real emitted script with stubs (Windows only)', () => {
  it('case A: task Running and health goes down after the shutdown POST -> no schtasks /End, via task', () => {
    const r = runStop('caseA', { task: 'Running', healthDownAfterPost: true });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_VIA__ task');
    expect(r.log.some(l => l.startsWith('POST ') && l.endsWith('/api/shutdown'))).toBe(true);
    expect(r.log.filter(l => l.startsWith('schtasks'))).toEqual([]);
  });

  it('case B: task Running and health keeps answering -> schtasks /End runs after the shutdown POST, via task', () => {
    const r = runStop('caseB', { task: 'Running', healthDownAfterPost: false });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_VIA__ task');
    const post = r.log.findIndex(l => l.startsWith('POST '));
    const end = r.log.findIndex(l => l.startsWith('schtasks') && l.includes('/End'));
    expect(post).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(post);
    // Every health probe in the first wait precedes the /End.
    expect(r.log.slice(post + 1, end).every(l => l.startsWith('HEALTH '))).toBe(true);
    expect(r.log.filter(l => l.includes('/End'))).toHaveLength(1);
  });
});

describe.skipIf(!hasPs)('buildSupervisorStop: via is decided by task existence plus an integer health pid (Windows only)', () => {
  it('1: task exists but is not Running and /api/health answers pid 4242 -> via task', () => {
    const r = runStop('via1', { task: 'Ready', healthDownAfterPost: true, pid: '4242' });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_VIA__ task');
    expect(r.log.filter(l => l.startsWith('schtasks'))).toEqual([]);
  });

  it('2: a non-integer pid is manual and the injected text reaches no command', () => {
    const r = runStop('via2', { task: 'Ready', healthDownAfterPost: true, pid: '1; Remove-Item x' });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_VIA__ manual');
    expect(r.stdout).not.toContain('__APRA_FLEET_SUPERVISOR_VIA__ task');
    expect(r.log.join('\n')).not.toContain('Remove-Item');
  });

  it('3: no pid in the health reply, or a failing health call -> manual', () => {
    for (const [name, pid] of [['via3a', null], ['via3b', '<fail>']] as const) {
      const r = runStop(name, { task: 'Ready', healthDownAfterPost: true, pid });
      expect(r.stdout, name).toContain('__APRA_FLEET_SUPERVISOR_VIA__ manual');
    }
  });

  it('4: no ApraFleetSupervisor task -> manual, even with a valid pid', () => {
    const r = runStop('via4', { task: null, healthDownAfterPost: true, pid: '4242' });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_VIA__ manual');
  });

  it('5: task Running -> task (the old rule is kept), even without a pid', () => {
    const r = runStop('via5', { task: 'Running', healthDownAfterPost: true, pid: null });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_VIA__ task');
  });

  it('7: the lookup is pinned to the root task folder', () => {
    const r = runStop('via7', { task: 'Ready', healthDownAfterPost: true, pid: '4242' });
    expect(r.log.filter(l => l.startsWith('Get-ScheduledTask'))).toEqual(['Get-ScheduledTask path=\\']);
  });

  it('8: a task whose principal is another user -> manual, and it is never ended', () => {
    const r = runStop('via8', { task: 'Running', healthDownAfterPost: false, pid: '4242', taskUser: 'SOMEDOMAIN\\someone-else' });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_VIA__ manual');
    expect(r.log.filter(l => l.startsWith('schtasks'))).toEqual([]);
  });
});

/** Run the emitted windows task restart (as powershell -EncodedCommand, like a Git Bash member) with stubs. */
function runRestart(name: string, opts: { runRc: number; healthUp: boolean }): { stdout: string; status: number | null; log: string[] } {
  const logFile = path.join(tmp, `${name}.log`);
  const stubs = [
    `function Add-Log($m) { Add-Content -LiteralPath $env:STUB_LOG -Value $m }`,
    `function Start-Sleep { param($Seconds) }`,
    `function Get-ScheduledTask { param($TaskName, $TaskPath, $ErrorAction) Add-Log ('Get-ScheduledTask path=' + $TaskPath); [pscustomobject]@{ State = 'Ready' } }`,
    `function Invoke-WebRequest { param($Uri, $TimeoutSec, [switch]$UseBasicParsing) Add-Log ('HEALTH ' + $Uri); if ($env:STUB_UP -ne '1') { throw 'down' } }`,
    `function schtasks.exe { Add-Log ('schtasks ' + ($args -join ' ')); cmd.exe /c exit ([int]$env:STUB_RUN_RC) }`,
  ].join('\n');
  const plan = buildReplaceFullInstallPlan({
    home: 'C:\\Users\\u', targetOs: 'windows', shell: 'powershell5' as never, provider: 'claude', installerPath: 'unused', stamp: '20260101T000000Z', supervisor: { port: PORT, via: 'task' },
  });
  const script = `${stubs}\n${plan.supervisorRestart!.manual}`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL',
    env: { ...process.env, STUB_LOG: logFile, STUB_UP: opts.healthUp ? '1' : '0', STUB_RUN_RC: String(opts.runRc) },
  });
  if (r.error || r.status === null) throw new Error(`restart script ${name} did not finish: ${r.error?.message ?? r.signal}`);
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  return { stdout: r.stdout, status: r.status, log };
}

describe.skipIf(!hasPs)('task restart: schtasks /Run exit 0 is not success until /api/health answers (Windows only)', () => {
  it('health never answers -> NO_HEALTH, never UP, after a bounded number of probes', () => {
    const r = runRestart('rs1', { runRc: 0, healthUp: false });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_NO_HEALTH__');
    expect(r.stdout).not.toContain('__APRA_FLEET_SUPERVISOR_UP__');
    expect(r.log.filter(l => l.startsWith('HEALTH '))).toHaveLength(30);
    expect(r.log).toContain('Get-ScheduledTask path=\\');
  });

  it('health answers -> UP after one probe', () => {
    const r = runRestart('rs2', { runRc: 0, healthUp: true });
    expect(r.stdout).toContain('__APRA_FLEET_SUPERVISOR_UP__');
    expect(r.log.filter(l => l.startsWith('HEALTH '))).toEqual([`HEALTH http://localhost:${PORT}/api/health`]);
  });

  it('a failing /Run exits non-zero and never probes health', () => {
    const r = runRestart('rs3', { runRc: 1, healthUp: true });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('__APRA_FLEET_SUPERVISOR_UP__');
    expect(r.log.filter(l => l.startsWith('HEALTH '))).toEqual([]);
  });
});

describe('buildSupervisorStop: no process command line readers (all platforms)', () => {
  it('6: the emitted script uses no Get-CimInstance, Get-WmiObject or Win32_Process', () => {
    for (const [osName, shell] of [['windows', 'powershell5'], ['windows', 'gitbash'], ['linux', 'bash'], ['macos', 'zsh']] as const) {
      const forms = buildSupervisorStop(osName, shell as never, PORT);
      let text = forms.manual;
      const m = /-EncodedCommand (\S+)/.exec(text);
      if (m) text += '\n' + Buffer.from(m[1], 'base64').toString('utf16le');
      for (const bad of ['Get-CimInstance', 'Get-WmiObject', 'Win32_Process']) expect(text, `${osName}/${shell} ${bad}`).not.toContain(bad);
    }
  });
});
