import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, inject } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHttpTransport, type HttpTransportHandle } from '../../src/services/http-transport.js';
import { registerAllTools } from '../../src/services/tool-registry.js';
import { addAgent } from '../../src/services/registry.js';
import { resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { withoutRepoFolder, REPO_FOLDER_TOOLS } from '../../src/services/knowledge/kb-repo-folder-input.js';
import { encryptPassword } from '../../src/utils/crypto.js';
import { FLEET_DIR } from '../../src/paths.js';
import { codeIndexDir, findOnPath } from '../../src/tools/code-intelligence-reindex.js';
import { getActiveLogFile } from '../../src/utils/log-helpers.js';
import { KB_CONFIG_PATH } from '../../src/services/knowledge/kb-config.js';
import { releaseFileDataDir, fileDataDirViolations } from '../helpers/file-kb-data-dir.js';
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry, memberSecretRequestInit } from '../test-helpers.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// repo_folder on the kb_* tools, end to end over the REAL MCP HTTP transport
// (createHttpTransport + registerAllTools), with a real MCP SDK client that
// answers roots/list with a parent folder holding several real git
// repositories, the real kb_* handlers and the real SQLite store.
//
// The one stand-in is a local HTTP listener playing the remote knowledge
// server for the http-provider rows: it records every request fleet sends
// (path, query, headers, body), as kb-providers-repository-headers.test.ts
// does. No vi.mock, no vi.spyOn.
//
// Fixture (one scratch folder under the OS temp dir, removed in afterAll):
//   scratch/parent/widgets      repo, origin https://example.test/widgets-<run>.git, branch main
//   scratch/parent/gadgets      repo, origin https://example.test/gadgets-<run>.git, branch main
//   scratch/parent/widgets-wt   a real git worktree of widgets on branch wt-branch,
//                               one commit ahead, with a file only it has
//   scratch/outside             repo next to parent, never inside a root
//   scratch/member-work         the registered work folder of a member
//   scratch/server              data dir and cwd of the spawned server (server.json row)
// Every repository commits notes/n<k>.md files so each capture cites its own file.

const fileDataDir = await vi.hoisted(async () =>
  (await import('../helpers/file-kb-data-dir.js')).claimFileDataDir('kb-repo-folder-http'));
afterAll(() => releaseFileDataDir(fileDataDir), GIT_HEAVY_TIMEOUT_MS);

// tests/setup.ts replaces the index build scheduler for every file; the code rows need the real one (automatic builds are switched off by config).
vi.unmock('../../src/tools/code-index-heal.js');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.js');
const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const TMP_PREFIX = 'kb-repo-folder-http-';
const ALL_TIERS = ['CONFIRMED', 'INFERRED', 'UNVERIFIED'];
// Without a length limit this many letters blocked the server for over a minute.
const LONG_REPO_FOLDER = 200_000;
const LONG_REPO_FOLDER_MS = 5000;
const NOTE_COUNT = 40;
const FAKE_TOKEN = 'NOT_A_REAL_KEY';
const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false'];

const originOf = (name: string) => `https://example.test/${name}-${RUN}.git`;

let scratch: string;
let parent: string;
let outside: string;
let memberWork: string;
let tmpBaseline: string[];
let handle: HttpTransportHandle;
let memberId = '';
const clients: Client[] = [];
const repos: Record<'widgets' | 'gadgets' | 'wt', string> = { widgets: '', gadgets: '', wt: '' };
let noteCursor = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tmpEntries(): string[] {
  return fs.readdirSync(os.tmpdir()).filter(n => n.startsWith(TMP_PREFIX));
}

function knowledgeDirs(): string[] {
  const dir = path.join(FLEET_DIR, 'knowledge');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

/** A repository on branch main with an origin and committed README.md and notes/n<k>.md files. */
function gitRepo(dir: string, origin: string): string {
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(dir, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(dir, 'README.md'), `${path.basename(dir)}\n`);
  for (let k = 0; k < NOTE_COUNT; k++) fs.writeFileSync(path.join(dir, 'notes', 'n' + k + '.md'), 'note ' + k + '\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return fs.realpathSync.native(dir);
}

/** A fresh notes file every capture can cite on its own (same path in every fixture repository). */
function nextNote(): string {
  if (noteCursor >= NOTE_COUNT) throw new Error(`fixture has only ${NOTE_COUNT} notes files`);
  return `notes/n${noteCursor++}.md`;
}

const uri = (dir: string) => pathToFileURL(dir).href;

/** An MCP SDK client that declares the roots capability and answers roots/list with `roots`. */
/**
 * The server runs in this process. Git work that blocks it for longer than the
 * keep-alive time leaves idle connections that the server closes as soon as it
 * runs again; a request sent on one of them at that moment is reset. This gives
 * both sides the time to drop them.
 */
const letIdleConnectionsClose = () => new Promise<void>((resolve) => { setTimeout(resolve, 250); });

async function connectWithRoots(roots: string[], member?: string): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
  if (member) url.searchParams.set('member', member);
  const client = new Client({ name: 'kb-repo-folder-http', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: roots.map(d => ({ uri: uri(d), name: path.basename(d) })),
  }));
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

interface CallOutcome { isError: boolean; text: string }

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallOutcome> {
  const result = await client.callTool({ name, arguments: args });
  // The Repository reply line is an extra text item after the result (asserted in its own rows).
  const text = ((result.content as Array<{ text?: string }>) ?? []).map(c => c.text ?? '').filter(t => !t.startsWith('Repository:')).join('\n');
  return { isError: result.isError === true, text };
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const out = await call(client, name, args);
  expect(out.isError, `${name} failed: ${out.text}`).toBe(false);
  return JSON.parse(out.text);
}

function captureArgs(title: string, sourceFile = nextNote()): Record<string, unknown> {
  return {
    type: 'knowledge',
    title,
    summary: `${title} -- a fact recorded by the folder choice HTTP test.`,
    content: `${title}. Captured over the real MCP HTTP transport.`,
    source_files: [sourceFile],
  };
}

async function captureId(client: Client, title: string, repoFolder?: string): Promise<string> {
  const captured = await callJson(client, 'kb_capture', { ...captureArgs(title), ...(repoFolder ? { repo_folder: repoFolder } : {}) });
  expect(typeof captured.id).toBe('string');
  return captured.id as string;
}

async function queryHits(client: Client, query: string, repoFolder?: string): Promise<Array<{ id: string; title: string }>> {
  const hits = await callJson(client, 'kb_query', {
    query, confidence: ALL_TIERS, limit: 50, ...(repoFolder ? { repo_folder: repoFolder } : {}),
  });
  return hits.l1_results as Array<{ id: string; title: string }>;
}

async function queryIds(client: Client, query: string, repoFolder?: string): Promise<string[]> {
  return (await queryHits(client, query, repoFolder)).map(e => e.id);
}

async function queryTitles(client: Client, query: string, repoFolder?: string): Promise<string[]> {
  return (await queryHits(client, query, repoFolder)).map(e => e.title);
}

beforeAll(async () => {
  tmpBaseline = tmpEntries();
  backupAndResetRegistry();
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX)));
  parent = path.join(scratch, 'parent');
  fs.mkdirSync(parent);
  repos.widgets = gitRepo(path.join(parent, 'widgets'), originOf('widgets'));
  repos.gadgets = gitRepo(path.join(parent, 'gadgets'), originOf('gadgets'));
  git(repos.widgets, 'worktree', 'add', '-q', '-b', 'wt-branch', path.join(parent, 'widgets-wt'));
  repos.wt = fs.realpathSync.native(path.join(parent, 'widgets-wt'));
  fs.mkdirSync(path.join(repos.wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repos.wt, 'src', 'wt-only.ts'), 'export const onlyInTheWorktree = 1;\n');
  git(repos.wt, 'add', '-A');
  git(repos.wt, 'commit', '-q', '-m', 'worktree only');
  fs.mkdirSync(path.join(repos.widgets, 'src', 'deep'), { recursive: true });
  outside = gitRepo(path.join(scratch, 'outside'), originOf('outside'));
  memberWork = gitRepo(path.join(scratch, 'member-work'), originOf('member-work'));
  const agent = makeTestLocalAgent({ friendlyName: `repo-folder-member-${RUN}`, workFolder: memberWork });
  addAgent(agent);
  memberId = agent.id;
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

