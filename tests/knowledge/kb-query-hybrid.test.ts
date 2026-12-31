import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import {
  RRF_K, hybridOrder, ranksFromOrder, ranksFromScores, reciprocalRankFusion, trustPrior,
} from '../../src/services/knowledge/hybrid-rank.js';
import { ConceptEmbedder } from '../helpers/concept-embedder.js';

// Hybrid kb_query: RRF of the keyword and semantic lists plus trust priors,
// through the real kb_query tool handler on a temp SqliteProvider. Only
// session-scope resolution is stubbed.
//
// Falsifiability: removing the semantic list from SqliteProvider.hybridRows
// (or passing disable_lists ['semantic']) makes the paraphrase test fail.

const kbState = vi.hoisted(() => ({ p: undefined as unknown, repo: '' }));

vi.mock('../../src/services/tool-scope.js', () => ({
  getSessionMemberId: () => undefined,
  getSessionKbMaintainer: () => false,
  getSessionEngineOrigin: () => false,
}));
vi.mock('../../src/services/knowledge/kb-self.js', () => {
  const providers = () => ({ project: kbState.p, global: kbState.p, projectSlug: 'hybrid' });
  return {
    getSelfKbProviders: async () => providers(),
    getSelfReadKb: async () => ({ providers: providers(), anchor: { folder: kbState.repo }, memberView: false }),
    getMemberSplitRead: async () => null,
    mergeSplitById: (a: unknown[]) => a,
    memberOwnerTag: () => undefined,
    resolveKbAnchor: () => ({ folder: kbState.repo }),
  };
});

import { kbCapture, kbCaptureSchema } from '../../src/tools/kb-capture.js';
import { kbQuery, kbQuerySchema } from '../../src/tools/kb-query.js';

const ALL_TIERS = ['CONFIRMED', 'INFERRED', 'UNVERIFIED'];
let tmp: string;
let repo: string;
let n = 0;
let p: SqliteProvider;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-query-hybrid-'));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  for (const f of ['a.ts', 'b.ts', 'c.ts']) fs.writeFileSync(path.join(repo, 'src', f), `export const x = '${f}';\n`);
  kbState.repo = repo;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  p = new SqliteProvider(path.join(tmp, `kb-${n++}.sqlite`), repo);
  await p.init();
  kbState.p = p;
});
afterEach(() => {
  p.close();
  vi.restoreAllMocks();
});

const capture = async (args: Record<string, unknown>) =>
  JSON.parse(await kbCapture(kbCaptureSchema.parse({ type: 'learning', source_files: ['src/c.ts'], content: String(args.summary), ...args }))) as { id: string };
const query = async (args: Record<string, unknown>) =>
  JSON.parse(await kbQuery(kbQuerySchema.parse({ confidence: ALL_TIERS, ...args }))) as Record<string, unknown> & {
    l1_results: { id: string }[];
  };
const ids = (r: { l1_results: { id: string }[] }) => r.l1_results.map(e => e.id);

describe('hybrid-rank (pure)', () => {
  it('fuses by 1/(k+rank) and shares ranks on ties', () => {
    expect(RRF_K).toBe(60);
    const tied = ranksFromScores(new Map([['a', 2], ['b', 2], ['c', 1]]));
    expect([...tied.entries()]).toEqual([['a', 1], ['b', 1], ['c', 3]]);
    const fused = reciprocalRankFusion([
      { name: 'keyword', ranks: ranksFromOrder(['x', 'y']) },
      { name: 'semantic', ranks: ranksFromOrder(['y']) },
    ]);
    expect(fused.get('x')).toBeCloseTo(1 / 61, 12);
    expect(fused.get('y')).toBeCloseTo(1 / 62 + 1 / 61, 12);
    expect(hybridOrder(fused, () => 1)).toEqual(['y', 'x']);
  });

  it('trust priors: CONFIRMED up, stale down, use_count a small capped lift', () => {
    expect(trustPrior({ confidence: 'CONFIRMED' })).toBeGreaterThan(trustPrior({ confidence: 'INFERRED' }));
    expect(trustPrior({ confidence: 'INFERRED', stale: true })).toBeLessThan(trustPrior({ confidence: 'INFERRED' }));
    expect(trustPrior({ use_count: 10 })).toBeGreaterThan(1);
    expect(trustPrior({ use_count: 1e9 })).toBeLessThanOrEqual(1.05 + 1e-9);
    // CONFIRMED at rank 2 beats a non-CONFIRMED rank 1 of the same list.
    const fused = reciprocalRankFusion([{ name: 'keyword', ranks: ranksFromOrder(['inf', 'conf']) }]);
    const conf: Record<string, string> = { inf: 'INFERRED', conf: 'CONFIRMED' };
    expect(hybridOrder(fused, id => trustPrior({ confidence: conf[id] }))).toEqual(['conf', 'inf']);
  });
});

