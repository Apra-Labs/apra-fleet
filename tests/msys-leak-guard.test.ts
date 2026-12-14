import { describe, it, expect, afterEach } from 'vitest';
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
const proc = (pid: number, ppid: number, name: string, created: number, p = `C:\\Program Files\\Git\\usr\\bin\\${name}`) => ({ pid, ppid, name, path: p, cmd: `${name} ${pid}`, created });

describe('findLeakedMsys', () => {
  const base = [
    proc(0, 0, 'System Idle Process', 0, ''),
    proc(4, 0, 'System', 1, ''),
    proc(50, 4, 'explorer.exe', 10, 'C:\\Windows\\explorer.exe'),
    proc(ROOT, 50, 'node.exe', SINCE - 10, 'C:\\node\\node.exe'),
  ];
  const pids = (list: { pid: number }[]) => list.map((p) => p.pid).sort((a, b) => a - b);

  it('counts a bash under the run and an orphan, not a shell of another session or one started before the run', () => {
    const procs = [
      ...base,
      proc(200, ROOT, 'node.exe', SINCE + 1, 'C:\\node\\node.exe'),
      proc(201, 200, 'bash.exe', SINCE + 2), // child of the run
      proc(202, 999, 'bash.exe', SINCE + 3), // parent gone: orphan
      proc(203, 50, 'bash.exe', SINCE + 4), // another session's shell
      proc(204, ROOT, 'bash.exe', SINCE - 5), // older than the run
      proc(205, 202, 'sleep.exe', SINCE + 5), // a tool under the orphan
      proc(206, ROOT, 'git.exe', SINCE + 6, 'C:\\Program Files\\Git\\mingw64\\bin\\git.exe'), // not MSYS
    ];
    const found = findLeakedMsys(procs, { rootPid: ROOT, sinceMs: SINCE });
    expect(pids(found)).toEqual([201, 202, 205]);
    expect(found.find((p: { pid: number }) => p.pid === 201).how).toBe('child of the run');
    expect(found.find((p: { pid: number }) => p.pid === 205).how).toBe('orphan');
  });

  it('treats a parent pid reused by a newer process as gone', () => {
    const procs = [...base, proc(300, 50, 'cmd.exe', SINCE + 50, 'C:\\Windows\\cmd.exe'), proc(301, 300, 'bash.exe', SINCE + 10)];
    expect(findLeakedMsys(procs, { rootPid: ROOT, sinceMs: SINCE }).map((p: { how: string }) => p.how)).toEqual(['orphan']);
  });

  it('recognises Git Bash and MSYS tools by name or usr\\bin path', () => {
    expect(isMsysProcess({ name: 'sh.exe', path: '' })).toBe(true);
    expect(isMsysProcess({ name: 'mktemp.exe', path: 'D:\\tools\\Git\\usr\\bin\\mktemp.exe' })).toBe(true);
    expect(isMsysProcess({ name: 'node.exe', path: 'C:\\node\\node.exe' })).toBe(false);
  });
});

describe('run-all-tests.mjs Git Bash leak guard (Windows)', () => {
  const marker = `APRA_MSYS_LEAK_STUB_${process.pid}_${Date.now()}`;
  const usrBin = process.platform === 'win32' ? findMsysUsrBin() : null;
  let dir = '';
  afterEach(() => {
    for (const p of listProcesses().filter((x: { cmd?: string }) => (x.cmd || '').includes(marker))) {
      spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fails the run, names the leaked bash and kills it', async (ctx) => {
    ctx.skip(process.platform !== 'win32', 'Windows only: the guard lists Git Bash (MSYS) processes');
    ctx.skip(!usrBin, 'Git for Windows not found');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msys-leak-'));
    // A suite that leaves a bash running after it exits (an orphan).
    const stub = path.join(dir, 'leaky.cjs');
    fs.writeFileSync(stub, `require('child_process').spawn(${JSON.stringify(path.join(usrBin, 'bash.exe'))}, ['-c', 'exec sleep 120 # ${marker}'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();\n`);
    const suites = JSON.stringify([{ name: 'leaky', cmd: 'node', args: [stub] }]);
    const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'run-all-tests.mjs')], {
      cwd: repoRoot, windowsHide: true,
      env: { ...process.env, APRA_TEST_SUITES_JSON: suites, CI: 'true', APRA_TEST_MSYS_GUARD_MATCH: marker },
    });
    let err = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    expect(code).toBe(1);
    expect(err).toContain('Git Bash leak guard');
    expect(err).toContain(marker);
    expect(err).toContain('leaky suite FAILED the Git Bash leak guard');
    expect(listProcesses().filter((x: { cmd?: string }) => (x.cmd || '').includes(marker))).toEqual([]);
  }, 120_000);
});
