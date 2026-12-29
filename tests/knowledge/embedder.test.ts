import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import {
  Embedder,
  createOrtRuntime,
  poolAndNormalize,
  _setEmbedderForTest,
  EmbedWorkerLostError,
  type EmbeddingRuntimeFactory,
} from '../../src/services/knowledge/embedding/embedder.js';
import { resolveEmbeddingModel, type EmbeddingModelChoice } from '../../src/services/knowledge/embedding/profiles.js';
import { ModelStore } from '../../src/services/knowledge/embedding/model-store.js';
import { writeTinyModel, tinyTableValue, TINY_DIMS, TINY_VOCAB } from '../helpers/tiny-embedding-model.js';
import { createWorkerRuntime } from '../../src/services/knowledge/embedding/worker-runtime.js';
import { testWorkerSpawn, busyRuntimeSource } from '../helpers/busy-embed-worker.js';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-embedder-')); });
afterEach(() => {
  _setEmbedderForTest(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function tinyChoice(folder: string, extra: Record<string, unknown> = {}): EmbeddingModelChoice {
  return resolveEmbeddingModel({ path: folder, pooling: 'cls', normalize: true, ...extra }, () => {});
}

describe('Embedder on the real onnxruntime-web WASM runtime (tiny local ONNX model)', () => {
  it('embeds a query and documents into vectors of the model dims', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const e = new Embedder({ choice: tinyChoice(folder), store: new ModelStore({ modelsDir: tmp }), log: vi.fn() });
    expect(e.state.state).toBe('idle');
    const q = await e.embedQuery('hello world');
    expect(q).toBeInstanceOf(Float32Array);
    expect(q!.length).toBe(TINY_DIMS);
    const docs = await e.embedDocuments(['kb search', 'world']);
    expect(docs!.map((d) => d.length)).toEqual([TINY_DIMS, TINY_DIMS]);
    expect(e.state).toMatchObject({ state: 'ready', dims: TINY_DIMS, revision: 'local' });
    // CLS pooling of the Gather model = the first token's table row, normalized.
    const row = TINY_VOCAB.indexOf('hello');
    const raw = Array.from({ length: TINY_DIMS }, (_, d) => tinyTableValue(row, d));
    const norm = Math.hypot(...raw);
    expect(Array.from(q!).map((v) => +v.toFixed(5))).toEqual(raw.map((v) => +(v / norm).toFixed(5)));
  });

  it('applies the profile query prefix to queries only', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const e = new Embedder({ choice: tinyChoice(folder, { query_prefix: 'query: ' }), log: vi.fn() });
    const q = await e.embedQuery('hello');
    const [d] = (await e.embedDocuments(['hello']))!;
    // CLS = first token: the query starts with "query:", the document with "hello".
    expect(Array.from(q!)).not.toEqual(Array.from(d));
  });
});

describe('Embedder failure handling', () => {
  it('a forced load failure: embedQuery resolves to null, one log line names the reason', async () => {
    const log = vi.fn();
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => { throw new Error('wasm backend exploded'); });
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: factory, log });
    await expect(e.embedQuery('hello')).resolves.toBeNull();
    await expect(e.embedQuery('again')).resolves.toBeNull();
    await expect(e.embedDocuments(['x'])).resolves.toBeNull();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/wasm backend exploded/);
    expect(e.state).toMatchObject({ state: 'failed', reason: expect.stringMatching(/wasm backend exploded/) });
  });

  it("'none' -> disabled: no load attempted, null vectors", async () => {
    const factory = vi.fn<EmbeddingRuntimeFactory>();
    const e = new Embedder({ choice: { kind: 'disabled' }, runtimeFactory: factory, log: vi.fn() });
    expect(await e.embedQuery('x')).toBeNull();
    expect(factory).not.toHaveBeenCalled();
    expect(e.state).toEqual({ state: 'disabled' });
  });

  it('a corrupt ONNX file fails the load on the real runtime, never a throw', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    fs.writeFileSync(path.join(folder, 'onnx', 'model_quantized.onnx'), 'not an onnx model');
    const log = vi.fn();
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: createOrtRuntime, log });
    await expect(e.embedQuery('hello')).resolves.toBeNull();
    expect(e.state.state).toBe('failed');
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('Embedder with a missing model', () => {
  it('never throws or reports ready; a retry after the backoff loads it once the model is installed', async () => {
    const folder = path.join(tmp, 'late-model');
    const log = vi.fn();
    const e = new Embedder({ choice: tinyChoice(folder), log, retry: { initialMs: 30, maxMs: 30 } });
    const ready = vi.fn();
    e.onReady(ready);
    await expect(e.embedQuery('hello')).resolves.toBeNull();
    await expect(e.embedDocuments(['x'])).resolves.toBeNull();
    expect(['downloading', 'failed']).toContain(e.state.state);
    expect(e.state).toMatchObject({ state: 'failed', reason: expect.any(String) });
    expect(ready).not.toHaveBeenCalled();

    writeTinyModel(folder);
    // A real worker and WASM load: a generous cap, polled, so a slow runner only takes longer.
    const loadDeadline = Date.now() + 20_000;
    while (e.state.state !== 'ready' && Date.now() < loadDeadline) await new Promise((r) => setTimeout(r, 30));
    expect(e.state).toMatchObject({ state: 'ready', dims: TINY_DIMS });
    expect(ready).toHaveBeenCalledTimes(1);
    expect((await e.embedQuery('hello'))!.length).toBe(TINY_DIMS);
    await e.close();
  });
});

