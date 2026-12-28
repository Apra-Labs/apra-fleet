/**
 * The condition of the supervisor's backlog export: a sprint's backlog
 * commands WAIT, not fail, while the export runs in the same clone.
 *
 * Real bd on a throwaway database in a temp folder (HOME, USERPROFILE,
 * APPDATA, LOCALAPPDATA, APRA_FLEET_DATA_DIR and FLEET_SE_DATA_DIR point into
 * it, on process.env too, so every bd this file starts sees only them).
 *
 * 1. The held lock. Every bd process opens the embedded Dolt database, whose
 *    engine takes the lock file `.beads/embeddeddolt/<db>/.dolt/noms/LOCK`
 *    exclusively; a second process waits until it is free. The test holds that
 *    lock itself for a measured time (LockFileEx on Windows, flock elsewhere,
 *    as the engine does) and starts each engine command while it is held: the
 *    command must finish only after the release, and succeed. A command that
 *    never opens the database is marked so and must finish while the lock is
 *    still held. One write waits behind a hold longer than the export's own
 *    60 s limit.
 * 2. The real export. The supervisor's own export runner
 *    (realBacklogExportRunners.runExport) runs while commands are started.
 *
 * The command list is every bd command the engine issues on the backlog
 * member (enumerated from packages/apra-fleet-se/fleet-sprint; see the build
 * report). `bd init --remote <url>` is the one left out: the engine runs it
 * only on a member without a database, where nothing holds this lock.
 * Skipped when bd is not on PATH.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { realBacklogExportRunners } from '../../packages/apra-fleet-se/src/supervisor/backlog-export.mjs';

const ISSUES = 3000;
const HOLD_MS = 4000;
const LONG_HOLD_MS = 65_000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-lock-wait-'));
const home = path.join(root, 'home');
const db = path.join(root, 'db');
/** A small second database for the real rename (slow on thousands of issues). */
const smallDb = path.join(root, 'db-small');
const remote = path.join(root, 'remote');
const remoteUrl = `file:///${remote.replace(/\\/g, '/').replace(/^\//, '')}`;
const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), LOCALAPPDATA: path.join(home, 'Local'),
  APRA_FLEET_DATA_DIR: path.join(root, 'fleet'), FLEET_SE_DATA_DIR: path.join(root, 'se'), BEADS_ACTOR: 'lock-wait-test',
};

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'APRA_FLEET_DATA_DIR', 'FLEET_SE_DATA_DIR', 'BEADS_ACTOR'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
for (const k of ENV_KEYS) process.env[k] = env[k];
const restoreEnv = () => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } };

function hasBd(): boolean {
  try { execFileSync('bd', ['version'], { stdio: 'ignore', shell: process.platform === 'win32', timeout: 30_000, env }); return true; } catch { return false; }
}
function hasLocker(): boolean {
  if (process.platform === 'win32') return true;
  return spawnSync('python3', ['-c', 'import fcntl'], { stdio: 'ignore' }).status === 0;
}

type Run = { code: number | null; out: string; err: string; startedAt: number; endedAt: number };
function sh(cmd: string, cwd = db): Promise<Run> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const p = spawn(cmd, { cwd, env, shell: true, windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (b) => { out += b; });
    p.stderr.on('data', (b) => { err += b; });
    p.on('close', (code) => resolve({ code, out, err, startedAt, endedAt: Date.now() }));
  });
}

/** The Dolt engine's lock file of the test database. */
function nomsLock(dir: string): string {
  const base = path.join(dir, '.beads', 'embeddeddolt');
  for (const d of fs.readdirSync(base)) {
    const f = path.join(base, d, '.dolt', 'noms', 'LOCK');
    if (fs.existsSync(f)) return f;
  }
  throw new Error(`no noms/LOCK under ${base}`);
}

const PS_LOCK = `
$p = [Console]::In.ReadLine()
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class TestLock {
  [StructLayout(LayoutKind.Sequential)] public struct OVERLAPPED { public IntPtr Internal; public IntPtr InternalHigh; public uint Offset; public uint OffsetHigh; public IntPtr hEvent; }
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool LockFileEx(SafeFileHandle h, uint flags, uint reserved, uint lo, uint hi, ref OVERLAPPED o);
  public static bool Lock(SafeFileHandle h) { var o = new OVERLAPPED(); return LockFileEx(h, 2, 0, 0xFFFFFFFF, 0xFFFFFFFF, ref o); }
}
'@
$fs = [System.IO.File]::Open($p, 'Open', 'Read', 'ReadWrite, Delete')
if (-not [TestLock]::Lock($fs.SafeFileHandle)) { exit 3 }
[Console]::Out.WriteLine('locked')
[Console]::Out.Flush()
$null = [Console]::In.ReadLine()
$fs.Close()
`;
const PY_LOCK = 'import fcntl,sys\np=sys.stdin.readline().strip()\nf=open(p,"rb")\nfcntl.flock(f,fcntl.LOCK_EX)\nprint("locked",flush=True)\nsys.stdin.readline()\nf.close()\n';

