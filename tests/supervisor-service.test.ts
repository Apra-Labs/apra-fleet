/**
 * Per-project supervisor service definitions (src/services/service-manager/
 * supervisor-service.ts): one block per OS with node:fs and node:child_process
 * mocked. Every definition is parsed back the way its consumer parses it
 * (plist XML, systemd ExecStart quoting, cmd/CRT command line) to show the
 * project path arrives as exactly one argv element.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';

// --- in-memory fs -----------------------------------------------------------
const mem = vi.hoisted(() => {
  const files = new Map<string, string | Buffer>();
  const dirs = new Set<string>();
  const enoent = (p: string) => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: 'ENOENT' });
  const fsImpl = {
    existsSync: (p: string) => files.has(String(p)) || dirs.has(String(p)),
    realpathSync: (p: string) => { if (files.has(p) || dirs.has(p)) return p; throw enoent(p); },
    readFileSync: (p: string, enc?: unknown) => {
      const v = files.get(String(p));
      if (v === undefined) throw enoent(String(p));
      if (enc && Buffer.isBuffer(v)) return v.toString(enc as BufferEncoding);
      return v;
    },
    writeFileSync: (p: string, data: string | Buffer, opts?: { flag?: string }) => {
      if (opts && typeof opts === 'object' && opts.flag === 'wx' && files.has(p)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      files.set(String(p), data);
    },
    renameSync: (a: string, b: string) => { const v = files.get(a); if (v === undefined) throw enoent(a); files.delete(a); files.set(b, v); },
    unlinkSync: (p: string) => { if (!files.delete(String(p))) throw enoent(String(p)); },
    mkdirSync: (p: string) => { dirs.add(String(p)); },
    chmodSync: () => {},
    statSync: (p: string) => { if (files.has(p) || dirs.has(p)) return { mode: 0o600, uid: process.getuid?.() ?? 0 }; throw enoent(p); },
    readdirSync: () => [],
  };
  return { files, dirs, fsImpl };
});
vi.mock('node:fs', () => ({ default: mem.fsImpl, ...mem.fsImpl }));
vi.mock('node:child_process', () => ({ execFileSync: vi.fn(), spawn: vi.fn(), execSync: vi.fn(), spawnSync: vi.fn() }));
const winExe = vi.hoisted(() => ({ missing: false }));
vi.mock('../src/os/windows-executable.js', () => ({
  windowsExecutable: (name: string) => {
    if (winExe.missing) throw Object.assign(new Error(`${name} was not found on PATH`), { code: 'E-WINDOWS-EXECUTABLE-NOT-FOUND' });
    return `C:\\Windows\\System32\\${name}.exe`;
  },
}));

import { execFileSync } from 'node:child_process';
import {
  registerSupervisorService, unregisterSupervisorService, querySupervisorService, serviceStopCommand,
  supervisorInstanceId, SupervisorAutostartError, SUPERVISOR_AUTOSTART_ERROR_CODE,
} from '../src/services/service-manager/supervisor-service.js';
import { defaultAutostartDeps, installSupervisorAutostart, type AutostartDeps } from '../src/cli/supervisor-autostart.js';
import { readSupervisorRegistry } from '../src/services/service-manager/supervisor-registry.js';
import {
  MACOS_PLIST_LABEL, LINUX_UNIT_NAME, WINDOWS_TASK_NAME,
} from '../src/services/service-manager/types.js';

const execMock = vi.mocked(execFileSync);

/** execFileSync calls as [cmd, ...args]. */
function calls(): string[][] {
  return execMock.mock.calls.map(c => [String(c[0]), ...((c[1] as string[] | undefined) ?? [])]);
}

function onExec(fn: (cmd: string, args: string[]) => unknown): void {
  execMock.mockImplementation(((cmd: string, args?: readonly string[]) => {
    const out = fn(cmd, [...(args ?? [])]);
    return (out === undefined ? '' : out) as never;
  }) as never);
}

function xmlUnescape(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** ProgramArguments of a plist, as launchd reads them. */
function plistArgv(xml: string): string[] {
  const arr = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)![1];
  return [...arr.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(m => xmlUnescape(m[1]));
}

/** systemd ExecStart= word splitting: double-quoted words, C escapes, then %% and $$ un-doubled. */
function systemdArgv(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ') i++;
    if (i >= line.length) break;
    expect(line[i], `unquoted word at ${i} in ${line}`).toBe('"');
    i++;
    let w = '';
    while (line[i] !== '"') {
      if (line[i] === '\\') { w += line[i + 1]; i += 2; } else { w += line[i]; i++; }
      if (i >= line.length) throw new Error(`unterminated quote in ${line}`);
    }
    i++;
    out.push(w.replace(/%%/g, '%').replace(/\$\$/g, '$'));
  }
  return out;
}

