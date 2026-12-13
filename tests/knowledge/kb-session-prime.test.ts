import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const { mockExecFile, realExecFile } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  realExecFile: { fn: undefined as unknown as (...args: unknown[]) => unknown },
}));

// Only execFile (the async hasher) is mocked; execFileSync stays real so the
// kb (self) git checks and makeSelfRepo() below run against real repos.
// setupGitSuccess fakes `git hash-object` only; every other async git call
// (the cold-seed's read of the bible committed at HEAD) runs for real.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  realExecFile.fn = actual.execFile as unknown as (...args: unknown[]) => unknown;
  return { ...actual, execFile: mockExecFile };
});

import { SqliteProvider } from '../../src/services/knowledge/sqlite-provider.js';
import type { KBEntryInput } from '../../src/services/knowledge/types.js';
import { FLEET_DIR } from '../../src/paths.js';

function gitBlobHash(data: Buffer): string {
  const header = Buffer.from(`blob ${data.length}\0`);
  return createHash('sha1').update(header).update(data).digest('hex');
}

function setupGitSuccess(): void {
  mockExecFile.mockImplementation((...allArgs: unknown[]) => {
    if (!(allArgs[1] as string[]).includes('hash-object')) return realExecFile.fn(...allArgs);
    const cb = allArgs[allArgs.length - 1] as (err: Error | null, stdout: string, stderr: string) => void;
    const fileArgs = (allArgs[1] as string[]).slice(1);
    const hashes = fileArgs.map((f: string) => {
      try {
        const data = fs.readFileSync(f) as Buffer;
        return gitBlobHash(data);
      } catch {
        return '';
      }
    });
    cb(null, hashes.join('\n') + '\n', '');
  });
}

function makeContextCache(file: string, hash: string): KBEntryInput {
  return {
    type: 'context-cache',
    title: `Summary of ${path.basename(file)}`,
    summary: `Handles ${path.basename(file)} logic.`,
    content: `Detailed content for ${file}`,
    source_files: [file],
    symbols: ['someFunc'],
    tags: [],
    content_hash: hash,
    content_hash_type: 'git',
    flagged_for_review: false,
    author: 'test-agent',
    source: 'doer',
    confidence: 'INFERRED',
  };
}

let provider: SqliteProvider;
let tmpDir: string;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-prime-test-'));
  mockExecFile.mockReset();
  setupGitSuccess();
  provider = new SqliteProvider(':memory:');
  await provider.init();
}, GIT_HEAVY_TIMEOUT_MS);

afterEach(() => {
  provider.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

describe('kb_session_prime', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('cold session: stale_files has entries, session_warm=false', async () => {
    const filePath = path.join(tmpDir, 'cold.ts');
    fs.writeFileSync(filePath, 'const cold = true;');

    const result = await provider.prime({ session_files: [filePath] });
    expect(result.session_warm).toBe(false);
    expect(result.stale_files).toContain(filePath);
  });

  it('warm session: stale_files empty, session_warm=true', async () => {
    const filePath = path.join(tmpDir, 'warm.ts');
    const content = 'const warm = true;';
    fs.writeFileSync(filePath, content);
    const hash = gitBlobHash(Buffer.from(content));

    await provider.capture(makeContextCache(filePath, hash));

    const result = await provider.prime({ session_files: [filePath] });
    expect(result.session_warm).toBe(true);
    expect(result.stale_files).toHaveLength(0);
    expect(result.fresh_summaries).toHaveLength(1);
  });

  it('recommended_code_calls is array of objects with tool+args keys', async () => {
    const result = await provider.prime({
      session_files: ['src/registry.ts'],
      hint_symbols: ['initRegistry'],
    });

    expect(Array.isArray(result.recommended_code_calls)).toBe(true);
    for (const call of result.recommended_code_calls) {
      expect(call).toHaveProperty('tool');
      expect(call).toHaveProperty('args');
      expect(typeof call.tool).toBe('string');
      expect(typeof call.args).toBe('object');
    }

    const symbolCall = result.recommended_code_calls.find(c => c.tool === 'code_context');
    expect(symbolCall).toBeDefined();
    expect(symbolCall!.args).toEqual({ name: 'initRegistry' });

    const impactCall = result.recommended_code_calls.find(c => c.tool === 'code_impact');
    expect(impactCall).toBeDefined();
    expect(impactCall!.args).toEqual({ target: 'src/registry.ts', direction: 'upstream' });
  });

  it('no hints: recommended_code_calls is empty array', async () => {
    const result = await provider.prime({});
    expect(result.recommended_code_calls).toEqual([]);
    expect(result.session_warm).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Graph-neighbor expansion (T1.3 P4b) -- exercises the kbSessionPrime wrapper
// with the KB providers and the code-intelligence provider fully mocked. KB
// constraint 1: module-level singletons -> vi.resetModules() + dynamic import
// at the start of each test; mock fns hoisted via vi.hoisted().
// ---------------------------------------------------------------------------

import type { KBEntry } from '../../src/services/knowledge/types.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

const mockPrime = vi.hoisted(() => vi.fn());
const mockProjectQuery = vi.hoisted(() => vi.fn());
const mockGlobalQuery = vi.hoisted(() => vi.fn());
const mockContext = vi.hoisted(() => vi.fn());
const mockGetProvider = vi.hoisted(() => vi.fn());
const mockGetKbProviders = vi.hoisted(() => vi.fn());
const mockValidateFilePaths = vi.hoisted(() => vi.fn());
const mockTouch = vi.hoisted(() => vi.fn());
// The cold seed asks the project provider which bible ids this clone already
// holds as a NON-live-CONFIRMED row, so those are not re-seeded. Part of the
// MemoryProvider interface, so the mocked provider must answer it; the default
// below is an empty map = "no local row for any of these", which is the state
// every pre-existing cold-seed test here was written against.
const mockLiveConfirmedState = vi.hoisted(() => vi.fn());

vi.mock('../../src/services/knowledge/kb-providers.js', () => ({
  getKbProviders: mockGetKbProviders,
}));
// readyGraphFor is the session's provider plus its repo, or null when the
// repo has no ready index; tests drive the provider through mockGetProvider.
const mockGraphRepo = vi.hoisted(() => ({ ready: true }));
vi.mock('../../src/tools/code-intelligence.js', () => ({
  readyGraphFor: async () => (mockGraphRepo.ready ? { provider: await mockGetProvider(), repo: '/fixture-repo' } : null),
}));
vi.mock('../../src/services/knowledge/path-validation.js', () => ({
  validateFilePaths: mockValidateFilePaths,
}));

function entry(id: string, type: KBEntry['type'] = 'knowledge'): KBEntry {
  return {
    id,
    type,
    title: id,
    summary: `summary-${id}`,
    content: '',
    source_files: ['src/fixture.ts'],
    symbols: [],
    tags: [],
    content_hash: '',
    content_hash_type: 'sha256',
    stale: false,
    flagged_for_review: false,
    author: '',
    source: 'doer',
    confidence: 'CONFIRMED',
    created_at: '2026-01-01T00:00:00.000Z',
    use_count: 0,
  };
}

// Build a code-intelligence `context` MCP result carrying the given neighbor
// names as incoming calls.
function contextResult(names: string[]): unknown {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          status: 'found',
          symbol: { name: 'root' },
          incoming: { calls: names.map(n => ({ name: n })) },
          outgoing: { calls: [] },
        }),
      },
    ],
  };
}

