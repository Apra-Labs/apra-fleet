import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { addAgent } from '../../src/services/registry.js';
import { runWithSessionMember } from '../../src/services/tool-scope.js';
import { getKbProviders, resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { HttpKbProvider } from '../../src/services/knowledge/http-provider.js';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { requireSqliteProject } from '../../src/services/knowledge/require-sqlite-project.js';
import { importBibleEntries } from '../../src/services/knowledge/bible-import.js';
import { memberBiblePath, resetMemberBibleViews } from '../../src/services/knowledge/member-bible-view.js';
import { startKbServer } from '../../src/commands/kb-server.js';
import { kbSetup } from '../../src/tools/kb-setup.js';
import { kbCapture } from '../../src/tools/kb-capture.js';
import { kbPromote } from '../../src/tools/kb-promote.js';
import { kbQuery } from '../../src/tools/kb-query.js';
import { kbList } from '../../src/tools/kb-list.js';
import { kbInvalidate } from '../../src/tools/kb-invalidate.js';
import { kbSessionPrime } from '../../src/tools/kb-session-prime.js';
import { kbCapabilities } from '../../src/tools/kb-capabilities.js';
import { createKbWorkClient } from '../../packages/apra-fleet-se/fleet-sprint/kb.mjs';
import { selfMaintainer, currentServerListTools } from '../../packages/apra-fleet-se/test/helpers/kb-maintainer-fakes.mjs';
import { FLEET_DIR } from '../../src/paths.js';
import { encryptPassword } from '../../src/utils/crypto.js';
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry } from '../test-helpers.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// The sprint's KB judgements -- capture, harvest review offer, promote,
// discard, demote -- driven through the real engine client over BOTH project
// providers: the local SQLite KB (the default) and the http provider against
// fleet's own KB server. Both start from the same bible and the same captures,
// so the engine must offer the same entries and record the same outcome.
//
// Real: kb.mjs, the kb_* tool handlers in a member session, kb_setup, the
// member bible view, HttpKbProvider, startKbServer, SqliteProvider. No mocks.
// Isolation as in kb-member-split-parity-http.test.ts.

const KB_CONFIG_PATH = path.join(FLEET_DIR, 'knowledge', 'config.json');
const TOKEN_PATH = path.join(FLEET_DIR, 'knowledge', 'kb-server.token');
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const REASON = 'compared the claim with the code on the sprint branch';
const HARVESTER = 'harv';
const FILES = ['src/gear.ts', 'src/cog.ts', 'src/axle.ts', 'src/drift.ts', 'src/pinion.ts'];

const bibleEntry = (id: string, word: string, file: string): Record<string, unknown> => ({
  id, type: 'knowledge', title: `${word} fact in the bible`, summary: `${word} fact recorded in the checkout bible.`,
  symbols: [word], source_files: [file], confidence: 'CONFIRMED', updated_at: '2026-01-01T00:00:00.000Z',
});
const BIBLE = [
  bibleEntry('bible-true', 'Gear', 'src/gear.ts'),
  bibleEntry('bible-false', 'Cog', 'src/cog.ts'),
  bibleEntry('bible-drift', 'Drift', 'src/drift.ts'),
];

const capture = (word: string, file: string, claim: string) => ({
  type: 'knowledge', title: `${word} claim from the sprint`,
  summary: `${word} claim: ${claim}`, content: `${claim} See ${file} for the ${word} definition and its callers.`,
  source_files: [file], symbols: [word],
});

let scratch: string;
let token: string;
let server: http.Server | undefined;

const HANDLERS: Record<string, (args: any) => Promise<string>> = {
  kb_capture: kbCapture, kb_promote: kbPromote, kb_query: kbQuery, kb_list: kbList, kb_invalidate: kbInvalidate,
  kb_session_prime: kbSessionPrime, kb_capabilities: kbCapabilities,
};

function clearConfig(): void {
  fs.rmSync(KB_CONFIG_PATH, { force: true });
  resetKbProviders();
  resetMemberBibleViews();
}

