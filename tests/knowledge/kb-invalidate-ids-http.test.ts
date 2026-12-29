import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { kbSetup } from '../../src/tools/kb-setup.js';
import { kbInvalidate } from '../../src/tools/kb-invalidate.js';
import { getKbProviders, resetKbProviders } from '../../src/services/knowledge/kb-providers.js';
import { HttpKbProvider, KbHttpUnsupportedError } from '../../src/services/knowledge/http-provider.js';
import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import { FLEET_DIR } from '../../src/paths.js';
import { addAgent } from '../../src/services/registry.js';
import { runWithSessionMember } from '../../src/services/tool-scope.js';
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry } from '../test-helpers.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// kb_invalidate {ids} under the http KB provider POSTs /api/kb/invalidate
// {ids}; a MEMBER session's kb_invalidate {files} stays a typed refusal. Real
// kb_setup, real HttpKbProvider / SqliteProvider selected through
// getKbProviders, and a real local node http server standing in for the KB
// endpoint. No mocks.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TAXONOMY_PATH = path.join(__dirname, '..', '..', 'memory-contract', 'v1', 'taxonomy.json');

// Same token source as kb-http-provider-e2e.test.ts: env var, else a committed
// deliberately-fake fixture file; fail fast naming the key otherwise.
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

function entryInput(title: string): KBEntryInput {
  return {
    type: 'knowledge',
    title,
    summary: `Summary of ${title}`,
    content: `Content body of ${title}.`,
    source_files: ['fixture.ts'],
    symbols: [`sym${title}`],
    tags: [],
    content_hash: '',
    content_hash_type: 'sha256',
    flagged_for_review: false,
    author: 'test-agent',
    source: 'doer',
    confidence: 'INFERRED',
  };
}

function supersededCount(sqlite: SqliteProvider): number {
  const row = (sqlite as unknown as { getDb(): { prepare(sql: string): { get(): { n: number } } } })
    .getDb().prepare('SELECT COUNT(*) AS n FROM entries WHERE superseded_at IS NOT NULL').get();
  return row.n;
}

let server: http.Server;
let port: number;
let requestCount = 0;
const invalidateBodies: Array<Record<string, unknown>> = [];
let invalidateReply: Record<string, unknown> = { invalidated: 0 };
let invalidateStatus = 200;
let token: string;
let folder: string;
let remoteUrl: string;

