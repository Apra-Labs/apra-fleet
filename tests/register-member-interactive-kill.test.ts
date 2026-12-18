import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { killLaunchedInteractive, trackLaunchedInteractive } from '../src/tools/register-member.js';

// The remembered interactive claude pid is killed only through the handle of a
// process this server launched and that still runs. Only children this test
// spawned are ever signalled.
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

describe('killLaunchedInteractive', () => {
  it('kills a still-running claude this server launched', async () => {
    const own = idle();
    trackLaunchedInteractive(own);
    expect(killLaunchedInteractive(own.pid!, 'm1')).toBe(true);
    await exited(own);
  }, 30_000);

  it('does not kill a remembered pid this server did not launch (an unrelated process that reused it)', async () => {
    const unrelated = idle();
    expect(killLaunchedInteractive(unrelated.pid!, 'm1')).toBe(false);
    await new Promise(r => setTimeout(r, 500));
    expect(alive(unrelated.pid!)).toBe(true);
  }, 30_000);

  it('does not kill through a launched handle that has already exited', async () => {
    const own = idle();
    trackLaunchedInteractive(own);
    own.kill('SIGKILL');
    await exited(own);
    expect(killLaunchedInteractive(own.pid!, 'm1')).toBe(false);
  }, 30_000);
});
