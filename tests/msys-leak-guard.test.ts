import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain .mjs helper shared with the runners
import { findLeakedMsys, isMsysProcess, listProcesses, findMsysUsrBin } from '../scripts/msys-leak-guard.mjs';

// The Git Bash leak guard of scripts/run-all-tests.mjs and
// scripts/with-test-sandbox.mjs: which MSYS processes count as the run's,
// and (Windows) that the runner fails, names and kills one a suite leaked.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = 100;
const SINCE = 1_000_000;
const MARK = 'aft-Ab12Cd';
const proc = (pid: number, ppid: number, name: string, created: number, cmd = `${name} ${pid}`, p = `C:\\Program Files\\Git\\usr\\bin\\${name}`) => ({ pid, ppid, name, path: p, cmd, created });
const node = (pid: number, ppid: number, created: number) => proc(pid, ppid, 'node.exe', created, 'node', 'C:\\node\\node.exe');

describe('findLeakedMsys', () => {
  // As on a real Windows host: explorer's parent (userinit) has exited, so
  // every chain of the desktop session ends at a missing parent.
  const base = [
    proc(0, 0, 'System Idle Process', 0, '', ''),
    proc(4, 0, 'System', 1, '', ''),
    proc(50, 4242, 'explorer.exe', 10, 'explorer', 'C:\\Windows\\explorer.exe'),
    node(ROOT, 50, SINCE - 10),
  ];
  const find = (procs: object[]) => findLeakedMsys(procs, { rootPid: ROOT, sinceMs: SINCE, marker: MARK });
  const pids = (list: { pid: number }[]) => list.map((p) => p.pid).sort((a, b) => a - b);

  it('counts a bash under the run, not one started before the run or a non-MSYS tool', () => {
    const found = find([
      ...base,
      node(200, ROOT, SINCE + 1),
      proc(201, 200, 'bash.exe', SINCE + 2),
      proc(204, ROOT, 'bash.exe', SINCE - 5),
      proc(206, ROOT, 'git.exe', SINCE + 6, 'git', 'C:\\Program Files\\Git\\mingw64\\bin\\git.exe'),
    ]);
    expect(pids(found)).toEqual([201]);
    expect(found[0].how).toBe('child of the run');
  });

  it('never attributes another session: a chain through a live older process, or broken with no run marker', () => {
    const found = find([
      ...base,
      // Another session's shell: bash under a live, older claude-like process whose own parent has exited.
      node(300, 4360, SINCE - 500),
      proc(301, 300, 'bash.exe', SINCE + 3, 'bash -c "npm run build"'),
      proc(302, 301, 'sleep.exe', SINCE + 4, 'sleep 300'),
      // A shell of a session started during the run, whose launcher has exited: no marker.
      node(310, 4361, SINCE + 20),
      proc(311, 310, 'bash.exe', SINCE + 21, 'bash /tmp/tally.sh'),
      proc(312, 9999, 'tail.exe', SINCE + 22, 'tail -3'),
    ]);
    expect(found).toEqual([]);
  });

  it('attributes an orphan only with the run marker on its chain', () => {
    const found = find([
      ...base,
      proc(402, 999, 'bash.exe', SINCE + 3, `bash -c "exec sleep 120 # C:\\t\\${MARK}\\t\\x"`),
      proc(405, 402, 'sleep.exe', SINCE + 5, 'sleep 120'),
    ]);
    expect(pids(found)).toEqual([402, 405]);
    expect(found.map((p: { how: string }) => p.how)).toEqual(['orphan of the run', 'orphan of the run']);
  });

  it('treats a parent pid reused by a newer process as gone', () => {
    const procs = [...base, proc(300, 50, 'cmd.exe', SINCE + 50, 'cmd', 'C:\\Windows\\cmd.exe'), proc(301, 300, 'bash.exe', SINCE + 10, `bash ${MARK}`)];
    expect(find(procs).map((p: { how: string }) => p.how)).toEqual(['orphan of the run']);
  });

  it('recognises Git Bash and MSYS tools by name or usr\\bin path', () => {
    expect(isMsysProcess({ name: 'sh.exe', path: '' })).toBe(true);
    expect(isMsysProcess({ name: 'mktemp.exe', path: 'D:\\tools\\Git\\usr\\bin\\mktemp.exe' })).toBe(true);
    expect(isMsysProcess({ name: 'node.exe', path: 'C:\\node\\node.exe' })).toBe(false);
  });
});

describe('run-all-tests.mjs Git Bash leak guard (Windows)', () => {
  const gitUsrBin = process.platform === 'win32' ? findMsysUsrBin() : null;
  let scratch = '';
  let bash = '';
  beforeAll(() => {
    if (!gitUsrBin) return;
    // A private copy of usr\bin: its own MSYS shared state, so the stub's
    // bash never holds the host's /tmp mapping.
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'msys-leak-'));
    const usrBin = path.join(scratch, 'msys', 'usr', 'bin');
    fs.mkdirSync(usrBin, { recursive: true });
    fs.mkdirSync(path.join(scratch, 'msys', 'etc'));
    for (const f of fs.readdirSync(gitUsrBin, { withFileTypes: true })) {
      if (f.isFile()) fs.copyFileSync(path.join(gitUsrBin, f.name), path.join(usrBin, f.name));
    }
    fs.copyFileSync(path.join(gitUsrBin, '..', '..', 'etc', 'fstab'), path.join(scratch, 'msys', 'etc', 'fstab'));
    bash = path.join(usrBin, 'bash.exe');
  });
  const privateProcs = () => listProcesses().filter((x: { path?: string }) => scratch && (x.path || '').toLowerCase().startsWith(scratch.toLowerCase()));
  afterAll(() => {
    // Only this test's own private-copy processes.
    for (const p of privateProcs()) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('fails the run, names the leaked bash and kills it', async (ctx) => {
    ctx.skip(process.platform !== 'win32', 'Windows only: the guard lists Git Bash (MSYS) processes');
    ctx.skip(!gitUsrBin, 'Git for Windows not found');
    // A suite that leaves a bash running after it exits (an orphan). Like a
    // leaked test bash, its command line names a path in the run's sandbox.
    const stub = path.join(scratch, 'leaky.cjs');
    fs.writeFileSync(stub, `require('child_process').spawn(${JSON.stringify(bash)}, ['-c', 'exec sleep 120 # ' + process.env.APRA_TEST_SANDBOX_ROOT], { detached: true, stdio: 'ignore', windowsHide: true }).unref();\n`);
    const suites = JSON.stringify([{ name: 'leaky', cmd: 'node', args: [stub] }]);
    const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'run-all-tests.mjs')], {
      cwd: repoRoot, windowsHide: true,
      env: { ...process.env, APRA_TEST_SUITES_JSON: suites },
    });
    let err = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    expect(code).toBe(1);
    expect(err).toContain('Git Bash leak guard');
    expect(err).toContain('orphan of the run');
    expect(err).toContain('leaky suite FAILED the Git Bash leak guard');
    expect(privateProcs()).toEqual([]);
  }, 120_000);
});
