import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { askServerForSignIn } from '../src/cli/git-credential-ask.js';
import { createMemberGit, gitTrouble, type GitSignIn } from '../src/services/cloud-member-git.js';
import { bareRepo, git, gitHttp, helperProgram, type GitHttp } from './helpers/git-http.js';

const TOKEN = 'made-up-token-1';
let root: string;
let self: string[];
const open: GitHttp[] = [];
const serve = async (o: Parameters<typeof gitHttp>[1] = {}): Promise<GitHttp> => { const g = await gitHttp(root, o); open.push(g); return g; };
const signIn = (g: GitHttp): GitSignIn => ({ host: g.host, username: 'x-access-token', token: TOKEN });
const BASIC = `x-access-token:${TOKEN}`;

beforeAll(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'member-git-')));
  self = await helperProgram(root);
  bareRepo(path.join(root, 'shop.git'), { 'a.txt': 'hello\n', '.gitattributes': '*.txt filter=bad\n*.bin filter=lfs\n' });
}, 60_000);
afterEach(async () => { for (const g of open.splice(0)) await g.close(); });
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('no other sign-in of this computer is used', () => {
  // Everything a person may have set up, each with a sign-in of its own.
  function hostile(g: GitHttp): { env: NodeJS.ProcessEnv; systemConfig: string; ran: string } {
    const home = fs.mkdtempSync(path.join(root, 'home-'));
    const ran = path.join(home, 'ran');
    const helper = `!f() { echo ran >> '${ran.replace(/\\/g, '/')}'; echo username=other; echo password=other; }; f`;
    const quoted = `"${helper.replace(/[\\"]/g, '\\$&')}"`;
    const cfg = (scope: string) => [
      `[credential]\n\thelper = ${quoted}`, `[credential "${g.url}"]\n\thelper = ${quoted}\n\tusername = other`,
      `[http]\n\textraHeader = "Authorization: Basic ${scope}-general"`, `[http "${g.url}/"]\n\textraHeader = "Authorization: Basic ${scope}-host"`,
      `[http "${g.url}/shop.git"]\n\textraHeader = "Authorization: Basic ${scope}-repo"`,
      `[core]\n\taskPass = echo\n\thooksPath = ${path.join(home, 'template', 'hooks').replace(/\\/g, '/')}`,
      `[filter "bad"]\n\tsmudge = "echo ran >> '${ran.replace(/\\/g, '/')}'; cat"\n\tclean = cat\n\trequired = true`,
      `[init]\n\ttemplateDir = ${path.join(home, 'template').replace(/\\/g, '/')}`,
    ].join('\n');
    fs.mkdirSync(path.join(home, 'template', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(home, 'template', 'hooks', 'post-checkout'), `#!/bin/sh\necho hook >> '${ran.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.gitconfig'), cfg('user'));
    fs.mkdirSync(path.join(home, '.config', 'git'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'git', 'config'), cfg('xdg'));
    fs.writeFileSync(path.join(home, '.config', 'git', 'credentials'), `http://other:other@${g.host}\n`);
    for (const n of ['.netrc', '_netrc']) fs.writeFileSync(path.join(home, n), 'machine 127.0.0.1 login other password other\n');
    const systemConfig = path.join(home, 'system');
    fs.writeFileSync(systemConfig, cfg('system'));
    return {
      systemConfig, ran,
      env: {
        ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), NETRC: path.join(home, '.netrc'),
        GIT_ASKPASS: 'echo', SSH_ASKPASS: 'echo', GIT_CONFIG_PARAMETERS: "'http.extraheader=Authorization: Basic params'",
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'Authorization: Basic count', GIT_TRACE_CURL: path.join(home, 'trace'), GIT_DIR: home,
      },
    };
  }

  it('without a sign-in in the order none is sent, and nothing of the person runs', async () => {
    const g = await serve({ basic: BASIC });
    const h = hostile(g);
    const m = createMemberGit({ protocols: ['http'], self: () => self, env: h.env, systemConfig: h.systemConfig });
    expect(await m.probe(`${g.url}/shop.git`)).toBe('unreadable');
    expect(g.headers.length).toBeGreaterThan(0);
    expect(g.auth).toEqual([]);
    expect(fs.existsSync(h.ran)).toBe(false);
  });

  it('with one, exactly that one is sent, and the checkout runs no filter, no hook and keeps no setting', async () => {
    const g = await serve({ basic: BASIC });
    const h = hostile(g);
    const m = createMemberGit({ protocols: ['http'], self: () => self, env: h.env, systemConfig: h.systemConfig });
    expect(await m.probe(`${g.url}/shop.git`, signIn(g))).toBeNull();
    const dir = path.join(root, 'made');
    expect(await m.clone(`${g.url}/shop.git`, dir, signIn(g))).toBeNull();
    expect(new Set(g.auth)).toEqual(new Set([`Basic ${Buffer.from(BASIC).toString('base64')}`]));
    expect(fs.existsSync(h.ran)).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf-8').trim()).toBe('hello');
    const cfg = fs.readFileSync(path.join(dir, '.git', 'config'), 'utf-8');
    expect(cfg).not.toMatch(new RegExp(`${TOKEN}|credential|extraheader|hooksPath`, 'i'));
    expect(cfg.includes('longpaths')).toBe(process.platform === 'win32');
    expect(await m.origin(dir)).toBe(`${g.url}/shop.git`);
    expect(await m.dirty(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, 'new'), '');
    expect(await m.dirty(dir)).toBe(true);
    expect(fs.existsSync(path.join(h.env.HOME!, 'trace'))).toBe(false);
  }, 60_000);
});

describe('what the server says', () => {
  const m = () => createMemberGit({ protocols: ['http'], self: () => self });
  it('a wrong token, a repository that is not there, a redirect, an error and no server', async () => {
    const locked = await serve({ basic: 'x-access-token:another' });
    expect(await m().probe(`${locked.url}/shop.git`, signIn(locked))).toBe('unreadable');
    const g = await serve();
    expect(await m().probe(`${g.url}/none.git`)).toBe('unreadable');
    const moved = await serve({ moved: g.url });
    const before = g.headers.length;
    expect(await m().probe(`${moved.url}/shop.git`, signIn(moved))).toBe('moved');
    expect(g.headers.length).toBe(before);
    expect(await m().probe(`${(await serve({ status: 503 })).url}/shop.git`)).toBe('unreachable');
    expect(await m().probe('http://127.0.0.1:1/shop.git')).toBe('unreachable');
  }, 60_000);
  it('the sign-in goes to its own server only', async () => {
    const g = await serve({ basic: BASIC });
    expect(await m().probe(`${g.url}/shop.git`, { ...signIn(g), host: 'github.com' })).toBe('unreadable');
    expect(g.headers.length).toBeGreaterThan(0);
    expect(g.auth).toEqual([]);
    expect(await m().probe(`${g.url}/shop.git`, signIn(g))).toBeNull();
  }, 60_000);
  it('only the transports that are allowed', async () => {
    const g = await serve();
    expect(await createMemberGit({ self: () => self }).probe(`${g.url}/shop.git`)).toBe('other');
    expect(g.headers).toEqual([]);
  });
  it('a setting that sends the address elsewhere is seen', async () => {
    const systemConfig = path.join(root, 'rewrite');
    fs.writeFileSync(systemConfig, '[url "https://mirror.example.com/"]\n\tinsteadOf = https://github.com/\n');
    const git2 = createMemberGit({ systemConfig });
    expect(await git2.addressOf('https://github.com/acme/shop.git')).toBe('https://mirror.example.com/acme/shop.git');
    expect(await git2.addressOf('https://bitbucket.org/acme/shop.git')).toBe('https://bitbucket.org/acme/shop.git');
  });
  it('a checkout that is broken off ends at once', async () => {
    const g = await serve();
    let go = () => {};
    g.hold = new Promise((ok) => { go = ok; });
    const stop = new AbortController();
    const dir = path.join(root, 'broken-off');
    const done = m().clone(`${g.url}/shop.git`, dir, undefined, stop.signal);
    while (!g.headers.length) await new Promise((ok) => setTimeout(ok, 20));
    stop.abort();
    expect(await done).toBe('aborted');
    go();
  }, 30_000);
  it('large files that cannot be fetched are said to be missing', async () => {
    const g = await serve();
    const dir = path.join(root, 'plain');
    await m().clone(`${g.url}/shop.git`, dir);
    expect(await m().largeFiles(dir, `${g.url}/shop.git`)).toBe('none');
    fs.writeFileSync(path.join(dir, 'big.bin'), 'version https://git-lfs.github.com/spec/v1\n');
    fs.writeFileSync(path.join(dir, '.lfsconfig'), '[lfs]\n\turl = https://elsewhere.example.com/\n');
    git(dir, 'config', 'filter.lfs.clean', 'cat');
    git(dir, 'add', '-A');
    expect(await m().largeFiles(dir, `${g.url}/shop.git`)).toBe('missing');
  }, 60_000);
});

it('the version of git', async () => {
  expect(await createMemberGit().problem()).toBeNull();
});

it('the helper says nothing without the pipe of the server, and for store and erase', async () => {
  const said: string[] = [];
  const input = (async function* () { yield 'protocol=https\nhost=github.com\n\n'; })();
  await askServerForSignIn('get', {}, input, (s) => said.push(s));
  await askServerForSignIn('store', { APRA_FLEET_GIT_PIPE: 'x', APRA_FLEET_GIT_KEY: 'y' }, input, (s) => said.push(s));
  expect(said).toEqual([]);
});

it.each([
  ['fatal: unable to access \'https://x/\': The requested URL returned error: 403', 'unreadable'],
  ['fatal: Authentication failed for \'https://x/\'', 'unreadable'],
  ['remote: Repository not found.\nfatal: repository \'https://x/\' not found', 'unreadable'],
  ['fatal: unable to access \'https://x/\': The requested URL returned error: 302', 'moved'],
  ['fatal: unable to access \'https://x/\': Could not resolve host: x', 'unreachable'],
  ['error: RPC failed; curl 56 Recv failure\nfatal: early EOF', 'unreachable'],
  ['error: unable to write file a: No space left on device', 'no-space'],
  ['error: invalid path \'a:b\'', 'other'],
])('%s', (text, want) => { expect(gitTrouble(text)).toBe(want); });