describe('kb_query hybrid ranking', () => {
  it('paraphrase: with a ready embedder a keyword-free query finds the entry; without one it does not', async () => {
    const target = await capture({ title: 'Harbor ledger settlement order', summary: 'harbor ledger settles inbound before outbound' });
    await capture({ title: 'Gearbox lubrication', summary: 'gearbox sprockets need grease' });
    const paraphrase = 'port journal reconcile arrivals departures';
    expect(ids(await query({ query: paraphrase }))).not.toContain(target.id);

    const emb = new ConceptEmbedder();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const r = await query({ query: paraphrase });
    expect(ids(r).slice(0, 5)).toContain(target.id);
    expect(ids(r)[0]).toBe(target.id);
    // Falsifiable: with the semantic list switched off the entry is gone again.
    const off = await p.query({ query: paraphrase, confidence: ALL_TIERS as never, l1_only: true, disable_lists: ['semantic'] });
    expect(off.results.map(e => e.id)).not.toContain(target.id);
  });

  it('fts_terms with a query: the keyword path decides (fts_terms honoured), no semantic list', async () => {
    const target = await capture({ title: 'Harbor ledger settlement order', summary: 'harbor ledger settles inbound before outbound' });
    const gear = await capture({ title: 'Gearbox lubrication', summary: 'gearbox sprockets need grease' });
    const emb = new ConceptEmbedder();
    p.attachEmbedder(() => emb);
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const spy = vi.spyOn(emb, 'embedQuery');
    const both = await p.query({ query: 'port journal reconcile arrivals departures', fts_terms: ['Gearbox'], confidence: ALL_TIERS as never, l1_only: true });
    const termsOnly = await p.query({ fts_terms: ['Gearbox'], confidence: ALL_TIERS as never, l1_only: true });
    expect(both.results.map(e => e.id)).toEqual(termsOnly.results.map(e => e.id));
    expect(both.results.map(e => e.id)).toEqual([gear.id]);
    expect(both.results.map(e => e.id)).not.toContain(target.id);
    expect(spy).not.toHaveBeenCalled();
  });

  it('semantic: vectors alone find an entry (keyword list switched off)', async () => {
    const emb = new ConceptEmbedder();
    p.attachEmbedder(() => emb);
    const target = await capture({ title: 'zebra quokka narwhal', summary: 'ocelot lemur' });
    await capture({ title: 'Different topic', summary: 'nothing in common here' });
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const rows = await p.query({ query: 'zebra quokka narwhal ocelot lemur', confidence: ['INFERRED'], disable_lists: ['keyword'], l1_only: true });
    expect(rows.results[0].id).toBe(target.id);
  });

  it('embedder failed: the read answers with the keyword result, no error', async () => {
    const emb = new ConceptEmbedder();
    p.attachEmbedder(() => emb);
    const target = await capture({ title: 'Retry the flaky upload', summary: 'upload retries with backoff' });
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    emb.fail('model load failed');
    const r = await query({ query: 'flaky upload' });
    expect(ids(r)).toEqual([target.id]);
  });

  it('explicit limit is respected and the response keeps its keys', async () => {
    p.attachEmbedder(() => new ConceptEmbedder());
    for (let i = 0; i < 6; i++) await capture({ title: `Limit probe entry ${i}`, summary: 'limit probe summary' });
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const r = await query({ query: 'limit probe', limit: 3 });
    expect(Object.keys(r).sort()).toEqual(['l1_results', 'l2_expanded']);
    expect(r.l1_results).toHaveLength(3);
  });

  it('the type filter bounds the semantic candidates too', async () => {
    p.attachEmbedder(() => new ConceptEmbedder());
    const runbook = await capture({ type: 'runbook', title: 'Harbor ledger settlement order', summary: 'harbor ledger settles inbound before outbound' });
    const learning = await capture({ type: 'learning', title: 'Harbor ledger settlement gotcha', summary: 'harbor ledger inbound outbound mixups' });
    expect(await p.waitForEmbeddings(5000)).toBe(true);
    const r = await query({ query: 'port journal reconcile arrivals departures', type: 'runbook' });
    expect(ids(r)).toContain(runbook.id);
    expect(ids(r)).not.toContain(learning.id);
  });
});
