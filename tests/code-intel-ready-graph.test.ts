/**
 * readyGraphFor: the provider and repo kb_session_prime's neighbour expansion
 * may query. It must answer null -- so the caller skips, instead of starting
 * a provider child and waiting on it -- whenever a prompt answer is not
 * possible, and must never schedule an index build.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockReadFile = vi.hoisted(() => vi.fn());
const mockGetAgent = vi.hoisted(() => vi.fn());
const mockReadiness = vi.hoisted(() => vi.fn());
const mockEnsureReady = vi.hoisted(() => vi.fn());

vi.mock('fs/promises', () => ({ readFile: mockReadFile }));
vi.mock('../src/services/registry.js', () => ({ getAgent: mockGetAgent }));
vi.mock('../src/tools/code-intelligence-readiness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tools/code-intelligence-readiness.js')>()),
  codeIndexReadiness: mockReadiness,
  ensureGitNexusIndexReady: mockEnsureReady,
}));

import { readyGraphFor, PROVIDERS } from '../src/tools/code-intelligence.js';

beforeEach(() => {
  vi.clearAllMocks();
  mockReadFile.mockResolvedValue('{"provider":"gitnexus"}');
  mockGetAgent.mockReturnValue(undefined);
  mockReadiness.mockReturnValue({ ready: true });
});

describe('readyGraphFor', () => {
  it('returns the configured provider and the session repo when its index is ready', async () => {
    await expect(readyGraphFor({ repo: '/work/repo' })).resolves.toEqual({ provider: PROVIDERS.gitnexus, repo: '/work/repo' });
    expect(mockReadiness).toHaveBeenCalledWith('gitnexus', '/work/repo');
  });

  it('is null when the repo has no ready index, and never schedules a build', async () => {
    mockReadiness.mockReturnValue({ ready: false, state: 'missing' });
    await expect(readyGraphFor({ repo: '/work/repo' })).resolves.toBeNull();
    expect(mockEnsureReady).not.toHaveBeenCalled();
  });

  it('uses the member override and checks that provider\'s index', async () => {
    mockGetAgent.mockReturnValue({ id: 'm1', codeIntelProvider: 'codebase-memory' });
    await expect(readyGraphFor({ repo: '/work/repo', memberId: 'm1' })).resolves.toEqual({
      provider: PROVIDERS['codebase-memory'], repo: '/work/repo',
    });
    expect(mockReadiness).toHaveBeenCalledWith('codebase-memory', '/work/repo');
  });

  it('is null for provider none', async () => {
    mockReadFile.mockResolvedValue('{"provider":"none"}');
    await expect(readyGraphFor({ repo: '/work/repo' })).resolves.toBeNull();
  });

  it('is null for a remote member folder, without probing it', async () => {
    await expect(readyGraphFor({ repo: '/remote/repo', memberId: 'm1', remote: true })).resolves.toBeNull();
    expect(mockReadiness).not.toHaveBeenCalled();
  });
});