/** A .bat command line: %% -> %, then the MSVC CRT argv rules (quotes, backslashes before a quote). */
function batchArgv(line: string): string[] {
  const s = line.replace(/%%/g, '%');
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === ' ') i++;
    if (i >= s.length) break;
    let w = '';
    let inQ = false;
    while (i < s.length && (inQ || s[i] !== ' ')) {
      if (s[i] === '\\') {
        let n = 0;
        while (s[i] === '\\') { n++; i++; }
        if (s[i] === '"') { w += '\\'.repeat(Math.floor(n / 2)); if (n % 2) { w += '"'; i++; } }
        else w += '\\'.repeat(n);
      } else if (s[i] === '"') { inQ = !inQ; i++; } else { w += s[i]; i++; }
    }
    out.push(w);
  }
  return out;
}

function fileText(p: string): string {
  const v = mem.files.get(p);
  if (v === undefined) throw new Error(`no file ${p}; have ${[...mem.files.keys()].join(', ')}`);
  return Buffer.isBuffer(v) ? v.toString('utf8') : v;
}

beforeEach(() => {
  mem.files.clear();
  mem.dirs.clear();
  execMock.mockReset();
  winExe.missing = false;
  onExec(() => undefined);
});

/** The argv behind the sh check of a POSIX definition: what `exec` runs. */
function execedArgv(argv: string[]): string[] {
  expect(argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
  const [node, , , ...rest] = argv.slice(4);
  return [node, ...rest];
}

const SERVE = '/opt/fleet/serve.mjs';
const TOOLS = { nodePath: '/opt/node 22/bin/node', bdPath: '/opt/bd/bd' };
const posixTools = { env: {} as Record<string, string | undefined>, serveScript: SERVE, schemasDir: '/opt/fleet/my schemas', toolchain: () => TOOLS };
beforeEach(() => { mem.files.set(SERVE, ''); });

const NOW = () => new Date('2027-01-01T00:00:00Z');

// ---------------------------------------------------------------------------
describe('macOS launchd LaunchAgent', () => {
  const home = '/Users/u';
  const opts = { platform: 'darwin' as const, home, binDir: `${home}/.apra-fleet/bin`, dataDir: `${home}/.apra-fleet/data`, envPath: '/usr/bin:/bin', now: NOW, ...posixTools };
  const project = "/Users/u/My Proj & <x>'s";
  beforeEach(() => { onExec((_c, args) => { if (args[0] === 'bootout' || args[0] === 'print') throw new Error('No such process'); return undefined; }); });

  it('a de-registered supervisor that launchd still has loaded: its port is known, so a new registration cannot move it unseen', async () => {
    onExec((_c, args) => (args[0] === 'print' ? 'state = running\n\targuments = {\n\t\t--beads-dir\n\t\t/p\n\t\t--port\n\t\t18787\n\t}' : undefined));
    expect(await querySupervisorService(project, opts)).toMatchObject({ installed: false, running: false, definedPort: 18787 });
    onExec((_c, args) => (args[0] === 'print' ? 'state = running\n\tpid = 812\n\t\t--port\n\t\t18787' : undefined));
    expect(await querySupervisorService(project, opts)).toMatchObject({ installed: false, running: true, pid: 812, definedPort: 18787 });
  });

  it('writes a plist whose ProgramArguments carry the path as one element, escaped, with no respawn', async () => {
    mem.dirs.add(project);
    const r = await registerSupervisorService(project, {}, opts);
    expect(r.status).toBe('created');
    expect(r.name).toBe(`com.apra-fleet.supervisor.${r.instance}`);
    const xml = fileText(r.definitionPath);
    expect(r.definitionPath).toBe(`${home}/Library/LaunchAgents/${r.name}.plist`);
    expect(execedArgv(plistArgv(xml))).toEqual([TOOLS.nodePath, SERVE, '--foreground', '--beads-dir', project, '--port', '8787']);
    expect(xml).toMatch(/<key>APRA_FLEET_SE_SCHEMAS_DIR<\/key>\s*<string>\/opt\/fleet\/my schemas<\/string>/);
    expect(xml).toContain('<string>/opt/bd:/opt/node 22/bin:/usr/bin:/bin');
    expect(xml).toContain('My Proj &amp; &lt;x&gt;&apos;s');
    expect(xml).not.toMatch(/<string>[^<]*&(?!amp;|lt;|gt;|quot;|apos;)/);
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<false\/>/);
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(xml).toMatch(/<key>AbandonProcessGroup<\/key>\s*<true\/>/);
    expect(xmlUnescape(/<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)![1])).toBe(project);
    expect(calls()).toContainEqual(['launchctl', 'bootstrap', `gui/${process.getuid?.() ?? 501}`, r.definitionPath]);
  });

  it('launchctl 125 (no GUI domain) keeps the plist and the record and reports awaits-login', async () => {
    mem.dirs.add(project);
    onExec((cmd, args) => {
      if (cmd === 'launchctl' && args[0] !== 'bootstrap') throw new Error('Could not find domain');
      if (cmd === 'launchctl' && args[0] === 'bootstrap') {
        throw Object.assign(new Error('Bootstrap failed: 125: Domain does not support specified action'), { status: 125 });
      }
      return undefined;
    });
    const r = await registerSupervisorService(project, {}, opts);
    expect(r.status).toBe('awaits-login');
    expect(mem.files.has(r.definitionPath)).toBe(true);
    expect(readSupervisorRegistry(opts.dataDir).map(x => x.instance)).toEqual([r.instance]);
  });

  /** launchd as it behaves: a booted-out label stays known for two more polls, and cannot be loaded until it is gone. */
  function launchd(refuse: (plist: string) => boolean = () => false, slow = false) {
    let loaded = false, leaving = 0;
    onExec((cmd, args) => {
      if (cmd !== 'launchctl') return undefined;
      const fail = (m: string, status: number) => { throw Object.assign(new Error(m), { status }); };
      if (args[0] === 'bootout') { if (!loaded) fail('Boot-out failed: 3: No such process', 3); loaded = false; leaving = 2; if (slow) fail('Boot-out failed: 36: Operation now in progress', 36); }
      if (args[0] === 'print') { if (loaded) return 'pid = 42'; if (leaving > 0) { leaving--; return 'state = SIGTERMed'; } fail('Could not find service', 113); }
      if (args[0] === 'bootstrap') { if (loaded || leaving > 0 || refuse(fileText(args[2]))) fail('Bootstrap failed: 5: Input/output error', 5); loaded = true; }
      return undefined;
    });
    return { isLoaded: () => loaded };
  }

  it.each([[0, false], [36, true]])('a changed registration is loaded only after launchd has let the old one go (bootout exits %i)', async (_code, slow) => {
    mem.dirs.add(project);
    const l = launchd(undefined, slow);
    expect((await registerSupervisorService(project, {}, opts)).restarted).toBe(false);
    const r = await registerSupervisorService(project, { port: 8799 }, opts);
    expect(r).toMatchObject({ status: 'created', restarted: true });
    expect(l.isLoaded()).toBe(true);
    expect(fileText(r.definitionPath)).toContain('<string>8799</string>');
  });

  it('when launchd refuses the change, the previous registration is put back and started, and the record is unchanged', async () => {
    mem.dirs.add(project);
    const l = launchd(text => text.includes('8799'));
    const a = await registerSupervisorService(project, {}, opts);
    const before = new Map(mem.files);
    const err = await registerSupervisorService(project, { port: 8799 }, opts).catch(e => e);
    expect(err.previousRestored).toBe(true);
    expect(err.message).toMatch(/Input\/output error.*previous registration is back in place and was started again/);
    expect(new Map(mem.files)).toEqual(before);
    expect(fileText(a.definitionPath)).toContain('<string>8787</string>');
    expect(l.isLoaded()).toBe(true);
  });

  it('an old supervisor that does not stop in time: refused, definition and record untouched', async () => {
    mem.dirs.add(project);
    launchd();
    await registerSupervisorService(project, {}, opts);
    const before = new Map(mem.files);
    const err = await registerSupervisorService(project, { port: 8799 }, { ...opts, unloadWaitMs: 0 }).catch(e => e);
    expect(err.message).toContain('did not stop in time, so its registration was not changed');
    expect(new Map(mem.files)).toEqual(before);
  });

  it('a missing launchctl throws the typed error and leaves no plist behind', async () => {
    mem.dirs.add(project);
    onExec((cmd) => { if (cmd === 'launchctl') throw Object.assign(new Error('spawn launchctl ENOENT'), { code: 'ENOENT' }); return undefined; });
    const err = await registerSupervisorService(project, {}, opts).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.code).toBe(SUPERVISOR_AUTOSTART_ERROR_CODE);
    expect(err.message).toContain('launchctl was not found');
    expect([...mem.files.keys()].some(k => k.endsWith('.plist'))).toBe(false);
    expect(readSupervisorRegistry(opts.dataDir)).toEqual([]);
  });

  it('case-folds the project path for the instance id (same folder, different case -> same name)', () => {
    expect(supervisorInstanceId('/Users/U/Proj', 'darwin')).toBe(supervisorInstanceId('/users/u/proj', 'darwin'));
    expect(supervisorInstanceId('/home/U/Proj', 'linux')).not.toBe(supervisorInstanceId('/home/u/proj', 'linux'));
  });
});

