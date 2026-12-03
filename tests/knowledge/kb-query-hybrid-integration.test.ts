import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteProvider, QUERY_EMBED_DEADLINE_MS, capEmbedText, QUERY_EMBED_MAX_CHARS } from '../../src/services/knowledge/sqlite-provider.js';
import { ConceptEmbedder } from '../helpers/concept-embedder.js';

// SqliteProvider.query with an attached embedder, on a real temp kb.sqlite:
// paraphrase recall, the files/symbols hard filter bounding the semantic
// candidates, and the keyword-only fallback when the embedder throws, stalls
// past the query deadline or reports failed.
//
// Falsifiability: dropping the `conditions` check on the semantic ids in
// hybridRows makes the filter test fail (the semantically close entry citing
// other files is then returned); dropping the try/catch or the deadline race
// makes the throw / stall tests reject or hang.

const ALL_TIERS = ['CONFIRMED', 'INFERRED', 'UNVERIFIED'] as const;
const PARAPHRASE = 'port journal reconcile arrivals departures';
let tmp: string;
let n = 0;
let p: SqliteProvider;
let emb: ConceptEmbedder;

beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-hybrid-int-')); });
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  p = new SqliteProvider(path.join(tmp, `kb-${n++}.sqlite`));
  await p.init();
  emb = new ConceptEmbedder();
});
afterEach(() => { vi.useRealTimers(); p.close(); vi.restoreAllMocks(); });

async function put(title: string, summary: string, source = 'src/a.ts', symbols: string[] = []): Promise<string> {
  const e = await p.capture({
    type: 'learning', title, summary, content: summary, source_files: [source], symbols, tags: [],
    content_hash: '', content_hash_type: 'sha256', flagged_for_review: false, author: 'hybrid-test',
    source: 'doer', confidence: 'INFERRED',
  });
  return (e as { id: string }).id;
}
const q = async (o: Record<string, unknown>) =>
  (await p.query({ confidence: [...ALL_TIERS], limit: 10, l1_only: true, ...o })).results.map(e => e.id);

async function seed(): Promise<{ target: string; other: string }> {
  const target = await put('Harbor ledger settlement order', 'harbor ledger settles inbound before outbound', 'src/ledger.ts', ['LedgerBook.settle']);
  const other = await put('Gearbox sprocket lubrication', 'gearbox sprockets need grease every thousand turns', 'src/gear.ts');
  await put('Kiln glaze firing curve', 'kiln glaze ramps slowly through quartz inversion', 'src/kiln.ts');
  return { target, other };
}

describe('paraphrase recall', () => {
  it('a query sharing no keyword with the target finds it in the top 5 with an embedder, not at all without', async () => {
    const { target } = await seed();
    expect(await q({ query: PARAPHRASE })).toEqual([]);
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const got = await q({ query: PARAPHRASE });
    expect(got.slice(0, 5)).toContain(target);
    p.attachEmbedder(null);
    expect(await q({ query: PARAPHRASE })).toEqual([]);
  });

  it('only a ready embedder takes part: a loading one leaves the keyword answer', async () => {
    const { target } = await seed();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const loading = Object.create(emb, { state: { get: () => ({ state: 'loading' }) } });
    p.attachEmbedder(() => loading);
    expect(await q({ query: PARAPHRASE })).toEqual([]);
    expect(await q({ query: 'harbor ledger' })).toContain(target);
  });
});

describe('filters bound the semantic candidates', () => {
  it('files and symbols hard filters exclude a semantically close entry citing other files', async () => {
    const { target } = await seed();
    const close = await put('Harbor ledger settlement gotcha', 'harbor ledger inbound outbound mixups', 'src/elsewhere.ts', ['Other.thing']);
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const unfiltered = await q({ query: PARAPHRASE });
    expect(unfiltered).toEqual(expect.arrayContaining([target, close]));

    const byFile = await q({ query: PARAPHRASE, cited: { files: ['src/ledger.ts'] } });
    expect(byFile).toContain(target);
    expect(byFile).not.toContain(close);
    const bySymbol = await q({ query: PARAPHRASE, cited: { symbols: ['LedgerBook.settle'] } });
    expect(bySymbol).toContain(target);
    expect(bySymbol).not.toContain(close);
  });

  it('a semantic-only hit that fails the type or tag filter is never returned', async () => {
    const { target } = await seed();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    expect(await q({ query: PARAPHRASE, type: 'runbook' })).toEqual([]);
    expect(await q({ query: PARAPHRASE, tag: 'nope' })).toEqual([]);
    expect(await q({ query: PARAPHRASE })).toContain(target);
  });
});

describe('embedder failure answers keyword-only', () => {
  const keywordOnly = async () => {
    p.attachEmbedder(null);
    const base = await q({ query: 'harbor ledger gearbox' });
    p.attachEmbedder(() => emb);
    return base;
  };

  it('an embedder that throws on the query: same ids and order, no error', async () => {
    await seed();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const base = await keywordOnly();
    expect(base.length).toBeGreaterThan(0);
    emb.queryMode = 'throw';
    await expect(q({ query: 'harbor ledger gearbox' })).resolves.toEqual(base);
    expect(await q({ query: PARAPHRASE })).toEqual([]);
  });

  it('an embedder that stalls past the query deadline: keyword result after the deadline, no error', async () => {
    await seed();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const base = await keywordOnly();
    emb.queryMode = 'stall';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = q({ query: 'harbor ledger gearbox' });
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(QUERY_EMBED_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual(base);
  });

  it('an embedder that reports failed: keyword result unchanged', async () => {
    await seed();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const base = await keywordOnly();
    emb.fail('model load failed');
    await expect(q({ query: 'harbor ledger gearbox' })).resolves.toEqual(base);
  });
});

describe('query text cap', () => {
  it('sends at most QUERY_EMBED_MAX_CHARS of a long query to the embedder, cut at a word boundary', async () => {
    await seed();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    emb.queries = [];
    const long = Array.from({ length: 80 }, (_, i) => `harbor${i}`).join(' ');
    await q({ query: long });
    expect(emb.queries).toHaveLength(1);
    expect(emb.queries[0].length).toBeLessThanOrEqual(QUERY_EMBED_MAX_CHARS);
    expect(long.startsWith(emb.queries[0])).toBe(true);
    expect(capEmbedText('short query', QUERY_EMBED_MAX_CHARS)).toBe('short query');
  });
});
