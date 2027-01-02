/**
 * Help and argument handling of the apra-fleet CLI: every command answers
 * --help without doing anything, start/stop/restart/status refuse arguments
 * they do not know, and the installed binary run with nothing after it shows
 * the short help. Real child processes run the built dist/index.js with every
 * folder variable in a fresh temp home and a port that is not the default.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_GROUPS, HIDDEN_COMMANDS, KB_COMMANDS, PUBLIC_COMMANDS,
  earlyAnswer, fullHelp, kbHelp, shortHelp, unknownCommandText, unknownKbCommandText, unknownServerArgument, wantsHelp,
} from '../src/cli/command-table.js';
import { isInstalledBinary } from '../src/cli/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.js');
const EXE = process.platform === 'win32' ? 'apra-fleet.exe' : 'apra-fleet';

/** Windows lets only some accounts make a file link. */
const canLinkFiles = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-help-link-'));
  try { fs.writeFileSync(path.join(dir, 'a'), ''); fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'), 'file'); return true; } catch { return false; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();

let home: string;
let port: number;
let standIn: ChildProcess | null = null;

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
});

const dataDir = () => path.join(home, 'data');

function cliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('APRA_FLEET_') || k.startsWith('FLEET_')) delete env[k];
  return {
    ...env, HOME: home, USERPROFILE: home, APRA_FLEET_DATA_DIR: dataDir(), FLEET_SE_DATA_DIR: path.join(home, 'se'),
    APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'), APRA_FLEET_PORT: String(port), ...extra,
  };
}

