/**
 * Puts the installed apra-fleet on the user's PATH, and takes it off again.
 *
 * Windows: the fleet bin folder is appended to the user Path in the registry.
 * Linux and macOS: a link in ~/.local/bin and, only when that folder is not on
 * the installer's PATH, a marked block in the start-up file of the user's shell
 * (bash on Linux: also in the login file, when that one does not lead to .bashrc).
 *
 * Rules:
 * - Everything added is recorded in install-config.json. Only what is recorded
 *   and still ours is ever taken off.
 * - Recorded but gone means that the user took it off: it is not added again
 *   without `install --path`.
 * - Nothing here throws: a failure is one warning with the full path to use, and
 *   never changes the exit code of a full install.
 * - A start-up file is replaced as a whole or not at all, never appended to.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { windowsExecutable } from '../os/windows-executable.js';
import { findExecutableOnPath, samePath, splitPath } from '../utils/find-on-path.js';
import { selfInvocationLines } from './install-guard.js';
import { BIN_DIR, readInstallConfig, writeUserPathRecord, type UserPathRecord } from './config.js';

/**
 * Upper bound for all registry work of one step. It is only reached when
 * PowerShell hangs: a read and a write take about 10 s together on an idle
 * computer and more than 45 s on one whose processors are all busy.
 */
const REGISTRY_TIME_LIMIT_MS = 120_000;

/** Kept back from that limit to look what a write that did not answer has done. */
const RECHECK_TIME_LIMIT_MS = 30_000;

/** The longest value a Windows process can hold in one environment variable. */
const WINDOWS_PATH_MAX = 32_767;

export interface UserPathValue {
  /** The value as stored, %VAR% not expanded; null when there is none. */
  value: string | null;
  /** RegistryValueKind name (String, ExpandString, ...); null when there is no value. */
  kind: string | null;
  /** The machine Path, which Windows puts before the user Path. */
  machinePath: string;
}

/** The user Path in the registry. Both calls throw on any failure. */
export interface UserPathRegistry {
  read(timeoutMs: number): UserPathValue;
  /** Writes `next` (null deletes the value), only when the value still is `expected`; tells running programs. */
  write(change: { expected: string | null; next: string | null; kind: string }, timeoutMs: number): void;
}

export interface UserPathDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** The home folder in use (HOME / USERPROFILE). */
  home: string;
  /** The account's own home, whatever HOME or USERPROFILE say; null when unknown. */
  accountHome(): string | null;
  /** The login shell from the account data. */
  accountShell(): string | null;
  /** Folder of the installed binary. */
  binDir: string;
  registry: UserPathRegistry;
  fs: Pick<typeof fs, 'lstatSync' | 'readlinkSync' | 'symlinkSync' | 'unlinkSync' | 'accessSync' | 'mkdirSync'
    | 'readFileSync' | 'writeFileSync' | 'renameSync' | 'chownSync' | 'chmodSync'>;
}

// --- Windows registry -------------------------------------------------------

// Data goes in and out as base64 JSON over stdin/stdout: no command line limit,
// no console code page between us and a non-ASCII folder name.
const READ_SCRIPT = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
$v = $null; $t = $null
if ($k) {
  $v = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($null -ne $v) { $t = $k.GetValueKind('Path').ToString() }
}
$m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$json = ConvertTo-Json -Compress @{ value = $v; kind = $t; machinePath = [string]$m }
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
`;

// The last step deletes a user variable that does not exist: .NET then sends
// WM_SETTINGCHANGE (with a 1 s limit), so newly opened windows see the change.
const WRITE_SCRIPT = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$in = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json
$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$now = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if (-not [object]::Equals($now, $in.expected)) { throw 'the user Path was changed by another program at the same time' }
if ($null -eq $in.next) { $k.DeleteValue('Path', $false) }
else { $k.SetValue('Path', [string]$in.next, [Microsoft.Win32.RegistryValueKind]$in.kind) }
$k.Close()
try { [Environment]::SetEnvironmentVariable('APRA_FLEET_PATH_CHANGED', $null, 'User') } catch {}
`;

/** Test-only: the scripts, to check that they parse. */
export const _registryScripts = { READ_SCRIPT, WRITE_SCRIPT };

