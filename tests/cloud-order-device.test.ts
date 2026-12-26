/**
 * What the repository of a member is said to be, with real git in the member's
 * own shell and work folder: the exit codes and texts it rests on are git's.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { askDefaultBranch, mayRenewAccess, orderCommandLine, runOnMember } from '../src/services/cloud-order-device.js';
import { createOrderRunner, type OrderRound } from '../src/services/cloud-order-run.js';
import type { DeviceCredentials } from '../src/services/cloud-joined.js';
import { credentialDelete, credentialSet } from '../src/services/credential-store.js';
import { loadGitConfig, saveGitConfig } from '../src/services/git-config.js';
import type { Agent } from '../src/types.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'order-dev-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** Not the bash of WSL that may be first on the PATH. */
const gitBash = () => path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe');
const SHELLS: (string | undefined)[] = process.platform === 'win32' ? ['powershell5', 'gitbash'] : [undefined];

it.each(SHELLS)('no clone, no origin, a folder as origin, a folder that is gone, and a good one (shell %s)', async (shell) => {
  const git = (name: string, ...args: string[]) => execFileSync('git', ['-C', path.join(dir, name), ...args], { stdio: 'ignore' });
  for (const name of ['plain', 'bare-of-origin', 'local-origin', 'good']) fs.mkdirSync(path.join(dir, name));
  for (const name of ['bare-of-origin', 'local-origin', 'good']) git(name, 'init');
  git('bare-of-origin', 'remote', 'add', 'upstream', 'https://git.example/a/b.git');
  git('local-origin', 'remote', 'add', 'origin', path.join(dir, 'good'));
  git('good', 'remote', 'add', 'origin', 'https://git.example/a/b.git');
  const agents = ['plain', 'bare-of-origin', 'local-origin', 'gone', 'good'].map((name) => ({
    id: name, friendlyName: name, agentType: 'local', os: ({ win32: 'windows', darwin: 'macos' } as Record<string, string>)[process.platform] ?? 'linux',
    ...(shell ? { shell } : {}), workFolder: path.join(dir, name), cloudMember: { id: `mem-${name}`, deviceId: 'd' },
  })) as unknown as Agent[];
  // An id that is none of the cloud's: its problem would be about nobody.
  agents.push({ ...agents[0], id: 'bad', cloudMember: { id: 'bad id', deviceId: 'd' } });
  // A remote shell says it itself; it has no folder that can be looked at first.
  if (process.platform !== 'win32') expect(execFileSync('sh', ['-c', `cd "${dir}/gone" 2>&1 || true`], { encoding: 'utf8' })).toMatch(/\bcd:/);
  const creds = { deviceId: 'd' } as DeviceCredentials;
  let asked = 0;
  const runner = createOrderRunner({
    supervisor: {} as never, work: { records: () => [] } as never, listMembers: () => agents, online: () => true, mayRenewAccess: () => true, askDefaultBranch: async () => null, runningPrompt: () => undefined, log: () => {}, now: Date.now, monotonic: () => performance.now(),
    runOnMember: async (a, c, ms) => { try { return await runOnMember(a, c, ms); } finally { asked++; } },
  });
  const ids = agents.map((a) => a.cloudMember!.id);
  await runner.tend({ creds, members: () => ids, changed: () => {}, log: { all: () => [] } } as unknown as OrderRound);
  await expect.poll(() => runner.problems(creds, [], ['mem-plain']).length, { timeout: 60_000 }).toBe(1);
  await expect.poll(() => asked, { timeout: 60_000 }).toBeGreaterThanOrEqual(11);
  await new Promise((r) => setTimeout(r, 20));
  expect(runner.problems(creds, [], ['bad id'])).toEqual([]);
  expect(Object.fromEntries(runner.problems(creds, [], ids).map((p) => [p.code, p.members]))).toEqual({
    origin_unreadable: ['mem-plain'], origin_missing: ['mem-bare-of-origin'], origin_not_on_server: ['mem-local-origin'], member_offline: ['mem-gone'],
  });
}, 90_000);