beforeAll(async () => {
  token = loadTestToken();
  server = http.createServer((req, res) => {
    requestCount += 1;
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/kb/invalidate') {
        invalidateBodies.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(invalidateStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(invalidateReply));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('kb-invalidate-ids-http-unsupported: server did not bind a TCP port');
  port = address.port;
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
}, GIT_HEAVY_TIMEOUT_MS);

beforeEach(() => {
  fs.rmSync(KB_CONFIG_PATH, { force: true });
  resetKbProviders();
  requestCount = 0;
  invalidateBodies.length = 0;
  invalidateReply = { invalidated: 0 };
  invalidateStatus = 200;
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-invalidate-http-'));
  fs.writeFileSync(path.join(folder, 'fixture.ts'), '// fixture cited by captured entries\n');
  remoteUrl = `https://example.invalid/kb-invalidate-http-${crypto.randomUUID()}.git`;
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(() => {
  fs.rmSync(KB_CONFIG_PATH, { force: true });
  resetKbProviders();
  fs.rmSync(folder, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

describe('kb_invalidate {ids} under the http KB provider', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('sends POST /api/kb/invalidate {ids} and reports the discard when the server confirms every id', async () => {
    await kbSetup({ provider: 'http', remote: `http://127.0.0.1:${port}`, token }, { folder });
    const providers = await getKbProviders(folder, remoteUrl);
    expect(providers.project).toBeInstanceOf(HttpKbProvider);
    invalidateReply = { invalidated: 2 };

    const result = JSON.parse(await kbInvalidate({ ids: ['e1', 'e2'] }, { folder, remoteUrl }));

    expect(invalidateBodies).toEqual([{ ids: ['e1', 'e2'] }]);
    expect(result.discarded).toEqual(['e1', 'e2']);
    expect(result.not_found).toEqual([]);
    expect(result.unconfirmed).toBeUndefined();
  });

  it('does not claim success when the server invalidated fewer ids than were sent', async () => {
    await kbSetup({ provider: 'http', remote: `http://127.0.0.1:${port}`, token }, { folder });
    await getKbProviders(folder, remoteUrl);
    invalidateReply = { invalidated: 0 };

    const result = JSON.parse(await kbInvalidate({ ids: ['e1'] }, { folder, remoteUrl }));

    expect(result.discarded).toEqual([]);
    expect(result.unconfirmed).toEqual(['e1']);
    expect(result.server_invalidated).toBe(0);
  });

  it('uses per-id lists when the server returns them', async () => {
    await kbSetup({ provider: 'http', remote: `http://127.0.0.1:${port}`, token }, { folder });
    await getKbProviders(folder, remoteUrl);
    invalidateReply = { discarded: ['e1'], not_found: ['e2'], already_discarded: ['e3'] };

    const result = JSON.parse(await kbInvalidate({ ids: ['e1', 'e2', 'e3'] }, { folder, remoteUrl }));

    expect(result).toEqual({ discarded: ['e1'], not_found: ['e2'], already_discarded: ['e3'] });
  });

  it('a server whose invalidate route takes only files (400) is E-KB-HTTP-UNSUPPORTED, naming the upgrade', async () => {
    await kbSetup({ provider: 'http', remote: `http://127.0.0.1:${port}`, token }, { folder });
    await getKbProviders(folder, remoteUrl);
    invalidateStatus = 400;
    invalidateReply = { error: 'files must be an array', code: 'BAD_REQUEST' };

    const err = await kbInvalidate({ ids: ['e1'] }, { folder, remoteUrl }).then(
      () => { throw new Error('expected the discard to reject'); }, (e: unknown) => e as Error);

    expect(err).toBeInstanceOf(KbHttpUnsupportedError);
    expect(err.message).toMatch(/files must be an array[\s\S]*nothing was discarded[\s\S]*upgrade the KB server/);
  });
});

describe('kb_invalidate {files} from a MEMBER session under the http KB provider', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  beforeAll(() => backupAndResetRegistry(), GIT_HEAVY_TIMEOUT_MS);
  afterAll(() => restoreRegistry(), GIT_HEAVY_TIMEOUT_MS);

  for (const kbMaintainer of [false, true]) {
    it(`rejects with the typed E-KB-HTTP-UNSUPPORTED error and sends nothing (kb_maintainer ${kbMaintainer})`, async () => {
      execFileSync('git', ['init', '-q'], { cwd: folder });
      execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: folder });
      const agent = makeTestLocalAgent({ friendlyName: `kb-invalidate-http-${crypto.randomUUID()}`, workFolder: folder });
      addAgent(agent);
      await kbSetup({ provider: 'http', remote: `http://127.0.0.1:${port}`, token }, { folder });
      expect((await getKbProviders(folder)).project).toBeInstanceOf(HttpKbProvider);
      const requestsBefore = requestCount;

      const err = await runWithSessionMember(agent.id, () => kbInvalidate({ files: ['fixture.ts'] }), { kbMaintainer }).then(
        () => { throw new Error('expected a MEMBER kbInvalidate {files} to reject under the http provider'); },
        (e: unknown) => e as Error & { code?: string },
      );

      expect(err).toBeInstanceOf(KbHttpUnsupportedError);
      expect(err.code).toBe('E-KB-HTTP-UNSUPPORTED');
      expect(err.message).toMatch(/^E-KB-HTTP-UNSUPPORTED: kb_invalidate with files in a MEMBER session/);
      expect(requestCount).toBe(requestsBefore);
    });
  }
});

describe('kb_invalidate {ids} under the sqlite KB provider is unchanged', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('discards the entry: it is reported in discarded and drops out of kb_query', async () => {
    await kbSetup({ provider: 'sqlite' }, { folder });
    const providers = await getKbProviders(folder, remoteUrl);
    expect(providers.project).toBeInstanceOf(SqliteProvider);
    const sqlite = providers.project as SqliteProvider;
    const { id } = await sqlite.capture(entryInput('SqliteDiscardStillWorks'));
    expect((await sqlite.query({ query: 'SqliteDiscardStillWorks' })).results.some(e => e.id === id)).toBe(true);

    const result = JSON.parse(await kbInvalidate({ ids: [id] }, { folder, remoteUrl }));

    expect(result.discarded).toEqual([id]);
    expect((await sqlite.query({ query: 'SqliteDiscardStillWorks' })).results.some(e => e.id === id)).toBe(false);
    expect(supersededCount(sqlite)).toBe(1);
  });
});

describe('memory contract taxonomy', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('registers E-KB-HTTP-UNSUPPORTED (read from the real taxonomy.json)', () => {
    const taxonomy = JSON.parse(fs.readFileSync(TAXONOMY_PATH, 'utf-8')) as {
      groups: Record<string, { codes: Array<{ code: string; $anchor: string }> }>;
    };
    const codes = Object.values(taxonomy.groups).flatMap(g => g.codes);
    const entry = codes.find(c => c.code === 'E-KB-HTTP-UNSUPPORTED');
    expect(entry).toBeDefined();
    expect(entry!.$anchor).toBe('E-KB-HTTP-UNSUPPORTED');
  });
});
