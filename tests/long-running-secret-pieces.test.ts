/**
 * A long_running command that starts a PowerShell itself: its error repeats
 * the command wrapped, with no "..." to tell. task.log must hold no piece of
 * the value, because monitor_task on a restarted server no longer knows it.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolveGitBashPath } from '../src/os/windows-gitbash.js';
import { generateTaskWrapper, generateTaskWrapperWindows } from '../src/services/cloud/task-wrapper.js';
import { knownSecretForms, redactSecretValues, secretPieceSpellings } from '../src/utils/redact-known-secrets.js';
import { longestPiece, MADE_UP_TOKEN as TOKEN, REDACTED as M } from './helpers/secret-pieces.js';

const windows = process.platform === 'win32';
const gitBash = windows ? (() => { try { return resolveGitBashPath(); } catch { return undefined; } })() : undefined;
const bash = windows ? gitBash : '/bin/bash';
const SHORT = 'Kq7Zp2xVb9Lm4Rt';
const SPLIT = 'Kq7Zp2xVb9;Lm4Rt8Wn3Yc6Hd1'; // bash runs what follows the ";" as a command

let root: string;
beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-task-pieces-')); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const run = (exe: string, args: string[], env = {}) => new Promise<void>((done) => {
  spawn(exe, args, { stdio: 'ignore', env: { ...process.env, ...env } }).on('close', () => done()).on('error', () => done());
});

let count = 0;
let statusFile = '';
const status = () => JSON.parse(fs.readFileSync(statusFile, 'utf-8'));
async function taskLog(kind: 'windows-gitbash' | 'windows-powershell' | 'posix', command: string, secret: string, setup = ''): Promise<string> {
  const taskId = `task-${++count}`;
  const config = { taskId, command, maxRetries: 0, activityIntervalSec: 1, redactForms: knownSecretForms([secret]), pieceForms: secretPieceSpellings(secret) };
  let dir = path.join(root, taskId);
  fs.mkdirSync(dir);
  if (kind === 'posix') {
    const script = path.join(dir, 'run.sh');
    fs.writeFileSync(script, setup + generateTaskWrapper(config));
    await run(bash!, [script.replace(/\\/g, '/')], { HOME: dir.replace(/\\/g, '/') });
    dir = path.join(dir, '.fleet-tasks', taskId);
    statusFile = path.join(dir, 'status.json');
  } else {
    fs.writeFileSync(path.join(dir, 'run.ps1'), generateTaskWrapperWindows({ ...config, commandShell: kind === 'windows-gitbash' ? 'bash' : 'powershell' }));
    await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'run.ps1'), '-TaskDir', dir, ...(kind === 'windows-gitbash' ? ['-BashExe', gitBash!] : [])]);
  }
  const raw = fs.readFileSync(path.join(dir, 'task.log'));
  return raw.toString(raw[0] === 0xff ? 'utf16le' : 'utf-8');
}

// The value at different columns, so that the wrap falls on different places of it.
const nested = (secret: string, bashQuotes: boolean) => [0, 9, 18, 27, 36, 45].flatMap((pad) => [
  `Get-Item '${'d'.repeat(pad)}${secret}'`,
  `${'v'.repeat(pad + 1)}=''${secret}'' none.exe list --server main`,
]).map((c) => (bashQuotes ? `powershell -NoProfile -Command "${c}"` : `powershell -NoProfile -Command "${c}" 2>&1`)).join('; ');

describe.runIf(windows)('task.log of a command whose own PowerShell fails', () => {
  it('the shell does wrap the value without a cut mark', () => {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', `Get-Item '${'d'.repeat(18)}${TOKEN}'`], { encoding: 'utf-8' });
    expect(longestPiece(r.stderr, TOKEN)).toBeGreaterThan(20);
  }, 60_000);

  for (const secret of [TOKEN, SHORT]) {
    it.runIf(gitBash)(`Git Bash member, a secret of ${secret.length} characters`, async () => {
      const log = await taskLog('windows-gitbash', nested(secret, true), secret);
      expect(log).toContain(M);
      expect(longestPiece(log, secret), log).toBeLessThan(6);
    }, 180_000);

    it(`PowerShell member, a secret of ${secret.length} characters`, async () => {
      const log = await taskLog('windows-powershell', `$ErrorActionPreference = 'Continue'; ${nested(secret, false)}`, secret);
      expect(log).toContain(M);
      expect(longestPiece(log, secret), log).toBeLessThan(6);
    }, 180_000);

    it.runIf(gitBash)(`bash wrapper, a secret of ${secret.length} characters`, async () => {
      const log = await taskLog('posix', nested(secret, true), secret);
      expect(log).toContain(M);
      expect(longestPiece(log, secret), log).toBeLessThan(6);
    }, 180_000);
  }
});

describe.runIf(!!bash)('the bash wrapper on given lines', () => {
  const printed = (lines: string[], secret: string) => taskLog('posix', `cat <<'EOF'\n${lines.join('\n')}\nEOF`, secret);

  it('masks a cut or wrapped value, also at a line end, and leaves the rest', async () => {
    const t = TOKEN;
    const log = await printed([
      `start ${t.slice(0, 10)}`,
      `+ X='${t.slice(0, 25)} ...`, `(X=${t.slice(0, 5)}...${t.slice(-6)}:String)`, `+ ... ${t.slice(-20)}' cmd`,
      'At line:1 char:1', `+ X='${t.slice(0, 14)}`, `+ ${t.slice(14)}'`, 'an ordinary line with $(x) `y` \\n *',
    ], t);
    expect(log).toBe([
      `start ${M}`, `+ X='${M} ...`, `(X=${M}...${M}:String)`, `+ ... ${M}' cmd`,
      'At line:1 char:1', `+ X='${M}`, `+ ${M}'`, 'an ordinary line with $(x) `y` \\n *', '',
    ].join('\n'));
  }, 60_000);

  it('agrees with the server on what stays readable', async () => {
    for (const [secret, text] of [
      ['1234567890123456', 'At line:1 {"ts":12345678} ...'],
      ['correct-horse-battery-staple-production', 'CategoryInfo production... the battery staple ======== 00000000'],
      ['fleet-2026', 'CategoryInfo fleet ... 2026 ... fleets'],
    ]) {
      expect((await printed([text], secret)).trimEnd()).toBe(text);
      expect(redactSecretValues(text, [secret], M)).toBe(text);
    }
  }, 60_000);

  it('masks what bash repeats after a quoting mistake, and keeps the exit code', async () => {
    const log = await taskLog('posix', `(X=''${SPLIT}'' ./tool) 2>&1 | tail -5; exit 7`, SPLIT);
    expect(log).toContain(`${M}: command not found`);
    expect(fs.readdirSync(path.dirname(statusFile)).filter((f) => /cmd|mask|run/.test(f))).toEqual([]);
    expect(longestPiece(log, SPLIT), log).toBeLessThan(6);
    expect(status()).toMatchObject({ status: 'failed', exitCode: 7 });
  }, 60_000);

  it('writes nothing it could not check, and keeps the exit code', async () => {
    const dir = path.join(root, 'no-awk');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'awk'), '#!/bin/bash\nexit 3\n', { mode: 0o755 });
    const log = await taskLog('posix', `echo ${TOKEN}; echo done; exit 7`, TOKEN, `PATH="$(cd '${dir.replace(/\\/g, '/')}' && pwd):$PATH"\n`);
    expect(log).toMatch(/^\[fleet-task\] the rest of the output is not shown: awk .*\n$/);
    expect(status()).toMatchObject({ status: 'failed', exitCode: 7 });
  }, 60_000);

  it('shows a line as soon as it is printed', async () => {
    const log = await taskLog('posix', `echo first; for i in {1..100}; do grep -q first "$HOME/.fleet-tasks/task-${count + 1}/task.log" && break; sleep 0.1; done; echo "waited $i"`, TOKEN);
    expect(log).toMatch(/^first\nwaited \d{1,2}\n$/);
  }, 60_000);

  it('stays fast on a long line and with a long key', async () => {
    const noise = Array.from({ length: 1000 }, (_, i) => createHash('sha256').update(`${i}`).digest('base64')).join('');
    const key = Array.from({ length: 26 }, (_, i) => createHash('sha512').update(`${i}`).digest('base64').slice(0, 64)).join('\n');
    const t0 = Date.now();
    expect(await printed([`${noise} ... ${TOKEN.slice(20, 28)}`], TOKEN)).toBe(`${noise} ... ${M}\n`);
    const steps = Array.from({ length: 2000 }, (_, i) => `step ${i} ... src/app/module-${i}.ts ok`);
    expect(await printed([...steps, `x ${key.slice(100, 120)}`], key)).toBe([...steps, `x ${M}`, ''].join('\n'));
    expect(Date.now() - t0).toBeLessThan(30_000);
  }, 90_000);

  it('masks at every cut of a line that starts with one', async () => {
    const t = TOKEN;
    expect(await printed([`... a ....${t.slice(-6)} b ${t.slice(0, 5)}... c`, `...${t.slice(-6)}...${t.slice(0, 5)} ... d`], t))
      .toBe(`... a ....${M} b ${M}... c\n...${M}...${M} ... d\n`);
  }, 60_000);

  it('masks the end of a short value with characters of several bytes', async () => {
    const t = [...'\u6f22\u5b57\u30d1\u30b9\u30ef\u30fc\u30c9\u79d8\u5bc6\u9375\u3042\u3044\u3046'].join('');
    expect(await printed([`x ....${t.slice(3)} y`, `x ${t.slice(0, 10)}... y`], t)).toBe(`x ....${M} y\nx ${M}... y\n`);
  }, 60_000);

  it.each([SHORT, TOKEN])('masks a task that prints its own mask list (%s)', async (secret) => {
    const log = await taskLog('posix', 'cat ~/.fleet-tasks/*/mask.list; grep -r . ~/.fleet-tasks/*/mask.list /dev/null', secret);
    expect(log.split('\n').length).toBeGreaterThan(20);
    expect(longestPiece(log, secret), log).toBeLessThan(4);
  }, 60_000);

  it('a value with characters that are special to a shell pattern', async () => {
    const t = 'a*b?[c]\\d$e"f\'g`h!i(j)k{l}m';
    const log = await printed([`At line:1 X=${t.slice(0, 20)} ...`, `... ${t.slice(6)}`], t);
    expect(log).toBe(`At line:1 X=${M} ...\n... ${M}\n`);
  }, 60_000);

  it('stays fast on a long log with cuts', async () => {
    const t0 = Date.now();
    const log = await taskLog('posix', `echo CategoryInfo; for i in {1..5000}; do echo "step $i of the build ... src/app/module-$i.ts ok"; done`, TOKEN);
    expect(log.split('\n').length).toBe(5002);
    expect(Date.now() - t0).toBeLessThan(30_000);
  }, 90_000);
});
