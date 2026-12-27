// A GitHub App sign-in expires: the REAL server removes it (provision_vcs_auth,
// its expiry timer, the registry, member_detail) and the REAL sprint process
// (bin/cli.mjs) then meets the refused fetch. Only the member's shell, the
// token mint and the git host are simulated, and tokens live about a second.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, tokenInSignInWrite, FLEET_DIR } from './test-helpers.js';
import { waitUntil } from './helpers/wait-until.js';
import { addAgent, findAgentByName, getAgent, updateAgent } from '../src/services/registry.js';
import { provisionVcsAuth } from '../src/tools/provision-vcs-auth.js';
import { revokeVcsAuth } from '../src/tools/revoke-vcs-auth.js';
import { memberDetail } from '../src/tools/member-detail.js';
import { _getCleanupTimers, cancelCredentialCleanup } from '../src/services/credential-cleanup.js';
import { expireVcsCredential, listVcsCredentials, recordVcsCredential } from '../src/services/vcs-credential-record.js';
import { vcsGitEnvPrefix } from '../src/services/vcs-git-env.js';
import { resolveVcsCredential } from '../src/services/vcs-credential-resolve.js';
import { labelSecretNames } from '../src/services/cloud-device-upload.js';
import { checkVcsTokenExpiry } from '../src/utils/agent-helpers.js';
import type { Agent } from '../src/types.js';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { launchSprint, pauseAndResume, endLaunches, removeLaunchDirs, ran, REFUSED } from '../packages/apra-fleet-se/test/helpers/launch-sprint.mjs';

const GIT_CONFIG_PATH = path.join(FLEET_DIR, 'git-config.json');
const REMOTE = 'https://github.com/acme/widgets.git';
const HOUR = 3_600_000;

/** The token in each member's github helper file, by member id. */
const files = new Map<string, string>();
/** Members a helper file was ever written for: a short-lived one may be gone already. */
const written = new Set<string>();
/** Tokens the git host accepts, and until when. */
const accepted = new Map<string, number>();
let ttlMs = HOUR;
let minted = 0;

vi.mock('../src/services/strategy.js', () => ({
  getStrategy: (agent: Agent) => ({
    testConnection: async () => ({ ok: true, latencyMs: 1 }),
    execCommand: async (cmd: string) => {
      const file = `.fleet-git-credential-github.${agent.id}`;
      const token = tokenInSignInWrite(cmd);
      if (token && cmd.includes(file)) { files.set(agent.id, token); written.add(agent.id); }
      else if (cmd.includes('rm -f') && cmd.includes(file)) files.delete(agent.id);
      return { stdout: '', stderr: '', code: 0 };
    },
    transferFiles: async () => {},
    close: () => {},
  }),
}));

