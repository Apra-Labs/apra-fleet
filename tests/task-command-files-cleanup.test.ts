/**
 * A long-running task's wrapper script and command files embed the resolved
 * command (a live secret's token included). They are deleted when the task
 * ends, and by the stop step that kills it. Text checks on both OS flavours,
 * plus a real bash run of each path where bash maps paths natively.
 */
import { describe, it, expect, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateTaskWrapper, generateTaskWrapperWindows } from '../src/services/cloud/task-wrapper.js';
import { stopTaskStep } from '../src/tools/monitor-task.js';

const config = { taskId: 'cleanup-t1', command: 'echo SECRET-CANARY', maxRetries: 0, activityIntervalSec: 1 } as never;

function bashAvailable(): boolean {
  return spawnSync('bash', ['-c', 'true']).status === 0;
}

function ps1Script(command: string): string {
  const m = /-EncodedCommand\s+(\S+)/.exec(command);
  return m ? Buffer.from(m[1], 'base64').toString('utf16le') : command;
}

describe('task wrapper deletes its command-bearing files at task end', () => {
  it('POSIX wrapper removes task.pid, main.cmd, restart.cmd and run.sh', () => {
    const s = generateTaskWrapper(config);
    const rm = s.split('\n').find((l) => l.includes('rm -f') && l.includes('task.pid')) ?? '';
    for (const f of ['task.pid', 'main.cmd', 'restart.cmd', 'run.sh']) expect(rm).toContain(`TASK_DIR/${f}`);
  });

  it('Windows wrapper removes task.pid and run.ps1', () => {
    const s = generateTaskWrapperWindows(config);
    const rm = s.split('\n').find((l) => l.includes('Remove-Item') && l.includes('task.pid')) ?? '';
    expect(rm).toContain('run.ps1');
  });

  it.skipIf(!bashAvailable())('a real bash run leaves no command-bearing file behind', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-clean-'));
    try {
      const dir = path.join(home, '.fleet-tasks', 'cleanup-t1');
      fs.mkdirSync(dir, { recursive: true });
      const run = path.join(dir, 'run.sh');
      fs.writeFileSync(run, generateTaskWrapper(config));
      const r = spawnSync('bash', [run], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
      expect(r.status).toBe(0);
      const left = fs.readdirSync(dir);
      for (const f of ['main.cmd', 'restart.cmd', 'run.sh', 'task.pid']) expect(left).not.toContain(f);
      expect(left).toContain('task.log');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the stop step deletes the command-bearing files after the kill', () => {
  it('POSIX stop command removes main.cmd, restart.cmd, run.sh and mask.list', () => {
    const { command } = stopTaskStep('cleanup-t1', false);
    for (const f of ['main.cmd', 'restart.cmd', 'run.sh', 'mask.list']) expect(command).toContain(`~/.fleet-tasks/cleanup-t1/${f}`);
    expect(command.indexOf('rm -f')).toBeGreaterThan(command.indexOf('_fleet_kill_tree "$k"'));
  });

  it('Windows stop command removes run.ps1 after the kill', () => {
    const script = ps1Script(stopTaskStep('cleanup-t1', true).command);
    expect(script).toContain('cleanup-t1\\run.ps1');
    expect(script.indexOf('Remove-Item')).toBeGreaterThan(script.indexOf('Stop-Process'));
  });

  it.skipIf(!bashAvailable())('a real bash run of the POSIX stop command deletes the files', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-stop-'));
    try {
      const dir = path.join(home, '.fleet-tasks', 'cleanup-t1');
      fs.mkdirSync(dir, { recursive: true });
      for (const f of ['main.cmd', 'restart.cmd', 'run.sh', 'mask.list']) fs.writeFileSync(path.join(dir, f), 'echo x');
      fs.writeFileSync(path.join(dir, 'task.pid'), '99999999');
      const r = spawnSync('bash', ['-c', stopTaskStep('cleanup-t1', false).command], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
      expect(r.stdout).toContain('stopped');
      expect(fs.readdirSync(dir)).toEqual(['task.pid']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== 'win32')('the Windows stop step ends only the processes of the task', () => {
  type Row = [pid: number, parent: number, second: number];
  /** Runs the real script against a made-up process table; task.pid (100) is written at second 10. */
  function stopped(table: Row[], says = 'stopped', broken = false): number[] {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-tree-'));
    try {
      const dir = path.join(home, '.fleet-tasks', 'cleanup-t1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'task.pid'), '100');
      fs.writeFileSync(path.join(dir, 'run.ps1'), 'x');
      const base = new Date(2026, 0, 5, 12, 0, 0).getTime();
      fs.utimesSync(path.join(dir, 'task.pid'), new Date(base + 10_000), new Date(base + 10_000));
      const rows = table.map(([pid, parent, second]) => `[pscustomobject]@{ProcessId=${pid};ParentProcessId=${parent};CreationDate=([datetime]'2026-01-05T12:00:00').AddSeconds(${second})}`).join(',');
      const fake = `$table = @(${rows}); function Get-CimInstance { param($Class, $Filter, $ErrorAction) ${broken ? "throw 'no process list'; " : ''}$n, $v = $Filter -split '='; $table | Where-Object { $_.$n -eq [int]$v } }; `
        + 'function Stop-Process { param($Id, [switch]$Force, $ErrorAction) if ($table.ProcessId -contains $Id) { Write-Output "ended $Id" } }; ';
      const script = path.join(home, 'stop.ps1');
      fs.writeFileSync(script, fake + ps1Script(stopTaskStep('cleanup-t1', true).command));
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { env: { ...process.env, USERPROFILE: home }, encoding: 'utf8' });
      expect(r.stdout, r.stderr).toContain(says);
      expect(fs.existsSync(path.join(dir, 'run.ps1'))).toBe(false);
      return [...r.stdout.matchAll(/ended (\d+)/g)].map((m) => Number(m[1]));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it('ends the wrapper first, then its tree, and no older process with a reused parent number', () => {
    expect(stopped([[100, 1, 9], [101, 100, 12], [102, 101, 13], [200, 100, 3], [201, 101, 4], [202, 200, 5]])).toEqual([100, 102, 101]);
  }, 60_000);

  it('the wrapper is gone: ends what it left running', () => {
    expect(stopped([[101, 100, 12], [200, 100, 3]])).toEqual([101]);
  }, 60_000);

  it('its number belongs to a younger process now: ends what the task left, not that process and its children', () => {
    expect(stopped([[100, 1, 50], [101, 100, 12], [300, 100, 51]], 'was left alone')).toEqual([101]);
  }, 60_000);

  it('a clock that was set back a little does not save the wrapper', () => {
    expect(stopped([[100, 1, 13], [101, 100, 14]])).toEqual([100, 101]);
  }, 60_000);

  it('no process list: ends the wrapper and says that it was only that', () => {
    expect(stopped([[100, 1, 9], [101, 100, 12]], 'wrapper only', true)).toEqual([100]);
  }, 60_000);

  it('a real tree is gone afterwards', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-real-'));
    const child = spawn(process.execPath, ['-e', "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)']);console.log(c.pid);setInterval(()=>{},1000)"]);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      const inner = Number(await new Promise<string>((done) => child.stdout.once('data', (d) => done(String(d)))));
      const dir = path.join(home, '.fleet-tasks', 'cleanup-t1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'task.pid'), String(child.pid));
      const script = path.join(home, 'stop.ps1');
      fs.writeFileSync(script, ps1Script(stopTaskStep('cleanup-t1', true).command));
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { env: { ...process.env, USERPROFILE: home } });
      await vi.waitFor(() => expect([child.pid!, inner].filter(alive)).toEqual([]), { timeout: 20_000 });
    } finally {
      child.kill();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
