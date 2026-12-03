import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addAgent } from '../../src/services/registry.js';
import { runWithSessionMember } from '../../src/services/tool-scope.js';
import { getKbProviders, getProjectSlug, resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { requireSqliteProject } from '../../src/services/knowledge/require-sqlite-project.js';
import { importBibleEntries } from '../../src/services/knowledge/bible-import.js';
import { HttpKbProvider } from '../../src/services/knowledge/http-provider.js';
import { memberBiblePath, resetMemberBibleViews } from '../../src/services/knowledge/member-bible-view.js';
import { kbSetup } from '../../src/tools/kb-setup.js';
import { kbQuery } from '../../src/tools/kb-query.js';
import { kbSessionPrime } from '../../src/tools/kb-session-prime.js';
import { kbContext } from '../../src/tools/kb-context.js';
import { kbList } from '../../src/tools/kb-list.js';
import { kbStats } from '../../src/tools/kb-stats.js';
import { FLEET_DIR } from '../../src/paths.js';
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry } from '../test-helpers.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// MEMBER-session recall under the http project provider. kb_query,
// kb_session_prime and kb_context must reach the KB server for every tier
// (the checkout bible is not fed from the server) and keep member own-scope
// there: INFERRED/UNVERIFIED reads return only the caller's own captures,
// enforced fleet-side on the entries' tags. kb_list and kb_stats
// keep the bible view and a SQLite install keeps the bible view for all of
// them. Real member session (runWithSessionMember), real git checkout with an
// origin remote, real kb_setup, real HttpKbProvider and a real local
// http.Server stand-in that records every request. No mocks of code under test.
//
// Isolation: tests/setup.ts points APRA_FLEET_DATA_DIR at a per-run temp dir
// (KB config and every kb.sqlite land there); the registry is backed up and
// restored; the checkout lives under one mkdtemp scratch root removed in
// afterAll; the origin remote is unique per run so the per-repo DB is fresh.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_ENV_VAR = 'APRA_FLEET_TEST_KB_HTTP_TOKEN';
const TOKEN_FIXTURE_PATH = path.join(__dirname, 'fixtures', 'kb-http-test-token.txt');

function loadTestToken(): string {
  const fromEnv = process.env[TOKEN_ENV_VAR];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  if (fs.existsSync(TOKEN_FIXTURE_PATH)) {
    const fromFile = fs.readFileSync(TOKEN_FIXTURE_PATH, 'utf-8').trim();
    if (fromFile.length > 0) return fromFile;
  }
  throw new Error(`Missing test KB token: set ${TOKEN_ENV_VAR} or provide a non-empty ${TOKEN_FIXTURE_PATH}`);
}

const KB_CONFIG_PATH = path.join(FLEET_DIR, 'knowledge', 'config.json');
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

interface RecordedRequest {
  method: string;
  path: string;
  params: URLSearchParams;
  body: Record<string, unknown> | null;
}

// ---- KB server stand-in -------------------------------------------------

function serverEntry(id: string, confidence: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, type: 'knowledge', confidence,
    title: `Gizmo server fact ${id}`,
    summary: `Gizmo server fact recorded only on the KB server as ${id}.`,
    content: `Gizmo server content for ${id}.`,
    source_files: ['src/gizmo.ts'], symbols: [], tags: [],
    flagged_for_review: false, contradiction_of: null, stale: false,
    ...over,
  };
}

const SERVER_CONFIRMED = [serverEntry('srv-c1', 'CONFIRMED'), serverEntry('srv-c2', 'CONFIRMED')];
// One INFERRED capture of the calling member, one of another member. Built
// lazily: the member id exists only after beforeAll registered it.
const serverInferred = () => [
  serverEntry('srv-i-own', 'INFERRED', { tags: [`member:${memberId}`] }),
  serverEntry('srv-i-other', 'INFERRED', { tags: ['member:another-member'] }),
];
// When set, the stand-in answers queries without the tags field.
let omitTags = false;
const SERVER_PRIME = [serverEntry('srv-p1', 'CONFIRMED'), serverEntry('srv-p2', 'CONFIRMED'), serverEntry('srv-p3', 'CONFIRMED')];
const SERVER_CTX_ID = 'srv-ctx';

let server: http.Server | null = null;
let port = 0;
const requests: RecordedRequest[] = [];

