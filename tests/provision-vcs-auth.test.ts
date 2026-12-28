import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, FLEET_DIR, tokenInSignInWrite } from './test-helpers.js';
import { addAgent, getAgent } from '../src/services/registry.js';
import { credentialSet, credentialDelete, readGitSecretNames, credentialDataDir } from '../src/services/credential-store.js';
import { encryptPassword } from '../src/utils/crypto.js';
import { provisionVcsAuth } from '../src/tools/provision-vcs-auth.js';
import { githubProvider } from '../src/services/vcs/github.js';
import { vcsGitEnvPrefix } from '../src/services/vcs-git-env.js';
import type { SSHExecResult } from '../src/types.js';
const GIT_CONFIG_PATH = path.join(FLEET_DIR, 'git-config.json');

const mockCollectOobApiKey = vi.fn<(memberName: string, toolName: string, opts?: any) => Promise<{ password?: string; fallback?: string }>>();

vi.mock('../src/services/auth-socket.js', () => ({
  collectOobApiKey: (memberName: string, toolName: string, opts?: any) => mockCollectOobApiKey(memberName, toolName, opts),
}));

const mockExecCommand = vi.fn<(cmd: string, timeout?: number) => Promise<SSHExecResult>>();
const mockTestConnection = vi.fn<() => Promise<{ ok: boolean; latencyMs: number; error?: string }>>();

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: () => ({
    execCommand: mockExecCommand,
    testConnection: mockTestConnection,
    transferFiles: vi.fn(),
    close: vi.fn(),
  }),
}));

vi.mock('../src/services/github-app.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/github-app.js')>('../src/services/github-app.js');
  return {
    ...actual,
    mintGitToken: vi.fn(),
    loadPrivateKey: vi.fn().mockReturnValue('-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----'),
  };
});

import { mintGitToken } from '../src/services/github-app.js';
const mockMint = vi.mocked(mintGitToken);

let gitConfigBackup: string | null = null;

function setGitHubAppConfig(): void {
  const config = {
    version: '1.0',
    github: { appId: '123', privateKeyPath: '/tmp/test.pem', installationId: 999, createdAt: '2026-01-01T00:00:00Z' },
  };
  fs.writeFileSync(GIT_CONFIG_PATH, JSON.stringify(config, null, 2));
}

