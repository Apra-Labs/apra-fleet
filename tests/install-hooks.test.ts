/**
 * scripts/install-hooks.mjs runs as the package's `prepare` script. npm 10.9
 * runs `prepare` from `npm pack` and `npm publish` too, even with
 * --ignore-scripts, so packing must not rewrite the packer's .git/hooks.
 * Each case runs a copy of the script in a fake checkout.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain .mjs helper
import { PROTECTED_DIRS_ENV, TEST_LOG_ENV } from '../scripts/test-sandbox-write-guard.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'install-hooks.mjs');

let root: string;
let hooks: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'install-hooks-')));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'install-hooks.mjs'));
  fs.mkdirSync(path.join(root, '.github', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, '.github', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
  hooks = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function run(env: Record<string, string | undefined>) {
  const base: Record<string, string | undefined> = { ...process.env, [PROTECTED_DIRS_ENV]: '[]', [TEST_LOG_ENV]: '' };
  // `npm test` sets it (as NPM_COMMAND on Windows, where keys ignore case).
  for (const k of Object.keys(base)) if (k.toLowerCase() === 'npm_command') delete base[k];
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'install-hooks.mjs')], {
    cwd: root, env: { ...base, ...env }, encoding: 'utf8', windowsHide: true,
  });
}

describe('install-hooks', () => {
  it.each(['pack', 'publish'])('npm %s leaves .git/hooks untouched', (cmd) => {
    const r = run({ npm_command: cmd });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`npm ${cmd}, skipping`);
    expect(fs.readdirSync(hooks)).toEqual([]);
  });

  it.each([['npm install', 'install'], ['a manual run', undefined]])('%s installs the hooks', (_label, cmd) => {
    const r = run({ npm_command: cmd });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readdirSync(hooks)).toEqual(['pre-commit']);
  });

  it('the test sandbox guard still refuses the hook write when the git dir is protected', () => {
    const r = run({ npm_command: 'install', [PROTECTED_DIRS_ENV]: JSON.stringify([path.join(root, '.git')]) });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/E-TEST-SANDBOX-WRITE: fs\.copyFileSync on .*pre-commit/);
    expect(fs.readdirSync(hooks)).toEqual([]);
  });
});
