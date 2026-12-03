import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { startKbServer } from '../../src/commands/kb-server.js';
import { getKbProviders, resetKbProviders, getProjectSlug } from '../../src/services/knowledge/kb-providers.js';
import { HttpKbProvider } from '../../src/services/knowledge/http-provider.js';
import { runWithoutUsageCounting } from '../../src/services/knowledge/kb-usage-counting.js';
import { encryptPassword } from '../../src/utils/crypto.js';
import { FLEET_DIR } from '../../src/paths.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// KB usage counting over the http KB path (memory-contract v1 spec 4.6, "Usage
// counting"): the same rule as SQLite. A REAL startKbServer serving a temp
// sqlite file, reached through a real HttpKbProvider selected from an http
// config file. An engine read (inside runWithoutUsageCounting, as every call
// from an engine-origin session runs) sends count_usage=false on GET
// /api/kb/query and count_usage: false in the POST /api/kb/prime body, and the
// server leaves use_count / last_accessed alone; an agent read sends neither
// and is counted. Counts are read back through GET /api/kb/list (no-bump).
// Own file: kb-server's per-IP rate limit is per process.

const TOKEN = 'kb-usage-counting-http-test-token';
const KB_CONFIG_PATH = path.join(FLEET_DIR, 'knowledge', 'config.json');

let scratch: string;
let tokenFile: string;
let dbPath: string;
let server: http.Server | undefined;
let port = 0;
let savedConfig: string | null;
let folder: string;

async function listen(): Promise<void> {
  const cwd = process.cwd();
  process.chdir(folder);
  try {
    server = await startKbServer(port, false, dbPath, tokenFile);
  } finally {
    process.chdir(cwd);
  }
  port = (server.address() as AddressInfo).port;
}

function stop(): Promise<void> {
  const s = server;
  server = undefined;
  if (!s) return Promise.resolve();
  return new Promise<void>(resolve => { s.close(() => resolve()); s.closeAllConnections(); });
}

