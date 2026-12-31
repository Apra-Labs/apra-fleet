import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  trackLocalProcessGroup,
  releaseLocalProcessGroup,
  trackedLocalProcessGroups,
  killTrackedLocalProcessGroupsSync,
  setTrackedStartTimeForTest,
  processStartTime,
} from '../src/utils/local-process-groups.js';

// A local POSIX LLM dispatch runs in a process group of its own, so a signal
// to the server's group no longer reaches it: the server ends that group
// itself when it exits, but only while the dispatch's own process still runs.
// execute_command (long_running included) and anything a finished agent
// backgrounded survive the server as on main. POSIX only. No test here
// depends on timing: every wait is on a condition.

const isWindows = process.platform === 'win32';

/** Alive and not a zombie. */
function running(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  return processStartTime(pid) !== null;
}
async function until(cond: () => boolean, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}
/** First line of a stream that matches `re` (waits on the data, not a clock). */
function lineMatching(stream: NodeJS.ReadableStream, re: RegExp): Promise<RegExpMatchArray> {
  return new Promise((resolve, reject) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += String(d);
      const m = buf.match(re);
      if (m) resolve(m);
    });
    stream.on('end', () => reject(new Error(`stream ended without ${re}: ${buf}`)));
  });
}

const strays: number[] = [];
afterEach(() => {
  for (const pid of strays.splice(0)) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* not a group */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

describe.skipIf(isWindows)('local LLM dispatch process groups (registry)', () => {
  it('ends a tracked group whose leader still runs, descendants included', async () => {
    const child = spawn('sh', ['-c', 'sleep 300 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    strays.push(child.pid!);
    const [, bg] = await lineMatching(child.stdout!, /(\d+)\n/);
    strays.push(Number(bg));
    trackLocalProcessGroup(child.pid);
    expect(trackedLocalProcessGroups()).toContain(child.pid);
    killTrackedLocalProcessGroupsSync();
    expect(await until(() => !running(Number(bg)))).toBe(true);
    expect(trackedLocalProcessGroups()).not.toContain(child.pid);
  });

  it('leaves alone what a finished dispatch backgrounded: its group is dropped when the leader exits', async () => {
    // The leader waits on stdin, so it is tracked while it runs; closing
    // stdin ends it (no timing involved).
    const child = spawn('sh', ['-c', 'nohup sleep 300 >/dev/null 2>&1 & echo $!; read _x'], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = new Promise((r) => child.once('exit', r));
    strays.push(child.pid!);
    const [, bg] = await lineMatching(child.stdout!, /(\d+)\n/);
    strays.push(Number(bg));
    trackLocalProcessGroup(child.pid);
    expect(trackedLocalProcessGroups()).toContain(child.pid);
    child.stdin!.end();
    await exited;
    releaseLocalProcessGroup(child.pid); // what LocalStrategy does on the leader's exit
    killTrackedLocalProcessGroupsSync();
    expect(running(Number(bg))).toBe(true);
  });

  it('a leader that exited without release is still never signalled (start time no longer matches)', async () => {
    // The leader waits on stdin, so it is tracked while it runs; closing
    // stdin ends it (no timing involved).
    const child = spawn('sh', ['-c', 'nohup sleep 300 >/dev/null 2>&1 & echo $!; read _x'], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = new Promise((r) => child.once('exit', r));
    strays.push(child.pid!);
    const [, bg] = await lineMatching(child.stdout!, /(\d+)\n/);
    strays.push(Number(bg));
    trackLocalProcessGroup(child.pid);
    expect(trackedLocalProcessGroups()).toContain(child.pid);
    child.stdin!.end();
    await exited;
    killTrackedLocalProcessGroupsSync();
    expect(running(Number(bg))).toBe(true);
  });

  it('pid reuse: a group whose leader is now another process is never signalled', async () => {
    const other = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
    strays.push(other.pid!);
    await until(() => running(other.pid!));
    trackLocalProcessGroup(other.pid);
    setTrackedStartTimeForTest(other.pid!, 'a-different-process');
    killTrackedLocalProcessGroupsSync();
    expect(running(other.pid!)).toBe(true);
  });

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

// A stand-in server built from dist/: runs commands through the real
// LocalStrategy, prints the pids it needs to, then exits the way a server
// does. Needs `npm run build` first (as server-lifecycle.test.ts does).
const distStrategy = new URL('../dist/services/strategy.js', import.meta.url);

/** Collects a stream's text; `wait(re)` resolves once the text so far matches. */
function collect(stream: NodeJS.ReadableStream) {
  let buf = '';
  let ended = false;
  const waiters: Array<() => void> = [];
  stream.on('data', (d) => { buf += String(d); for (const w of waiters.splice(0)) w(); });
  stream.on('end', () => { ended = true; for (const w of waiters.splice(0)) w(); });
  const wait = (re: RegExp): Promise<RegExpMatchArray> => new Promise((resolve, reject) => {
    const check = () => {
      const m = buf.match(re);
      if (m) return resolve(m);
      if (ended) return reject(new Error(`output ended without ${re}: ${buf}`));
      waiters.push(check);
    };
    check();
  });
  return { wait };
}

function standInServer(body: string[]) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lpg-'));
  const script = [
    `const { getStrategy } = await import(${JSON.stringify(distStrategy.href)});`,
    `for (const s of ['SIGTERM','SIGINT','SIGHUP']) process.on(s, () => process.exit(0));`,
    `const agent = { id: 'lpg-test', friendlyName: 'lpg-test', agentType: 'local', os: ${JSON.stringify(process.platform === 'darwin' ? 'macos' : 'linux')}, workFolder: ${JSON.stringify(work)} };`,
    `const strategy = getStrategy(agent);`,
    ...body,
  ].join('\n');
  const server = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, APRA_FLEET_DATA_DIR: work },
  });
  return { server, out: collect(server.stdout!) };
}

describe.skipIf(isWindows)('local process groups across a server exit (dist/)', () => {
  it('dist/ is built', () => {
    expect(fs.existsSync(distStrategy), 'dist/ missing -- run npm run build first').toBe(true);
  });

  for (const how of ['exit', 'SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    it(`server ends by ${how}: a running LLM dispatch is ended, a long_running-style command survives`, async () => {
      const { server, out } = standInServer([
        // execute_command shape (long_running launches with nohup ... &): no own group, not tracked.
        `const cmd = await strategy.execCommand('nohup sleep 300 >/dev/null 2>&1 & echo CMD=$!', 10000);`,
        `console.log(cmd.stdout.trim());`,
        // A running agent CLI (LLM dispatch): own group, tracked while it runs.
        `const agentPid = await new Promise((resolve) => {`,
        `  strategy.execCommand('echo FLEET_PID:$$; exec sleep 300', 600000, undefined, resolve, undefined, { llmDispatch: true }).catch(() => {});`,
        `});`,
        `console.log('AGENT=' + agentPid);`,
        how === 'exit' ? `process.exit(0);` : `console.log('READY'); setInterval(() => {}, 1000);`,
      ]);
      const [, cmdPid] = await out.wait(/CMD=(\d+)/);
      const [, agentPid] = await out.wait(/AGENT=(\d+)/);
      strays.push(Number(cmdPid), Number(agentPid));
      if (how !== 'exit') {
        await out.wait(/READY/);
        server.kill(how);
      }
      await new Promise((r) => server.once('close', r));
      expect(await until(() => !running(Number(agentPid)))).toBe(true);
      expect(running(Number(cmdPid))).toBe(true);
    }, 30_000);
  }

  it('a non-LLM command that ignores TERM times out without blocking the event loop, and settles only once it is dead', async () => {
    const { server, out } = standInServer([
      `let ticks = 0; let pid = 0;`,
      `const timer = setInterval(() => { ticks++; }, 50);`,
      `const p = strategy.execCommand("trap '' TERM; echo FLEET_PID:$$; while :; do sleep 0.2; done", 500, undefined, (n) => { pid = n; });`,
      `try { await p; console.log('RESOLVED'); } catch (e) {`,
      // A zombie (dead, not yet reaped) counts as dead.
      `  const fs = await import('node:fs');`,
      `  let alive = true; try { process.kill(pid, 0); try { alive = !/\\) Z/.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8')); } catch { /* no /proc */ } } catch { alive = false; }`,
      `  console.log('REJECTED ticks=' + ticks + ' alive=' + alive + ' pid=' + pid);`,
      `}`,
      `clearInterval(timer); process.exit(0);`,
    ]);
    const [, ticks, alive, pid] = await out.wait(/REJECTED ticks=(\d+) alive=(\w+) pid=(\d+)/);
    strays.push(Number(pid));
    await new Promise((r) => server.once('close', r));
    // The kill waits out a TERM grace (about 2 s) before KILL: a synchronous
    // kill would freeze the interval for all of it.
    expect(Number(ticks)).toBeGreaterThan(20);
    expect(Number(pid)).toBeGreaterThan(0);
    expect(alive).toBe('false');
  }, 30_000);

  it('a service a finished LLM dispatch backgrounded survives the server exit', async () => {
    const { server, out } = standInServer([
      `const r = await strategy.execCommand('nohup sleep 300 >/dev/null 2>&1 & echo SVC=$!', 10000, undefined, undefined, undefined, { llmDispatch: true });`,
      `console.log(r.stdout.trim());`,
      `process.exit(0);`,
    ]);
    const [, svc] = await out.wait(/SVC=(\d+)/);
    strays.push(Number(svc));
    await new Promise((r) => server.once('close', r));
    expect(running(Number(svc))).toBe(true);
  }, 30_000);
});
