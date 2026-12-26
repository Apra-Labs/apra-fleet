/**
 * The command that writes a git sign-in file on a member, run for real in a
 * temp home: it replaces the file in one step, says loudly when it could not
 * (the old file then stays), leaves no temp file, and the digest tells which
 * token git gets. Fake values only.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { otherAccountsOn } from './test-helpers.js';
import { LinuxCommands } from '../src/os/linux.js';
import { WindowsCommands } from '../src/os/windows.js';
import { WindowsGitBashCommands } from '../src/os/windows-gitbash.js';
import { GIT_HELPER_GONE, GIT_HELPER_NOT_WRITTEN, GIT_HELPER_SHA256, GIT_HELPER_THERE, GIT_HELPER_UNRESTRICTED, type OsCommands } from '../src/os/os-commands.js';

const win = process.platform === 'win32';
const shells: [string, OsCommands][] = win ? [['PowerShell', new WindowsCommands()], ['Git Bash', new WindowsGitBashCommands()]] : [['sh', new LinuxCommands()]];
const sha = (v: string) => GIT_HELPER_SHA256 + crypto.createHash('sha256').update(v).digest('hex');

/** Each character that a shell, printf or echo treats specially, alone and together. */
const POSIX_TOKENS = [...`%"'$\`\\&^ `].map((c) => `a${c}b${c}`).concat(`%s%d%\\ "q" 'r' $HOME \`id\` \\n\\t\\\\0 & ^ !z`, `'`, `''`);

