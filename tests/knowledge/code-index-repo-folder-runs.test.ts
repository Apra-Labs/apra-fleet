import { describe, it, expect, beforeAll, afterAll, vi, inject } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHttpTransport, type HttpTransportHandle } from '../../src/services/http-transport.js';
import { registerAllTools } from '../../src/services/tool-registry.js';
import { resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { FLEET_DIR } from '../../src/paths.js';
import { codeIndexDir } from '../../src/tools/code-intelligence-reindex.js';
import { isPidAlive } from '../../src/tools/code-index-state.js';
import { KB_CONFIG_PATH } from '../../src/services/knowledge/kb-config.js';
import { releaseFileDataDir, fileDataDirViolations } from '../helpers/file-kb-data-dir.js';
import { backupAndResetRegistry, restoreRegistry, memberSecretRequestInit } from '../test-helpers.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// Analyze runs of code_reindex / code_status with and without repo_folder, end
// to end over the REAL MCP HTTP transport (createHttpTransport +
// registerAllTools) with a real MCP SDK client answering roots/list.
//
// The analyze is a REAL child process: a small fake `npx` placed first on PATH
// (git and node stay reachable). It records each start (folder and pid) in a
// spawns file, writes three log lines and then waits until the test writes a
// release file for its folder; a fail file makes it exit 1 at once. No
// vi.mock, no vi.spyOn.
//
// Fixture (one scratch folder under the OS temp dir, removed in afterAll):
//   scratch/parent/<name>        repo, origin https://example.test/<name>-<run>.git
//   scratch/parent/<name>-wt     a real git worktree of <name>
//   scratch/<name>-link          a symlink (junction on Windows) to <name>
//   scratch/fake-bin             the fake npx (spawns/release/fail files beside it)
// Each test uses its own repository name, so each has its own status folder.

const fileDataDir = await vi.hoisted(async () =>
  (await import('../helpers/file-kb-data-dir.js')).claimFileDataDir('code-index-repo-folder-runs'));
afterAll(() => releaseFileDataDir(fileDataDir), GIT_HEAVY_TIMEOUT_MS);

// tests/setup.ts replaces the index build scheduler for every file; the
// automatic build rows need the real one.
vi.unmock('../../src/tools/code-index-heal.js');

const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const TMP_PREFIX = 'code-index-repo-folder-runs-';
const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false'];
const isWin = process.platform === 'win32';
const CONFIG_PATH = path.join(os.homedir(), '.apra-fleet', 'data', 'code-intelligence', 'config.json');
const WAIT_MS = 15_000;

let scratch: string;
let parent: string;
let fakeBin: string;
let tmpBaseline: string[];
let handle: HttpTransportHandle;
const clients: Client[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tmpEntries(): string[] {
  return fs.readdirSync(os.tmpdir()).filter(n => n.startsWith(TMP_PREFIX));
}

interface Checkouts { main: string; wt: string; link: string }

/** <name> (origin example.test), a linked worktree <name>-wt, and a link to <name>; all real paths but the link. */
function checkouts(name: string): Checkouts {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(dir, 'remote', 'add', 'origin', `https://example.test/${name}-${RUN}.git`);
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'worktree', 'add', '-q', '-b', `${name}-wt-branch`, path.join(parent, `${name}-wt`));
  const link = path.join(scratch, `${name}-link`);
  fs.symlinkSync(dir, link, isWin ? 'junction' : 'dir');
  return { main: fs.realpathSync.native(dir), wt: fs.realpathSync.native(path.join(parent, `${name}-wt`)), link };
}

// The fake analyze. Its folder is the base name of its real working folder.
const FAKE_ANALYZE = (ctl: string) => `const fs = require('fs');
const path = require('path');
const ctl = ${JSON.stringify(ctl)};
const folder = path.basename(fs.realpathSync.native(process.cwd()));
fs.appendFileSync(path.join(ctl, 'spawns.txt'), folder + ' ' + process.pid + '\\n');
for (let i = 1; i <= 3; i++) console.log('fake analyze ' + folder + ' line ' + i);
const metaMode = path.join(ctl, 'meta-' + folder);
if (fs.existsSync(metaMode)) {
  // Like the real builder: meta.json written early in the build, indexedAt set,
  // no incrementalInProgress; lastCommit empty ('early') or set ('complete').
  const complete = fs.readFileSync(metaMode, 'utf8').trim() === 'complete';
  fs.mkdirSync(path.join(process.cwd(), '.gitnexus'), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), '.gitnexus', 'meta.json'), JSON.stringify({
    repoPath: process.cwd(), lastCommit: complete ? '0123456789abcdef0123456789abcdef01234567' : '', indexedAt: new Date().toISOString(),
  }));
}
if (fs.existsSync(path.join(ctl, 'fail-' + folder))) process.exit(1);
const release = path.join(ctl, 'release-' + folder);
const safety = setTimeout(() => process.exit(3), 120000);
const poll = setInterval(() => {
  if (fs.existsSync(release)) { clearInterval(poll); clearTimeout(safety); process.exit(0); }
}, 50);
`;

/** Install the fake npx in `dir`: a POSIX script, or an npm cmd-shim on Windows (run by node directly). */
function installFakeNpx(dir: string): void {
  const scriptDir = path.join(dir, 'node_modules', 'fake-npx');
  fs.mkdirSync(scriptDir, { recursive: true });
  const script = path.join(scriptDir, 'fake-analyze.js');
  fs.writeFileSync(script, FAKE_ANALYZE(dir));
  if (isWin) {
    fs.writeFileSync(path.join(dir, 'npx.cmd'),
      '@ECHO off\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\node_modules\\fake-npx\\fake-analyze.js" %*\r\n');
  } else {
    fs.writeFileSync(path.join(dir, 'npx'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  }
}

interface Spawn { folder: string; pid: number; n: number }

function spawns(): Spawn[] {
  const file = path.join(fakeBin, 'spawns.txt');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l, n) => {
    const [folder, pid] = l.split(' ');
    return { folder, pid: Number(pid), n };
  });
}

/** Spawns seen to have ended. Windows soon gives a pid to another program, so a pid that was gone once is not asked again. */
const ended = new Set<number>();
function isRunning(s: Spawn): boolean {
  if (ended.has(s.n)) return false;
  if (isPidAlive(s.pid)) return true;
  ended.add(s.n);
  return false;
}

const spawnsOf = (folder: string) => spawns().filter(s => s.folder === folder);
const release = (folder: string) => fs.writeFileSync(path.join(fakeBin, `release-${folder}`), '');
const failNext = (folder: string) => fs.writeFileSync(path.join(fakeBin, `fail-${folder}`), '');
/** Forget the release / fail marker of `folder`, so its next fake analyze waits again. */
const resetMarkers = (folder: string) => {
  for (const f of [`release-${folder}`, `fail-${folder}`]) fs.rmSync(path.join(fakeBin, f), { force: true });
};

/** Make the next fake analyzes of `folder` write an early meta.json ('early': empty lastCommit; 'complete': lastCommit set). */
const writeMetaEarly = (folder: string, mode: 'early' | 'complete') => fs.writeFileSync(path.join(fakeBin, `meta-${folder}`), mode);
const metaPath = (repo: string) => path.join(repo, '.gitnexus', 'meta.json');

async function waitFor<T>(what: string, fn: () => T | undefined | null | false, ms = WAIT_MS): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function statusFile(repo: string): Record<string, any> | null {
  try { return JSON.parse(fs.readFileSync(path.join(codeIndexDir(repo), 'status.json'), 'utf8')); } catch { return null; }
}

function analyzeLog(repo: string): string {
  return fs.readFileSync(path.join(codeIndexDir(repo), 'analyze.log'), 'utf8');
}

/** Release the fake analyze of `folder` and wait until its process is gone and status.json records it done. */
async function finishRun(folder: string, repo: string): Promise<void> {
  release(folder);
  for (const s of spawnsOf(folder)) await waitFor(`${folder} pid ${s.pid} to exit`, () => !isRunning(s));
  await waitFor(`${folder} run recorded done`, () => statusFile(repo)?.phase === 'done');
}

/** Run `fn` with the fake npx first on PATH (git and node stay reachable); PATH is restored in finally. */
async function withFakeNpx(fn: () => Promise<void>): Promise<void> {
  const saved = process.env.PATH;
  process.env.PATH = [fakeBin, saved ?? ''].join(path.delimiter);
  try { await fn(); } finally {
    process.env.PATH = saved;
    // Never leave a fake analyze behind, whatever the test did.
    for (const s of spawns()) release(s.folder);
    for (const s of spawns()) await waitFor(`pid ${s.pid} to exit`, () => !isRunning(s));
  }
}

function writeConfig(autoReindex: boolean, cooldownMs?: number): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ provider: 'gitnexus', autoReindex: { enabled: autoReindex, ...(cooldownMs !== undefined ? { cooldownMs } : {}) } }));
}