function cli(args: string[], opts: { nodeArgs?: string[]; env?: Record<string, string>; cwd?: string } = {}) {
  const r = spawnSync(process.execPath, [...(opts.nodeArgs ?? []), DIST_INDEX, ...args], {
    cwd: opts.cwd ?? home, encoding: 'utf8', timeout: 30_000, input: '', env: cliEnv(opts.env),
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
}

/** Every file below the temp home with its content. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(home, { recursive: true, withFileTypes: true })) {
    const p = path.join(e.parentPath, e.name);
    out[path.relative(home, p)] = e.isFile() ? fs.readFileSync(p, 'utf8') : 'folder';
  }
  return out;
}

beforeAll(() => {
  if (!fs.existsSync(DIST_INDEX)) throw new Error(`built CLI missing at ${DIST_INDEX}: run npm run build first`);
});
beforeEach(async () => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-help-')));
  port = await freePort();
});
afterEach(async () => {
  if (standIn && standIn.exitCode === null && standIn.signalCode === null) {
    const gone = new Promise(r => standIn!.once('exit', r));
    standIn.kill('SIGKILL');
    await gone;
  }
  const standInPid = standIn?.pid;
  standIn = null;
  // Only when a command under test wrongly started a server in this temp home.
  try {
    const { pid } = JSON.parse(fs.readFileSync(path.join(dataDir(), 'server.json'), 'utf8'));
    if (pid !== standInPid) process.kill(pid, 'SIGKILL');
  } catch { /* none */ }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const HELP_CASES: string[][] = [
  ...PUBLIC_COMMANDS.map(c => [c.name]), ...HIDDEN_COMMANDS.map(c => [c]), ...KB_COMMANDS.map(c => ['kb', c.name]),
  ['secrets'], ['kb', 'model', 'import'], ['operator-auth', 'github'], ['operator-auth', 'exec'], ['cloud', 'sync'],
  ['gateway', 'run'], ['gateway', 'keys'], ['gateway', 'check'], ['run', '--stdio'], ['--stdio'], ['--force'], ['--llm', 'claude'],
  ['auth', '--oauth'], ['auth', '--api-key', '--llm', 'claude'], ['secret', '--set', 'x'], ['secret', '--live'], ['update', '--check'],
  ['kb', 'approve-directive', 'some-id'], ['kb', 'add-directive', 'a text'], ['kb', 'commit', '--global'],
];

describe('--help and -h on every command', () => {
  it.each(HELP_CASES.map(c => [c.join(' '), c] as const))('%s: prints help, exits 0, writes nothing', (_name, args) => {
    const before = snapshot();
    for (const flag of ['--help', '-h']) {
      const r = cli([...args, flag]);
      expect(r.status, r.all).toBe(0);
      expect(r.all).toMatch(/usage|apra-fleet operator-auth|apra-fleet git-credential/i);
      expect(r.all).not.toMatch(/^(Error|FAILED)/m);
    }
    expect(snapshot()).toEqual(before);
  }, 60_000);

  it('a --help that is a value is not a help request', () => {
    expect(wantsHelp(['--text', '--help'], { valueFlags: ['--text'] })).toBe(false);
    expect(wantsHelp(['--text', 'x', '--help'], { valueFlags: ['--text'] })).toBe(true);
    expect(earlyAnswer(['kb', 'add-directive', 'text', '--symbols', '--help'], 'v')).toBeNull();
    expect(earlyAnswer(['kb', 'invalidate', 'a.ts', '--help'], 'v')).toBeNull();
    expect(earlyAnswer(['kb', 'merge-driver', 'a', 'b', '-h'], 'v')).toBeNull();
  });

  it('arguments of a script, a workflow, a child command or git are left alone', () => {
    for (const args of [
      ['secret', '--live', 'n', 'script.sh', '--help'], ['workflow', 'x', '--help'], ['operator-auth', 'exec', '--', 'gh', '--help'],
      ['git-credential', 'get', '--help'], ['git-credential', '--from-server', 'get'], ['call', '--help'],
    ]) expect(earlyAnswer(args, 'v'), args.join(' ')).toBeNull();
  });
});

/** A process that answers /health like a server, writes each POST to a file, and is in server.json. */
async function startStandIn(): Promise<string> {
  const posts = path.join(home, 'posts.txt');
  fs.mkdirSync(dataDir(), { recursive: true });
  const code = `const [port,posts]=process.argv.slice(1);const fs=require('fs');require('http').createServer((q,s)=>{if(q.method==='POST'){fs.appendFileSync(posts,q.url);s.end();setTimeout(()=>process.exit(0),50);return;}s.setHeader('content-type','application/json');s.end(JSON.stringify({status:'ok',version:'v0.0.0'}));}).listen(Number(port),'127.0.0.1',()=>console.log('up'));`;
  standIn = spawn(process.execPath, ['-e', code, String(port), posts], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => { standIn!.stdout!.once('data', () => resolve()); standIn!.once('exit', () => reject(new Error('stand-in server ended'))); });
  fs.writeFileSync(path.join(dataDir(), 'server.json'), JSON.stringify({ pid: standIn.pid, port, url: `http://127.0.0.1:${port}/mcp`, version: 'v0.0.0', startedAt: new Date().toISOString() }));
  return posts;
}

describe('start, stop, restart, status', () => {
  it.each([
    [['stop', '--help']], [['restart', '--help']], [['restart', '-h']], [['stop', '-h']], [['help', 'stop']], [['help', 'restart']],
    [['stop', '--force']], [['restart', '--forse']], [['stop', 'now']], [['restart', '--stdio']], [['start', '--force']], [['status', '--json']],
  ])('%j leaves a running server and its files alone', async (args) => {
    const posts = await startStandIn();
    const before = snapshot();
    const r = cli(args);
    const help = args.some(a => a === '--help' || a === '-h' || a === 'help');
    expect(r.status, r.all).toBe(help ? 0 : 1);
    if (!help) {
      expect(r.stderr).toContain(`unknown argument '${args[1]}'`);
      expect(r.stdout).toBe('');
    }
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(posts)).toBe(false);
    expect(standIn!.exitCode).toBeNull();
  }, 40_000);

  it('stop without arguments still stops the server and records the stop', async () => {
    const posts = await startStandIn();
    // Not spawnSync: while this process is blocked it does not reap the stand-in,
    // which then still counts as alive on Linux and macOS.
    const stop = spawn(process.execPath, [DIST_INDEX, 'stop'], { cwd: home, stdio: ['ignore', 'pipe', 'pipe'], env: cliEnv() });
    let all = '';
    for (const s of [stop.stdout, stop.stderr]) s.on('data', (d) => { all += d; });
    const status = await new Promise((resolve) => { stop.once('close', resolve); });
    expect(status, all).toBe(0);
    expect(fs.readFileSync(posts, 'utf8')).toBe('/shutdown');
    expect(Object.keys(snapshot()).some(f => /stopped/i.test(f))).toBe(true);
  }, 40_000);

  it('start takes the transport options that the documentation of older releases gives', () => {
    for (const a of [[], ['--stdio'], ['--transport', 'http'], ['--transport', 'stdio']]) expect(unknownServerArgument('start', a)).toBeNull();
    expect(unknownServerArgument('start', ['--transport', 'tcp'])).toBe('--transport');
    expect(unknownServerArgument('start', ['--transport'])).toBe('--transport');
    expect(unknownServerArgument('stop', ['--stdio'])).toBe('--stdio');
    expect(unknownServerArgument('status', [''])).toBe('');
  });
});