/** Holds the engine lock until release(); resolves once it is held. */
async function holdLock(dir = db): Promise<{ release(): Promise<number> }> {
  const child: ChildProcess = process.platform === 'win32'
    ? spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_LOCK], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn('python3', ['-c', PY_LOCK], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((r) => child.on('close', (c) => r(c)));
  let out = '';
  let err = '';
  child.stderr!.on('data', (b) => { err += b; });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`the lock holder did not take the lock: ${out} ${err}`)), 60_000);
    child.stdout!.on('data', (b) => { out += b; if (out.includes('locked')) { clearTimeout(t); resolve(); } });
    void exited.then((c) => { clearTimeout(t); reject(new Error(`the lock holder exited ${c}: ${err}`)); });
    child.stdin!.write(`${nomsLock(dir)}\n`);
  });
  return {
    async release() {
      const at = Date.now();
      child.stdin!.end('\n');
      const c = await exited;
      expect(c, `lock holder: ${err}`).toBe(0);
      return at;
    },
  };
}

const ids: Record<string, string> = {};
/** A command as the engine issues it; `opensDb: false` for the few that never open the database. */
type Case = { cmd: string | (() => string); opensDb?: boolean; cwd?: string; after?: (r: Run) => void };
const C = (cmd: Case['cmd'], more: Omit<Case, 'cmd'> = {}): Case => ({ cmd, ...more });

const CASES: Case[] = [
  // setup / identity
  C(`bd dolt remote add origin ${remoteUrl}`),
  C(`bd config set sync.remote "${remoteUrl}"`),
  C('bd where --json'),
  C('bd --version', { opensDb: false }),
  C('bd version', { opensDb: false }),
  C('bd dolt remote list --json'),
  C('bd config get issue_prefix --json'),
  C('bd config get sync.remote --json'),
  // reads
  C('bd list --all --limit 0 --json --brief'),
  C('bd list --all --limit 0 --json'),
  C('bd list --ready --json --limit 0'),
  C('bd list --status=open,in_progress,blocked,deferred --json --limit 0'),
  C('bd list --status=closed --json --brief --limit 0'),
  C('bd list --all --limit 0 --json --id lw-1,lw-2'),
  C('bd list --parent lw-1 --json --all'),
  C('bd list -t decision -l human --title-contains "lock wait" --json'),
  C('bd show lw-1 lw-2 --json'),
  C('bd comments lw-1 --json'),
  C('bd history lw-1 --json'),
  C('bd memories --json'),
  C('bd vc status --json'),
  C('bd dolt status', { opensDb: false }),
  C('bd status --json'),
  // writes
  C('bd update lw-1 --claim --json'),
  C('bd update lw-1 --status open --assignee= --force --if-status in_progress'),
  C('bd update lw-1 --add-label live-evidence'),
  C('bd update lw-1 --set-metadata tierEscalatedFrom=cheap'),
  C('bd update lw-1 --status=open --append-notes "lock wait"'),
  C('bd update lw-5 --status=deferred'),
  C('bd update lw-5 --status=open'),
  C('bd note lw-1 --file body.txt'),
  C('bd create "lock wait child" --body-file body.txt -p 2 --parent lw-1 --silent'),
  C('bd create "lock wait child id" --body-file "body.txt" -p "2" --id lw-1.9 --silent'),
  C('bd update lw-1.9 --parent lw-2'),
  C('bd create "lock wait decision" --body-file "body.txt" -p 2 -t decision -l human -s deferred --deps "discovered-from:lw-1" --silent',
    { after: (r) => { ids.decision = r.out.trim().split(/\s+/).pop() ?? ''; } }),
  C(() => `bd human respond ${ids.decision} --file "body.txt"`),
  C('bd dep add lw-2 lw-3'),
  C('bd dep remove lw-2 lw-3'),
  C('bd close lw-4'),
  C('bd forget "+all+:lockwait"'),
  // dolt
  C('bd dolt commit -m "lock wait commit"'),
  C('bd dolt push'),
  C('bd diff remotes/origin/main main --json'),
  C('bd dolt pull'),
  // maintenance
  C('bd recompute-blocked --json'),
  C('bd bootstrap --dry-run --json', { opensDb: false }),
  C('bd bootstrap --yes', { opensDb: false }),
  C('bd export --all -o all.jsonl'),
];
// The real rename gives every issue a new id (the engine renames a clone
// whose prefix is not the project's); on the small database, as it rewrites
// every issue.
const RENAME_CASES: Case[] = [
  C('bd rename-prefix sx- --repair --dry-run', { cwd: smallDb }),
  C('bd rename-prefix sx-', { cwd: smallDb }),
];

const bdHere = hasBd();
const run = bdHere && hasLocker() ? describe : describe.skip;
if (!(bdHere && hasLocker())) { restoreEnv(); fs.rmSync(root, { recursive: true, force: true }); }