const uri = (dir: string) => pathToFileURL(dir).href;

async function connectWithRoots(roots: string[]): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
  const client = new Client({ name: 'code-index-repo-folder-runs', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: roots.map(d => ({ uri: uri(d), name: path.basename(d) })),
  }));
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

interface CallOutcome { isError: boolean; text: string; structured?: Record<string, any> }

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallOutcome> {
  const result = await client.callTool({ name, arguments: args });
  // A repo_folder call adds a Repository text item after the result.
  const items = ((result.content as Array<{ text?: string }>) ?? []).map(c => c.text ?? '');
  const text = items.filter(t => !t.startsWith('Repository:')).join('\n');
  return { isError: result.isError === true, text, structured: result.structuredContent as Record<string, any> | undefined };
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const out = await call(client, name, args);
  expect(out.isError, `${name} failed: ${out.text}`).toBe(false);
  return JSON.parse(out.text);
}

beforeAll(async () => {
  tmpBaseline = tmpEntries();
  backupAndResetRegistry();
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX)));
  parent = path.join(scratch, 'parent');
  fs.mkdirSync(parent);
  fakeBin = path.join(scratch, 'fake-bin');
  fs.mkdirSync(fakeBin);
  installFakeNpx(fakeBin);
  writeConfig(false);
  handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  for (const c of clients.splice(0)) { try { await c.close(); } catch { /* already closed */ } }
  try { await handle?.close(); } catch { /* already closed */ }
  resetKbProviders();
  restoreRegistry();
  fs.rmSync(CONFIG_PATH, { force: true });
  const left = spawns().filter(isRunning);
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  expect(left, 'no fake analyze process may outlive the file').toEqual([]);
  expect(tmpEntries()).toEqual(tmpBaseline);
}, GIT_HEAVY_TIMEOUT_MS);

