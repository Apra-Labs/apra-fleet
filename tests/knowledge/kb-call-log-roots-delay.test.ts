import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHttpTransport, type HttpTransportHandle } from '../../src/services/http-transport.js';
import { registerAllTools } from '../../src/services/tool-registry.js';
import { resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { getActiveLogFile } from '../../src/utils/log-helpers.js';
import { releaseFileDataDir } from '../helpers/file-kb-data-dir.js';
import { memberSecretRequestInit } from '../test-helpers.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// elapsed= of a kb_call log line must not count the roots/list round trip.
// A separate file (not a describe in tests/kb-call-log.test.ts): that file
// formats lines without a server, and this one needs the real MCP HTTP
// transport, a real SDK client whose roots/list answer is delayed, and a real
// git repository. No mocks.

const fileDataDir = await vi.hoisted(async () =>
  (await import('../helpers/file-kb-data-dir.js')).claimFileDataDir('kb-call-log-roots-delay'));
afterAll(() => releaseFileDataDir(fileDataDir), GIT_HEAVY_TIMEOUT_MS);

// Also the upper bound of the logged time, so it leaves room for a slow runner.
const ROOTS_DELAY_MS = 4000;
const TMP_PREFIX = 'kb-call-log-roots-delay-';
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };

let scratch = '';
let widgets = '';
let handle: HttpTransportHandle;
const clients: Client[] = [];

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'ignore' });
}

/** A fresh session (its roots are not cached yet) whose roots/list answer comes after ROOTS_DELAY_MS. */
async function connectWithSlowRoots(root: string): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
  const client = new Client({ name: 'kb-call-log-roots-delay', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    await new Promise(resolve => setTimeout(resolve, ROOTS_DELAY_MS));
    return { roots: [{ uri: pathToFileURL(root).href, name: path.basename(root) }] };
  });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

function elapsedMsOfLine(marker: string): number {
  const lines = fs.readFileSync(getActiveLogFile() as string, 'utf-8').split('\n')
    .filter(l => l.includes('"tag":"kb_call"') && l.includes(marker))
    .map(l => (JSON.parse(l) as { msg: string }).msg);
  expect(lines).toHaveLength(1);
  const m = /elapsed=(\d+)ms/.exec(lines[0]);
  expect(m, lines[0]).not.toBeNull();
  return Number(m![1]);
}

beforeAll(async () => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX)));
  widgets = path.join(scratch, 'widgets');
  fs.mkdirSync(widgets);
  git(widgets, 'init', '-q');
  git(widgets, 'remote', 'add', 'origin', `https://example.test/widgets-${RUN}.git`);
  fs.writeFileSync(path.join(widgets, 'README.md'), 'widgets\n');
  git(widgets, 'add', '-A');
  git(widgets, 'commit', '-q', '-m', 'init');
  handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  for (const c of clients.splice(0)) { try { await c.close(); } catch { /* already closed */ } }
  try { await handle?.close(); } catch { /* already closed */ }
  resetKbProviders();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}, GIT_HEAVY_TIMEOUT_MS);

describe('kb call log elapsed time excludes a delayed roots/list answer', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it.each([
    ['without repo_folder', {}],
    ['with repo_folder', { repo_folder: 'widgets' }],
  ])('kb_query %s: elapsed is below the roots delay', async (name, extra) => {
    // repo_folder is relative to the opened folder, so open the scratch folder for that row.
    const client = await connectWithSlowRoots(name === 'with repo_folder' ? scratch : widgets);
    const marker = `roots-delay-${name.replace(/ /g, '-')}-${RUN}`;
    const started = Date.now();
    const result = await client.callTool({ name: 'kb_query', arguments: { query: marker, ...extra } });
    const wall = Date.now() - started;
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    // The call really waited for the slow roots answer ...
    expect(wall).toBeGreaterThanOrEqual(ROOTS_DELAY_MS - 100);
    // ... and the logged elapsed time does not include that wait.
    expect(elapsedMsOfLine(marker)).toBeLessThan(ROOTS_DELAY_MS);
  });
});