function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string): void {
  const url = new URL(req.url ?? '/', 'http://stand-in');
  const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  requests.push({ method: req.method ?? '', path: url.pathname, params: url.searchParams, body });
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'GET' && (url.pathname === '/api/kb/query' || url.pathname === '/api/kb/list')) {
    const tiers = (url.searchParams.get('confidence') ?? 'CONFIRMED').split(',');
    // Deliberately ignores the tag parameter: the client must re-filter.
    const results = [...SERVER_CONFIRMED, ...serverInferred()]
      .filter(e => tiers.includes(String(e.confidence)))
      .map(e => (omitTags ? { ...e, tags: undefined } : e));
    json(200, { results, total: results.length, l1_only: url.searchParams.get('l1_only') === 'true' });
  } else if (req.method === 'POST' && url.pathname === '/api/kb/prime') {
    const tiers = Array.isArray(body?.confidence) ? (body!.confidence as string[]) : ['CONFIRMED'];
    json(200, {
      session_warm: true, stale_files: [],
      top_entries: [...SERVER_PRIME, ...serverInferred()].filter(e => tiers.includes(String(e.confidence))),
      fresh_summaries: [], recommended_code_calls: [], token_estimate: 42,
    });
  } else if (req.method === 'GET' && url.pathname === '/api/kb/context') {
    const files = (url.searchParams.get('files') ?? '').split(',').filter(Boolean);
    const tiers = (url.searchParams.get('confidence') ?? 'CONFIRMED').split(',');
    // src/other.ts has only another member's INFERRED summary.
    json(200, {
      results: files.map(file => {
        if (file === 'src/gizmo.ts') return { file, status: 'fresh', entry_id: SERVER_CTX_ID, summary: 'Gizmo summary from the server.' };
        if (file === 'src/other.ts' && tiers.includes('INFERRED')) return { file, status: 'fresh', entry_id: 'srv-i-other', summary: 'Another member summary.' };
        // A summary with no entry id: its owner cannot be decided.
        if (file === 'src/noid.ts' && tiers.includes('INFERRED')) return { file, status: 'fresh', summary: 'Summary with no entry id.' };
        return { file, status: 'missing' };
      }),
    });
  } else {
    json(404, { error: 'not found' });
  }
}

function startServer(listenPort: number): Promise<void> {
  server = http.createServer((req, res) => {
    // A server without GET /api/kb/capabilities: the route set from before
    // that route existed. (The capabilities read is tested on its own.)
    if ((req.url ?? '').startsWith('/api/kb/capabilities')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }));
      return;
    }
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    req.on('end', () => handle(req, res, raw));
  });
  return new Promise<void>(resolve => server!.listen(listenPort, '127.0.0.1', resolve));
}

function stopServer(): Promise<void> {
  const current = server;
  server = null;
  if (!current) return Promise.resolve();
  return new Promise<void>(resolve => current.close(() => resolve()));
}

const requestPaths = () => requests.map(r => `${r.method} ${r.path}`);

// ---- member checkout ----------------------------------------------------