describe('isolation guard', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('this suite reads its own fleet data dir and KB config file, not the run-shared ones', () => {
    expect(fileDataDirViolations({
      label: 'code-index-repo-folder-runs', claimed: fileDataDir, fleetDir: FLEET_DIR,
      kbConfigPath: KB_CONFIG_PATH, runSharedDir: inject('APRA_FLEET_TEST_DATA_DIR'),
    })).toEqual([]);
  });
});

describe('analyze runs with repo_folder', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('one checkout under two spellings: a live analyze started through a link without repo_folder is building for repo_folder ".", and no second analyze starts', async () => {
    const co = checkouts('alpha');
    const client = await connectWithRoots([co.link]);
    await withFakeNpx(async () => {
      const first = await callJson(client, 'code_reindex');
      expect(first.outcome).toBe('started');
      expect(spawnsOf('alpha')).toHaveLength(1);
      expect(statusFile(co.main)?.repo).toBe(co.link);

      const status = await callJson(client, 'code_status', { repo_folder: '.' });
      expect(status.repo).toBe(co.main);
      expect(status.readiness).toBe('building');
      expect(status.ready).toBe(false);
      expect(status.analyze?.repo).toBe(co.link);
      expect(status.analyze?.pid).toBe(first.pid);
      expect(status.analyze?.phase).not.toBe('done');
      expect(status.logPath).toBe(path.join(codeIndexDir(co.main), 'analyze.log'));

      const again = await callJson(client, 'code_reindex', { repo_folder: '.' });
      expect(again.outcome).toBe('already-running');
      expect(again.status?.pid).toBe(first.pid);
      expect(spawnsOf('alpha')).toHaveLength(1);
      expect(analyzeLog(co.main)).toContain('fake analyze alpha line 3');

      await finishRun('alpha', co.main);
    });
  });

  it('two worktrees of one origin: while widgets builds, widgets-wt starts nothing and sees nothing of that run; once it ends a widgets-wt build starts', async () => {
    const co = checkouts('widgets');
    const client = await connectWithRoots([parent]);
    await withFakeNpx(async () => {
      const main = await callJson(client, 'code_reindex', { repo_folder: 'widgets' });
      expect(main.outcome).toBe('started');
      expect(spawnsOf('widgets')).toHaveLength(1);
      const mainLog = analyzeLog(co.main);
      expect(mainLog).toContain('fake analyze widgets line 3');

      const wt = await callJson(client, 'code_reindex', { repo_folder: 'widgets-wt' });
      expect(wt.outcome).toBe('already-running');
      expect(wt.status).toBeNull();
      expect(wt.detail).toContain(co.main);
      expect(wt.detail).toMatch(/retry when that build has ended/);
      expect(spawnsOf('widgets-wt')).toHaveLength(0);
      expect(analyzeLog(co.main)).toBe(mainLog);

      const wtStatus = await callJson(client, 'code_status', { repo_folder: 'widgets-wt' });
      expect(wtStatus.repo).toBe(co.wt);
      expect(wtStatus.analyze).toBeNull();
      expect(wtStatus.logPath).toBeNull();
      expect(wtStatus.autoReindexPaused).toBeNull();
      expect(JSON.stringify(wtStatus)).not.toContain('fake analyze widgets');

      // The record of widgets stays shown for widgets.
      const mainStatus = await callJson(client, 'code_status', { repo_folder: 'widgets' });
      expect(mainStatus.analyze?.repo).toBe(co.main);
      expect(mainStatus.readiness).toBe('building');

      await finishRun('widgets', co.main);
      const after = await callJson(client, 'code_reindex', { repo_folder: 'widgets-wt' });
      expect(after.outcome).toBe('started');
      expect(spawnsOf('widgets-wt')).toHaveLength(1);
      expect(after.lastLine).toBe('fake analyze widgets-wt line 3');
      await finishRun('widgets-wt', co.wt);
      expect(statusFile(co.wt)?.repo).toBe(co.wt);
    });
  });

  it('no previousBuildMs, retry_after_ms or progress of another checkout reaches a repo_folder call', async () => {
    const co = checkouts('gears');
    const client = await connectWithRoots([parent]);
    // A finished 60 s build of gears, as fleet records it.
    fs.mkdirSync(codeIndexDir(co.main), { recursive: true });
    fs.writeFileSync(path.join(codeIndexDir(co.main), 'status.json'), JSON.stringify({
      repo: co.main, pid: null, started: '2026-01-01T00:00:00.000Z', lockHeld: false, lastLine: 'gears done',
      lineCount: 1, phase: 'done', result: 'indexed', exitCode: 0, finished: '2026-01-01T00:01:00.000Z',
    }));
    await withFakeNpx(async () => {
      // The gears run inherits its own previous build time.
      const main = await callJson(client, 'code_reindex', { repo_folder: 'gears' });
      expect(main.outcome).toBe('started');
      expect(statusFile(co.main)?.previousBuildMs).toBe(60_000);

      // An automatic build requested for gears-wt by another code_* tool does not
      // start, and its error carries no wait estimate or progress of the gears run.
      writeConfig(true);
      try {
        const out = await call(client, 'code_query', { query: 'anything', repo_folder: 'gears-wt' });
        expect(out.isError).toBe(true);
        expect(out.text).toContain('E-CODE-INDEX-NOT-READY');
        expect(out.structured?.heal).toBe('already-running');
        expect(out.structured?.retry_after_ms).toBe(180_000);
        expect(out.structured?.progress).toBeUndefined();
        expect(out.text).not.toContain('fake analyze gears');
        // The text names the checkout that builds and does not send the reader to this folder's empty code_status.
        expect(out.text).toContain(`an analyze of another folder (${co.main}) is running`);
        expect(out.text).not.toContain('code_status shows');
      } finally {
        writeConfig(false);
      }
      expect(spawnsOf('gears-wt')).toHaveLength(0);

      await finishRun('gears', co.main);
      // Rewrite the finished gears record as an indexed build so it has a duration.
      const rec = statusFile(co.main)!;
      fs.writeFileSync(path.join(codeIndexDir(co.main), 'status.json'), JSON.stringify({ ...rec, result: 'indexed' }));
      const wt = await callJson(client, 'code_reindex', { repo_folder: 'gears-wt' });
      expect(wt.outcome).toBe('started');
      expect(statusFile(co.wt)?.repo).toBe(co.wt);
      expect(statusFile(co.wt)?.previousBuildMs).toBeUndefined();
      const wtStatus = await callJson(client, 'code_status', { repo_folder: 'gears-wt' });
      expect(wtStatus.analyze?.previousBuildMs).toBeUndefined();
      await finishRun('gears-wt', co.wt);
    });
  });

  it('the automatic-build pause of one worktree never quotes the log path once another checkout rewrote that log', async () => {
    const co = checkouts('sprockets');
    const client = await connectWithRoots([parent]);
    const sharedLog = path.join(codeIndexDir(co.main), 'analyze.log');
    await withFakeNpx(async () => {
      // An automatic build of sprockets-wt fails: automatic rebuilds of it pause.
      failNext('sprockets-wt');
      writeConfig(true);
      try {
        const out = await call(client, 'code_query', { query: 'anything', repo_folder: 'sprockets-wt' });
        expect(out.isError).toBe(true);
        expect(out.structured?.heal).toBe('started');
        await waitFor('sprockets-wt automatic run to end', () => statusFile(co.wt)?.phase === 'done');
        for (const s of spawnsOf('sprockets-wt')) await waitFor(`sprockets-wt pid ${s.pid} to exit`, () => !isRunning(s));
        const paused = await callJson(client, 'code_status', { repo_folder: 'sprockets-wt' });
        expect(paused.autoReindexPaused?.logPath).toBe(sharedLog);

        // sprockets then builds and rewrites the shared log.
        const main = await callJson(client, 'code_reindex', { repo_folder: 'sprockets' });
        expect(main.outcome).toBe('started');
        await finishRun('sprockets', co.main);

        const wtStatus = await callJson(client, 'code_status', { repo_folder: 'sprockets-wt' });
        expect(wtStatus.autoReindexPaused?.result).toBe('failed');
        expect(wtStatus.autoReindexPaused?.logPath).toBe('');
        expect(wtStatus.logPath).toBeNull();
        const again = await call(client, 'code_query', { query: 'anything', repo_folder: 'sprockets-wt' });
        expect(again.isError).toBe(true);
        expect(again.structured?.heal).toBe('paused');
        expect(again.text).toContain('Automatic rebuilds for this folder are paused');
        expect(again.text).not.toContain(sharedLog);
      } finally {
        writeConfig(false);
      }
      expect(spawnsOf('sprockets-wt')).toHaveLength(1);
    });
  });
  it('a run started with repo_folder is found at its real path by a call without repo_folder, though an older link spelling is known: the third call is already-running and the live log is intact', async () => {
    const co = checkouts('rivets');
    const viaLink = await connectWithRoots([co.link]);
    const viaParent = await connectWithRoots([parent]);
    const viaReal = await connectWithRoots([co.main]);
    await withFakeNpx(async () => {
      // The link spelling is known from a finished run.
      expect((await callJson(viaLink, 'code_reindex')).outcome).toBe('started');
      await finishRun('rivets', co.main);
      resetMarkers('rivets');
      expect(spawnsOf('rivets')).toHaveLength(1);

      const second = await callJson(viaParent, 'code_reindex', { repo_folder: 'rivets' });
      expect(second.outcome).toBe('started');
      expect(spawnsOf('rivets')).toHaveLength(2);
      const liveLog = analyzeLog(co.main);
      expect(liveLog).toContain('fake analyze rivets line 3');

      const third = await callJson(viaReal, 'code_reindex');
      expect(third.outcome).toBe('already-running');
      expect(spawnsOf('rivets')).toHaveLength(2);
      expect(analyzeLog(co.main)).toBe(liveLog);
      expect(statusFile(co.main)?.pid).toBe(second.pid);

      await finishRun('rivets', co.main);
    });
  });

  it('while a repo_folder build runs, a client opened through a link to that folder starts no second analyze', async () => {
    const co = checkouts('dowels');
    const viaParent = await connectWithRoots([parent]);
    const viaLink = await connectWithRoots([co.link]);
    await withFakeNpx(async () => {
      expect((await callJson(viaParent, 'code_reindex', { repo_folder: 'dowels' })).outcome).toBe('started');
      const liveLog = analyzeLog(co.main);
      const second = await callJson(viaLink, 'code_reindex');
      expect(second.outcome).toBe('already-running');
      expect(second.detail).toContain(co.main);
      expect(spawnsOf('dowels')).toHaveLength(1);
      expect(analyzeLog(co.main)).toBe(liveLog);
      await finishRun('dowels', co.main);
      resetMarkers('dowels');
      expect((await callJson(viaLink, 'code_reindex')).outcome).toBe('started');
      await finishRun('dowels', co.main);
    });
  });

  it('a run another server recorded for this folder is still building after an early meta.json with no commit', async () => {
    const co = checkouts('washers');
    fs.mkdirSync(codeIndexDir(co.main), { recursive: true });
    fs.writeFileSync(path.join(codeIndexDir(co.main), 'status.json'), JSON.stringify({
      repo: co.main, pid: process.pid, started: new Date(Date.now() - 60_000).toISOString(), lockHeld: false,
      lastLine: 'working', lineCount: 1, phase: 'running', result: null, exitCode: null,
    }));
    fs.mkdirSync(path.dirname(metaPath(co.main)), { recursive: true });
    fs.writeFileSync(metaPath(co.main), JSON.stringify({ repoPath: co.main, lastCommit: '', indexedAt: new Date().toISOString() }));
    const client = await connectWithRoots([parent]);
    const status = await callJson(client, 'code_status', { repo_folder: 'washers' });
    expect(status.readiness).toBe('building');
    expect(status.ready).toBe(false);
  });

  it('the pause set by a failed automatic build of a repo_folder call is seen at the real path under both spellings, and an explicit code_reindex with repo_folder clears both', async () => {
    const co = checkouts('studs');
    const viaLink = await connectWithRoots([co.link]);
    const viaParent = await connectWithRoots([parent]);
    const viaReal = await connectWithRoots([co.main]);
    await withFakeNpx(async () => {
      // The link spelling is known from a finished run.
      expect((await callJson(viaLink, 'code_reindex')).outcome).toBe('started');
      await finishRun('studs', co.main);
      resetMarkers('studs');

      failNext('studs');
      writeConfig(true, 0);
      try {
        const out = await call(viaParent, 'code_query', { query: 'anything', repo_folder: 'studs' });
        expect(out.structured?.heal).toBe('started');
        await waitFor('studs automatic run to end', () => spawnsOf('studs').length === 2 && statusFile(co.main)?.result === 'failed');
        expect(spawnsOf('studs')).toHaveLength(2);
        for (const s of spawnsOf('studs')) await waitFor(`studs pid ${s.pid} to exit`, () => !isRunning(s));

        const paused = await callJson(viaReal, 'code_status');
        expect(paused.autoReindexPaused?.result).toBe('failed');
        const again = await call(viaReal, 'code_query', { query: 'anything' });
        expect(again.structured?.heal).toBe('paused');
        expect(spawnsOf('studs')).toHaveLength(2);

        resetMarkers('studs');
        const explicit = await callJson(viaParent, 'code_reindex', { repo_folder: 'studs' });
        expect(explicit.outcome).toBe('started');
        await finishRun('studs', co.main);
        expect((await callJson(viaReal, 'code_status')).autoReindexPaused).toBeNull();
        expect((await callJson(viaLink, 'code_status')).autoReindexPaused).toBeNull();
      } finally {
        writeConfig(false);
      }
    });
  });
});

