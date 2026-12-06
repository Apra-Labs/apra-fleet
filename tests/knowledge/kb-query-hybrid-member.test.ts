import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { addAgent } from '../../src/services/registry.js';
import { runWithSessionMember } from '../../src/services/tool-scope.js';
import { resetMemberBibleViews } from '../../src/services/knowledge/member-bible-view.js';
import { getKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { getSelfReadKb } from '../../src/services/knowledge/kb-self.js';
import type { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { ConceptEmbedder } from '../helpers/concept-embedder.js';
import { kbCapture } from '../../src/tools/kb-capture.js';
import { kbQuery, kbQuerySchema } from '../../src/tools/kb-query.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry } from '../test-helpers.js';

// Hybrid kb_query in a real MEMBER session (no kb-self stubs): the CONFIRMED
// read (member checkout bible view) and the member split read (CONFIRMED from
// the bible view + the member's own INFERRED captures) both rank with the
// semantic list when the view's provider has a ready embedder, keep the fixed
// bible-then-own merge order, return only bible CONFIRMED rows plus the
// member's own captures, and keep the member defaults (at most 6 slim rows
// and no L2 without an explicit limit) on the fused result.
//
// Isolation: tests/setup.ts points APRA_FLEET_DATA_DIR at a per-run temp dir;
// the registry is backed up and restored; the checkout lives under one
// scratch root removed in afterAll.

const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const PARAPHRASE = 'port journal reconcile arrivals departures';
const BIBLE_COUNT = 8;
const TIERS = ['CONFIRMED', 'INFERRED'];

let scratch: string;
let repo: string;
let member: string;
let ownId: string;
let emb: ConceptEmbedder;
let repoDb: SqliteProvider;

const as = <T>(fn: () => Promise<T>): Promise<T> => runWithSessionMember(member, fn);
type Out = { l1_results: Array<Record<string, unknown> & { id: string }>; l2_expanded: Array<{ id: string }> };
const memberQuery = async (args: Record<string, unknown>): Promise<Out> =>
  JSON.parse(await as(() => kbQuery(kbQuerySchema.parse(args))));
const ids = (o: Out) => o.l1_results.map(r => r.id);
const bibleIds = Array.from({ length: BIBLE_COUNT }, (_, i) => `hm-${i}`);

function bibleEntry(id: string, title: string, summary: string, file: string): Record<string, unknown> {
  return { id, type: 'knowledge', title, summary, symbols: [], source_files: [file], confidence: 'CONFIRMED', updated_at: '2026-09-01T00:00:00.000Z' };
}

/** Warm the member view, attach the embedder to it and to the per-repo DB, and let both finish embedding. */
async function warm(): Promise<SqliteProvider> {
  resetMemberBibleViews();
  await memberQuery({ query: 'warm the view' });
  const view = (await as(() => getSelfReadKb())).providers.project as SqliteProvider;
  view.attachEmbedder(() => emb);
  expect(await view.waitForEmbeddings(15_000)).toBe(true);
  return view;
}

beforeAll(async () => {
  backupAndResetRegistry();
  resetMemberBibleViews();
  emb = new ConceptEmbedder();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-hybrid-member-'));
  repo = path.join(scratch, 'checkout');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  for (const f of ['m.ts', 'o.ts']) fs.writeFileSync(path.join(repo, 'src', f), `export const v = '${f}';\n`);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', `https://example.test/kb-hybrid-member-${RUN}.git`], { cwd: repo });
  const agent = makeTestLocalAgent({ friendlyName: `kb-hybrid-${RUN}`, workFolder: repo });
  addAgent(agent);
  member = agent.id;

  // The paraphrase target plus eight look-alikes, all CONFIRMED in the bible.
  const entries = [
    bibleEntry('hm-target', 'Harbor ledger settlement order', 'harbor ledger settles inbound before outbound', 'src/m.ts'),
    ...bibleIds.map(id => bibleEntry(id, `Gearbox note ${id}`, 'gearbox sprockets need grease every thousand turns', 'src/m.ts')),
  ];
  fs.mkdirSync(path.join(repo, '.fleet'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.fleet', 'kb-canonical.json'), JSON.stringify({ version: 2, entries }), 'utf-8');

  // The member's own INFERRED capture, also a paraphrase target.
  const own = JSON.parse(await as(() => kbCapture({
    type: 'learning', title: 'Dock journal reconcile routine',
    summary: 'the harbor ledger reconcile routine runs after inbound arrivals',
    content: 'the harbor ledger reconcile routine runs after inbound arrivals',
    source_files: ['src/o.ts'], symbols: [],
  } as Parameters<typeof kbCapture>[0])));
  ownId = own.id;
  repoDb = (await getKbProviders(repo)).project as SqliteProvider;
  repoDb.attachEmbedder(() => emb);
  expect(await repoDb.waitForEmbeddings(15_000)).toBe(true);
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(() => {
  repoDb.attachEmbedder(null);
  resetMemberBibleViews();
  restoreRegistry();
  fs.rmSync(scratch, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

describe('hybrid kb_query in a MEMBER session', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('without an embedder the paraphrase finds nothing (no shared keyword)', async () => {
    resetMemberBibleViews();
    const out = await memberQuery({ query: PARAPHRASE, limit: 10 });
    expect(ids(out)).not.toContain('hm-target');
  });

  it('CONFIRMED read (bible view): the paraphrase returns the bible entry first, only bible rows', async () => {
    await warm();
    const out = await memberQuery({ query: PARAPHRASE, limit: 5 });
    expect(ids(out)[0]).toBe('hm-target');
    for (const id of ids(out)) expect(id.startsWith('hm-')).toBe(true);
  });

  it('member split read: bible CONFIRMED half first, then the member\'s own capture, both found by paraphrase', async () => {
    await warm();
    const out = await memberQuery({ query: PARAPHRASE, confidence: TIERS, limit: 10 });
    const got = ids(out);
    expect(got).toContain('hm-target');
    expect(got).toContain(ownId);
    expect(got.indexOf(ownId)).toBeGreaterThan(got.indexOf('hm-target'));
    // Only bible CONFIRMED rows and the member's own captures.
    for (const id of got) expect(id === ownId || id.startsWith('hm-'), id).toBe(true);
  });

  it('member defaults hold on the fused result: no limit gives at most 6 slim rows and an empty l2_expanded', async () => {
    await warm();
    const out = await memberQuery({ query: 'gearbox sprockets grease', confidence: TIERS });
    expect(out.l1_results.length).toBeGreaterThan(0);
    expect(out.l1_results.length).toBeLessThanOrEqual(6);
    expect(out.l2_expanded).toEqual([]);
    for (const row of out.l1_results) expect(row).not.toHaveProperty('content');
    // An explicit limit restores the per-side limit.
    const full = await memberQuery({ query: 'gearbox sprockets grease', confidence: TIERS, limit: 20 });
    expect(full.l1_results.length).toBeGreaterThan(6);
  });

  it('the files hard filter bounds the semantic candidates of a member read', async () => {
    await warm();
    const out = await memberQuery({ query: PARAPHRASE, files: ['src/o.ts'], confidence: TIERS, limit: 10 });
    expect(ids(out)).toEqual([ownId]);
  });
});