function runRegistryScript(script: string, input: unknown, timeoutMs: number): string {
  // A temp USERPROFILE does not redirect HKCU: a test would change the real user's Path.
  if (process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.APRA_TEST_SANDBOX_ROOT || process.env.APRA_TEST_REAL_HOME) {
    throw new Error('the real registry is not used in tests');
  }
  try {
    return execFileSync(windowsExecutable('powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { input: Buffer.from(JSON.stringify(input)).toString('base64'), encoding: 'utf-8', stdio: 'pipe', timeout: Math.max(timeoutMs, 1), windowsHide: true });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: unknown };
    if (e.code === 'ETIMEDOUT') throw new Error('PowerShell did not answer in time');
    // PowerShell writes its errors as CLIXML on a redirected stderr: keep the first message only.
    const said = /<S S="Error">([^<]*?)(?:_x000D_|<)/.exec(String(e.stderr ?? ''))?.[1] ?? String(e.stderr ?? '').trim().split('\n')[0];
    throw new Error(said ? said.trim().slice(0, 300) : `PowerShell failed (${e.code ?? 'no output'})`);
  }
}

export const realUserPathRegistry: UserPathRegistry = {
  read(timeoutMs) {
    const out = runRegistryScript(READ_SCRIPT, {}, timeoutMs);
    const got = JSON.parse(Buffer.from(out.trim(), 'base64').toString('utf-8')) as UserPathValue;
    // An answer that is not understood must never pass for "there is no value".
    if (!(got.value === null && got.kind === null) && !(typeof got.value === 'string' && typeof got.kind === 'string')) {
      throw new Error('the user Path is not a text value');
    }
    return got;
  },
  write(change, timeoutMs) { runRegistryScript(WRITE_SCRIPT, change, timeoutMs); },
};

// --- deps -------------------------------------------------------------------

function realDeps(): UserPathDeps {
  const account = <K extends 'homedir' | 'shell'>(k: K) => { try { return os.userInfo()[k] || null; } catch { return null; } };
  return {
    platform: process.platform,
    env: process.env,
    home: os.homedir(),
    accountHome: () => account('homedir'),
    accountShell: () => account('shell'),
    binDir: BIN_DIR,
    registry: realUserPathRegistry,
    fs,
  };
}

let depsOverride: UserPathDeps | null = null;
/** Test-only: under NODE_ENV=test the install and uninstall steps run only with these. Null switches them off again. */
export function _setUserPathDeps(d: UserPathDeps | null): void { depsOverride = d; }

function currentDeps(): UserPathDeps | null {
  if (depsOverride) return depsOverride;
  return process.env.NODE_ENV === 'test' ? null : realDeps();
}

// --- helpers ----------------------------------------------------------------

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * HOME / USERPROFILE point somewhere else than the account's home (a test or CI
 * sandbox, sudo that kept HOME). The registry and the start-up files would then
 * belong to somebody other than this install.
 */
function homeIsRedirected(d: UserPathDeps): boolean {
  const real = d.accountHome();
  // Unknown account: HOME is all there is on Linux and macOS; HKCU is not covered by it.
  if (!real) return d.platform === 'win32';
  return !samePath(real, d.home, d.platform);
}

function binaryPath(d: UserPathDeps): string {
  return d.platform === 'win32' ? path.win32.join(d.binDir, 'apra-fleet.exe') : path.posix.join(d.binDir, 'apra-fleet');
}

function envVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** %NAME% replaced, for comparisons only: what is written back is never expanded. */
function expandWindows(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%;]+)%/g, (m, name: string) => envVar(env, name) ?? m);
}

function windowsEntryIs(entry: string, dir: string, env: NodeJS.ProcessEnv): boolean {
  const norm = (p: string) => path.win32.normalize(p.trim().replace(/^"(.*)"$/, '$1') || '.').replace(/\\+$/, '').toLowerCase();
  return norm(expandWindows(entry, env)) === norm(dir);
}

