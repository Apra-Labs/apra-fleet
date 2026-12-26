import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHttpTransport, type HttpTransportHandle } from '../../src/services/http-transport.js';
import { registerAllTools } from '../../src/services/tool-registry.js';
import { getKbProviders, resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { slugify } from '../../src/services/knowledge/project-slug.js';
import { runWithSessionMember } from '../../src/services/tool-scope.js';
import { toSessionRoots } from '../../src/services/session-roots.js';
import { encryptPassword } from '../../src/utils/crypto.js';
import { FLEET_DIR } from '../../src/paths.js';
import { getActiveLogFile } from '../../src/utils/log-helpers.js';
import { KB_CONFIG_PATH } from '../../src/services/knowledge/kb-config.js';
import { releaseFileDataDir } from '../helpers/file-kb-data-dir.js';
import { backupAndResetRegistry, restoreRegistry, memberSecretRequestInit } from '../test-helpers.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// A call that passed repo_folder reads the folder's origin ONCE, and that one
// value chooses the KB store, the X-Repository header, the Repository reply
// line and the kb call log; a failed read never picks (or caches) a store
// named after the folder (src/services/knowledge/call-origin.ts).
//
// Real git repositories, the real SQLite store, the real MCP HTTP transport
// with a real MCP SDK client answering roots/list. The one stand-in is a local
// HTTP listener playing the remote KB server for the http-provider case: it
// records the headers fleet sends. No vi.mock, no vi.spyOn.
//
// How the origin read is made to fail with real git state: an invalid boolean
// in the origin's own config section (remote.origin.skipDefaultUpdate =
// notabool). `git remote get-url origin` parses that section and exits 128
// ("bad boolean config value"), while `git rev-parse` -- which the folder
// selection uses -- never reads it and still succeeds. So the folder is
// accepted and only the origin read fails, at store-choice time.
//
// How git spawns are counted: GIT_TRACE=<file> makes every real git run append
// one "trace: built-in: git <args>" line to that file. A wrapper script first on
// PATH cannot be used on Windows (gitExecutable() resolves only a .exe/.com from
// PATH, and a shell-less spawn cannot run a script), so the trace is git's own,
// on every OS.

const fileDataDir = await vi.hoisted(async () =>
  (await import('../helpers/file-kb-data-dir.js')).claimFileDataDir('kb-repo-folder-origin-once'));
afterAll(() => releaseFileDataDir(fileDataDir), GIT_HEAVY_TIMEOUT_MS);

const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const TMP_PREFIX = 'kb-repo-folder-origin-once-';
const FAKE_TOKEN = 'NOT_A_REAL_KEY';
const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false'];
// The config line that makes only `git remote get-url origin` fail (see header).
const BREAK_ORIGIN_KEY = 'remote.origin.skipDefaultUpdate';

const originOf = (name: string) => `https://example.test/${name}-${RUN}.git`;

let scratch: string;
let parent: string;
let tmpBaseline: string[];
let handle: HttpTransportHandle;
const clients: Client[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tmpEntries(): string[] {
  return fs.readdirSync(os.tmpdir()).filter(n => n.startsWith(TMP_PREFIX));
}

function knowledgeDirs(): string[] {
  const dir = path.join(FLEET_DIR, 'knowledge');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => fs.statSync(path.join(dir, n)).isDirectory()).sort() : [];
}

/** A repository on branch main with an origin and a committed README.md; returns its real path. */
function gitRepo(dir: string, origin: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(dir, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(dir, 'README.md'), `${path.basename(dir)}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return fs.realpathSync.native(dir);
}

function breakOrigin(repo: string): void {
  git(repo, 'config', BREAK_ORIGIN_KEY, 'notabool');
}

function repairOrigin(repo: string): void {
  git(repo, 'config', '--unset', BREAK_ORIGIN_KEY);
}

async function connectWithRoots(roots: string[]): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
  const client = new Client({ name: 'kb-repo-folder-origin-once', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: roots.map(d => ({ uri: pathToFileURL(d).href, name: path.basename(d) })),
  }));
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

interface CallItems { isError: boolean; first: string; repositoryLines: string[] }

async function callItems(client: Client, name: string, args: Record<string, unknown>): Promise<CallItems> {
  const result = await client.callTool({ name, arguments: args });
  const texts = ((result.content as Array<{ text?: string }>) ?? []).map(c => c.text ?? '');
  // The result is the first text item; the Repository line is a separate item.
  return { isError: result.isError === true, first: texts[0] ?? '', repositoryLines: texts.filter(t => t.startsWith('Repository:')) };
}

function captureArgs(title: string): Record<string, unknown> {
  return {
    type: 'knowledge',
    title,
    summary: `${title} -- a fact recorded by the origin-once test.`,
    content: `${title}. Captured over the real MCP HTTP transport.`,
    source_files: ['README.md'],
  };
}

/** Run fn inside a FULL session tool call that opened `roots` and asked for `repoFolder`. */
function asRepoFolderCall<T>(roots: string[], repoFolder: string, fn: () => T): T {
  const sessionRoots = toSessionRoots(roots.map(r => ({ uri: pathToFileURL(r).href })));
  return runWithSessionMember(undefined, fn, { roots: sessionRoots, repoFolder, repoFolderSupported: true });
}

/** The kb_call log line msgs that contain `marker`. */
function kbCallLogLines(marker: string): string[] {
  const logFile = getActiveLogFile();
  expect(logFile, 'the server has no open log file').not.toBeNull();
  return fs.readFileSync(logFile as string, 'utf-8').split('\n')
    .filter(l => l.includes('"tag":"kb_call"') && l.includes(marker))
    .map(l => (JSON.parse(l) as { msg: string }).msg);
}

beforeAll(async () => {
  tmpBaseline = tmpEntries();
  backupAndResetRegistry();
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX)));
  parent = path.join(scratch, 'parent');
  fs.mkdirSync(parent);
  handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  for (const c of clients.splice(0)) { try { await c.close(); } catch { /* already closed */ } }
  try { await handle?.close(); } catch { /* already closed */ }
  resetKbProviders();
  restoreRegistry();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  expect(tmpEntries()).toEqual(tmpBaseline);
}, GIT_HEAVY_TIMEOUT_MS);

describe('a failed origin read never picks a store named after the folder', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let broken = '';
  let expectedSlug = '';

  beforeAll(() => {
    broken = gitRepo(path.join(parent, 'broken'), originOf('broken'));
    expectedSlug = slugify(originOf('broken'));
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    try { repairOrigin(broken); } catch { /* already repaired */ }
  }, GIT_HEAVY_TIMEOUT_MS);

  it('store choice: the repo_folder call fails naming the folder, creates no folder-named store, and a later call without repo_folder keeps its store', async () => {
    resetKbProviders();
    const before = await getKbProviders(broken);
    expect(before.projectSlug).toBe(expectedSlug);
    const dirsBefore = knowledgeDirs();
    expect(dirsBefore).toContain(expectedSlug);

    breakOrigin(broken);
    expect(() => git(broken, 'remote', 'get-url', 'origin')).toThrow();
    expect(git(broken, 'rev-parse', '--show-toplevel')).not.toBe('');

    await expect(asRepoFolderCall([parent], 'broken', () => getKbProviders(broken)))
      .rejects.toThrow(/origin remote of the requested repository folder .* could not be read/);
    await expect(asRepoFolderCall([parent], 'broken', () => getKbProviders(broken)))
      .rejects.toThrow(broken);
    expect(knowledgeDirs()).toEqual(dirsBefore);
    expect(knowledgeDirs()).not.toContain('broken');

    const after = await getKbProviders(broken);
    expect(after.projectSlug).toBe(expectedSlug);
  });

  it('over MCP: kb_capture with repo_folder fails naming the folder and the unreadable origin, and no store appears', async () => {
    const client = await connectWithRoots([parent]);
    const dirsBefore = knowledgeDirs();
    breakOrigin(broken);
    const out = await callItems(client, 'kb_capture', { ...captureArgs(`Broken origin capture ${RUN}`), repo_folder: 'broken' });
    expect(out.isError).toBe(true);
    expect(out.first).toContain(broken);
    expect(out.first).toContain('could not be read');
    expect(out.first).not.toContain('has no origin remote');
    expect(knowledgeDirs()).toEqual(dirsBefore);
    expect(knowledgeDirs()).not.toContain('broken');

    repairOrigin(broken);
    const opened = await connectWithRoots([broken]);
    const title = `After repair ${RUN}`;
    const captured = await callItems(opened, 'kb_capture', captureArgs(title));
    expect(captured.isError, captured.first).toBe(false);
    const hits = await callItems(client, 'kb_query', { query: title, confidence: ['CONFIRMED', 'INFERRED', 'UNVERIFIED'], repo_folder: 'broken' });
    expect(hits.isError, hits.first).toBe(false);
    expect((JSON.parse(hits.first).l1_results as Array<{ id: string }>).map(e => e.id)).toContain(JSON.parse(captured.first).id);
  });
});

describe('calls without repo_folder behave as before', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let plain = '';

  beforeAll(() => {
    plain = gitRepo(path.join(parent, 'no-folder-arg'), originOf('no-folder-arg'));
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    git(plain, 'remote', 'set-url', 'origin', originOf('no-folder-arg'));
  }, GIT_HEAVY_TIMEOUT_MS);

  it('a session opened in the repository captures and queries with no Repository item', async () => {
    const client = await connectWithRoots([plain]);
    const title = `No repo_folder entry ${RUN}`;
    const captured = await callItems(client, 'kb_capture', captureArgs(title));
    expect(captured.isError, captured.first).toBe(false);
    expect(captured.repositoryLines).toEqual([]);
    const hits = await callItems(client, 'kb_query', { query: title, confidence: ['CONFIRMED', 'INFERRED', 'UNVERIFIED'] });
    expect(hits.repositoryLines).toEqual([]);
    expect((JSON.parse(hits.first).l1_results as Array<{ id: string }>).map(e => e.id)).toContain(JSON.parse(captured.first).id);
  });

  it('outside a repo_folder call the slug stays cached across an origin change, as before', async () => {
    resetKbProviders();
    const first = await getKbProviders(plain);
    expect(first.projectSlug).toBe(slugify(originOf('no-folder-arg')));
    git(plain, 'remote', 'set-url', 'origin', originOf('moved'));
    expect((await getKbProviders(plain)).projectSlug).toBe(first.projectSlug);
    // A repo_folder call follows the new origin.
    const followed = await asRepoFolderCall([parent], 'no-folder-arg', () => getKbProviders(plain));
    expect(followed.projectSlug).toBe(slugify(originOf('moved')));
    // ...and leaves the slug of later calls without repo_folder as it was.
    expect((await getKbProviders(plain)).projectSlug).toBe(first.projectSlug);
  });
});

describe('one repo_folder kb call reads the origin at most once', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let counted = '';
  let traceDir = '';
  let savedTrace: string | undefined;

  beforeAll(() => {
    counted = gitRepo(path.join(parent, 'counted'), originOf('counted'));
    traceDir = fs.mkdtempSync(path.join(scratch, 'trace-'));
    savedTrace = process.env.GIT_TRACE;
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    if (savedTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = savedTrace;
  }, GIT_HEAVY_TIMEOUT_MS);

  /** Origin reads git traced while `fn` ran. */
  async function originReadsDuring(fn: () => Promise<unknown>): Promise<string[]> {
    const traceFile = path.join(traceDir, `trace-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
    process.env.GIT_TRACE = traceFile;
    try {
      await fn();
    } finally {
      if (savedTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = savedTrace;
    }
    const lines = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf-8').split(/\r?\n/) : [];
    return lines.filter(l => /trace: built-in: git (remote get-url origin|config (--get )?remote\.origin\.url)/.test(l));
  }

  it('the trace sees a real origin read (the counter works)', async () => {
    const reads = await originReadsDuring(async () => { git(counted, 'remote', 'get-url', 'origin'); });
    expect(reads).toHaveLength(1);
  });

  it('kb_query with repo_folder, fresh provider cache: exactly one origin read', async () => {
    resetKbProviders();
    const client = await connectWithRoots([parent]);
    let out: CallItems | undefined;
    const reads = await originReadsDuring(async () => {
      out = await callItems(client, 'kb_query', { query: `count probe ${RUN}`, repo_folder: 'counted' });
    });
    expect(out?.isError, out?.first).toBe(false);
    expect(out?.repositoryLines).toEqual([`Repository: example.test/counted-${RUN} (${counted})`]);
    // Exactly one: the call must read the CURRENT origin (no read would mean a
    // cached store, which an origin change must move), and no more than once.
    expect(reads, reads.join('\n')).toHaveLength(1);
  });

  it('kb_capture with repo_folder, warm provider cache: exactly one origin read', async () => {
    const client = await connectWithRoots([parent]);
    await callItems(client, 'kb_query', { query: `warm ${RUN}`, repo_folder: 'counted' });
    let out: CallItems | undefined;
    const reads = await originReadsDuring(async () => {
      out = await callItems(client, 'kb_capture', { ...captureArgs(`Counted capture ${RUN}`), repo_folder: 'counted' });
    });
    expect(out?.isError, out?.first).toBe(false);
    // Exactly one: the call must read the CURRENT origin (no read would mean a
    // cached store, which an origin change must move), and no more than once.
    expect(reads, reads.join('\n')).toHaveLength(1);
  });
});

// ---- the http provider: a recording listener plays the remote KB server ----

interface RecordedRequest { path: string; query: string; headers: http.IncomingHttpHeaders }

describe('X-Repository matches the Repository line right after an origin change', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const recorded: RecordedRequest[] = [];
  let listener: http.Server;
  let renamed = '';

  beforeAll(async () => {
    // Two origins that give the same store name: '_' is dropped by the slug.
    renamed = gitRepo(path.join(parent, 'renamed'), `https://example.test/${RUN}/my_repo.git`);
    listener = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://listener');
        recorded.push({ path: url.pathname, query: url.search, headers: req.headers });
        const ok = req.method === 'GET' && url.pathname === '/api/kb/query';
        res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ok ? { results: [], total: 0, l1_only: false } : { error: 'Not found', code: 'NOT_FOUND' }));
      });
    });
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const listenerUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    fs.mkdirSync(path.dirname(KB_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(KB_CONFIG_PATH, JSON.stringify({ provider: 'http', url: listenerUrl, token_encrypted: encryptPassword(FAKE_TOKEN) }, null, 2));
    resetKbProviders();
  }, GIT_HEAVY_TIMEOUT_MS);

  afterAll(async () => {
    fs.rmSync(KB_CONFIG_PATH, { force: true });
    resetKbProviders();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }, GIT_HEAVY_TIMEOUT_MS);

  beforeEach(() => { recorded.length = 0; }, GIT_HEAVY_TIMEOUT_MS);

  const sentRepository = (query: string) => recorded
    .filter(r => r.path === '/api/kb/query' && new URLSearchParams(r.query).get('query') === query)
    .map(r => r.headers['x-repository']);

  it('my_repo -> myrepo: the very next repo_folder call sends the repository its Repository line and call log name', async () => {
    const client = await connectWithRoots([parent]);
    const beforeQuery = `before rename ${RUN}`;
    const before = await callItems(client, 'kb_query', { query: beforeQuery, repo_folder: 'renamed' });
    expect(before.isError, before.first).toBe(false);
    expect(before.repositoryLines).toEqual([`Repository: example.test/${RUN}/my_repo (${renamed})`]);
    expect(sentRepository(beforeQuery)).toEqual([`example.test/${RUN}/my_repo`]);

    git(renamed, 'remote', 'set-url', 'origin', `https://example.test/${RUN}/myrepo.git`);
    const afterQuery = `after rename ${RUN}`;
    const after = await callItems(client, 'kb_query', { query: afterQuery, repo_folder: 'renamed' });
    expect(after.isError, after.first).toBe(false);
    expect(after.repositoryLines).toEqual([`Repository: example.test/${RUN}/myrepo (${renamed})`]);
    expect(sentRepository(afterQuery)).toEqual([`example.test/${RUN}/myrepo`]);
    const logLines = kbCallLogLines(afterQuery);
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).toContain(`repository="example.test/${RUN}/myrepo"`);
  });
});