it('whether a sprint may renew the access of a member: by the App, the provider and the stored token, and only a certain no is a no', () => {
  const before = loadGitConfig();
  const app = (on: boolean) => saveGitConfig({ version: '1.0', ...(on ? { github: { appId: '1', privateKeyPath: 'x', installationId: 1 } as never } : {}) });
  const local = { friendlyName: 'l', agentType: 'local' } as const;
  const remote = { friendlyName: 'r', agentType: 'remote' } as const;
  const gh = 'https://github.com/a/b.git';
  const bb = 'https://me@bitbucket.org/a/b.git';
  try {
    app(true);
    expect([mayRenewAccess(local, gh), mayRenewAccess(remote, 'https://x-access-token@www.github.com/a/b'), mayRenewAccess({ ...remote, vcsProvider: 'github' }, null)]).toEqual([true, true, true]);
    // A key, another provider, and a server that no provider is known for.
    expect([mayRenewAccess(local, 'git@github.com:a/b.git'), mayRenewAccess(local, bb), mayRenewAccess(remote, 'https://git.example/a/b')]).toEqual([false, false, false]);
    app(false);
    expect([mayRenewAccess(local, gh), mayRenewAccess({ ...remote, vcsProvider: 'github' }, gh)]).toEqual([false, false]);
    expect(mayRenewAccess(remote, null)).toBe(true);
    expect(mayRenewAccess(remote, bb)).toBe(false);
    credentialSet('bitbucket_api_token', 'fake', false, 'allow');
    expect([mayRenewAccess(remote, bb), mayRenewAccess(local, bb)]).toEqual([true, false]);
    credentialSet('bitbucket_api_token', 'fake', false, 'allow', ['another']);
    expect(mayRenewAccess(remote, bb)).toBe(false);
  } finally { saveGitConfig(before); credentialDelete('bitbucket_api_token'); }
});

it.each(SHELLS)('the commands about the branches of the last fetch, with real git (shell %s)', async (shell) => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-b', 'main', 'up');
  git('-C', 'up', '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'x');
  git('clone', 'up', 'c');
  const a = { id: 'c', agentType: 'local', os: ({ win32: 'windows', darwin: 'macos' } as Record<string, string>)[process.platform] ?? 'linux', ...(shell ? { shell } : {}), workFolder: path.join(dir, 'c') } as unknown as Agent;
  expect((await runOnMember(a, 'git config --get-all remote.origin.fetch', 30_000)).stdout.trim()).toBe('+refs/heads/*:refs/remotes/origin/*');
  expect((await runOnMember(a, 'git branch -r --no-color', 30_000)).stdout).toMatch(/^\s*origin\/main\s*$/m);
}, 60_000);

it('the default branch is asked for with the App: for a repository on GitHub, with a token for that one repository; no answer is null', async () => {
  const before = loadGitConfig();
  const pem = path.join(dir, 'app.pem');
  fs.writeFileSync(pem, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }));
  const asked: [string, unknown][] = [];
  let status = 200;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    asked.push([String(url), init.body ? JSON.parse(String(init.body)) : (init.headers as Record<string, string>).Authorization]);
    return String(url).endsWith('/access_tokens') ? Response.json({ token: 'tok', expires_at: 'x' }) : Response.json({ default_branch: 'trunk' }, { status });
  });
  try {
    expect(await askDefaultBranch('https://github.com/a/b', 1000)).toBeNull();
    saveGitConfig({ version: '1.0', github: { appId: '1', privateKeyPath: pem, installationId: 7, createdAt: 'x' } });
    expect(await askDefaultBranch('https://git.example/a/b', 1000)).toBeNull();
    expect(asked).toEqual([]);
    expect(await askDefaultBranch('git@github.com:a/b.git', 1000)).toBe('trunk');
    expect(asked).toEqual([
      ['https://api.github.com/app/installations/7/access_tokens', { permissions: { metadata: 'read' }, repositories: ['b'] }],
      ['https://api.github.com/repos/a/b', 'Bearer tok'],
    ]);
    status = 404;
    expect(await askDefaultBranch('https://github.com/a/b', 1000)).toBeNull();
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    expect(await askDefaultBranch('https://github.com/a/b', 20)).toBeNull();
  } finally { vi.unstubAllGlobals(); saveGitConfig(before); }
});

it.each(SHELLS)('a remote member without its folder: no answer about the clone that the shell happens to be in (shell %s)', (shell) => {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', 'https://git.example/other/clone.git'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'here'));
  const run = (folder: string, command: string) => {
    const a = { id: 'r', agentType: 'remote', os: ({ win32: 'windows', darwin: 'macos' } as Record<string, string>)[process.platform] ?? 'linux', ...(shell ? { shell } : {}), workFolder: path.join(dir, folder) } as unknown as Agent;
    const [exe, ...args] = shell === 'powershell5' ? ['powershell.exe', '-NoProfile', '-Command'] : [shell === 'gitbash' ? gitBash() : 'sh', '-c'];
    const r = spawnSync(exe, [...args, orderCommandLine(a, command)], { cwd: dir, encoding: 'utf8' });
    return [r.status === 0, r.stdout.trim()];
  };
  expect(run('here', 'git remote get-url origin')).toEqual([true, 'https://git.example/other/clone.git']);
  expect(run('here', 'echo fleet-here')).toEqual([true, 'fleet-here']);
  expect(run('gone', 'git remote get-url origin')).toEqual([false, '']);
  expect(run('gone', 'echo fleet-here')).toEqual([false, '']);
}, 60_000);