/** A runtime factory whose worker dies on every embed (fires onLost, then rejects). Counts loads. */
function dyingFactory() {
  const factory = vi.fn<EmbeddingRuntimeFactory>(async () => {
    const lost: ((reason: string) => void)[] = [];
    return {
      dims: 4,
      async embed() {
        for (const cb of lost) cb('worker died on the batch');
        throw new EmbedWorkerLostError('worker died on the batch');
      },
      onLost(cb: (reason: string) => void) { lost.push(cb); },
    };
  });
  return factory;
}

describe('Embedder backoff after a lost worker', () => {
  it('a worker loss is not a model-folder change: KB reads do not reload the model before the backoff', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const factory = dyingFactory();
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: factory, log: vi.fn(), retry: { initialMs: 3_600_000 } });
    // Each cycle is what one kb_query does: embed the query, then the embed
    // queue's drain calls retryIfModelChanged while the embedder is failed.
    for (let i = 0; i < 5; i++) {
      await e.embedQuery(`query ${i}`);
      e.retryIfModelChanged();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(factory).toHaveBeenCalledTimes(1);
    expect(e.state.state).toBe('failed');
    await e.close();
  });
});

describe('Embedder backoff in a load-then-crash loop', () => {
  it('a worker that loads and then dies on the same batch backs off further each time; a successful batch resets it', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    let poison = true;
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => {
      const lost: ((reason: string) => void)[] = [];
      return {
        dims: 4,
        async embed(texts: string[], opts?: { priority?: 'high' | 'normal' }) {
          if (poison && opts?.priority !== 'high') {
            for (const cb of lost) cb('worker died on the batch');
            throw new EmbedWorkerLostError('worker died on the batch');
          }
          return texts.map(() => Float32Array.from([1, 0, 0, 0]));
        },
        onLost(cb: (reason: string) => void) { lost.push(cb); },
      };
    });
    const lines: string[] = [];
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: factory, log: (m) => lines.push(m), retry: { initialMs: 100, maxMs: 60_000 } });
    // The embed queue's behaviour: each successful load kicks a drain that
    // embeds the still-queued (poison) batch.
    e.onReady(() => { void e.embedDocuments(['poison entry']); });
    const delays = () => lines.map((l) => /retrying in ([\d.]+) s/.exec(l)?.[1]).filter((d): d is string => d !== undefined);
    const waitFor = async (ok: () => boolean, ms: number) => {
      const end = Date.now() + ms;
      while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    };

    await e.embedDocuments(['poison entry']);
    await waitFor(() => delays().length >= 4, 5000);
    expect(delays().slice(0, 4)).toEqual(['0.1', '0.2', '0.4', '0.8']);

    // The batch stops killing the worker: the next reload embeds it, which resets the backoff.
    poison = false;
    await waitFor(() => e.state.state === 'ready', 5000);
    expect(await e.embedDocuments(['good entry'])).not.toBeNull();
    const before = delays().length;
    poison = true;
    expect(await e.embedDocuments(['poison again'])).toBeNull();
    expect(delays().slice(before)).toEqual(['0.1']);
    await e.close();
  });
});

describe('Embedder recovery log', () => {
  it('counts only the failures since the model was last ready', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    let loads = 0;
    const lost: ((reason: string) => void)[] = [];
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => {
      if (++loads === 1) throw new Error('first load fails');
      return {
        dims: 4,
        async embed(texts: string[]) { return texts.map(() => Float32Array.from([1, 0, 0, 0])); },
        onLost(cb: (reason: string) => void) { lost.push(cb); },
      };
    });
    const lines: string[] = [];
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: factory, log: (m) => lines.push(m), retry: { initialMs: 20, maxMs: 20 } });
    const waitFor = async (ok: () => boolean) => {
      const end = Date.now() + 5000;
      while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    };
    const counts = () => lines.map((l) => /loaded (?:on retry|after) (\d+)/.exec(l)?.[1]).filter((n): n is string => n !== undefined);
    try {
      expect(await e.embedQuery('q1')).toBeNull(); // the failed first load
      await waitFor(() => e.state.state === 'ready');
      // Only queries ran (no document batch), then the worker is lost once.
      expect(await e.embedQuery('q2')).not.toBeNull();
      for (const cb of lost.splice(0)) cb('worker exited');
      await waitFor(() => counts().length >= 2);
      expect(counts()).toEqual(['1', '1']);
    } finally {
      await e.close();
    }
  });
});

