/**
 * apra-fleet on the user's PATH (src/cli/user-path.ts), driven through the
 * install and uninstall commands' own steps with a fake registry and a temp home.
 * Links are emulated on Windows, where making one needs a privilege; on Linux
 * and macOS the real file system is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALL_CONFIG_PATH, readInstallConfig, writeInstallConfig, type UserPathRecord } from '../src/cli/config.js';
import {
  _registryScripts, _setUserPathDeps, readUserPathRecord, realUserPathRegistry, removeRecordedUserPath, runUserPathStep,
  type UserPathDeps, type UserPathStepOptions,
} from '../src/cli/user-path.js';

const WIN_HOST = process.platform === 'win32';
const FULL: UserPathStepOptions = { packaged: true, member: false, nonDefaultInstance: false };
const step = (over: Partial<UserPathStepOptions> = {}) => runUserPathStep({ ...FULL, ...over });
const record = (): UserPathRecord | undefined => readInstallConfig().path;

beforeEach(() => {
  fs.rmSync(INSTALL_CONFIG_PATH, { force: true });
  writeInstallConfig('claude', 'all', 'all');
});
afterEach(() => _setUserPathDeps(null));

describe('Windows user Path', () => {
  const HOME = "C:\\Users\\Zo\u00eb O'Neil";
  const BIN = `${HOME}\\.apra-fleet\\bin`;
  let reg: { value: string | null; kind: string | null; machinePath: string; writes: number; fail?: string };

  const deps = (over: Partial<UserPathDeps> = {}): UserPathDeps => ({
    platform: 'win32', env: { USERPROFILE: HOME, PATHEXT: '.EXE;.CMD' }, home: HOME, accountHome: () => HOME, accountShell: () => null,
    binDir: BIN, fs,
    registry: {
      read: () => { if (reg.fail) throw new Error(reg.fail); return { value: reg.value, kind: reg.kind, machinePath: reg.machinePath }; },
      write: ({ expected, next, kind }) => {
        expect(expected).toBe(reg.value);
        reg.value = next; reg.kind = next === null ? null : kind; reg.writes++;
      },
    },
    ...over,
  });
  const start = (value: string | null, kind: string | null = 'String') => {
    reg = { value, kind, machinePath: 'C:\\Windows', writes: 0 };
    _setUserPathDeps(deps());
  };

  it.each(['String', 'ExpandString'])('appends to a %s value, keeps its kind and its unexpanded entries, and uninstall restores it', kind => {
    for (const before of ['%USERPROFILE%\\go\\bin;C:\\Tools', 'C:\\Tools;', '']) {
      start(before, kind);
      expect(step()).toEqual({ added: true, notes: [] });
      expect(reg.value!.startsWith(before)).toBe(true);
      expect(reg.value!.split(';').filter(Boolean).pop()).toBe(BIN);
      expect(reg.kind).toBe(kind);
      expect(removeRecordedUserPath(false)).toMatchObject({ removed: [`${BIN} from your user Path`], failed: [] });
      expect(reg).toMatchObject({ value: before, kind });
      fs.rmSync(INSTALL_CONFIG_PATH);
    }
  });

  it('creates a missing value as REG_EXPAND_SZ and uninstall deletes it again', () => {
    start(null, null);
    expect(step().added).toBe(true);
    expect(reg).toMatchObject({ value: BIN, kind: 'ExpandString' });
    removeRecordedUserPath(false);
    expect(reg.value).toBeNull();
  });

  it('a second install writes nothing', () => {
    start('C:\\Tools');
    step();
    expect(step()).toEqual({ added: false, notes: [] });
    expect(reg.writes).toBe(1);
  });

  it.each([`${BIN.toUpperCase()}\\`, '%USERPROFILE%\\.apra-fleet\\bin', `"${BIN}"`])('an entry made by hand (%s) is enough, and uninstall leaves it', entry => {
    start(`${entry};C:\\Tools`);
    expect(step().added).toBe(false);
    expect(reg.writes).toBe(0);
    expect(record()).toBeUndefined();
    expect(removeRecordedUserPath(false).removed).toEqual([]);
    expect(reg.value).toBe(`${entry};C:\\Tools`);
  });

  it('uninstall leaves a hand-made spelling next to the entry it added', () => {
    start('C:\\Tools');
    step();
    reg.value = `${BIN}\\;${reg.value}`;
    removeRecordedUserPath(false);
    expect(reg.value).toBe(`${BIN}\\;C:\\Tools`);
  });

  it('an entry the user removed stays removed, is named once, and --path adds it again', () => {
    start('C:\\Tools');
    step();
    reg.value = 'C:\\Tools';
    expect(step().notes.join()).toContain('--path');
    expect(step()).toEqual({ added: false, notes: [] });
    expect(reg.value).toBe('C:\\Tools');
    expect(step({ flag: 'path' }).added).toBe(true);
    expect(reg.value).toBe(`C:\\Tools;${BIN}`);
    // Also when --path is what notices that it is gone.
    reg.value = 'C:\\Tools';
    expect(step({ flag: 'path' })).toEqual({ added: true, notes: [] });
  });

  it('--no-path takes the entry off and later installs respect it, until --path', () => {
    start('C:\\Tools');
    step();
    step({ flag: 'no-path' });
    expect(reg.value).toBe('C:\\Tools');
    // The installer of an update gets neither flag; it also rewrites the provider entry.
    writeInstallConfig('claude', 'all', 'all');
    expect(step()).toEqual({ added: false, notes: [] });
    expect(reg.value).toBe('C:\\Tools');
    expect(step({ flag: 'path' }).added).toBe(true);
    expect(record()).toEqual({ entry: BIN });
  });

  it.each<[string, Partial<UserPathStepOptions>, Partial<UserPathDeps>]>([
    ['a member install', { member: true }, {}],
    ['an npm or dev install', { packaged: false }, {}],
    ['another data folder or port', { nonDefaultInstance: true }, {}],
    ['a redirected home', {}, { accountHome: () => 'C:\\Users\\somebody-else' }],
    ['an unknown account', {}, { accountHome: () => null }],
  ])('%s does not touch the registry', (_name, opts, over) => {
    start('C:\\Tools');
    _setUserPathDeps(deps({ ...over, registry: { read: () => { throw new Error('read'); }, write: () => { throw new Error('write'); } } }));
    expect(step(opts)).toEqual({ added: false, notes: [] });
  });

  it('a member install with --path does, and its next upgrade keeps it', () => {
    start('C:\\Tools');
    expect(step({ member: true, flag: 'path' }).added).toBe(true);
    reg.value = 'C:\\Tools';
    expect(step({ member: true }).notes.join()).toContain('was taken off');
  });

  it('a failing registry is one note with the full path, for install and uninstall', () => {
    start('C:\\Tools');
    step();
    reg.fail = 'access denied';
    const r = step();
    expect(r.added).toBe(false);
    expect(r.notes).toEqual([expect.stringContaining(`apra-fleet could not be put on PATH (access denied). Use the full path: ${BIN}\\apra-fleet.exe. To try PATH again: `)]);
    expect(r.notes[0]).toMatch(/apra-fleet\.exe"? install --path/);
    expect(removeRecordedUserPath(false)).toMatchObject({ removed: [], failed: [expect.stringContaining('access denied')] });
    // --no-path that could not finish keeps the entry on record for the uninstall.
    step({ flag: 'no-path' });
    expect(record()).toEqual({ optOut: true, entry: BIN });
  });

  it('a write that times out after the value was changed is recorded, so uninstall can take it off', () => {
    start('C:\\Tools');
    const base = deps();
    _setUserPathDeps({ ...base, registry: { read: base.registry.read, write: (c, t) => { base.registry.write(c, t); throw new Error('no answer in time'); } } });
    expect(step()).toEqual({ added: true, notes: [] });
    expect(removeRecordedUserPath(false).failed).toEqual([]);
    expect(reg.value).toBe('C:\\Tools');
  });

  it('refuses a value that is not text and one that would get too long', () => {
    start('x', 'MultiString');
    expect(step().notes.join()).toContain('MultiString');
    start('x'.repeat(32_760));
    expect(step().notes.join()).toContain('longer than Windows allows');
    expect(reg.writes).toBe(0);
  });

  // Off Windows a Windows folder name cannot lead to a real file.
  it.runIf(WIN_HOST)('names another apra-fleet that comes first, from the machine Path too', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-'));
    fs.writeFileSync(path.join(dir, 'apra-fleet.cmd'), '');
    start('C:\\Tools');
    reg.machinePath = dir;
    const r = step();
    expect(r.notes.join().toLowerCase()).toContain(`another apra-fleet comes first on path: ${path.join(dir, 'apra-fleet.cmd').toLowerCase()}`);
    expect(r.notes.join()).toContain('npm uninstall -g @apralabs/apra-fleet');
    expect(r.added).toBe(false);
    expect(reg.value).toBe(`C:\\Tools;${BIN}`);
  });

  it('a dry run of the uninstall names the entry and changes nothing', () => {
    start('C:\\Tools');
    step();
    expect(removeRecordedUserPath(true).removed).toHaveLength(1);
    expect(reg.value).toBe(`C:\\Tools;${BIN}`);
  });

  it('the real registry runner refuses to work under a test', () => {
    expect(() => realUserPathRegistry.read(1000)).toThrow('not used in tests');
    expect(() => realUserPathRegistry.write({ expected: null, next: null, kind: 'String' }, 1000)).toThrow('not used in tests');
  });

  // The real PowerShell with the registry key replaced by an object in memory.
  it.runIf(WIN_HOST)('the PowerShell scripts carry any text, keep the kind and refuse a changed value', () => {
    const KEY_LINE = /^\$k = \[Microsoft\.Win32\.Registry\].*$/m;
    const run = (script: string, input: unknown, stored: string | null, tail = '') => {
      expect(script).toMatch(KEY_LINE);
      const b64 = (t: string) => Buffer.from(t).toString('base64');
      const fake = `$k = New-Object psobject; $global:stored = if ($env:FAKE_PATH) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:FAKE_PATH)) } else { $null }
$k | Add-Member ScriptMethod GetValue { $global:stored }
$k | Add-Member ScriptMethod GetValueKind { [Microsoft.Win32.RegistryValueKind]::ExpandString }
$k | Add-Member ScriptMethod SetValue { $global:stored = $args[1]; $global:done = 'set ' + $args[0] + ' ' + $args[2] }
$k | Add-Member ScriptMethod DeleteValue { $global:done = 'delete ' + $args[0] }
$k | Add-Member ScriptMethod Close { }`;
      const patched = script.replace(KEY_LINE, () => fake).replace(/^try \{ \[Environment\]::SetEnvironmentVariable.*$/m, '');
      expect(patched).not.toMatch(/CurrentUser|SetEnvironmentVariable/);
      return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(patched + tail, 'utf16le').toString('base64')],
        { input: b64(JSON.stringify(input)), env: { ...process.env, FAKE_PATH: stored === null ? '' : b64(stored) }, encoding: 'utf8', stdio: 'pipe' });
    };
    const decode = (s: string) => { const { machinePath: _shown, ...rest } = JSON.parse(Buffer.from(s.trim(), 'base64').toString()); return rest; };
    const tail = `[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress @{ v = $global:stored; done = $global:done }))))`;
    const old = `%USERPROFILE%\\x;C:\\\u4e2d "q" '${'y'.repeat(3000)}`;

    expect(decode(run(_registryScripts.READ_SCRIPT, {}, old))).toEqual({ value: old, kind: 'ExpandString' });
    expect(decode(run(_registryScripts.READ_SCRIPT, {}, null))).toEqual({ value: null, kind: null });
    expect(decode(run(_registryScripts.WRITE_SCRIPT, { expected: old, next: `${old};${BIN}`, kind: 'String' }, old, tail)))
      .toEqual({ v: `${old};${BIN}`, done: 'set Path String' });
    expect(decode(run(_registryScripts.WRITE_SCRIPT, { expected: null, next: BIN, kind: 'ExpandString' }, null, tail)).done).toBe('set Path ExpandString');
    expect(decode(run(_registryScripts.WRITE_SCRIPT, { expected: BIN, next: null, kind: 'ExpandString' }, BIN, tail)).done).toBe('delete Path');
    expect(() => run(_registryScripts.WRITE_SCRIPT, { expected: 'a', next: 'b', kind: 'String' }, 'A', tail)).toThrow(/changed by another program/);
  });
});

/** The file calls with links kept in memory, for a Windows host. */
function fsWithFakeLinks(): UserPathDeps['fs'] {
  const links = new Map<string, string>();
  return {
    ...fs,
    lstatSync: ((p: string) => (links.has(p) ? { isSymbolicLink: () => true, isFile: () => false, nlink: 1 } : fs.lstatSync(p))) as any,
    readlinkSync: ((p: string) => links.get(p) ?? fs.readlinkSync(p)) as any,
    symlinkSync: ((target: string, p: string) => { links.set(p, target); }) as any,
    readFileSync: ((p: string, o: any) => fs.readFileSync(links.get(p) ?? p, o)) as any,
    unlinkSync: ((p: string) => { if (!links.delete(p)) fs.unlinkSync(p); }) as any,
  };
}