vi.mock('../src/services/github-app.js', async () => ({
  ...(await vi.importActual<typeof import('../src/services/github-app.js')>('../src/services/github-app.js')),
  loadPrivateKey: () => 'fake',
  mintGitToken: async () => {
    const token = `app-token-${++minted}`;
    accepted.set(token, Date.now() + ttlMs);
    return { token, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
  },
}));

function addMembers(...names: string[]): void {
  for (const n of names) {
    addAgent(makeTestAgent({ friendlyName: n, os: 'linux', host: `${n}.example`, vcsProvider: 'github', gitAccess: 'push' }));
  }
}
const member = (name: string) => findAgentByName(name)!;
const detail = async (name: string) => JSON.parse(await memberDetail({ member_name: name, format: 'json' }));

async function appSignIn(name: string, ttl = HOUR): Promise<void> {
  ttlMs = ttl;
  const r = await provisionVcsAuth({ member_name: name, provider: 'github', github_mode: 'github-app', git_access: 'push', repos: ['acme/widgets'] });
  ttlMs = HOUR;
  expect(r.structuredContent.ok, r.text).toBe(true);
}
/** An App sign-in that expires now; returns once the server's own timer removed it. */
async function appSignInExpires(name: string): Promise<void> {
  written.delete(member(name).id);
  await appSignIn(name, 400);
  expect(written.has(member(name).id)).toBe(true);
  await waitUntil(() => listVcsCredentials(member(name)).length === 0, `the expiry of ${name}'s sign-in`);
  expect(files.has(member(name).id)).toBe(false);
}
/** A token a person deploys; the git host refuses it. */
async function handSignIn(name: string): Promise<void> {
  const r = await provisionVcsAuth({ member_name: name, provider: 'github', github_mode: 'pat', token: 'token-by-hand' });
  expect(r.structuredContent.ok, r.text).toBe(true);
}

/** The server side of a launch: the real tools, and a host that accepts live tokens only. */
async function server(tool: string, args: any): Promise<any> {
  if (tool === 'member_detail') return { content: [{ type: 'text', text: await memberDetail(args) }] };
  if (tool === 'provision_vcs_auth') {
    const r = await provisionVcsAuth(args);
    return { content: [{ type: 'text', text: r.text }], structuredContent: r.structuredContent };
  }
  if (tool === 'execute_command' && args.command.startsWith('git fetch origin ')) {
    const token = files.get(member(args.member_name).id);
    if (!((accepted.get(token ?? '') ?? 0) > Date.now())) return ran('', 128, REFUSED);
  }
  // The permission preflight: member_detail names the file, so it must be there.
  if (tool === 'execute_command' && args.command.includes('settings.local.json')) return ran('present');
  return undefined;
}
const renewalsOf = (r: any, name: string) => r.provisions.filter((a: any) => a.member_name === name).length;
const deployerOnly = { members: ['alice'], roleMap: { deployer: ['carol'] }, goOn: true };

beforeEach(() => {
  backupAndResetRegistry();
  fs.writeFileSync(GIT_CONFIG_PATH, JSON.stringify({ version: '1.0', github: { appId: '1', privateKeyPath: '/tmp/x.pem', installationId: 9, createdAt: '2026-01-01T00:00:00Z' } }));
  files.clear();
  written.clear();
  accepted.clear();
});
afterEach(async () => {
  await endLaunches();
  for (const key of Array.from(_getCleanupTimers().keys())) cancelCredentialCleanup(key.split('|')[0]);
  fs.rmSync(GIT_CONFIG_PATH, { force: true });
  restoreRegistry();
});
afterAll(removeLaunchDirs);

describe('a sprint after a GitHub App sign-in expired and was removed', () => {
  it('launch: renews it once and starts', async () => {
    addMembers('alice', 'bob');
    await appSignIn('alice');
    await appSignInExpires('bob');
    const r = await launchSprint('server-launch', { server });
    expect(r.end, r.output).toBe('begun');
    expect(r.provisions.map((a: any) => a.member_name)).toEqual(['bob']);
    expect((await detail('bob')).expiredAppSignIns).toEqual([]);
  }, 60_000);

  it('deployer-only: renews it once and goes on', async () => {
    addMembers('alice', 'carol');
    await appSignIn('alice');
    await appSignInExpires('carol');
    const r = await launchSprint('server-deployer', { ...deployerOnly, server });
    expect(renewalsOf(r, 'carol'), r.output).toBe(1);
    expect(r.log.some((l: string) => l.startsWith('execute_command carol git checkout -B feat/x'))).toBe(true);
  }, 60_000);

  it('resume: renews one that expired during the pause', async () => {
    addMembers('alice', 'bob');
    await appSignIn('alice');
    await appSignIn('bob');
    const r = await launchSprint('server-resume', {
      server,
      whileHeld: pauseAndResume(() => appSignInExpires('bob'), (out: string) => /member 'bob' re-synced|resume failed/.test(out)),
    });
    expect(r.output).toMatch(/member 'bob' re-synced/);
    expect(renewalsOf(r, 'bob')).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('launch: a token deployed by hand since then is not replaced', async () => {
    addMembers('alice', 'bob');
    await appSignIn('alice');
    await appSignInExpires('bob');
    await handSignIn('bob');
    const r = await launchSprint('server-hand-launch', { server });
    expect(r.end).toBe(1);
    expect(r.output).toMatch(/member 'bob': fetch of 'main' from origin failed authentication/);
    expect(r.provisions).toEqual([]);
    expect(files.get(member('bob').id)).toBe('token-by-hand');
  }, 60_000);

  it('deployer-only: a token deployed by hand since then is not replaced', async () => {
    addMembers('alice', 'carol');
    await appSignIn('alice');
    await appSignInExpires('carol');
    await handSignIn('carol');
    const r = await launchSprint('server-hand-deployer', { ...deployerOnly, server });
    expect(r.output).toContain(`Sprint failed: CommandError: [Command Failed] Exit code 128: Exit code: 128\n${REFUSED}`);
    expect([renewalsOf(r, 'carol'), r.fetches('carol')]).toEqual([0, 1]);
    expect(files.get(member('carol').id)).toBe('token-by-hand');
  }, 60_000);

  it('resume: a token deployed by hand during the pause is not replaced', async () => {
    addMembers('alice', 'bob');
    await appSignIn('alice');
    await appSignIn('bob');
    const r = await launchSprint('server-hand-resume', {
      server,
      whileHeld: pauseAndResume(async () => { await appSignInExpires('bob'); await handSignIn('bob'); },
        (out: string) => /member 'bob' re-synced|resume barrier failed/.test(out)),
    });
    expect(r.output).toMatch(/resume barrier failed/);
    expect([renewalsOf(r, 'bob'), r.fetches('bob')]).toEqual([0, 2 + 1]);
    expect(files.get(member('bob').id)).toBe('token-by-hand');
  }, 60_000);

  it('launch: nothing is renewed after a person revoked the sign-in', async () => {
    addMembers('alice', 'bob');
    await appSignIn('alice');
    await appSignInExpires('bob');
    expect(await revokeVcsAuth({ member_name: 'bob', provider: 'github' })).toContain('[OK]');
    const r = await launchSprint('server-revoked', { server });
    expect(r.end).toBe(1);
    expect(r.provisions).toEqual([]);
  }, 60_000);
});

describe('the mark of an expired App sign-in', () => {
  it('holds provider, label, scope, expiry and maker only', async () => {
    addMembers('bob');
    await appSignInExpires('bob');
    const d = await detail('bob');
    expect(d.vcsCredentials).toEqual([]);
    expect(d.expiredAppSignIns).toEqual([{ provider: 'github', label: 'github', scopeUrl: 'https://github.com', expiredAt: expect.any(String), madeBy: 'github-app' }]);
    expect(member('bob').expiredAppSignIns).toEqual(d.expiredAppSignIns);
  });

  it('is removed by a new sign-in, App or hand-made, for its scope or label, and kept by one elsewhere', async () => {
    addMembers('bob');
    const marks = () => member('bob').expiredAppSignIns?.length ?? 0;
    for (const input of [
      { github_mode: 'github-app' as const, repos: ['acme/widgets'] },
      { github_mode: 'pat' as const, token: 't' },
      { github_mode: 'pat' as const, token: 't', label: 'mine', scope_url: 'https://GitHub.com/' },
      { github_mode: 'pat' as const, token: 't', scope_url: 'https://github.com/other' },
    ]) {
      await appSignInExpires('bob');
      expect(marks()).toBe(1);
      expect((await provisionVcsAuth({ member_name: 'bob', provider: 'github', ...input })).structuredContent.ok).toBe(true);
      expect(marks(), JSON.stringify(input)).toBe(0);
      await revokeVcsAuth({ member_name: 'bob', provider: 'github' });
    }
    await appSignInExpires('bob');
    await provisionVcsAuth({ member_name: 'bob', provider: 'github', github_mode: 'pat', token: 't', label: 'org', scope_url: 'https://github.com/org' });
    expect(marks()).toBe(1);
  });

  it('a revoke removes it and never sets one, for a live App sign-in either', async () => {
    addMembers('bob');
    await appSignInExpires('bob');
    await revokeVcsAuth({ member_name: 'bob', provider: 'bitbucket' });
    expect(member('bob').expiredAppSignIns).toHaveLength(1);
    await revokeVcsAuth({ member_name: 'bob', provider: 'github' });
    expect(member('bob').expiredAppSignIns).toBeUndefined();
    await appSignIn('bob');
    await revokeVcsAuth({ member_name: 'bob', provider: 'github' });
    expect(member('bob').vcsCredentials).toEqual({});
    expect(member('bob').expiredAppSignIns).toBeUndefined();
  });

  it('is left only for what the App certainly made', () => {
    const at = '2026-01-01T00:00:00Z';
    addMembers('bob');
    const { id } = member('bob');
    const expire = (record: any) => {
      updateAgent(id, { vcsCredentials: undefined, expiredAppSignIns: undefined });
      recordVcsCredential(id, 'x', record);
      expireVcsCredential(id, 'x', at);
      return getAgent(id)!;
    };
    const app = { provider: 'github', scopeUrl: 'https://github.com', expiresAt: at, memberScoped: true };
    expect(expire(app).expiredAppSignIns).toHaveLength(1);
    expect(expire({ ...app, memberScoped: undefined }).expiredAppSignIns).toBeUndefined();
    expect(expire({ ...app, provider: 'azure-devops', scopeUrl: 'https://dev.azure.com' }).expiredAppSignIns).toBeUndefined();
    // Provisioned again while the old one was being removed: record kept, no mark.
    const again = expire({ ...app, expiresAt: undefined });
    expect(again.expiredAppSignIns).toBeUndefined();
    expect(again.vcsCredentials).toHaveProperty('x');
  });

  it('counts as a credential nowhere: every reader answers as without it', async () => {
    addMembers('bob');
    await appSignInExpires('bob');
    const withMark = member('bob');
    const { expiredAppSignIns: _mark, ...without } = withMark;
    expect(_mark).toHaveLength(1);
    for (const read of [
      listVcsCredentials, vcsGitEnvPrefix, checkVcsTokenExpiry,
      (a: Agent) => resolveVcsCredential(a, REMOTE), (a: Agent) => labelSecretNames([a]),
    ]) expect(read(withMark)).toEqual(read(without as Agent));
  });
});
