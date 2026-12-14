import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { ensureTestSandbox, SANDBOX_ROOT_ENV } from '../scripts/test-sandbox.mjs';

/**
 * Git Bash (MSYS) maps /tmp once per Windows user, from the TMP of the first
 * MSYS process, and keeps that mapping while any MSYS process lives. A test
 * that hands bash a temp dir and deletes it while another bash lives breaks
 * /tmp for every later Git Bash on the host ("could not find /tmp, please
 * create!", mktemp fails): the gateway deploy dry-run flake on Windows CI.
 *
 * Proof, on a private copy of Git's usr\bin: MSYS keys its shared state on the
 * path of msys-2.0.dll, so the copy has its own mapping and nothing here can
 * touch the real Git Bash of the host or of other sessions.
 *  - the old shape (bash with TMP=<dir>, dir deleted) breaks a later bash and
 *    the gateway deploy dry run;
 *  - under the test sandbox rule (one run-wide temp dir, private scratch is a
 *    subdir of it, nothing handed to bash as TMP is deleted before the run's
 *    MSYS processes are gone) both keep working.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY_RUN = path.join(repoRoot, 'packages', 'apra-fleet-gateway', 'test', 'azure-deploy', 'dry-run.sh');

function findGitRoot(): string | null {
  if (process.platform !== 'win32') return null;
  const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')];
  for (const base of bases) {
    if (!base) continue;
    const root = path.join(base, 'Git');
    if (fs.existsSync(path.join(root, 'usr', 'bin', 'msys-2.0.dll')) && fs.existsSync(path.join(root, 'etc', 'fstab'))) return root;
  }
  return null;
}
const gitRoot = findGitRoot();
const SKIP_REASON = process.platform !== 'win32'
  ? 'Windows only: the per-user /tmp mapping is a Git Bash (MSYS) behaviour'
  : 'Git for Windows (usr\\bin\\msys-2.0.dll) not found';

let scratch = '';
let usrBin = '';
let bash = '';
const holders: ChildProcess[] = [];

/** Env for the private MSYS: its usr\bin first on PATH, TMP/TEMP = tmp, no TMPDIR (so /tmp is what mktemp uses). */
function msysEnv(base: NodeJS.ProcessEnv, tmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, TMP: tmp, TEMP: tmp, PATH: `${usrBin};${base.PATH || base.Path || ''}` };
  delete env.TMPDIR;
  delete env.Path;
  return env;
}

/** A long-lived bash with TMP/TEMP = tmp; resolves once it runs (its MSYS state exists). */
async function startHolder(env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const child = spawn(bash, ['-c', 'echo ready; exec sleep 300'], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  holders.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (d) => { if (String(d).includes('ready')) resolve(); });
    child.on('exit', (code) => reject(new Error(`holder bash exited early (${code})`)));
  });
  return child;
}

