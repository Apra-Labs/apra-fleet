/**
 * What the model store tells an operator, and how the embedder reacts to a
 * model placed while it is failed (unit level, download seam injected):
 * - one log line when a download starts (sources, files, destination) and one
 *   when it finishes (bytes, the source that served it, sha256 verified);
 * - a failure reason carries the underlying cause of a "fetch failed" (e.g.
 *   the refused proxy connection), and names a local file that failed its
 *   sha256 check, not only the re-download error;
 * - isDownloading stays true for the whole download (no flapping between
 *   files), so the reported embedder state does not flap either;
 * - a failed embedder retries at once when the model folder changes (an
 *   offline `kb model import`), instead of waiting out its backoff.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BUILTIN_EMBEDDING_PROFILES, DEFAULT_EMBEDDING_PROFILE, type EmbeddingProfile } from '../../src/services/knowledge/embedding/profiles.js';
import { ModelStore, type ModelDownloadFn } from '../../src/services/knowledge/embedding/model-store.js';
import { Embedder, type EmbeddingRuntimeFactory } from '../../src/services/knowledge/embedding/embedder.js';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const REPO = 'Test/diag-model';
const REV = 'diag0123456789abcdef';
const HUB = 'http://hub.test';
const bodies: Record<string, string> = {
  'config.json': '{"a":1}',
  'tokenizer.json': '{"t":1}',
  'onnx/model_quantized.onnx': 'ONNX-BYTES',
};

function profile(): EmbeddingProfile {
  return {
    ...BUILTIN_EMBEDDING_PROFILES[DEFAULT_EMBEDDING_PROFILE],
    builtin: false,
    modelId: REPO,
    revision: REV,
    source: { kind: 'hub', repo: REPO, revision: REV, files: Object.entries(bodies).map(([p, b]) => ({ path: p, sha256: sha(b) })) },
  };
}

const fileOf = (url: string) => url.split(`/resolve/${REV}/`)[1];
const serving: ModelDownloadFn = async (url, dest) => { fs.writeFileSync(dest, bodies[fileOf(url)]); };

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-model-diag-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const store = (download: ModelDownloadFn, log = vi.fn()) =>
  new ModelStore({ modelsDir: path.join(tmp, 'models'), download, hubEndpoint: HUB, releaseBaseUrl: null, log });

describe('download log lines', () => {
  it('one line at the start (sources, files, destination) and one at the end (bytes, source, sha256 verified)', async () => {
    const log = vi.fn();
    const s = store(serving, log);
    const state = await s.ensure({ kind: 'enabled', profile: profile() });
    expect(state.state).toBe('ready');
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    const dir = s.modelDir(profile());
    expect(lines[0]).toMatch(/^model download started: Test\/diag-model@diag0123456789abcdef, 3 file\(s\)/);
    expect(lines[0]).toContain(`Hugging Face ${HUB}/${REPO}/resolve/${REV}/`);
    expect(lines[0]).toContain(dir);
    const bytes = Object.values(bodies).reduce((n, b) => n + Buffer.byteLength(b), 0);
    expect(lines[1]).toBe(`model download finished: ${REPO}@${REV}, ${bytes} bytes from Hugging Face, sha256 verified, into ${dir}`);
  });

  it('nothing is logged when the model is already in place', async () => {
    await store(serving).ensure({ kind: 'enabled', profile: profile() });
    const log = vi.fn();
    expect((await store(serving, log).ensure({ kind: 'enabled', profile: profile() })).state).toBe('ready');
    expect(log).not.toHaveBeenCalled();
  });
});

describe('failure reasons', () => {
  it('a "fetch failed" carries its cause (the refused proxy connection)', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3128'), { code: 'ECONNREFUSED' });
    const down: ModelDownloadFn = async () => { throw new TypeError('fetch failed', { cause: refused }); };
    const state = await store(down).ensure({ kind: 'enabled', profile: profile() });
    expect(state.state).toBe('failed');
    expect(state.state === 'failed' ? state.reason : '').toContain('fetch failed: connect ECONNREFUSED 127.0.0.1:3128');
  });

  it('a tampered local file is named as a local sha256 mismatch, not only the re-download error', async () => {
    const s = store(serving);
    await s.ensure({ kind: 'enabled', profile: profile() });
    const onnx = path.join(s.modelDir(profile()), 'onnx', 'model_quantized.onnx');
    fs.writeFileSync(onnx, 'TAMPERED');
    const notFound: ModelDownloadFn = async () => { throw new Error('HTTP 404 Not Found'); };
    const state = await store(notFound).ensure({ kind: 'enabled', profile: profile() });
    expect(state.state).toBe('failed');
    const reason = state.state === 'failed' ? state.reason : '';
    expect(reason).toContain(`local model file failed sha256 verification: ${onnx} (expected ${sha(bodies['onnx/model_quantized.onnx'])}, got ${sha('TAMPERED')})`);
    expect(reason).toContain('HTTP 404 Not Found');
  });
});

describe('downloading is one continuous phase', () => {
  it('isDownloading never drops to false between files of one download', async () => {
    let s!: ModelStore;
    let started = false;
    let done = false;
    const gaps: number[] = [];
    let calls = 0;
    const slow: ModelDownloadFn = async (url, dest) => {
      started = true;
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      fs.writeFileSync(dest, bodies[fileOf(url)]);
    };
    s = store(slow);
    const poll = () => {
      if (done) return;
      if (started && !s.isDownloading(profile())) gaps.push(calls);
      setImmediate(poll);
    };
    setImmediate(poll);
    const state = await s.ensure({ kind: 'enabled', profile: profile() });
    done = true;
    expect(state.state).toBe('ready');
    expect(calls).toBe(3);
    expect(gaps).toEqual([]);
    expect(s.isDownloading(profile())).toBe(false);
  });
});

describe('a model placed while the embedder is failed', () => {
  it('loads at once on the next check, without waiting for the backoff', async () => {
    const down: ModelDownloadFn = async () => { throw new Error('HTTP 404 Not Found'); };
    const s = store(down);
    const runtime: EmbeddingRuntimeFactory = async () => ({ dims: 4, embed: async (texts: string[]) => texts.map(() => new Float32Array(4)) });
    const e = new Embedder({ choice: { kind: 'enabled', profile: profile() }, store: s, runtimeFactory: runtime, log: vi.fn(), retry: { initialMs: 3_600_000 } });
    expect(await e.embedQuery('hello')).toBeNull();
    expect(e.state.state).toBe('failed');
    // Nothing changed on disk: no retry before the backoff.
    e.retryIfModelChanged();
    expect(e.state.state).toBe('failed');
    // An offline import places the model (same rename into place a download does).
    await store(serving).ensure({ kind: 'enabled', profile: profile() });
    const ready = new Promise<void>((r) => e.onReady(() => r()));
    e.retryIfModelChanged();
    await ready;
    expect(e.state).toMatchObject({ state: 'ready', dims: 4 });
    await e.close();
  });

  it('the embed queue notices it: a KB read after the import loads the model and drains the queue', async () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    const down: ModelDownloadFn = async () => { throw new Error('HTTP 404 Not Found'); };
    const runtime: EmbeddingRuntimeFactory = async () => ({ dims: 4, embed: async (texts: string[]) => texts.map(() => new Float32Array([1, 0, 0, 0])) });
    const e = new Embedder({ choice: { kind: 'enabled', profile: profile() }, store: store(down), runtimeFactory: runtime, log: vi.fn(), retry: { initialMs: 3_600_000 } });
    const p = new SqliteProvider(path.join(tmp, 'kb.sqlite'), repo);
    p.attachEmbedder(() => e);
    await p.init();
    try {
      await p.capture({
        type: 'learning', title: 'Imported model pickup', summary: 'picked up after an offline import', content: 'picked up after an offline import',
        source_files: ['src/a.ts'], symbols: [], tags: [], content_hash: '', content_hash_type: 'sha256', flagged_for_review: false,
        author: 'diag-test', source: 'doer', confidence: 'INFERRED',
      });
      expect(await p.waitForEmbeddings(5000)).toBe(true);
      expect(e.state.state).toBe('failed');
      expect(p.vectorIndexStatus().pending).toBe(1);
      await store(serving).ensure({ kind: 'enabled', profile: profile() });
      await p.query({ query: 'imported model', confidence: ['INFERRED'], limit: 5 });
      const deadline = Date.now() + 5000;
      while (p.vectorIndexStatus().pending > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      expect(e.state.state).toBe('ready');
      expect(p.vectorIndexStatus().pending).toBe(0);
    } finally {
      p.close();
      await e.close();
    }
  });
});
