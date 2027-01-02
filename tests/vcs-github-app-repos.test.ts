// A member's git_repos may hold full addresses and repositories of other
// hosts; the GitHub App takes owner/name only. fetch is stubbed: nothing is
// minted, and the request body shows which repositories would be asked for.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import type { Agent } from '../src/types.js';

vi.mock('../src/services/registry.js', () => ({ getAllAgents: () => [], getAgent: () => undefined }));
vi.mock('../src/services/git-config.js', () => ({
  getGitHubApp: () => ({ appId: '1', privateKeyPath: 'unused.pem', installationId: 2, createdAt: '2026-01-01T00:00:00Z' }),
}));
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
vi.mock('../src/services/github-app-key.js', () => ({ loadAppPrivateKey: async () => privateKey }));

import { githubProvider } from '../src/services/vcs/github.js';
import { LinuxCommands } from '../src/os/linux.js';

const fetchMock = vi.fn();

async function deploy(gitRepos: string[] | undefined, repos?: string[]) {
  const agent = {
    id: 'm-a', friendlyName: 'member-a', agentType: 'remote', host: 'build.example', port: 22, username: 'ci', authType: 'key',
    workFolder: '/home/ci/a', createdAt: '2026-01-01T00:00:00Z', gitAccess: 'push', gitRepos,
  } as Agent;
  const exec = vi.fn(async () => '');
  const result = await githubProvider.deploy(agent, new LinuxCommands(), exec, { type: 'github-app', repos, ghLogin: false }, 'github', 'https://github.com');
  const asked = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).repositories);
  return { result, asked, exec };
}

describe('GitHub App sign-in: repository list', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, status: 201, json: async () => ({ token: 'ghs_made_up', expires_at: '2030-01-01T00:00:00Z' }) });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    'acme/widgets',
    'https://github.com/acme/widgets',
    'https://github.com/acme/widgets.git',
    'git@github.com:acme/widgets.git',
    'ssh://git@github.com/acme/widgets.git',
  ])('accepts %s', async (entry) => {
    const { result, asked } = await deploy([entry]);
    expect(result.success).toBe(true);
    expect(asked).toEqual([['widgets']]);
    expect(result.metadata?.repos).toBe('acme/widgets');
  });

  it('asks once for a repository listed in both forms', async () => {
    const { result, asked } = await deploy(['Acme/widgets', 'https://github.com/acme/widgets']);
    expect(result.success).toBe(true);
    expect(asked).toEqual([['widgets']]);
  });

  it('accepts a full address in an explicit repos argument', async () => {
    const { asked } = await deploy(['acme/other'], ['https://github.com/acme/widgets']);
    expect(asked).toEqual([['widgets']]);
  });

  it('leaves out an address on another host and names it, without its token', async () => {
    const { result, asked } = await deploy(['acme/widgets', 'https://user:made-up-token@bitbucket.org/acme/gadgets.git']);
    expect(asked).toEqual([['widgets']]);
    expect(result.success).toBe(true);
    expect(result.message).toContain('bitbucket.org/acme/gadgets');
    expect(JSON.stringify(result)).not.toContain('made-up-token');
  });

  it('never mints when no entry is on github.com (an empty list would grant every repository)', async () => {
    const { result, exec } = await deploy(['https://bitbucket.org/acme/gadgets']);
    expect(result.success).toBe(false);
    expect(result.message).toContain('bitbucket.org/acme/gadgets');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it.each(['widgets', 'https://github.com/acme', 'acme/widgets/extra', ''])('still refuses %j', async (entry) => {
    const { result } = await deploy(['acme/widgets', entry]);
    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid repo name format');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps "*" as the explicit grant of every repository', async () => {
    const { result, asked } = await deploy(['*']);
    expect(result.success).toBe(true);
    expect(asked).toEqual([undefined]);
  });
});
