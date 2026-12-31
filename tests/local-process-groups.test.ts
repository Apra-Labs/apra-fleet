import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  trackLocalProcessGroup,
  releaseLocalProcessGroup,
  trackedLocalProcessGroups,
  killTrackedLocalProcessGroupsSync,
} from '../src/utils/local-process-groups.js';

// Local POSIX dispatches run in a process group of their own, so a signal to
// the server's group no longer reaches them: the server must end those
// groups itself when it exits. POSIX only (no process groups on Windows).

const isWindows = process.platform === 'win32';
const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.join(here, '..', 'src', 'utils', 'local-process-groups.ts')).href;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch { return false; }
}
async function waitFor(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

const strays: number[] = [];
afterEach(() => {
  for (const pgid of strays.splice(0)) { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
});

describe.skipIf(isWindows)('local dispatch process groups end with the server', () => {
  it('kills a tracked group, including a descendant whose parent already exited', async () => {
    // The leader starts a background sleep and exits at once: the sleep is
    // re-parented but stays in the leader's group.
    const child = spawn('sh', ['-c', 'sleep 30 & echo $!; exit 0'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    strays.push(child.pid!);
    let out = '';
    child.stdout!.on('data', (d) => { out += String(d); });
    trackLocalProcessGroup(child.pid);
    await new Promise((r) => child.on('close', r));
    const orphan = Number(out.trim());
    expect(alive(orphan)).toBe(true);
    releaseLocalProcessGroup(child.pid);
    expect(trackedLocalProcessGroups()).toContain(child.pid); // still has a live member
    killTrackedLocalProcessGroupsSync();
    expect(await waitFor(() => !alive(orphan))).toBe(true);
    expect(trackedLocalProcessGroups()).not.toContain(child.pid);
  });

  it('forgets a group once nothing in it is left', async () => {
    const child = spawn('sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
    trackLocalProcessGroup(child.pid);
    await new Promise((r) => child.on('close', r));
    await waitFor(() => !groupAlive(child.pid!));
    releaseLocalProcessGroup(child.pid);
    expect(trackedLocalProcessGroups()).not.toContain(child.pid);
  });

  for (const how of ['normal exit', 'SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    it(`a server process that ends by ${how} takes its local dispatch groups with it`, async () => {
      // A stand-in server: tracks one detached dispatch group, installs a
      // signal handler that exits (as installShutdownHandlers' graceful path
      // does), prints the dispatch's pid, then exits or waits for the signal.
      const script = [
        `const { spawn } = await import('node:child_process');`,
        `const m = await import(${JSON.stringify(moduleUrl)});`,
        `for (const s of ['SIGTERM','SIGINT','SIGHUP']) process.on(s, () => process.exit(0));`,
        `const c = spawn('sh', ['-c', 'sleep 30 & sleep 30 & wait'], { detached: true, stdio: 'ignore' });`,
        `m.trackLocalProcessGroup(c.pid);`,
        `console.log(c.pid);`,
        how === 'normal exit' ? `setTimeout(() => process.exit(0), 200);` : `setInterval(() => {}, 1000);`,
      ].join('\n');
      const server = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      server.stdout!.on('data', (d) => { out += String(d); });
      expect(await waitFor(() => /\d+/.test(out), 10_000)).toBe(true);
      const pgid = Number(out.trim().split('\n')[0]);
      strays.push(pgid);
      expect(groupAlive(pgid)).toBe(true);
      if (how !== 'normal exit') server.kill(how);
      await new Promise((r) => server.on('close', r));
      expect(await waitFor(() => !groupAlive(pgid))).toBe(true);
    }, 20_000);
  }

  it('never tracks pid 0/1 or the server itself', () => {
    trackLocalProcessGroup(0);
    trackLocalProcessGroup(1);
    trackLocalProcessGroup(process.pid);
    const tracked = trackedLocalProcessGroups();
    expect(tracked).not.toContain(0);
    expect(tracked).not.toContain(1);
    expect(tracked).not.toContain(process.pid);
  });
});

describe.skipIf(!isWindows)('local dispatch process groups on Windows', () => {
  it('tracks nothing (no process groups are created there)', () => {
    trackLocalProcessGroup(4242);
    expect(trackedLocalProcessGroups()).toEqual([]);
  });
});
