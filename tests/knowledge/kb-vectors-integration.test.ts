import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { cosine } from '../../src/services/knowledge/embedding/vector-store.js';
import { BUILTIN_EMBEDDING_PROFILES, DEFAULT_EMBEDDING_PROFILE } from '../../src/services/knowledge/embedding/profiles.js';
import * as kbProvidersModule from '../../src/services/knowledge/kb-providers.js';
import { kbCapture, kbCaptureSchema } from '../../src/tools/kb-capture.js';
import { kbQuery, kbQuerySchema } from '../../src/tools/kb-query.js';
import { FakeEmbedder, until } from '../helpers/fake-embedder.js';

// Integration test for the KB vector index: chunking, float16 storage tagged
// with the model id, model isolation across a switch, non-blocking capture, a
// failed embedder, and opening KBs built by older versions (the v0.4.5
// fixture schema and a v0.4.6-shaped schema: everything this build creates
// except the vector objects) with no model present. Real SqliteProvider on
// temp kb.sqlite files with a deterministic hashed bag-of-words fake embedder
// (no model download); kb_capture and kb_query run as the real tool handlers,
// with only provider resolution stubbed to hand them the temp provider.
//
// Two handles on one file (exactly one rebuild) and an expired rebuild claim
// are covered in kb-embed-queue.test.ts.
//
// Falsifiability: removing the model-id predicate from VectorStore (the
// "v.model_id = ?" filter) makes the model-isolation test fail -- model A's
// rows then score under model B.
//
// Isolation: every file lives under one mkdtemp dir removed in afterAll; the
// test asserts no other entry with its prefix is left in the system temp dir.

const SCHEMA_045 = fs.readFileSync(path.resolve(__dirname, '../fixtures/kb-v045-schema.sql'), 'utf-8');
const ALL_TIERS = ['CONFIRMED', 'INFERRED', 'UNVERIFIED'] as const;
const TMP_PREFIX = 'kb-vectors-int-';

let tmp: string;
let repo: string;
let n = 0;
let p: SqliteProvider;
let tmpEntriesBefore: Set<string>;

beforeAll(() => {
  tmpEntriesBefore = new Set(fs.readdirSync(os.tmpdir()));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  for (const f of ['a.ts', 'b.ts']) fs.writeFileSync(path.join(repo, 'src', f), `export const x = '${f}';\n`);
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  const leaked = fs.readdirSync(os.tmpdir()).filter(e => !tmpEntriesBefore.has(e) && e.startsWith(TMP_PREFIX));
  expect(leaked).toEqual([]);
});

function useProvider(provider: SqliteProvider): void {
  p = provider;
  vi.spyOn(kbProvidersModule, 'getKbProviders').mockResolvedValue({ project: p, global: p, projectSlug: 'vec-int' } as never);
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const provider = new SqliteProvider(path.join(tmp, `kb-${n++}.sqlite`), repo);
  await provider.init();
  useProvider(provider);
});
afterEach(() => {
  p.close();
  vi.restoreAllMocks();
});

const capture = async (args: Record<string, unknown>) =>
  JSON.parse(await kbCapture(kbCaptureSchema.parse({
    type: 'learning', source_files: ['src/a.ts'], content: String(args.summary ?? ''), ...args,
  }))) as { id: string };
const keywordIds = async (q: string) =>
  (JSON.parse(await kbQuery(kbQuerySchema.parse({ query: q, confidence: [...ALL_TIERS] }))) as {
    l1_results: { id: string }[];
  }).l1_results.map(e => e.id);

function rawDb(provider: SqliteProvider): DatabaseSync {
  return (provider as unknown as { db: DatabaseSync }).db;
}

/** Paragraph of distinct words, so each chunk's bag of words differs. */
function paragraph(tag: string, words = 70): string {
  return Array.from({ length: words }, (_, i) => `${tag}w${i}`).join(' ') + '.';
}