/** Write, and when that fails look whether the value was changed all the same: telling the other programs can hang. */
function writeUserPath(d: UserPathDeps, change: { expected: string | null; next: string | null; kind: string }, deadline: number): void {
  try {
    d.registry.write(change, deadline - RECHECK_TIME_LIMIT_MS - Date.now());
  } catch (err) {
    let now: string | null | undefined;
    try { now = d.registry.read(RECHECK_TIME_LIMIT_MS).value; } catch { /* the first error says more */ }
    if (now !== change.next) throw err;
  }
}

/** Drop undefined and empty members, so that an untouched record stays an empty object. */
function compact(r: UserPathRecord): UserPathRecord {
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined && v !== false && !(Array.isArray(v) && v.length === 0)));
}

/** The record from install-config.json; anything in it that has the wrong shape is ignored. */
export function readUserPathRecord(): UserPathRecord {
  const p = readInstallConfig().path as unknown;
  if (!p || typeof p !== 'object') return {};
  const r = p as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return compact({
    optOut: r.optOut === true,
    entry: text(r.entry),
    createdValue: r.createdValue === true,
    link: text(r.link),
    blocks: Array.isArray(r.blocks)
      ? r.blocks.filter(b => text(b?.file)).map(b => ({ file: b.file as string, ...(b.newline === true ? { newline: true } : {}) }))
      : undefined,
    removedByUser: Array.isArray(r.removedByUser) ? r.removedByUser.filter((x): x is string => typeof x === 'string') : undefined,
  });
}

// --- the marked block -------------------------------------------------------

const BLOCK_BEGIN = '# >>> apra-fleet PATH >>>';
const BLOCK_END = '# <<< apra-fleet PATH <<<';
const BLOCK_NOTE = "# Added by the apra-fleet installer; 'apra-fleet install --no-path' takes it off.";
const EXPORT_LINE = 'export PATH="$PATH:$HOME/.local/bin"';
const FISH_LINE = 'set -gx PATH $PATH "$HOME/.local/bin"';

/**
 * Set by the block in a shell where it added the folder. PATH there proves
 * nothing about new terminals: the block can be gone by the time we look.
 */
const BLOCK_VAR = 'APRA_FLEET_PATH_BLOCK';

/** Appends ~/.local/bin in interactive shells that do not have it yet. Plain sh syntax: it can go into ~/.profile. */
const SH_BLOCK = [
  BLOCK_BEGIN,
  BLOCK_NOTE,
  `case $- in *i*) case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) ${EXPORT_LINE} ${BLOCK_VAR}=1 ;; esac ;; esac`,
  BLOCK_END,
].join('\n');

const FISH_BLOCK = [
  BLOCK_BEGIN,
  BLOCK_NOTE,
  'if status is-interactive; and not contains -- "$HOME/.local/bin" $PATH',
  `    ${FISH_LINE}`,
  `    set -gx ${BLOCK_VAR} 1`,
  'end',
  BLOCK_END,
].join('\n');

/**
 * Where the block starts and ends in `text`, null when it is not there. Throws
 * when a mark is missing: what follows a begin mark is ours only up to its own
 * end mark, so another begin mark before that means that lines of the user can be in between.
 */
function findBlock(text: string, file: string): { start: number; end: number } | null {
  const start = text.indexOf(BLOCK_BEGIN);
  const endMark = text.indexOf(BLOCK_END, Math.max(start, 0));
  if (start < 0 && endMark < 0) return null;
  const nextBegin = text.indexOf(BLOCK_BEGIN, start + 1);
  if (start < 0 || endMark < 0 || (nextBegin >= 0 && nextBegin < endMark)) throw new Error(`the apra-fleet block in ${file} is incomplete, so the file was left alone`);
  return { start, end: endMark + BLOCK_END.length };
}

interface StartupFiles {
  /** The file every interactive shell reads, or on macOS every login bash; made when missing. Null for a shell we do not know. */
  main: string | null;
  /**
   * bash on Linux: a login shell (what SSH gives) does not read .bashrc, but the
   * first of three other files. 'none' when there is none of them: we never make
   * one, a new .bash_profile would hide a later .profile. Undefined: `main` is enough.
   */
  login?: string | 'none';
  block: string;
  line: string;
}

