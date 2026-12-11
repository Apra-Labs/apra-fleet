/**
 * A long-running task's wrapper script and command files embed the resolved
 * command (a live secret's token included). They are deleted when the task
 * ends, and by the stop step that kills it. Text checks on both OS flavours,
 * plus a real bash run of each path where bash maps paths natively.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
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
  it('POSIX stop command removes main.cmd, restart.cmd and run.sh', () => {
    const { command } = stopTaskStep('cleanup-t1', false);
    for (const f of ['main.cmd', 'restart.cmd', 'run.sh']) expect(command).toContain(`~/.fleet-tasks/cleanup-t1/${f}`);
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
      for (const f of ['main.cmd', 'restart.cmd', 'run.sh']) fs.writeFileSync(path.join(dir, f), 'echo x');
      fs.writeFileSync(path.join(dir, 'task.pid'), '99999999');
      const r = spawnSync('bash', ['-c', stopTaskStep('cleanup-t1', false).command], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
      expect(r.stdout).toContain('stopped');
      expect(fs.readdirSync(dir)).toEqual(['task.pid']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