run('backlog commands wait on the beads lock (real bd)', () => {
  beforeAll(async () => {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(db, { recursive: true });
    fs.mkdirSync(remote, { recursive: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: db, env, stdio: 'ignore' });
    git(['init', '-q', '.']);
    git(['config', 'user.email', 't@example.invalid']);
    git(['config', 'user.name', 't']);
    expect((await sh('bd init --prefix lw --quiet')).code).toBe(0);
    const body = 'x'.repeat(2000);
    const lines = Array.from({ length: ISSUES }, (_, i) => JSON.stringify({ id: `lw-${i + 1}`, title: `issue ${i + 1}`, description: body, status: 'open', priority: 2, issue_type: 'task' }));
    fs.writeFileSync(path.join(root, 'issues.jsonl'), `${lines.join('\n')}\n`);
    fs.writeFileSync(path.join(db, 'body.txt'), 'body\n');
    expect((await sh(`bd import "${path.join(root, 'issues.jsonl')}"`)).code).toBe(0);
    expect((await sh('bd remember --key "+all+:lockwait" "probe"')).code).toBe(0);
    fs.mkdirSync(smallDb, { recursive: true });
    execFileSync('git', ['init', '-q', '.'], { cwd: smallDb, env, stdio: 'ignore' });
    expect((await sh('bd init --prefix sm --quiet', smallDb)).code).toBe(0);
    fs.writeFileSync(path.join(root, 'small.jsonl'), `${Array.from({ length: 5 }, (_, i) => JSON.stringify({ id: `sm-${i + 1}`, title: `small ${i + 1}`, status: 'open', priority: 2, issue_type: 'task' })).join('\n')}\n`);
    expect((await sh(`bd import "${path.join(root, 'small.jsonl')}"`, smallDb)).code).toBe(0);
  }, 600_000);

  afterAll(() => {
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const heldLockCase = (c: Case) => {
    const name = typeof c.cmd === 'string' ? c.cmd : c.cmd.toString().replace(/^\(\) => `|`$/g, '');
    it(`waits on the held lock, then succeeds: ${name}`, async () => {
      const cmd = typeof c.cmd === 'string' ? c.cmd : c.cmd();
      const lock = await holdLock(c.cwd ?? db);
      const pending = sh(cmd, c.cwd ?? db);
      await new Promise((r) => setTimeout(r, HOLD_MS));
      const releasedAt = await lock.release();
      const r = await pending;
      expect(r.code, `${cmd}\n${r.err}${r.out}`).toBe(0);
      if (c.opensDb === false) {
        expect(r.endedAt, `${cmd} never opens the database: it finished while the lock was held`).toBeLessThan(releasedAt);
      } else {
        expect(r.endedAt, `${cmd} finished ${r.endedAt - r.startedAt} ms after its start, before the release at ${releasedAt - r.startedAt} ms`).toBeGreaterThanOrEqual(releasedAt);
      }
      c.after?.(r);
    }, 180_000);
  };
  for (const c of CASES) heldLockCase(c);

  it(`a write waits behind a hold longer than the export limit (${LONG_HOLD_MS} ms), then succeeds`, async () => {
    const lock = await holdLock();
    const pending = sh('bd update lw-6 --add-label waited-long');
    await new Promise((r) => setTimeout(r, LONG_HOLD_MS));
    const releasedAt = await lock.release();
    const r = await pending;
    expect(r.code, `${r.err}${r.out}`).toBe(0);
    expect(r.endedAt).toBeGreaterThanOrEqual(releasedAt);
    expect(r.endedAt - r.startedAt).toBeGreaterThanOrEqual(LONG_HOLD_MS);
  }, 240_000);

  it.each([
    'bd list --all --limit 0 --json --brief',
    'bd show lw-1 --json',
    'bd update lw-7 --claim --json',
    'bd dolt commit -m "export overlap"',
    'bd dolt push',
  ])('runs beside the supervisor\'s real export and succeeds: %s', async (cmd) => {
    const file = path.join(root, `export-${Date.now()}.jsonl`);
    const holderStart = Date.now();
    let holderEnd = 0;
    const holder = realBacklogExportRunners.runExport({ cwd: db, file, headerLine: '{"_type":"fleet-backlog-export"}', maxMs: 60_000 });
    void holder.then(() => { holderEnd = Date.now(); });
    await new Promise((r) => setTimeout(r, 100));
    const r = await sh(cmd);
    const h = await holder;
    expect(h.code).toBe(0);
    expect(r.code, `${cmd}\n${r.err}${r.out}`).toBe(0);
    expect(r.startedAt).toBeGreaterThan(holderStart);
    expect(r.startedAt, `export ${holderEnd - holderStart} ms, command ${r.endedAt - r.startedAt} ms`).toBeLessThan(holderEnd);
  }, 180_000);

  it('a stopped export (the supervisor stops) ends at once and frees the lock', async () => {
    const file = path.join(root, `export-stopped-${Date.now()}.jsonl`);
    const ac = new AbortController();
    const started = Date.now();
    const holder = realBacklogExportRunners.runExport({ cwd: db, file, headerLine: '{}', maxMs: 60_000, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 300));
    ac.abort();
    const h = await holder;
    expect(h.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(15_000);
    const r = await sh('bd update lw-8 --add-label after-stop');
    expect(r.code, r.err).toBe(0);
  }, 120_000);

  for (const c of RENAME_CASES) heldLockCase(c);
});
