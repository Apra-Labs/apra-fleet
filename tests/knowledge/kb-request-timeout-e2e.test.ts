import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { kbSetup } from '../../src/tools/kb-setup.js';
import { getKbProviders, resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { HttpKbProvider, DEFAULT_REQUEST_TIMEOUT_MS } from '../../src/services/knowledge/http-provider.js';
import { FLEET_DIR } from '../../src/paths.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';

// End to end: kb_setup request_timeout_ms -> getKbProviders -> real requests to
// a real local node:http server that delays its response. No mocks.

const configPath = path.join(FLEET_DIR, 'knowledge', 'config.json');

const tempDirs: string[] = [];
let savedConfig: string | null;
let server: http.Server;
let port: number;
let responseDelayMs = 0;

// The private request method, reached through a cast so the typed timeout
// error can be asserted on the request itself, without the route check a
// public method adds.
type RawRequest = (method: string, pathname: string, body?: unknown) => Promise<unknown>;
function rawRequestOf(provider: HttpKbProvider): RawRequest {
  // `request` (not rawRequest, which now also takes the token to send) keeps
  // the (method, pathname, body) shape and resolves the token itself.
  const raw = (provider as unknown as { request: RawRequest }).request;
  return raw.bind(provider);
}

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-timeout-e2e-'));
  tempDirs.push(dir);
  return dir;
}

function makeEntry(): KBEntryInput {
  return {
    type: 'knowledge',
    title: 'kb-request-timeout-e2e entry',
    summary: 'Entry captured to prove the configured request timeout is applied.',
    content: 'kb-request-timeout-e2e content.',
    source_files: [],
    symbols: ['kbRequestTimeoutE2e'],
    tags: [],
    content_hash: '',
    content_hash_type: 'sha256',
    flagged_for_review: false,
    author: 'doer',
    source: 'session',
    confidence: 'INFERRED',
  };
}

async function providerFor(requestTimeoutMs?: number): Promise<HttpKbProvider> {
  resetKbProviders();
  const repoPath = makeTempDir();
  const timeoutField = requestTimeoutMs === undefined ? {} : { request_timeout_ms: requestTimeoutMs };
  await kbSetup(
    { provider: 'http', remote: `http://127.0.0.1:${port}`, token: 'static-token', ...timeoutField },
    { folder: repoPath },
  );
  const providers = await getKbProviders(repoPath, `https://example.invalid/kb-timeout-e2e-${crypto.randomUUID()}.git`);
  expect(providers.project).toBeInstanceOf(HttpKbProvider);
  return providers.project as HttpKbProvider;
}

async function expectTimeout(provider: HttpKbProvider, timeoutMs: number): Promise<number> {
  const started = Date.now();
  // A timeout is an unreachable server: the typed error carries the timeout text.
  const err = await rawRequestOf(provider)('POST', '/api/kb/capture', makeEntry()).then(() => null, (e: unknown) => e);
  expect((err as { code?: string }).code).toBe('E-KB-HTTP-UNREACHABLE');
  expect((err as Error).message).toContain(`(ETIMEDOUT: KB server request timed out after ${timeoutMs} ms)`);
  return Date.now() - started;
}

beforeEach(async () => {
  savedConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf-8') : null;
  fs.rmSync(configPath, { force: true });
  responseDelayMs = 0;
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(req.url?.startsWith('/api/kb/capture')
          ? { id: 'server-id', audn_decision: 'add' }
          : { l1_results: [], l2_expanded: [] }));
      }, responseDelayMs);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  resetKbProviders();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (savedConfig === null) fs.rmSync(configPath, { force: true });
  else fs.writeFileSync(configPath, savedConfig);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('request_timeout_ms end to end', () => {
  // The server answers far later than the timeout (8 s), so a loaded runner
  // that fires the timeout late still sees the timeout, never the answer. The
  // upper bound stays under DEFAULT_REQUEST_TIMEOUT_MS: a client that ignored
  // request_timeout_ms and timed out at the default would fail it.
  it('a request slower than request_timeout_ms fails with E-KB-HTTP-UNREACHABLE naming the timeout', async () => {
    responseDelayMs = 8000;
    const provider = await providerFor(1500);
    const elapsed = await expectTimeout(provider, 1500);
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MS - 500);
  }, 20000);

  it('request_timeout_ms=1500 fails the capture typed against a 4 s server; 15000 gets the answer from a 3 s one', async () => {
    // 4 s: under DEFAULT_REQUEST_TIMEOUT_MS, so a client that ignored the
    // setting would get the answer instead of the timeout.
    responseDelayMs = 4000;
    const short = await providerFor(1500);
    await expect(short.capture(makeEntry())).rejects.toMatchObject({ code: 'E-KB-HTTP-UNREACHABLE' });

    responseDelayMs = 3000;
    const long = await providerFor(15_000);
    const answered = await long.capture(makeEntry());
    expect(answered.id).toBe('server-id');
  }, 20000);

  it('applies the 5000 ms default when request_timeout_ms is unset', async () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(5000);
    responseDelayMs = 8000;
    const provider = await providerFor();
    const elapsed = await expectTimeout(provider, DEFAULT_REQUEST_TIMEOUT_MS);
    expect(elapsed).toBeGreaterThanOrEqual(4900);
    expect(elapsed).toBeLessThan(7500);
  }, 20000);

  it('the constructor takes the timeout in an options object', async () => {
    responseDelayMs = 8000;
    const provider = new HttpKbProvider(`http://127.0.0.1:${port}`, 'static-token', { requestTimeoutMs: 1200 });
    try {
      const elapsed = await expectTimeout(provider, 1200);
      expect(elapsed).toBeGreaterThanOrEqual(1100);
      expect(elapsed).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MS - 500);
    } finally {
      provider.dispose();
    }
  }, 20000);
});