function bibleEntry(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, type: 'knowledge',
    title: `Gizmo bible fact ${id}`,
    summary: `Gizmo bible fact recorded in the checkout bible as ${id}.`,
    symbols: [], source_files: ['src/gizmo.ts'],
    confidence: 'CONFIRMED', updated_at: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

const BIBLE = [
  bibleEntry('bible-1'),
  bibleEntry('bible-ctx', { type: 'context-cache' }),
];
const FALLBACK_ENTRY_ID = 'repo-fallback-1';

let scratch: string;
let repo: string;
let memberId: string;
let token: string;

const asMember = <T>(fn: () => Promise<T>): Promise<T> => runWithSessionMember(memberId, fn);
const ids = (rows: Array<{ id: string }>) => rows.map(r => r.id);

function writeBible(entries: unknown[] | null): void {
  const biblePath = memberBiblePath(repo);
  if (entries === null) {
    fs.rmSync(biblePath, { force: true });
  } else {
    fs.writeFileSync(biblePath, JSON.stringify({ version: 2, entries }), 'utf-8');
  }
  resetMemberBibleViews();
}

async function configureHttp(): Promise<void> {
  const result = JSON.parse(await kbSetup({ provider: 'http', remote: `http://127.0.0.1:${port}`, token }, { folder: repo }));
  expect(result.success).toBe(true);
  const providers = await getKbProviders(repo);
  expect(providers.project).toBeInstanceOf(HttpKbProvider);
}

beforeAll(async () => {
  token = loadTestToken();
  backupAndResetRegistry();
  resetMemberBibleViews();
  fs.rmSync(KB_CONFIG_PATH, { force: true });
  resetKbProviders();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-member-read-http-'));
  repo = path.join(scratch, 'checkout');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.fleet'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'gizmo.ts'), 'export const gizmo = 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const other = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', `https://example.test/kb-member-read-http-${RUN}.git`], { cwd: repo });

  const agent = makeTestLocalAgent({ friendlyName: `kb-member-read-http-${RUN}`, workFolder: repo });
  addAgent(agent);
  memberId = agent.id;

  // Seed the per-repo SQLite DB, which is the http provider's local fallback store.
  const providers = await getKbProviders(repo);
  await importBibleEntries(requireSqliteProject(providers.project, 'test'), [
    bibleEntry(FALLBACK_ENTRY_ID, { title: 'Gizmo fallback store fact', summary: 'Gizmo fact held only in the per-repo fallback store.' }),
  ]);

  await startServer(0);
  const address = server!.address();
  if (address === null || typeof address === 'string') throw new Error('kb-member-read-routing-http: stand-in did not bind a TCP port');
  port = address.port;
}, GIT_HEAVY_TIMEOUT_MS);

beforeEach(() => {
  requests.length = 0;
  omitTags = false;
  writeBible(BIBLE);
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(async () => {
  fs.rmSync(KB_CONFIG_PATH, { force: true });
  resetKbProviders();
  resetMemberBibleViews();
  if (!server) await startServer(port);
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  await stopServer();
  fs.rmSync(KB_CONFIG_PATH, { force: true });
  resetKbProviders();
  resetMemberBibleViews();
  restoreRegistry();
  fs.rmSync(scratch, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

describe('MEMBER recall under the http provider reaches the KB server', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('1. kb_query CONFIRMED returns the server entries, with the bible absent and with a different bible present', async () => {
    await configureHttp();
    for (const bible of [null, [bibleEntry('bible-other')]]) {
      writeBible(bible);
      requests.length = 0;
      const out = JSON.parse(await asMember(() => kbQuery({ query: 'gizmo', confidence: ['CONFIRMED'] })));
      expect(requestPaths()).toContain('GET /api/kb/query');
      expect(requests.find(r => r.path === '/api/kb/query')!.params.get('confidence')).toBe('CONFIRMED');
      expect(ids(out.l1_results)).toEqual(['srv-c1', 'srv-c2']);
      expect(ids(out.l1_results)).not.toContain('bible-other');
    }
  });

  it('2. kb_session_prime posts to /api/kb/prime and its top_entries come from the server', async () => {
    await configureHttp();
    const out = JSON.parse(await asMember(() => kbSessionPrime({ hint_modules: ['gizmo'] })));
    expect(requestPaths()).toContain('POST /api/kb/prime');
    expect(ids(out.top_entries)).toEqual(['srv-p1', 'srv-p2', 'srv-p3']);
    expect(out.token_estimate).toBe(42);
  });

  it('3. kb_context (default confidence) merges every CONFIRMED summary with only the member\'s own INFERRED ones', async () => {
    await configureHttp();
    const out = JSON.parse(await asMember(() => kbContext({ files: ['src/gizmo.ts', 'src/other.ts'] })));
    const ctxRequests = requests.filter(r => r.path === '/api/kb/context');
    expect(ctxRequests.map(r => r.params.get('confidence'))).toEqual(['CONFIRMED', 'CONFIRMED,INFERRED']);
    expect(out.fresh.map((r: { entry_id: string }) => r.entry_id)).toEqual([SERVER_CTX_ID]);
    // src/other.ts has only another member's INFERRED summary on the server.
    expect(out.missing).toEqual(['src/other.ts']);
  });

  it('3b. kb_context drops an own-scope summary that carries no entry id', async () => {
    await configureHttp();
    const out = JSON.parse(await asMember(() => kbContext({ files: ['src/noid.ts'] })));
    expect(out.fresh).toEqual([]);
    expect(out.missing).toEqual(['src/noid.ts']);
  });

  it('4. kb_query INFERRED returns only the caller\'s own captures, asking the server for its owner tag', async () => {
    await configureHttp();
    const out = JSON.parse(await asMember(() => kbQuery({ query: 'gizmo', confidence: ['INFERRED'] })));
    const queryRequest = requests.find(r => r.path === '/api/kb/query');
    expect(queryRequest?.params.get('confidence')).toBe('INFERRED');
    expect(queryRequest?.params.get('tag')).toBe(`member:${memberId}`);
    expect(ids(out.l1_results)).toEqual(['srv-i-own']);
  });

  it('4b. kb_session_prime INFERRED keeps only own top_entries and never sends owner_tag', async () => {
    await configureHttp();
    const out = JSON.parse(await asMember(() => kbSessionPrime({ hint_modules: ['gizmo'], confidence: ['INFERRED'] })));
    const prime = requests.find(r => r.path === '/api/kb/prime');
    expect(prime?.body).not.toHaveProperty('owner_tag');
    expect(ids(out.top_entries)).toEqual(['srv-i-own']);
  });

  it('4c. kb_query INFERRED drops entries the server returned without tags (ownership unknown)', async () => {
    await configureHttp();
    omitTags = true;
    const out = JSON.parse(await asMember(() => kbQuery({ query: 'gizmo', confidence: ['INFERRED'] })));
    expect(out.l1_results).toEqual([]);
  });
});

describe('routing that must not change', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('5. SQLite provider: MEMBER CONFIRMED kb_query returns the bible entry and the stand-in records nothing', async () => {
    const out = JSON.parse(await asMember(() => kbQuery({ query: 'gizmo', confidence: ['CONFIRMED'] })));
    expect(ids(out.l1_results).sort()).toEqual(['bible-1', 'bible-ctx']);
    expect(requests).toEqual([]);
  });

  it('6. kb_list and kb_stats under http never read the bible: list is the server list route, stats is unsupported', async () => {
    await configureHttp();
    requests.length = 0;
    const list = JSON.parse(await asMember(() => kbList({})));
    expect(ids(list.results).sort()).toEqual(['srv-c1', 'srv-c2']);
    expect(requests.map(r => `${r.method} ${r.path}`)).toEqual(['GET /api/kb/list']);
    const stats = JSON.parse(await asMember(() => kbStats({})));
    expect(stats.supported).toBe(false);
    expect(stats.totals.by_confidence.CONFIRMED).toBe(0);
    expect(stats.bible).toMatchObject({ computable: false });
  });

  it('8. SQLite provider: a MEMBER read decides the provider from the config and creates no per-repo kb.sqlite', async () => {
    const fresh = path.join(scratch, 'fresh-checkout');
    fs.mkdirSync(path.join(fresh, '.fleet'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: fresh });
    execFileSync('git', ['remote', 'add', 'origin', `https://example.test/kb-member-read-fresh-${RUN}.git`], { cwd: fresh });
    const agent = makeTestLocalAgent({ friendlyName: `kb-member-read-fresh-${RUN}`, workFolder: fresh });
    addAgent(agent);
    const projectDb = path.join(FLEET_DIR, 'knowledge', getProjectSlug(fresh), 'kb.sqlite');

    for (const read of [
      () => kbQuery({ query: 'gizmo', confidence: ['CONFIRMED'] }),
      () => kbSessionPrime({ hint_modules: ['gizmo'] }),
      () => kbContext({ files: ['src/gizmo.ts'], confidence: ['CONFIRMED'] }),
    ]) {
      await runWithSessionMember(agent.id, read);
    }
    expect(fs.existsSync(projectDb)).toBe(false);
    expect(requests).toEqual([]);
  });

  it('7. server stopped: every MEMBER read under http fails with E-KB-HTTP-UNREACHABLE, never answered from the checkout bible or the per-repo DB', async () => {
    await configureHttp();
    await stopServer();
    for (const read of [
      () => kbQuery({ query: 'gizmo', confidence: ['CONFIRMED'] }),
      () => kbSessionPrime({ hint_modules: ['gizmo'] }),
      () => kbContext({ files: ['src/gizmo.ts'], confidence: ['CONFIRMED'] }),
      () => kbList({}),
    ]) {
      const err = await asMember(read).then(() => null, (e: unknown) => e);
      expect((err as { code?: string }).code).toBe('E-KB-HTTP-UNREACHABLE');
    }
    expect(requests).toEqual([]);
  });
});
