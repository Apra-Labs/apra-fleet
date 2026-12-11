import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { killSpawnedChild } from '../src/services/auth-socket.js';

// The auth terminal launcher is killed through its own handle, never a bare
// remembered pid: once the launcher exits its pid can belong to an unrelated
// process. Only children this test spawned are ever signalled.
const spawned: ChildProcess[] = [];
function idle(): ChildProcess {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore', windowsHide: true });
  spawned.push(c);
  return c;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}
async function exited(c: ChildProcess): Promise<void> {
  if (c.exitCode !== null || c.signalCode !== null) return;
  await new Promise<void>(resolve => c.once('exit', () => resolve()));
}

afterEach(() => {
  for (const c of spawned.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  }
});

describe('killSpawnedChild', () => {
  it('kills a launcher that is still running', async () => {
    const own = idle();
    killSpawnedChild(own);
    await exited(own);
    expect(own.exitCode !== null || own.signalCode !== null).toBe(true);
  }, 30_000);

  it('does not kill the pid of an exited launcher, even when an unrelated process now holds it', async () => {
    const launcher = idle();
    launcher.kill('SIGKILL');
    await exited(launcher);
    const unrelated = idle();
    // Simulate pid reuse: the exited launcher's remembered pid now names the unrelated process.
    const reused = { pid: unrelated.pid, exitCode: launcher.exitCode, signalCode: launcher.signalCode } as unknown as ChildProcess;
    killSpawnedChild(reused);
    await new Promise(r => setTimeout(r, 500));
    expect(alive(unrelated.pid!)).toBe(true);
  }, 30_000);

  it('ignores a missing handle', () => {
    expect(() => killSpawnedChild(undefined)).not.toThrow();
  });
});
