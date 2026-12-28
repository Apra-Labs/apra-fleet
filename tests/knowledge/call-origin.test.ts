import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { originAfterGitFailure, readOrigin } from '../../src/services/knowledge/call-origin.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// git before 2.30 exits 128, not 2, when a repository has no origin; 128 is also
// what every other fatal error gives. The installed git is newer, so the exit
// status is passed in; the second look at the config is real git on real
// repositories.

const OLD_GIT_NO_REMOTE = { status: 128, signal: null };

describe('originAfterGitFailure', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let scratch: string;

  function repo(name: string): string {
    const folder = path.join(scratch, name);
    fs.mkdirSync(folder);
    execFileSync('git', ['init', '-q'], { cwd: folder, stdio: 'ignore' });
    return folder;
  }

  beforeAll(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'call-origin-')));
  }, GIT_HEAVY_TIMEOUT_MS);

  afterAll(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  it('status 128 in a repository with no origin means no origin, as with a newer git', () => {
    const folder = repo('no-origin');
    expect(originAfterGitFailure(folder, process.env, OLD_GIT_NO_REMOTE)).toEqual({ kind: 'none' });
    expect(readOrigin(folder)).toEqual({ kind: 'none' });
  });

  it('status 128 in a repository that has an origin is a failed read, not a missing origin', () => {
    const folder = repo('with-origin');
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.test/w.git'], { cwd: folder, stdio: 'ignore' });
    expect(originAfterGitFailure(folder, process.env, OLD_GIT_NO_REMOTE).kind).toBe('failed');
  });

  it('status 128 with a config git cannot read is a failed read', () => {
    const folder = repo('broken-config');
    fs.appendFileSync(path.join(folder, '.git', 'config'), '[core\n');
    expect(originAfterGitFailure(folder, process.env, OLD_GIT_NO_REMOTE).kind).toBe('failed');
  });
});
