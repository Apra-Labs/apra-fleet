import { describe, it, expect, beforeEach, afterEach, afterAll, vi, inject } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { kbSetup } from '../../src/tools/kb-setup.js';
import { installKbPostCommitHook, buildKbPostCommitHook, resolveKbInvalidateCommand, KB_HOOK_MARKER } from '../../src/tools/kb-invalidate.js';
import { FLEET_DIR } from '../../src/paths.js';
import { isolateGitConfig } from './isolate-git-config.js';
import { releaseFileDataDir, fileDataDirViolations } from '../helpers/file-kb-data-dir.js';
import { FLEET_DIR as ISOLATED_FLEET_DIR } from '../../src/paths.js';
import { KB_CONFIG_PATH as ISOLATED_KB_CONFIG_PATH } from '../../src/services/knowledge/kb-config.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// This file's OWN fleet data dir, claimed before any src module loads
// (src/paths.ts fixes FLEET_DIR at import). tests/setup.ts already gives each
// file its own data dir; this claim keeps that explicit, and checked, for the
// KB config file in it (<data dir>/knowledge/config.json), which this file writes and the
// code under test reads.
const fileDataDir = await vi.hoisted(async () =>
  (await import('../helpers/file-kb-data-dir.js')).claimFileDataDir('kb-setup-worktree'));
afterAll(() => releaseFileDataDir(fileDataDir), GIT_HEAVY_TIMEOUT_MS);

// ISOLATION GUARD: fails if this suite reads the run-shared data dir again --
// the hoisted claim removed, moved below the imports (FLEET_DIR is then fixed
// to the shared dir), or the dir not unique to this file.
describe('isolation guard', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('this suite reads its own fleet data dir and KB config file, not the run-shared ones', () => {
    expect(fileDataDirViolations({
      label: 'kb-setup-worktree', claimed: fileDataDir, fleetDir: ISOLATED_FLEET_DIR,
      kbConfigPath: ISOLATED_KB_CONFIG_PATH, runSharedDir: inject('APRA_FLEET_TEST_DATA_DIR'),
    })).toEqual([]);
  });
});

const configPath = path.join(FLEET_DIR, 'knowledge', 'config.json');
const HOOK_STEP = 'Installed git post-commit hook for KB invalidation';