// ---------------------------------------------------------------------------
describe('Linux systemd --user unit', () => {
  const home = '/home/u';
  const opts = { platform: 'linux' as const, home, binDir: `${home}/.apra-fleet/bin`, dataDir: `${home}/.apra-fleet/data`, envPath: '/usr/bin:/bin', now: NOW, ...posixTools };
  const project = "/home/u/My Proj & <x>'s $HOME %h";

  it('quotes ExecStart per systemd rules: the path is one argv element; Restart=no, KillMode=process', async () => {
    mem.dirs.add(project);
    const r = await registerSupervisorService(project, { port: 8790 }, opts);
    expect(r.status).toBe('created');
    expect(r.name).toBe(`apra-fleet-supervisor-${r.instance}.service`);
    expect(r.definitionPath).toBe(`${home}/.config/systemd/user/${r.name}`);
    const unit = fileText(r.definitionPath);
    const exec = /^ExecStart=(.*)$/m.exec(unit)![1];
    expect(execedArgv(systemdArgv(exec))).toEqual([TOOLS.nodePath, SERVE, '--foreground', '--beads-dir', project, '--port', '8790']);
    expect(exec).toContain('$$HOME %%h');
    expect(unit).toMatch(/^Restart=no$/m);
    expect(unit).toMatch(/^KillMode=process$/m);
    expect(unit).toContain("WorkingDirectory=/home/u/My Proj & <x>'s $HOME %%h\n");
    expect(unit.split('\n')[0]).toBe('# apra-fleet-supervisor-port=8790');
    expect(unit).toContain('Environment="APRA_FLEET_SE_SCHEMAS_DIR=/opt/fleet/my schemas"');
    expect(unit).toMatch(/^Environment="PATH=\/opt\/bd:\/opt\/node 22\/bin:\/usr\/bin:\/bin[:"]/m);
    expect(calls()).toEqual([
      ['systemctl', '--user', 'is-active', r.name],
      ['systemctl', '--user', 'show-environment'],
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', r.name],
      ['systemctl', '--user', 'start', r.name],
    ]);
  });

  it('a custom data folder is in the definition; without one there is no such line', async () => {
    mem.dirs.add(project);
    const plain = await registerSupervisorService(project, {}, opts);
    expect(fileText(plain.definitionPath)).not.toContain('APRA_FLEET_DATA_DIR');
    const custom = await registerSupervisorService(project, {}, { ...opts, env: { APRA_FLEET_DATA_DIR: '/data/my fleet' } });
    expect(fileText(custom.definitionPath)).toContain('Environment="APRA_FLEET_DATA_DIR=/data/my fleet"');
    onExec((_c, args) => { if (args[0] === 'bootout' || args[0] === 'print') throw new Error('not loaded'); return undefined; });
    const mac = await registerSupervisorService(project, {}, { ...opts, platform: 'darwin', dataDir: '/m', env: { APRA_FLEET_DATA_DIR: '/data/a & b' } });
    expect(fileText(mac.definitionPath)).toMatch(/<key>APRA_FLEET_DATA_DIR<\/key>\s*<string>\/data\/a &amp; b<\/string>/);
  });

  it('no systemctl -> typed error naming it; nothing written', async () => {
    mem.dirs.add(project);
    onExec((cmd) => { if (cmd === 'systemctl') throw Object.assign(new Error('spawn systemctl ENOENT'), { code: 'ENOENT' }); return undefined; });
    const err = await registerSupervisorService(project, {}, opts).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.reason).toBe('no-service-manager');
    expect(err.message).toMatch(/^E-SUPERVISOR-AUTOSTART: systemctl was not found/);
    expect([...mem.files.keys()].filter(f => !f.endsWith('serve.mjs'))).toEqual([]);
  });

  it('no user bus -> typed error naming the cause; nothing written', async () => {
    mem.dirs.add(project);
    onExec((cmd) => {
      if (cmd === 'systemctl') throw Object.assign(new Error('Command failed'), { status: 1, stderr: Buffer.from('Failed to connect to bus: No medium found') });
      return undefined;
    });
    const err = await registerSupervisorService(project, {}, opts).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.reason).toBe('no-user-bus');
    expect(err.message).toContain('Failed to connect to bus');
    expect(err.message).toContain('systemd user manager is not reachable');
    expect([...mem.files.keys()].filter(f => !f.endsWith('serve.mjs'))).toEqual([]);
  });

  it('same dir twice -> one registration, second call changes nothing; two dirs -> two names', async () => {
    const other = '/home/u/other';
    mem.dirs.add(project);
    mem.dirs.add(other);
    const a = await registerSupervisorService(project, {}, opts);
    execMock.mockClear();
    onExec((_c, args) => (args[1] === 'is-active' ? 'active\n' : args[1] === 'show' ? 'MainPID=77\n' : undefined));
    const again = await registerSupervisorService(`${project}/.beads`, {}, opts);
    expect(again.status).toBe('unchanged');
    expect(again.instance).toBe(a.instance);
    expect(calls().filter(c => /^(start|restart|enable|daemon-reload)$/.test(c[2]))).toEqual([]);
    const b = await registerSupervisorService(other, { port: 8788 }, opts);
    expect(b.name).not.toBe(a.name);
    const recs = readSupervisorRegistry(opts.dataDir);
    expect(recs.map(r => [r.beadsDir, r.port]).sort()).toEqual([[other, 8788], [project, 8787]].sort());
    for (const n of [a.name, b.name]) {
      expect([LINUX_UNIT_NAME, MACOS_PLIST_LABEL, WINDOWS_TASK_NAME]).not.toContain(n);
    }
  });

  it('a second project on an already recorded port is refused before anything is written', async () => {
    const other = '/home/u/other';
    mem.dirs.add(project);
    mem.dirs.add(other);
    await registerSupervisorService(project, { port: 8800 }, opts);
    const before = new Map(mem.files);
    execMock.mockClear();
    const err = await registerSupervisorService(other, { port: 8800 }, opts).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.reason).toBe('port-in-use');
    expect(err.message).toContain(project);
    expect(calls()).toEqual([]);
    expect(new Map(mem.files)).toEqual(before);
  });

  it('unregister(dir) removes only that instance, does not stop it, and keeps the other', async () => {
    const other = '/home/u/other';
    mem.dirs.add(project);
    mem.dirs.add(other);
    const a = await registerSupervisorService(project, {}, opts);
    const b = await registerSupervisorService(other, { port: 8788 }, opts);
    execMock.mockClear();
    const res = await unregisterSupervisorService(project, opts);
    expect(res).toEqual({ removed: true, instance: a.instance });
    expect(mem.files.has(a.definitionPath)).toBe(false);
    expect(mem.files.has(b.definitionPath)).toBe(true);
    expect(calls()).toContainEqual(['systemctl', '--user', 'disable', a.name]);
    expect(calls().some(c => c.includes('stop') || c.includes('--now'))).toBe(false);
    expect(calls().some(c => c.includes(b.name))).toBe(false);
    expect(readSupervisorRegistry(opts.dataDir).map(r => r.instance)).toEqual([b.instance]);
  });

  it('registered but not running: registering again starts it', async () => {
    mem.dirs.add(project);
    const a = await registerSupervisorService(project, {}, opts);
    execMock.mockClear();
    expect((await registerSupervisorService(project, {}, opts)).status).toBe('created');
    expect(calls()).toContainEqual(['systemctl', '--user', 'restart', a.name]);
  });

  it('records node and bd, and a changed node path replaces the definition of a running supervisor', async () => {
    mem.dirs.add(project);
    await registerSupervisorService(project, { port: 8790 }, opts);
    expect(readSupervisorRegistry(opts.dataDir)[0]).toMatchObject(TOOLS);
    onExec((_c, args) => (args[1] === 'is-active' ? 'active\n' : undefined));
    const moved = { ...TOOLS, nodePath: '/opt/node 24/bin/node' };
    const r = await registerSupervisorService(project, {}, { ...opts, toolchain: () => moved });
    expect(r).toMatchObject({ status: 'created', port: 8790 });
    expect(fileText(r.definitionPath)).toContain(moved.nodePath);
    expect(readSupervisorRegistry(opts.dataDir)[0]).toMatchObject(moved);
  });

  it('no usable node or bd, or no installed supervisor: refused with the reason, nothing written or run', async () => {
    mem.dirs.add(project);
    const noNode = await registerSupervisorService(project, {}, { ...opts, toolchain: () => { throw new Error('Node.js was not found on PATH'); } }).catch(e => e);
    expect(noNode).toMatchObject({ reason: 'toolchain' });
    expect(noNode.message).toContain('Node.js was not found on PATH');
    mem.files.clear();
    const noTree = await registerSupervisorService(project, {}, opts).catch(e => e);
    expect(noTree).toMatchObject({ reason: 'not-installed' });
    expect(noTree.message).toMatch(/Run this first: .+ install$/);
    expect(mem.files.size).toBe(0);
    expect(calls()).toEqual([]);
  });

  it('query(dir) reports installed, running and the main pid', async () => {
    mem.dirs.add(project);
    const a = await registerSupervisorService(project, {}, opts);
    onExec((cmd, args) => (cmd === 'systemctl' && args[1] === 'is-active' ? 'active\n' : args[1] === 'show' ? 'MainPID=4711\n' : undefined));
    expect(await querySupervisorService(project, opts)).toMatchObject({ instance: a.instance, installed: true, running: true, pid: 4711, definedPort: a.port });
    await unregisterSupervisorService(project, opts);
    onExec(() => { throw new Error('inactive'); });
    expect(await querySupervisorService(project, opts)).toMatchObject({ installed: false, running: false });
  });

  describe('register, de-register, register again while systemd still runs the supervisor', () => {
    /** systemd as it behaves: start does nothing on an active unit, and disable does not stop it. */
    async function deregistered(live: { pid: number; id: string; listed: boolean }[], cmdline?: string | null) {
      mem.dirs.add(project);
      let port = 0; // of the running process; 0: none
      let pid = 100;
      const launch = () => { port = Number(/supervisor-port=(\d+)/.exec([...mem.files.entries()].find(([f]) => f.endsWith('.service'))![1].toString())![1]); pid++; };
      onExec((_c, args) => {
        if (args[1] === 'is-active') { if (!port) throw new Error('inactive'); return 'active\n'; }
        if (args[1] === 'show') return `MainPID=${port ? pid : 0}\n`;
        if (args[1] === 'restart' || (args[1] === 'start' && !port)) launch();
        return undefined;
      });
      const o = { ...opts, commandLine: () => (cmdline !== undefined ? cmdline : `node serve.mjs --foreground --beads-dir ${project} --port ${port}`) };
      const query = () => querySupervisorService(project, o);
      const deps: AutostartDeps = {
        ...defaultAutostartDeps(),
        register: (d, p) => registerSupervisorService(d, p, o),
        findRecord: async () => (await query()).record,
        records: () => readSupervisorRegistry(opts.dataDir),
        definedPort: async () => { const q = await query(); return q.definedPort ?? (q.running ? null : undefined); },
        servicePid: async () => (await query()).pid,
        liveSprints: async (p) => (p === 18788 ? live : []),
        health: async (p) => (p === port ? { pid, beadsDir: project } : null),
        portOpen: async () => false,
      };
      const register = (p?: number) => installSupervisorAutostart({ enabled: true, beadsDir: project, ...(p ? { port: p } : {}) }, deps);
      expect((await register(18788)).ok).toBe(true);
      await unregisterSupervisorService(project, opts);
      return { register, state: () => ({ port, pid }), records: () => readSupervisorRegistry(opts.dataDir).map(r => r.port) };
    }

    it('on another port with a live sprint: refused, naming it and the old port; the supervisor runs on', async () => {
      const s = await deregistered([{ pid: 41, id: 'one-1-abc', listed: true }]);
      const r = await s.register(18789);
      expect(r.ok).toBe(false);
      expect(r.line).toMatch(/NOT changed .*its service is still on port 18788/);
      expect(r.errors.join('\n')).toMatch(/not changed from 18788 to 18789[\s\S]*one-1-abc \(pid 41\)[\s\S]*:18788\/api\/sprints\/one-1-abc\/stop/);
      expect(s.state()).toEqual({ port: 18788, pid: 101 });
      expect(s.records()).toEqual([]);
    });

    it('on another port without a live sprint: restarted there', async () => {
      const s = await deregistered([]);
      expect(await s.register(18789)).toMatchObject({ ok: true, moved: true });
      expect(s.state()).toEqual({ port: 18789, pid: 102 });
      expect(s.records()).toEqual([18789]);
    });

    it('without a port, or on its own port: keeps the port, also with a live sprint', async () => {
      for (const p of [undefined, 18788]) {
        const s = await deregistered([{ pid: 41, id: 'one-1-abc', listed: true }]);
        expect((await s.register(p)).ok).toBe(true);
        expect(s.state().port).toBe(18788);
        expect(s.records()).toEqual([18788]);
        await unregisterSupervisorService(project, opts);
      }
    });

    it('its port cannot be read: refused', async () => {
      const s = await deregistered([], null);
      const r = await s.register(18789);
      expect(r.errors.join('\n')).toMatch(process.platform === 'win32' ? /\(pid 101\), and its port cannot be read[\s\S]*To stop it:\n {2}\S/ : /\(pid 101\), and its port cannot be read[\s\S]*To stop it:\n {2}kill 101$/);
      expect(s.state()).toEqual({ port: 18788, pid: 101 });
    });
  });
});

