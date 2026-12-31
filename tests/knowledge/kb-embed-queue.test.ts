import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';
import { FakeEmbedder, until } from '../helpers/fake-embedder.js';
import { EmbedQueue } from '../../src/services/knowledge/embedding/embed-queue.js';
import { Embedder, EmbedWorkerLostError, type EmbeddingRuntimeFactory } from '../../src/services/knowledge/embedding/embedder.js';
import { resolveEmbeddingModel } from '../../src/services/knowledge/embedding/profiles.js';
import { writeTinyModel } from '../helpers/tiny-embedding-model.js';
import { createWorkerRuntime } from '../../src/services/knowledge/embedding/worker-runtime.js';
import { testWorkerSpawn } from '../helpers/busy-embed-worker.js';

// Background embed queue of SqliteProvider: captures never wait for or fail
// on embedding, a model change is rebuilt by exactly one of several handles on
// one kb.sqlite (claimed through kb_index_meta with owner + heartbeat), and a
// crashed claimant's claim expires. Real SqliteProvider on temp kb.sqlite
// files; every file lives under one mkdtemp dir removed in afterAll.

const ALL_TIERS = ['CONFIRMED', 'INFERRED', 'UNVERIFIED'] as const;

let tmp: string;
let repo: string;
let n = 0;
let logs: string[];
const open: SqliteProvider[] = [];

async function provider(file?: string): Promise<SqliteProvider> {
  const p = new SqliteProvider(file ?? path.join(tmp, `kb-${n++}.sqlite`), repo);
  await p.init();
  open.push(p);
  return p;
}

function entry(title: string, summary: string, symbol: string): KBEntryInput {
  return {
    type: 'learning', title, summary, content: `${title}. ${summary}.`, source_files: ['src/a.ts'], symbols: [symbol],
    tags: [], content_hash: '', content_hash_type: 'sha256', flagged_for_review: false, author: 'queue-test',
    source: 'doer', confidence: 'INFERRED',
  };
}

const keywordIds = async (p: SqliteProvider, q: string) =>
  (await p.query({ query: q, confidence: [...ALL_TIERS], limit: 20 })).results.map(e => e.id);

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-embed-queue-'));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); });
});
afterEach(() => {
  for (const p of open.splice(0)) p.close();
  vi.restoreAllMocks();
});

