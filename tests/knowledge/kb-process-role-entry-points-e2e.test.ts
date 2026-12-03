/**
 * Every long-lived entry point declares the 'server' KB process role
 * (kb-process-role.ts); without it the process stays keyword-only and never
 * embeds, which is quiet rather than loud. The http server is pinned by
 * kb-embedding-switch-live-server-e2e; this file pins the other two:
 *
 * - `apra-fleet run --transport stdio`: a kb_capture starts background
 *   embedding, so the server tries to download the model from the hub
 *   stand-in (a counted request). A keyword-only process never asks.
 * - `apra-fleet kb-server --db <file>`: GET /api/kb/capabilities advertises
 *   semantic: true only while the served provider has an embedder attached,
 *   which only the 'server' role does, and that embedder is not disabled
 *   (`apra-fleet kb embedding none` turns it to false on the running server).
 *
 * Real pieces: the built CLI (dist/index.js) in child processes on a
 * sandboxed data dir, with APRA_FLEET_KB_EMBED removed from their environment
 * (tests/setup.ts sets it for this process), a real MCP SDK stdio client, and
 * a local HTTP stand-in for both model download sources that answers 404 and
 * counts every request, so nothing reaches the network.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getProjectSlug } from '../../src/services/knowledge/kb-providers.js';

const ROOT = path.resolve(__dirname, '..', '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.js');

let scratch: string;
let repo: string;
let hub: http.Server;
let hubPort = 0;
let hubRequests = 0;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

/** Environment for a child: its own data dir, the hub stand-in as both model sources, embedding not turned off. */
function childEnv(dataDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.APRA_FLEET_KB_EMBED;
  return {
    ...env,
    APRA_FLEET_DATA_DIR: dataDir,
    HF_ENDPOINT: `http://127.0.0.1:${hubPort}`,
    APRA_FLEET_MODEL_RELEASE_URL: `http://127.0.0.1:${hubPort}/release`,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
}

async function waitFor(cond: () => boolean | Promise<boolean>, what: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeAll(async () => {
  if (!fs.existsSync(DIST_INDEX)) throw new Error(`built CLI missing at ${DIST_INDEX}: run npm run build first`);
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-role-entry-')));
  repo = path.join(scratch, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.invalid/acme/kb-role-entry.git'], { cwd: repo });
  hub = http.createServer((_req, res) => {
    hubRequests++;
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', () => { hubPort = (hub.address() as net.AddressInfo).port; r(); }));
}, 60_000);

afterAll(async () => {
  hub?.closeAllConnections();
  await new Promise<void>((r) => (hub ? hub.close(() => r()) : r()));
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
}, 60_000);

describe('long-lived entry points declare the server KB role', { timeout: 120_000 }, () => {
  it('run --transport stdio: a capture starts background embedding (a model download is attempted)', async () => {
    const dataDir = path.join(scratch, 'stdio-data');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_INDEX, 'run', '--transport', 'stdio'],
      env: childEnv(dataDir),
      cwd: repo,
      stderr: 'pipe',
    });
    let serverErr = '';
    transport.stderr?.on('data', (d) => { serverErr += String(d); });
    const client = new Client({ name: 'kb-role-entry-e2e', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      const before = hubRequests;
      const r = await client.callTool({
        name: 'kb_capture',
        arguments: {
          type: 'learning', title: 'Heron weir gate sticks in frost',
          summary: 'The heron weir gate sticks in frost until it is greased.',
          content: 'The heron weir gate sticks in frost until it is greased.', source_files: ['src/a.ts'],
        },
      });
      expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
      await waitFor(() => hubRequests > before, `a model download request from the stdio server (stderr: ${serverErr.slice(-1500)})`, 60_000);
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it('kb-server --db: capabilities advertise semantic: true (an embedder is attached), and false once embedding.model is none', async () => {
    const dataDir = path.join(scratch, 'kb-server-data');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tokenFile = path.join(scratch, 'kb-token.txt');
    const token = 'role-entry-test-token-0123456789abcdef';
    fs.writeFileSync(tokenFile, `${token}\n`);
    const port = await freePort();
    let out = '';
    const child: ChildProcess = spawn(process.execPath, [
      DIST_INDEX, 'kb-server', '--port', String(port), '--db', path.join(scratch, 'kb.sqlite'), '--token-file', tokenFile,
    ], { cwd: repo, env: childEnv(dataDir), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout?.on('data', (d) => { out += String(d); });
    child.stderr?.on('data', (d) => { out += String(d); });
    const capabilities = (): Promise<{ status: number; body: string }> => new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/api/kb/capabilities`, {
        headers: { Authorization: `Bearer ${token}`, 'X-KB-Project': getProjectSlug(repo) },
      }, (res) => {
        let body = '';
        res.on('data', (d) => { body += String(d); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', () => resolve({ status: 0, body: '' }));
    });
    try {
      let last = { status: 0, body: '' };
      await waitFor(async () => {
        if (child.exitCode !== null) throw new Error(`kb-server exited: ${out.slice(-1500)}`);
        last = await capabilities();
        return last.status === 200;
      }, 'kb-server to answer capabilities', 60_000);
      expect(JSON.parse(last.body), out.slice(-1500)).toMatchObject({ contract: 'v1', semantic: true });
      // The CLI turns embedding off in the same data dir; the running server
      // re-reads the KB config and stops advertising semantic ranking.
      const off = spawnSync(process.execPath, [DIST_INDEX, 'kb', 'embedding', 'none'], {
        cwd: repo, env: childEnv(dataDir), encoding: 'utf-8', timeout: 30_000, windowsHide: true,
      });
      expect(off.status, `${off.stdout}
${off.stderr}`).toBe(0);
      const after = await capabilities();
      expect(after.status).toBe(200);
      expect(JSON.parse(after.body)).toMatchObject({ contract: 'v1', semantic: false });
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        child.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
      }
    }
  });
});
