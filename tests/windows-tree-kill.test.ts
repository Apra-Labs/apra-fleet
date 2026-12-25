/**
 * The process-tree kill of PowerShell and cmd members on Windows: parents
 * before children, so a killed script cannot run its next step.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WindowsCommands, powershellEncodedArgs, windowsTreeKillPs } from '../src/os/windows.js';

const onWindows = process.platform === 'win32';
const decode = (cmd: string) => Buffer.from(cmd.split(' ').at(-1)!, 'base64').toString('utf16le');

describe('WindowsCommands.killPid', () => {
  const cmd = new WindowsCommands().killPid(5678);

  it('is one encoded powershell command, far below the command-line limit of cmd.exe', () => {
    expect(cmd).toMatch(/^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
    expect(cmd.length).toBeLessThan(4000);
  });

  it('runs the parents-first kill, and always taskkill on the tree after it', () => {
    expect(decode(cmd)).toBe(`${windowsTreeKillPs(5678)};taskkill /F /T /PID 5678 2>&1|Out-Null;exit 0`);
  });
});

describe.runIf(onWindows)('windowsTreeKillPs', () => {
  /** Runs the script with the process table and Stop-Process replaced; returns the pids it ended, in order. */
  const run = (tables: string[]) => {
    const fakes = [
      '$global:round=0',
      'function row($p,$pp,$t){[pscustomobject]@{ProcessId=[uint32]$p;ParentProcessId=[uint32]$pp;CreationDate=[datetime]::new(2020,1,1).AddSeconds($t)}}',
      `function Get-CimInstance{$global:round++;switch($global:round){${tables.map((t, i) => `${i + 1}{${t}}`).join(';')}}}`,
      'function Stop-Process{param($Id,[switch]$Force,$ErrorAction)[Console]::Out.WriteLine($Id)}',
    ].join(';');
    const out = execFileSync('powershell.exe', powershellEncodedArgs(`${fakes};${windowsTreeKillPs(100)};[Console]::Out.WriteLine('end')`), { encoding: 'utf8', windowsHide: true, timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim().split(/\s+/);
  };

  it('ends the root first, then its children, then what they started meanwhile', () => {
    // 400 names 200 as its parent but is older than it (a reused pid); 500 is unrelated.
    const first = 'row 300 200 3;row 200 100 2;row 100 1 1;row 400 200 0;row 500 1 1';
    expect(run([first, 'row 600 200 9;row 400 200 0;row 500 1 1', 'row 400 200 0;row 500 1 1'])).toEqual(['100', '200', '300', '600', 'end']);
  });

  it('ends nothing, and does not fail, when the process table cannot be read or the root is gone', () => {
    expect(run(["throw 'Access denied'"])).toEqual(['end']);
    expect(run(['row 200 100 2'])).toEqual(['end']);
  });

  it('ends a real tree', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-treekill-'));
    const script = path.join(dir, 'tree.cmd');
    const next = path.join(dir, 'next-step');
    fs.writeFileSync(script, `@echo off\r\n"${process.execPath}" -e "console.log(process.pid);setInterval(()=>{},1000)"\r\necho x>"${next}"\r\n`);
    const root = spawn('cmd.exe', ['/d', '/c', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const leaf = Number(await new Promise<string>((resolve) => root.stdout!.once('data', (d) => resolve(String(d)))));
      const exited = new Promise((resolve) => root.once('exit', resolve));
      execFileSync('cmd.exe', ['/d', '/c', new WindowsCommands().killPid(root.pid!)], { windowsHide: true, timeout: 60_000, stdio: 'ignore' });
      await exited;
      expect(() => process.kill(leaf, 0)).toThrow();
      expect(fs.existsSync(next)).toBe(false);
    } finally {
      root.kill();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