describe('embed queue', () => {
  it('embeds a capture in the background, tagged with the model id', async () => {
    const p = await provider();
    const fake = new FakeEmbedder('acme/model-a');
    p.attachEmbedder(() => fake);
    const { id } = await p.capture(entry('Orbital widget retry', 'orbital widget retries without bound', 'OrbitalWidget'));
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const vecs = p.vectorStore.entryVectors(id);
    expect(vecs.length).toBeGreaterThan(0);
    expect(vecs.every(v => v.modelId === 'acme/model-a' && v.revision === 'r1' && v.dims === 64)).toBe(true);
    expect(p.vectorIndexStatus()).toMatchObject({ model_id: 'acme/model-a', pending: 0, rebuilding: false });
  });

  it('a failing embedder leaves entries queued; capture and keyword queries succeed', async () => {
    const p = await provider();
    const fake = new FakeEmbedder('acme/model-a');
    fake.fail('model folder missing');
    p.attachEmbedder(() => fake);
    const { id } = await p.capture(entry('Pulsar timeout', 'pulsar times out under load', 'PulsarTimeout'));
    expect(id).toBeTruthy();
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(await keywordIds(p, 'pulsar timeout')).toContain(id);
    expect(p.vectorStore.entryVectors(id)).toHaveLength(0);
    expect(p.vectorIndexStatus().pending).toBe(1);
    expect(logs.some(l => /embedder unavailable.*model folder missing/.test(l))).toBe(true);
  });

  it('a batch the embedder returns null for stays queued and is embedded on a later run', async () => {
    const p = await provider();
    let flaky = true;
    class Flaky extends FakeEmbedder {
      override async embedDocuments(texts: string[]): Promise<Float32Array[] | null> {
        if (flaky) { this.calls.push(texts); return null; }
        return super.embedDocuments(texts);
      }
    }
    const fake = new Flaky('acme/model-a');
    p.attachEmbedder(() => fake);
    const { id } = await p.capture(entry('Comet drift', 'comet clock drifts', 'CometDrift'));
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(p.vectorIndexStatus().pending).toBe(1);
    flaky = false;
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(p.vectorIndexStatus().pending).toBe(0);
    expect(p.vectorStore.entryVectors(id).length).toBeGreaterThan(0);
  });

  it('scores only the active model after a switch, and drops the old model once rebuilt', async () => {
    const p = await provider();
    const a = new FakeEmbedder('acme/model-a');
    p.attachEmbedder(() => a);
    const e1 = await p.capture(entry('Quasar cache eviction', 'quasar cache evicts early', 'QuasarCache'));
    await p.waitForEmbeddings(5000);
    const modelA = { modelId: 'acme/model-a', revision: 'r1', dims: 64 };
    expect(p.vectorStore.count(modelA)).toBeGreaterThan(0);

    const b = new FakeEmbedder('acme/model-b');
    const release = b.hold();
    p.attachEmbedder(() => b);
    await until(() => b.calls.length > 0);
    expect(p.vectorIndexStatus()).toMatchObject({ model_id: 'acme/model-b', rebuilding: true });
    // A's rows still exist but are never scored under B.
    expect(p.vectorStore.count(modelA)).toBeGreaterThan(0);
    expect(p.scoreVectors(b.embed('quasar cache eviction'))).toEqual([]);
    expect(await keywordIds(p, 'quasar cache')).toContain(e1.id);

    release();
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(p.vectorStore.count(modelA)).toBe(0);
    expect(p.vectorStore.entryVectors(e1.id).every(v => v.modelId === 'acme/model-b')).toBe(true);
    expect(p.scoreVectors(b.embed('Quasar cache eviction quasar cache evicts early'))[0].entry_id).toBe(e1.id);
    expect(p.vectorIndexStatus()).toMatchObject({ rebuilding: false, pending: 0 });
    expect(logs.filter(l => /vector index rebuild started: acme\/model-a@r1 -> acme\/model-b@r1/.test(l))).toHaveLength(1);
  });

  it('two providers on one kb.sqlite: exactly one performs the rebuild after a model change', async () => {
    const file = path.join(tmp, `shared-${n++}.sqlite`);
    const p1 = await provider(file);
    const p2 = await provider(file);
    const seedA = new FakeEmbedder('acme/model-a');
    p1.attachEmbedder(() => seedA);
    await p1.capture(entry('Shared file entry', 'two handles one file', 'SharedFile'));
    await p1.capture(entry('Second shared entry', 'another entry on the shared file', 'SharedTwo'));
    expect(await p1.waitForEmbeddings(5000)).toBe(true);
    logs.length = 0;

    // Both handles switch to model C at the same moment.
    const f1 = new FakeEmbedder('acme/model-c');
    const f2 = new FakeEmbedder('acme/model-c');
    const r1 = f1.hold();
    const r2 = f2.hold();
    p1.attachEmbedder(() => f1);
    p2.attachEmbedder(() => f2);
    await until(() => f1.calls.length + f2.calls.length > 0);
    // Let the other handle's run reach its claim check too.
    await new Promise(r => setTimeout(r, 50));
    r1();
    r2();
    expect(await p1.waitForEmbeddings(5000)).toBe(true);
    expect(await p2.waitForEmbeddings(5000)).toBe(true);

    expect(logs.filter(l => /vector index rebuild started/.test(l))).toHaveLength(1);
    // Exactly one embedder did the rebuild's work.
    expect([f1.calls.length > 0, f2.calls.length > 0].filter(Boolean)).toHaveLength(1);
    const modelC = { modelId: 'acme/model-c', revision: 'r1', dims: 64 };
    expect(p1.vectorStore.count(modelC)).toBeGreaterThan(0);
    expect(p1.vectorStore.count({ modelId: 'acme/model-a', revision: 'r1', dims: 64 })).toBe(0);
    expect(p1.vectorIndexStatus()).toMatchObject({ model_id: 'acme/model-c', rebuilding: false, pending: 0 });
  });

  it("a crashed claimant's rebuild claim expires and another handle finishes it", async () => {
    const file = path.join(tmp, `crashed-${n++}.sqlite`);
    const p = await provider(file);
    const seed = new FakeEmbedder('acme/model-a');
    p.attachEmbedder(() => seed);
    const { id } = await p.capture(entry('Crash claim entry', 'claim left by a crashed process', 'CrashClaim'));
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    p.attachEmbedder(null);

    // Simulate a process that claimed a rebuild to model D and died: its
    // heartbeat is old, the identity is already recorded, entries are queued.
    const raw = new DatabaseSync(file);
    try {
      const set = raw.prepare('INSERT INTO kb_index_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      set.run('vec_rebuild_owner', 'dead-owner');
      set.run('vec_rebuild_heartbeat', new Date(Date.now() - 10 * 60_000).toISOString());
      set.run('vec_model_id', 'acme/model-d');
      set.run('vec_model_revision', 'r1');
      set.run('vec_dims', '64');
      set.run('vec_cleanup_needed', '1');
      raw.prepare('INSERT OR IGNORE INTO kb_embed_pending(entry_id) VALUES (?)').run(id);
    } finally {
      raw.close();
    }

    const d = new FakeEmbedder('acme/model-d');
    p.attachEmbedder(() => d);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(d.calls.length).toBeGreaterThan(0);
    expect(logs.some(l => /taken over from an expired claim \(dead-owner\)/.test(l))).toBe(true);
    expect(p.vectorIndexStatus()).toMatchObject({ model_id: 'acme/model-d', rebuilding: false, pending: 0 });
    expect(p.vectorStore.entryVectors(id).every(v => v.modelId === 'acme/model-d')).toBe(true);
  });

  it('a batch slower than the stale window keeps its claim alive (heartbeat on a timer, not per batch)', async () => {
    const STALE_MS = 300;
    const file = path.join(tmp, `slow-${n++}.sqlite`);
    const p1 = await provider(file);
    const p2 = await provider(file);
    const seed = new FakeEmbedder('acme/model-a');
    p1.attachEmbedder(() => seed);
    await p1.capture(entry('Slow batch entry', 'one batch that embeds slowly', 'SlowBatch'));
    expect(await p1.waitForEmbeddings(5000)).toBe(true);
    p1.attachEmbedder(null);
    // Two queues with a short stale window on the same file, built the way a
    // provider builds its own (same db, vector store and inputs).
    const queueFor = (p: SqliteProvider) => new EmbedQueue({
      getDb: () => (p as unknown as { db: DatabaseSync | null }).db,
      store: p.vectorStore,
      inputsFor: (id, limit) => (p as unknown as { entryVectorInputs(id: string, l: number): never }).entryVectorInputs(id, limit),
      rebuildStaleMs: STALE_MS,
      log: (_l, m) => logs.push(m),
    });
    const q1 = queueFor(p1);
    const q2 = queueFor(p2);
    try {
      const slow = new FakeEmbedder('acme/model-b');
      const release = slow.hold();
      q1.attach(() => slow);
      await until(() => slow.calls.length > 0);
      // Held for more than three stale windows: a beat only around the batch would have expired.
      await new Promise(r => setTimeout(r, STALE_MS * 4));
      const other = new FakeEmbedder('acme/model-b');
      q2.attach(() => other);
      expect(await q2.whenIdle(5000)).toBe(true);
      expect(q2.lastStop).toBe('blocked');
      expect(other.calls).toHaveLength(0);
      expect(logs.some(l => /taken over from an expired claim/.test(l))).toBe(false);
      release();
      expect(await q1.whenIdle(5000)).toBe(true);
      expect(q1.status()).toMatchObject({ model_id: 'acme/model-b', rebuilding: false, pending: 0 });
    } finally {
      q1.close();
      q2.close();
    }
  });

  it('a hung embed worker gives up the rebuild claim at the batch deadline; another handle then rebuilds', async () => {
    const file = path.join(tmp, `hung-${n++}.sqlite`);
    const p1 = await provider(file);
    const p2 = await provider(file);
    const seed = new FakeEmbedder('acme/model-a');
    p1.attachEmbedder(() => seed);
    await p1.capture(entry('Hung worker entry', 'one batch the worker never answers', 'HungBatch'));
    expect(await p1.waitForEmbeddings(5000)).toBe(true);
    p1.attachEmbedder(null);
    const queueFor = (p: SqliteProvider) => new EmbedQueue({
      getDb: () => (p as unknown as { db: DatabaseSync | null }).db,
      store: p.vectorStore,
      inputsFor: (id, limit) => (p as unknown as { entryVectorInputs(id: string, l: number): never }).entryVectorInputs(id, limit),
      rebuildStaleMs: 300,
      log: (_l, m) => logs.push(m),
    });
    const folder = writeTinyModel(path.join(tmp, `hung-model-${n++}`));
    const choice = resolveEmbeddingModel({ path: folder, pooling: 'cls', normalize: true }, () => {});
    const close = vi.fn(async () => undefined);
    const hungFactory: EmbeddingRuntimeFactory = async () => ({
      dims: 4,
      embed: () => new Promise<Float32Array[]>(() => undefined), // alive, never answers
      close,
    });
    const hung = new Embedder({ choice, runtimeFactory: hungFactory, log: (m) => logs.push(m), docBatchDeadlineMs: 400, retry: { initialMs: 3_600_000 } });
    const q1 = queueFor(p1);
    const q2 = queueFor(p2);
    const meta = (k: string) => ((p1 as unknown as { db: DatabaseSync }).db
      .prepare('SELECT value FROM kb_index_meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null;
    try {
      q1.attach(() => hung);
      await until(() => meta('vec_rebuild_owner') !== null);
      expect(await q1.whenIdle(5000)).toBe(true);
      expect(q1.lastStop).toBe('unusable');
      expect(meta('vec_rebuild_owner')).toBeNull();
      expect(close).toHaveBeenCalledTimes(1);
      // The claim is free: another handle with a working embedder for the same model rebuilds.
      const other = new FakeEmbedder(hung.modelId!, hung.revision!);
      q2.attach(() => other);
      expect(await q2.whenIdle(5000)).toBe(true);
      expect(q2.lastStop).toBe('drained');
      expect(other.calls.length).toBeGreaterThan(0);
    } finally {
      q1.close();
      q2.close();
      await hung.close();
    }
  });

  it('a model load that hangs in the embed worker fails at the load timeout and gives up the rebuild claim', async () => {
    const file = path.join(tmp, `hung-load-${n++}.sqlite`);
    const p1 = await provider(file);
    const seed = new FakeEmbedder('acme/model-a');
    p1.attachEmbedder(() => seed);
    await p1.capture(entry('Hung load entry', 'the worker never finishes loading', 'HungLoad'));
    expect(await p1.waitForEmbeddings(5000)).toBe(true);
    p1.attachEmbedder(null);
    const q1 = new EmbedQueue({
      getDb: () => (p1 as unknown as { db: DatabaseSync | null }).db,
      store: p1.vectorStore,
      inputsFor: (id, limit) => (p1 as unknown as { entryVectorInputs(id: string, l: number): never }).entryVectorInputs(id, limit),
      rebuildStaleMs: 300,
      log: (_l, m) => logs.push(m),
    });
    const folder = writeTinyModel(path.join(tmp, `hung-load-model-${n++}`));
    const choice = resolveEmbeddingModel({ path: folder, pooling: 'cls', normalize: true }, () => {});
    // The REAL worker protocol and main-thread runtime; the model load never settles.
    const factory: EmbeddingRuntimeFactory = (profile, dir) => createWorkerRuntime(profile, dir, {
      spawn: () => testWorkerSpawn('async () => new Promise(() => {})'),
      loadTimeoutMs: 300,
    });
    const hung = new Embedder({ choice, runtimeFactory: factory, log: (m) => logs.push(m), retry: { initialMs: 3_600_000 } });
    const meta = (k: string) => ((p1 as unknown as { db: DatabaseSync }).db
      .prepare('SELECT value FROM kb_index_meta WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null;
    try {
      q1.attach(() => hung);
      await until(() => meta('vec_rebuild_owner') !== null);
      expect(await q1.whenIdle(10_000), logs.join('\n')).toBe(true);
      expect(q1.lastStop).toBe('unusable');
      expect(meta('vec_rebuild_owner')).toBeNull();
      expect(hung.state).toMatchObject({ state: 'failed', reason: expect.stringMatching(/model load did not finish within/) });
    } finally {
      q1.close();
      await hung.close();
    }
  }, 20_000);

  it('after a worker lost mid-batch, the backoff reload resumes embedding with no further KB read or write', async () => {
    const p = await provider();
    const folder = writeTinyModel(path.join(tmp, `lost-mid-batch-model-${n++}`));
    const choice = resolveEmbeddingModel({ path: folder, pooling: 'cls', normalize: true }, () => {});
    let loads = 0;
    // First worker dies on its first document batch; the reload after the backoff works.
    const factory: EmbeddingRuntimeFactory = async () => {
      const dies = ++loads === 1;
      const lost: ((reason: string) => void)[] = [];
      return {
        dims: 4,
        async embed(texts: string[]) {
          if (dies) {
            for (const cb of lost) cb('worker died on the batch');
            throw new EmbedWorkerLostError('worker died on the batch');
          }
          return texts.map(() => Float32Array.from([1, 0, 0, 0]));
        },
        onLost(cb: (reason: string) => void) { lost.push(cb); },
      };
    };
    const e = new Embedder({ choice, runtimeFactory: factory, log: (m) => logs.push(m), retry: { initialMs: 100 } });
    try {
      p.attachEmbedder(() => e);
      await p.capture(entry('Lost mid batch entry', 'embedded after the worker comes back', 'LostMidBatch'));
      await until(() => loads >= 2 && e.state.state === 'ready', 5000);
      // Nothing touches the KB from here: only the onReady kick can drain it.
      await until(() => p.vectorIndexStatus().pending === 0, 5000);
    } finally {
      p.attachEmbedder(null);
      await e.close();
    }
  }, 20_000);

  it('a live foreign claim blocks this handle (it embeds nothing)', async () => {
    const file = path.join(tmp, `live-${n++}.sqlite`);
    const p = await provider(file);
    await p.capture(entry('Live claim entry', 'claim held by a live process', 'LiveClaim'));
    const raw = new DatabaseSync(file);
    try {
      const set = raw.prepare('INSERT INTO kb_index_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      set.run('vec_rebuild_owner', 'live-owner');
      set.run('vec_rebuild_heartbeat', new Date().toISOString());
      set.run('vec_model_id', 'acme/model-e');
      set.run('vec_model_revision', 'r1');
    } finally {
      raw.close();
    }
    const e = new FakeEmbedder('acme/model-e');
    p.attachEmbedder(() => e);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(e.calls).toHaveLength(0);
    expect(p.vectorIndexStatus().pending).toBe(1);
  });
});