/** A POSIX-shaped name of a temp folder; on Windows it works while the temp folder is on the current drive. */
const posixTmp = os.tmpdir().replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
const usable = !WIN_HOST || path.parse(os.tmpdir()).root.toLowerCase() === path.parse(process.cwd()).root.toLowerCase();

/** What Ubuntu puts in a new home. */
const UBUNTU_PROFILE = `# ~/.profile: executed by the command interpreter for login shells.
# This file is not read by bash(1), if ~/.bash_profile or ~/.bash_login
# exists.

# if running bash
if [ -n "$BASH_VERSION" ]; then
    # include .bashrc if it exists
    if [ -f "$HOME/.bashrc" ]; then
\t. "$HOME/.bashrc"
    fi
fi

# set PATH so it includes user's private bin if it exists
if [ -d "$HOME/.local/bin" ] ; then
    PATH="$HOME/.local/bin:$PATH"
fi
`;

describe.runIf(usable)('Linux and macOS', () => {
  let home: string;
  let d: UserPathDeps;
  const at = (...p: string[]) => path.posix.join(home, ...p);
  const read = (...p: string[]) => fs.readFileSync(at(...p), 'latin1');
  const LINK = () => at('.local', 'bin', 'apra-fleet');
  const BINARY = () => at('.apra-fleet', 'bin', 'apra-fleet');
  const linkTarget = () => d.fs.readlinkSync(LINK());
  const use = (over: Partial<UserPathDeps>) => { d = { ...d, ...over }; _setUserPathDeps(d); };
  const shell = (name: string, platform: NodeJS.Platform = 'linux', env: NodeJS.ProcessEnv = {}) =>
    use({ platform, env: { SHELL: `/bin/${name}`, PATH: '/usr/bin:/bin', ...env } });

  beforeEach(() => {
    home = fs.mkdtempSync(`${posixTmp}/it's a home-`).replace(/\\/g, '/');
    fs.mkdirSync(at('.apra-fleet', 'bin'), { recursive: true });
    fs.writeFileSync(BINARY(), '#!/bin/sh\necho the-installed-one\n', { mode: 0o755 });
    d = {
      platform: 'linux', env: {}, home, accountHome: () => home, accountShell: () => null, binDir: at('.apra-fleet', 'bin'),
      registry: { read: () => { throw new Error('no registry here'); }, write: () => { throw new Error('no registry here'); } },
      fs: WIN_HOST ? fsWithFakeLinks() : fs,
    };
    fs.writeFileSync(at('.profile'), UBUNTU_PROFILE);
    shell('bash');
  });

  it('~/.local/bin on PATH: the link only, no start-up file', () => {
    shell('bash', 'linux', { PATH: `/usr/bin:${home}/.local/bin/` });
    expect(step()).toEqual({ added: true, notes: [] });
    expect(linkTarget()).toBe(BINARY());
    expect(fs.existsSync(at('.bashrc'))).toBe(false);
    expect(step()).toEqual({ added: false, notes: [] });
  });

  it('a .bashrc without a final newline: the block gets its own lines, once, and uninstall restores every byte', () => {
    const before = 'alias ll="ls -l"\n# caf\xe9';
    fs.writeFileSync(at('.bashrc'), before, 'latin1');
    expect(step()).toEqual({ added: true, notes: [] });
    const after = read('.bashrc');
    expect(after.startsWith(`${before}\n# >>> apra-fleet PATH >>>\n`)).toBe(true);
    expect(after.endsWith('# <<< apra-fleet PATH <<<\n')).toBe(true);
    expect(step()).toEqual({ added: false, notes: [] });
    expect(read('.bashrc')).toBe(after);

    expect(removeRecordedUserPath(false)).toMatchObject({ removed: [`link ${LINK()}`, `apra-fleet block from ${at('.bashrc')}`], failed: [] });
    expect(read('.bashrc')).toBe(before);
    expect(() => d.fs.lstatSync(LINK())).toThrow();
    expect(fs.existsSync(at('.local', 'bin'))).toBe(true);
  });

  it('text the user put after the block survives an update of the block and the uninstall', () => {
    fs.writeFileSync(at('.bashrc'), 'one\n');
    step();
    const block = read('.bashrc').slice(4);
    fs.writeFileSync(at('.bashrc'), `one\n${block.replace('case $-', 'old case $-')}two\n`);
    step();
    expect(read('.bashrc')).toBe(`one\n${block}two\n`);
    removeRecordedUserPath(false);
    expect(read('.bashrc')).toBe('one\ntwo\n');
  });

  it('zsh: .zshrc is created, in ZDOTDIR when set, and stays (empty) after the uninstall', () => {
    shell('zsh', 'darwin');
    step();
    expect(read('.zshrc')).toContain('.local/bin');
    removeRecordedUserPath(false);
    expect(read('.zshrc')).toBe('');
    fs.rmSync(INSTALL_CONFIG_PATH);
    shell('zsh', 'darwin', { ZDOTDIR: at('zsh') });
    step();
    expect(read('zsh', '.zshrc')).toContain('.local/bin');
  });

  it('a .zshrc that is a link is not touched; the line to add is printed', () => {
    fs.writeFileSync(at('dotfile'), 'mine\n');
    shell('zsh', 'darwin');
    d.fs.symlinkSync(at('dotfile'), at('.zshrc'));
    const r = step();
    expect(r.added).toBe(false);
    expect(r.notes.join()).toContain('.zshrc is a link');
    expect(r.notes.join()).toContain('export PATH="$PATH:$HOME/.local/bin"');
    expect(read('dotfile')).toBe('mine\n');
    expect(record()?.blocks).toBeUndefined();
  });

  it('macOS bash: an existing .profile is used and never hidden by a new .bash_profile', () => {
    fs.writeFileSync(at('.profile'), 'mine\n');
    shell('bash', 'darwin');
    step();
    expect(read('.profile')).toMatch(/^mine\n# >>> apra-fleet/);
    expect(fs.existsSync(at('.bash_profile'))).toBe(false);
  });

  it('macOS bash without any of the three files: .bash_profile', () => {
    fs.rmSync(at('.profile'));
    shell('bash', 'darwin');
    step();
    expect(read('.bash_profile')).toContain('.local/bin');
  });

  it('fish: a file of our own, gone after the uninstall', () => {
    shell('fish');
    step();
    expect(read('.config', 'fish', 'conf.d', 'apra-fleet.fish')).toContain('set -gx PATH $PATH "$HOME/.local/bin"');
    removeRecordedUserPath(false);
    expect(fs.existsSync(at('.config', 'fish', 'conf.d', 'apra-fleet.fish'))).toBe(false);
  });

  it('an unknown shell: the link, and the line to add', () => {
    shell('tcsh');
    const r = step();
    expect(r.added).toBe(false);
    expect(r.notes.join()).toContain("Add this line to your shell's start-up file");
    expect(linkTarget()).toBe(BINARY());
  });

  it('names another apra-fleet that comes first on PATH', () => {
    fs.mkdirSync(at('npm'));
    fs.writeFileSync(at('npm', 'apra-fleet'), '', { mode: 0o755 });
    shell('bash', 'linux', { PATH: `/usr/bin:${at('npm')}` });
    const r = step();
    expect(r.notes.join()).toContain(`Another apra-fleet comes first on PATH: ${at('npm', 'apra-fleet')}`);
    expect(r.added).toBe(false);
  });

  it('the bin folder put on PATH by hand: no start-up file is edited', () => {
    shell('bash', 'linux', { PATH: `/usr/bin:${home}/.apra-fleet/bin` });
    expect(step()).toEqual({ added: true, notes: [] });
    expect(fs.existsSync(at('.bashrc'))).toBe(false);
  });

  it('a file of the user at ~/.local/bin/apra-fleet is left alone by install and uninstall', () => {
    fs.mkdirSync(at('.local', 'bin'), { recursive: true });
    fs.writeFileSync(LINK(), 'mine');
    expect(step().notes.join()).toContain('is not our link');
    removeRecordedUserPath(false);
    expect(fs.readFileSync(LINK(), 'utf8')).toBe('mine');
  });

  it('a link that points elsewhere by now is not removed', () => {
    step();
    d.fs.unlinkSync(LINK());
    d.fs.symlinkSync('/opt/mine/apra-fleet', LINK());
    expect(removeRecordedUserPath(false).removed.join()).not.toContain('link');
    expect(linkTarget()).toBe('/opt/mine/apra-fleet');
  });

  it('a link or a block the user removed stays removed until --path', () => {
    step();
    fs.writeFileSync(at('.bashrc'), 'mine\n');
    expect(step().notes.join()).toContain('was taken off');
    expect(step()).toEqual({ added: false, notes: [] });
    expect(read('.bashrc')).toBe('mine\n');
    d.fs.unlinkSync(LINK());
    expect(step().notes.join()).toContain('was taken off');
    expect(step()).toEqual({ added: false, notes: [] });
    expect(() => d.fs.lstatSync(LINK())).toThrow();
    expect(step({ flag: 'path' }).added).toBe(true);
    expect(linkTarget()).toBe(BINARY());
    expect(read('.bashrc')).toMatch(/^mine\n# >>> apra-fleet/);
  });

  it.each(['mine\n', null])('a disk that is full half way through the write (start-up file before: %j): it stays as it was, the link is recorded, only the login shell (Ubuntu .profile) is promised', before => {
    if (before !== null) fs.writeFileSync(at('.bashrc'), before);
    const half = (write: (f: any, t: any, o: any) => void) => ((f: any, t: any, o: any) => {
      write(f, String(t).slice(0, String(t).length / 2), o);
      throw new Error('ENOSPC');
    }) as any;
    use({ fs: { ...d.fs, writeFileSync: half(fs.writeFileSync), appendFileSync: half(fs.appendFileSync) } as UserPathDeps['fs'] });
    const r = step();
    expect(r).toMatchObject({ added: true, only: 'login', failed: true });
    expect(r.notes.join()).toContain('.bashrc was not changed (ENOSPC). Add this line to it yourself: export PATH=');
    expect(record()).toEqual({ link: LINK() });
    expect(fs.existsSync(at('.bashrc')) ? read('.bashrc') : null).toBe(before);
    expect(fs.readdirSync(home).filter(f => f.includes('tmp'))).toEqual([]);
  });

  it('CRLF lines stay as they are, also when an editor turned the block into CRLF', () => {
    fs.writeFileSync(at('.bashrc'), 'one\r\ntwo\r\n');
    step();
    expect(read('.bashrc').startsWith('one\r\ntwo\r\n# >>> apra-fleet')).toBe(true);
    fs.writeFileSync(at('.bashrc'), read('.bashrc').replace(/\r?\n/g, '\r\n'));
    removeRecordedUserPath(false);
    expect(read('.bashrc')).toBe('one\r\ntwo\r\n');
  });

  it.runIf(!WIN_HOST)('the mode of a start-up file is kept', () => {
    fs.writeFileSync(at('.bashrc'), 'mine\n');
    fs.chmodSync(at('.bashrc'), 0o640);
    step();
    expect(fs.statSync(at('.bashrc')).mode & 0o7777).toBe(0o640);
    removeRecordedUserPath(false);
    expect(fs.statSync(at('.bashrc')).mode & 0o7777).toBe(0o640);
  });

  it('the group of a start-up file is kept, and its data is flushed before it takes the place of the old one', () => {
    fs.writeFileSync(at('.bashrc'), 'mine\n');
    const old = fs.statSync(at('.bashrc'));
    const d0 = d.fs;
    const chown = vi.fn();
    const write = vi.fn(fs.writeFileSync);
    use({ fs: {
      ...d.fs,
      lstatSync: ((p: string) => { const st = d0.lstatSync(p) as fs.Stats; if (p.endsWith('.apra-fleet-tmp')) st.gid = old.gid + 1; return st; }) as any,
      chownSync: chown, writeFileSync: write as any,
    } });
    step();
    expect(chown).toHaveBeenCalledWith(expect.stringMatching(/\.apra-fleet-tmp$/), old.uid, old.gid);
    expect(write).toHaveBeenCalledWith(expect.stringMatching(/\.apra-fleet-tmp$/), expect.anything(), expect.objectContaining({ flush: true }));
  });

  it('two whole blocks in one file: uninstall takes both, and nothing else', () => {
    step();
    const block = read('.bashrc');
    fs.writeFileSync(at('.bashrc'), `one\n${block}two\n${block}three\n`);
    expect(removeRecordedUserPath(false).failed).toEqual([]);
    expect(read('.bashrc')).toBe('one\ntwo\nthree\n');
  });

  it('a start-up file with a second hard link is not touched', () => {
    fs.writeFileSync(at('.bashrc'), 'mine\n');
    fs.linkSync(at('.bashrc'), at('dotfile'));
    expect(step().notes.join()).toContain('.bashrc is a link');
    expect(read('.bashrc')).toBe('mine\n');
  });

  it('a start-up file of another user is not touched', () => {
    fs.writeFileSync(at('.bashrc'), 'mine\n');
    const getuid = Object.getOwnPropertyDescriptor(process, 'getuid');
    Object.defineProperty(process, 'getuid', { value: () => fs.statSync(home).uid + 1, configurable: true });
    try { expect(step().notes.join()).toContain('.bashrc belongs to another user'); }
    finally { if (getuid) Object.defineProperty(process, 'getuid', getuid); else delete (process as any).getuid; }
    expect(read('.bashrc')).toBe('mine\n');
  });

  it('a start-up file that became a link after our block went in: not "taken off", and uninstall names it', () => {
    step();
    fs.renameSync(at('.bashrc'), at('dotfile'));
    d.fs.symlinkSync(at('dotfile'), at('.bashrc'));
    expect(step()).toEqual({ added: false, notes: [] });
    expect(removeRecordedUserPath(false).failed.join()).toContain('.bashrc is a link');
  });

  it('half a block, lines of the user and a whole block: nothing in between is lost, at update and at uninstall', () => {
    step();
    const block = read('.bashrc');
    const joined = `one\n${block.replace('# <<< apra-fleet PATH <<<\n', '')}USER LINE\n${block}two\n`;
    fs.writeFileSync(at('.bashrc'), joined);
    expect(step().notes.join()).toContain('incomplete');
    expect(read('.bashrc')).toBe(joined);
    expect(removeRecordedUserPath(false).failed.join()).toContain('incomplete');
    expect(read('.bashrc')).toBe(joined);
  });

  it('a block with one mark missing is never cut', () => {
    step();
    const broken = read('.bashrc').replace('# <<< apra-fleet PATH <<<', '');
    fs.writeFileSync(at('.bashrc'), `${broken}\nmine\n`);
    expect(step().notes.join()).toContain('incomplete');
    expect(removeRecordedUserPath(false).failed.join()).toContain('incomplete');
    expect(read('.bashrc')).toBe(`${broken}\nmine\n`);
  });

  it('HOME of another account (sudo that keeps HOME): nothing is written', () => {
    use({ accountHome: () => '/root' });
    expect(step()).toEqual({ added: false, notes: [] });
    expect(fs.existsSync(at('.local'))).toBe(false);
  });

  it('a file system that refuses is a note, not an exception', () => {
    use({ fs: { ...d.fs, symlinkSync: () => { throw new Error('EROFS: read-only file system'); } } });
    expect(step()).toEqual({ added: false, failed: true, notes: [expect.stringMatching(/^apra-fleet could not be put on PATH \(EROFS: read-only file system\)\. Use the full path: .*\. To try PATH again: .* install --path/)] });
    expect(record()).toBeUndefined();
  });

  describe.each<[string, NodeJS.Platform, string]>([['bash', 'linux', '.bashrc'], ['zsh', 'darwin', '.zshrc']])('%s on %s: the terminal that is open', (name, platform, file) => {
    /** The environment of a terminal opened now: what the block in the start-up file does to it. */
    const openTerminal = () => {
      const text = fs.existsSync(at(file)) ? read(file) : '';
      const ours = text.includes('# >>> apra-fleet PATH >>>');
      shell(name, platform, ours ? {
        PATH: `/usr/bin:/bin:${home}/.local/bin`,
        ...(text.includes('APRA_FLEET_PATH_BLOCK=1') ? { APRA_FLEET_PATH_BLOCK: '1' } : {}),
      } : {});
    };
    beforeEach(() => { shell(name, platform); step(); openTerminal(); });

    it('--no-path, then --path: the block is back', () => {
      step({ flag: 'no-path' });
      expect(read(file)).toBe('');
      expect(step({ flag: 'path' })).toEqual({ added: true, notes: [] });
      expect(read(file)).toContain('# >>> apra-fleet PATH >>>');
    });

    it('block taken out by hand, then --path: the block is back', () => {
      fs.writeFileSync(at(file), 'mine\n');
      expect(step({ flag: 'path' })).toEqual({ added: true, notes: [] });
      expect(read(file)).toMatch(/^mine\n# >>> apra-fleet/);
    });

    it('uninstall, then install: the block is back', () => {
      removeRecordedUserPath(false);
      fs.rmSync(INSTALL_CONFIG_PATH);
      expect(step()).toEqual({ added: true, notes: [] });
      expect(read(file)).toContain('# >>> apra-fleet PATH >>>');
    });

    it('--path puts the block in also when the folder is on PATH by other means; without it nothing is edited', () => {
      removeRecordedUserPath(false);
      fs.rmSync(INSTALL_CONFIG_PATH);
      shell(name, platform, { PATH: `/usr/bin:${home}/.local/bin` });
      step();
      expect(read(file)).toBe('');
      expect(step({ flag: 'path' }).added).toBe(true);
      expect(read(file)).toContain('# >>> apra-fleet PATH >>>');
    });
  });

  describe('bash on Linux, login shells', () => {
    const BLOCK = /# >>> apra-fleet PATH >>>\n[\s\S]*# <<< apra-fleet PATH <<<\n$/;
    const files = ['.bashrc', '.bash_profile', '.bash_login', '.profile'];
    const state = () => Object.fromEntries(files.map(f => [f, fs.existsSync(at(f)) ? read(f) : null]));
    const NVM = 'export NVM_DIR="$HOME/.nvm"\n[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"';

    it.each<[string, Record<string, string>, string[]]>([
      ['.bash_profile without .bashrc, next to .profile', { '.bash_profile': NVM, '.profile': UBUNTU_PROFILE }, ['.bashrc', '.bash_profile']],
      ['.bash_profile that runs .bashrc', { '.bash_profile': 'if [ -f ~/.bashrc ]; then . ~/.bashrc; fi\n' }, ['.bashrc']],
      ['.bash_profile that runs it with source and quotes', { '.bash_profile': '[[ -r "${HOME}/.bashrc" ]] && source "${HOME}/.bashrc"\n' }, ['.bashrc']],
      ['.bash_profile that puts the folder on PATH', { '.bash_profile': 'export PATH="$HOME/.local/bin:$PATH"\n' }, ['.bashrc']],
      ['.bash_profile that has both only in comments', { '.bash_profile': '# . ~/.bashrc\n  # PATH="$HOME/.local/bin:$PATH"\n' }, ['.bashrc', '.bash_profile']],
      ['.bash_profile that runs other files with such names', { '.bash_profile': '. /etc/bash.bashrc\n. ~/.bashrc.local\nMANPATH=$HOME/.local/bin\nPATH=$HOME/.local/bin2:$PATH\n' }, ['.bashrc', '.bash_profile']],
      ['.bash_login without .bashrc', { '.bash_login': 'umask 022\n', '.profile': UBUNTU_PROFILE }, ['.bashrc', '.bash_login']],
      ['only the .profile of Ubuntu', { '.profile': UBUNTU_PROFILE }, ['.bashrc']],
      ['a .profile without .bashrc', { '.profile': 'umask 022\n' }, ['.bashrc', '.profile']],
    ])('%s', (_name, given, blocks) => {
      fs.rmSync(at('.profile'));
      for (const [f, text] of Object.entries({ '.bashrc': 'alias a=b\n', ...given })) fs.writeFileSync(at(f), text);
      const before = state();
      expect(step()).toEqual({ added: true, notes: [] });
      const after = state();
      expect(files.filter(f => BLOCK.test(after[f] ?? ''))).toEqual(blocks);
      for (const f of files) {
        if (blocks.includes(f)) expect(after[f]!.startsWith(before[f]!)).toBe(true);
        else expect(after[f]).toBe(before[f]);
      }
      expect(step()).toEqual({ added: false, notes: [] });
      expect(state()).toEqual(after);
      expect(removeRecordedUserPath(false).failed).toEqual([]);
      expect(state()).toEqual(before);
    });

    it('--no-path takes the block out of both files', () => {
      fs.writeFileSync(at('.bash_profile'), NVM);
      step();
      expect(step({ flag: 'no-path' }).notes.filter(n => n.startsWith('Taken off'))).toHaveLength(3);
      expect(read('.bash_profile')).toBe(NVM);
      expect(read('.bashrc')).toBe('');
    });

    it('none of the three files: none is made, and the note and the result name the login shell', () => {
      fs.rmSync(at('.profile'));
      const r = step();
      expect(r).toMatchObject({ added: true, only: 'not-login' });
      expect(r.notes.join()).toContain(`put this line in ${at('.profile')}: export PATH=`);
      expect(files.filter(f => fs.existsSync(at(f)))).toEqual(['.bashrc']);
      expect(step()).toEqual({ added: false, notes: [] });
    });

    it('a login file that is a link: the line is named for it, .bashrc still gets the block', () => {
      fs.writeFileSync(at('dotfile'), NVM);
      d.fs.symlinkSync(at('dotfile'), at('.bash_profile'));
      const r = step();
      expect(r).toMatchObject({ added: true, only: 'not-login' });
      expect(r.notes.join()).toContain(`${at('.bash_profile')} is a link, so it was not changed. Add this line`);
      expect(read('.bashrc')).toMatch(BLOCK);
      expect(read('dotfile')).toBe(NVM);
    });

    it('a .bashrc with half a block: it stays, the login file still gets the block', () => {
      const half = '# >>> apra-fleet PATH >>>\nmine\n';
      fs.writeFileSync(at('.bashrc'), half);
      fs.writeFileSync(at('.bash_profile'), 'umask 022\n');
      const r = step();
      expect(r).toMatchObject({ added: true, only: 'login', failed: true });
      expect(r.notes.join()).toContain('.bashrc was not changed (the apra-fleet block in');
      expect(read('.bashrc')).toBe(half);
      expect(read('.bash_profile')).toMatch(BLOCK);
    });

    it('one recorded block that was damaged does not stop the update of the other', () => {
      fs.writeFileSync(at('.bash_profile'), 'umask 022\n');
      step();
      const good = read('.bash_profile');
      fs.writeFileSync(at('.bashrc'), read('.bashrc').replace('# <<< apra-fleet PATH <<<\n', ''));
      fs.writeFileSync(at('.bash_profile'), good.replace('case $-', 'old case $-'));
      const r = step();
      expect(r.notes.join()).toContain('incomplete');
      expect(read('.bash_profile')).toBe(good);
      // The damaged one is still on record, and is not promised as working.
      expect(r).toMatchObject({ added: true, only: 'login' });
    });

    it('a block taken out of .bashrc by the user does not come back through a login file made later', () => {
      step();
      fs.writeFileSync(at('.bashrc'), '');
      fs.writeFileSync(at('.bash_profile'), NVM);
      step();
      expect(step()).toEqual({ added: false, notes: [] });
      expect(read('.bash_profile')).toBe(NVM);
    });

    it.runIf(!WIN_HOST)('a real login bash finds the bare name; one that is not interactive keeps its PATH', () => {
      fs.writeFileSync(at('.bash_profile'), 'umask 022\n');
      const bash = (...args: string[]) => execFileSync('/bin/bash', [...args, 'command -v apra-fleet; echo "[$PATH]"'],
        { env: { HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const plain = bash('-l', '-c');
      step();
      expect(bash('-l', '-i', '-c')).toContain(`${LINK()}\n`);
      expect(bash('-l', '-c')).toBe(plain);
    });
  });

  it.runIf(!WIN_HOST)('a new interactive bash finds the bare name; one that is not interactive is unchanged', () => {
    fs.writeFileSync(at('.bashrc'), '# mine');
    step();
    // BASH_ENV: a bash started by sshd reads .bashrc although it is not interactive.
    const bash = (...args: string[]) => execFileSync('/bin/bash', [...args, 'command -v apra-fleet && apra-fleet; echo "[$PATH]"'],
      { env: { HOME: home, PATH: '/usr/bin:/bin', BASH_ENV: at('.bashrc') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const found = bash('--rcfile', at('.bashrc'), '-i', '-c');
    expect(found).toContain('the-installed-one');
    expect(found).toContain(`[/usr/bin:/bin:${home}/.local/bin]`);
    expect(bash('-c')).toContain('[/usr/bin:/bin]');
  });

  it('a damaged record is ignored, not trusted', () => {
    const cfg = readInstallConfig() as any;
    cfg.path = { entry: 7, link: ['x'], blocks: [{ nofile: 1 }, null], removedByUser: 'x' };
    fs.writeFileSync(INSTALL_CONFIG_PATH, JSON.stringify(cfg));
    expect(readUserPathRecord()).toEqual({});
  });
});
