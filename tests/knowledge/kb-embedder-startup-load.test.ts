/**
 * Semantic search comes back after a restart without any write: when the KB
 * already has vectors for the active model, the background embed queue loads
 * the model after open (off the request path), and a failed load is retried
 * after a bounded backoff instead of staying failed for the life of the
 * process.
 *
 * Real SqliteProvider on a temp kb.sqlite and the real Embedder class; only
 * the model runtime is a fake that understands paraphrase
 * (words mapped to a shared concept before hashing), so no download and no
 * ONNX. Vectors are read back through scoreVectors; the query side that ranks
 * them lands in a later lane.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteProvider, QUERY_EMBED_DEADLINE_MS } from '../../src/services/knowledge/sqlite-provider.js';
import {
  Embedder,
  embedderRetryDelayMs,
  EMBEDDER_RETRY_INITIAL_MS,
  EMBEDDER_RETRY_MAX_MS,
  _setEmbedderForTest,
  type EmbeddingRuntime,
  type EmbeddingRuntimeFactory,
} from '../../src/services/knowledge/embedding/embedder.js';
import { resolveEmbeddingModel, type EmbeddingModelChoice } from '../../src/services/knowledge/embedding/profiles.js';
import { hashedBagOfWords } from '../helpers/fake-embedder.js';
import { writeTinyModel } from '../helpers/tiny-embedding-model.js';

const CONCEPTS: Record<string, string> = {
  car: 'c_vehicle', automobile: 'c_vehicle',
  engine: 'c_motor', motor: 'c_motor',
  fix: 'c_repair', mending: 'c_repair',
  stalls: 'c_stop', dies: 'c_stop',
};
const PARAPHRASE = 'automobile dies mending';
const DIMS = 64;

function conceptRuntime(): EmbeddingRuntime {
  return {
    dims: DIMS,
    async embed(texts) {
      return texts.map((t) => {
        const mapped = (t.toLowerCase().match(/[a-z0-9_]+/g) ?? []).map((w) => CONCEPTS[w] ?? w).join(' ');
        return hashedBagOfWords(mapped, DIMS, 'concept');
      });
    },
  };
}

let tmp: string;
let repo: string;
let modelDir: string;
let choice: EmbeddingModelChoice;
let tmpBefore: string[];

beforeEach(() => {
  tmpBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('kb-startup-load-'));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-startup-load-'));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  // A local model folder only satisfies the model store; the runtime is the fake.
  modelDir = writeTinyModel(path.join(tmp, 'model'));
  choice = resolveEmbeddingModel({ path: modelDir }, () => {});
});
afterEach(() => {
  vi.useRealTimers();
  _setEmbedderForTest(null);
  fs.rmSync(tmp, { recursive: true, force: true });
  expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('kb-startup-load-'))).toEqual(tmpBefore);
});

async function captureEntry(p: SqliteProvider, title: string, summary: string): Promise<string> {
  const out = await p.capture({
    type: 'learning', title, summary, content: summary,
    source_files: ['src/a.ts'], symbols: [], tags: [], content_hash: '', content_hash_type: 'sha256',
    flagged_for_review: false, author: 't', source: 'doer', confidence: 'INFERRED',
  });
  return (out as { id: string }).id;
}

/** Entries the query vector (made by `e`) scores above the test floor, best first; [] while `e` has no model. */
const SEMANTIC_FLOOR = 0.1;
async function semanticHits(p: SqliteProvider, e: Embedder, q: string): Promise<string[]> {
  const qv = await e.embedQuery(q);
  if (!qv) return [];
  return p.scoreVectors(qv).filter((s) => s.score > SEMANTIC_FLOOR).map((s) => s.entry_id);
}

/** Run 1: embed two entries, close. Returns the KB file and the target id. */
async function seedEmbeddedKb(): Promise<{ file: string; target: string }> {
  const file = path.join(tmp, 'kb.sqlite');
  const p = new SqliteProvider(file, repo);
  const e = new Embedder({ choice, runtimeFactory: async () => conceptRuntime(), log: () => {} });
  p.attachEmbedder(() => e);
  await p.init();
  const target = await captureEntry(p, 'Car engine stalls', 'fix the motor by reseating the sensor');
  await captureEntry(p, 'Database backup rotation', 'snapshots are pruned weekly');
  expect(await p.waitForEmbeddings(5000)).toBe(true);
  expect(p.vectorStore.count()).toBeGreaterThan(0);
  // Sanity: in the run that embedded them, the paraphrase finds the target.
  expect((await semanticHits(p, e, PARAPHRASE))[0]).toBe(target);
  p.close();
  await e.close();
  return { file, target };
}

