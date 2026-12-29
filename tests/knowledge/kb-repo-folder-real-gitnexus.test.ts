import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHttpTransport, type HttpTransportHandle } from '../../src/services/http-transport.js';
import { registerAllTools } from '../../src/services/tool-registry.js';
import { resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { GITNEXUS_PACKAGE_SPEC } from '../../src/tools/code-intelligence-reindex.js';
import { isPidAlive } from '../../src/tools/code-index-state.js';
import { releaseFileDataDir } from '../helpers/file-kb-data-dir.js';
import { backupAndResetRegistry, restoreRegistry, memberSecretRequestInit } from '../test-helpers.js';

// code_context with repo_folder against a REAL gitnexus index, real HTTP
// transport, real git repositories and the real SQLite KB. Opt-in
// (APRA_RUN_REAL_GITNEXUS=1, scripts/test-lanes.mjs REGRESSION_ONLY_VITEST):
// it installs the exact GITNEXUS_PACKAGE_SPEC and builds a real index.
//
// Fixture: parent/widgets and parent/gadgets both define the same symbol. Each
// holds its own CONFIRMED KB entry for it, made by kb_promote from a session
// opened INSIDE that repository. A session opened in parent asks code_context
// for widgets: the answer adds the widgets entry and never the gadgets one.

// tests/setup.ts replaces the index build scheduler for every file; this file drives the real code_reindex.
vi.unmock('../../src/tools/code-index-heal.js');

// Claimed only when opted in: the release is in the describe's afterAll, which
// never runs when the describe is skipped, so an unset run must create nothing.
const fileDataDir = await vi.hoisted(async () =>
  process.env.APRA_RUN_REAL_GITNEXUS === '1'
    ? (await import('../helpers/file-kb-data-dir.js')).claimFileDataDir('kb-repo-folder-real-gitnexus')
    : '');

const enabled = process.env.APRA_RUN_REAL_GITNEXUS === '1';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SYMBOL = `sharedFolderSymbol${RUN}`;
const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false'];
const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };

let scratch = '';
let parent = '';
let widgets = '';
let gadgets = '';
let handle: HttpTransportHandle | undefined;
const clients: Client[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function repo(name: string): string {
  const dir = path.join(parent, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(dir, 'remote', 'add', 'origin', `https://example.test/${name}-${RUN}.git`);
  fs.writeFileSync(path.join(dir, 'src', 'shared.ts'),
    `export function ${SYMBOL}(value: number): number {\n  return helper${name}(value) + 1;\n}\n\nfunction helper${name}(value: number): number {\n  return value * 2;\n}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return fs.realpathSync.native(dir);
}

async function connect(root: string): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${handle!.port}/mcp`);
  const client = new Client({ name: 'kb-repo-folder-real-gitnexus', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(root).href, name: path.basename(root) }] }));
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args });
  const text = ((result.content as Array<{ text?: string }>) ?? []).map(c => c.text ?? '').join('\n');
  return { isError: result.isError === true, text };
}

async function callJson(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  const items = (result.content as Array<{ text?: string }>) ?? [];
  const allText = items.map(c => c.text ?? '').join('\n');
  expect(result.isError === true, `${name} failed: ${allText}`).toBe(false);
  // A repo_folder call appends a plain-text Repository item after the JSON result.
  return JSON.parse(items[0]?.text ?? '');
}

/** A CONFIRMED entry for SYMBOL, made from a session opened inside `root`. */
async function confirmedEntry(root: string, title: string): Promise<string> {
  const client = await connect(root);
  const captured = await callJson(client, 'kb_capture', {
    type: 'knowledge', title, summary: `${title} -- recorded for the folder choice real-index test.`,
    content: `${title}. ${SYMBOL} is defined in src/shared.ts.`, source_files: ['src/shared.ts'], symbols: [SYMBOL],
  });
  await callJson(client, 'kb_promote', { id: captured.id, reason: 'checked against src/shared.ts at HEAD' });
  return captured.id as string;
}

// Install the exact package where the fleet's child will look for it, so the
// child does not cold-install inside its connect handshake.
function preinstallGitnexus(): void {
  const shell = process.platform === 'win32';
  const npx = shell ? 'npx.cmd' : 'npx';
  const npm = shell ? 'npm.cmd' : 'npm';
  const spec = shell ? `"${GITNEXUS_PACKAGE_SPEC}"` : GITNEXUS_PACKAGE_SPEC;
  const cache = execFileSync(npm, ['config', 'get', 'cache'], {
    env: getDefaultEnvironment(), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], shell, windowsHide: true,
  }).trim();
  execFileSync(npx, ['-y', spec, '--help'], {
    env: { ...process.env, npm_config_cache: cache }, encoding: 'utf8', timeout: 480_000, maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], shell, windowsHide: true,
  });
}