function startupFiles(d: UserPathDeps): StartupFiles {
  const shell = path.posix.basename(d.env.SHELL || d.accountShell() || '');
  const at = (...p: string[]) => path.posix.join(...p);
  if (shell === 'zsh') return { main: at(d.env.ZDOTDIR || d.home, '.zshrc'), block: SH_BLOCK, line: EXPORT_LINE };
  if (shell === 'fish') {
    return { main: at(d.env.XDG_CONFIG_HOME || at(d.home, '.config'), 'fish', 'conf.d', 'apra-fleet.fish'), block: FISH_BLOCK, line: FISH_LINE };
  }
  if (shell === 'bash') {
    const login = ['.bash_profile', '.bash_login', '.profile'].map(n => at(d.home, n)).find(f => lstat(d, f) !== null);
    // Terminals on macOS open login shells.
    if (d.platform === 'darwin') return { main: login ?? at(d.home, '.bash_profile'), block: SH_BLOCK, line: EXPORT_LINE };
    return { main: at(d.home, '.bashrc'), login: login ?? 'none', block: SH_BLOCK, line: EXPORT_LINE };
  }
  return { main: null, block: SH_BLOCK, line: EXPORT_LINE };
}

/**
 * What a bash login file does already. Only plain forms are known; anything else
 * is "nothing", and the block goes in: twice is harmless, it adds the folder only when missing.
 */
function loginFileDoes(text: string, home: string): 'path' | 'bashrc' | null {
  const lines = text.split(/\r?\n/).filter(l => !/^\s*#/.test(l)).join('\n');
  const dir = `(?:\\$HOME|\\$\\{HOME\\}|${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`;
  if (new RegExp(`\\bPATH=[^#\\n]*${dir}/\\.local/bin(?![\\w/.-])`).test(lines)) return 'path';
  if (new RegExp(`(?:^|[\\s;&|({])(?:\\.|source)[ \\t]+["']?(?:~|${dir})["']?/\\.bashrc(?![\\w/.-])`, 'm').test(lines)) return 'bashrc';
  return null;
}

/** lstat, or null when there is nothing at `p`. */
function lstat(d: UserPathDeps, p: string): fs.Stats | null {
  try { return d.fs.lstatSync(p); } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return null;
    throw err;
  }
}

/** Why a start-up file must not be edited, or null. Links (also hard ones) are how dotfile managers work. */
function untouchable(d: UserPathDeps, st: fs.Stats, file: string): string | null {
  if (st.isSymbolicLink() || st.nlink > 1) return `${file} is a link`;
  if (!st.isFile()) return `${file} is not a regular file`;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return `${file} belongs to another user`;
  try { d.fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK); } catch { return `${file} is not writable`; }
  return null;
}

// latin1 keeps every byte of a file in whatever encoding the user has.
const readText = (d: UserPathDeps, file: string): string => d.fs.readFileSync(file, 'latin1');

