import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HttpKbProvider, KbHttpAuthError } from '../../src/services/knowledge/http-provider.js';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { resetKbHttpAuthState } from '../../src/services/knowledge/kb-http-auth-state.js';
import { credentialSet, credentialDelete } from '../../src/services/credential-store.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';
import { headBranchReader } from '../../src/services/knowledge/repository-header.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// Named-secret token and repository headers together, against a real local
// HTTP server: the 401 retry re-reads the secret but resends the SAME
// repository headers, a missing secret fails before the commit is read, and
// a capture repeated after an auth failure carries the fresh secret and the
// provider's repository headers (the failed one is never replayed). Real credential store (per-run
// APRA_FLEET_DATA_DIR from tests/setup.ts); no mocks of the provider or http.

const RUN = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
const NAME = `KB_SECRET_REPO_${RUN}`;
const TOKEN_A = `NOT_A_REAL_KEY_A_${RUN}`;
const TOKEN_B = `NOT_A_REAL_KEY_B_${RUN}`;
const REPO = 'github.com/example/secret-repo-headers';

interface Seen { path: string; authorization?: string; repository?: string; commit?: string; branch?: string }
const stub = {
  accepted: TOKEN_B,
  seen: [] as Seen[],
  on401: undefined as (() => void) | undefined,
};
let server: http.Server;
let baseUrl: string;

const setSecret = (value: string) => credentialSet(NAME, value, true, 'allow', '*');

function makeInput(title: string): KBEntryInput {
  return {
    type: 'learning', title, summary: 's', content: 'c', source_files: ['src/fixture.ts'],
    symbols: [], tags: [], content_hash: '', content_hash_type: 'sha256', flagged_for_review: false,
    author: 'test', source: 'doer', confidence: 'INFERRED',
  };
}

// A commit source that returns a different sha on every call and counts its
// calls, so a test can tell "read once per request" from "read per attempt".
function countingCommit(): { commitOf: () => string; calls: () => number } {
  let n = 0;
  return {
    commitOf: () => { n++; return n.toString(16).padStart(40, '0'); },
    calls: () => n,
  };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    // A server without GET /api/kb/capabilities: the route set from before
    // that route existed. (The capabilities read is tested on its own.)
    if ((req.url ?? '').startsWith('/api/kb/capabilities')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }));
      return;
    }
    req.resume();
    req.on('end', () => {
      const urlPath = (req.url ?? '').split('?')[0];
      stub.seen.push({
        path: urlPath,
        authorization: req.headers.authorization,
        repository: req.headers['x-repository'] as string | undefined,
        commit: req.headers['x-repository-commit'] as string | undefined,
        branch: req.headers['x-repository-branch'] as string | undefined,
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== `Bearer ${stub.accepted}`) {
        stub.on401?.();
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const body = urlPath === '/api/kb/capture' ? { id: `srv-${stub.seen.length}`, audn_decision: 'add' }
        : urlPath === '/api/kb/query' ? { results: [], total: 0, l1_only: false }
          : { error: 'Not found' };
      res.writeHead('error' in body ? 404 : 200);
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, GIT_HEAVY_TIMEOUT_MS);

const tempDirs: string[] = [];

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd, stdio: ['ignore', 'ignore', 'ignore'],
  });
}