// ---------------------------------------------------------------------------
describe('Windows logon scheduled task', () => {
  const home = 'C:\\Users\\u';
  const binDir = `${home}\\.apra-fleet\\bin`;
  const opts = {
    platform: 'win32' as const, home, binDir, dataDir: `${home}\\.apra-fleet\\data`, now: NOW,
    whoami: () => 'HOST\\u', probeWsh: () => true, env: { SystemRoot: 'C:\\Windows' },
    serveScript: SERVE, schemasDir: 'C:\\fleet 100%\\schemas', toolchain: () => ({ nodePath: 'C:\\Program Files (x86)\\node & co\\node.exe', bdPath: 'C:\\bd 100%\\bd.cmd' }),
    stopRunning: async () => 'not-running' as const,
  };
  const project = "C:\\Users\\u\\My Proj & <x>'s 100%";

  it('writes a wrapper whose command line parses to the path as one argument, and a task XML with no revive trigger', async () => {
    mem.dirs.add(project);
    const r = await registerSupervisorService(project, {}, opts);
    expect(r.status).toBe('created');
    expect(r.name).toBe(`ApraFleetSupervisor-${r.instance}`);
    expect(r.definitionPath).toBe(`${binDir}\\apra-fleet-supervisor-${r.instance}.bat`);
    const bat = fileText(r.definitionPath).split('\r\n');
    const run = bat.find(l => l.startsWith('"'))!;
    const [cmdPart] = run.split(' >> ');
    expect(batchArgv(cmdPart)).toEqual(['C:\\Program Files (x86)\\node & co\\node.exe', SERVE, '--foreground', '--beads-dir', project, '--port', '8787']);
    expect(bat).toContain('set "APRA_FLEET_SE_SCHEMAS_DIR=C:\\fleet 100%%\\schemas"');
    expect(bat).toContain('set "PATH=C:\\bd 100%%;C:\\Program Files (x86)\\node & co;%PATH%"');
    expect(run).toContain('100%%');
    expect(bat).toContain(`cd /d "C:\\Users\\u\\My Proj & <x>'s 100%%"`);

    const create = calls().find(c => c.includes('/Create'))!;
    expect(create.slice(1, 4)).toEqual(['/Create', '/TN', r.name]);
    expect(calls()).toContainEqual(['C:\\Windows\\System32\\schtasks.exe', '/Run', '/TN', r.name]);
    // The XML was written, registered, then deleted; capture it from the write.
    const xmlPath = create[create.indexOf('/XML') + 1];
    expect(mem.files.has(xmlPath)).toBe(false);
  });

  it('task XML: logon trigger only, escaped Description with the port marker', async () => {
    mem.dirs.add(project);
    let xml = '';
    onExec((_cmd, args) => {
      if (args.includes('/Create')) {
        const buf = mem.files.get(args[args.indexOf('/XML') + 1]) as Buffer;
        xml = buf.subarray(2).toString('utf16le');
      }
      return undefined;
    });
    await registerSupervisorService(project, {}, opts);
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).not.toContain('<TimeTrigger>');
    expect(xml).not.toContain('<Repetition>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('My Proj &amp; &lt;x&gt;&apos;s 100%. apra-fleet-supervisor-port=8787</Description>');
    expect(xml).toContain('<Command>C:\\Windows\\System32\\wscript.exe</Command>');
  });

  it('a double quote in the path is refused with the typed error; nothing written or executed', async () => {
    const bad = 'C:\\Users\\u\\a"b';
    mem.dirs.add(bad);
    const err = await registerSupervisorService(bad, {}, opts).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.reason).toBe('unsafe-path');
    expect(err.message).toContain('double quote');
    expect([...mem.files.keys()].filter(f => !f.endsWith('serve.mjs'))).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it('missing schtasks throws the typed error naming it; nothing written', async () => {
    mem.dirs.add(project);
    winExe.missing = true;
    const err = await registerSupervisorService(project, {}, opts).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.reason).toBe('no-service-manager');
    expect(err.message).toContain('schtasks.exe was not found');
    expect([...mem.files.keys()].filter(f => !f.endsWith('serve.mjs'))).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it('a custom data folder is set in the wrapper', async () => {
    mem.dirs.add(project);
    const r = await registerSupervisorService(project, {}, { ...opts, env: { ...opts.env, APRA_FLEET_DATA_DIR: 'D:\\fleet 100%' } });
    expect(fileText(r.definitionPath)).toContain('set "APRA_FLEET_DATA_DIR=D:\\fleet 100%%"');
  });

  it('a changed registration stops the running supervisor on its old port before the task is run again', async () => {
    mem.dirs.add(project);
    await registerSupervisorService(project, {}, opts);
    execMock.mockClear();
    const stopRunning = vi.fn(async () => { expect(calls().some(c => c.includes('/Run'))).toBe(false); return 'not-running' as const; });
    await registerSupervisorService(project, { port: 8799, running: true }, { ...opts, stopRunning });
    expect(stopRunning).toHaveBeenCalledWith({ projectDir: project, port: 8787 });
    expect(calls().some(c => c.includes('/Run'))).toBe(true);
    const failed = await registerSupervisorService(project, { port: 8801 }, { ...opts, stopRunning: async () => 'failed' as const }).catch(e => e);
    expect(failed.message).toContain('port 8799 could not be stopped');
    expect(readSupervisorRegistry(opts.dataDir)[0].port).toBe(8799);
  });

  it('a log that another process holds: refused naming it, nothing written or run; one that is given free is waited for', async () => {
    mem.dirs.add(project);
    const err = await registerSupervisorService(project, {}, { ...opts, logHeld: () => true, logWaitMs: 0 }).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.message).toMatch(/supervisor-service-\w+\.log is held by another process.*Nothing was registered/);
    expect([...mem.files.keys()].filter(f => !f.endsWith('serve.mjs'))).toEqual([]);
    expect(calls().some(c => c.includes('/Create') || c.includes('/Run'))).toBe(false);
    let polls = 0;
    expect((await registerSupervisorService(project, {}, { ...opts, logHeld: () => ++polls < 3 })).status).toBe('created');
  });

  it('the command that stops a service, per OS', () => {
    expect(serviceStopCommand(project, opts)).toMatch(/^schtasks \/End \/TN ApraFleetSupervisor-[0-9a-f]{12}$/);
    expect(serviceStopCommand('/p', { ...opts, platform: 'linux' })).toMatch(/^systemctl --user stop apra-fleet-supervisor-[0-9a-f]{12}\.service$/);
    expect(serviceStopCommand('/p', { ...opts, platform: 'darwin' })).toMatch(/^launchctl bootout gui\/\d+\/com\.apra-fleet\.supervisor\.[0-9a-f]{12}$/);
  });

  it('unregister deletes the task and wrapper of that instance only', async () => {
    const other = 'C:\\Users\\u\\other';
    mem.dirs.add(project);
    mem.dirs.add(other);
    const a = await registerSupervisorService(project, {}, opts);
    const b = await registerSupervisorService(other, { port: 8788 }, opts);
    execMock.mockClear();
    await unregisterSupervisorService(project, opts);
    expect(calls()).toContainEqual(['C:\\Windows\\System32\\schtasks.exe', '/Delete', '/TN', a.name, '/F']);
    expect(calls().some(c => c.includes(b.name))).toBe(false);
    expect(calls().some(c => /taskkill/i.test(c[0]))).toBe(false);
    expect(mem.files.has(a.definitionPath)).toBe(false);
    expect(mem.files.has(b.definitionPath)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('unsafe paths (any OS)', () => {
  it.each([
    ['linux', '/home/u/a\nb'],
    ['linux', '/home/u/a\x07b'],
    ['darwin', '/Users/u/a\nb'],
    ['darwin', '/Users/u/a\x1bb'],
    ['win32', 'C:\\Users\\u\\a\r\nb'],
  ] as const)('%s: %j is refused before anything is written or run', async (platform, dir) => {
    mem.dirs.add(dir);
    const err = await registerSupervisorService(dir, {}, {
      platform, home: '/h', binDir: '/h/bin', dataDir: '/h/data', whoami: () => 'H\\u', probeWsh: () => true, ...posixTools,
    }).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.reason).toBe('unsafe-path');
    expect(err.message).toContain('control character or newline');
    expect([...mem.files.keys()].filter(f => !f.endsWith('serve.mjs'))).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it('a project directory that does not exist is refused', async () => {
    const err = await registerSupervisorService(path.posix.join('/nowhere', 'x'), {}, { platform: 'linux', home: '/h', dataDir: '/h/data' }).catch(e => e);
    expect(err).toBeInstanceOf(SupervisorAutostartError);
    expect(err.reason).toBe('missing-dir');
    expect(calls()).toEqual([]);
  });
});