/** Write a start-up file as a whole or not at all, with the owner and mode of `old`; null when there is none yet. */
function replaceText(d: UserPathDeps, file: string, text: string, old: fs.Stats | null): void {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.apra-fleet-tmp`;
  try {
    // flush: a full disk can show only when the data really goes to it.
    d.fs.writeFileSync(tmp, text, { encoding: 'latin1', flag: 'wx', flush: true, ...(old ? { mode: 0o600 } : {}) });
    if (old) {
      if (d.fs.lstatSync(tmp).gid !== old.gid) d.fs.chownSync(tmp, old.uid, old.gid);
      d.fs.chmodSync(tmp, old.mode & 0o7777);
    }
    d.fs.renameSync(tmp, file);
  } catch (err) {
    try { d.fs.unlinkSync(tmp); } catch { /* not created */ }
    throw err;
  }
}

function linkIsOurs(d: UserPathDeps, link: string): boolean {
  if (!lstat(d, link)?.isSymbolicLink()) return false;
  return path.posix.resolve(path.posix.dirname(link), d.fs.readlinkSync(link)) === binaryPath(d);
}

// --- adding -----------------------------------------------------------------

interface AddOutcome {
  record: UserPathRecord;
  changed: boolean;
  /** Things the user should know, one line each. */
  notes: string[];
  /** The new shells that find the bare name. The others need a line that the user adds by hand. */
  shells: 'all' | 'not-login' | 'login' | 'none';
  /** A start-up file could not be read or written. */
  failed?: boolean;
  /** Another apra-fleet that a bare name runs. */
  shadow: string | null;
}

/** The command that puts apra-fleet on PATH again, with the full path: the bare name does not work then. */
const pathAgain = (d: UserPathDeps) =>
  selfInvocationLines({ platform: d.platform, execPath: binaryPath(d), sea: true, args: ['install', '--path'] }).join('   or   ');

const goneNote = (d: UserPathDeps, what: string) =>
  `${what} was taken off since the last install, so it was not added again. To have it back: ${pathAgain(d)}`;

function addOnWindows(d: UserPathDeps, record: UserPathRecord): AddOutcome {
  const deadline = Date.now() + REGISTRY_TIME_LIMIT_MS;
  const out: AddOutcome = { record, changed: false, notes: [], shells: 'all', shadow: null };
  const now = d.registry.read(REGISTRY_TIME_LIMIT_MS - RECHECK_TIME_LIMIT_MS);
  const entries = (now.value ?? '').split(';');
  let userPath = now.value ?? '';
  let active = entries.some(e => e.trim() !== '' && windowsEntryIs(e, d.binDir, d.env));
  if (!active) {
    if (record.entry) {
      out.record = { ...record, entry: undefined, createdValue: undefined, removedByUser: [...(record.removedByUser ?? []), record.entry] };
      out.notes.push(goneNote(d, `${record.entry} in your user Path`));
    } else if (!record.removedByUser?.includes(d.binDir)) {
      if (now.kind !== null && now.kind !== 'String' && now.kind !== 'ExpandString') throw new Error(`the user Path has the unexpected type ${now.kind}`);
      if (d.binDir.includes(';')) throw new Error(`the folder name ${d.binDir} has a semicolon, which Path cannot hold`);
      // Kept reversible: a value that ends with a semicolon ends with one afterwards too.
      const next = !now.value ? d.binDir : now.value.endsWith(';') ? `${now.value}${d.binDir};` : `${now.value};${d.binDir}`;
      if (next.length > WINDOWS_PATH_MAX) throw new Error('the user Path would become longer than Windows allows');
      writeUserPath(d, { expected: now.value, next, kind: now.kind ?? 'ExpandString' }, deadline);
      out.record = { ...record, entry: d.binDir, createdValue: now.value === null };
      out.changed = true;
      active = true;
      userPath = next;
    }
  }
  if (active) {
    const envPath = `${now.machinePath};${expandWindows(userPath, d.env)}`;
    const first = findExecutableOnPath('apra-fleet', { envPath, platform: d.platform, pathExt: envVar(d.env, 'PATHEXT') });
    if (first && !samePath(first, binaryPath(d), d.platform)) out.shadow = first;
  }
  return out;
}

function addOnPosix(d: UserPathDeps, record: UserPathRecord, asked: boolean): AddOutcome {
  const out: AddOutcome = { record: { ...record }, changed: false, notes: [], shells: 'all', shadow: null };
  const localBin = path.posix.join(d.home, '.local', 'bin');
  const link = path.posix.join(localBin, 'apra-fleet');
  const removed = (what: string) => out.record.removedByUser?.includes(what) === true;
  const markRemoved = (what: string) => { out.record.removedByUser = [...(out.record.removedByUser ?? []), what]; };

  if (lstat(d, link) !== null) {
    if (!linkIsOurs(d, link)) {
      out.notes.push(`${link} is there already and is not our link, so it was left alone and a bare apra-fleet runs that one.`);
      return out;
    }
  } else if (record.link === link) {
    out.record.link = undefined;
    markRemoved(link);
    out.notes.push(goneNote(d, link));
    return out;
  } else if (removed(link)) {
    return out;
  } else {
    d.fs.mkdirSync(localBin, { recursive: true });
    d.fs.symlinkSync(binaryPath(d), link);
    out.record.link = link;
    out.changed = true;
  }

  const pathDirs = splitPath(d.env.PATH ?? '', d.platform).map(p => p.replace(/(.)\/+$/, '$1'));
  const onPath = pathDirs.includes(localBin);
  try {
    // The bin folder itself on PATH (put there by hand) serves a bare name just as well.
    // --path does not rely on this terminal at all: a block too many is harmless.
    const found = pathDirs.includes(d.binDir) || (onPath && !d.env[BLOCK_VAR]);
    addBlocks(d, out, found && !asked, asked, removed, markRemoved);
  } catch (err) {
    // The link stands, and must be recorded, whatever happens to the start-up files.
    out.shells = 'none';
    out.failed = true;
    out.notes.push(`${localBin} could not be put on your PATH (${message(err)}). Add this line to your shell's start-up file: ${EXPORT_LINE}`);
  }

  const envPath = [...pathDirs, ...(onPath ? [] : [localBin])].join(':');
  const first = findExecutableOnPath('apra-fleet', { envPath, platform: d.platform });
  if (first && first !== link && !samePath(first, binaryPath(d), d.platform)) out.shadow = first;
  return out;
}