function primedContext(top: KBEntry[]) {
  return {
    session_warm: true,
    stale_files: [],
    top_entries: top,
    fresh_summaries: [],
    recommended_code_calls: [],
    token_estimate: 0,
  };
}

// kb (self): with no explicit anchor, kb_session_prime resolves the server's
// working folder (process.cwd(), spied below), which must be a git repository
// with an origin remote or the call refuses with a typed E-SELF error.
function makeSelfRepo(dir: string): string {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.test/kb-session-prime-self.git'], { cwd: dir });
  return dir;
}

/** Commit <dir>/.fleet/kb-canonical.json: the cold-seed reads only the bible committed at HEAD. */
function commitBible(dir: string): void {
  execFileSync('git', ['add', '.fleet/kb-canonical.json'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-q', '--no-verify', '-m', 'bible', '--', '.fleet/kb-canonical.json'], { cwd: dir });
}

describe('kb_session_prime graph-neighbor expansion', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  // ISOLATION (F1/D1, KB c5a129ed): the canonical-bible cold-seed resolves the
  // repo root via resolveRepoPath() -> process.cwd() when no repo_path is given
  // (kb-session-prime.ts:90-91). Any test here whose live+neighbor hits stay
  // below COLD_KB_MAX (3) triggers that cold-seed; with an unmocked cwd it read
  // THIS repo's real .fleet/kb-canonical.json and leaked its entries into
  // top_entries. Point cwd at an empty temp dir so the cold-seed finds no bible
  // and the assertions run against the mocks alone. FLEET_DIR (global bible) is
  // already isolated by tests/setup.ts's APRA_FLEET_DATA_DIR override.
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  let emptyCwdDir: string;

  beforeEach(() => {
    vi.resetModules();
    mockPrime.mockReset();
    mockProjectQuery.mockReset();
    mockGlobalQuery.mockReset();
    mockContext.mockReset();
    mockGetProvider.mockReset();
    mockGetKbProviders.mockReset();
    mockValidateFilePaths.mockReset();
    mockTouch.mockReset();
    mockTouch.mockResolvedValue(0);
    mockLiveConfirmedState.mockReset();
    mockLiveConfirmedState.mockReturnValue(new Map<string, boolean>());

    mockGlobalQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });
    mockGetKbProviders.mockResolvedValue({
      project: {
        prime: mockPrime, query: mockProjectQuery, touch: mockTouch,
        getLiveConfirmedState: mockLiveConfirmedState,
      },
      global: { query: mockGlobalQuery },
      projectSlug: 'test',
    });
    mockGetProvider.mockResolvedValue({ context: mockContext });

    emptyCwdDir = makeSelfRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-prime-neighbor-cwd-')));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(emptyCwdDir);
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    cwdSpy.mockRestore();
    fs.rmSync(emptyCwdDir, { recursive: true, force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  it('appends neighbor-derived entries below direct hits with via marker', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a'), entry('b')]));
    mockContext.mockResolvedValue(contextResult(['nbrX']));
    mockProjectQuery.mockResolvedValue({ results: [entry('c')], total: 1, l1_only: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['a'] }));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'b', 'c']);
    // Direct hits carry no via marker; neighbor entry does.
    expect(parsed.top_entries[0].via).toBeUndefined();
    expect(parsed.top_entries[1].via).toBeUndefined();
    expect(parsed.top_entries[2].via).toBe('graph-neighbor');
  });

  it('caps neighbors queried at NEIGHBOR_CAP (11 -> 10)', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => 'nbr' + i);
    mockPrime.mockResolvedValue(primedContext([]));
    mockContext.mockResolvedValue(contextResult(eleven));
    mockProjectQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });

    const { kbSessionPrime, NEIGHBOR_CAP } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ hint_symbols: ['root'] });

    expect(NEIGHBOR_CAP).toBe(10);
    expect(mockProjectQuery).toHaveBeenCalledTimes(1);
    const passedTerms = mockProjectQuery.mock.calls[0][0].fts_terms as string[];
    // 10 neighbors survive the cap; the 11th is excluded.
    expect(passedTerms).toHaveLength(NEIGHBOR_CAP);
    expect(passedTerms).not.toContain('nbr10');
  });

  it('caps additions at ADDED_ENTRY_CAP (8 candidates -> 5 added)', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('d0')]));
    mockContext.mockResolvedValue(contextResult(['nbrX']));
    const eight = Array.from({ length: 8 }, (_, i) => entry('n' + i));
    mockProjectQuery.mockResolvedValue({ results: eight, total: 8, l1_only: true });

    const { kbSessionPrime, ADDED_ENTRY_CAP } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['root'] }));

    expect(ADDED_ENTRY_CAP).toBe(5);
    const added = parsed.top_entries.filter((e: KBEntry & { via?: string }) => e.via === 'graph-neighbor');
    expect(added).toHaveLength(ADDED_ENTRY_CAP);
    // Direct hit is preserved and ranked first.
    expect(parsed.top_entries[0].id).toBe('d0');
  });

  it('dedupes neighbor entries against direct hits by id', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a'), entry('b')]));
    mockContext.mockResolvedValue(contextResult(['nbrX']));
    // query returns b (already a direct hit) plus new c, d
    mockProjectQuery.mockResolvedValue({
      results: [entry('b'), entry('c'), entry('d')],
      total: 3,
      l1_only: true,
    });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['a'] }));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'b', 'c', 'd']);
    const added = parsed.top_entries.filter((e: KBEntry & { via?: string }) => e.via === 'graph-neighbor');
    expect(added.map((e: KBEntry) => e.id)).toEqual(['c', 'd']);
  });

  it('graceful skip: CI provider throws -> output identical to non-expanded prime', async () => {
    const direct = primedContext([entry('a'), entry('b')]);
    mockPrime.mockResolvedValue(direct);
    mockGetProvider.mockRejectedValue(new Error('graph offline'));

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const withExpansion = JSON.parse(await kbSessionPrime({ hint_symbols: ['a'] }));

    // No neighbor query attempted, no additions, output matches direct hits.
    expect(mockProjectQuery).not.toHaveBeenCalled();
    expect(withExpansion.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'b']);
    expect(withExpansion.top_entries.some((e: KBEntry & { via?: string }) => e.via)).toBe(false);
  });

  it('graceful skip: context() throws for every symbol -> no query, no additions', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    mockContext.mockRejectedValue(new Error('boom'));

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['a', 'b'] }));

    expect(mockProjectQuery).not.toHaveBeenCalled();
    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
  });

  // gitnexus `context` text is the pretty-printed payload followed by a
  // "\n\n---\n**Next:**..." hint; neighbours must still be read from it.
  it('reads neighbours from a context answer that carries the hint suffix', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    const payload = {
      status: 'found',
      symbol: { name: 'a' },
      incoming: { calls: [{ name: 'nbrIn' }] },
      outgoing: { calls: [{ name: 'nbrOut' }] },
    };
    mockContext.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify(payload, null, 2) +
          '\n\n---\n**Next:** If planning changes, use impact({target: "a", direction: "upstream"}) to check blast radius.',
      }],
    });
    mockProjectQuery.mockResolvedValue({ results: [entry('c')], total: 1, l1_only: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['a'] }));

    expect(mockProjectQuery).toHaveBeenCalledWith(expect.objectContaining({ fts_terms: ['nbrIn', 'nbrOut'] }));
    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'c']);
  });

  it('queries only production neighbours, dropping file nodes, test-file symbols and plain lowercase words', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    mockContext.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          status: 'found',
          symbol: { name: 'a' },
          incoming: { calls: [
            { uid: 'File:tests/knowledge/a.test.ts', name: 'a.test.ts', filePath: 'tests/knowledge/a.test.ts' },
            { uid: 'File:src/tools/entry.ts', name: 'entry.ts', filePath: 'src/tools/entry.ts' },
            { uid: 'Function:tests/knowledge/b.test.ts:mockPrime', name: 'mockPrime', filePath: 'tests/knowledge/b.test.ts' },
            { uid: 'Function:src/lib/c.spec.ts:helper', name: 'helper', filePath: 'src/lib/c.spec.ts' },
            { uid: 'Function:src/tools/x.ts:prodCaller', name: 'prodCaller', filePath: 'src/tools/x.ts' },
            { uid: 'Method:src/tools/x.ts:Runner.run', name: 'run', filePath: 'src/tools/x.ts' },
            { uid: 'Function:src/tools/x.ts:kb_session_prime', name: 'kb_session_prime', filePath: 'src/tools/x.ts' },
          ] },
          outgoing: { calls: [
            { uid: 'Function:src/tools/y.ts:prodCallee', name: 'prodCallee', filePath: 'src/tools/y.ts' },
            { uid: 'Method:src/tools/y.ts:Provider.context', name: 'context', filePath: 'src/tools/y.ts' },
          ] },
        }, null, 2) + '\n\n---\n**Next:** hint',
      }],
    });
    mockProjectQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ hint_symbols: ['a'] });

    expect(mockProjectQuery).toHaveBeenCalledTimes(1);
    expect(mockProjectQuery.mock.calls[0][0].fts_terms).toEqual(['prodCaller', 'kb_session_prime', 'prodCallee']);
  });

  it('ignores the neighbours of an answer flagged as being about a different symbol', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    mockContext.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          status: 'found',
          symbol: { name: 'other' },
          incoming: { calls: [{ name: 'nbrX' }] },
          outgoing: { calls: [] },
          resolution_mismatch: { requested: 'a', resolved: { name: 'other' } },
        }, null, 2),
      }],
    });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['a'] }));

    expect(mockProjectQuery).not.toHaveBeenCalled();
    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
  });

  it('skips expansion without calling the provider when the repo has no ready index', async () => {
    mockGraphRepo.ready = false;
    try {
      mockPrime.mockResolvedValue(primedContext([entry('a')]));
      const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
      const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['a'] }));
      expect(mockContext).not.toHaveBeenCalled();
      expect(mockProjectQuery).not.toHaveBeenCalled();
      expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
    } finally {
      mockGraphRepo.ready = true;
    }
  });

  it('scopes each neighbour lookup to the session repo', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    mockContext.mockResolvedValue(contextResult([]));
    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ hint_symbols: ['a', 'b'] });
    expect(mockContext.mock.calls.map(c => c[0])).toEqual([
      { name: 'a', repo: '/fixture-repo' },
      { name: 'b', repo: '/fixture-repo' },
    ]);
  });

  it('skips expansion entirely when hint_symbols is absent', async () => {
    mockPrime.mockResolvedValue(primedContext([]));

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ session_files: [] });

    expect(mockGetProvider).not.toHaveBeenCalled();
    expect(mockProjectQuery).not.toHaveBeenCalled();
  });

  it('isError context result yields no neighbors (no query)', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    mockContext.mockResolvedValue({ content: [{ type: 'text', text: 'Error: Unknown tool' }], isError: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['a'] }));

    expect(mockProjectQuery).not.toHaveBeenCalled();
    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
  });

  it('FTS-hostile neighbor is skipped without killing the batch', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    // "(" sanitizes to nothing; "goodName" survives.
    mockContext.mockResolvedValue(contextResult(['((', 'goodName']));
    mockProjectQuery.mockResolvedValue({ results: [entry('c')], total: 1, l1_only: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['root'] }));

    expect(mockProjectQuery).toHaveBeenCalledTimes(1);
    const passedTerms = mockProjectQuery.mock.calls[0][0].fts_terms as string[];
    expect(passedTerms).toEqual(['((', 'goodName']);
    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['c']);
  });

  // -- T2.1 / D4: the tool passes RAW terms via fts_terms and does not
  // sanitize or pre-build an FTS expression itself; query() is the single
  // sanitization point and OR-joins across terms (implicit AND is on query()).

  it('neighbor batch passes raw terms via fts_terms (not implicit AND)', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    mockContext.mockResolvedValue(contextResult(['alphaFn', 'betaFn']));
    mockProjectQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ hint_symbols: ['root'] });

    expect(mockProjectQuery).toHaveBeenCalledTimes(1);
    const passed = mockProjectQuery.mock.calls[0][0];
    expect(passed.fts_terms).toEqual(['alphaFn', 'betaFn']);
    expect(passed.query).toBeUndefined();
  });

  it('global-append passes raw hint_symbols via fts_terms (not implicit AND)', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    mockContext.mockResolvedValue(contextResult([]));
    mockProjectQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });
    mockGlobalQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ hint_symbols: ['alpha', 'beta'] });

    expect(mockGlobalQuery).toHaveBeenCalledTimes(1);
    const passed = mockGlobalQuery.mock.calls[0][0];
    expect(passed.fts_terms).toEqual(['alpha', 'beta']);
    expect(passed.query).toBeUndefined();
  });

  it('global-append passes raw session_files through untouched via fts_terms', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    mockGlobalQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ session_files: ['src/tools/kb-capture.ts', 'src/services/knowledge/audn.ts'] });

    expect(mockGlobalQuery).toHaveBeenCalledTimes(1);
    const passed = mockGlobalQuery.mock.calls[0][0];
    // Raw paths are passed through untouched -- the tool does not sanitize;
    // query() is the single sanitization point.
    expect(passed.fts_terms).toEqual(['src/tools/kb-capture.ts', 'src/services/knowledge/audn.ts']);
    expect(passed.query).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Canonical-bible cold-seed (T3.5, F8c, D8) -- LAST sequenced block in
