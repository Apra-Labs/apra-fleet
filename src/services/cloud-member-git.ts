/**
 * git as a member order runs it (cloud contract "Member orders", "The git
 * secret"): the look at the repository before anything is made, and the
 * checkout. It uses the sign-in of the order and no other one of this
 * computer, asks nobody, and runs nothing that comes with the repository.
 *
 *  - The settings go in through the environment (GIT_CONFIG_COUNT), so none of
 *    them is on a command line or left in the checkout. The settings of the
 *    user are not read (HOME, USERPROFILE and XDG_CONFIG_HOME name an empty
 *    folder, GIT_CONFIG_GLOBAL an empty file). Those of the system stay in
 *    use: on Windows they choose the TLS library and the line endings. A
 *    setting for one address wins over a general one, so what must hold is
 *    given for the address too.
 *  - The token stays in this process. git asks its one credential helper,
 *    `apra-fleet git-credential --from-server`, which asks back over a pipe
 *    that lives as long as the command. In the environment are only the name of
 *    the pipe and a key that is good for it. The answer is given for the host of
 *    the sign-in only.
 *  - No output of git is ever logged or reported: only what it was found to mean.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { resolveSelfCommand } from '../cli/operator-auth.js';
import { GitNotFoundError, gitExecutable } from '../os/git-executable.js';
import { windowsExecutable } from '../os/windows-executable.js';
import { escapeShellArg } from '../utils/shell-escape.js';

export const GIT_PIPE_ENV = 'APRA_FLEET_GIT_PIPE';
export const GIT_KEY_ENV = 'APRA_FLEET_GIT_KEY';
/** GIT_CONFIG_GLOBAL is understood from here on. */
const MIN_GIT = [2, 32];
const PROBE_MS = 60_000;
const CLONE_MS = 2 * 60 * 60_000;
const LOCAL_MS = 120_000;
const MAX_OUTPUT = 8 * 1024 * 1024;

/** The sign-in of the order: for one host, in one git command. */
export interface GitSignIn { host: string; username: string; token: string }

/** What a failed command means. `aborted`: this computer stopped it. */
export type GitTrouble = 'aborted' | 'unreachable' | 'moved' | 'unreadable' | 'no-space' | 'other';

export interface GitRun { code: number; stdout: string; trouble: GitTrouble }

export interface MemberGitDeps {
  /** The command that runs this apra-fleet, for the credential helper. */
  self?(): string[];
  /** The transports git may use. Only https (tests: a server of their own). */
  protocols?: string[];
  env?: NodeJS.ProcessEnv;
  /** Tests: a file in place of the system settings of git. */
  systemConfig?: string;
}

export interface MemberGit {
  /** `missing`, `old`, or null when git can be used. */
  problem(): Promise<'missing' | 'old' | null>;
  /** The address that git would really use for `url`. null: it does not say. */
  addressOf(url: string): Promise<string | null>;
  /** Asks the server for the repository. null: it can be read. */
  probe(url: string, signIn?: GitSignIn): Promise<GitTrouble | null>;
  /** The checkout into `dir`, which must not exist. null: complete. */
  clone(url: string, dir: string, signIn?: GitSignIn, signal?: AbortSignal): Promise<GitTrouble | null>;
  /** The stored address of `origin`, or null when `dir` is not the top of a checkout. */
  origin(dir: string): Promise<string | null>;
  /** Whether there is work that is not committed. null: git does not say. */
  dirty(dir: string): Promise<boolean | null>;
  /** The large files that are kept outside git. */
  largeFiles(dir: string, url: string, signIn?: GitSignIn, signal?: AbortSignal): Promise<'none' | 'fetched' | 'missing'>;
}

/** What git's own words (LC_ALL=C) mean. */
export function gitTrouble(stderr: string): GitTrouble {
  if (/no space left on device|not enough space|disk quota exceeded/i.test(stderr)) return 'no-space';
  if (/returned error: 3\d\d|unable to update url base from redirection/i.test(stderr)) return 'moved';
  if (/returned error: (?:40[134]|410)|authentication failed|could not read (?:username|password)|unable to get password|user interactivity has been disabled|terminal prompts disabled|repository .*not found|access denied/i.test(stderr)) return 'unreadable';
  if (/unable to access|could not resolve|failed to connect|timed out|returned error: (?:429|5\d\d)|rpc failed|early eof|hung up unexpectedly|connection (?:reset|refused)/i.test(stderr)) return 'unreachable';
  return 'other';
}

/** The environment of this process without anything that tells git where to look, what to use or whom to ask. */
function cleanEnv(from: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(from)) {
    // The certificates of a company network stay.
    if (/^GIT_SSL_CA(?:INFO|PATH)$/i.test(k)) env[k] = v;
    else if (!/^(?:GIT_.*|GCM_.*|SSH_ASKPASS.*|NETRC|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|XDG_CONFIG_HOME|LANG|LANGUAGE|LC_.*)$/i.test(k)) env[k] = v;
  }
  return env;
}