describe('KB vectors (integration)', () => {
  it('chunks an entry into title+summary and content chunks, stored float16 and tagged with the model id', async () => {
    const fake = new FakeEmbedder('acme/model-a');
    p.attachEmbedder(() => fake);
    const content = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'].map(t => paragraph(t)).join('\n\n');
    const { id } = await capture({ title: 'Long chunked entry', summary: 'many chunks', content, symbols: ['LongChunked'] });
    const other = await capture({ title: 'Unrelated short entry', summary: 'nothing in common', symbols: ['OtherThing'], source_files: ['src/b.ts'] });
    expect(await p.waitForEmbeddings(5000)).toBe(true);

    const inputs = p.entryVectorInputs(id, fake.tokenLimit)!;
    expect(inputs.filter(i => i.kind === 'title_summary').map(i => i.text)).toEqual(['Long chunked entry\nmany chunks']);
    const chunks = inputs.filter(i => i.kind === 'chunk');
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) expect(c.text.startsWith('Long chunked entry\n')).toBe(true);

    // Stored rows: one per input, float16 (2 bytes per dim), tagged with the model.
    const rows = rawDb(p).prepare(
      'SELECT kind, ordinal, model_id, model_revision, dims, length(vec) AS bytes FROM entry_vectors WHERE entry_id = ? ORDER BY kind, ordinal',
    ).all(id) as { kind: string; ordinal: number; model_id: string; model_revision: string; dims: number; bytes: number }[];
    expect(rows).toHaveLength(inputs.length);
    expect(new Set(rows.map(r => r.kind))).toEqual(new Set(['title_summary', 'chunk']));
    for (const r of rows) {
      expect(r).toMatchObject({ model_id: 'acme/model-a', model_revision: 'r1', dims: 64, bytes: 128 });
    }

    // Best vector wins: a query matching only the third chunk ranks the entry first by that chunk.
    const query = fake.embed(chunks[2].embedText);
    const scores = p.scoreVectors(query);
    expect(scores[0]).toMatchObject({ entry_id: id, kind: 'chunk', ordinal: 2 });
    const stored = p.vectorStore.entryVectors(id).find(v => v.kind === 'chunk' && v.ordinal === 2)!;
    expect(scores[0].score).toBeCloseTo(cosine(query, stored.vector), 6);
    const otherScore = scores.find(s => s.entry_id === other.id);
    expect(otherScore === undefined || otherScore.score < scores[0].score).toBe(true);
  });

  it('kb_capture resolves before a slow embedding finishes; vectors appear afterwards', async () => {
    const fake = new FakeEmbedder('acme/model-a');
    p.attachEmbedder(() => fake);
    await p.waitForEmbeddings();
    const release = fake.hold();
    const pending = capture({ title: 'Held capture entry', summary: 'zephyr gateway drops frames', symbols: ['ZephyrGateway'] });
    let timer: NodeJS.Timeout | undefined;
    const raced = await Promise.race([
      pending.then(() => 'captured'),
      // The embedder is held until release(). The cap stays under
      // QUERY_EMBED_DEADLINE_MS (5 s), so a capture that waited for the
      // embedding under a bound of that size still fails; the rest absorbs a
      // slow runner.
      new Promise<string>(r => { timer = setTimeout(() => r('still waiting'), 4000); }),
    ]);
    clearTimeout(timer);
    expect(raced).toBe('captured');
    const { id } = await pending;
    await until(() => fake.calls.length > 0);
    expect(await keywordIds('zephyr gateway')).toContain(id);
    expect(p.vectorStore.entryVectors(id)).toEqual([]);
    expect(p.vectorIndexStatus().pending).toBe(1);
    release();
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(p.vectorStore.entryVectors(id).length).toBeGreaterThan(0);
    expect(p.vectorIndexStatus().pending).toBe(0);
  });

  it('after switching the model id, old-model vectors are not scored and are dropped after the rebuild', async () => {
    const a = new FakeEmbedder('acme/model-a');
    p.attachEmbedder(() => a);
    const { id } = await capture({ title: 'Isolation entry', summary: 'model isolation matters', symbols: ['ModelIsolation'] });
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const modelA = { modelId: 'acme/model-a', revision: 'r1', dims: 64 };
    expect(p.vectorStore.count(modelA)).toBeGreaterThan(0);
    const text = p.entryVectorInputs(id, a.tokenLimit)![0].embedText;
    expect(p.scoreVectors(a.embed(text))[0].entry_id).toBe(id);

    const b = new FakeEmbedder('acme/model-b');
    const release = b.hold();
    p.attachEmbedder(() => b);
    await until(() => b.calls.length > 0);
    // A's rows are still stored (same revision and dims) and never read under B,
    // not even for a query equal to A's own vector.
    expect(p.vectorStore.count(modelA)).toBeGreaterThan(0);
    expect(p.scoreVectors(b.embed(text))).toEqual([]);
    expect(p.scoreVectors(a.embed(text))).toEqual([]);

    release();
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const underB = p.scoreVectors(b.embed(text));
    expect(underB[0].entry_id).toBe(id);
    expect(underB[0].score).toBeGreaterThan(0.99);
    expect(p.vectorStore.count(modelA)).toBe(0);
  });

  it('a KB embedded under one built-in profile re-embeds under the default profile without mixing vectors', async () => {
    const oldP = BUILTIN_EMBEDDING_PROFILES['bge-small-en-v1.5'];
    const newP = BUILTIN_EMBEDDING_PROFILES[DEFAULT_EMBEDDING_PROFILE];
    expect(newP.modelId).not.toBe(oldP.modelId);
    const oldModel = { modelId: oldP.modelId, revision: oldP.revision, dims: oldP.dims! };
    const newModel = { modelId: newP.modelId, revision: newP.revision, dims: newP.dims! };

    const a = new FakeEmbedder(oldP.modelId, oldP.revision, oldP.dims);
    p.attachEmbedder(() => a);
    const { id } = await capture({ title: 'Profile switch entry', summary: 'embedded under another profile', symbols: ['ProfileSwitch'] });
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(p.vectorStore.count(oldModel)).toBeGreaterThan(0);
    const text = p.entryVectorInputs(id, a.tokenLimit)![0].embedText;

    const b = new FakeEmbedder(newP.modelId, newP.revision, newP.dims);
    p.attachEmbedder(() => b);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(p.scoreVectors(b.embed(text))[0].entry_id).toBe(id);
    expect(p.vectorStore.count(newModel)).toBeGreaterThan(0);
    expect(p.vectorStore.count(oldModel)).toBe(0);
  });

  it('with the embedder failed, kb_capture and keyword kb_query succeed and entries stay queued', async () => {
    const fake = new FakeEmbedder('acme/model-a');
    fake.fail('model download failed: HTTP 503');
    p.attachEmbedder(() => fake);
    const first = await capture({ title: 'Failed embedder entry', summary: 'quokka parser rejects tabs', symbols: ['QuokkaParser'] });
    const second = await capture({ title: 'Second failed entry', summary: 'wombat lexer drops quotes', symbols: ['WombatLexer'], source_files: ['src/b.ts'] });
    expect(first.id).toBeTruthy();
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(await keywordIds('quokka parser')).toContain(first.id);
    expect(await keywordIds('wombat lexer')).toContain(second.id);
    expect(p.vectorStore.entryVectors(first.id)).toEqual([]);
    expect(p.vectorIndexStatus().pending).toBe(2);
    expect(p.scoreVectors(fake.embed('quokka parser'))).toEqual([]);
  });
});