describe('Embedder document batch deadline', () => {
  it('a hung worker (alive, never answers a batch) is terminated and marked failed; queries are not cut', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const close = vi.fn(async () => undefined);
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => ({
      dims: 4,
      embed: (texts: string[], opts?: { priority?: 'high' | 'normal' }) => opts?.priority === 'high'
        ? new Promise<Float32Array[]>((r) => setTimeout(() => r(texts.map(() => Float32Array.from([1, 0, 0, 0]))), 120))
        : new Promise<Float32Array[]>(() => undefined), // hung
      close,
    }));
    const lines: string[] = [];
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: factory, log: (m) => lines.push(m), docBatchDeadlineMs: 50, retry: { initialMs: 3_600_000 } });
    // A query slower than the document deadline still answers: the deadline is for documents only.
    expect(await e.embedQuery('slow query')).not.toBeNull();
    const started = Date.now();
    await expect(e.embedDocuments(['stuck batch'])).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(e.state).toMatchObject({ state: 'failed', reason: expect.stringMatching(/finished no text for/) });
    await new Promise((r) => setTimeout(r, 10));
    expect(close).toHaveBeenCalledTimes(1);
    expect(lines.some((l) => /retrying in/.test(l))).toBe(true);
    await e.close();
  });
});

describe('Embedder document batch watchdog on a real embed worker', () => {
  // The real worker protocol and main-thread runtime (testWorkerSpawn) with a
  // CPU-bound fake model: each text takes BUSY_MS. The watchdog is shorter
  // than a whole batch (BATCH texts), so a total-time deadline would cut every
  // case here, yet 15 times one text, so a slow but healthy runner (worker
  // scheduling, a loaded main thread) never makes one text look like a stall.
  const WATCHDOG_MS = 3000;
  const BUSY_MS = 200;
  const BATCH = 20; // 4 s of work: longer than the watchdog
  function workerFactory(factoryExpr: string): EmbeddingRuntimeFactory {
    return (profile, dir) => createWorkerRuntime(profile, dir, { spawn: () => testWorkerSpawn(factoryExpr) });
  }

  it('a slow batch that keeps finishing texts runs past the watchdog and completes', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const lines: string[] = [];
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: workerFactory(busyRuntimeSource(BUSY_MS)), log: (m) => lines.push(m), docBatchDeadlineMs: WATCHDOG_MS, retry: { initialMs: 3_600_000 } });
    try {
      const texts = Array.from({ length: BATCH }, (_, i) => `slow text ${i}`);
      const started = Date.now();
      const out = await e.embedDocuments(texts);
      expect(out, lines.join('\n')).not.toBeNull();
      expect(Date.now() - started).toBeGreaterThan(WATCHDOG_MS);
      expect(out).toHaveLength(BATCH);
      expect(e.state.state).toBe('ready');
    } finally {
      await e.close();
    }
  });

  it('a batch queued behind another progressing batch is not cut by the watchdog', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const lines: string[] = [];
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: workerFactory(busyRuntimeSource(BUSY_MS)), log: (m) => lines.push(m), docBatchDeadlineMs: WATCHDOG_MS, retry: { initialMs: 3_600_000 } });
    try {
      expect(await e.embedDocuments(['warm'])).not.toBeNull(); // loaded before the two batches race
      const first = e.embedDocuments(Array.from({ length: BATCH }, (_, i) => `first ${i}`));
      const queuedAt = Date.now();
      let secondWaitedMs = 0;
      const second = e.embedDocuments(['second a', 'second b']).then((v) => { secondWaitedMs = Date.now() - queuedAt; return v; });
      const [a, b] = await Promise.all([first, second]);
      expect(a, lines.join('\n')).toHaveLength(BATCH);
      expect(b, lines.join('\n')).toHaveLength(2);
      // The second batch finished none of its own texts for longer than the
      // watchdog: only the first batch's progress kept it alive.
      expect(secondWaitedMs).toBeGreaterThan(WATCHDOG_MS);
      expect(e.state.state).toBe('ready');
    } finally {
      await e.close();
    }
  });

  it('a worker that stops finishing texts is still terminated and marked failed', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const lines: string[] = [];
    const stuck = `async () => ({ dims: 4, embed: () => new Promise(() => {}) })`;
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: workerFactory(stuck), log: (m) => lines.push(m), docBatchDeadlineMs: 150, retry: { initialMs: 3_600_000 } });
    try {
      const started = Date.now();
      await expect(e.embedDocuments(['stuck text'])).resolves.toBeNull();
      expect(Date.now() - started).toBeLessThan(5000);
      expect(e.state).toMatchObject({ state: 'failed', reason: expect.stringMatching(/finished no text for/) });
    } finally {
      await e.close();
    }
  });
});