/** Answers the one question of the helper, for as long as the command runs. */
function serveSignIn(dir: string, signIn: GitSignIn, protocols: string[]): Promise<{ env: NodeJS.ProcessEnv; close(): void }> {
  const key = crypto.randomBytes(32).toString('hex');
  const name = crypto.randomBytes(16).toString('hex');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\apra-fleet-git-${name}` : path.join(dir, 's');
  const server = net.createServer((socket) => {
    let text = '';
    socket.setEncoding('utf-8');
    socket.on('error', () => { /* the helper went away */ });
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on('data', (d: string) => {
      text += d;
      if (text.length > 16_384) { socket.destroy(); return; }
      if (!text.includes('\n\n')) return;
      const [given, ...lines] = text.slice(0, text.indexOf('\n\n')).split('\n');
      const asked = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      const good = given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key))
        && protocols.includes(asked.protocol) && asked.host?.toLowerCase() === signIn.host;
      socket.end(good ? `username=${signIn.username}\npassword=${signIn.token}\n` : '\n');
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, () => {
      server.unref();
      resolve({ env: { [GIT_PIPE_ENV]: pipe, [GIT_KEY_ENV]: key }, close: () => { server.close(); } });
    });
  });
}

/** Ends a command of ours with everything it started. */
function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') spawn(windowsExecutable('taskkill'), ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    else process.kill(-pid, 'SIGKILL');
  } catch { /* it has ended */ }
}

interface RunOptions {
  cwd?: string;
  /** The address the command talks to: the settings that must hold are given for it too. */
  url?: string;
  signIn?: GitSignIn;
  signal?: AbortSignal;
  timeoutMs?: number;
  input?: string;
  /** Large files are fetched by their own program, which only works with its filter in the settings. */
  largeFiles?: boolean;
}

export function createMemberGit(deps: MemberGitDeps = {}): MemberGit {
  const protocols = deps.protocols ?? ['https'];
  const self = deps.self ?? resolveSelfCommand;
  let filters: Promise<string[]> | null = null;

  async function run(args: string[], o: RunOptions = {}): Promise<GitRun> {
    if (o.signal?.aborted) return { code: 1, stdout: '', trouble: 'aborted' };
    const names = o.largeFiles || args.includes('--name-only') || args[0] === '--version' ? [] : await (filters ??= systemFilters());
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'af-git-')));
    let served: Awaited<ReturnType<typeof serveSignIn>> | null = null;
    try {
      const home = path.join(dir, 'home');
      const hooks = path.join(dir, 'hooks');
      fs.mkdirSync(home);
      fs.mkdirSync(hooks);
      fs.writeFileSync(path.join(dir, 'config'), '');
      if (o.signIn) served = await serveSignIn(dir, o.signIn, protocols);
      const config: [string, string][] = [
        ['credential.helper', ''],
        ...(o.signIn ? [['credential.helper', `!${self().map((p) => escapeShellArg(process.platform === 'win32' ? p.replace(/\\/g, '/') : p)).join(' ')} git-credential --from-server`] as [string, string]] : []),
        ['credential.interactive', 'never'],
        ['core.askPass', ''],
        ['core.hooksPath', hooks],
        ['core.fsmonitor', 'false'],
        ['submodule.recurse', 'false'],
        ['protocol.allow', 'never'],
        ...protocols.map((p): [string, string] => [`protocol.${p}.allow`, 'always']),
        ['gc.auto', '0'],
        ['maintenance.auto', 'false'],
        ...['http', ...(o.url ? [`http.${o.url}`] : [])].flatMap((h): [string, string][] => [
          [`${h}.extraHeader`, ''], [`${h}.followRedirects`, 'false'], [`${h}.emptyAuth`, 'false'], [`${h}.cookieFile`, ''],
          [`${h}.lowSpeedLimit`, '1000'], [`${h}.lowSpeedTime`, '60'],
        ]),
        ...(process.platform === 'win32' ? [['core.longpaths', 'true'] as [string, string]] : []),
        ...(o.cwd ? [['safe.directory', o.cwd.replace(/\\/g, '/')] as [string, string]] : []),
        ...(o.largeFiles
          ? [['filter.lfs.clean', 'git-lfs clean -- %f'], ['filter.lfs.smudge', 'git-lfs smudge -- %f'], ['filter.lfs.process', 'git-lfs filter-process'], ['filter.lfs.required', 'true']] as [string, string][]
          : [...new Set(['lfs', ...names])].flatMap((f): [string, string][] => [[`filter.${f}.clean`, ''], [`filter.${f}.smudge`, ''], [`filter.${f}.process`, ''], [`filter.${f}.required`, 'false']])),
      ];
      const env: NodeJS.ProcessEnv = {
        ...cleanEnv(deps.env ?? process.env),
        HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
        GIT_CONFIG_GLOBAL: path.join(dir, 'config'),
        ...(deps.systemConfig ? { GIT_CONFIG_SYSTEM: deps.systemConfig } : {}),
        GIT_CONFIG_COUNT: String(config.length),
        ...Object.fromEntries(config.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_CEILING_DIRECTORIES: path.dirname(dir),
        ...(o.largeFiles ? {} : { GIT_LFS_SKIP_SMUDGE: '1' }),
        LC_ALL: 'C',
        ...served?.env,
      };
      return await new Promise<GitRun>((resolve, reject) => {
        const child = spawn(gitExecutable(), args, { cwd: o.cwd ?? dir, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let why: GitTrouble | null = null;
        const end = (as: GitTrouble): void => { why ??= as; if (child.pid) killTree(child.pid); };
        const timer = setTimeout(() => end('unreachable'), o.timeoutMs ?? LOCAL_MS);
        const abort = (): void => end('aborted');
        o.signal?.addEventListener('abort', abort, { once: true });
        const done = (): void => { clearTimeout(timer); o.signal?.removeEventListener('abort', abort); };
        child.stdout.setEncoding('utf-8').on('data', (d: string) => { if (stdout.length < MAX_OUTPUT) stdout += d; });
        child.stderr.setEncoding('utf-8').on('data', (d: string) => { stderr = (stderr + d).slice(-65_536); });
        child.stdin.on('error', () => { /* it did not read all of it */ });
        child.stdin.end(o.input ?? '');
        child.on('error', (err) => { done(); reject(err); });
        child.on('close', (code) => { done(); resolve({ code: why ? 1 : code ?? 1, stdout, trouble: why ?? gitTrouble(stderr) }); });
      });
    } finally {
      served?.close();
      // A program of git that is still ending can hold it for a moment.
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }

  /** The names of the filters in the system settings: a repository can ask for any of them. */
  async function systemFilters(): Promise<string[]> {
    const r = await run(['config', '--system', '--name-only', '--get-regexp', '^filter\\.']);
    return r.stdout.split('\n').flatMap((l) => { const m = /^filter\.(.+)\.[^.]+$/.exec(l.trim()); return m ? [m[1]] : []; });
  }

  const good = (r: GitRun): GitTrouble | null => (r.code === 0 ? null : r.trouble);

  return {
    async problem() {
      try {
        const r = await run(['--version']);
        const m = /(\d+)\.(\d+)/.exec(r.stdout);
        if (r.code !== 0 || !m) return 'missing';
        const [a, b] = [Number(m[1]), Number(m[2])];
        return a > MIN_GIT[0] || (a === MIN_GIT[0] && b >= MIN_GIT[1]) ? null : 'old';
      } catch (err: any) {
        if (err instanceof GitNotFoundError || err?.code === 'ENOENT') return 'missing';
        throw err;
      }
    },
    async addressOf(url) {
      const r = await run(['ls-remote', '--get-url', '--', url], { url });
      return r.code === 0 ? r.stdout.trim() : null;
    },
    probe: async (url, signIn) => good(await run(['ls-remote', '--', url, 'HEAD'], { url, signIn, timeoutMs: PROBE_MS })),
    clone: async (url, dir, signIn, signal) => good(await run([
      'clone', '--quiet', '--no-recurse-submodules', '--template=',
      // Kept in the checkout: the member needs it there too.
      ...(process.platform === 'win32' ? ['--config', 'core.longpaths=true'] : []),
      '--', url, dir,
    ], { url, signIn, signal, timeoutMs: CLONE_MS })),
    async origin(dir) {
      const top = await run(['rev-parse', '--show-prefix'], { cwd: dir });
      if (top.code !== 0 || top.stdout.trim() !== '') return null;
      const r = await run(['config', '--local', '--get', 'remote.origin.url'], { cwd: dir });
      return r.code === 0 ? r.stdout.trim() || null : null;
    },
    async dirty(dir) {
      const r = await run(['status', '--porcelain', '--ignore-submodules=dirty'], { cwd: dir });
      return r.code === 0 ? r.stdout.trim() !== '' : null;
    },
    async largeFiles(dir, url, signIn, signal) {
      const files = await run(['ls-files', '-z'], { cwd: dir, signal });
      const attrs = files.code === 0 ? await run(['check-attr', '--stdin', '-z', 'filter'], { cwd: dir, signal, input: files.stdout }) : files;
      if (attrs.code !== 0) return 'missing';
      // path NUL attribute NUL value NUL
      if (!attrs.stdout.split('\0').some((v, i) => i % 3 === 2 && v === 'lfs')) return 'none';
      const o = { cwd: dir, url, signIn, signal, largeFiles: true };
      try {
        const env = await run(['lfs', 'env'], o);
        const at = /^Endpoint=(\S+)/m.exec(env.stdout)?.[1];
        // The repository itself can name another server for them.
        if (env.code !== 0 || !at || new URL(at).host !== new URL(url).host || !protocols.includes(new URL(at).protocol.slice(0, -1))) return 'missing';
        return (await run(['lfs', 'pull'], { ...o, timeoutMs: CLONE_MS })).code === 0 ? 'fetched' : 'missing';
      } catch { return 'missing'; }
    },
  };
}
