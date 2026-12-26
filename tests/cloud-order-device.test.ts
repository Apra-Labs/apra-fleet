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
import { askDefaultBranch, mayRenewAccess, orderAnswer, orderCommandLine, runOnMember } from '../src/services/cloud-order-device.js';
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
    const lines: string[] = [];
    const log = (m: string) => { lines.push(m); };
    expect(await askDefaultBranch('https://github.com/a/b', 1000, log)).toBeNull();
    vi.stubGlobal('fetch', async () => Response.json({ message: 'no tok for a/b' }, { status: 403 }));
    expect(await askDefaultBranch('https://github.com/a/b', 1000, log)).toBeNull();
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    expect(await askDefaultBranch('https://github.com/a/b', 20, log)).toBeNull();
    // Said in the fleet log, without the address and the answer.
    expect([lines.length, lines[1]]).toEqual([3, expect.stringMatching(/did not tell the default branch.*\(HTTP 403\)$/)]);
    expect(lines.join()).not.toMatch(/a\/b|tok/);
  } finally { vi.unstubAllGlobals(); saveGitConfig(before); }
});

const OS = ({ win32: 'windows', darwin: 'macos' } as Record<string, string>)[process.platform] ?? 'linux';
const memberIn = (shell: string | undefined, agentType: string, workFolder: string) => ({ id: 'm', agentType, os: OS, ...(shell ? { shell } : {}), workFolder }) as unknown as Agent;
/** The line as the shell of a remote member runs it, started in another folder; `before` and `after`: what its profile does. */
function asRemote(shell: string | undefined, workFolder: string, command: string, before = '', after = '') {
  const [exe, ...args] = shell === 'powershell5' ? ['powershell.exe', '-NoProfile', '-Command'] : [shell === 'gitbash' ? gitBash() : 'sh', '-c'];
  const r = spawnSync(exe, [...args, `${before}${orderCommandLine(memberIn(shell, 'remote', workFolder), command, 'fleet-mark')}${after}`], { cwd: dir, encoding: 'utf8' });
  return { code: r.status, all: r.stdout, answer: orderAnswer(r.stdout, 'fleet-mark') };
}
function clone(folder: string, url: string): string {
  const at = path.join(dir, folder);
  fs.mkdirSync(at, { recursive: true });
  execFileSync('git', ['init'], { cwd: at, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', url], { cwd: at });
  return at;
}

it.each(SHELLS)('a remote member without its folder: no answer about the clone that the shell happens to be in (shell %s)', (shell) => {
  clone('', 'https://git.example/other/clone.git');
  const here = path.join(dir, 'here');
  fs.mkdirSync(here);
  expect(asRemote(shell, here, 'git remote get-url origin').answer).toMatchObject({ code: 0, stdout: expect.stringMatching(/^https:\/\/git\.example\/other\/clone\.git\r?\n$/) });
  for (const command of ['git remote get-url origin', 'echo fleet-here']) {
    const gone = asRemote(shell, path.join(dir, 'gone'), command);
    expect([gone.code === 0, gone.all.trim(), gone.answer]).toEqual([false, '', null]);
  }
}, 60_000);

it.each(SHELLS)('the folder of a member may have any name (shell %s)', async (shell) => {
  // On the member itself and as a remote shell gets it; the name of the folder is never read as code.
  for (const [i, name] of ['R&D', '$x', 'a^b', 'pay$roll', '$(whoami)', 'back`tick', "it's", 'with space', 'a[1]b', '[ab]', '(x);y,z', '100%PATH%', 'x~1!#@=+{}'].entries()) {
    const url = `https://git.example/a/n${i}.git`;
    const at = clone(name, url);
    const got = await runOnMember(memberIn(shell, 'local', at), 'git remote get-url origin', 30_000);
    expect([name, got.code, got.stdout.trim()]).toEqual([name, 0, url]);
    const far = asRemote(shell, at, 'git remote get-url origin').answer;
    expect([name, far?.code, far?.stdout.trim()]).toEqual([name, 0, url]);
  }
}, 90_000);

it.each(SHELLS)('what a shell profile prints is no part of an answer, and the code is that of the command (shell %s)', (shell) => {
  const at = clone('c', 'https://git.example/a/b.git');
  const [before, after] = shell === 'powershell5' ? ["[Console]::Out.Write('Welcome 1.2.3'); ", ''] : ["trap 'echo bye' EXIT; printf 'Welcome 1.2.3'; ", ''];
  const ask = (command: string) => { const r = asRemote(shell, at, command, before, after); expect(r.all).toContain('Welcome'); return [r.answer?.code, r.answer?.stdout.trim()]; };
  expect(ask('git remote get-url origin')).toEqual([0, 'https://git.example/a/b.git']);
  expect(ask('git remote')).toEqual([0, 'origin']);
  expect(ask('git symbolic-ref --short refs/remotes/origin/HEAD')).toEqual([128, '']);
  // Nothing after a program that is not there.
  const [code, text] = ask('no-such-program-here');
  expect([code !== 0, text]).toEqual([true, '']);
}, 60_000);

it('an answer without its marks is none', () => {
  expect(orderAnswer('Welcome\norigin/main\n', 'm-1')).toBeNull();
  expect(orderAnswer('m-1\norigin/main\n', 'm-1')).toBeNull();
  expect(orderAnswer('hi m-1\r\norigin/main\r\nm-1 0\r\nbye', 'm-1')).toEqual({ code: 0, stdout: 'origin/main\r\n' });
});
