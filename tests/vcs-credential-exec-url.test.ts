// vcs_credential_exec with `url`: the server resolves the member credential git
// uses for that URL, reads that label's helper, reports which credential it
// used (never the token) and refuses label+url together or a URL no
// credential covers. Every command is mocked; no real member, no real token.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry } from './test-helpers.js';
import { addAgent } from '../src/services/registry.js';
import { vcsCredentialExec, vcsCredentialExecSchema } from '../src/tools/vcs-credential-exec.js';
import type { Agent, SSHExecResult, VcsCredentialRecord } from '../src/types.js';

const { mockExecCommand, logs } = vi.hoisted(() => ({
  mockExecCommand: vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>(),
  logs: [] as string[],
}));

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: vi.fn().mockResolvedValue({ ok: true }),
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

vi.mock('../src/utils/log-helpers.js', async (orig) => {
  const real = await orig<typeof import('../src/utils/log-helpers.js')>();
  return { ...real, logLine: (tag: string, msg: string) => { logs.push(`${tag} ${msg}`); } };
});

const TOKENS: Record<string, string> = {
  'azure-devops': 'fake-expired-token',
  orga: 'fake-orga-token',
  orgb: 'fake-orgb-token',
  github: 'fake-github-token',
  bitbucket: 'fake-bitbucket-token',
};

function helperLabel(cmd: string): string | null {
  const m = /\.fleet-git-credential-([A-Za-z0-9_-]+)/.exec(cmd);
  return m ? m[1] : null;
}

function addMember(creds: Record<string, VcsCredentialRecord>, extra: Partial<Agent> = {}): Agent {
  const a = makeTestAgent({ friendlyName: `m-${Math.random().toString(36).slice(2, 8)}`, os: 'linux', vcsCredentials: creds, ...extra });
  addAgent(a);
  return a;
}

const reads = () => mockExecCommand.mock.calls.map(c => String(c[0])).filter(c => !c.includes('GIT_CONFIG_PARAMETERS'));