describe('isolation guard', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('this suite reads its own fleet data dir and KB config file, not the run-shared ones', () => {
    expect(fileDataDirViolations({
      label: 'kb-repo-folder-http', claimed: fileDataDir, fleetDir: FLEET_DIR,
      kbConfigPath: KB_CONFIG_PATH, runSharedDir: inject('APRA_FLEET_TEST_DATA_DIR'),
    })).toEqual([]);
  });
});

describe('withoutRepoFolder', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('removes only repo_folder, leaves the original unchanged, and returns the same object when the key is absent', () => {
    const input = { query: 'x', repo_folder: 'widgets', limit: 3 };
    const copy = withoutRepoFolder(input);
    expect(copy).toEqual({ query: 'x', limit: 3 });
    expect(copy).not.toBe(input);
    expect(input).toEqual({ query: 'x', repo_folder: 'widgets', limit: 3 });

    const plain = { query: 'x' };
    expect(withoutRepoFolder(plain)).toBe(plain);
    const undefinedKey = { query: 'x', repo_folder: undefined };
    expect(withoutRepoFolder(undefinedKey)).toEqual({ query: 'x' });
    expect(withoutRepoFolder(undefined)).toBeUndefined();
  });

  it('the supported tools are the six kb tools and the nine code tools', () => {
    expect([...REPO_FOLDER_TOOLS].sort()).toEqual([
      'code_context', 'code_flow', 'code_graph', 'code_impact', 'code_map', 'code_query', 'code_reindex', 'code_status', 'code_tests',
      'kb_capabilities', 'kb_capture', 'kb_context', 'kb_feedback', 'kb_query', 'kb_session_prime',
    ]);
  });
});