function call(method: string, urlPath: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'X-KB-Project': getProjectSlug(folder),
    };
    if (data) headers['Content-Length'] = Buffer.byteLength(data).toString();
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers, agent: false }, res => {
      let raw = '';
      res.on('data', (c: Buffer) => { raw += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : undefined }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function capture(title: string, symbol: string): Promise<string> {
  const res = await call('POST', '/api/kb/capture', {
    type: 'knowledge', title, summary: `${title} summary for the usage counting test`,
    content: `${title} content`, source_files: ['src/widget.ts'], symbols: [symbol], tags: [],
    content_hash: '', content_hash_type: 'sha256', flagged_for_review: false,
    author: 'test', source: 'doer', confidence: 'INFERRED',
  });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function useCount(id: string): Promise<{ use_count: number; last_accessed: string | null }> {
  const res = await call('GET', '/api/kb/list?confidence=INFERRED');
  expect(res.status).toBe(200);
  const e = (res.body.results as Array<{ id: string; use_count: number; last_accessed?: string | null }>).find(r => r.id === id)!;
  return { use_count: e.use_count, last_accessed: e.last_accessed ?? null };
}

async function httpProvider(): Promise<HttpKbProvider> {
  const p = (await getKbProviders(folder)).project;
  expect(p).toBeInstanceOf(HttpKbProvider);
  return p as HttpKbProvider;
}

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-usage-counting-http-'));
  tokenFile = path.join(scratch, 'token');
  fs.writeFileSync(tokenFile, TOKEN);
  dbPath = path.join(scratch, 'kb.db');
  folder = path.join(scratch, 'repo');
  fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'src', 'widget.ts'), 'export const widget = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: folder });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.test/kb-usage-counting-http.git'], { cwd: folder });
  savedConfig = fs.existsSync(KB_CONFIG_PATH) ? fs.readFileSync(KB_CONFIG_PATH, 'utf-8') : null;
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  await stop();
  resetKbProviders();
  if (savedConfig === null) fs.rmSync(KB_CONFIG_PATH, { force: true });
  else fs.writeFileSync(KB_CONFIG_PATH, savedConfig);
  fs.rmSync(scratch, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

beforeEach(async () => {
  resetKbProviders();
  await listen();
  fs.mkdirSync(path.dirname(KB_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(KB_CONFIG_PATH, JSON.stringify(
    { provider: 'http', url: `http://127.0.0.1:${port}`, token_encrypted: encryptPassword(TOKEN) }, null, 2));
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(async () => {
  await stop();
  resetKbProviders();
}, GIT_HEAVY_TIMEOUT_MS);

describe('http KB path: usage counting follows the caller kind', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('an engine query (FTS and ids) is not counted; an agent query is', async () => {
    const id = await capture('Sprocket retries thrice', 'sprocketRetry');
    const kb = await httpProvider();

    await runWithoutUsageCounting(async () => {
      expect((await kb.query({ query: 'sprocket', confidence: ['INFERRED'] })).results.map(r => r.id)).toContain(id);
      expect((await kb.query({ ids: [id] })).results.map(r => r.id)).toEqual([id]);
    });
    expect(await useCount(id)).toEqual({ use_count: 0, last_accessed: null });

    await kb.query({ query: 'sprocket', confidence: ['INFERRED'] });
    const after = await useCount(id);
    expect(after.use_count).toBe(1);
    expect(after.last_accessed).toBeTruthy();
  });

  it('an engine prime is not counted; an agent prime is', async () => {
    const id = await capture('Flange cache expires hourly', 'flangeCache');
    const kb = await httpProvider();

    const enginePrime = await runWithoutUsageCounting(() => kb.prime({ hint_symbols: ['flangeCache'], confidence: ['INFERRED'] }));
    expect(enginePrime.top_entries.map(e => e.id)).toContain(id);
    expect((await useCount(id)).use_count).toBe(0);

    await kb.prime({ hint_symbols: ['flangeCache'], confidence: ['INFERRED'] });
    expect((await useCount(id)).use_count).toBe(1);
  });

  it('the raw routes: count_usage=false leaves use_count alone, absent counts, and count_usage is not a prime option', async () => {
    const id = await capture('Gizmo lock is reentrant', 'gizmoLock');
    const q = `/api/kb/query?ids=${encodeURIComponent(JSON.stringify([id]))}`;
    expect((await call('GET', `${q}&count_usage=false`)).status).toBe(200);
    expect((await useCount(id)).use_count).toBe(0);
    expect((await call('GET', q)).status).toBe(200);
    expect((await useCount(id)).use_count).toBe(1);

    const engine = await call('POST', '/api/kb/prime', { hint_symbols: ['gizmoLock'], confidence: ['INFERRED'], count_usage: false });
    expect(engine.status).toBe(200);
    expect(engine.body.top_entries.map((e: { id: string }) => e.id)).toContain(id);
    expect((await useCount(id)).use_count).toBe(1);
  });
});

describe('http KB path: a server that refuses count_usage', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('an engine read is retried once without the field, answers, and is WARNed about once per server', async () => {
    // A strict server: HTTP 400 on any request carrying count_usage, else an
    // empty answer. No capabilities route (404: the defaults apply).
    const seen: Array<{ path: string; count_usage: boolean }> = [];
    const strict = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => { raw += c.toString(); });
      req.on('end', () => {
        const url = new URL(req.url!, 'http://x');
        const inBody = raw ? 'count_usage' in JSON.parse(raw) : false;
        const has = url.searchParams.has('count_usage') || inBody;
        if (url.pathname === '/api/kb/capabilities') { res.writeHead(404).end(); return; }
        seen.push({ path: url.pathname, count_usage: has });
        res.setHeader('Content-Type', 'application/json');
        if (has) { res.writeHead(400).end(JSON.stringify({ title: 'unknown field count_usage' })); return; }
        if (url.pathname === '/api/kb/prime') { res.end(JSON.stringify({ top_entries: [], fresh_summaries: [] })); return; }
        res.end(JSON.stringify({ results: [] }));
      });
    });
    await new Promise<void>(r => strict.listen(0, '127.0.0.1', () => r()));
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const kb = new HttpKbProvider(`http://127.0.0.1:${(strict.address() as AddressInfo).port}`, 'strict-token');
      await runWithoutUsageCounting(async () => {
        expect((await kb.query({ query: 'anything' })).results).toEqual([]);
        expect((await kb.query({ query: 'again' })).results).toEqual([]);
        expect((await kb.prime({ hint_symbols: ['x'] })).top_entries).toEqual([]);
      });
      expect(seen).toEqual([
        { path: '/api/kb/query', count_usage: true }, { path: '/api/kb/query', count_usage: false },
        { path: '/api/kb/query', count_usage: true }, { path: '/api/kb/query', count_usage: false },
        { path: '/api/kb/prime', count_usage: true }, { path: '/api/kb/prime', count_usage: false },
      ]);
      const warns = warn.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[fleet:warn]') && l.includes('count_usage'));
      expect(warns).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await new Promise<void>(r => { strict.close(() => r()); strict.closeAllConnections(); });
    }
  });
});
