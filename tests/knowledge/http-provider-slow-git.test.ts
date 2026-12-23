import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HttpKbProvider } from '../../src/services/knowledge/http-provider.js';
import { headCommitReader } from '../../src/services/knowledge/repository-header.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// A slow git HEAD read must never block the event loop, and a request issued
// while it runs is served with the previous X-Repository-Commit
// (stale-while-revalidate). git is faked by a `git` shell script first on PATH
// that sleeps (or fails) according to a mode file, then runs the real git.
//
// How this was checked against the old code: with headCommitReader reverted to
// the synchronous execFileSync read (3 s timeout), the "event loop stays
// responsive" test failed -- the timer scheduled before provider.query() fired
// only after the ~1 s sleep of the fake git (measured delay >= 1000 ms vs the
// 250 ms bound), and the stale-value test failed because the request waited for
// the new commit instead of carrying the old one.
//
// POSIX only: the fake git is an sh script.
const TOKEN = 'NOT_A_REAL_KEY';
const REPO = 'github.com/example/slow-git';
// Under git's own 3 s timeout with room for the real git behind the sleep,
// and long enough that two local requests finish well inside it.
const SLOW_MS = 1500;

interface Seen { commit?: string }
const seen: Seen[] = [];
let server: http.Server;
let baseUrl: string;

let binDir: string;
let modeFile: string;
let repo: string;
let savedPath: string | undefined;
let savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function realGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, FAKE_GIT_MODE_FILE: '/nonexistent' },
  }).trim();
}

function setMode(mode: 'fast' | 'slow' | 'fail' | 'hang'): void {
  fs.writeFileSync(modeFile, mode);
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if ((req.url ?? '').startsWith('/api/kb/capabilities')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }));
      return;
    }
    req.resume();
    req.on('end', () => {
      seen.push({ commit: req.headers['x-repository-commit'] as string | undefined });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [], total: 0, l1_only: false }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
}, GIT_HEAVY_TIMEOUT_MS);

beforeEach(() => {
  seen.length = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-slow-git-'));
  tempDirs.push(root);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
  binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  modeFile = path.join(root, 'mode');
  setMode('fast');
  fs.writeFileSync(path.join(binDir, 'git'), [
    '#!/bin/sh',
    'mode=$(cat "$FAKE_GIT_MODE_FILE" 2>/dev/null)',
    // hang outlasts git's 3 s timeout by far, so a request that waited for it is plain.
    `case "$mode" in slow) sleep ${SLOW_MS / 1000};; fail) exit 1;; hang) sleep 10;; esac`,
    `exec "${real}" "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  realGit(repo, 'init', '-q', '.');
  realGit(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  savedPath = process.env.PATH;
  savedEnv = { FAKE_GIT_MODE_FILE: process.env.FAKE_GIT_MODE_FILE };
  process.env.FAKE_GIT_MODE_FILE = modeFile;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ''}`;
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedEnv.FAKE_GIT_MODE_FILE === undefined) delete process.env.FAKE_GIT_MODE_FILE;
  else process.env.FAKE_GIT_MODE_FILE = savedEnv.FAKE_GIT_MODE_FILE;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

async function withProvider(
  commitOf: () => string | undefined | Promise<string | undefined>,
  body: (p: HttpKbProvider) => Promise<void>,
): Promise<void> {
  const provider = new HttpKbProvider(baseUrl, TOKEN, {
    repository: { remote: REPO, commitOf },
  });
  await provider.init();
  try {
    await body(provider);
  } finally {
    provider.dispose();
  }
}

describe.skipIf(process.platform === 'win32')('a slow git HEAD read does not block KB HTTP requests', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('keeps the event loop responsive, serves the stale commit during the refresh, then the new one', async () => {
    const first = realGit(repo, 'rev-parse', 'HEAD');
    // A long TTL, passed by moving only the Date clock: the first request (and
    // its capabilities read) can start no background refresh that might land
    // after the commit below, and the refresh under test starts exactly when
    // the clock moves. Timers stay real; elapsed times use performance.now().
    const ttlMs = 60_000;
    const commitOf = headCommitReader(repo, ttlMs);
    try {
      await withProvider(commitOf, async provider => {
        await provider.query({ query: 'x' });
        expect(seen.map(s => s.commit)).toEqual([first]);

        realGit(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
        const second = realGit(repo, 'rev-parse', 'HEAD');
        setMode('slow');
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ttlMs * 2 });

        // Past the TTL: this request starts a background refresh through the slow git.
        const t0 = performance.now();
        const timer = new Promise<number>(resolve => setTimeout(() => resolve(performance.now() - t0), 0));
        const during = provider.query({ query: 'x' });
        const during2 = provider.query({ query: 'x' });
        const timerDelay = await timer;
        // A git read on the event loop would hold this 0 ms timer for the whole
        // SLOW_MS sleep; anything shorter is scheduling noise (CPU contention
        // from parallel test files alone has delayed timers by 200 ms+).
        expect(timerDelay).toBeLessThan(SLOW_MS);
        await Promise.all([during, during2]);
        // Both requests, made while the refresh was in flight, carry the old commit,
        // and neither waited for the slow git.
        expect(performance.now() - t0).toBeLessThan(SLOW_MS);
        expect(seen.map(s => s.commit)).toEqual([first, first, first]);

        // Wait for the slow refresh itself to land, not a fixed time.
        await vi.waitFor(() => expect(commitOf()).toBe(second), { timeout: 10_000, interval: 50 });
        setMode('fast');
        await provider.query({ query: 'x' });
        expect(seen[3].commit).toBe(second);
      });
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('omits the header, and the request still succeeds, when git fails', async () => {
    setMode('fail');
    await withProvider(headCommitReader(repo, 0), async provider => {
      const result = await provider.query({ query: 'x' });
      expect(result).toBeDefined();
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].commit).toBeUndefined();
  });

  it('omits the header, and the request still succeeds, when the first read times out', async () => {
    setMode('hang');
    const t0 = Date.now();
    await withProvider(headCommitReader(repo, 0), async provider => {
      const result = await provider.query({ query: 'x' });
      expect(result).toBeDefined();
    });
    // git's 3 s timeout ends the read (3 s of room on top); the hung git
    // itself would take 10 s.
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(seen).toHaveLength(1);
    expect(seen[0].commit).toBeUndefined();
  }, 15_000);
});