async function killHolders(): Promise<void> {
  for (const h of holders.splice(0)) {
    if (h.exitCode !== null || h.signalCode !== null) continue;
    const gone = new Promise<void>((r) => h.once('exit', () => r()));
    spawnSync('taskkill', ['/PID', String(h.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    await gone;
  }
}

function bashRun(env: NodeJS.ProcessEnv, script: string) {
  return spawnSync(bash, ['-c', script], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
}

function dryRun(env: NodeJS.ProcessEnv, out: string) {
  return spawnSync(bash, [DRY_RUN, out], {
    env: { ...env, FAKE_APPS_EXIST: '0', MSYS_NO_PATHCONV: '1' }, encoding: 'utf8', windowsHide: true, timeout: 180_000,
  });
}

/** A fresh test sandbox env, as scripts/run-all-tests.mjs makes for a run. */
function freshSandbox() {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[SANDBOX_ROOT_ENV];
  const sb = ensureTestSandbox(env);
  return { env, sb };
}

describe('Git Bash /tmp mapping vs the test sandbox temp dir', () => {
  beforeAll(() => {
    if (!gitRoot) return;
    // A private copy of usr\bin and etc\fstab: its own MSYS shared state.
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'msys-map-'));
    usrBin = path.join(scratch, 'msys', 'usr', 'bin');
    fs.mkdirSync(usrBin, { recursive: true });
    fs.mkdirSync(path.join(scratch, 'msys', 'etc'));
    for (const f of fs.readdirSync(path.join(gitRoot, 'usr', 'bin'), { withFileTypes: true })) {
      if (f.isFile()) fs.copyFileSync(path.join(gitRoot, 'usr', 'bin', f.name), path.join(usrBin, f.name));
    }
    fs.copyFileSync(path.join(gitRoot, 'etc', 'fstab'), path.join(scratch, 'msys', 'etc', 'fstab'));
    bash = path.join(usrBin, 'bash.exe');
  });
  afterEach(killHolders);
  afterAll(async () => {
    await killHolders();
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('the sandbox gives the whole run one temp dir inside its root', (ctx) => {
    ctx.skip(!gitRoot, SKIP_REASON);
    const { env, sb } = freshSandbox();
    try {
      const t = path.join(sb.root, 't');
      expect(fs.statSync(t).isDirectory()).toBe(true);
      expect([env.TMP, env.TEMP, env.TMPDIR]).toEqual([t, t, t]);
    } finally { sb.cleanup(); }
  });

  it('old shape: a bash given a TMP that is then deleted breaks mktemp in a later bash', async (ctx) => {
    ctx.skip(!gitRoot, SKIP_REASON);
    const good = fs.mkdtempSync(path.join(scratch, 'good-'));
    const doomed = fs.mkdtempSync(path.join(scratch, 'doomed-'));
    await startHolder(msysEnv(process.env, doomed));
    fs.rmSync(doomed, { recursive: true, force: true });
    const r = bashRun(msysEnv(process.env, good), 'mktemp');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/could not find \/tmp|mktemp: failed to create/);
    // The mapping goes away with the last MSYS process.
    await killHolders();
    expect(bashRun(msysEnv(process.env, good), 'mktemp').status).toBe(0);
  });

  it('sandbox rule: bash inherits the run temp dir, private scratch is a subdir; /tmp keeps working', async (ctx) => {
    ctx.skip(!gitRoot, SKIP_REASON);
    const { env, sb } = freshSandbox();
    try {
      const runEnv = msysEnv(env, env.TMP!);
      // A bash a test leaves running, and a test that deletes its own scratch.
      await startHolder(runEnv);
      const scratchDir = fs.mkdtempSync(path.join(env.TMP!, 'scratch-'));
      bashRun({ ...runEnv, SCRATCH: scratchDir }, 'echo x > "$SCRATCH/f"');
      fs.rmSync(scratchDir, { recursive: true, force: true });
      const r = bashRun(runEnv, 'mktemp');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toMatch(/could not find \/tmp/);
    } finally {
      // The runner reaps the run's MSYS processes before removing its temp dir.
      await killHolders();
      sb.cleanup();
    }
    const after = fs.mkdtempSync(path.join(scratch, 'after-'));
    expect(bashRun(msysEnv(process.env, after), 'mktemp').status).toBe(0);
  });

  it('gateway deploy dry run: fails after the old shape, passes after the same attempt under the sandbox rule', async (ctx) => {
    ctx.skip(!gitRoot, SKIP_REASON);
    // Old shape: fails exactly like the Windows CI flake.
    const doomed = fs.mkdtempSync(path.join(scratch, 'doomed-'));
    await startHolder(msysEnv(process.env, doomed));
    fs.rmSync(doomed, { recursive: true, force: true });
    const before = dryRun(msysEnv(process.env, scratch), path.join(scratch, 'before.txt'));
    expect(before.status).not.toBe(0);
    expect(`${before.stdout}\n${before.stderr}`).toMatch(/could not find \/tmp|mktemp: failed to create/);
    await killHolders();

    // Sandbox rule: the leaked bash holds the run temp dir, which outlives it.
    const { env, sb } = freshSandbox();
    try {
      const runEnv = msysEnv(env, env.TMP!);
      await startHolder(runEnv);
      const scratchDir = fs.mkdtempSync(path.join(env.TMP!, 'scratch-'));
      fs.rmSync(scratchDir, { recursive: true, force: true });
      const out = path.join(scratch, 'after.txt');
      const after = dryRun(runEnv, out);
      expect(after.status, `${after.stdout}\n${after.stderr}`).toBe(0);
      expect(after.stdout).toMatch(/dry-run checks passed/);
    } finally {
      await killHolders();
      sb.cleanup();
    }
  }, 400_000);
});