/** Which new shells find the folder afterwards. A problem with one file never stops the work on another. */
function addBlocks(d: UserPathDeps, out: AddOutcome, found: boolean, asked: boolean, removed: (w: string) => boolean, markRemoved: (w: string) => void): void {
  const want = startupFiles(d);
  const broken = new Set<string>();
  const attempt = (file: string, line: string, work: () => boolean): boolean => {
    try { return work(); } catch (err) {
      broken.add(file);
      out.failed = true;
      out.notes.push(`${file} was not changed (${message(err)}).${found ? '' : ` Add this line to it yourself: ${line}`}`);
      return false;
    }
  };

  // The blocks of an earlier install: brought up to date, or noticed as gone.
  for (const b of out.record.blocks ?? []) {
    const fish = b.file.endsWith('.fish');
    attempt(b.file, fish ? FISH_LINE : EXPORT_LINE, () => {
      const st = lstat(d, b.file);
      // Read through a link too: a file moved into a dotfile folder still has our block.
      const text = st ? readText(d, b.file) : '';
      const at = findBlock(text, b.file);
      if (!at) {
        out.record.blocks = (out.record.blocks ?? []).filter(x => x.file !== b.file);
        markRemoved(b.file);
        out.notes.push(goneNote(d, `The apra-fleet block in ${b.file}`));
        return false;
      }
      const block = fish ? FISH_BLOCK : SH_BLOCK;
      if (text.slice(at.start, at.end) !== block && !untouchable(d, st!, b.file)) {
        replaceText(d, b.file, text.slice(0, at.start) + block + text.slice(at.end), st);
        out.changed = true;
      }
      return true;
    });
  }

  if (found) return;
  if (want.main === null) {
    out.shells = 'none';
    out.notes.push(`${path.posix.join(d.home, '.local', 'bin')} is not on your PATH. Add this line to your shell's start-up file: ${want.line}`);
    return;
  }

  /** True when `file` has our block afterwards. */
  const put = (file: string): boolean => {
    if (broken.has(file) || removed(file)) return false;
    if (out.record.blocks?.some(b => b.file === file)) return true;
    return attempt(file, want.line, () => {
      const st = lstat(d, file);
      const why = st && untouchable(d, st, file);
      if (why) {
        out.notes.push(`${why}, so it was not changed. Add this line to it yourself: ${want.line}`);
        return false;
      }
      let newline = false;
      if (st) {
        const text = readText(d, file);
        // Ours by its marks, only the record was lost: take it up again.
        if (!findBlock(text, file)) {
          newline = text !== '' && !text.endsWith('\n');
          replaceText(d, file, `${text}${newline ? '\n' : ''}${want.block}\n`, st);
        }
      } else {
        d.fs.mkdirSync(path.posix.dirname(file), { recursive: true });
        replaceText(d, file, `${want.block}\n`, null);
      }
      out.record.blocks = [...(out.record.blocks ?? []), { file, ...(newline ? { newline } : {}) }];
      out.changed = true;
      return true;
    });
  };

  const main = put(want.main);
  let login = main;
  const file = want.login;
  if (file === 'none') {
    login = false;
    // Said with the change that makes it matter and to who asks, not again at every update.
    if (main && (out.changed || asked)) {
      out.notes.push(`A bash login shell, for example over SSH, does not read ${want.main}, and you have no .bash_profile, .bash_login or .profile. To find apra-fleet there too, put this line in ${path.posix.join(d.home, '.profile')}: ${want.line}`);
    }
  } else if (file !== undefined) {
    let does: ReturnType<typeof loginFileDoes> = null;
    // What cannot be read is left to put(), which says so.
    try {
      const text = readText(d, file);
      if (!text.includes(BLOCK_BEGIN)) does = loginFileDoes(text, d.home);
    } catch { /* see above */ }
    if (does === 'path') login = true;
    // The user took our block out of .bashrc: do not come back through another file.
    else if (does !== 'bashrc') login = removed(want.main) ? out.record.blocks?.some(b => b.file === file) === true : put(file);
  }
  out.shells = main && login ? 'all' : main ? 'not-login' : login ? 'login' : 'none';
}