/** A fresh checkout, member and store for one provider; returns what the sprint flow saw and left behind. */
async function runFlow(kind: 'sqlite' | 'http'): Promise<Record<string, unknown>> {
  clearConfig();
  const repo = path.join(scratch, kind);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.fleet'), { recursive: true });
  for (const f of FILES) fs.writeFileSync(path.join(repo, f), `export const value = '${f}';\n`);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.local', ...args], { cwd: repo });
  git('init', '-q');
  git('remote', 'add', 'origin', `https://example.test/kb-harvest-parity-${kind}-${RUN}.git`);
  fs.writeFileSync(memberBiblePath(repo), JSON.stringify({ version: 2, entries: BIBLE }), 'utf-8');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'seed');

  const agent = makeTestLocalAgent({ friendlyName: `kb-harvest-parity-${kind}-${RUN}`, workFolder: repo });
  addAgent(agent);
  const maintainer = { id: agent.id, name: agent.friendlyName, type: 'local' };

  if (kind === 'http') {
    const db = path.join(scratch, 'server-kb.sqlite');
    const store = new SqliteProvider(db, repo);
    await store.init();
    await importBibleEntries(store, BIBLE, { verbatim: true });
    store.close();
    const cwd = process.cwd();
    process.chdir(repo);
    try { server = await startKbServer(0, false, db); } finally { process.chdir(cwd); }
    const address = server!.address();
    if (address === null || typeof address === 'string') throw new Error('kb-harvest-review-provider-parity: kb-server did not bind a TCP port');
    const setup = JSON.parse(await kbSetup({ provider: 'http', remote: `http://127.0.0.1:${address.port}`, token }, { folder: repo }));
    expect(setup.success).toBe(true);
    expect((await getKbProviders(repo)).project).toBeInstanceOf(HttpKbProvider);
  } else {
    requireSqliteProject((await getKbProviders(repo)).project, 'parity');
  }

  const asMember = <T>(fn: () => Promise<T>): Promise<T> => runWithSessionMember(maintainer.id, fn, { kbMaintainer: true });
  const logs: string[] = [];
  const client = createKbWorkClient({
    memberCall: (_r: unknown, tool: string, args: unknown) => {
      const handler = HANDLERS[tool];
      if (!handler) throw new Error(`no handler wired for ${tool}`);
      // The real transport reports a tool failure as E-TOOL, never the provider's own code.
      return asMember(() => handler(args)).catch((e: Error) => { throw Object.assign(new Error(e.message), { code: 'E-TOOL' }); });
    },
    listTools: currentServerListTools,
    maintainers: selfMaintainer(maintainer, [maintainer.name, 'doer', HARVESTER]),
    gPull: async () => {},
    sprintStartMs: () => Date.parse('2026-01-02T00:00:00.000Z'),
    log: (m: string) => logs.push(m),
  });

  const captured = await client.apply('doer', 'doer', {
    kb_captures: [
      capture('Axle', 'src/axle.ts', 'the axle value is exported as a plain string constant.'),
      capture('Pinion', 'src/pinion.ts', 'the pinion value is exported as a number constant.'),
    ],
  });
  // A second capture on the same symbol that carries a contradiction word is
  // flagged and stored as UNVERIFIED.
  await client.apply('doer', 'doer', {
    kb_captures: [{ ...capture('Axle', 'src/axle.ts', 'the axle value is no longer a string constant.'), title: 'Axle claim that disagrees' }],
  });

  // Load the CONFIRMED set while the checkout still matches it.
  await asMember(() => kbList({ confidence: ['CONFIRMED'] }));
  // A cited file changes, and a session read notices it: the entry goes stale.
  fs.writeFileSync(path.join(repo, 'src/drift.ts'), "export const value = 'changed';\n");
  await asMember(() => kbSessionPrime({ hint_symbols: ['Drift'], confidence: ['CONFIRMED'] }));

  const offer = await client.harvestCandidates(HARVESTER);
  const title = (e: { title: string }) => e.title;
  const idOf = (t: string) => offer.promotions.find((e: { title: string }) => e.title === t)?.id;

  // The two lookups the candidate blocks tell a judge to make (KB_LOOKUP_TEXT).
  const lookup = async (confidence: Array<'CONFIRMED' | 'INFERRED' | 'UNVERIFIED'>) =>
    JSON.parse(await asMember(() => kbQuery({ query: 'Axle claim from the sprint', confidence, limit: 5 })))
      .l1_results.map((e: { title: string; confidence: string }) => `${e.confidence} ${e.title}`).sort();
  const lookups = { unconfirmed: await lookup(['INFERRED', 'UNVERIFIED']), confirmed: await lookup(['CONFIRMED']) };

  const applied = await client.apply('harvester', HARVESTER, {
    kb_promotions: [{ id: idOf('Axle claim from the sprint'), reason: REASON }],
    kb_discards: [{ id: idOf('Pinion claim from the sprint'), reason: REASON }],
    kb_demotions: [{ id: 'bible-false', reason: REASON, evidence_files: ['src/cog.ts'] }],
  });
  // Discards through the tool itself: a second discard of one entry, one the
  // member does not own, an unknown one, and its own CONFIRMED one -- refused
  // without the kb_maintainer grant, retired with it.
  const names = new Map([[idOf('Pinion claim from the sprint'), 'pinion'], [idOf('Axle claim from the sprint'), 'axle']]);
  const discardAs = async (kbMaintainer: boolean) => {
    const r = JSON.parse(await runWithSessionMember(
      maintainer.id, () => kbInvalidate({ ids: [...names.keys(), 'bible-true', 'unknown'] }), { kbMaintainer })) as Record<string, string[]>;
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.map(id => names.get(id) ?? id)]));
  };
  const discards = { member: await discardAs(false), maintainer: await discardAs(true) };
  const left = JSON.parse(await asMember(() => kbList({ confidence: ['CONFIRMED', 'INFERRED', 'UNVERIFIED'] })));

  return {
    captured: captured.captured,
    offeredPromotions: offer.promotions.map(title).sort(),
    offeredDemotions: offer.demotions.map(title).sort(),
    lookups,
    applied: { promoted: applied.promoted, discarded: applied.discarded, refused: applied.refused },
    discards,
    left: left.results.map((e: { title: string; confidence: string }) => `${e.confidence} ${e.title}`).sort(),
    problems: logs.filter(l => /failed|rejected|WARN|refused|not confirm/i.test(l)),
  };
}

