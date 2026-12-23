import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { HttpKbProvider, KbHttpUnreachableError } from '../../src/services/knowledge/http-provider.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';

const MOCK_PORT = 27878;
const MOCK_TOKEN = 'test-http-provider-token';
const OFFLINE_URL = 'http://127.0.0.1:17777'; // nothing listens here

/** Awaits a write that must fail with E-KB-HTTP-UNREACHABLE, saying nothing was written. */
async function expectUnreachable(write: Promise<unknown>): Promise<void> {
  const err = await write.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(KbHttpUnreachableError);
  expect((err as KbHttpUnreachableError).code).toBe('E-KB-HTTP-UNREACHABLE');
  expect((err as Error).message).toMatch(/nothing was read or written/);
  expect((err as Error).message).not.toMatch(/queued/);
}

function makeInput(overrides: Partial<KBEntryInput> = {}): KBEntryInput {
  return {
    type: 'learning',
    title: 'Test entry',
    summary: 'Test summary',
    content: 'Test content',
    source_files: ['src/fixture.ts'],
    symbols: [],
    tags: [],
    content_hash: '',
    content_hash_type: 'sha256',
    flagged_for_review: false,
    author: 'test',
    source: 'doer',
    confidence: 'INFERRED',
    ...overrides,
  };
}

// Lightweight mock server that records capture requests
let mockServer: http.Server;
const captureRequests: KBEntryInput[] = [];
const queryUrls: string[] = [];
const feedbackRequests: Array<{ body: Record<string, unknown>; headers: http.IncomingHttpHeaders }> = [];
// Ordered "METHOD path" of every authorised write, to check replay order.
const writeLog: string[] = [];

beforeAll(async () => {
  mockServer = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (!auth || auth !== `Bearer ${MOCK_TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized', code: 'UNAUTHORIZED' }));
      return;
    }

    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => {
      const url = req.url ?? '';
      const method = req.method ?? 'GET';

      if (method === 'POST') writeLog.push(`POST ${url}`);
      if (url === '/api/kb/capture' && method === 'POST') {
        const input = JSON.parse(body) as KBEntryInput;
        captureRequests.push(input);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'server-id-123', audn_decision: 'add' }));
      } else if (url.startsWith('/api/kb/query') && method === 'GET') {
        queryUrls.push(url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [], total: 0, l1_only: false }));
      } else if (url === '/api/kb/invalidate' && method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ invalidated: 1 }));
      } else if (url === '/api/kb/feedback' && method === 'POST') {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        feedbackRequests.push({ body: parsed, headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: parsed.id, stale: true, flagged_for_review: true, confidence: 'CONFIRMED' }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      }
    });
  });

  await new Promise<void>(resolve => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));
});

afterAll(async () => {
  await new Promise<void>(resolve => mockServer.close(() => resolve()));
});

beforeEach(() => {
  captureRequests.length = 0;
  queryUrls.length = 0;
  feedbackRequests.length = 0;
  writeLog.length = 0;
});

describe('HttpKbProvider', () => {
  it('forwards the kb_query trust filters to the server, and only when set', async () => {
    const provider = new HttpKbProvider(`http://127.0.0.1:${MOCK_PORT}`, MOCK_TOKEN);
    await provider.init();

    try {
      await provider.query({ query: 'x', confidence: ['CONFIRMED', 'INFERRED'], exclude_disputed: true });
      await provider.query({ query: 'x' });
      expect(queryUrls).toHaveLength(2);
      const filtered = new URL(queryUrls[0], 'http://h').searchParams;
      expect(filtered.get('confidence')).toBe('CONFIRMED,INFERRED');
      expect(filtered.get('exclude_disputed')).toBe('true');
      const plain = new URL(queryUrls[1], 'http://h').searchParams;
      expect(plain.has('confidence')).toBe(false);
      expect(plain.has('exclude_disputed')).toBe(false);
    } finally {
      provider.dispose();
    }
  });

  it('proxy success: capture forwarded to server', async () => {
    const provider = new HttpKbProvider(
      `http://127.0.0.1:${MOCK_PORT}`, MOCK_TOKEN
    );
    await provider.init();

    try {
      const result = await provider.capture(makeInput({ title: 'Proxy test' }));
      expect(result.id).toBe('server-id-123');
      expect(result.audn_decision).toBe('add');
      expect(captureRequests).toHaveLength(1);
      expect(captureRequests[0].title).toBe('Proxy test');
    } finally {
      provider.dispose();
    }
  });

  it('server down: every read fails with E-KB-HTTP-UNREACHABLE, never answered from a local store', async () => {
    const provider = new HttpKbProvider(OFFLINE_URL, MOCK_TOKEN);
    await provider.init();

    try {
      for (const read of [
        () => provider.query({}),
        () => provider.context(['src/a.ts']),
        () => provider.prime({ session_files: [] } as any),
        () => provider.list({}),
        () => provider.promote('some-id', 'a reason long enough to pass the floor'),
      ]) {
        const err = await read().then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(KbHttpUnreachableError);
        expect((err as Error).message).toMatch(/^E-KB-HTTP-UNREACHABLE: .*127.0.0.1:17777.*nothing was read or written/);
      }
      // No local store stands in for the server.
      expect(await provider.touch(['x'])).toBe(0);
      expect(await provider.getLinked('x')).toEqual([]);
      expect(await provider.relatedClaims(['x'])).toEqual([]);
    } finally {
      provider.dispose();
    }
  });

  it('server down: every write fails with E-KB-HTTP-UNREACHABLE and is never sent later', async () => {
    const provider = new HttpKbProvider(OFFLINE_URL, MOCK_TOKEN);
    await provider.init();

    try {
      await expectUnreachable(provider.capture(makeInput({ title: 'never replayed' })));
      await expectUnreachable(provider.feedback('entry-2', 'stale advice', 'doer'));
      await expectUnreachable(provider.invalidate(['src/a.ts']));

      // The server comes back: the next call sends only itself. No write
      // failed earlier is replayed; repeating one is the caller's decision.
      (provider as any).baseUrl = `http://127.0.0.1:${MOCK_PORT}`;
      await provider.query({});
      await provider.capture(makeInput({ title: 'sent now' }));

      expect(writeLog).toEqual(['POST /api/kb/capture']);
      expect(captureRequests.map(r => r.title)).toEqual(['sent now']);
      expect(feedbackRequests).toHaveLength(0);
    } finally {
      provider.dispose();
    }
  });

  it('feedback: POSTs {id, reason, role} to /api/kb/feedback and returns the server body as is', async () => {
    const provider = new HttpKbProvider(`http://127.0.0.1:${MOCK_PORT}`, MOCK_TOKEN);
    await provider.init();
    try {
      const result = await provider.feedback('entry-1', 'wrong in practice', 'reviewer');
      expect(feedbackRequests).toHaveLength(1);
      expect(feedbackRequests[0].body).toEqual({ id: 'entry-1', reason: 'wrong in practice', role: 'reviewer' });
      expect(feedbackRequests[0].headers.authorization).toBe(`Bearer ${MOCK_TOKEN}`);
      // The server's confidence is passed through untouched.
      expect(result).toEqual({ id: 'entry-1', stale: true, flagged_for_review: true, confidence: 'CONFIRMED' });
    } finally {
      provider.dispose();
    }
  });
});

