import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import {
  guardKeywordTop, hybridOrder, keywordGuardFor, ranksFromOrder, reciprocalRankFusion, KEYWORD_GUARD_KEEP, KEYWORD_GUARD_WITHIN,
  type RankedList,
} from '../../src/services/knowledge/hybrid-rank.js';
import { FakeEmbedder } from '../helpers/fake-embedder.js';

// Keyword top-5 guard: every id in the keyword list's top 5 keeps a place in
// the first min(8, limit) of the hybrid order, so it is inside what the caller
// receives.
//
// Falsifiability: the integration cases run against guardKeywordTop through a
// module mock whose switch turns the guard into a pass-through; with the guard
// off the same queries lose keyword top-5 hits (asserted below, so the guard
// tests cannot pass vacuously). The unit case fails if guardKeywordTop returns
// its input (the target stays at position >= 8).

const guardState = vi.hoisted(() => ({ off: false }));
vi.mock('../../src/services/knowledge/hybrid-rank.js', async (orig) => {
  const m = await orig<typeof import('../../src/services/knowledge/hybrid-rank.js')>();
  return { ...m, guardKeywordTop: (...a: Parameters<typeof m.guardKeywordTop>) => (guardState.off ? a[0] : m.guardKeywordTop(...a)) };
});

describe('guardKeywordTop (pure)', () => {
  const others = Array.from({ length: 12 }, (_, i) => `o${i + 1}`);
  const kw = ['k1', 'k2', 'k3', 'k4', 'k5'];

  it('keyword rank 5 behind twelve CONFIRMED semantic hits lands below the top 8 under plain RRF, inside it after the guard', () => {
    const semanticOrder = [...others];
    const lists: RankedList[] = [
      { name: 'keyword', ranks: ranksFromOrder(kw) },
      { name: 'semantic', ranks: ranksFromOrder(semanticOrder) },
    ];
    const order = hybridOrder(reciprocalRankFusion(lists), (id) => (id.startsWith('o') ? 1.15 : 1), kw);
    expect(order.indexOf('k5')).toBeGreaterThanOrEqual(KEYWORD_GUARD_WITHIN); // pushed out without the guard
    const guarded = guardKeywordTop(order, kw);
    const head = guarded.slice(0, KEYWORD_GUARD_WITHIN);
    for (const id of kw) expect(head, id).toContain(id);
    // Same ids overall; rows not moved keep their relative order.
    expect([...guarded].sort()).toEqual([...order].sort());
    const moved = new Set(kw);
    expect(guarded.filter(id => !moved.has(id))).toEqual(order.filter(id => !moved.has(id)));
  });

  it('returns the input order unchanged when every keyword top-5 id is already within the first 8', () => {
    const order = ['a', 'k1', 'b', 'k2', 'k3', 'c', 'k4', 'k5', 'd', 'e'];
    expect(guardKeywordTop(order, kw)).toEqual(order);
  });

  it('moves one outside id to the lowest non-guarded slot in the window and shifts the rest down', () => {
    const order = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'k1'];
    expect(guardKeywordTop(order, ['k1'])).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'k1', 'h', 'i']);
  });

  it('ignores keyword ids absent from the order, and keyword ids ranked below the top 5', () => {
    const order = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'x'];
    expect(guardKeywordTop(order, ['gone'])).toEqual(order);
    expect(guardKeywordTop(order, ['q1', 'q2', 'q3', 'q4', 'q5', 'x'])).toEqual(order);
    expect(KEYWORD_GUARD_KEEP).toBe(5);
  });
});


const ALL_TIERS = ['CONFIRMED', 'INFERRED', 'UNVERIFIED'];
let tmp: string;
let n = 0;
let p: SqliteProvider;

/** Documents whose text says "quokka" embed on axis 0 and everything else on axis 1; the query embeds on axis 0. */
class AxisEmbedder extends FakeEmbedder {
  constructor() { super('acme/guard-model', 'r1', 8); }
  override embed(text: string): Float32Array {
    const v = new Float32Array(this.dims);
    v[/quokka/i.test(text) ? 0 : 1] = 1;
    return v;
  }
  override async embedQuery(): Promise<Float32Array> {
    const v = new Float32Array(this.dims);
    v[0] = 1;
    return v;
  }
}

beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-keyword-guard-')); });
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(async () => {
  guardState.off = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  p = new SqliteProvider(path.join(tmp, `kb-${n++}.sqlite`));
  await p.init();
});
afterEach(() => { p.close(); vi.restoreAllMocks(); });

async function put(title: string, summary: string, confidence: 'INFERRED' | 'CONFIRMED'): Promise<string> {
  const e = await p.capture({
    type: 'learning', title, summary, content: summary, source_files: ['src/a.ts'], symbols: [], tags: [],
    content_hash: '', content_hash_type: 'sha256', flagged_for_review: false, author: 'guard-test',
    source: 'doer', confidence,
  });
  return (e as { id: string }).id;
}

describe('SqliteProvider.query keyword top-5 guard (integration)', () => {
  // Five keyword hits (INFERRED, no semantic match) against 30 CONFIRMED rows
  // that only the semantic list returns: without the guard the CONFIRMED rows
  // outrank every keyword hit and fill the result.
  async function seed(): Promise<string[]> {
    for (let i = 1; i <= 5; i++) await put(`zebra stripes note ${i}`, `zebra note ${i}`, 'INFERRED');
    for (let i = 1; i <= 30; i++) await put(`quokka burrow ${i}`, `quokka burrow ${i}`, 'CONFIRMED');
    const kwTop = (await p.query({ query: 'zebra', confidence: [...ALL_TIERS] as never, limit: 8 })).results.map(e => e.id);
    expect(kwTop).toHaveLength(5);
    p.attachEmbedder(() => new AxisEmbedder());
    expect(await p.waitForEmbeddings(15_000)).toBe(true);
    return kwTop;
  }
  const run = async (limit?: number) =>
    (await p.query({
      query: 'zebra', semantic_floor: 0.5, confidence: [...ALL_TIERS] as never, ...(limit !== undefined ? { limit } : {}),
    })).results.map(e => e.id);

  it('at limit 6 no keyword top-5 hit is displaced', async () => {
    const kwTop = await seed();
    const ids = await run(6);
    expect(ids).toHaveLength(6);
    for (const id of kwTop) expect(ids, id).toContain(id);
  });

  it('at the default limit every keyword top-5 hit is in the result and inside the first 8', async () => {
    const kwTop = await seed();
    const ids = await run();
    expect(ids).toHaveLength(20);
    for (const id of kwTop) expect(ids.slice(0, KEYWORD_GUARD_WITHIN), id).toContain(id);
  });

  it('control: with the guard disabled the same reads lose keyword top-5 hits (the tests above are not vacuous)', async () => {
    const kwTop = await seed();
    guardState.off = true;
    const six = await run(6);
    expect(kwTop.filter(id => !six.includes(id)).length).toBeGreaterThan(0);
    const dflt = await run();
    expect(kwTop.filter(id => !dflt.slice(0, KEYWORD_GUARD_WITHIN).includes(id)).length).toBeGreaterThan(0);
  });

  it('the guard window is clamped to the limit', () => {
    expect(keywordGuardFor(6)).toEqual({ keep: KEYWORD_GUARD_KEEP, within: 6 });
    expect(keywordGuardFor(20)).toEqual({ keep: KEYWORD_GUARD_KEEP, within: KEYWORD_GUARD_WITHIN });
  });
});