describe('provisionVcsAuth', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockCollectOobApiKey.mockResolvedValue({ fallback: '[FAIL] OOB cancelled in test.' });
    if (fs.existsSync(GIT_CONFIG_PATH)) {
      gitConfigBackup = fs.readFileSync(GIT_CONFIG_PATH, 'utf-8');
    }
  });

  afterEach(() => {
    restoreRegistry();
    if (gitConfigBackup !== null) {
      fs.writeFileSync(GIT_CONFIG_PATH, gitConfigBackup);
      gitConfigBackup = null;
    } else if (fs.existsSync(GIT_CONFIG_PATH)) {
      fs.unlinkSync(GIT_CONFIG_PATH);
    }
  });

  it('returns not found for invalid member ID', async () => {
    const { text: result } = await provisionVcsAuth({ member_id: 'nonexistent', provider: 'github' });
    expect(result).toContain('not found');
  });

  it('fails when member is offline', async () => {
    const member = makeTestAgent({ friendlyName: 'offline' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: false, latencyMs: 0, error: 'Timeout' });

    const { text: result, structuredContent } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket',
      email: 'a@b.com', api_token: 'tok', workspace: 'ws',
    });
    expect(result).toContain('[FAIL]');
    expect(result).toContain('offline');
    // apra-fleet-e7qd split: the human-readable cause must also reach the
    // structured result, not only the rendered text -- a caller reading only
    // structuredContent previously saw nothing but reason: 'member_offline'.
    expect(structuredContent.reason).toBe('member_offline');
    expect(structuredContent.message).toContain('offline');
    expect(structuredContent.message).not.toContain('[FAIL]');
  });

  // --- Bitbucket ---

  it('bitbucket: OOB cancellation returns error when api_token is absent', async () => {
    const member = makeTestAgent({ friendlyName: 'bb-missing' });
    addAgent(member);
    const { text: result } = await provisionVcsAuth({ member_id: member.id, provider: 'bitbucket' });
    expect(result).toContain('[FAIL]');
  });

  it('bitbucket: deploys credentials successfully', async () => {
    const member = makeTestAgent({ friendlyName: 'bb-ok' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket',
      email: 'dev@co.com', api_token: 'ATBB_xyz', workspace: 'my-ws',
    });
    expect(result).toContain('[OK]');
    expect(result).toContain('Bitbucket');
    expect(result).toContain('my-ws');
  });

  // --- Azure DevOps ---

  it('azure-devops: OOB cancellation returns error when pat is absent', async () => {
    const member = makeTestAgent({ friendlyName: 'az-missing' });
    addAgent(member);
    const { text: result } = await provisionVcsAuth({ member_id: member.id, provider: 'azure-devops' });
    expect(result).toContain('[FAIL]');
  });

  it('azure-devops: deploys credentials successfully', async () => {
    const member = makeTestAgent({ friendlyName: 'az-ok' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', pat: 'az-pat-999',
    });
    expect(result).toContain('[OK]');
    expect(result).toContain('Azure DevOps');
    // apra-fleet-5co8.43: this member has no gitRepos and only an org-level
    // scope_url, so testConnectivity() cannot derive a concrete repo and
    // skips -- the user-facing "Verification:" line must render that
    // distinctly (the [SKIP] marker, driven by the `skipped` field), never as a
    // bare passing check that merely happens to mention "Skipped" in its
    // message text.
    expect(result).toMatch(/Verification: \[SKIP\] Skipped:/);
    expect(result).not.toMatch(/Verification: git ls-remote/);
  });

  // apra-fleet-5co8.5.4: azure-devops exposes no API to read a PAT's expiry
  // back, so a caller that omits pat_expires_at must leave the registry
  // exactly as it was before apra-fleet-5co8.5.1 added expiry propagation --
  // same shape as the bitbucket "persists vcsProvider without expiresAt"
  // case above, but pinned for azure-devops specifically since (unlike
  // bitbucket) this provider DOES support an expiry and the omitted-vs-unset
  // distinction (deployResult.metadata?.expiresAt undefined, never an
  // "undefined" string or a stale prior value) matters here.
  it('azure-devops: no-expiry provisioning leaves vcsTokenExpiresAt unset in the registry', async () => {
    const member = makeTestAgent({ friendlyName: 'az-no-expiry' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', pat: 'az-pat-999',
    });

    expect(result).toContain('[OK]');
    const updated = getAgent(member.id)!;
    expect(updated.vcsProvider).toBe('azure-devops');
    expect(updated.vcsTokenExpiresAt).toBeUndefined();
  });

  // apra-fleet-5co8.5.1: tool-registry hands the MCP payload to
  // provisionVcsAuth() with an `as any` cast, so the zod refine on
  // pat_expires_at is not the only line of defence -- buildCredentials must
  // also refuse an unparseable expiry rather than let it silently reach
  // vcsTokenExpiresAt and permanently silence checkVcsTokenExpiry's warning.
  it('azure-devops: rejects an unparseable pat_expires_at before deploying', async () => {
    const member = makeTestAgent({ friendlyName: 'az-bad-expiry' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', pat: 'az-pat-999',
      pat_expires_at: 'whenever',
    } as any);
    expect(result).toContain('[FAIL]');
    expect(result).toContain('pat_expires_at');
    expect(getAgent(member.id)!.vcsTokenExpiresAt).toBeUndefined();
  });

  it('azure-devops: records a valid pat_expires_at in the member registry', async () => {
    const member = makeTestAgent({ friendlyName: 'az-expiry' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', pat: 'az-pat-999',
      pat_expires_at: '2027-08-20T00:00:00Z',
    });
    expect(result).toContain('[OK]');
    expect(getAgent(member.id)!.vcsTokenExpiresAt).toBe('2027-08-20T00:00:00Z');
    expect(getAgent(member.id)!.vcsProvider).toBe('azure-devops');
  });

  it('azure-devops: accepts token field as alias for pat', async () => {
    const member = makeTestAgent({ friendlyName: 'az-alias' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', token: 'az-pat-via-token',
    });
    expect(result).toContain('[OK]');
  });

  // --- GitHub ---

  it('github: pat mode deploys successfully', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-pat' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_testtoken123',
    });
    expect(result).toContain('[OK]');
    expect(result).toContain('PAT');
  });

  it('github: pat mode OOB cancellation returns error when token is absent', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-pat-notoken' });
    addAgent(member);
    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'github', github_mode: 'pat',
    });
    expect(result).toContain('[FAIL]');
  });

  it('github: github-app mode deploy failure (no repos) surfaces the cause in structuredContent.message', async () => {
    // apra-fleet-e7qd split: previously the caller only got reason:
    // 'deploy_failed' in structuredContent -- the actual cause
    // ("No repos specified and none on agent config.", from
    // src/services/vcs/github.ts) reached only the rendered `text`.
    const member = makeTestAgent({ friendlyName: 'gh-app-norepos', gitAccess: 'push' });
    addAgent(member);
    setGitHubAppConfig();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result, structuredContent } = await provisionVcsAuth({
      member_id: member.id, provider: 'github',
    });
    expect(result).toContain('[FAIL]');
    expect(structuredContent.ok).toBe(false);
    expect(structuredContent.reason).toBe('deploy_failed');
    expect(structuredContent.message).toBe('No repos specified and none on agent config.');
  });

  it('github: github-app mode with no App configured is app_not_configured and leaves the existing credential, its record and its expiry timer alone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      setGitHubAppConfig();
      const member = makeTestAgent({ friendlyName: 'gh-no-app', gitAccess: 'push', gitRepos: ['Org/repo'] });
      addAgent(member);
      mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
      mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
      mockMint.mockResolvedValue({ token: 'ghs_abcdef', expiresAt: new Date(Date.now() + 3600_000).toISOString() });
      await provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'github-app' });
      const before = getAgent(member.id);
      const timers = vi.getTimerCount();
      expect(timers).toBeGreaterThan(0);

      fs.unlinkSync(GIT_CONFIG_PATH);
      mockExecCommand.mockClear();
      const { text, structuredContent } = await provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'github-app' });

      expect(structuredContent.ok).toBe(false);
      expect(structuredContent.reason).toBe('app_not_configured');
      expect(text).toContain('setup_git_app');
      expect(mockExecCommand).not.toHaveBeenCalled();
      expect(getAgent(member.id)).toEqual(before);
      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('github: a damaged git-config.json is deploy_threw, not a missing App', async () => {
    fs.writeFileSync(GIT_CONFIG_PATH, '{ not json');
    const member = makeTestAgent({ friendlyName: 'gh-damaged-config', gitAccess: 'push', gitRepos: ['Org/repo'] });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const { structuredContent } = await provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'github-app' });
    expect(structuredContent.ok).toBe(false);
    expect(structuredContent.reason).toBe('deploy_threw');
  });

  it('github: a failed mint with an App configured stays deploy_failed', async () => {
    setGitHubAppConfig();
    const member = makeTestAgent({ friendlyName: 'gh-mint-fails', gitAccess: 'push', gitRepos: ['Org/repo'] });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    mockMint.mockRejectedValueOnce(new Error('422'));
    const { structuredContent } = await provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'github-app' });
    expect(structuredContent.reason).toBe('deploy_failed');
  });

  it('github: github-app mode deploys successfully', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-app', gitAccess: 'push', gitRepos: ['Org/Repo'] });
    addAgent(member);
    setGitHubAppConfig();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockMint.mockResolvedValue({ token: 'ghs_minted123', expiresAt: '2026-03-04T12:00:00Z' });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result, structuredContent } = await provisionVcsAuth({
      member_id: member.id, provider: 'github',
    });
    expect(result).toContain('[OK]');
    expect(result).toContain('GitHub App');
    // An ok result carries no message -- the field is reserved for the
    // failure cause (structuredContent.reason already covers success detail).
    expect(structuredContent.message).toBeNull();
    expect(result).toContain('ghs_****');
    expect(result).not.toContain('ghs_minted123');
  });

  // --- Token expiry persistence ---

  it('github-app: persists vcsProvider and vcsTokenExpiresAt in registry after deploy', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-expiry', gitAccess: 'push', gitRepos: ['Org/Repo'] });
    addAgent(member);
    setGitHubAppConfig();
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockMint.mockResolvedValue({ token: 'ghs_mint999', expiresAt: '2026-03-24T12:00:00Z' });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({ member_id: member.id, provider: 'github' });

    const updated = getAgent(member.id)!;
    expect(updated.vcsProvider).toBe('github');
    expect(updated.vcsTokenExpiresAt).toBe('2026-03-24T12:00:00Z');
  });

  it('bitbucket: persists vcsProvider without expiresAt (no expiry for API tokens)', async () => {
    const member = makeTestAgent({ friendlyName: 'bb-expiry' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket',
      email: 'dev@co.com', api_token: 'ATBB_xyz', workspace: 'ws',
    });

    const updated = getAgent(member.id)!;
    expect(updated.vcsProvider).toBe('bitbucket');
    expect(updated.vcsTokenExpiresAt).toBeUndefined();
  });

  // Regression for the credential-cleanup label/scopeUrl bug: the exact
  // label/scopeUrl actually used to deploy must be persisted on the agent
  // record so a later cleanup timer (credential-cleanup.ts) revokes the SAME
  // credential entry, not an unlabeled/default-host guess.
  it('github: persists the deploy label and scopeUrl (default) on the agent record', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-label-default' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_testtoken123',
    });

    const updated = getAgent(member.id)!;
    expect(updated.vcsCredentialLabel).toBe('github');
    expect(updated.vcsCredentialScopeUrl).toBe('https://github.com');
  });

  it('github: persists a custom label and scope_url exactly as supplied', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-label-custom' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_testtoken123',
      label: 'work-github', scope_url: 'https://github.com/my-org',
    });

    const updated = getAgent(member.id)!;
    expect(updated.vcsCredentialLabel).toBe('work-github');
    expect(updated.vcsCredentialScopeUrl).toBe('https://github.com/my-org');
  });

  // A member holds one credential PER LABEL (src/services/vcs-credential-record.ts):
  // provisioning label-b must leave label-a's credential alone -- revoking it
  // (as releases that tracked a single label did) deleted label-a's helper
  // file, so a later read of label-a failed with exit 127.
  it('github: provisioning a different label keeps the first label and issues no revoke for it', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-two-labels' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_token_a', label: 'label-a',
    });
    mockExecCommand.mockClear();

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_token_b', label: 'label-b',
    });

    const execCmds = mockExecCommand.mock.calls.map(c => String(c[0]));
    expect(execCmds.some(cmd => cmd.includes('fleet-git-credential-label-a'))).toBe(false);

    const updated = getAgent(member.id)!;
    expect(updated.vcsCredentialLabel).toBe('label-b');
    expect(Object.keys(updated.vcsCredentials ?? {})).toEqual(['label-a', 'label-b']);
  });

  // Same-label re-provision is a plain refresh (gitCredentialHelperWrite's
  // --replace-all overwrites the existing entry in place) -- it must NOT
  // trigger a superseded-credential revoke against itself.
  it('github: same-label re-provision does not revoke its own just-deployed credential', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-refresh' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_token_v1', label: 'stable-label',
    });
    mockExecCommand.mockClear();

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_token_v2', label: 'stable-label',
    });

    const execCmds = mockExecCommand.mock.calls.map(c => String(c[0]));
    // No `rm -f`/`Remove-Item` style revoke command targeting stable-label's
    // own file should appear -- only the legacy-migration remove (unlabeled)
    // and the fresh write.
    expect(execCmds.filter(cmd => cmd.includes('fleet-git-credential-stable-label') && (cmd.startsWith('rm -f') || cmd.startsWith('Remove-Item'))).length).toBe(0);
  });

  // --- legacy-migration step must never drop a live credential registration ---
  //
  // Regression for the live 2026-09-11 fleet-lin-dev1 failure. The
  // legacy-migration step that runs BEFORE every deploy used to call
  // gitCredentialHelperRemove(host) with no label, which emits
  // `git config --global --unset-all credential.https://<host>.helper`. That
  // key is HOST-scoped, not label-scoped, so it dropped the registration of
  // whatever credential was currently live -- and because it ran before the
  // deploy, any failure in between left the member with a fresh credential
  // FILE on disk but no git-config registration ("could not read Username"
  // while the token was still valid). Scoping that call to the label would NOT
  // have helped: every variant unsets the same host-scoped key. The step now
  // removes only the legacy unlabeled FILE and touches no git config.

  it('github: the pre-deploy legacy migration never unsets the git-config credential helper key', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-legacy-migration' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_first_ever', label: 'only-label',
    });

    const execCmds = mockExecCommand.mock.calls.map(c => String(c[0]));
    expect(execCmds.some(cmd => cmd.includes('--unset-all'))).toBe(false);
    // ...but the legacy UNLABELED credential file is still cleaned up, so a
    // pre-label install does not keep an orphaned, still-valid token on disk.
    expect(
      execCmds.some(cmd =>
        /\.fleet-git-credential(\.bat)?"/.test(cmd) && (cmd.includes('rm -f') || cmd.includes('Remove-Item'))),
    ).toBe(true);
  });

  it('github: a live credential registration survives a same-label refresh (no --unset-all)', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-registration-survives' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_v1', label: 'live-label',
    });
    mockExecCommand.mockClear();

    await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: 'ghp_v2', label: 'live-label',
    });

    const execCmds = mockExecCommand.mock.calls.map(c => String(c[0]));
    // A plain refresh fires no supersession revoke and touches no git config:
    // the helper file is overwritten in place, and git finds it through the
    // dispatch environment, which still names it.
    expect(execCmds.some(cmd => cmd.includes('--unset-all') || cmd.includes('git config'))).toBe(false);
    expect(execCmds.some(cmd => cmd.includes(`.fleet-git-credential-live-label.${member.id}`))).toBe(true);
    expect(vcsGitEnvPrefix(getAgent(member.id)!)).toContain(`.fleet-git-credential-live-label.${member.id}`);
  });

  // --- {{secret.NAME}} token resolution ---

  it('does not use a secret whose network policy is deny, and sends nothing to the member', async () => {
    credentialSet('GH_DENY', 'ghp_never_sent', false, 'deny');
    const agent = makeTestAgent({ friendlyName: 'deny-box' });
    addAgent(agent);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 1 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    try {
      const said = JSON.stringify(await provisionVcsAuth({ member_id: agent.id, provider: 'github', github_mode: 'pat', token: '{{secret.GH_DENY}}' } as any));
      expect(said).toContain('network_policy deny');
      expect(said).not.toContain('ghp_never_sent');
      expect(mockExecCommand.mock.calls.flat().join('\n')).not.toContain('ghp_never_sent');
      expect(getAgent(agent.id)?.vcsCredentials).toBeUndefined();
    } finally { credentialDelete('GH_DENY'); }
  });

  it('resolves {{secret.NAME}} token in github pat token field', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-secret-token' });
    addAgent(member);
    credentialSet('GH_PAT', 'ghp_resolved_token', { network_policy: 'allow' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: '{{secret.GH_PAT}}',
    });
    expect(result).toContain('[OK]');
    credentialDelete('GH_PAT');
  });

  it.each(['secret', 'secure'])('a value with dollar signs is written unchanged ({{%s.NAME}})', async (kind) => {
    const member = makeTestAgent({ friendlyName: 'gh-dollar-token', os: 'linux' });
    addAgent(member);
    credentialSet('GH_PAT', 'a$$b$&c$`d$1e$', { network_policy: 'allow' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    await provisionVcsAuth({ member_id: member.id, provider: 'github', github_mode: 'pat', token: `{{${kind}.GH_PAT}}` });
    expect(mockExecCommand.mock.calls.some(([cmd]) => tokenInSignInWrite(cmd as string) === 'a$$b$&c$`d$1e$')).toBe(true);
    credentialDelete('GH_PAT');
  });

  it('returns error when {{secret.NAME}} token is missing in github pat field', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-missing-secret' });
    addAgent(member);

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: '{{secret.MISSING_CRED}}',
    });
    expect(result).toContain('[FAIL]');
    expect(result).toContain('MISSING_CRED');
    expect(result).toContain('not found');
  });

  it('resolves {{secret.NAME}} token in bitbucket api_token field', async () => {
    const member = makeTestAgent({ friendlyName: 'bb-secret-token' });
    addAgent(member);
    credentialSet('BB_TOKEN', 'ATBB_secret_value', { network_policy: 'allow' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket',
      email: 'dev@co.com', api_token: '{{secret.BB_TOKEN}}', workspace: 'ws',
    });
    expect(result).toContain('[OK]');
    credentialDelete('BB_TOKEN');
  });

  it('resolves {{secret.NAME}} token in azure-devops pat field', async () => {
    const member = makeTestAgent({ friendlyName: 'az-secret-token' });
    addAgent(member);
    credentialSet('AZ_PAT', 'az_resolved_pat', { network_policy: 'allow' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', pat: '{{secret.AZ_PAT}}',
    });
    expect(result).toContain('[OK]');
    credentialDelete('AZ_PAT');
  });

  it('records the {{secret.NAME}} name on the label (never the value), so the cloud upload keeps that secret local; a literal token records none', async () => {
    const member = makeTestAgent({ friendlyName: 'az-secret-name' });
    addAgent(member);
    credentialSet('AZ_PAT_REC', 'az_pat_value_sentinel', { network_policy: 'allow' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', pat: '{{secret.AZ_PAT_REC}}', label: 'az',
    });
    expect(result).toContain('[OK]');
    const rec = getAgent(member.id)!.vcsCredentials!.az;
    expect(rec.secretNames).toEqual(['AZ_PAT_REC']);
    expect(readGitSecretNames()).toContain('AZ_PAT_REC');
    expect(JSON.stringify(getAgent(member.id))).not.toContain('az_pat_value_sentinel');

    await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg', pat: 'az_literal_pat', label: 'az',
    });
    expect(getAgent(member.id)!.vcsCredentials!.az.secretNames).toBeUndefined();
    credentialDelete('AZ_PAT_REC');
  });

  it('a device that never joined: an unreadable git-backing name list never fails provisioning and logs nothing about it', async () => {
    const member = makeTestAgent({ friendlyName: 'az-unreadable-names' });
    addAgent(member);
    credentialSet('AZ_PAT_UNREADABLE', 'az_pat_value', { network_policy: 'allow' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const namesFile = path.join(credentialDataDir(), 'git-secret-names.json');
    expect(fs.existsSync(path.join(credentialDataDir(), 'install-id'))).toBe(false);
    const err = vi.spyOn(console, 'error');
    try {
      for (const make of [() => fs.writeFileSync(namesFile, '{not json'), () => fs.mkdirSync(namesFile)]) {
        make();
        err.mockClear();
        const { text: result } = await provisionVcsAuth({
          member_id: member.id, provider: 'azure-devops',
          org_url: 'https://dev.azure.com/myorg', pat: '{{secret.AZ_PAT_UNREADABLE}}', label: 'az',
        });
        expect(result).toContain('[OK]');
        expect(result).not.toMatch(/cloud|git-backing/i);
        expect(getAgent(member.id)!.vcsCredentials!.az.secretNames).toEqual(['AZ_PAT_UNREADABLE']);
        const lines = err.mock.calls.map((c) => String(c[0]));
        expect(lines.filter((l) => /git-backing|cloud|\[fleet:warn\]/i.test(l))).toEqual([]);
        fs.rmSync(namesFile, { recursive: true, force: true });
      }
    } finally {
      err.mockRestore();
      fs.rmSync(namesFile, { recursive: true, force: true });
      credentialDelete('AZ_PAT_UNREADABLE');
    }
  });

  it('resolves a legacy {{secure.NAME}} token in github pat field and appends a deprecation warning', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-legacy-token' });
    addAgent(member);
    credentialSet('GH_LEGACY_PAT', 'ghp_legacy_token', { network_policy: 'allow' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'github',
      github_mode: 'pat', token: '{{secure.GH_LEGACY_PAT}}',
    });
    expect(result).toContain('[OK]');
    expect(result).toContain('[deprecated]');
    expect(result).toContain('secure.GH_LEGACY_PAT');
    expect(result).toContain('secret.GH_LEGACY_PAT');
    credentialDelete('GH_LEGACY_PAT');
  });

  // --- OOB fallback tests ---

  it('github: pat mode prompts OOB when token is absent', async () => {
    const member = makeTestAgent({ friendlyName: 'gh-oob' });
    addAgent(member);
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encryptPassword('ghp_oob_collected') });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'github', github_mode: 'pat',
    });
    expect(result).toContain('[OK]');
    expect(mockCollectOobApiKey).toHaveBeenCalledWith(
      'gh-oob', 'provision_vcs_auth',
      expect.objectContaining({ prompt: 'Enter GitHub personal access token for gh-oob' }),
    );
  });

  it('bitbucket: prompts OOB when api_token is absent', async () => {
    const member = makeTestAgent({ friendlyName: 'bb-oob' });
    addAgent(member);
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encryptPassword('ATBB_oob_token') });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket',
      email: 'dev@co.com', workspace: 'my-ws',
    });
    expect(result).toContain('[OK]');
    expect(mockCollectOobApiKey).toHaveBeenCalledWith(
      'bb-oob', 'provision_vcs_auth',
      expect.objectContaining({ prompt: 'Enter Bitbucket API token for bb-oob' }),
    );
  });

  it('azure-devops: prompts OOB when pat is absent', async () => {
    const member = makeTestAgent({ friendlyName: 'az-oob' });
    addAgent(member);
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encryptPassword('az_oob_pat') });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops',
      org_url: 'https://dev.azure.com/myorg',
    });
    expect(result).toContain('[OK]');
    expect(mockCollectOobApiKey).toHaveBeenCalledWith(
      'az-oob', 'provision_vcs_auth',
      expect.objectContaining({ prompt: 'Enter Azure DevOps personal access token for az-oob' }),
    );
  });

  it('reports deploy failure from provider', async () => {
    const member = makeTestAgent({ friendlyName: 'deploy-fail' });
    addAgent(member);
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockRejectedValue(new Error('permission denied'));

    const { text: result } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket',
      email: 'a@b.com', api_token: 'tok', workspace: 'ws',
    });
    expect(result).toContain('[FAIL]');
    expect(result).toContain('permission denied');
  });

  // --- provider deploy() metadata allowlist filter (apra-fleet-3swo.59 / .62) ---
  //
  // provision-vcs-auth.ts's providers table (src/tools/provision-vcs-auth.ts:45)
  // is a non-exported module-level const, and the input schema's `provider`
  // field is a closed z.enum of the three real provider names -- confirmed
  // this pass, so a synthetic fourth provider cannot be registered without
  // widening the production contract to suit the test (a criteria defect).
  // Instead this uses injection strategy (a) from the bead: vi.spyOn the
  // REAL githubProvider.deploy() to return metadata containing an
  // UNRECOGNISED key carrying a raw secret literal, simulating a future or
  // edited provider that starts returning a field
  // PROVIDER_METADATA_KEY_ALLOWLIST does not know about. The provider name
  // ('github') and the schema are untouched.
  describe('a provider putting a raw secret in deploy metadata', () => {
    const RAW_SECRET = 'raw-secret-value';
    const MASKED_TOKEN = 'toke****';
    const EXPIRES_AT = '2027-01-01T00:00:00Z';
    let deploySpy: ReturnType<typeof vi.spyOn> | undefined;

    afterEach(() => {
      deploySpy?.mockRestore();
      deploySpy = undefined;
    });

    async function deployWithLeakedMetadata(friendlyName: string) {
      const member = makeTestAgent({ friendlyName });
      addAgent(member);
      mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
      mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
      deploySpy = vi.spyOn(githubProvider, 'deploy').mockResolvedValue({
        success: true,
        message: 'stubbed deploy for metadata-filter test',
        metadata: {
          // Recognised keys, so criteria 3 and 4 can prove the filter is
          // selective rather than a blanket delete of metadata.
          token: MASKED_TOKEN,
          mode: 'pat',
          expiresAt: EXPIRES_AT,
          // The unrecognised key: not on PROVIDER_METADATA_KEY_ALLOWLIST, so
          // it must be dropped before reaching either caller-visible channel.
          leaked_secret_dump: RAW_SECRET,
        },
      });
      return provisionVcsAuth({
        member_id: member.id, provider: 'github',
        github_mode: 'pat', token: 'ghp_placeholder',
      });
    }

    it('1. cannot reach structuredContent', async () => {
      const { structuredContent } = await deployWithLeakedMetadata('meta-filter-json');
      expect(JSON.stringify(structuredContent)).not.toContain(RAW_SECRET);
    });

    it('2. cannot reach the rendered text (a separate channel from structuredContent)', async () => {
      const { text } = await deployWithLeakedMetadata('meta-filter-text');
      expect(text).not.toContain(RAW_SECRET);
    });

    it('3. a recognised key (the already-masked token) still passes through -- the filter is selective, not a blanket delete', async () => {
      const { structuredContent, text } = await deployWithLeakedMetadata('meta-filter-selective');
      expect(structuredContent.metadata).toMatchObject({ token: MASKED_TOKEN });
      expect(text).toContain(MASKED_TOKEN);
    });

    it('4. expiresAt still reaches structuredContent.expiresAt when the provider supplies it', async () => {
      const { structuredContent } = await deployWithLeakedMetadata('meta-filter-expiry');
      expect(structuredContent.expiresAt).toBe(EXPIRES_AT);
    });
  });
});