beforeEach(() => {
  stub.accepted = TOKEN_B;
  stub.seen.length = 0;
  stub.on401 = undefined;
  resetKbHttpAuthState();
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(() => {
  try { credentialDelete(NAME); } catch { /* best effort */ }
}, GIT_HEAVY_TIMEOUT_MS);

async function withProvider(
  commit: ReturnType<typeof countingCommit>,
  body: (p: HttpKbProvider) => Promise<void>,
  branchOf?: () => string | undefined,
): Promise<void> {
  const fallback = new SqliteProvider(':memory:');
  await fallback.init();
  const provider = new HttpKbProvider(baseUrl, { secretName: NAME }, {
    repository: { remote: REPO, commitOf: commit.commitOf, branchOf },
  });
  try {
    await body(provider);
  } finally {
    provider.dispose();
  }
}

describe('HttpKbProvider: named secret + repository headers', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('a 401 retried after secret rotation sends X-Repository and the same commit on both attempts', async () => {
    setSecret(TOKEN_A);
    stub.on401 = () => { setSecret(TOKEN_B); stub.on401 = undefined; };
    const commit = countingCommit();
    await withProvider(commit, async (p) => {
      const result = await p.capture(makeInput('rotated'));
      expect(result.id).toBeTruthy();
    });
    const captures = stub.seen.filter(s => s.path === '/api/kb/capture');
    expect(captures).toHaveLength(2);
    expect(captures.map(c => c.authorization)).toEqual([`Bearer ${TOKEN_A}`, `Bearer ${TOKEN_B}`]);
    for (const c of captures) expect(c.repository).toBe(REPO);
    expect(captures[0].commit).toMatch(/^[0-9a-f]{40}$/);
    expect(captures[1].commit).toBe(captures[0].commit);
    // Read once per request: once for the capabilities read, once for the
    // capture (shared by its 401 retry).
    expect(commit.calls()).toBe(2);
  });

  it('a 401 retry sends the same X-Repository-Branch as the first attempt, even if the branch changed in between', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-secret-branch-hdr-'));
    tempDirs.push(dir);
    git(dir, ['init', '-q', '.']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'init']);
    git(dir, ['checkout', '-q', '-b', 'first-attempt']);
    setSecret(TOKEN_A);
    // The server rejects the first attempt; meanwhile the secret rotates AND the
    // folder switches branch. A TTL of 0 makes the real reader re-run git on
    // every call, so only computing the headers once per request keeps the
    // retry on the first attempt's branch.
    stub.on401 = () => {
      setSecret(TOKEN_B);
      git(dir, ['checkout', '-q', '-b', 'switched-mid-request']);
      stub.on401 = undefined;
    };
    await withProvider(countingCommit(), async (p) => {
      const result = await p.capture(makeInput('branch retry'));
      expect(result.id).toBeTruthy();
    }, headBranchReader(dir, 0));
    const captures = stub.seen.filter(s => s.path === '/api/kb/capture');
    expect(captures).toHaveLength(2);
    expect(captures.map(c => c.authorization)).toEqual([`Bearer ${TOKEN_A}`, `Bearer ${TOKEN_B}`]);
    expect(captures.map(c => c.branch)).toEqual(['first-attempt', 'first-attempt']);
  });

  it('a missing secret fails before the commit is read and before any request', async () => {
    const commit = countingCommit();
    await withProvider(commit, async (p) => {
      const err = await p.query({ query: 'x' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KbHttpAuthError);
      expect((err as KbHttpAuthError).reason).toBe('missing');
    });
    expect(commit.calls()).toBe(0);
    expect(stub.seen).toHaveLength(0);
  });

  it('a capture repeated after an auth failure carries the fixed secret and its repository headers; the failed one is not replayed', async () => {
    setSecret(TOKEN_A);
    const commit = countingCommit();
    await withProvider(commit, async (p) => {
      const err = await p.capture(makeInput('refused')).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KbHttpAuthError);
      expect((err as KbHttpAuthError).reason).toBe('rejected');
      const blocked = stub.seen.filter(s => s.path === '/api/kb/capture');
      expect(blocked).toHaveLength(2);
      for (const b of blocked) expect(b.repository).toBe(REPO);

      stub.seen.length = 0;
      setSecret(TOKEN_B);
      await p.query({ query: 'after fix' });
      expect(stub.seen.filter(s => s.path === '/api/kb/capture')).toHaveLength(0);
      await p.capture(makeInput('repeated'));
    });
    const replay = stub.seen.filter(s => s.path === '/api/kb/capture');
    expect(replay).toHaveLength(1);
    expect(replay[0].authorization).toBe(`Bearer ${TOKEN_B}`);
    expect(replay[0].repository).toBe(REPO);
    expect(replay[0].commit).toMatch(/^[0-9a-f]{40}$/);
    const query = stub.seen.filter(s => s.path === '/api/kb/query');
    expect(query).toHaveLength(1);
    expect(query[0].repository).toBe(REPO);
  });
});