describe('the help texts', () => {
  it('the short help: four groups, one line per command, 20 to 25 lines', () => {
    const lines = shortHelp('v9').split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(20);
    expect(lines.length).toBeLessThanOrEqual(25);
    expect(COMMAND_GROUPS.map(g => [g.title, g.commands.map(c => c.name).join(' ')])).toEqual([
      ['Everyday', 'status start stop restart update watch'],
      ['Set up', 'install uninstall register-member remove-member secret operator-auth'],
      ['Sprints', 'workflow supervisor gateway'],
      ['Knowledge bank', 'kb kb-setup kb-server'],
    ]);
    expect(lines.at(-1)).toContain('apra-fleet help <command>');
    expect(lines.at(-1)).toContain('apra-fleet help --all');
    for (const l of lines) expect(l.length, l).toBeLessThanOrEqual(90);
  });

  it('help --all has every public command and every kb subcommand', () => {
    const all = fullHelp('v9');
    for (const c of PUBLIC_COMMANDS) expect(all).toMatch(new RegExp(`^  apra-fleet ${c.name}\\b`, 'm'));
    for (const c of KB_COMMANDS) expect(all).toContain(`apra-fleet kb ${c.name}`);
    for (const s of ['update --check', 'secret --update', 'secret --live', 'auth --oauth', 'run --transport stdio', '--stdio', '--version']) expect(all).toContain(`apra-fleet ${s}`);
  });

  it('auth is only in help --all; its help says where the token goes', () => {
    expect(shortHelp('v9')).not.toMatch(/^ +auth\b/m);
    const r = cli(['auth', '--help']);
    expect(r.stdout.match(/^ {2}apra-fleet auth --/gm)).toHaveLength(3);
    expect(r.stdout).toMatch(/without --member writes the token into the AI client's own sign-in file/);
    expect(r.stdout).not.toContain('--secure');
  });

  it('no help text or suggestion names a hidden command', () => {
    const texts = [shortHelp('v9'), fullHelp('v9'), kbHelp(), ...['jon', 'joim', 'clouds', 'clud', 'spok', 'spokes', 'spoek'].map(w => unknownCommandText(w).replace(`'${w}'`, ''))];
    for (const t of texts) expect(t).not.toMatch(/\b(join|cloud|spoke)\b/i);
  });

  it('spoke is an unknown command, and nothing in src imports its code', () => {
    for (const args of [['spoke'], ['spoke', 'some-id'], ['spoke', '--help'], ['help', 'spoke']]) {
      const r = cli(args);
      expect([r.status, r.stdout, r.stderr.trimEnd()], args.join(' ')).toEqual([1, '', "Error: unknown command 'spoke'\n\nRun 'apra-fleet --help' for usage."]);
    }
    const src = path.join(ROOT, 'src');
    const importers = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts'))
      .filter(f => /['"`][^'"`\n]*\/(spoke|relay-executor)\.js['"`]/.test(fs.readFileSync(path.join(src, f), 'utf8')))
      .map(f => f.replace(/\\/g, '/'));
    expect(importers).toEqual(['cli/spoke.ts']); // it imports relay-executor
  });

  it('help forms: same text as --help, errors for an unknown command', () => {
    const run = (...a: string[]) => { const { status, stdout, stderr } = cli(a); return { status, stdout, stderr }; };
    expect(run('help')).toEqual(run('--help'));
    expect(run('help').stdout).toMatch(/^Everyday:/m);
    expect(run('help', '--all').stdout).toContain('Help and version:');
    for (const c of [['stop'], ['install'], ['secret'], ['secrets'], ['auth'], ['workflow'], ['join'], ['kb'], ['kb', 'commit'], ['kb', 'import'], ['kb', 'model']]) {
      expect(run('help', ...c), c.join(' ')).toEqual(run(...c, '--help'));
    }
    const bad = run('help', 'stauts');
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("unknown command 'stauts', did you mean 'status'?");
    expect(run('help', 'kb', 'comit').stderr).toContain("did you mean 'commit'?");
  }, 60_000);

  it('help <command> passes no other word on', () => {
    expect(earlyAnswer(['help', 'operator-auth', 'exec', '--', 'x'], 'v')).toEqual({ args: ['operator-auth', '--help'] });
    expect(earlyAnswer(['help', 'secret', '--live', 'n', 's.sh'], 'v')).toEqual({ args: ['secret', '--help'] });
    expect(earlyAnswer(['help', 'workflow', 'x'], 'v')).toEqual({ args: ['workflow', '--help'] });
  });

  it('kb alone lists every subcommand on stderr and exits 1; kb --help exits 0', () => {
    const bare = cli(['kb']);
    expect([bare.status, bare.stdout]).toEqual([1, '']);
    for (const c of KB_COMMANDS) expect(bare.stderr).toMatch(new RegExp(`^  ${c.name} +${c.summary.slice(0, 5)}`, 'm'));
    const help = cli(['kb', '--help']);
    expect([help.status, help.stdout]).toEqual([0, bare.stderr]);
  });
});

describe('unknown commands', () => {
  it('names the one close command, exit 1', () => {
    const r = cli(['stauts']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Error: unknown command 'stauts', did you mean 'status'?\n\nRun 'apra-fleet --help' for usage.");
    expect(unknownKbCommandText('imprt')).toBe("Error: unknown kb subcommand 'imprt', did you mean 'import'?");
  });
  it.each([['frobnicate'], ['x'], ['apply']])('%s gets no suggestion', w => {
    expect(unknownCommandText(w)).toContain(`Error: unknown command '${w}'\n`);
  });
  it('an unknown option keeps its message', () => {
    const r = cli(['--stauts']);
    expect([r.status, r.stderr.trimEnd()]).toEqual([1, "Error: unknown option '--stauts'\n\nRun 'apra-fleet --help' for usage."]);
  });
  it('secrets is the same as secret, with every subcommand', () => {
    for (const args of [[], ['--help'], ['--list'], ['--set'], ['--update'], ['--delete'], ['--live'], ['--bogus'], ['--delete', 'none']]) {
      expect(cli(['secrets', ...args]), args.join(' ')).toEqual(cli(['secret', ...args]));
    }
    expect(cli(['secret', '--help']).all).toContain("'apra-fleet secrets' is the same command.");
  }, 60_000);
});

describe('one table', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'index.ts'), 'utf8');
  const handled = (name: string) => [...new Set([...source.matchAll(new RegExp(`\\b${name} === '([a-z][a-z-]*)'`, 'g'))].map(m => m[1]))].sort();
  it('has every command that src/index.ts handles, and no other', () => {
    expect(handled('arg')).toEqual([...PUBLIC_COMMANDS.map(c => c.name), ...HIDDEN_COMMANDS].sort());
  });
  it('has every kb subcommand that src/index.ts handles, and no other', () => {
    expect(handled('subCmd')).toEqual(KB_COMMANDS.map(c => c.name).sort());
  });
});

describe('the binary with nothing after it', () => {
  const place = (...parts: string[]) => {
    const p = path.join(home, ...parts);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'binary');
    return p;
  };
  const bin = () => path.join(home, '.apra-fleet', 'bin');

  it('is the installed one only at its own path', () => {
    const installed = place('.apra-fleet', 'bin', EXE);
    expect(isInstalledBinary(installed, bin())).toBe(true);
    expect(isInstalledBinary(place('Downloads', EXE), bin())).toBe(false);
    expect(isInstalledBinary(place('.apra-fleet', 'bin', 'apra-fleet-installer'), bin())).toBe(false);
    expect(isInstalledBinary(path.join(home, 'gone'), bin())).toBe(false);
    expect(isInstalledBinary(installed, path.join(home, 'no-install'))).toBe(false);
  });
  it.runIf(process.platform === 'win32')('Windows: the case of the path plays no part', () => {
    const installed = place('.apra-fleet', 'bin', EXE);
    expect(isInstalledBinary(installed.toUpperCase(), bin())).toBe(true);
  });
  it.runIf(canLinkFiles)('a link to it is the installed one', () => {
    const installed = place('.apra-fleet', 'bin', EXE);
    fs.mkdirSync(path.join(home, 'links'));
    const link = path.join(home, 'links', EXE);
    fs.symlinkSync(installed, link, 'file');
    expect(isInstalledBinary(link, bin())).toBe(true);
  });
  it('a linked folder on the way is followed', () => {
    const installed = place('.apra-fleet', 'bin', EXE);
    const linked = path.join(home, 'linked');
    fs.symlinkSync(bin(), linked, 'junction');
    expect(isInstalledBinary(path.join(linked, EXE), bin())).toBe(true);
    expect(isInstalledBinary(installed, linked)).toBe(true);
  });

  /** The built CLI as a single-executable binary at `execPath`: only what tells it so is replaced (`require` is there in the bundle). */
  const asBinary = (execPath: string, args: string[], cwd?: string) => {
    const preload = place('preload.cjs');
    fs.writeFileSync(path.join(home, 'exec-path.txt'), execPath);
    fs.writeFileSync(preload, "require('node:sea').isSea = () => true; globalThis.require = require; process.execPath = require('node:fs').readFileSync(require('node:path').join(__dirname, 'exec-path.txt'), 'utf8');");
    // On a member host a full install refuses before it changes anything: proof that the installer ran.
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(path.join(dataDir(), 'member-install.json'), '{"version":"v0.0.0"}');
    const before = snapshot();
    const r = cli(args, { nodeArgs: ['--require', preload], cwd });
    return { ...r, changed: JSON.stringify(snapshot()) !== JSON.stringify(before) };
  };
  it('installed: the short help, exit 0, no change, whatever the current folder is', () => {
    const installed = place('.apra-fleet', 'bin', EXE);
    for (const cwd of [home, bin(), os.tmpdir()]) {
      const r = asBinary(installed, [], cwd);
      expect(r.status, r.all).toBe(0);
      expect(r.stdout).toMatch(/^Everyday:/m);
      expect(r.changed).toBe(false);
    }
  }, 60_000);
  it.runIf(process.platform === 'win32')('Windows: found by its bare name on PATH, from another folder', () => {
    // The real program path, as Windows reports it: node itself stands in for the binary.
    const preload = path.join(home, 'preload.cjs');
    fs.writeFileSync(preload, "require('node:sea').isSea = () => true; globalThis.require = require;");
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(path.join(dataDir(), 'member-install.json'), '{"version":"v0.0.0"}');
    const byName = (folder: string) => {
      fs.mkdirSync(folder, { recursive: true });
      const exe = path.join(folder, EXE);
      try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
      const env = cliEnv();
      for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
      // spawnSync looks a bare name up in the PATH of the env it is given.
      env.Path = folder.toUpperCase();
      return spawnSync('apra-fleet', ['--require', preload, DIST_INDEX], { cwd: home, env, encoding: 'utf8', timeout: 30_000, input: '' });
    };
    const elsewhere = byName(path.join(home, 'Downloads'));
    expect([elsewhere.error, elsewhere.status]).toEqual([undefined, 1]);
    expect(elsewhere.stderr).toContain('E-MEMBER-HOST-FULL-INSTALL');
    const dataFiles = () => Object.entries(snapshot()).filter(([f]) => f.startsWith('data'));
    const before = dataFiles();
    const installed = byName(bin());
    expect([installed.error, installed.status]).toEqual([undefined, 0]);
    expect(installed.stdout).toMatch(/^Everyday:/m);
    expect(dataFiles()).toEqual(before);
  }, 60_000);
  it('anywhere else, or with an install option: the installer', () => {
    const installed = place('.apra-fleet', 'bin', EXE);
    const elsewhere = place('Downloads', EXE);
    for (const [exe, args, cwd] of [[elsewhere, [], bin()], [elsewhere, ['--llm', 'claude'], home], [installed, ['--llm', 'claude'], home], [installed, ['--force'], home]] as const) {
      const r = asBinary(exe, [...args], cwd);
      expect(r.status, r.all).toBe(1);
      expect(r.stderr).toContain('E-MEMBER-HOST-FULL-INSTALL');
      expect(r.stdout).not.toMatch(/^Everyday:/m);
    }
  }, 60_000);
});