describe('Embedder query-vector cache', () => {
  function countingFactory() {
    const embedCalls: Array<{ texts: string[]; priority?: string }> = [];
    let fail = false;
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => ({
      dims: 4,
      async embed(texts: string[], opts?: { priority?: 'high' | 'normal' }) {
        embedCalls.push({ texts, priority: opts?.priority });
        if (fail) throw new Error('run failed');
        await new Promise((r) => setTimeout(r, 5));
        return texts.map((t) => Float32Array.from([t.length, 1, 2, 3]));
      },
    }));
    return { factory, embedCalls, setFail: (v: boolean) => { fail = v; } };
  }

  it('the same query text is embedded once; concurrent identical queries share one run; callers get copies', async () => {
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const { factory, embedCalls } = countingFactory();
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: factory, log: vi.fn() });
    const [a, b] = await Promise.all([e.embedQuery('where is the cache'), e.embedQuery('where is the cache')]);
    const c = await e.embedQuery('where is the cache');
    expect(embedCalls).toHaveLength(1);
    expect(embedCalls[0].priority).toBe('high');
    expect(Array.from(a!)).toEqual(Array.from(c!));
    expect(Array.from(b!)).toEqual(Array.from(c!));
    a![0] = -1; // a caller mutating its vector does not poison the cache
    expect((await e.embedQuery('where is the cache'))![0]).not.toBe(-1);
    expect(embedCalls).toHaveLength(1);
    await e.embedQuery('another query');
    expect(embedCalls).toHaveLength(2);
    // Documents are never served from the query cache.
    await e.embedDocuments(['where is the cache']);
    expect(embedCalls).toHaveLength(3);
  });

  it('a failed query embedding is not cached, and the cache is bounded (LRU)', async () => {
    const { QUERY_VECTOR_CACHE_SIZE } = await import('../../src/services/knowledge/embedding/embedder.js');
    const folder = writeTinyModel(path.join(tmp, 'tiny'));
    const { factory, embedCalls, setFail } = countingFactory();
    const e = new Embedder({ choice: tinyChoice(folder), runtimeFactory: factory, log: vi.fn() });
    setFail(true);
    expect(await e.embedQuery('q')).toBeNull();
    setFail(false);
    expect(await e.embedQuery('q')).not.toBeNull();
    expect(embedCalls).toHaveLength(2);
    for (let i = 0; i < QUERY_VECTOR_CACHE_SIZE; i++) await e.embedQuery(`fill ${i}`);
    const before = embedCalls.length;
    await e.embedQuery(`fill ${QUERY_VECTOR_CACHE_SIZE - 1}`); // most recent: cached
    expect(embedCalls).toHaveLength(before);
    await e.embedQuery('q'); // oldest: evicted, recomputed
    expect(embedCalls).toHaveLength(before + 1);
  });
});

describe('poolAndNormalize', () => {
  it('mean pooling averages tokens; normalize gives unit length', () => {
    const hidden = Float32Array.from([1, 0, 3, 0]); // two tokens, dims 2
    expect(Array.from(poolAndNormalize(hidden, 2, 2, 'mean', false))).toEqual([2, 0]);
    expect(Array.from(poolAndNormalize(hidden, 2, 2, 'mean', true))).toEqual([1, 0]);
  });
});

describe('embedder import graph', () => {
  it.each(['embedder.ts', 'embed-worker.ts'])('%s reaches no native .node addon (onnxruntime-node, sharp) -- SEA-safe', async (entry) => {
    const root = path.resolve(__dirname, '..', '..');
    const result = await build({
      entryPoints: [path.join(root, 'src', 'services', 'knowledge', 'embedding', entry)],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      write: false,
      metafile: true,
      logLevel: 'silent',
      define: { 'import.meta.url': 'import_meta_url' },
    });
    const inputs = Object.keys(result.metafile!.inputs);
    // The model runtime lives in the worker bundle; the main-thread module only spawns it.
    if (entry === 'embed-worker.ts') expect(inputs.some((p) => p.includes('onnxruntime-web'))).toBe(true);
    expect(inputs.filter((p) => p.endsWith('.node'))).toEqual([]);
    expect(inputs.filter((p) => /onnxruntime-node|[\\/]sharp[\\/]|@huggingface[\\/]transformers/.test(p))).toEqual([]);
  });
});
