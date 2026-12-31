/**
 * kb_session_prime's graph-neighbour expansion through the REAL readyGraphFor:
 * only the index readiness answer and the KB providers are faked, so these
 * tests fail if prime stops gating on a ready index or stops scoping its
 * lookups to the session repo. (kb-session-prime.test.ts mocks readyGraphFor
 * wholesale and cannot see either.)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

const mockPrime = vi.hoisted(() => vi.fn());
const mockProjectQuery = vi.hoisted(() => vi.fn());
const mockGetKbProviders = vi.hoisted(() => vi.fn());
const mockReadiness = vi.hoisted(() => vi.fn());

vi.mock('../../src/services/knowledge/kb-providers.js', () => ({ getKbProviders: mockGetKbProviders }));
vi.mock('../../src/services/knowledge/path-validation.js', () => ({ validateFilePaths: vi.fn() }));
vi.mock('../../src/tools/code-intelligence-readiness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/tools/code-intelligence-readiness.js')>()),
  codeIndexReadiness: mockReadiness,
}));
// The provider key comes from the code-intelligence config file: gitnexus here.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: (async (p: unknown, ...rest: unknown[]) =>
      typeof p === 'string' && p.endsWith(path.join('code-intelligence', 'config.json'))
        ? '{"provider":"gitnexus"}'
        : (actual.readFile as (...a: unknown[]) => unknown)(p, ...rest)) as typeof actual.readFile,
  };
});

describe('kb_session_prime neighbour expansion readiness gate', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let repoDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockPrime.mockResolvedValue({
      session_warm: true, stale_files: [], top_entries: [], fresh_summaries: [],
      recommended_code_calls: [], token_estimate: 0,
    });
    mockProjectQuery.mockResolvedValue({ results: [], total: 0, l1_only: true });
    mockGetKbProviders.mockResolvedValue({
      project: { prime: mockPrime, query: mockProjectQuery, touch: vi.fn(async () => 0), getLiveConfirmedState: () => new Map() },
      global: { query: vi.fn(async () => ({ results: [], total: 0, l1_only: true })) },
      projectSlug: 'test',
    });
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-prime-gate-'));
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['remote', 'add', 'origin', 'https://example.test/kb-prime-gate.git'], { cwd: repoDir });
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(repoDir);
  }, GIT_HEAVY_TIMEOUT_MS);

  afterEach(() => {
    cwdSpy.mockRestore();
    vi.restoreAllMocks();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }, GIT_HEAVY_TIMEOUT_MS);

  /** Spy every provider's context() so no real provider child can start. */
  async function spyContexts() {
    const { PROVIDERS } = await import('../../src/tools/code-intelligence.js');
    return Object.values(PROVIDERS).map(p =>
      vi.spyOn(p, 'context').mockResolvedValue({ content: [{ type: 'text', text: '{"incoming":{"calls":[]}}' }] }));
  }

  it('makes no provider call when the session repo has no ready index', async () => {
    mockReadiness.mockReturnValue({ ready: false, state: 'missing' });
    const spies = await spyContexts();
    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ hint_symbols: ['a', 'b'] });
    expect(mockReadiness).toHaveBeenCalledWith('gitnexus', repoDir);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('scopes each lookup to the session repo when its index is ready', async () => {
    mockReadiness.mockReturnValue({ ready: true });
    const spies = await spyContexts();
    const { PROVIDERS } = await import('../../src/tools/code-intelligence.js');
    const { kbSessionPrime } = await import('../../src/tools/kb-session-prime.js');
    await kbSessionPrime({ hint_symbols: ['a', 'b'] });
    const gitnexus = spies[Object.keys(PROVIDERS).indexOf('gitnexus')];
    expect(gitnexus.mock.calls.map(c => c[0])).toEqual([
      { name: 'a', repo: repoDir },
      { name: 'b', repo: repoDir },
    ]);
  });
});
