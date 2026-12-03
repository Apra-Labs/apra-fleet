/**
 * Only a long-lived server embeds KB entries (kb-process-role.ts). A
 * short-lived CLI process -- here the built `apra-fleet kb import`, which the
 * post-merge git hook runs on every pull -- opens the KB keyword-only: on a
 * store whose entries all need embedding it returns promptly and attaches no
 * embedder, so it starts no model download (the hub and release stand-in see
 * no request), creates no models folder, claims no vector index rebuild and
 * leaves every entry queued. The same queued entries are then embedded by a
 * provider wired the way the server wires it (role 'server').
 *
 * Real pieces: the built CLI (dist/index.js) in a child process on a
 * sandboxed data dir, with APRA_FLEET_KB_EMBED removed from its environment
 * (tests/setup.ts sets it for this process), and a local HTTP stand-in for
 * both model download sources that counts every request.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { kbEmbedderSource } from '../../src/services/knowledge/kb-providers.js';
import { setKbProcessRole, kbProcessRole } from '../../src/services/knowledge/kb-process-role.js';
import { _setEmbedderForTest, type Embedder } from '../../src/services/knowledge/embedding/embedder.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';
import { FakeEmbedder } from '../helpers/fake-embedder.js';

const ROOT = path.resolve(__dirname, '..', '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.js');
const ALL_TIERS = ['CONFIRMED', 'INFERRED', 'UNVERIFIED'] as const;

let scratch: string;
let dataDir: string;
let repo: string;
let hub: http.Server;
let hubPort = 0;
let hubRequests = 0;

function entry(title: string, summary: string): KBEntryInput {
  return {
    type: 'learning', title, summary, content: `${title}. ${summary}.`, source_files: ['src/a.ts'], symbols: [],
    tags: [], content_hash: '', content_hash_type: 'sha256', flagged_for_review: false, author: 'cli-role-test',
    source: 'doer', confidence: 'INFERRED',
  };
}

function runImport(): { status: number | null; ms: number; out: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APRA_FLEET_DATA_DIR: dataDir,
    HF_ENDPOINT: `http://127.0.0.1:${hubPort}`,
    APRA_FLEET_MODEL_RELEASE_URL: `http://127.0.0.1:${hubPort}/release`,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  delete env.APRA_FLEET_KB_EMBED; // a real CLI run: nothing turns embedding off but the role
  const started = Date.now();
  const r = spawnSync(process.execPath, [DIST_INDEX, 'kb', 'import', '--repo', repo], {
    cwd: repo, env, encoding: 'utf-8', timeout: 60_000, windowsHide: true,
  });
  return { status: r.status, ms: Date.now() - started, out: `${r.stdout}\n${r.stderr}` };
}

/** Every kb.sqlite under the sandboxed data dir (project scopes and the global KB). */
function kbFiles(): string[] {
  const root = path.join(dataDir, 'knowledge');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root)
    .map((d) => path.join(root, d, 'kb.sqlite'))
    .filter((f) => fs.existsSync(f));
}

function meta(file: string): Record<string, string> {
  const db = new DatabaseSync(file);
  try {
    const rows = db.prepare("SELECT key, value FROM kb_index_meta WHERE key LIKE 'vec_%'").all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  } finally {
    db.close();
  }
}

function pending(file: string): number {
  const db = new DatabaseSync(file);
  try {
    return Number((db.prepare('SELECT COUNT(*) AS n FROM kb_embed_pending').get() as { n: number }).n);
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  if (!fs.existsSync(DIST_INDEX)) throw new Error(`built CLI missing at ${DIST_INDEX}: run npm run build first`);
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-cli-keyword-only-')));
  dataDir = path.join(scratch, 'data');
  repo = path.join(scratch, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/acme/kb-cli-role.git'], { cwd: repo });
  // An empty knowledge bible: the import itself has nothing to absorb.
  fs.mkdirSync(path.join(repo, '.fleet'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.fleet', 'kb-canonical.json'), JSON.stringify({ version: 3, provenance: { branch: 'main' }, entries: [], demotions: [] }));
  hub = http.createServer((_req, res) => { hubRequests++; res.writeHead(404); res.end('not found'); });
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r));
  hubPort = (hub.address() as AddressInfo).port;
}, 60_000);

afterAll(async () => {
  hub?.closeAllConnections();
  await new Promise<void>((r) => (hub ? hub.close(() => r()) : r()));
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
}, 30_000);

afterEach(() => {
  setKbProcessRole('cli');
  _setEmbedderForTest(null);
  vi.unstubAllEnvs();
}, 30_000);

describe('a short-lived CLI process stays keyword-only', { timeout: 120_000 }, () => {
  let projectKb = '';

  it('kb import on a store whose entries all need embedding: prompt, no model work, entries stay queued', async () => {
    // First run creates the project KB; then entries are written with no
    // embedder (so every one is queued and the store has no vectors yet).
    runImport();
    const files = kbFiles().filter((f) => path.basename(path.dirname(f)) !== 'global');
    expect(files).toHaveLength(1);
    projectKb = files[0];
    const seed = new SqliteProvider(projectKb, repo);
    await seed.init();
    for (const [t, s] of [['Otter lock gate', 'the otter lock gate jams in frost'], ['Heron pump', 'the heron pump primes slowly'], ['Badger valve', 'the badger valve leaks at night']]) {
      await seed.capture(entry(t, s));
    }
    seed.close();
    expect(pending(projectKb)).toBe(3);
    hubRequests = 0;

    const r = runImport();
    expect(r.status, r.out).toBe(0);
    expect(r.ms, r.out).toBeLessThan(30_000);
    // Give a stray download a moment to reach the stand-in before checking.
    await new Promise((res) => setTimeout(res, 500));
    expect(hubRequests, 'the CLI must not start a model download').toBe(0);
    expect(fs.existsSync(path.join(dataDir, 'models')), 'no models folder').toBe(false);
    for (const f of kbFiles()) {
      const m = meta(f);
      expect(m.vec_rebuild_owner, `${f}: no rebuild claim`).toBeUndefined();
      expect(m.vec_model_id, `${f}: no model identity recorded`).toBeUndefined();
    }
    expect(pending(projectKb)).toBe(3);
  });

  it('the role decides: a CLI process gets no embedder source, a server gets the process embedder and embeds the queue', async () => {
    vi.stubEnv('APRA_FLEET_KB_EMBED', '');
    expect(kbProcessRole()).toBe('cli');
    expect(kbEmbedderSource()).toBeNull();

    setKbProcessRole('server');
    const fake = new FakeEmbedder('acme/model-server');
    _setEmbedderForTest(fake as unknown as Embedder);
    const source = kbEmbedderSource();
    expect(source).not.toBeNull();
    expect(source!()).toBe(fake);

    const server = new SqliteProvider(projectKb, repo);
    server.attachEmbedder(source);
    await server.init();
    try {
      expect(await server.waitForEmbeddings(10_000)).toBe(true);
      expect(server.vectorIndexStatus()).toMatchObject({ model_id: 'acme/model-server', pending: 0, rebuilding: false });
      expect(server.vectorStore.count()).toBeGreaterThan(0);
      expect((await server.query({ query: 'otter lock', confidence: [...ALL_TIERS], limit: 5 })).results.length).toBeGreaterThan(0);
    } finally {
      server.close();
    }
  });
});