describe('HttpKbProvider id-level discard and deferred promote', () => {
  const PORT = 27879;
  let server: http.Server;
  const invalidateBodies: Array<Record<string, unknown>> = [];
  let invalidateStatus = 200;
  let invalidateReply: Record<string, unknown> = { invalidated: 0 };
  let promoteReply: Record<string, unknown> = {};
  const entries = [
    { id: 'mine-inferred', confidence: 'INFERRED', tags: ['member:m1'] },
    { id: 'mine-confirmed', confidence: 'CONFIRMED', tags: ['member:m1'] },
    { id: 'theirs', confidence: 'INFERRED', tags: ['member:m2'] },
    { id: 'other-confirmed', confidence: 'CONFIRMED', tags: ['member:m2'] },
    { id: 'stale-confirmed', confidence: 'CONFIRMED', tags: ['member:m1'], stale: true },
    { id: 'mine-gone', confidence: 'CONFIRMED', tags: ['member:m1'], superseded_at: '2026-01-01T00:00:00.000Z' },
  ];
  const idQueries: URLSearchParams[] = [];
  let ignoresIds = false;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => {
        const url = new URL(req.url ?? '', 'http://h');
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && url.pathname === '/api/kb/invalidate') {
          invalidateBodies.push(JSON.parse(body) as Record<string, unknown>);
          res.writeHead(invalidateStatus);
          res.end(JSON.stringify(invalidateReply));
        } else if (req.method === 'POST' && url.pathname === '/api/kb/promote') {
          res.writeHead(200);
          res.end(JSON.stringify(promoteReply));
        } else if (req.method === 'GET' && url.pathname === '/api/kb/query') {
          idQueries.push(url.searchParams);
          const ids = JSON.parse(url.searchParams.get('ids') ?? '[]') as string[];
          const results = ignoresIds ? entries : entries.filter(e => ids.includes(e.id));
          res.writeHead(200);
          res.end(JSON.stringify({ results, total: results.length }));
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'not found' }));
        }
      });
    });
    await new Promise<void>(resolve => server.listen(PORT, '127.0.0.1', resolve));
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  beforeEach(() => {
    invalidateBodies.length = 0;
    idQueries.length = 0;
    ignoresIds = false;
    invalidateStatus = 200;
    invalidateReply = { invalidated: 0 };
    promoteReply = {};
  });

  async function provider(url = `http://127.0.0.1:${PORT}`): Promise<HttpKbProvider> {
    const p = new HttpKbProvider(url, MOCK_TOKEN);
    await p.init();
    return p;
  }

  it('discard: POSTs /api/kb/invalidate {ids} and reports every id when invalidated covers them', async () => {
    const p = await provider();
    try {
      invalidateReply = { invalidated: 2 };
      const r = await p.discard(['a', 'b', 'a']);
      expect(invalidateBodies).toEqual([{ ids: ['a', 'b'] }]);
      expect(r).toEqual({ discarded: ['a', 'b'], not_found: [], already_discarded: [] });
    } finally { p.dispose(); }
  });

  it('discard: a partial or zero {invalidated: N} claims no discard and names the unconfirmed ids', async () => {
    const p = await provider();
    try {
      invalidateReply = { invalidated: 1 };
      expect(await p.discard(['a', 'b'])).toMatchObject({ discarded: [], unconfirmed: ['a', 'b'], server_invalidated: 1 });
      invalidateReply = { invalidated: 0 };
      expect(await p.discard(['a'])).toMatchObject({ discarded: [], unconfirmed: ['a'], server_invalidated: 0 });
    } finally { p.dispose(); }
  });

  it('discard: per-id lists from the server are used as given', async () => {
    const p = await provider();
    try {
      invalidateReply = { discarded: ['a'], not_found: ['b'], already_discarded: ['c'] };
      expect(await p.discard(['a', 'b', 'c'])).toEqual({ discarded: ['a'], not_found: ['b'], already_discarded: ['c'] });
    } finally { p.dispose(); }
  });

  it('discard: ownerTag keeps others ids out of the request and reports them as not_found', async () => {
    const p = await provider();
    try {
      invalidateReply = { invalidated: 1 };
      const r = await p.discard(['mine-inferred', 'theirs', 'unknown'], { ownerTag: 'member:m1' });
      expect(invalidateBodies).toEqual([{ ids: ['mine-inferred'] }]);
      expect(r.discarded).toEqual(['mine-inferred']);
      expect(r.not_found.sort()).toEqual(['theirs', 'unknown']);
    } finally { p.dispose(); }
  });

  it('discard: nothing is sent when every id is filtered out', async () => {
    const p = await provider();
    try {
      const r = await p.discard(['theirs'], { ownerTag: 'member:m1' });
      expect(invalidateBodies).toEqual([]);
      expect(r).toEqual({ discarded: [], not_found: ['theirs'], already_discarded: [] });
    } finally { p.dispose(); }
  });

  it('discard: keepConfirmed refuses CONFIRMED ids, with and without ownerTag, and never sends them', async () => {
    const p = await provider();
    try {
      invalidateReply = { invalidated: 1 };
      const own = await p.discard(['mine-inferred', 'mine-confirmed'], { ownerTag: 'member:m1', keepConfirmed: true });
      expect(invalidateBodies).toEqual([{ ids: ['mine-inferred'] }]);
      expect(own).toEqual({ discarded: ['mine-inferred'], not_found: [], already_discarded: [], refused: ['mine-confirmed'] });

      invalidateBodies.length = 0;
      const any = await p.discard(['theirs', 'other-confirmed'], { keepConfirmed: true });
      expect(invalidateBodies).toEqual([{ ids: ['theirs'] }]);
      expect(any.refused).toEqual(['other-confirmed']);
    } finally { p.dispose(); }
  });

  it('discard: a stale CONFIRMED entry is refused too, and one already discarded is reported as such', async () => {
    const p = await provider();
    try {
      const r = await p.discard(['stale-confirmed', 'mine-gone'], { ownerTag: 'member:m1', keepConfirmed: true });
      expect(r).toEqual({ discarded: [], not_found: [], already_discarded: ['mine-gone'], refused: ['stale-confirmed'] });
      expect((await p.discard(['stale-confirmed'], { keepConfirmed: true })).refused).toEqual(['stale-confirmed']);
      expect(invalidateBodies).toEqual([]);
      expect(idQueries[0].get('include_stale')).toBe('true');
      expect(idQueries[0].get('include_superseded')).toBe('true');
      expect(idQueries[0].get('count_usage')).toBe('false');
    } finally { p.dispose(); }
  });

  it('discard: many ids are looked up in chunks, and a server that ignores the ids filter is refused', async () => {
    const p = await provider();
    try {
      const unknown = Array.from({ length: 120 }, (_, i) => `u-${i}`);
      invalidateReply = { invalidated: 1 };
      const r = await p.discard([...unknown, 'mine-inferred'], { ownerTag: 'member:m1' });
      expect(idQueries).toHaveLength(3);
      expect(r.not_found).toHaveLength(120);
      expect(r.discarded).toEqual(['mine-inferred']);

      invalidateBodies.length = 0;
      ignoresIds = true;
      await expect(p.discard(['mine-inferred'], { ownerTag: 'member:m1' })).rejects.toThrow(/did not answer GET \/api\/kb\/query\?ids=/);
      expect(invalidateBodies).toEqual([]);
    } finally { p.dispose(); }
  });

  it('discard: ids the server itself refused are reported as refused, without keepConfirmed too', async () => {
    const p = await provider();
    try {
      invalidateReply = { discarded: ['a'], not_found: [], already_discarded: [], refused: ['x'] };
      expect(await p.discard(['a', 'x'])).toEqual({ discarded: ['a'], not_found: [], already_discarded: [], refused: ['x'] });
    } finally { p.dispose(); }
  });

  it('discard: an unreachable server is E-KB-HTTP-UNREACHABLE and a 4xx is surfaced', async () => {
    const down = new HttpKbProvider(OFFLINE_URL, MOCK_TOKEN);
    await down.init();
    try { await expectUnreachable(down.discard(['a'])); } finally { down.dispose(); }

    const p = await provider();
    try {
      invalidateStatus = 400;
      invalidateReply = { error: 'bad request' };
      await expect(p.discard(['a'])).rejects.toThrow(/400/);
      for (const status of [404, 422, 501]) {
        invalidateStatus = status;
        await expect(p.discard(['a'])).rejects.toMatchObject({ code: 'E-KB-HTTP-UNSUPPORTED' });
      }
    } finally { p.dispose(); }
  });

  it('promote: a deferred claim on a reply that changed the tier is ignored', async () => {
    const p = await provider();
    try {
      promoteReply = { id: 'e1', previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED', deferred: true, deferred_reason: 'x' };
      const r = await p.promote('e1', 'checked against the code');
      expect(r.confidence_after).toBe('CONFIRMED');
      expect('deferred' in r || 'deferred_reason' in r).toBe(false);
    } finally { p.dispose(); }
  });

  it('discard: ids the server lists but was not sent are dropped, and an unusable reply is not echoed', async () => {
    const p = await provider();
    try {
      invalidateReply = { discarded: ['a', 'z'], not_found: ['b', 'z'], already_discarded: ['z'], refused: ['z'] };
      expect(await p.discard(['a', 'b'])).toEqual({ discarded: ['a'], not_found: ['b'], already_discarded: [] });
      invalidateReply = { echoed_headers: 'Bearer secret-value' };
      const err = await p.discard(['a']).then(() => null, (e: Error) => e);
      expect(err?.message).toContain('echoed_headers');
      expect(err?.message).not.toContain('secret-value');
    } finally { p.dispose(); }
  });

  it('promote: passes deferred and deferred_reason through, and omits them when the server sends none', async () => {
    const p = await provider();
    try {
      promoteReply = { id: 'e1', previous_confidence: 'INFERRED', new_confidence: 'INFERRED', deferred: true, deferred_reason: 'awaiting approval' };
      const r = await p.promote('e1', 'a reason long enough to pass the floor');
      expect(r).toMatchObject({ confidence_before: 'INFERRED', confidence_after: 'INFERRED', deferred: true, deferred_reason: 'awaiting approval' });
      expect(r.basis_stamp_unsupported).toBeUndefined();

      promoteReply = { id: 'e1', previous_confidence: 'INFERRED', new_confidence: 'CONFIRMED', basis_stamped: true };
      const plain = await p.promote('e1', 'a reason long enough to pass the floor');
      expect('deferred' in plain).toBe(false);
      expect('deferred_reason' in plain).toBe(false);
    } finally { p.dispose(); }
  });
});