let dir: string;
let holder: ChildProcess | null = null;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helper write-'));
  // A home whose files everybody may read, unless they are restricted.
  if (win) execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)R']);
});
afterEach(() => { holder?.kill(); holder = null; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

function run(shell: string, cmd: string, more: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const [file, args] = shell === 'PowerShell'
    ? ['powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue'; ${cmd}`, 'utf16le').toString('base64')]]
    : [win ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'sh', ['-c', cmd]];
  return new Promise((resolve) => execFile(file, args, { env: { ...process.env, HOME: dir, USERPROFILE: dir, ...more }, encoding: 'utf-8' }, (err, stdout, stderr) =>
    resolve({ code: err ? Number((err as { code?: unknown }).code ?? 1) : 0, stdout, stderr })));
}

/** Another program holds the file, sharing nothing, for `ms`. */
async function hold(file: string, ms: number): Promise<void> {
  holder = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$f=[IO.File]::Open('${file}','Open','Read','None'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds ${ms}; $f.Dispose(); Start-Sleep 20`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((r) => holder!.stdout!.once('data', () => r()));
}

describe.each(shells)('%s', (shell, cmds) => {
  const write = (token: string) => run(shell, cmds.gitCredentialHelperWrite('github.com', 'x-access-token', token, 'lab', undefined, 'm1'));
  const digest = async () => (await run(shell, cmds.gitCredentialHelperDigest('lab', 'm1'))).stdout.trim();
  const helper = () => fs.readdirSync(dir).filter((f) => f.startsWith('.fleet-git-credential'));

  it('writes, replaces and removes; the digest is that of the token git gets, and shows no token', async () => {
    expect(await digest()).toBe(GIT_HELPER_GONE);
    // Characters the shells and cmd.exe treat specially. (A batch file cannot
    // echo a double quote or a percent sign written this way; no git host uses one in a token.)
    for (const token of ['first-token', 'sec&o^nd$t`o|k<e>n', ...(win ? [] : POSIX_TOKENS)]) {
      expect(await write(token)).toMatchObject({ code: 0, stderr: '' });
      expect(helper()).toHaveLength(1);
      expect(await digest()).toBe(sha(token));
    }
    await write('last');
    const file = path.join(dir, helper()[0]);
    if (win) {
      expect(otherAccountsOn(file)).toEqual([]);
      expect(fs.readFileSync(file, 'utf-8')).toMatch(/^@echo off\r\necho protocol=https\r\necho host=github\.com\r\necho username=x-access-token\r\necho password=last/);
    } else {
      expect(fs.statSync(file).mode & 0o777).toBe(0o700);
    }
    await run(shell, cmds.gitCredentialHelperRemove('github.com', 'lab', undefined, 'm1'));
    expect(helper()).toEqual([]);
  }, 60_000);

  it.runIf(win)('a user whose bare name is no account (a cloud-joined PC, a service): written and restricted all the same', async () => {
    const cmd = cmds.gitCredentialHelperWrite('github.com', 'x-access-token', 'tok', 'lab', undefined, 'm1');
    for (const USERNAME of ['no-such-user-here', '']) {
      for (let i = 0; i < 2; i++) expect(await run(shell, cmd, { USERNAME })).toMatchObject({ code: 0, stderr: '' });
      expect(await digest()).toBe(sha('tok'));
      expect(otherAccountsOn(path.join(dir, helper()[0]))).toEqual([]);
      await run(shell, cmds.gitCredentialHelperRemove('github.com', 'lab', undefined, 'm1'));
    }
  }, 60_000);

  // The command that restricts the file, made to fail or taken away.
  const broken: [string, string, NodeJS.ProcessEnv?][] = shell === 'PowerShell'
    ? [['fails', "function icacls { cmd /c 'echo Zugriff verweigert 1>&2 & exit 5' }; "], ['is missing', "$env:PATH = ''; "]]
    : shell === 'Git Bash'
      ? [['fails', 'icacls() { echo "Zugriff verweigert" >&2; return 5; }; '], ['is missing', 'PATH=/usr/bin; ']]
      : [['fails', 'chmod() { [ "$1" = 600 ] && return 1; command chmod "$@"; }; ']];
  it.each(broken)('the tool that restricts the file %s: the sign-in is written as before and works, and the answer says so', async (_n, before) => {
    for (const token of ['one', 'two']) {
      const r = await run(shell, before + cmds.gitCredentialHelperWrite('github.com', 'x-access-token', token, 'lab', undefined, 'm1'));
      expect(r).toEqual({ code: 0, stdout: expect.stringMatching(new RegExp(`^${GIT_HELPER_UNRESTRICTED}\\s*$`)), stderr: '' });
      expect(await digest()).toBe(sha(token));
      expect(helper()).toHaveLength(1);
    }
    expect((await write('three')).stdout).toBe('');
    if (win) expect(otherAccountsOn(path.join(dir, helper()[0]))).toEqual([]);
  }, 60_000);

  it('no temp file can be made: the file itself is written, restricted', async () => {
    await write('one');
    fs.mkdirSync(path.join(dir, `${helper()[0]}.tmp`, 'x'), { recursive: true });
    expect(await write('two')).toMatchObject({ code: 0, stdout: '' });
    expect(await digest()).toBe(sha('two'));
    if (win) expect(otherAccountsOn(path.join(dir, helper().find((f) => !f.endsWith('.tmp'))!))).toEqual([]);
  }, 60_000);

  it.runIf(shell === 'PowerShell')('PowerShell in constrained language mode: written as before', async () => {
    const r = await run(shell, `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; ${cmds.gitCredentialHelperWrite('github.com', 'x-access-token', 'tok', 'lab', undefined, 'm1')}`);
    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(await digest()).toBe(sha('tok'));
  }, 60_000);

  it('a temp file that a killed write left behind counts as not removed, and goes with the removal and with the next write', async () => {
    await write('one');
    const tmp = path.join(dir, `${helper()[0]}.tmp`);
    fs.rmSync(path.join(dir, helper()[0]));
    fs.writeFileSync(tmp, 'left behind');
    expect((await run(shell, cmds.gitCredentialHelperCheck('lab', 'm1'))).stdout.trim()).toBe(GIT_HELPER_THERE);
    await run(shell, cmds.gitCredentialHelperRemove('github.com', 'lab', undefined, 'm1'));
    expect(helper()).toEqual([]);
    fs.writeFileSync(tmp, 'left behind');
    await write('two');
    expect(helper()).toHaveLength(1);
    expect(await digest()).toBe(sha('two'));
  }, 60_000);

  it.runIf(win)('a file another program holds: a clear error, no token in it, the old file stays, no temp file', async () => {
    await write('old-token');
    const file = path.join(dir, helper()[0]);
    const before = fs.readFileSync(file, 'utf-8');
    await hold(file, 60_000);
    const r = await write('new-token');
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(GIT_HELPER_NOT_WRITTEN);
    expect(r.stderr + r.stdout).not.toContain('new-token');
    expect(helper()).toHaveLength(1);
    holder!.kill();
    await new Promise((res) => holder!.once('exit', res));
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  }, 60_000);

  it.runIf(win)('a file another program holds for a moment only is replaced', async () => {
    await write('old-token');
    await hold(path.join(dir, helper()[0]), 1200);
    expect(await write('new-token')).toMatchObject({ code: 0, stderr: '' });
    expect(await digest()).toBe(sha('new-token'));
    expect(helper()).toHaveLength(1);
  }, 60_000);

  it.runIf(!win)('readable by the user only also where an earlier file was not, and where the command that restricts it fails', async () => {
    await write('one');
    const file = path.join(dir, helper()[0]);
    fs.chmodSync(file, 0o755);
    const r = await run(shell, `umask 022; chmod() { [ "$1" = 600 ] && return 1; command chmod "$@"; }; ${cmds.gitCredentialHelperWrite('github.com', 'x-access-token', 'two', 'lab', undefined, 'm1')}; umask`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o700);
    // The rest of the shell keeps its own mask.
    expect(r.stdout.trim()).toMatch(/0?022$/);
  });

  it.runIf(!win)('a home that cannot be written: a clear error and nothing left', async () => {
    if (process.getuid?.() === 0) return;
    fs.chmodSync(dir, 0o500);
    const r = await write('new-token');
    fs.chmodSync(dir, 0o700);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(GIT_HELPER_NOT_WRITTEN);
    expect(helper()).toEqual([]);
  });
});