describe('repo_folder with the SQLite store', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('parent folder: a capture to widgets is found in widgets and not in gadgets', async () => {
    const client = await connectWithRoots([parent]);
    const title = `Widgets cache key ${RUN}`;
    const id = await captureId(client, title, 'widgets');
    expect(await queryIds(client, title, 'widgets')).toContain(id);
    expect(await queryIds(client, title, 'gadgets')).not.toContain(id);
  });

  it('two repositories in parallel for 10 rounds: each id is found only under its own repository', async () => {
    const client = await connectWithRoots([parent]);
    const rounds: Array<{ widgets: string; gadgets: string; wTitle: string; gTitle: string }> = [];
    for (let round = 0; round < 10; round++) {
      const wTitle = `Parallel widgets round${round} ${RUN}`;
      const gTitle = `Parallel gadgets round${round} ${RUN}`;
      const note = nextNote();
      const [widgets, gadgets] = await Promise.all([
        callJson(client, 'kb_capture', { ...captureArgs(wTitle, note), repo_folder: 'widgets' }),
        callJson(client, 'kb_capture', { ...captureArgs(gTitle, note), repo_folder: 'gadgets' }),
      ]);
      rounds.push({ widgets: widgets.id, gadgets: gadgets.id, wTitle, gTitle });
    }
    for (const r of rounds) {
      const [inWidgets, inGadgets] = await Promise.all([
        queryIds(client, `${r.wTitle} ${r.gTitle}`, 'widgets'),
        queryIds(client, `${r.wTitle} ${r.gTitle}`, 'gadgets'),
      ]);
      expect(inWidgets).toContain(r.widgets);
      expect(inWidgets).not.toContain(r.gadgets);
      expect(inGadgets).toContain(r.gadgets);
      expect(inGadgets).not.toContain(r.widgets);
    }
  });

  it('same KB by both routes: captured with repo_folder widgets, found by a session opened in widgets', async () => {
    const fromParent = await connectWithRoots([parent]);
    const title = `Both routes widgets ${RUN}`;
    const id = await captureId(fromParent, title, 'widgets');
    const inWidgets = await connectWithRoots([repos.widgets]);
    expect(await queryIds(inWidgets, title)).toContain(id);
  });

  it('single repository, no input: capture and query work as before', async () => {
    const client = await connectWithRoots([repos.gadgets]);
    const title = `Single repo gadgets ${RUN}`;
    const id = await captureId(client, title);
    expect(await queryIds(client, title)).toContain(id);
  });

  it('repository subfolder, no input: resolves to the repository', async () => {
    const fromParent = await connectWithRoots([parent]);
    const title = `Subfolder widgets ${RUN}`;
    const id = await captureId(fromParent, title, 'widgets');
    const inSubfolder = await connectWithRoots([path.join(repos.widgets, 'src', 'deep')]);
    expect(await queryIds(inSubfolder, title)).toContain(id);
  });

  it('worktree: a file only widgets-wt has is accepted with repo_folder widgets-wt and refused with widgets', async () => {
    const client = await connectWithRoots([parent]);
    const accepted = await callJson(client, 'kb_capture', {
      ...captureArgs(`Worktree only file ${RUN}`, 'src/wt-only.ts'), repo_folder: 'widgets-wt',
    });
    expect(typeof accepted.id).toBe('string');

    const refused = await call(client, 'kb_capture', {
      ...captureArgs(`Worktree file from widgets ${RUN}`, 'src/wt-only.ts'), repo_folder: 'widgets',
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('source file(s) do not exist');
    expect(refused.text).toContain(repos.widgets);
  });

  it('outside the opened folder: E-REPO-FOLDER-INVALID, and no KB is created for outside', async () => {
    const client = await connectWithRoots([parent]);
    const before = knowledgeDirs();
    for (const folder of ['../outside', outside]) {
      const out = await call(client, 'kb_capture', { ...captureArgs(`Never stored outside ${RUN}`), repo_folder: folder });
      expect(out.isError).toBe(true);
      expect(out.text).toContain('E-REPO-FOLDER-INVALID');
    }
    expect(knowledgeDirs()).toEqual(before);
    expect(knowledgeDirs().some(d => d.includes(`outside-${RUN}`))).toBe(false);
  });

  it('member session: E-REPO-FOLDER-UNSUPPORTED, and the member KB is unchanged', async () => {
    const member = await connectWithRoots([parent], memberId);
    const title = `Member never stores this ${RUN}`;
    for (const tool of ['kb_query', 'kb_capture']) {
      const args = tool === 'kb_query' ? { query: title } : captureArgs(title);
      const out = await call(member, tool, { ...args, repo_folder: 'widgets' });
      expect(out.isError, `${tool}: ${out.text}`).toBe(true);
      expect(out.text).toContain('E-REPO-FOLDER-UNSUPPORTED');
      expect(out.text).toContain("Drop it: a member's KB and code are its work folder's.");
    }
    expect(await queryTitles(member, title)).not.toContain(title);
    const fromParent = await connectWithRoots([parent]);
    expect(await queryTitles(fromParent, title, 'widgets')).not.toContain(title);
  });

  it('parent folder, no repo_folder: kb_query names repo_folder and not git init; kb_stats does not mention it', async () => {
    const client = await connectWithRoots([parent]);
    const query = await call(client, 'kb_query', { query: 'anything' });
    expect(query.isError).toBe(true);
    expect(query.text).toContain('E-SELF-NOT-A-REPO');
    expect(query.text).toContain('repo_folder');
    expect(query.text).not.toContain('git init');
    expect(query.text).not.toContain('git remote add origin');

    const stats = await call(client, 'kb_stats');
    expect(stats.isError).toBe(true);
    expect(stats.text).toContain('E-SELF-NOT-A-REPO');
    expect(stats.text).not.toContain('repo_folder');
    expect(stats.text).toContain('Open the client in a git repository with an origin remote');
  });

  it('kb_promote with repo_folder: E-REPO-FOLDER-UNSUPPORTED', async () => {
    const client = await connectWithRoots([parent]);
    const out = await call(client, 'kb_promote', { id: 'any-id', reason: 'checked', repo_folder: 'widgets' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-REPO-FOLDER-UNSUPPORTED');
    expect(out.text).toContain('Open the client inside that repository and run the tool there.');
  });

  it('repo_path with repo_folder: E-SCOPE-KEY-REMOVED', async () => {
    const client = await connectWithRoots([parent]);
    const out = await call(client, 'kb_query', { query: 'x', repo_path: repos.widgets, repo_folder: 'widgets' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("E-SCOPE-KEY-REMOVED: kb_query no longer accepts 'repo_path'");
  });
});

// ---- the code_* tools with repo_folder ----

const CODE_ARGS: Record<string, Record<string, unknown>> = {
  code_graph: { symbol: 'x' },
  code_impact: { target: 'x', direction: 'upstream' },
  code_query: { query: 'x' },
  code_context: { name: 'x' },
  code_map: {},
  code_flow: {},
  code_tests: { symbol: 'x' },
  code_reindex: {},
  code_status: {},
};

const codeIndexRoot = () => path.join(FLEET_DIR, 'code-index');

function codeIndexFolders(): string[] {
  return fs.existsSync(codeIndexRoot()) ? fs.readdirSync(codeIndexRoot()).sort() : [];
}

describe('repo_folder with the code tools', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const configPath = path.join(os.homedir(), '.apra-fleet', 'data', 'code-intelligence', 'config.json');
  let noOrigin = '';

  beforeAll(async () => {
    // Automatic index builds off: no call below may start an analyze.
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ provider: 'gitnexus', autoReindex: { enabled: false } }));
    noOrigin = path.join(parent, 'plain');
    fs.mkdirSync(noOrigin);
    git(noOrigin, 'init', '-q');
    fs.writeFileSync(path.join(noOrigin, 'README.md'), 'plain\n');
    git(noOrigin, 'add', '-A');
    git(noOrigin, 'commit', '-q', '-m', 'init');
    noOrigin = fs.realpathSync.native(noOrigin);
    await letIdleConnectionsClose();
  }, GIT_HEAVY_TIMEOUT_MS);

  afterAll(() => {
    fs.rmSync(configPath, { force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  it('code_status from the parent folder: three repositories in parallel each answer for their own folder; without repo_folder E-SELF-NOT-A-REPO names repo_folder', async () => {
    const client = await connectWithRoots([parent]);
    const wanted: Array<[string, string]> = [['widgets', repos.widgets], ['gadgets', repos.gadgets], ['widgets-wt', repos.wt]];
    for (let round = 0; round < 5; round++) {
      const answers = await Promise.all(wanted.map(([folder]) => callJson(client, 'code_status', { repo_folder: folder })));
      answers.forEach((answer, i) => expect(answer.repo, `round ${round} ${wanted[i][0]}`).toBe(wanted[i][1]));
    }
    const refused = await call(client, 'code_status');
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('E-SELF-NOT-A-REPO');
    expect(refused.text).toContain('repo_folder');
    // A parallel answer never shows another folder's analyze run.
    const last = await Promise.all(wanted.map(([folder]) => callJson(client, 'code_status', { repo_folder: folder })));
    last.forEach((answer, i) => {
      expect(answer.analyze === null || answer.analyze.repo === wanted[i][1], wanted[i][0]).toBe(true);
    });
  });

  // widgets and widgets-wt share one origin, so they share one status.json / analyze.log.
  async function withWidgetsRecord(fn: () => Promise<void>): Promise<void> {
    const dir = codeIndexDir(repos.widgets);
    expect(codeIndexDir(repos.wt)).toBe(dir);
    fs.mkdirSync(dir, { recursive: true });
    const statusFile = path.join(dir, 'status.json');
    const logFile = path.join(dir, 'analyze.log');
    fs.writeFileSync(statusFile, JSON.stringify({
      repo: repos.widgets, pid: null, started: '2026-01-01T00:00:00.000Z', lockHeld: false, lastLine: 'widgets done',
      lineCount: 1, phase: 'done', result: 'up-to-date', exitCode: 0, finished: '2026-01-01T00:01:00.000Z',
    }));
    fs.writeFileSync(logFile, 'widgets done\n');
    try { await fn(); } finally {
      fs.rmSync(statusFile, { force: true });
      fs.rmSync(logFile, { force: true });
    }
  }

  it('code_status for a linked worktree never shows the main checkout analyze record; the main checkout still does', async () => {
    const client = await connectWithRoots([parent]);
    await withWidgetsRecord(async () => {
      const wt = await callJson(client, 'code_status', { repo_folder: 'widgets-wt' });
      expect(wt.repo).toBe(repos.wt);
      expect(wt.analyze).toBeNull();
      expect(wt.logPath).toBeNull();
      const main = await callJson(client, 'code_status', { repo_folder: 'widgets' });
      expect(main.analyze?.repo).toBe(repos.widgets);
      expect(main.analyze?.lastLine).toBe('widgets done');
      expect(main.logPath).toBe(path.join(codeIndexDir(repos.widgets), 'analyze.log'));
    });
  });

  it('code_reindex already-running for a linked worktree never returns the main checkout analyze record', async () => {
    // A live analyze lock (this process) makes spawnAnalyze answer already-running without starting anything.
    const client = await connectWithRoots([parent]);
    const lockDir = path.join(repos.wt, '.gitnexus');
    const lockFile = path.join(lockDir, 'analyze.lock');
    const hadLockDir = fs.existsSync(lockDir);
    await withWidgetsRecord(async () => {
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }));
      try {
        const wt = await callJson(client, 'code_reindex', { repo_folder: 'widgets-wt' });
        expect(wt.outcome).toBe('already-running');
        expect(wt.status).toBeNull();
        fs.rmSync(lockFile, { force: true });
        fs.mkdirSync(path.join(repos.widgets, '.gitnexus'), { recursive: true });
        fs.writeFileSync(path.join(repos.widgets, '.gitnexus', 'analyze.lock'), JSON.stringify({ pid: process.pid }));
        const main = await callJson(client, 'code_reindex', { repo_folder: 'widgets' });
        expect(main.outcome).toBe('already-running');
        expect(main.status?.repo).toBe(repos.widgets);
      } finally {
        fs.rmSync(lockFile, { force: true });
        if (!hadLockDir) fs.rmSync(lockDir, { recursive: true, force: true });
        fs.rmSync(path.join(repos.widgets, '.gitnexus'), { recursive: true, force: true });
      }
    });
  });

  it('all nine code tools list repo_folder and refuse a folder outside the parent; no index folder is created', async () => {
    const client = await connectWithRoots([parent]);
    const listed = await client.listTools();
    const before = codeIndexFolders();
    for (const [tool, args] of Object.entries(CODE_ARGS)) {
      const schema = listed.tools.find(t => t.name === tool)?.inputSchema as { properties?: Record<string, unknown> } | undefined;
      expect(Object.keys(schema?.properties ?? {}), tool).toContain('repo_folder');
      const out = await call(client, tool, { ...args, repo_folder: outside });
      expect(out.isError, `${tool}: ${out.text}`).toBe(true);
      expect(out.text, tool).toContain('E-REPO-FOLDER-INVALID');
    }
    expect(codeIndexFolders()).toEqual(before);
  });

  it('code_query on gadgets with no index and automatic builds off: E-CODE-INDEX-NOT-READY names gadgets and no code-index folder appears', async () => {
    const client = await connectWithRoots([parent]);
    const before = codeIndexFolders();
    const out = await call(client, 'code_query', { query: 'anything', repo_folder: 'gadgets' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-CODE-INDEX-NOT-READY');
    expect(out.text).toContain(repos.gadgets);
    expect(out.text).toContain('Automatic index builds are off');
    expect(codeIndexFolders()).toEqual(before);
  });

  it('repository without an origin: code_status answers for it and kb_query gives E-SELF-NO-REMOTE', async () => {
    const client = await connectWithRoots([parent]);
    const status = await callJson(client, 'code_status', { repo_folder: 'plain' });
    expect(status.repo).toBe(noOrigin);
    const kb = await call(client, 'kb_query', { query: 'x', repo_folder: 'plain' });
    expect(kb.isError).toBe(true);
    expect(kb.text).toContain('E-SELF-NO-REMOTE');
  });
});

// ---- every row of the repo_folder error-text table ----

/** An MCP SDK client that does not declare the roots capability, so the session has no roots. */
async function connectWithoutRoots(): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
  const client = new Client({ name: 'kb-repo-folder-http-noroots', version: '1.0.0' }, { capabilities: {} });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

describe('the repo_folder error-text table', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let noOriginRoot = '';

  beforeAll(async () => {
    noOriginRoot = path.join(scratch, 'noorigin-root');
    fs.mkdirSync(noOriginRoot);
    git(noOriginRoot, 'init', '-q');
    fs.writeFileSync(path.join(noOriginRoot, 'README.md'), 'noorigin\n');
    git(noOriginRoot, 'add', '-A');
    git(noOriginRoot, 'commit', '-q', '-m', 'init');
    await letIdleConnectionsClose();
  }, GIT_HEAVY_TIMEOUT_MS);

  it('offered roots, none in a git repository, supported tool: names repo_folder, no git init, no git remote add origin', async () => {
    const notARepo = path.join(scratch, 'not-a-repo');
    fs.mkdirSync(notARepo, { recursive: true });
    const client = await connectWithRoots([notARepo]);
    const out = await call(client, 'kb_query', { query: 'x' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-SELF-NOT-A-REPO');
    expect(out.text).toContain('Pass repo_folder naming a repository inside the opened folder, or open the client inside one.');
    expect(out.text).not.toContain('git init');
    expect(out.text).not.toContain('git remote add origin');
  });

  it('offered roots, none with an origin, supported tool: names repo_folder, no git init, no git remote add origin', async () => {
    const client = await connectWithRoots([noOriginRoot]);
    const out = await call(client, 'kb_query', { query: 'x' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-SELF-NO-REMOTE');
    expect(out.text).toContain('Pass repo_folder naming a repository inside the opened folder, or open the client inside one.');
    expect(out.text).toContain('is the repository you mean, kb tools need it to have an origin remote');
    expect(out.text).not.toContain('git init');
    expect(out.text).not.toContain('git remote add origin');
  });

  it('repo_folder naming a folder in no git repository (kb_query): E-SELF-NOT-A-REPO, no git init, no git remote add', async () => {
    const host = path.join(scratch, 'requested-plain-host');
    fs.mkdirSync(path.join(host, 'plain-child'), { recursive: true });
    const client = await connectWithRoots([host]);
    const out = await call(client, 'kb_query', { query: 'x', repo_folder: 'plain-child' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-SELF-NOT-A-REPO');
    expect(out.text).toContain(fs.realpathSync.native(path.join(host, 'plain-child')));
    expect(out.text).not.toContain('git init');
    expect(out.text).not.toContain('git remote add');
  });

  it('repo_folder naming a repository without an origin (kb_query): E-SELF-NO-REMOTE, no git init, no git remote add', async () => {
    const host = path.join(scratch, 'requested-noorigin-host');
    const child = path.join(host, 'noorigin-child');
    fs.mkdirSync(child, { recursive: true });
    git(child, 'init', '-q');
    const client = await connectWithRoots([host]);
    const out = await call(client, 'kb_query', { query: 'x', repo_folder: 'noorigin-child' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-SELF-NO-REMOTE');
    expect(out.text).toContain('Pass the folder of a repository that has an origin remote.');
    expect(out.text).not.toContain('git init');
    expect(out.text).not.toContain('git remote add');
  });

  it('offered roots, none with an origin, other tool (kb_stats): open the client inside a repository that has an origin, no repo_folder', async () => {
    const client = await connectWithRoots([noOriginRoot]);
    const out = await call(client, 'kb_stats');
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-SELF-NO-REMOTE');
    expect(out.text).toContain("Run 'git remote add origin <url>' in '" + fs.realpathSync.native(noOriginRoot) + "', or open the client in a repository that has an origin remote.");
    expect(out.text).not.toContain('repo_folder');
  });

  // kb_list only refuses the input, but its refusal is logged with the value.
  it.each([
    ['kb_query', { query: 'x' }, 'E-REPO-FOLDER-INVALID'],
    ['kb_list', {}, 'E-REPO-FOLDER-UNSUPPORTED'],
  ])('a very long repo_folder is refused at once and never quoted (%s)', async (tool, args, code) => {
    const client = await connectWithRoots([parent]);
    const start = performance.now();
    const out = await call(client, tool, { ...args, repo_folder: 'q'.repeat(LONG_REPO_FOLDER) });
    expect(performance.now() - start).toBeLessThan(LONG_REPO_FOLDER_MS);
    expect(out.isError).toBe(true);
    expect(out.text).toContain(code);
    expect(out.text).not.toContain('qqqq');
    expect(out.text.length).toBeLessThan(1000);
  });

  it('E-REPO-FOLDER-UNSUPPORTED, member session: says to drop it', async () => {
    const member = await connectWithRoots([parent], memberId);
    const out = await call(member, 'kb_query', { query: 'x', repo_folder: 'widgets' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-REPO-FOLDER-UNSUPPORTED');
    expect(out.text).toContain('Drop it');
  });

  it('E-REPO-FOLDER-UNSUPPORTED, no usable roots: says to open the client inside the repository', async () => {
    const client = await connectWithoutRoots();
    const out = await call(client, 'kb_query', { query: 'x', repo_folder: 'widgets' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-REPO-FOLDER-UNSUPPORTED');
    expect(out.text).toContain('Open the client inside the repository');
  });

  it('E-REPO-FOLDER-UNSUPPORTED, other kb tool (kb_promote): says to open the client inside that repository and run the tool there', async () => {
    const client = await connectWithRoots([parent]);
    const out = await call(client, 'kb_promote', { id: 'any-id', reason: 'checked', repo_folder: 'widgets' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-REPO-FOLDER-UNSUPPORTED');
    expect(out.text).toContain('Open the client inside that repository and run the tool there.');
  });

  it('E-SCOPE-KEY-REMOVED for repo_path on a supported kb tool: starts with nothing -- drop it and names repo_folder', async () => {
    const client = await connectWithRoots([parent]);
    const out = await call(client, 'kb_query', { query: 'x', repo_path: repos.widgets });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-SCOPE-KEY-REMOVED');
    expect(out.text).toContain('repo_path: nothing -- drop it');
    expect(out.text).toContain('a session that is not a member session can pass repo_folder on kb_query, kb_context, kb_session_prime, kb_capture, kb_feedback or kb_capabilities');
    expect(out.text).toContain('call from a member session of a member registered on it');
  });

  it('the committed refusal-repo-folder-invalid fixture is what the real tool returns for a folder outside the opened one', async () => {
    const fixturePath = path.join(ROOT, 'memory-contract', 'v1', 'fixtures', 'kb_query', 'refusal-repo-folder-invalid.json');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf-8'));
    const client = await connectWithRoots([parent]);
    const out = await call(client, 'kb_query', fixture.request);
    expect(out.isError).toBe(true);
    // The live folders vary per run; the fixture records them as placeholders.
    const resolved = path.resolve(parent, fixture.request.repo_folder);
    let normalized = out.text.split(resolved).join('<RESOLVED>').split(parent).join('<OPENED_FOLDER>');
    if (process.platform === 'win32') {
      // relativeHint() adds one Git Bash sentence on Windows only; the fixture holds the Linux text.
      const gitBash = " A Git Bash path such as '/d/work/widgets' is not a Windows path; write 'D:\\work\\widgets' or a path relative to the opened folder.";
      expect(normalized).toContain(gitBash);
      normalized = normalized.replace(gitBash, '');
    }
    expect(normalized).toBe(fixture.error.message);
    expect(normalized.startsWith(fixture.expected_error_code)).toBe(true);
  });

  it('tools/list descriptions of a kb tool and a code tool mention repo_folder', async () => {
    const client = await connectWithRoots([parent]);
    const tools = (await client.listTools()).tools;
    for (const name of ['kb_query', 'code_status']) {
      const tool = tools.find(t => t.name === name);
      expect(tool, `${name} listed`).toBeDefined();
      expect(tool!.description).toContain('passes repo_folder');
    }
  });
});

// ---- the Repository reply line and the kb call log ----

interface CallItems { isError: boolean; texts: string[]; structured: unknown }

async function callItems(client: Client, name: string, args: Record<string, unknown>): Promise<CallItems> {
  const result = await client.callTool({ name, arguments: args });
  const texts = ((result.content as Array<{ type: string; text?: string }>) ?? []).map(c => c.text ?? '');
  return { isError: result.isError === true, texts, structured: result.structuredContent };
}

const repositoryItems = (r: CallItems) => r.texts.filter(t => t.startsWith('Repository:'));

describe('the Repository reply line and the kb call log line', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let plain = '';
  let withUserinfo = '';

  beforeAll(async () => {
    plain = path.join(parent, 'reply-plain');
    fs.mkdirSync(plain);
    git(plain, 'init', '-q');
    fs.writeFileSync(path.join(plain, 'README.md'), 'plain\n');
    git(plain, 'add', '-A');
    git(plain, 'commit', '-q', '-m', 'init');
    plain = fs.realpathSync.native(plain);
    withUserinfo = gitRepo(path.join(parent, 'reply-creds'), `https://user:${FAKE_TOKEN}@example.test/creds-${RUN}.git`);
    await letIdleConnectionsClose();
  }, GIT_HEAVY_TIMEOUT_MS);

  it('repo_folder widgets: exactly one extra text item names the repository and the real folder', async () => {
    const client = await connectWithRoots([parent]);
    const out = await callItems(client, 'kb_query', { query: `reply line ${RUN}`, repo_folder: 'widgets' });
    expect(out.isError).toBe(false);
    expect(repositoryItems(out)).toEqual([`Repository: example.test/widgets-${RUN} (${repos.widgets})`]);
  });

  it('no repo_folder: no Repository item, and the other items and structuredContent equal those of the same call with repo_folder', async () => {
    const fromParent = await connectWithRoots([parent]);
    const inWidgets = await connectWithRoots([repos.widgets]);
    const args = { query: `same items ${RUN}` };
    const plainCall = await callItems(inWidgets, 'kb_query', args);
    const folderCall = await callItems(fromParent, 'kb_query', { ...args, repo_folder: 'widgets' });
    expect(repositoryItems(plainCall)).toEqual([]);
    expect(repositoryItems(folderCall)).toHaveLength(1);
    expect(folderCall.texts.filter(t => !t.startsWith('Repository:'))).toEqual(plainCall.texts);
    expect(folderCall.structured).toEqual(plainCall.structured);
  });

  it('a repository without an origin (code_status): the item shows only the folder', async () => {
    const client = await connectWithRoots([parent]);
    const out = await callItems(client, 'code_status', { repo_folder: 'reply-plain' });
    expect(out.isError).toBe(false);
    expect(repositoryItems(out)).toEqual([`Repository: ${plain}`]);
  });

  it('an origin with userinfo: the reply line and the call log line never carry it', async () => {
    const client = await connectWithRoots([parent]);
    const marker = `userinfo-probe-${RUN}`;
    const out = await callItems(client, 'kb_query', { query: marker, repo_folder: 'reply-creds' });
    expect(out.isError).toBe(false);
    expect(repositoryItems(out)).toEqual([`Repository: example.test/creds-${RUN} (${withUserinfo})`]);
    for (const text of out.texts) {
      expect(text).not.toContain(FAKE_TOKEN);
      expect(text).not.toContain('user:');
    }
    const line = kbCallLogLine(marker);
    expect(line).toContain('repository="example.test/creds-');
    expect(line).not.toContain(FAKE_TOKEN);
    expect(line).not.toContain('user:');
  });

  it('the real kb call log line of a kb_query with repo_folder carries repo_folder= and repository=', async () => {
    const client = await connectWithRoots([parent]);
    const marker = `log-probe-${RUN}`;
    await callItems(client, 'kb_query', { query: marker, repo_folder: 'gadgets' });
    const line = kbCallLogLine(marker);
    expect(line).toContain('repo_folder="gadgets"');
    expect(line).toContain(`repository="example.test/gadgets-${RUN}"`);
  });
});

/** The msg of the kb_call line of the call whose query held `marker`, read from the real server log file (logs/fleet-<pid>.log). */
function kbCallLogLine(marker: string): string {
  const logFile = getActiveLogFile();
  expect(logFile, 'the server has no open log file').not.toBeNull();
  const lines = fs.readFileSync(logFile as string, 'utf-8').split('\n').filter(l => l.includes('"tag":"kb_call"') && l.includes(marker));
  expect(lines, `no kb_call log line mentions ${marker}`).toHaveLength(1);
  return (JSON.parse(lines[0]) as { msg: string }).msg;
}

describe('the store follows the folder origin and the call log line cannot be forged', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let rotating = '';

  beforeAll(async () => {
    rotating = gitRepo(path.join(parent, 'rotating'), originOf('rotating'));
    await letIdleConnectionsClose();
  }, GIT_HEAVY_TIMEOUT_MS);

  it('an origin change moves repo_folder calls to the new origin store, and setting it back finds the entry again', async () => {
    const client = await connectWithRoots([parent]);
    const title = `Rotating origin entry ${RUN}`;
    const id = await captureId(client, title, 'rotating');
    expect(await queryIds(client, title, 'rotating')).toContain(id);

    git(rotating, 'remote', 'set-url', 'origin', originOf('rotated'));
    try {
      expect(await queryIds(client, title, 'rotating')).not.toContain(id);
      const out = await callItems(client, 'kb_query', { query: title, repo_folder: 'rotating' });
      expect(repositoryItems(out)).toEqual([`Repository: example.test/rotated-${RUN} (${rotating})`]);
    } finally {
      git(rotating, 'remote', 'set-url', 'origin', originOf('rotating'));
    }
    expect(await queryIds(client, title, 'rotating')).toContain(id);
  });

  it('a repo_folder value with a double quote and repository= cannot forge a repository field', async () => {
    const client = await connectWithRoots([parent]);
    const marker = `forge-probe-${RUN}`;
    const out = await callItems(client, 'kb_query', { query: marker, repo_folder: 'x" repository="evil' });
    expect(out.isError).toBe(true);
    const line = kbCallLogLine(marker);
    expect(line).toContain(`repo_folder="x' repository='evil"`);
    expect(line).not.toContain('repository="');
  });

  it('a kb tool that fails after its folder was resolved still logs repository=', async () => {
    const client = await connectWithRoots([parent]);
    const refused = await call(client, 'kb_capture', {
      ...captureArgs(`Fails after resolution ${RUN}`, 'no/such/file.ts'), repo_folder: 'gadgets',
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('source file(s) do not exist');
    const msgs = fs.readFileSync(getActiveLogFile() as string, 'utf-8').split('\n')
      .filter(l => l.includes('"tag":"kb_call"'))
      .map(l => (JSON.parse(l) as { msg: string }).msg)
      .filter(m => m.startsWith('kb_capture') && m.includes('repo_folder="gadgets"'));
    const line = msgs[msgs.length - 1];
    expect(line).toContain('error=');
    expect(line).toContain(`repository="example.test/gadgets-${RUN}"`);
  });
});

/** Every kb_call line msg that contains `marker` (no count assertion). */
function kbCallLogLines(marker: string): string[] {
  return fs.readFileSync(getActiveLogFile() as string, 'utf-8').split('\n')
    .filter(l => l.includes('"tag":"kb_call"') && l.includes(marker))
    .map(l => (JSON.parse(l) as { msg: string }).msg);
}

describe('refusals raised in the tool wrapper write one kb_call line each', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('kb_stats with repo_folder from a FULL session logs error=E-REPO-FOLDER-UNSUPPORTED', async () => {
    const client = await connectWithRoots([parent]);
    const marker = `stats-refusal-${RUN}`;
    const out = await call(client, 'kb_stats', { repo_folder: marker });
    expect(out.isError).toBe(true);
    const lines = kbCallLogLines(marker);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^kb_stats /);
    expect(lines[0]).toContain('error=E-REPO-FOLDER-UNSUPPORTED');
  });

  it('a member-session kb_query with repo_folder logs error=E-REPO-FOLDER-UNSUPPORTED', async () => {
    const member = await connectWithRoots([parent], memberId);
    const marker = `member-refusal-${RUN}`;
    const out = await call(member, 'kb_query', { query: marker, repo_folder: 'widgets' });
    expect(out.isError).toBe(true);
    const lines = kbCallLogLines(marker);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('session=member');
    expect(lines[0]).toContain('error=E-REPO-FOLDER-UNSUPPORTED');
  });

  it('a removed scope key (repo_path) logs error=E-SCOPE-KEY-REMOVED', async () => {
    const client = await connectWithRoots([parent]);
    const marker = `removed-key-refusal-${RUN}`;
    const out = await call(client, 'kb_query', { query: marker, repo_path: repos.widgets });
    expect(out.isError).toBe(true);
    const lines = kbCallLogLines(marker);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('error=E-SCOPE-KEY-REMOVED');
  });

  it('a successful call and a handler-raised failure still write exactly one line each', async () => {
    const client = await connectWithRoots([parent]);
    const okMarker = `one-line-ok-${RUN}`;
    expect((await call(client, 'kb_query', { query: okMarker, repo_folder: 'widgets' })).isError).toBe(false);
    expect(kbCallLogLines(okMarker)).toHaveLength(1);
    const failMarker = `one-line-fail-${RUN}`;
    expect((await call(client, 'kb_query', { query: failMarker, repo_folder: '../outside' })).isError).toBe(true);
    const failLines = kbCallLogLines(failMarker);
    expect(failLines).toHaveLength(1);
    expect(failLines[0]).toContain('error=E-REPO-FOLDER-INVALID');
  });
});

// A clone URL pasted into repo_folder may carry a user name and password: neither
// reaches an error text or the kb_call line; scheme and host still show.
describe('credentials typed into repo_folder never appear in an error text or the kb call log', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const USER = 'bob';
  const urlWithCredentials = () => `https://${USER}:${FAKE_TOKEN}@example.test/widgets-${RUN}.git`;
  const urlShown = () => `https://example.test/widgets-${RUN}.git`;

  it('a supported kb tool: the error text and the kb_call line hold neither the user name nor the secret, and still show the URL', async () => {
    const client = await connectWithRoots([parent]);
    const marker = `cred-kb-${RUN}`;
    const out = await call(client, 'kb_query', { query: marker, repo_folder: urlWithCredentials() });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-REPO-FOLDER-INVALID');
    expect(out.text).not.toContain(USER);
    expect(out.text).not.toContain(FAKE_TOKEN);
    expect(out.text).toContain(urlShown());
    const lines = kbCallLogLines(marker);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(USER);
    expect(lines[0]).not.toContain(FAKE_TOKEN);
    expect(lines[0]).toContain(`repo_folder="${urlShown()}"`);
  });

  it('a code tool: the error text holds neither the user name nor the secret', async () => {
    const client = await connectWithRoots([parent]);
    const out = await call(client, 'code_status', { repo_folder: urlWithCredentials() });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('E-REPO-FOLDER-INVALID');
    expect(out.text).not.toContain(USER);
    expect(out.text).not.toContain(FAKE_TOKEN);
  });

  it('a plain folder value appears unchanged in the error text and the kb_call line', async () => {
    const client = await connectWithRoots([parent]);
    const marker = `cred-plain-${RUN}`;
    const folder = `no-such-widgets-${RUN}`;
    const out = await call(client, 'kb_query', { query: marker, repo_folder: folder });
    expect(out.isError).toBe(true);
    expect(out.text).toContain(`'${folder}'`);
    const lines = kbCallLogLines(marker);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`repo_folder="${folder}"`);
  });
});

// Every tool in REPO_FOLDER_TOOLS, called from a session opened in the parent folder:
// the wrapper names the repository on success even when the handler resolved nothing itself.
describe('every repo_folder tool answers for the requested repository', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const configPath = path.join(os.homedir(), '.apra-fleet', 'data', 'code-intelligence', 'config.json');
  const REPOSITORY_LINE = () => `Repository: example.test/widgets-${RUN} (${repos.widgets})`;

  beforeAll(async () => {
    // Automatic index builds off: no call below may start an analyze.
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ provider: 'gitnexus', autoReindex: { enabled: false } }));
    await letIdleConnectionsClose();
  }, GIT_HEAVY_TIMEOUT_MS);

  afterAll(() => {
    fs.rmSync(configPath, { force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  const succeedsWithoutIndex = ['kb_query', 'kb_context', 'kb_session_prime', 'kb_capture', 'kb_feedback', 'kb_capabilities', 'code_status'];
  const needsIndex = ['code_graph', 'code_impact', 'code_query', 'code_context', 'code_map', 'code_flow', 'code_tests'];
  // code_reindex answers without an index but would start a real analyze: its own row below.
  const startsAnalyze = ['code_reindex'];

  it('the test has a case for every tool in REPO_FOLDER_TOOLS', () => {
    expect([...succeedsWithoutIndex, ...needsIndex, ...startsAnalyze].sort()).toEqual([...REPO_FOLDER_TOOLS].sort());
  });

  it('the six kb tools and code_status: the JSON item parses and one Repository item names widgets', async () => {
    const client = await connectWithRoots([parent]);
    const entryId = await captureId(client, `Guard entry ${RUN}`, 'widgets');
    const argsOf: Record<string, Record<string, unknown>> = {
      kb_query: { query: `guard ${RUN}` },
      kb_context: { files: ['README.md'] },
      kb_session_prime: {},
      kb_capture: captureArgs(`Guard capture ${RUN}`),
      kb_feedback: { id: entryId, reason: 'checked by the repository line guard' },
      kb_capabilities: {},
      code_status: {},
    };
    for (const tool of succeedsWithoutIndex) {
      const out = await callItems(client, tool, { ...argsOf[tool], repo_folder: 'widgets' });
      expect(out.isError, `${tool}: ${out.texts.join(' | ')}`).toBe(false);
      expect(() => JSON.parse(out.texts[0]), `${tool}: first item is JSON`).not.toThrow();
      expect(repositoryItems(out), tool).toEqual([REPOSITORY_LINE()]);
    }
  });

  it('code_reindex names widgets in its Repository item; npx is made unavailable for the call so no analyze starts', async () => {
    const client = await connectWithRoots([parent]);
    const savedPath = process.env.PATH;
    // npx must be unavailable but git reachable: keep only the PATH folders that
    // hold no npx. No git executable is ever copied (a copied Git for Windows
    // git.exe cannot start). Only when git shares a folder with npx (/usr/bin) is
    // a folder holding a symlink to the real git put first; on win32 there is no
    // such fallback and the row fails loudly instead.
    const realGit = findOnPath('git');
    expect(realGit, 'git must be on PATH').not.toBeNull();
    const withoutNpx = (savedPath ?? '').split(path.delimiter)
      .filter(dir => !['npx', 'npx.cmd', 'npx.exe'].some(n => fs.existsSync(path.join(dir, n))));
    const gitDir = path.dirname(realGit!);
    const gitStaysReachable = withoutNpx.some(dir => path.resolve(dir) === path.resolve(gitDir));
    let gitOnlyDir = '';
    if (!gitStaysReachable) {
      expect(process.platform, `git (${realGit}) shares a folder with npx: no non-copying way to keep it on PATH`).not.toBe('win32');
      gitOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX + 'git-only-'));
      fs.symlinkSync(realGit!, path.join(gitOnlyDir, path.basename(realGit!)));
    }
    process.env.PATH = [...(gitOnlyDir ? [gitOnlyDir] : []), ...withoutNpx].join(path.delimiter);
    try {
      const out = await callItems(client, 'code_reindex', { repo_folder: 'widgets' });
      expect(out.isError, out.texts.join(' | ')).toBe(false);
      const reply = JSON.parse(out.texts[0]);
      expect(reply.outcome).toBe('not-started');
      expect(reply.reason).toBe('npx-not-found');
      expect(repositoryItems(out)).toEqual([REPOSITORY_LINE()]);
    } finally {
      process.env.PATH = savedPath;
      if (gitOnlyDir) fs.rmSync(gitOnlyDir, { recursive: true, force: true });
    }
  });

  it('kb_session_prime returns the entries of the requested repository only', async () => {
    const client = await connectWithRoots([parent]);
    const title = `Primed only in widgets ${RUN}`;
    const symbol = 'primedOnlyInWidgets';
    const id = (await callJson(client, 'kb_capture', { ...captureArgs(title), symbols: [symbol], repo_folder: 'widgets' })).id as string;
    const idsPrimed = async (folder: string) =>
      ((await callJson(client, 'kb_session_prime', { repo_folder: folder, confidence: ALL_TIERS, hint_symbols: [symbol] })).top_entries as Array<{ id: string }>).map(e => e.id);
    expect(await idsPrimed('widgets')).toContain(id);
    expect(await idsPrimed('gadgets')).not.toContain(id);
  });

  it('an origin that gives no store name is refused and creates no store', async () => {
    const odd = gitRepo(path.join(parent, 'odd-origin'), 'https://');
    const client = await connectWithRoots([parent]);
    const before = knowledgeDirs();
    const out = await call(client, 'kb_query', { query: 'x', repo_folder: 'odd-origin' });
    expect(out.isError, out.text).toBe(true);
    expect(out.text).toContain(odd);
    expect(knowledgeDirs()).toEqual(before);
  });

  it('every other code tool answers for the requested repository: its error names that folder', async () => {
    const client = await connectWithRoots([parent]);
    for (const tool of needsIndex) {
      const out = await call(client, tool, { ...CODE_ARGS[tool], repo_folder: 'widgets' });
      expect(out.isError, `${tool}: ${out.text}`).toBe(true);
      expect(out.text, tool).toContain(repos.widgets);
    }
  });
});

describe('a context-cache capture with repo_folder hashes the file inside that repository',{ timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const CACHED = 'src/ctx-only.ts';
  let ctxRepo = '';

  beforeAll(async () => {
    ctxRepo = gitRepo(path.join(parent, 'ctxcache'), originOf('ctxcache'));
    fs.mkdirSync(path.join(ctxRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ctxRepo, CACHED), 'export const cached = 1;\n');
    git(ctxRepo, 'add', '-A');
    git(ctxRepo, 'commit', '-q', '-m', 'ctx-only file');
    await letIdleConnectionsClose();
  }, GIT_HEAVY_TIMEOUT_MS);

  it('fresh after the capture, stale after the file changes and is committed', async () => {
    expect(fs.existsSync(path.join(process.cwd(), CACHED))).toBe(false);
    const client = await connectWithRoots([parent]);
    const captured = await callJson(client, 'kb_capture', {
      type: 'context-cache',
      title: `Context cache ctx-only ${RUN}`,
      summary: `Summary of ${CACHED} captured over the real MCP HTTP transport.`,
      content: `Context cache entry for ${CACHED}, captured with repo_folder.`,
      source_file: CACHED,
      source_files: [CACHED],
      repo_folder: 'ctxcache',
    });
    expect(typeof captured.id).toBe('string');

    const fresh = await callJson(client, 'kb_context', { files: [CACHED], repo_folder: 'ctxcache' });
    expect(fresh.fresh.map((r: { file: string }) => r.file)).toEqual([CACHED]);
    expect(fresh.stale).toEqual([]);

    fs.writeFileSync(path.join(ctxRepo, CACHED), 'export const cached = 2;\n');
    git(ctxRepo, 'add', '-A');
    git(ctxRepo, 'commit', '-q', '-m', 'change ctx-only file');

    const stale = await callJson(client, 'kb_context', { files: [CACHED], repo_folder: 'ctxcache' });
    expect(stale.fresh).toEqual([]);
    expect(stale.stale.map((r: { file: string; reason: string }) => [r.file, r.reason])).toEqual([[CACHED, 'hash_mismatch']]);
  });
});

// ---- the http provider: a recording listener plays the remote KB server ----

interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string | string[] | undefined>;
  rawHeaders: string[];
  body: string;
}

const recorded: RecordedRequest[] = [];
let listener: http.Server;
let listenerUrl = '';

function reply(method: string, pathname: string, body: string): [number, unknown] {
  if (method === 'POST' && pathname === '/api/kb/capture') return [201, { id: `srv-${recorded.length}`, audn_decision: 'add' }];
  if (method === 'GET' && pathname === '/api/kb/query') return [200, { results: [], total: 0, l1_only: false }];
  if (method === 'GET' && pathname === '/api/kb/context') return [200, { results: [] }];
  if (method === 'POST' && pathname === '/api/kb/prime') {
    return [200, { session_warm: true, stale_files: [], top_entries: [], fresh_summaries: [], recommended_code_calls: [], token_estimate: 0 }];
  }
  if (method === 'POST' && pathname === '/api/kb/feedback') {
    const id = (JSON.parse(body || '{}') as { id?: string }).id;
    return [200, { id, stale: true, flagged_for_review: true, confidence: 'INFERRED' }];
  }
  // A server without GET /api/kb/capabilities (or any other route).
  return [404, { error: 'Not found', code: 'NOT_FOUND' }];
}

function writeHttpConfig(): void {
  fs.mkdirSync(path.dirname(KB_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(KB_CONFIG_PATH, JSON.stringify({ provider: 'http', url: listenerUrl, token_encrypted: encryptPassword(FAKE_TOKEN) }, null, 2));
}

describe('repo_folder with the http provider', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  beforeAll(async () => {
    listener = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://listener');
        recorded.push({ method: req.method ?? '', path: url.pathname, query: url.search, headers: req.headers, rawHeaders: req.rawHeaders, body });
        const [status, payload] = reply(req.method ?? '', url.pathname, body);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    listenerUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  }, GIT_HEAVY_TIMEOUT_MS);

  afterAll(async () => {
    fs.rmSync(KB_CONFIG_PATH, { force: true });
    resetKbProviders();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }, GIT_HEAVY_TIMEOUT_MS);

  beforeEach(() => {
    writeHttpConfig();
    resetKbProviders();
    recorded.length = 0;
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    fs.rmSync(KB_CONFIG_PATH, { force: true });
    resetKbProviders();
  }, GIT_HEAVY_TIMEOUT_MS);

  it('nothing forwarded: each of the six kb tools sends at least one request and repo_folder is in none of them', async () => {
    const client = await connectWithRoots([parent]);
    const captureTitle = `Forwarded capture title ${RUN}`;
    const calls: Array<[string, Record<string, unknown>]> = [
      ['kb_query', { query: 'anything' }],
      ['kb_context', { files: ['README.md'] }],
      ['kb_session_prime', {}],
      ['kb_capture', captureArgs(captureTitle, 'README.md')],
      ['kb_feedback', { id: 'srv-entry', reason: 'it was wrong in practice' }],
      ['kb_capabilities', {}],
    ];
    const all: RecordedRequest[] = [];
    for (const [tool, args] of calls) {
      recorded.length = 0;
      const out = await call(client, tool, { ...args, repo_folder: 'widgets' });
      expect(out.text).not.toContain('E-REPO-FOLDER');
      expect(recorded.length, `${tool} sent no request (${out.text})`).toBeGreaterThan(0);
      all.push(...recorded);
    }
    for (const r of all) {
      const where = `${r.method} ${r.path}`;
      expect(r.path, where).not.toContain('repo_folder');
      expect(r.query, where).not.toContain('repo_folder');
      expect(r.rawHeaders.join('\n'), where).not.toContain('repo_folder');
      expect(r.body, where).not.toContain('repo_folder');
    }
    expect(all.some(r => r.method === 'POST' && r.path === '/api/kb/capture' && r.body.includes(captureTitle))).toBe(true);
  });

  it('headers: X-Repository, commit and branch follow repo_folder for widgets, gadgets and widgets-wt, in turn and in parallel', async () => {
    const client = await connectWithRoots([parent]);
    const expected = {
      widgets: { repository: `example.test/widgets-${RUN}`, commit: git(repos.widgets, 'rev-parse', 'HEAD'), branch: 'main' },
      gadgets: { repository: `example.test/gadgets-${RUN}`, commit: git(repos.gadgets, 'rev-parse', 'HEAD'), branch: 'main' },
      'widgets-wt': { repository: `example.test/widgets-${RUN}`, commit: git(repos.wt, 'rev-parse', 'HEAD'), branch: 'wt-branch' },
    };
    expect(expected['widgets-wt'].commit).not.toBe(expected.widgets.commit);
    const folders = Object.keys(expected) as Array<keyof typeof expected>;

    const headersFor = (folder: string) => recorded
      .filter(r => r.path === '/api/kb/query' && new URLSearchParams(r.query).get('query') === `headers ${folder}`)
      .map(r => ({
        repository: r.headers['x-repository'], commit: r.headers['x-repository-commit'], branch: r.headers['x-repository-branch'],
      }));

    for (const folder of folders) {
      await callJson(client, 'kb_query', { query: `headers ${folder}`, repo_folder: folder });
    }
    for (const folder of folders) expect(headersFor(folder)).toEqual([expected[folder]]);

    recorded.length = 0;
    await Promise.all(folders.map(folder => callJson(client, 'kb_query', { query: `headers ${folder}`, repo_folder: folder })));
    for (const folder of folders) expect(headersFor(folder)).toEqual([expected[folder]]);
  });
});

// ---- server.json of a real started server ----------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

describe('server.json of a started server', { timeout: GIT_HEAVY_TIMEOUT_MS * 3 }, () => {
  let child: ChildProcess | undefined;
  let serverOut = '';

  afterAll(async () => {
    if (child && child.exitCode === null) {
      const exited = new Promise<void>(resolve => child!.once('exit', () => resolve()));
      child.kill('SIGTERM');
      const hard = setTimeout(() => child?.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(hard);
    }
  }, GIT_HEAVY_TIMEOUT_MS);

  it('contains kb_repo_folder: true, beside sendsKbRules: true', async () => {
    if (!fs.existsSync(DIST_INDEX)) throw new Error(`built server missing at ${DIST_INDEX}: run npm run build first`);
    const dataDir = path.join(scratch, 'server');
    fs.mkdirSync(dataDir, { recursive: true });
    const port = await freePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env, APRA_FLEET_DATA_DIR: dataDir, APRA_FLEET_PORT: String(port),
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    };
    child = spawn(process.execPath, [DIST_INDEX], { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout?.on('data', d => { serverOut += d; });
    child.stderr?.on('data', d => { serverOut += d; });
    const serverJson = path.join(dataDir, 'server.json');
    const deadline = Date.now() + 60_000;
    type ServerInfo = { pid: number; port: number; kb_repo_folder?: unknown; sendsKbRules?: unknown };
    const readInfo = (): ServerInfo | undefined => {
      try { return JSON.parse(fs.readFileSync(serverJson, 'utf-8')) as ServerInfo; } catch { return undefined; }
    };
    let info = readInfo();
    while (info === undefined) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`server did not write server.json: ${serverOut.slice(-2000)}`);
      await new Promise(resolve => setTimeout(resolve, 200));
      info = readInfo();
    }
    expect(info.pid).toBe(child.pid);
    expect(info.port).toBe(port);
    expect(info.kb_repo_folder).toBe(true);
    expect(info.sendsKbRules).toBe(true);
  });
});