beforeAll(() => {
  backupAndResetRegistry();
  clearConfig();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-harvest-parity-'));
  token = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, encryptPassword(token), { mode: 0o600 });
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  clearConfig();
  restoreRegistry();
  fs.rmSync(TOKEN_PATH, { force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

describe('the sprint KB judgements over the SQLite KB and over http', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('offers the same entries, answers the same lookups and records the same outcome', async () => {
    const overSqlite = await runFlow('sqlite');
    const overHttp = await runFlow('http');
    expect(overHttp).toEqual(overSqlite);
    expect(overSqlite).toEqual({
      captured: 2,
      // The flagged capture is UNVERIFIED: no candidate, but the lookup shows it beside the claim it disputes.
      offeredPromotions: ['Axle claim from the sprint', 'Pinion claim from the sprint'],
      // The entry whose cited file changed is stale: hidden from reads, so not offered here either.
      offeredDemotions: ['Cog fact in the bible', 'Gear fact in the bible'],
      lookups: {
        unconfirmed: ['INFERRED Axle claim from the sprint', 'INFERRED Pinion claim from the sprint', 'UNVERIFIED Axle claim that disagrees'],
        confirmed: ['CONFIRMED Cog fact in the bible', 'CONFIRMED Gear fact in the bible'],
      },
      applied: { promoted: 1, discarded: 1, refused: 0 },
      discards: {
        member: { discarded: [], not_found: ['bible-true', 'unknown'], already_discarded: ['pinion'], refused: ['axle'] },
        maintainer: { discarded: ['axle'], not_found: ['bible-true', 'unknown'], already_discarded: ['pinion'] },
      },
      // The demotion is carried by the branch's bible commit, so nothing changes tier here.
      left: ['CONFIRMED Cog fact in the bible', 'CONFIRMED Gear fact in the bible', 'UNVERIFIED Axle claim that disagrees'],
      problems: [],
    });
  });
});