// kbSessionPrime, after the T2.1 global-append and graph-neighbor merges.
// Uses REAL node:fs against a controlled tmp dir (process.cwd() spied) rather
// than mocking node:fs -- the first describe block in this file already
// exercises real fs via tmpDir, and mocking the fs module globally would
// collide with that. KB constraint 1 still applies to the mocked modules
// (kb-providers, code-intelligence, path-validation): vi.resetModules() +
// dynamic import per test.
// ---------------------------------------------------------------------------

describe('kb_session_prime canonical-bible cold-seed', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  let bibleTmpDir: string;

  function canonicalEntry(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      type: 'knowledge',
      title: 'Canonical ' + id,
      summary: 'Canonical summary for ' + id,
      symbols: [],
      source_files: ['src/fixture.ts'],
      confidence: 'CONFIRMED',
      updated_at: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  function writeCanonicalFile(entries: unknown): void {
    const fleetDir = path.join(bibleTmpDir, '.fleet');
    fs.mkdirSync(fleetDir, { recursive: true });
    fs.writeFileSync(
      path.join(fleetDir, 'kb-canonical.json'),
      typeof entries === 'string' ? entries : JSON.stringify(entries),
      'utf-8',
    );
    commitBible(bibleTmpDir);
  }

  beforeEach(() => {
    vi.resetModules();
    mockPrime.mockReset();
    mockProjectQuery.mockReset();
    mockGlobalQuery.mockReset();
    mockContext.mockReset();
    mockGetProvider.mockReset();
    mockGetKbProviders.mockReset();
    mockValidateFilePaths.mockReset();
    mockTouch.mockReset();
    mockTouch.mockResolvedValue(0);
    mockLiveConfirmedState.mockReset();
    mockLiveConfirmedState.mockReturnValue(new Map<string, boolean>());

    mockGlobalQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });
    mockGetKbProviders.mockResolvedValue({
      project: {
        prime: mockPrime, query: mockProjectQuery, touch: mockTouch,
        getLiveConfirmedState: mockLiveConfirmedState,
      },
      global: { query: mockGlobalQuery },
      projectSlug: 'test',
    });
    mockGetProvider.mockResolvedValue({ context: mockContext });
    mockContext.mockResolvedValue(contextResult([]));
    mockProjectQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });

    bibleTmpDir = makeSelfRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-canonical-test-')));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(bibleTmpDir);
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    cwdSpy.mockRestore();
    fs.rmSync(bibleTmpDir, { recursive: true, force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  it('cold KB + fixture canonical file: entries appear via canonical-bible below live hits', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeCanonicalFile([canonicalEntry('c1'), canonicalEntry('c2')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'c1', 'c2']);
    expect(parsed.top_entries[0].via).toBeUndefined();
    expect(parsed.top_entries[1].via).toBe('canonical-bible');
    expect(parsed.top_entries[2].via).toBe('canonical-bible');
  });

  it('file absent: output identical to today (no canonical merge)', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    // No writeCanonicalFile call -- .fleet/kb-canonical.json does not exist.

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
    expect(parsed.top_entries.some((e: KBEntry & { via?: string }) => e.via)).toBe(false);
  });

  // COMMITTED ONLY. The cold-seed's bible entries reach prompts as CONFIRMED,
  // so it reads the bible committed at HEAD, never the work-tree file an agent
  // sharing the folder can hand-edit.
  //
  // FALSIFICATION: reading <folder>/.fleet/kb-canonical.json from disk again in
  // kb-session-prime.ts seeds the uncommitted entries (test 1) and the
  // work-tree-only edit (test 2).
  function writeWorkTreeBible(entries: unknown): void {
    fs.mkdirSync(path.join(bibleTmpDir, '.fleet'), { recursive: true });
    fs.writeFileSync(path.join(bibleTmpDir, '.fleet', 'kb-canonical.json'), JSON.stringify(entries), 'utf-8');
  }

  it('cold KB + an uncommitted work-tree bible: none of its entries are seeded, and the skip is logged with its reason', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeWorkTreeBible([canonicalEntry('hand-made-1'), canonicalEntry('hand-made-2')]);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
      const parsed = JSON.parse(await kbSessionPrime({}));

      expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
      expect(parsed.top_entries.some((e: KBEntry & { via?: string }) => e.via === 'canonical-bible')).toBe(false);
      expect(mockTouch).not.toHaveBeenCalled();
      const logged = errSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(logged).toMatch(/kb_session_prime bible cold-seed skipped: .*no committed copy at HEAD/);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('cold KB + a committed bible with an extra uncommitted work-tree edit: only the committed entries are seeded', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeCanonicalFile([canonicalEntry('c1'), canonicalEntry('c2')]);
    writeWorkTreeBible([canonicalEntry('c1'), canonicalEntry('c2'), canonicalEntry('hand-made-3')]);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
      const parsed = JSON.parse(await kbSessionPrime({}));

      expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'c1', 'c2']);
      const logged = errSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(logged).toMatch(/kb_session_prime bible cold-seed reads the .* committed at HEAD .*differs from it and is ignored/);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('malformed JSON: output identical to today', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeCanonicalFile('{ this is not valid json');

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
    expect(parsed.top_entries.some((e: KBEntry & { via?: string }) => e.via)).toBe(false);
  });

  it('bad shape (not an array, or entries missing required fields): output identical to today', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeCanonicalFile({ not: 'an array' });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
  });

  it('invalid entries within an otherwise-valid array are dropped, valid ones still seed', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    writeCanonicalFile([
      { id: 'bad', title: 'missing summary/symbols/source_files' },
      canonicalEntry('good1'),
    ]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['good1']);
  });

  it('warm KB (>= COLD_KB_MAX live hits): no canonical merge', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a'), entry('b'), entry('c')]));
    writeCanonicalFile([canonicalEntry('c1')]);

    const { kbSessionPrime, COLD_KB_MAX } = await import('../../src/tools/kb-session-prime.js');
    expect(COLD_KB_MAX).toBe(3);
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'b', 'c']);
    expect(parsed.top_entries.some((e: KBEntry & { via?: string }) => e.via)).toBe(false);
  });

  it('dedupes canonical entries already present among live hits by id', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeCanonicalFile([canonicalEntry('a'), canonicalEntry('c1')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'c1']);
  });

  it('caps canonical additions at ADDED_ENTRY_CAP', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    const many = Array.from({ length: 8 }, (_, i) => canonicalEntry('cap' + i));
    writeCanonicalFile(many);

    const { kbSessionPrime, ADDED_ENTRY_CAP } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries).toHaveLength(ADDED_ENTRY_CAP);
  });

  // apra-fleet KB audit 2026-08-11: kb_export has written the v2 envelope
  // ({version, provenance, entries}) since KB-TRUST PHASE 3a, but the cold-seed
  // read path only ever accepted the LEGACY bare array -- and every test above
  // writes a bare array, so nothing caught it. The result was that the
  // cold-start fallback was dead against every bible the current exporter
  // produces: this repo's own .fleet/kb-canonical.json holds 17 CONFIRMED
  // entries that prime could never read. kb_import already accepts both shapes;
  // the read path must too.
  it('accepts the v2 envelope written by kb_export, not just a bare array', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeCanonicalFile({
      version: 2,
      provenance: { commit: 'abc123', branch: 'main', entry_count: 2 },
      entries: [canonicalEntry('v1'), canonicalEntry('v2')],
    });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'v1', 'v2']);
    expect(parsed.top_entries[1].via).toBe('canonical-bible');
    expect(parsed.top_entries[2].via).toBe('canonical-bible');
  });

  // KB audit 2026-08-11, retrieval telemetry: prime() bumps use_count via
  // query() for every LIVE hit, but cold-seed entries are read out of a JSON
  // file and bypassed that entirely -- so an entry delivered to an agent from
  // the bible was invisible to use_count/last_accessed and to
  // kb_stats.retrieval. Since the engine primes without hints, the bible is the
  // ONLY thing it delivers, which is why hit_rate read 0 across six sprints
  // while entries were genuinely being handed out. Delivery is retrieval:
  // touch() records it for the ids that exist in this KB.
  it('records delivery telemetry for the cold-seed entries it returns', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    writeCanonicalFile([canonicalEntry('c1'), canonicalEntry('c2')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({});

    expect(mockTouch).toHaveBeenCalledWith(['c1', 'c2']);
  });

  it('does not touch anything when the cold-seed adds nothing', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a'), entry('b'), entry('c')]));
    writeCanonicalFile([canonicalEntry('c1')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({});

    expect(mockTouch).not.toHaveBeenCalled();
  });

  it('a failing touch never breaks priming -- telemetry is not the product', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    mockTouch.mockRejectedValue(new Error('db locked'));
    writeCanonicalFile([canonicalEntry('c1')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['c1']);
  });

  it('v2 envelope with a non-array entries field: output identical to today', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeCanonicalFile({ version: 2, provenance: {}, entries: 'not-an-array' });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
    expect(parsed.top_entries.some((e: KBEntry & { via?: string }) => e.via)).toBe(false);
  });

  it('prefers canonical entries whose symbols match hint_symbols', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    writeCanonicalFile([
      canonicalEntry('noMatch1'),
      canonicalEntry('matchA', { symbols: ['wantedSymbol'] }),
      canonicalEntry('noMatch2'),
    ]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_symbols: ['wantedSymbol'] }));

    expect(parsed.top_entries[0].id).toBe('matchA');
  });

  it('prefers canonical entries whose source_files match hint_modules', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    writeCanonicalFile([
      canonicalEntry('noMatch1'),
      canonicalEntry('matchB', { source_files: ['src/tools/kb-list.ts'] }),
    ]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({ hint_modules: ['src/tools'] }));

    expect(parsed.top_entries[0].id).toBe('matchB');
  });

  // Anchor resolution for the cold-seed: an explicit in-process anchor wins
  // over the session's own folder; an anchor folder this host cannot see skips
  // the cold-seed silently; with no anchor the session folder (here the server
  // working folder) is used, and one that cannot carry a KB identity refuses.
  describe('cold-seed anchor resolution (kb self)', () => {
    it('an explicit anchor takes precedence over the session working directory', async () => {
      mockPrime.mockResolvedValue(primedContext([entry('a')]));
      writeCanonicalFile([canonicalEntry('c1')]);

      // cwd points somewhere with NO canonical file; the explicit anchor
      // points at bibleTmpDir, which HAS one.
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-prime-empty-'));
      cwdSpy.mockReturnValue(emptyDir);
      try {
        const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
        const parsed = JSON.parse(await kbSessionPrime({}, { folder: bibleTmpDir }));

        expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'c1']);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    it('an anchor folder this host cannot see skips silently -- no fallback to the session working directory', async () => {
      mockPrime.mockResolvedValue(primedContext([entry('a')]));
      // cwd (bibleTmpDir) DOES have a valid canonical file, but the anchor
      // folder below does not exist -- it must not silently fall back to the
      // cwd tier.
      writeCanonicalFile([canonicalEntry('c1')]);

      const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
      const parsed = JSON.parse(await kbSessionPrime({}, { folder: path.join(bibleTmpDir, 'does-not-exist') }));

      expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
      expect(parsed.top_entries.some((e: KBEntry & { via?: string }) => e.via)).toBe(false);
    });

    it('with no anchor, the session working directory (a git repo with an origin) is used', async () => {
      mockPrime.mockResolvedValue(primedContext([entry('a')]));
      writeCanonicalFile([canonicalEntry('c1')]);

      const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
      const parsed = JSON.parse(await kbSessionPrime({}));

      expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'c1']);
    });

    it('with no anchor, a session working directory that is missing refuses with E-SELF-NO-WORKFOLDER', async () => {
      mockPrime.mockResolvedValue(primedContext([entry('a')]));
      writeCanonicalFile([canonicalEntry('c1')]);

      const missingCwd = path.join(bibleTmpDir, 'does-not-exist-cwd');
      cwdSpy.mockReturnValue(missingCwd);

      const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
      await expect(kbSessionPrime({})).rejects.toThrow(/E-SELF-NO-WORKFOLDER.*Remediation:/);
      expect(mockPrime).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// Global-bible cold-seed (T3.5, F9c, D8) -- appended AFTER the existing
// project-bible cold-seed block (design Phasing note). Real node:fs against
// FLEET_DIR (resolved by tests/setup.ts's APRA_FLEET_DATA_DIR override),
// mirroring the sibling canonical-bible describe block's approach rather than
// mocking node:fs globally. Module-singleton pattern (KB learning 989d00c3):
// vi.resetModules() + dynamic import per test, reusing the hoisted mocks
// declared above (mockPrime/mockProjectQuery/mockGlobalQuery/mockContext/
// mockGetProvider/mockGetKbProviders/mockValidateFilePaths).
// ---------------------------------------------------------------------------

describe('kb_session_prime global-bible cold-seed (T3.5, F9c, D8)', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  const globalBibleDir = path.join(FLEET_DIR, 'knowledge', 'global');
  const globalBiblePath = path.join(globalBibleDir, 'kb-canonical-global.json');
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  let emptyCwdDir: string;

  function canonicalEntry(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      type: 'knowledge',
      title: 'Global canonical ' + id,
      summary: 'Global canonical summary for ' + id,
      symbols: [],
      source_files: ['src/fixture.ts'],
      confidence: 'CONFIRMED',
      updated_at: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  function writeGlobalBibleFile(entries: unknown): void {
    fs.mkdirSync(globalBibleDir, { recursive: true });
    fs.writeFileSync(
      globalBiblePath,
      typeof entries === 'string' ? entries : JSON.stringify(entries),
      'utf-8',
    );
  }

  beforeEach(() => {
    vi.resetModules();
    mockPrime.mockReset();
    mockProjectQuery.mockReset();
    mockGlobalQuery.mockReset();
    mockContext.mockReset();
    mockGetProvider.mockReset();
    mockGetKbProviders.mockReset();
    mockValidateFilePaths.mockReset();
    mockTouch.mockReset();
    mockTouch.mockResolvedValue(0);
    mockLiveConfirmedState.mockReset();
    mockLiveConfirmedState.mockReturnValue(new Map<string, boolean>());

    mockGlobalQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });
    mockGetKbProviders.mockResolvedValue({
      project: {
        prime: mockPrime, query: mockProjectQuery, touch: mockTouch,
        getLiveConfirmedState: mockLiveConfirmedState,
      },
      global: { query: mockGlobalQuery },
      projectSlug: 'test',
    });
    mockGetProvider.mockResolvedValue({ context: mockContext });
    mockContext.mockResolvedValue(contextResult([]));
    mockProjectQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });

    // Point the PROJECT-bible cold-seed's cwd tier at a fresh dir with no
    // .fleet/kb-canonical.json, so only the global-bible block is exercised
    // unless a test explicitly writes a project bible file too.
    emptyCwdDir = makeSelfRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-prime-global-cwd-')));
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(emptyCwdDir);

    // Clean slate in case a prior run left the real global bible file behind.
    fs.rmSync(globalBiblePath, { force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    cwdSpy.mockRestore();
    fs.rmSync(emptyCwdDir, { recursive: true, force: true });
    fs.rmSync(globalBiblePath, { force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  it('cold KB + fixture global bible: entries appear via canonical-bible-global below live hits', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeGlobalBibleFile([canonicalEntry('g1'), canonicalEntry('g2')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'g1', 'g2']);
    expect(parsed.top_entries[0].via).toBeUndefined();
    expect(parsed.top_entries[1].via).toBe('canonical-bible-global');
    expect(parsed.top_entries[2].via).toBe('canonical-bible-global');
  });

  // Same v2-envelope gap as the project-bible block above -- the global bible
  // is written by the identical kb_export code path (scope='global').
  it('accepts the v2 envelope written by kb_export, not just a bare array', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeGlobalBibleFile({
      version: 2,
      provenance: { commit: 'abc123', branch: 'main', entry_count: 2 },
      entries: [canonicalEntry('gv1'), canonicalEntry('gv2')],
    });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'gv1', 'gv2']);
    expect(parsed.top_entries[1].via).toBe('canonical-bible-global');
    expect(parsed.top_entries[2].via).toBe('canonical-bible-global');
  });

  it('ordering: live hits > project-bible > global-bible', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));

    const projectFleetDir = path.join(emptyCwdDir, '.fleet');
    fs.mkdirSync(projectFleetDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectFleetDir, 'kb-canonical.json'),
      JSON.stringify([canonicalEntry('p1')]),
      'utf-8',
    );
    commitBible(emptyCwdDir);
    writeGlobalBibleFile([canonicalEntry('g1')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'p1', 'g1']);
    expect(parsed.top_entries[1].via).toBe('canonical-bible');
    expect(parsed.top_entries[2].via).toBe('canonical-bible-global');
  });

  it('absent global bible file: output identical to today (no global merge)', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    // No writeGlobalBibleFile call -- the global bible file does not exist.

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
  });

  it('malformed global bible JSON: degrades to current behavior (hard skip)', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeGlobalBibleFile('{ not valid json');

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
  });

  it('bad shape (not an array): degrades to current behavior', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeGlobalBibleFile({ not: 'an array' });

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a']);
  });

  it('warm session (>= COLD_KB_MAX live hits): no global merge', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a'), entry('b'), entry('c')]));
    writeGlobalBibleFile([canonicalEntry('g1')]);

    const { kbSessionPrime, COLD_KB_MAX } = await import('../../src/tools/kb-session-prime.js');
    expect(COLD_KB_MAX).toBe(3);
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'b', 'c']);
    expect(parsed.top_entries.some((e: KBEntry & { via?: string }) => e.via)).toBe(false);
  });

  it('dedupes global-bible entries already present among live hits by id', async () => {
    mockPrime.mockResolvedValue(primedContext([entry('a')]));
    writeGlobalBibleFile([canonicalEntry('a'), canonicalEntry('g1')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['a', 'g1']);
  });

  it('dedupes global-bible entries already present via the project bible by id', async () => {
    mockPrime.mockResolvedValue(primedContext([]));

    const projectFleetDir = path.join(emptyCwdDir, '.fleet');
    fs.mkdirSync(projectFleetDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectFleetDir, 'kb-canonical.json'),
      JSON.stringify([canonicalEntry('shared')]),
      'utf-8',
    );
    commitBible(emptyCwdDir);
    // Global bible carries the SAME id -- must not duplicate.
    writeGlobalBibleFile([canonicalEntry('shared'), canonicalEntry('g1')]);

    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries.map((e: KBEntry) => e.id)).toEqual(['shared', 'g1']);
    expect(parsed.top_entries[0].via).toBe('canonical-bible');
    expect(parsed.top_entries[1].via).toBe('canonical-bible-global');
  });

  it('caps global-bible additions at ADDED_ENTRY_CAP', async () => {
    mockPrime.mockResolvedValue(primedContext([]));
    const many = Array.from({ length: 8 }, (_, i) => canonicalEntry('gcap' + i));
    writeGlobalBibleFile(many);

    const { kbSessionPrime, ADDED_ENTRY_CAP } = await import('../../src/tools/kb-session-prime.js');
    const parsed = JSON.parse(await kbSessionPrime({}));

    expect(parsed.top_entries).toHaveLength(ADDED_ENTRY_CAP);
  });
});