describe('vcs_credential_exec: url selects the credential', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    logs.length = 0;
    mockExecCommand.mockImplementation(async (cmd: string) => {
      if (!cmd.includes('GIT_CONFIG_PARAMETERS')) {
        const label = helperLabel(cmd);
        const token = label ? TOKENS[label] : undefined;
        return token
          ? { stdout: `protocol=https\nusername=x\npassword=${token}\n`, stderr: '', code: 0 }
          : { stdout: '', stderr: 'no such file', code: 1 };
      }
      return { stdout: 'HTTP 201', stderr: '', code: 0 };
    });
  });
  afterEach(() => restoreRegistry());

  it('schema accepts url', () => {
    expect(vcsCredentialExecSchema.safeParse({ member_name: 'x', url: 'https://github.com/o/r', command: 'c {{vcs_token}}' }).success).toBe(true);
  });

  it('reported case: reads the org-scoped member credential, not the expired provider-named legacy one, and names it', async () => {
    const a = addMember({
      'azure-devops': { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com', expiresAt: '2020-01-01T00:00:00.000Z' },
      orga: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orga', memberScoped: true, expiresAt: '2099-01-01T00:00:00.000Z' },
    });
    const res = await vcsCredentialExec({ member_id: a.id, url: 'https://orga@dev.azure.com/orga/proj/_git/repo', command: "curl -u ':{{vcs_token_inline}}' x" });
    const sc = res.structuredContent;
    expect(sc).toMatchObject({
      ok: true, reason: 'ok', credentialLabel: 'orga', credentialScopeUrl: 'https://dev.azure.com/orga',
      credentialProvider: 'azure-devops', credentialMemberScoped: true, credentialExpiresAt: '2099-01-01T00:00:00.000Z',
      credentialResolvedBy: 'url', requestedUrl: 'https://dev.azure.com/orga/proj/_git/repo',
    });
    expect(reads()[0]).toContain(`.fleet-git-credential-orga.${a.id}`);
    expect(String(mockExecCommand.mock.calls[1][0])).toContain('fake-orga-token');
    expect(res.text).toContain("label 'orga' (scope https://dev.azure.com/orga, member-scoped, expires 2099-01-01T00:00:00.000Z)");
    const line = logs.find(l => l.startsWith('vcs_credential_exec'))!;
    expect(line).toContain("label 'orga'");
    expect(line).toContain('via=url');
    for (const t of Object.values(TOKENS)) {
      expect(JSON.stringify(res)).not.toContain(t);
      expect(logs.join('\n')).not.toContain(t);
    }
  });

  it('two Azure DevOps orgs on one host: each URL reads its own org credential', async () => {
    const a = addMember({
      orga: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orga', memberScoped: true },
      orgb: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orgb', memberScoped: true },
    });
    for (const org of ['orga', 'orgb']) {
      mockExecCommand.mockClear();
      const res = await vcsCredentialExec({ member_id: a.id, url: `git@ssh.dev.azure.com:v3/${org}/proj/repo`, command: 'c {{vcs_token}}' });
      expect(res.structuredContent.credentialLabel).toBe(org);
      expect(String(mockExecCommand.mock.calls[1][0])).toContain(`fake-${org}-token`);
    }
  });

  it('GitHub and Bitbucket URLs of one member read their own provider credential', async () => {
    const a = addMember({
      github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true },
      bitbucket: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true },
    });
    const gh = await vcsCredentialExec({ member_id: a.id, url: 'https://github.com/o/code.git', command: 'c {{vcs_token}}' });
    const bb = await vcsCredentialExec({ member_id: a.id, url: 'git@bitbucket.org:ws/beads.git', command: 'c {{vcs_token}}' });
    expect(gh.structuredContent).toMatchObject({ credentialLabel: 'github', credentialProvider: 'github' });
    expect(bb.structuredContent).toMatchObject({ credentialLabel: 'bitbucket', credentialProvider: 'bitbucket' });
  });

  it('refuses label and url together; nothing runs', async () => {
    const a = addMember({ github: { provider: 'github', scopeUrl: 'https://github.com', memberScoped: true } });
    const res = await vcsCredentialExec({ member_id: a.id, label: 'github', url: 'https://github.com/o/r', command: 'c {{vcs_token}}' });
    expect(res.structuredContent).toMatchObject({ ok: false, reason: 'invalid_arguments' });
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('no covering credential: refused with the fix, nothing runs, the URL userinfo is never echoed', async () => {
    const a = addMember({ orga: { provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orga', memberScoped: true } });
    const res = await vcsCredentialExec({ member_id: a.id, url: 'https://user:fake-url-secret@dev.azure.com/orgc/p/_git/r', command: 'c {{vcs_token}}' });
    expect(res.structuredContent).toMatchObject({ ok: false, reason: 'no_matching_credential', credentialResolvedBy: 'url', requestedUrl: 'https://dev.azure.com/orgc/p/_git/r' });
    expect(res.structuredContent.credentialFix).toBe(`provision_vcs_auth(member_name="${a.friendlyName}", provider="azure-devops", label="orgc", scope_url="https://dev.azure.com/orgc", ...)`);
    expect(res.text).toContain("label 'orga' (scope https://dev.azure.com/orga, member-scoped, no recorded expiry): its scope does not cover this URL");
    expect(JSON.stringify(res)).not.toContain('fake-url-secret');
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it('an unreadable resolved credential names the URL, label, scope, expiry and the provision_vcs_auth fix', async () => {
    const a = addMember({ 'gh-contoso': { provider: 'github', scopeUrl: 'https://github.com/contoso', memberScoped: true, expiresAt: '2020-01-01T00:00:00.000Z' } });
    const res = await vcsCredentialExec({ member_id: a.id, url: 'https://github.com/contoso/app.git', command: 'c {{vcs_token}}' });
    expect(res.structuredContent.reason).toBe('credential_read_failed');
    expect(res.text).toContain("label 'gh-contoso' (scope https://github.com/contoso, member-scoped, EXPIRED 2020-01-01T00:00:00.000Z) chosen for https://github.com/contoso/app.git");
    expect(res.text).toContain(`Fix: provision_vcs_auth(member_name="${a.friendlyName}", provider="github", label="gh-contoso", scope_url="https://github.com/contoso", ...)`);
  });

  it('back-compat: label keeps working and now reports the recorded credential', async () => {
    const a = addMember({ bitbucket: { provider: 'bitbucket', scopeUrl: 'https://bitbucket.org', memberScoped: true } });
    const res = await vcsCredentialExec({ member_id: a.id, label: 'bitbucket', command: 'c {{vcs_token}}' });
    expect(res.structuredContent).toMatchObject({ ok: true, credentialLabel: 'bitbucket', credentialResolvedBy: 'label', credentialScopeUrl: 'https://bitbucket.org', credentialMemberScoped: true, requestedUrl: null, credentialFix: null });
  });
});