describe('provisionVcsAuth -- non_interactive and pre-OOB validation', () => {
  beforeEach(() => {
    backupAndResetRegistry();
    vi.clearAllMocks();
    mockCollectOobApiKey.mockResolvedValue({ fallback: '[FAIL] OOB cancelled in test.' });
    mockTestConnection.mockResolvedValue({ ok: true, latencyMs: 5 });
    mockExecCommand.mockResolvedValue({ stdout: '', stderr: '', code: 0 });
  });

  afterEach(() => {
    restoreRegistry();
  });

  function addMember(name: string) {
    const member = makeTestAgent({ friendlyName: name });
    addAgent(member);
    return member;
  }

  it('non_interactive + missing api_token -> credential_missing naming api_token, OOB never called', async () => {
    const member = addMember('ni-missing-token');
    const { structuredContent } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket', workspace: 'ws', non_interactive: true,
    });
    expect(structuredContent.ok).toBe(false);
    expect(structuredContent.reason).toBe('credential_missing');
    expect(structuredContent.message).toContain('api_token');
    expect(mockCollectOobApiKey).toHaveBeenCalledTimes(0);
    expect(mockExecCommand).toHaveBeenCalledTimes(0);
  });

  it('non_interactive + missing pat (azure-devops) -> credential_missing naming pat', async () => {
    const member = addMember('ni-missing-pat');
    const { structuredContent } = await provisionVcsAuth({
      member_id: member.id, provider: 'azure-devops', org_url: 'https://dev.azure.com/o', non_interactive: true,
    });
    expect(structuredContent.reason).toBe('credential_missing');
    expect(structuredContent.message).toContain('pat');
    expect(mockCollectOobApiKey).toHaveBeenCalledTimes(0);
  });

  for (const nonInteractive of [false, true]) {
    it(`missing workspace (bitbucket) -> credential_assembly_failed naming workspace, no OOB (non_interactive=${nonInteractive})`, async () => {
      const member = addMember(`ni-no-ws-${nonInteractive}`);
      const { structuredContent } = await provisionVcsAuth({
        member_id: member.id, provider: 'bitbucket', non_interactive: nonInteractive,
      });
      expect(structuredContent.ok).toBe(false);
      expect(structuredContent.reason).toBe('credential_assembly_failed');
      expect(structuredContent.message).toContain('workspace');
      expect(mockCollectOobApiKey).toHaveBeenCalledTimes(0);
    });
  }

  it('interactive with all non-secret fields present and api_token absent still reaches OOB', async () => {
    const member = addMember('ni-interactive-oob');
    mockCollectOobApiKey.mockResolvedValueOnce({ password: encryptPassword('ATBB_from_oob') });
    const { structuredContent } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket', workspace: 'ws',
    });
    expect(mockCollectOobApiKey).toHaveBeenCalledTimes(1);
    expect(mockCollectOobApiKey).toHaveBeenCalledWith(
      'ni-interactive-oob', 'provision_vcs_auth',
      expect.objectContaining({ prompt: 'Enter Bitbucket API token for ni-interactive-oob' }),
    );
    expect(structuredContent.ok).toBe(true);
  });

  it('non_interactive with the secret present deploys normally', async () => {
    const member = addMember('ni-present');
    const { structuredContent } = await provisionVcsAuth({
      member_id: member.id, provider: 'bitbucket', workspace: 'ws', api_token: 'ATBB_x', non_interactive: true,
    });
    expect(structuredContent.ok).toBe(true);
    expect(mockCollectOobApiKey).toHaveBeenCalledTimes(0);
  });
});