describe('opening a KB from an older version with no model present', () => {
  const VECTOR_TABLES = ['entry_vectors', 'kb_embed_pending', 'kb_vec_gen'];

  function tableNames(db: DatabaseSync): string[] {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name);
  }

  function insertOld(db: DatabaseSync, id: string, title: string, summary: string): void {
    db.prepare(`
      INSERT INTO entries (id, type, title, summary, content, source_files, symbols, tags, author, source,
        confidence, scope, created_at, source_file_hashes)
      VALUES (?, 'knowledge', ?, ?, ?, '[]', '[]', '[]', 'doer', 'doer', 'CONFIRMED', 'project', ?, '{}')
    `).run(id, title, summary, summary, new Date().toISOString());
  }

  async function expectUpgradeServes(file: string): Promise<void> {
    // No embedder attached: no model is present on this host.
    const provider = new SqliteProvider(file, repo);
    await provider.init();
    useProvider(provider);
    expect(await keywordIds('retrying uploads handshake')).toContain('e-retry');
    expect(await keywordIds('dashboard colours')).toContain('e-dash');
    expect(await keywordIds('dashboard colours')).not.toContain('e-retry');
    for (const t of VECTOR_TABLES) expect(tableNames(rawDb(provider))).toContain(t);
    // Rows written before the triggers existed are not queued yet and no model
    // identity is recorded: nothing embeds and nothing waits for a model.
    expect(provider.vectorIndexStatus()).toMatchObject({ pending: 0, model_id: null });
    expect(provider.vectorStore.count()).toBe(0);

    // A second open of the upgraded file is a no-op migration.
    const again = new SqliteProvider(file, repo);
    await again.init();
    try {
      expect((rawDb(again).prepare('SELECT COUNT(*) AS n FROM kb_vec_gen').get() as { n: number }).n).toBe(1);
      expect((rawDb(again).prepare('SELECT COUNT(*) AS n FROM entries').get() as { n: number }).n).toBe(2);
    } finally {
      again.close();
    }

    // Once a model is attached, the identity mismatch (none recorded) starts a
    // rebuild that queues every live entry, and they are embedded in the background.
    const fake = new FakeEmbedder('acme/model-a');
    provider.attachEmbedder(() => fake);
    expect(await provider.waitForEmbeddings(5000)).toBe(true);
    expect(provider.vectorStore.entryVectors('e-retry').length).toBeGreaterThan(0);
    expect(provider.vectorStore.entryVectors('e-dash').length).toBeGreaterThan(0);
  }

  it('a DB built from the v0.4.5 schema fixture', async () => {
    p.close();
    const file = path.join(tmp, `v045-${n++}.sqlite`);
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(SCHEMA_045);
    insertOld(db, 'e-retry', 'Retrying uploads after a failed handshake', 'The client retries failed uploads with backoff.');
    insertOld(db, 'e-dash', 'Dashboard colours', 'Theme palette for the dashboard.');
    for (const t of VECTOR_TABLES) expect(tableNames(db)).not.toContain(t);
    db.close();
    await expectUpgradeServes(file);
  });

  it('a v0.4.6-shaped DB (keyword index present, no vector objects)', async () => {
    p.close();
    const file = path.join(tmp, `v046-${n++}.sqlite`);
    // Build the schema this version creates, then remove exactly what the
    // vector index added: what is left is the v0.4.6 schema (kb_index_meta and
    // the keyword index included).
    const seed = new SqliteProvider(file, repo);
    await seed.init();
    seed.close();
    const db = new DatabaseSync(file);
    for (const trg of ['entries_vec_ai', 'entries_vec_au', 'entries_vec_retire', 'entries_vec_ad',
      'entry_vectors_gen_ai', 'entry_vectors_gen_au', 'entry_vectors_gen_ad']) db.exec(`DROP TRIGGER ${trg}`);
    for (const t of VECTOR_TABLES) db.exec(`DROP TABLE ${t}`);
    expect(tableNames(db)).toContain('kb_index_meta');
    insertOld(db, 'e-retry', 'Retrying uploads after a failed handshake', 'The client retries failed uploads with backoff.');
    insertOld(db, 'e-dash', 'Dashboard colours', 'Theme palette for the dashboard.');
    for (const t of VECTOR_TABLES) expect(tableNames(db)).not.toContain(t);
    db.close();
    await expectUpgradeServes(file);
  });
});