// --- taking off -------------------------------------------------------------

export interface RemoveOutcome {
  /** What was (or, in a dry run, would be) taken off. */
  removed: string[];
  /** What could not be taken off, with the reason. */
  failed: string[];
  /** The recorded additions that are still there because taking them off failed. */
  left: UserPathRecord;
}

/** Take off what `record` holds and what is still ours. Never throws. */
export function removeUserPath(d: UserPathDeps, record: UserPathRecord, dryRun: boolean): RemoveOutcome {
  const out: RemoveOutcome = { removed: [], failed: [], left: {} };

  if (record.entry && d.platform === 'win32') {
    try {
      const deadline = Date.now() + REGISTRY_TIME_LIMIT_MS;
      const now = d.registry.read(REGISTRY_TIME_LIMIT_MS - RECHECK_TIME_LIMIT_MS);
      const entries = (now.value ?? '').split(';');
      // The exact text we wrote, and one of it: the last, since we append.
      const i = entries.lastIndexOf(record.entry);
      if (i >= 0 && now.kind !== null) {
        entries.splice(i, 1);
        const rest = entries.join(';');
        if (!dryRun) {
          writeUserPath(d, { expected: now.value, next: rest === '' && record.createdValue ? null : rest, kind: now.kind }, deadline);
        }
        out.removed.push(`${record.entry} from your user Path`);
      }
    } catch (err) {
      out.failed.push(`${record.entry} could not be taken off your user Path: ${message(err)}`);
      out.left.entry = record.entry;
      out.left.createdValue = record.createdValue;
    }
  }

  if (record.link && d.platform !== 'win32') {
    try {
      if (linkIsOurs(d, record.link)) {
        if (!dryRun) d.fs.unlinkSync(record.link);
        out.removed.push(`link ${record.link}`);
      }
    } catch (err) {
      out.failed.push(`${record.link} could not be removed: ${message(err)}`);
      out.left.link = record.link;
    }
  }

  for (const b of d.platform === 'win32' ? [] : record.blocks ?? []) {
    try {
      const st = lstat(d, b.file);
      if (!st) continue;
      const text = readText(d, b.file);
      const at = findBlock(text, b.file);
      if (!at) continue;
      const why = untouchable(d, st, b.file);
      if (why) throw new Error(why);
      let after = text.slice(at.end).replace(/^\r?\n/, '');
      let before = text.slice(0, at.start);
      // More whole blocks: two dotfiles joined by hand.
      for (let m = findBlock(after, b.file); m; m = findBlock(after, b.file)) {
        after = after.slice(0, m.start) + after.slice(m.end).replace(/^\r?\n/, '');
      }
      if (b.newline && after === '') before = before.replace(/\r?\n$/, '');
      if (!dryRun) {
        // The fish file is ours alone; every other one stays, even when empty.
        if (path.posix.basename(b.file) === 'apra-fleet.fish' && before + after === '') d.fs.unlinkSync(b.file);
        else replaceText(d, b.file, before + after, st);
      }
      out.removed.push(`apra-fleet block from ${b.file}`);
    } catch (err) {
      out.failed.push(`The apra-fleet block could not be taken out of ${b.file}: ${message(err)}`);
      out.left.blocks = [...(out.left.blocks ?? []), b];
    }
  }
  out.left = compact(out.left);
  return out;
}

// --- the install and uninstall steps ----------------------------------------

