/**
 * The condition of the supervisor's backlog export: a sprint's backlog
 * commands WAIT, not fail, while the export runs in the same clone.
 *
 * Real bd on a throwaway database in a temp folder (HOME, USERPROFILE,
 * APPDATA, LOCALAPPDATA, APRA_FLEET_DATA_DIR and FLEET_SE_DATA_DIR point into
 * it). The holder is the supervisor's own export runner
 * (realBacklogExportRunners.runExport, the code the supervisor runs); each
 * command of the engine's families is started while that export runs, the way
 * the engine issues it on the backlog member, and must exit 0. A local dolt
 * remote (a folder) lets the pull and push run too. Skipped when bd is not on
 * PATH.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { realBacklogExportRunners } from '../../packages/apra-fleet-se/src/supervisor/backlog-export.mjs';

function hasBd(): boolean {
  try { execFileSync('bd', ['version'], { stdio: 'ignore', shell: process.platform === 'win32', timeout: 30_000 }); return true; } catch { return false; }
}

const ISSUES = 3000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-lock-wait-'));
const home = path.join(root, 'home');
const db = path.join(root, 'db');
const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), LOCALAPPDATA: path.join(home, 'Local'),
  APRA_FLEET_DATA_DIR: path.join(root, 'fleet'), FLEET_SE_DATA_DIR: path.join(root, 'se'), BEADS_ACTOR: 'lock-wait-test',
};
const ID = 'lw-1';

function sh(cmd: string, cwd = db): Promise<{ code: number | null; out: string; err: string; startedAt: number; endedAt: number }> {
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

/** The engine's backlog command families (see the build report for the full list). */
const COMMANDS = [
  `bd list --all --limit 0 --json --brief`,
  `bd list --ready --json --limit 0`,
  `bd show ${ID} --json`,
  `bd comments ${ID} --json`,
  `bd config get issue_prefix --json`,
  `bd vc status --json`,
  `bd update ${ID} --claim --json`,
  `bd update ${ID} --status=open --append-notes "lock wait"`,
  `bd note ${ID} --file body.txt`,
  `bd create "lock wait child" --body-file body.txt -p 2 --parent ${ID} --silent`,
  `bd dep add lw-2 lw-3`,
  `bd dep remove lw-2 lw-3`,
  `bd close lw-4`,
  `bd dolt commit -m "lock wait commit"`,
  `bd dolt pull`,
  `bd dolt push`,
];

// Every bd this file starts, the supervisor's runner included (it inherits
// process.env), sees only the temp folders.
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'APRA_FLEET_DATA_DIR', 'FLEET_SE_DATA_DIR', 'BEADS_ACTOR'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
for (const k of ENV_KEYS) process.env[k] = env[k];

const restoreEnv = () => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } };
const bdHere = hasBd();
const run = bdHere ? describe : describe.skip;
if (!bdHere) { restoreEnv(); fs.rmSync(root, { recursive: true, force: true }); }

run('backlog commands wait while the supervisor export runs (real bd)', () => {
  beforeAll(async () => {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(db, { recursive: true });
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
    const remote = path.join(root, 'remote');
    fs.mkdirSync(remote);
    expect((await sh(`bd dolt remote add origin "file:///${remote.replace(/\\/g, '/').replace(/^\//, '')}"`)).code).toBe(0);
    expect((await sh('bd dolt push')).code).toBe(0);
  }, 600_000);

  afterAll(() => {
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(COMMANDS)('%s', async (cmd) => {
    const file = path.join(root, `export-${Date.now()}.jsonl`);
    const holderStart = Date.now();
    const holder = realBacklogExportRunners.runExport({ cwd: db, file, headerLine: '{"_type":"fleet-backlog-export"}', maxMs: 60_000 });
    let holderEnd = 0;
    void holder.then(() => { holderEnd = Date.now(); });
    await new Promise((r) => setTimeout(r, 100));
    const r = await sh(cmd);
    const h = await holder;
    // The export ran when the command started, and both finished well.
    expect(h.code).toBe(0);
    expect(r.code, `${cmd}\n${r.err}${r.out}`).toBe(0);
    expect(r.startedAt).toBeGreaterThan(holderStart);
    // The command started while the export was still running.
    expect(r.startedAt, `export ${holderEnd - holderStart} ms, command ${r.endedAt - r.startedAt} ms`).toBeLessThan(holderEnd);
  }, 180_000);
});