/** Asserts code_status of `wtFolder` carries nothing of the run of another checkout (`otherFolder`). */
async function expectNothingOfOtherRun(client: Client, wtFolder: string, otherFolder: string): Promise<void> {
  const wtStatus = await callJson(client, 'code_status', { repo_folder: wtFolder });
  expect(wtStatus.analyze).toBeNull();
  expect(wtStatus.logPath).toBeNull();
  expect(JSON.stringify(wtStatus)).not.toContain(`fake analyze ${otherFolder} `);
  expect(JSON.stringify(wtStatus)).not.toContain('previousBuildMs');
}

describe('two worktrees with repo_folder never build at once', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('an early meta.json with an empty lastCommit (as the real builder writes it) does not end the run: the second worktree is already-running, starts nothing, the first log stays intact, and builds once the first process has ended', async () => {
    const co = checkouts('pulleys');
    const client = await connectWithRoots([parent]);
    writeMetaEarly('pulleys', 'early');
    await withFakeNpx(async () => {
      const main = await callJson(client, 'code_reindex', { repo_folder: 'pulleys' });
      expect(main.outcome).toBe('started');
      const meta = await waitFor('the early meta.json of pulleys', () => fs.existsSync(metaPath(co.main)) && JSON.parse(fs.readFileSync(metaPath(co.main), 'utf8')));
      expect(meta.lastCommit).toBe('');
      expect(Date.parse(meta.indexedAt)).toBeGreaterThan(Date.parse(statusFile(co.main)!.started));
      const mainLog = analyzeLog(co.main);
      expect(mainLog).toContain('fake analyze pulleys line 3');

      const wt = await callJson(client, 'code_reindex', { repo_folder: 'pulleys-wt' });
      expect(wt.outcome).toBe('already-running');
      expect(wt.status).toBeNull();
      expect(wt.detail).toContain(co.main);
      expect(wt.detail).toMatch(/retry when that build has ended/);
      expect(spawnsOf('pulleys-wt')).toHaveLength(0);
      expect(analyzeLog(co.main)).toBe(mainLog);
      expect(statusFile(co.main)?.repo).toBe(co.main);
      expect(statusFile(co.main)?.pid).toBe(main.pid);
      await expectNothingOfOtherRun(client, 'pulleys-wt', 'pulleys');

      await finishRun('pulleys', co.main);
      const after = await callJson(client, 'code_reindex', { repo_folder: 'pulleys-wt' });
      expect(after.outcome).toBe('started');
      expect(after.lastLine).toBe('fake analyze pulleys-wt line 3');
      expect(spawnsOf('pulleys-wt')).toHaveLength(1);
      await finishRun('pulleys-wt', co.wt);
    });
  });

  it('a complete early meta.json (lastCommit set) while the first process still runs: the second worktree is still already-running', async () => {
    const co = checkouts('levers');
    const client = await connectWithRoots([parent]);
    writeMetaEarly('levers', 'complete');
    await withFakeNpx(async () => {
      const main = await callJson(client, 'code_reindex', { repo_folder: 'levers' });
      expect(main.outcome).toBe('started');
      const meta = await waitFor('the complete meta.json of levers', () => fs.existsSync(metaPath(co.main)) && JSON.parse(fs.readFileSync(metaPath(co.main), 'utf8')));
      expect(meta.lastCommit).not.toBe('');
      expect(Date.parse(meta.indexedAt)).toBeGreaterThan(Date.parse(statusFile(co.main)!.started));
      const mainLog = analyzeLog(co.main);

      const wt = await callJson(client, 'code_reindex', { repo_folder: 'levers-wt' });
      expect(wt.outcome).toBe('already-running');
      expect(wt.status).toBeNull();
      expect(wt.detail).toContain(co.main);
      expect(spawnsOf('levers-wt')).toHaveLength(0);
      expect(analyzeLog(co.main)).toBe(mainLog);
      await expectNothingOfOtherRun(client, 'levers-wt', 'levers');
      await finishRun('levers', co.main);
    });
  });

  it('both code_reindex calls sent at the same time: exactly one build starts, 10 times in a row', async () => {
    const co = checkouts('axles');
    const client = await connectWithRoots([parent]);
    writeMetaEarly('axles', 'early');
    writeMetaEarly('axles-wt', 'early');
    await withFakeNpx(async () => {
      for (let round = 1; round <= 10; round++) {
        const before = spawns().length;
        const [a, b] = await Promise.all([
          callJson(client, 'code_reindex', { repo_folder: 'axles' }),
          callJson(client, 'code_reindex', { repo_folder: 'axles-wt' }),
        ]);
        const fresh = spawns().slice(before);
        expect(fresh, `round ${round}: fake analyze starts`).toHaveLength(1);
        expect([a.outcome, b.outcome].sort(), `round ${round}: outcomes`).toEqual(['already-running', 'started']);
        const [winner, winnerRepo] = a.outcome === 'started' ? ['axles', co.main] : ['axles-wt', co.wt];
        expect(fresh[0].folder).toBe(winner);
        const loser = a.outcome === 'started' ? b : a;
        expect(loser.detail).toContain(winnerRepo);
        await finishRun(winner, winnerRepo);
        resetMarkers('axles');
        resetMarkers('axles-wt');
      }
    });
  }, 4 * GIT_HEAVY_TIMEOUT_MS);

  it('a status.json of another server (no run in memory): a live process with an early meta.json blocks, a complete meta.json is finished, a dead process never blocks', async () => {
    const co = checkouts('hinges');
    const client = await connectWithRoots([parent]);
    const dir = codeIndexDir(co.main);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'analyze.log'), 'other server hinges line 1\n');
    const recordOtherServerRun = (pid: number, lastCommit: string): void => {
      const started = Date.now() - 2_000;
      fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
        repo: co.main, pid, started: new Date(started).toISOString(), lockHeld: false, lastLine: 'other server hinges line 1',
        lineCount: 1, phase: 'running', result: null, exitCode: null, previousBuildMs: 42_000,
      }));
      fs.mkdirSync(path.join(co.main, '.gitnexus'), { recursive: true });
      fs.writeFileSync(metaPath(co.main), JSON.stringify({ repoPath: co.main, lastCommit, indexedAt: new Date(started + 1_000).toISOString() }));
    };
    // This test process stands in for the other server's live analyze.
    const livePid = process.pid;

    await withFakeNpx(async () => {
      recordOtherServerRun(livePid, '');
      const blocked = await callJson(client, 'code_reindex', { repo_folder: 'hinges-wt' });
      expect(blocked.outcome).toBe('already-running');
      expect(blocked.status).toBeNull();
      expect(blocked.detail).toContain(co.main);
      expect(spawnsOf('hinges-wt')).toHaveLength(0);
      expect(analyzeLog(co.main)).toBe('other server hinges line 1\n');
      expect(statusFile(co.main)?.pid).toBe(livePid);
      const wtStatus = await callJson(client, 'code_status', { repo_folder: 'hinges-wt' });
      expect(wtStatus.analyze).toBeNull();
      expect(wtStatus.logPath).toBeNull();
      expect(JSON.stringify(wtStatus)).not.toContain('other server hinges');
      expect(JSON.stringify(wtStatus)).not.toContain('42000');

      recordOtherServerRun(livePid, '0123456789abcdef0123456789abcdef01234567');
      const afterComplete = await callJson(client, 'code_reindex', { repo_folder: 'hinges-wt' });
      expect(afterComplete.outcome).toBe('started');
      expect(spawnsOf('hinges-wt')).toHaveLength(1);
      await finishRun('hinges-wt', co.wt);
      resetMarkers('hinges-wt');

      // Ended just now: the pid of an older process may already belong to another program.
      const exited = spawnSync(process.execPath, ['-e', '']);
      expect(exited.status).toBe(0);
      const deadPid = exited.pid!;
      expect(isPidAlive(deadPid)).toBe(false);
      recordOtherServerRun(deadPid, '');
      const afterDead = await callJson(client, 'code_reindex', { repo_folder: 'hinges-wt' });
      expect(afterDead.outcome).toBe('started');
      expect(spawnsOf('hinges-wt')).toHaveLength(2);
      await finishRun('hinges-wt', co.wt);
    });
  });
});