/** Let pending immediates and microtasks run (fake timers leave setImmediate real). */
async function settle(cond: () => boolean, rounds = 2000): Promise<void> {
  for (let i = 0; i < rounds && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

describe('restart on a KB that already has vectors', () => {
  it('loads the model in the background after open; the first request is not delayed; paraphrase then hits', async () => {
    const { file, target } = await seedEmbeddedKb();

    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((r) => { releaseLoad = r; });
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => { await loadGate; return conceptRuntime(); });
    const e = new Embedder({ choice, runtimeFactory: factory, log: () => {} });
    const p = new SqliteProvider(file, repo);
    p.attachEmbedder(() => e);
    await p.init();
    try {
      // No capture: a KB read kicks the queue's run, which starts the load on its own.
      const started = Date.now();
      await p.query({ query: PARAPHRASE, confidence: ['CONFIRMED', 'INFERRED', 'UNVERIFIED'], limit: 10 });
      // Under the query-embedding deadline: a read that waited for the held
      // load would take at least that long; anything shorter is runner noise.
      expect(Date.now() - started).toBeLessThan(QUERY_EMBED_DEADLINE_MS - 1000);
      await settle(() => factory.mock.calls.length === 1);
      expect(e.state.state).toBe('loading');

      // The read above was answered at once while the load is held.
      releaseLoad();
      await settle(() => e.state.state === 'ready');
      expect((await semanticHits(p, e, PARAPHRASE))[0]).toBe(target);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      releaseLoad(); // never leave close() waiting on a held load
      p.close();
      await e.close();
    }
  });

  it('a ready embedder after restart re-embeds nothing and scores the stored vectors as before', async () => {
    // After a restart with no write the embedder reaches ready, nothing is
    // re-embedded, and the stored vectors score the paraphrase as before.
    const { file, target } = await seedEmbeddedKb();

    // The target's real score for the paraphrase under the fake runtime.
    const probe = new Embedder({ choice, runtimeFactory: async () => conceptRuntime(), log: () => {} });
    const scoring = new SqliteProvider(file, repo);
    await scoring.init();
    const qv = await probe.embedQuery(PARAPHRASE);
    const model = { modelId: probe.modelId!, revision: probe.revision!, dims: qv!.length };
    const score = scoring.scoreVectorsForModel(qv!, model).find((s) => s.entry_id === target)!.score;
    scoring.close();
    await probe.close();
    expect(score).toBeGreaterThan(0.1);

    const e = new Embedder({ choice, runtimeFactory: async () => conceptRuntime(), log: () => {} });
    const p = new SqliteProvider(file, repo);
    p.attachEmbedder(() => e);
    await p.init();
    try {
      const vectorsBefore = p.vectorStore.count();
      // No capture: the post-open queue run loads the model on its own.
      await settle(() => e.state.state === 'ready');
      expect(p.vectorIndexStatus().pending).toBe(0);
      expect(p.vectorStore.count()).toBe(vectorsBefore);

      // The model is loaded and the vectors are intact: the target scores what it scored before the restart.
      const qv = await e.embedQuery(PARAPHRASE);
      const again = p.scoreVectors(qv!).find((x) => x.entry_id === target)!.score;
      expect(again).toBeCloseTo(score, 5);
    } finally {
      p.close();
      await e.close();
    }
  });

  it('a load that fails once is retried after the bounded wait, then semantic results appear', async () => {
    const { file, target } = await seedEmbeddedKb();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const log = vi.fn();
    let calls = 0;
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => {
      if (++calls === 1) throw new Error('wasm backend exploded');
      return conceptRuntime();
    });
    const e = new Embedder({ choice, runtimeFactory: factory, log });
    const p = new SqliteProvider(file, repo);
    p.attachEmbedder(() => e);
    await p.init();
    try {
      await settle(() => e.state.state === 'failed');
      expect(factory).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toMatch(/wasm backend exploded.*retrying in 60 s/);
      expect(await semanticHits(p, e, PARAPHRASE)).toEqual([]);

      // Not before the bounded wait...
      await vi.advanceTimersByTimeAsync(EMBEDDER_RETRY_INITIAL_MS - 1);
      expect(factory).toHaveBeenCalledTimes(1);
      // ...and exactly at it.
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => e.state.state === 'ready');
      expect(factory).toHaveBeenCalledTimes(2);
      expect(log.mock.calls.filter(([m]) => /retrying in|loaded after 1 failure;/.test(String(m)))).toHaveLength(2);
      expect((await semanticHits(p, e, PARAPHRASE))[0]).toBe(target);
    } finally {
      p.close();
      await e.close();
    }
  });

  it('repeated failures back off with a capped interval, one log line per attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const log = vi.fn();
    const factory = vi.fn<EmbeddingRuntimeFactory>(async () => { throw new Error('still broken'); });
    const e = new Embedder({ choice, runtimeFactory: factory, log });
    e.warmUp();
    await settle(() => e.state.state === 'failed');
    let elapsed = 0;
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt++) {
      const want = embedderRetryDelayMs(attempt);
      waits.push(want);
      await vi.advanceTimersByTimeAsync(want - 1);
      expect(factory).toHaveBeenCalledTimes(attempt);
      await vi.advanceTimersByTimeAsync(1);
      elapsed += want;
      await settle(() => factory.mock.calls.length === attempt + 1 && e.state.state === 'failed');
    }
    expect(waits[0]).toBe(EMBEDDER_RETRY_INITIAL_MS);
    expect(waits[1]).toBe(EMBEDDER_RETRY_INITIAL_MS * 2);
    expect(Math.max(...waits)).toBe(EMBEDDER_RETRY_MAX_MS);
    expect(elapsed).toBeGreaterThan(0);
    // One line per failed attempt (initial + 8 retries).
    expect(log).toHaveBeenCalledTimes(9);
    // close() stops the retries.
    await e.close();
    await vi.advanceTimersByTimeAsync(EMBEDDER_RETRY_MAX_MS * 2);
    expect(factory).toHaveBeenCalledTimes(9);
  });
});