export interface UserPathStepOptions {
  /** `--path` / `--no-path`, or undefined when neither was given. */
  flag?: 'path' | 'no-path';
  /** The packaged installer, which copies the binary into the fleet bin folder. */
  packaged: boolean;
  member: boolean;
  /** Another data folder or port than the default one (paths.ts isNonDefaultInstance). */
  nonDefaultInstance: boolean;
}

export interface UserPathStepResult {
  /** Something was added now, so a new terminal finds the bare name. */
  added: boolean;
  /** With `added`: the only kind of new shell that finds it; undefined when every one does. */
  only?: 'login' | 'not-login';
  /** What was asked for could not be done; `notes` say why. */
  failed?: boolean;
  /** Lines to print, and to keep for the next service command after a detached update. */
  notes: string[];
}

const SKIPPED = (why: string): UserPathStepResult => ({ added: false, failed: true, notes: [`PATH was not changed: ${why}.`] });
const NOTHING: UserPathStepResult = { added: false, notes: [] };

/** The PATH step of `apra-fleet install`. Never throws. */
export function runUserPathStep(opts: UserPathStepOptions): UserPathStepResult {
  const d = currentDeps();
  if (!d) return NOTHING;
  try {
    const asked = opts.flag !== undefined;
    if (homeIsRedirected(d)) return asked ? SKIPPED('the home folder in use is not the home folder of this account') : NOTHING;
    if (opts.nonDefaultInstance) return asked ? SKIPPED('this install uses its own data folder or port') : NOTHING;

    const before = readUserPathRecord();
    if (opts.flag === 'no-path') {
      const r = removeUserPath(d, before, false);
      writeUserPathRecord({ optOut: true, ...r.left });
      return {
        added: false,
        ...(r.failed.length > 0 ? { failed: true } : {}),
        notes: [...r.removed.map(x => `Taken off: ${x}.`), ...r.failed, `PATH is left alone from now on. To change that: ${pathAgain(d)}`],
      };
    }
    if (!opts.packaged) return asked ? SKIPPED('--path is for the standalone installer; npm puts apra-fleet on PATH itself') : NOTHING;
    const has = before.entry || before.link || before.blocks;
    if (opts.member && !asked && !has) return NOTHING;
    if (before.optOut && !asked) return NOTHING;

    const start = asked ? { ...before, optOut: undefined, removedByUser: undefined } : before;
    // --path asks for it again, also for what the record still has but the user took off.
    let r = d.platform === 'win32' ? addOnWindows(d, start) : addOnPosix(d, start, asked);
    if (asked && r.record.removedByUser) {
      const again = compact({ ...r.record, removedByUser: undefined });
      r = d.platform === 'win32' ? addOnWindows(d, again) : addOnPosix(d, again, asked);
    }
    const after = compact(r.record);
    if (JSON.stringify(after) !== JSON.stringify(before)) writeUserPathRecord(after);
    const notes = [...r.notes];
    if (r.shadow) {
      notes.push(`Another apra-fleet comes first on PATH: ${r.shadow}. A bare 'apra-fleet' runs that one. If it is an old npm install: npm uninstall -g @apralabs/apra-fleet`);
    }
    const added = r.changed && r.shells !== 'none' && !r.shadow;
    return { added, ...(added && r.shells !== 'all' ? { only: r.shells as 'login' | 'not-login' } : {}), ...(r.failed ? { failed: true } : {}), notes };
  } catch (err) {
    return { added: false, failed: true, notes: [`apra-fleet could not be put on PATH (${message(err)}). Use the full path: ${binaryPath(d)}. To try PATH again: ${pathAgain(d)}`] };
  }
}

/** The PATH part of a full uninstall; reads the record, so it runs before install-config.json goes. Never throws. */
export function removeRecordedUserPath(dryRun: boolean): RemoveOutcome {
  const none: RemoveOutcome = { removed: [], failed: [], left: {} };
  const d = currentDeps();
  if (!d) return none;
  try {
    return homeIsRedirected(d) ? none : removeUserPath(d, readUserPathRecord(), dryRun);
  } catch (err) {
    return { ...none, failed: [`PATH was not cleaned up: ${message(err)}`] };
  }
}