async function waitForReadyIndex(client: Client, folder: string): Promise<void> {
  const deadline = Date.now() + 420_000;
  let last = '';
  while (Date.now() < deadline) {
    const status = await callJson(client, 'code_status', { repo_folder: folder });
    last = JSON.stringify(status);
    if (status.ready === true) return;
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
  throw new Error(`index of ${folder} not ready in time; last code_status: ${last}`);
}

describe.skipIf(!enabled)('code_context with repo_folder, real gitnexus index', { timeout: 900_000 }, () => {
  beforeAll(async () => {
    backupAndResetRegistry();
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-repo-folder-real-gitnexus-')));
    parent = path.join(scratch, 'parent');
    fs.mkdirSync(parent);
    widgets = repo('widgets');
    gadgets = repo('gadgets');
    preinstallGitnexus();
    handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
  }, 600_000);

  afterAll(async () => {
    for (const c of clients.splice(0)) { try { await c.close(); } catch { /* already closed */ } }
    try { await handle?.close(); } catch { /* already closed */ }
    resetKbProviders();
    restoreRegistry();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    releaseFileDataDir(fileDataDir);
  }, 120_000);

  it('adds only the widgets entry for a symbol that widgets and gadgets both define', async () => {
    const widgetsTitle = `Widgets view of ${SYMBOL}`;
    const gadgetsTitle = `Gadgets view of ${SYMBOL}`;
    await confirmedEntry(widgets, widgetsTitle);
    await confirmedEntry(gadgets, gadgetsTitle);

    const fromParent = await connect(parent);
    const started = await callJson(fromParent, 'code_reindex', { repo_folder: 'widgets' });
    expect(['started', 'starting', 'already-running', 'up-to-date']).toContain(started.outcome);
    await waitForReadyIndex(fromParent, 'widgets');

    const out = await callText(fromParent, 'code_context', { name: SYMBOL, repo_folder: 'widgets' });
    expect(out.isError, out.text).toBe(false);
    expect(out.text).toContain('[knowledge-bank] 1 confirmed entries');
    expect(out.text).toContain(widgetsTitle);
    expect(out.text).not.toContain(gadgetsTitle);
  }, 840_000);

  it('two real worktrees of one origin: a code_reindex of the second sent while the first builds is already-running and starts nothing', async () => {
    // Enough files that the real build is still running when the second call arrives.
    const cogs = repo('cogs');
    for (let i = 0; i < 600; i++) {
      fs.writeFileSync(path.join(cogs, 'src', `part${i}.js`), `export function part${i}(v) {\n  return v + ${i};\n}\n`);
    }
    git(cogs, 'add', '-A');
    git(cogs, 'commit', '-q', '-m', 'parts');
    git(cogs, 'worktree', 'add', '-q', '-b', 'cogs-wt-branch', path.join(parent, 'cogs-wt'));
    const cogsWt = fs.realpathSync.native(path.join(parent, 'cogs-wt'));

    const fromParent = await connect(parent);
    const first = await callJson(fromParent, 'code_reindex', { repo_folder: 'cogs' });
    expect(['started', 'starting']).toContain(first.outcome);
    const second = await callJson(fromParent, 'code_reindex', { repo_folder: 'cogs-wt' });
    expect(second.outcome).toBe('already-running');
    expect(second.status).toBeNull();
    expect(second.detail).toContain(cogs);
    const wtStatus = await callJson(fromParent, 'code_status', { repo_folder: 'cogs-wt' });
    expect(wtStatus.analyze).toBeNull();
    expect(wtStatus.logPath).toBeNull();
    expect(fs.existsSync(path.join(cogsWt, '.gitnexus'))).toBe(false);

    // Leave no analyze behind: wait until the first build has ended.
    await waitForReadyIndex(fromParent, 'cogs');
    const pid = first.pid as number | null;
    if (pid !== null) {
      const deadline = Date.now() + 120_000;
      while (isPidAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 1_000));
      expect(isPidAlive(pid), 'the first analyze ended').toBe(false);
    }
  }, 840_000);
});