// Windows without Administrator or Developer Mode refuses symlink creation
// (EPERM). That is a host capability gap, so only the symlink test skips;
// any other error still surfaces.
function probeFileSymlink(): { ok: boolean; reason: string } {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-setup-symlink-probe-'));
  try {
    const target = path.join(probeDir, 'target');
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, path.join(probeDir, 'link'), 'file');
    return { ok: true, reason: '' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EPERM') return { ok: false, reason: e.message };
    throw e;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

const fileSymlinks = probeFileSymlink();
if (!fileSymlinks.ok) {
  console.warn(
    `[kb-setup-worktree.test.ts] symlink creation is not permitted on this host (${fileSymlinks.reason}) `
    + '-- skipping the symlinked post-commit test. Run as Administrator or enable Developer Mode to exercise it.',
  );
}

let rootDir: string;
let savedConfig: string | null;
let restoreGitConfig: () => void;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
}

beforeEach(() => {
  restoreGitConfig = isolateGitConfig();
  // realpathSync.native expands Windows 8.3 short names (RUNNER~1) the way git
  // and kb_setup report paths; plain realpathSync leaves them short.
  rootDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-setup-wt-')));
  savedConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf-8') : null;
  fs.rmSync(configPath, { force: true });
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
  if (savedConfig === null) fs.rmSync(configPath, { force: true });
  else fs.writeFileSync(configPath, savedConfig);
  restoreGitConfig();
}, GIT_HEAVY_TIMEOUT_MS);

describe('kb_setup hook install resolves the hooks dir through git', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('installs the hook from a linked worktree into the main repo hooks dir', async () => {
    const main = path.join(rootDir, 'main');
    const wt = path.join(rootDir, 'wt');
    initRepo(main);
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(main, 'worktree', 'add', '-q', wt, '-b', 'wt-branch');
    expect(fs.statSync(path.join(wt, '.git')).isFile()).toBe(true);

    const result = JSON.parse(await kbSetup({}, { folder: wt }));

    expect(result.success).toBe(true);
    expect(result.steps).toContain(HOOK_STEP);
    const reported = git(wt, 'rev-parse', '--git-path', 'hooks');
    const hooksDir = path.isAbsolute(reported) ? reported : path.join(wt, reported);
    const hookPath = path.join(hooksDir, 'post-commit');
    expect(fs.existsSync(hookPath)).toBe(true);
    expect(fs.readFileSync(hookPath, 'utf-8')).toContain('kb invalidate');
    expect(fs.realpathSync.native(hooksDir)).toBe(fs.realpathSync.native(path.join(main, '.git', 'hooks')));
    expect(fs.statSync(path.join(wt, '.git')).isFile()).toBe(true);
  });

  it('honours core.hooksPath', async () => {
    const repo = path.join(rootDir, 'repo');
    initRepo(repo);
    git(repo, 'config', 'core.hooksPath', 'custom-hooks');

    const result = JSON.parse(await kbSetup({}, { folder: repo }));

    expect(result.success).toBe(true);
    const custom = path.join(repo, 'custom-hooks', 'post-commit');
    expect(fs.readFileSync(custom, 'utf-8')).toContain('kb invalidate');
    expect(fs.existsSync(path.join(repo, '.git', 'hooks', 'post-commit'))).toBe(false);
  });

  it('throws an error naming repoPath when git cannot resolve the hooks dir', () => {
    const notARepo = path.join(rootDir, 'not-a-repo');
    fs.mkdirSync(notARepo);
    // Stop git from discovering an enclosing repo above the temp dir.
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = rootDir;
    try {
      expect(() => installKbPostCommitHook(notARepo)).toThrow(notARepo);
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  });
});

describe('kb_setup never overwrites a post-commit hook it did not write', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const SKIP_PREFIX = 'Skipped git hook: ';

  function defaultHookPath(repo: string): string {
    return path.join(repo, '.git', 'hooks', 'post-commit');
  }

  function seedHook(repo: string, content: string): string {
    const hookPath = defaultHookPath(repo);
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(hookPath, content);
    return hookPath;
  }

  it('installs the hook when no post-commit exists', async () => {
    const repo = path.join(rootDir, 'repo');
    initRepo(repo);
    fs.rmSync(defaultHookPath(repo), { force: true });

    const result = JSON.parse(await kbSetup({}, { folder: repo }));

    expect(result.steps).toContain(HOOK_STEP);
    expect(fs.readFileSync(defaultHookPath(repo), 'utf-8')).toBe(buildKbPostCommitHook(resolveKbInvalidateCommand()));
  });

  it('updates a post-commit that carries the fleet marker', async () => {
    const repo = path.join(rootDir, 'repo');
    initRepo(repo);
    const hookPath = seedHook(repo, `#!/bin/sh\n${KB_HOOK_MARKER}\necho older fleet hook\n`);

    const result = JSON.parse(await kbSetup({}, { folder: repo }));

    expect(result.steps).toContain(HOOK_STEP);
    expect(fs.readFileSync(hookPath, 'utf-8')).toBe(buildKbPostCommitHook(resolveKbInvalidateCommand()));
  });

  it('leaves a foreign post-commit untouched and reports the skip', async () => {
    const repo = path.join(rootDir, 'repo');
    initRepo(repo);
    const foreign = '#!/bin/sh\necho team hook\n';
    const hookPath = seedHook(repo, foreign);

    const result = JSON.parse(await kbSetup({}, { folder: repo }));

    expect(result.success).toBe(true);
    expect(fs.readFileSync(hookPath, 'utf-8')).toBe(foreign);
    expect(result.steps).not.toContain(HOOK_STEP);
    const skip = result.steps.find((s: string) => s.startsWith(SKIP_PREFIX + 'existing post-commit at '));
    expect(skip).toBeDefined();
    expect(skip).toMatch(/post-commit is not ours$/);
  });

  it.skipIf(!fileSymlinks.ok)('leaves a symlinked post-commit and its target untouched and reports the skip [skipped without symlink permission]', async () => {
    const repo = path.join(rootDir, 'repo');
    initRepo(repo);
    // The target carries the fleet marker, so only the link itself makes the
    // hook not ours; following it would write to a file outside the repo.
    const target = path.join(rootDir, 'shared-post-commit');
    const targetContent = `#!/bin/sh\n${KB_HOOK_MARKER}\necho shared hook\n`;
    fs.writeFileSync(target, targetContent);
    const hookPath = defaultHookPath(repo);
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.symlinkSync(target, hookPath, 'file');

    const result = JSON.parse(await kbSetup({}, { folder: repo }));

    expect(result.success).toBe(true);
    expect(result.steps).not.toContain(HOOK_STEP);
    const skip = result.steps.find((s: string) => s.startsWith(SKIP_PREFIX + 'existing post-commit at '));
    expect(skip).toBeDefined();
    expect(skip).toMatch(/post-commit is not ours$/);
    expect(fs.lstatSync(hookPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(hookPath)).toBe(target);
    expect(fs.readFileSync(target, 'utf-8')).toBe(targetContent);
  });

  it('skips, without creating it, a hooks dir outside the repo and its git dir', async () => {
    const repo = path.join(rootDir, 'repo');
    initRepo(repo);
    const outside = path.join(rootDir, 'machine-global-hooks');
    // GIT_CONFIG_GLOBAL points at this test's temp file, so --global is the
    // real machine-wide core.hooksPath case, scoped to this test.
    git(repo, 'config', '--global', 'core.hooksPath', outside);

    const result = JSON.parse(await kbSetup({}, { folder: repo }));

    expect(result.success).toBe(true);
    expect(result.steps).not.toContain(HOOK_STEP);
    const skip = result.steps.find((s: string) => s.startsWith(SKIP_PREFIX + 'hooks dir '));
    expect(skip).toBeDefined();
    expect(skip).toContain('outside the repo');
    expect(fs.existsSync(outside)).toBe(false);
  });
});
