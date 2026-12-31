import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { commitBiblePath } from '../../src/tools/kb-export.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// commitBiblePath runs `git add` and `git commit` in the user's repo, so the
// commit runs that repo's hooks. A pre-commit hook slower than a few seconds
// is ordinary; the bible commit must wait for it instead of killing git and
// throwing "bible written but the local commit failed ... ETIMEDOUT" (seen on
// a loaded Windows CI runner with no hook at all).
//
// FALSIFICATION (checked): with the git calls capped at 5000 ms again, this
// test fails with spawnSync ... ETIMEDOUT and HEAD does not move.

const HOOK_SLEEP_S = 6;
let repo: string;

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-slow-hook-'));
  git(['init', '--quiet']);
  git(['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, 'README'), 'x\n');
  git(['add', 'README']);
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '--no-verify', '-m', 'init']);
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\nsleep ' + HOOK_SLEEP_S + '\nexit 0\n');
  fs.chmodSync(hook, 0o755);
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

describe('commitBiblePath: a slow pre-commit hook', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('waits for the hook and commits the bible', () => {
    const before = git(['rev-parse', 'HEAD']).trim();
    const bible = path.join(repo, '.fleet', 'kb-canonical.json');
    fs.mkdirSync(path.dirname(bible), { recursive: true });
    fs.writeFileSync(bible, '{"version":3,"entries":[]}\n');

    commitBiblePath(repo, bible, 'kb: bible');

    expect(git(['rev-parse', 'HEAD']).trim()).not.toBe(before);
    expect(git(['log', '-1', '--format=%s']).trim()).toBe('kb: bible');
    expect(git(['status', '--porcelain', '--', '.fleet']).trim()).toBe('');
  });
});