describe('analyze runs without repo_folder keep the shared behaviour', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('one checkout under two spellings: a session opened in the real folder does not see the run started through the link and starts a second analyze', async () => {
    const co = checkouts('bolts');
    const viaLink = await connectWithRoots([co.link]);
    const viaReal = await connectWithRoots([co.main]);
    await withFakeNpx(async () => {
      expect((await callJson(viaLink, 'code_reindex')).outcome).toBe('started');
      const status = await callJson(viaReal, 'code_status');
      expect(status.repo).toBe(co.main);
      // The shared record is shown, but the run is not taken for this folder's.
      expect(status.analyze?.repo).toBe(co.link);
      expect(status.readiness).not.toBe('building');
      expect((await callJson(viaReal, 'code_reindex')).outcome).toBe('started');
      expect(spawnsOf('bolts')).toHaveLength(2);
    });
  });

  it('two worktrees of one origin: a session in the worktree starts its own analyze while the main checkout builds, in the shared status folder', async () => {
    const co = checkouts('nuts');
    const inMain = await connectWithRoots([co.main]);
    const inWt = await connectWithRoots([co.wt]);
    await withFakeNpx(async () => {
      expect((await callJson(inMain, 'code_reindex')).outcome).toBe('started');
      const wt = await callJson(inWt, 'code_reindex');
      expect(wt.outcome).toBe('started');
      expect(wt.lastLine).toBe('fake analyze nuts-wt line 3');
      expect(spawnsOf('nuts')).toHaveLength(1);
      expect(spawnsOf('nuts-wt')).toHaveLength(1);
      expect(codeIndexDir(co.wt)).toBe(codeIndexDir(co.main));
      // Both live runs rewrite the one status.json, so either folder may be named at any moment.
      expect([co.main, co.wt]).toContain(statusFile(co.main)?.repo);
      expect(analyzeLog(co.main)).not.toContain('fake analyze nuts line');
    });
  });
});
