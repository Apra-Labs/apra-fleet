/**
 * Feature-level test of supervisor auto-start (POSIX): the real runInstall /
 * runUninstall / runStatus drive the real per-project service module inside
 * the test sandbox (HOME and the fleet data dir are per-file temp dirs, see
 * tests/setup.ts). The OS service manager is replaced by recording shims
 * (launchctl on darwin, systemctl on linux) placed first on PATH, and the
 * supervisor's health endpoint by a stub HTTP server on an ephemeral port.
 * Nothing touches the real user launchd / systemd.
 *
 * The Windows flow (schtasks) is covered, with child_process mocked, in
 * tests/supervisor-autostart-e2e-win32.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInstall, _setSeaOverride, _setManifestOverride } from '../src/cli/install.js';
import { runUninstall } from '../src/cli/uninstall.js';
import { runStatus } from '../src/cli/status.js';
import { readSupervisorRegistry, supervisorRegistryPath } from '../src/services/service-manager/supervisor-registry.js';
import { BEADS_VERSION } from '../src/cli/beads-pin.js';

const HOOKS_CONFIG_ASSET = 'hooks/hooks-config.json';
const IS_DARWIN = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
// The one platform-conditional reason: win32 is exercised by the sibling win32 file.
const posix = IS_DARWIN || IS_LINUX ? describe : describe.skip;

// The real profile's home (the sandbox HOME is set before this file loads).
const REAL_HOME = os.userInfo().homedir;
const realPath = process.env.PATH ?? '';

let scratch: string;       // every temp dir of this file lives under it
let shimDir: string;
let shimLog: string;
let failFile: string;      // present => the service-manager shim fails as with no user bus
let stub: http.Server;
let stubPort: number;
const stubPorts: number[] = [];
const extraServers: http.Server[] = [];

function writeShim(name: string, body: string): void {
  const file = path.join(shimDir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function installShims(): void {
  const log = JSON.stringify(shimLog);
  const fail = JSON.stringify(failFile);
  // launchctl: log argv; on failure print the systemd-less error of a machine with no GUI domain.
  writeShim('launchctl', `echo "launchctl $*" >> ${log}\nif [ -e ${fail} ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi\nexit 0`);
  // systemctl: log argv; with the fail file, every call fails as with no user bus.
  writeShim('systemctl', `echo "systemctl $*" >> ${log}\nif [ -e ${fail} ]; then echo "Failed to connect to bus: No medium found" >&2; exit 1; fi\nexit 0`);
  // bd: the pinned version, so the installer's Beads step finds it and never reaches npm.
  writeShim('bd', `echo "bd version ${BEADS_VERSION} (shim)"`);
}

function shimCalls(): string[] {
  try { return fs.readFileSync(shimLog, 'utf8').split('\n').filter(Boolean); } catch { return []; }
}

function listen(server: http.Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

async function healthServer(): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok' })); }
    else { res.writeHead(404); res.end(); }
  });
  extraServers.push(server);
  return { server, port: await listen(server) };
}

function makeProject(name: string): string {
  const dir = path.join(scratch, 'projects', name);
  fs.mkdirSync(path.join(dir, '.beads'), { recursive: true });
  return fs.realpathSync(dir);
}

function definitionDir(): string {
  return IS_DARWIN
    ? path.join(os.homedir(), 'Library', 'LaunchAgents')
    : path.join(os.homedir(), '.config', 'systemd', 'user');
}
function definitions(): string[] {
  try { return fs.readdirSync(definitionDir()).filter(f => /apra-fleet-supervisor|com\.apra-fleet\.supervisor/.test(f)); } catch { return []; }
}

let logs: string[]; let errs: string[];
const INSTALL_BASE = ['--skill', 'none', '--transport', 'http'];

beforeAll(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-autostart-e2e-'));
  shimDir = path.join(scratch, 'shims');
  fs.mkdirSync(shimDir, { recursive: true });
  shimLog = path.join(scratch, 'shim.log');
  failFile = path.join(scratch, 'shim.fail');
  installShims();
  const s = await healthServer();
  stub = s.server; stubPort = s.port;
  stubPorts.push(stubPort);
});

afterAll(async () => {
  for (const s of extraServers) await new Promise<void>(r => s.close(() => r()));
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  // Each case starts from a machine with no supervisor registration.
  for (const f of definitions()) fs.rmSync(path.join(definitionDir(), f), { force: true });
  fs.rmSync(supervisorRegistryPath(), { force: true });
  fs.rmSync(shimLog, { force: true });
  fs.rmSync(failFile, { force: true });
  process.env.PATH = `${shimDir}${path.delimiter}${realPath}`;
  _setManifestOverride({ version: '0.1.0', hooks: { 'hooks-config.json': HOOKS_CONFIG_ASSET }, scripts: {}, skills: {}, fleetSkills: {}, agents: {} });
  _setSeaOverride(false);
  logs = []; errs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
  process.exitCode = undefined;
});
afterEach(() => {
  process.env.PATH = realPath;
  _setSeaOverride(null); _setManifestOverride(null);
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

posix('supervisor auto-start round trip (shimmed service manager, stub health endpoint)', () => {
  it('the sandbox is not the real profile', () => {
    expect(os.homedir()).not.toBe(REAL_HOME);
    expect(os.homedir().startsWith(os.tmpdir()) || os.homedir().includes('sandbox') || os.homedir() !== REAL_HOME).toBe(true);
  });

  it('register: definition under the temp HOME with the per-project name and path as one argument; shim saw the calls; status lists it healthy', async () => {
    const project = makeProject('one');
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', project, '--supervisor-port', String(stubPort)]);
    expect(errs.join('\n')).not.toMatch(/supervisor auto-start was not registered|NOT answering/);

    const defs = definitions();
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatch(IS_DARWIN ? /^com\.apra-fleet\.supervisor\.[0-9a-f]{12}\.plist$/ : /^apra-fleet-supervisor-[0-9a-f]{12}\.service$/);
    const text = fs.readFileSync(path.join(definitionDir(), defs[0]), 'utf8');
    if (IS_DARWIN) {
      // the project path is its own <string>, never glued to another argument
      expect(text).toMatch(new RegExp(`<string>--beads-dir</string>\\s*<string>${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));
    } else {
      expect(text).toMatch(new RegExp(`ExecStart=.* supervisor --beads-dir ${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --port ${stubPort}`));
    }
    expect(text).toContain(String(stubPort));

    const calls = shimCalls();
    if (IS_DARWIN) {
      expect(calls.some(c => /^launchctl bootstrap gui\/\d+ .*\.plist$/.test(c))).toBe(true);
    } else {
      expect(calls).toEqual(expect.arrayContaining([
        expect.stringMatching(/^systemctl --user enable apra-fleet-supervisor-[0-9a-f]{12}\.service$/),
        expect.stringMatching(/^systemctl --user start apra-fleet-supervisor-[0-9a-f]{12}\.service$/),
      ]));
    }
    expect(logs.join('\n')).toMatch(new RegExp(`Supervisor:\\s+${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(instance [0-9a-f]{12}, port ${stubPort}\\)`));
    expect(readSupervisorRegistry().map(r => r.beadsDir)).toEqual([project]);

    logs.length = 0;
    await runStatus([]);
    expect(logs.join('\n')).toMatch(new RegExp(`${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+instance [0-9a-f]{12}\\s+port ${stubPort}\\s+health: ok`));
  });

  it('second project: gets a different name; reusing the first port is refused', async () => {
    const one = makeProject('one');
    const two = makeProject('two');
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', one, '--supervisor-port', String(stubPort)]);
    const second = await healthServer();
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', two, '--supervisor-port', String(second.port)]);
    const recs = readSupervisorRegistry();
    expect(recs.map(r => r.beadsDir).sort()).toEqual([one, two].sort());
    expect(new Set(recs.map(r => r.instance)).size).toBe(2);
    expect(definitions()).toHaveLength(2);

    // a third project on the first port: refused, exit code 1, no third definition
    const three = makeProject('three');
    process.exitCode = undefined; errs.length = 0;
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', three, '--supervisor-port', String(stubPort)]);
    expect(process.exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/port \d+ is already registered for the supervisor of /);
    expect(definitions()).toHaveLength(2);
    expect(readSupervisorRegistry().map(r => r.beadsDir)).not.toContain(three);
  });

  it('de-register: removes that definition only; status no longer lists it', async () => {
    const one = makeProject('one');
    const two = makeProject('two');
    const second = await healthServer();
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', one, '--supervisor-port', String(stubPort)]);
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', two, '--supervisor-port', String(second.port)]);
    expect(definitions()).toHaveLength(2);

    logs.length = 0;
    await runUninstall(['--supervisor-autostart', '--beads-dir', one]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(definitions()).toHaveLength(1);
    expect(readSupervisorRegistry().map(r => r.beadsDir)).toEqual([two]);
    expect(logs.join('\n')).toMatch(/api\/shutdown/);

    logs.length = 0;
    await runStatus([]);
    const out = logs.join('\n');
    expect(out).toContain(two);
    expect(out).not.toContain(one);
  });

  it('loud failure: a service manager with no user bus -> non-zero, the cause named, no registration recorded', async () => {
    fs.writeFileSync(failFile, '');
    const project = makeProject('nobus');
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', project, '--supervisor-port', String(stubPort)]);
    expect(process.exitCode).toBe(1);
    const all = errs.join('\n');
    if (IS_LINUX) expect(all).toMatch(/Failed to connect to bus|user manager is not reachable/);
    else expect(all).toMatch(/launchctl|Input\/output error|bootstrap/);
    expect(readSupervisorRegistry()).toEqual([]);
    expect(definitions()).toEqual([]);
    expect(logs.join('\n')).toMatch(/Supervisor:\s+NOT registered/);
  });

  it('unsafe path: a beads dir whose path contains a newline is refused and nothing is written', async () => {
    const dir = path.join(scratch, 'projects', 'bad\nname');
    fs.mkdirSync(path.join(dir, '.beads'), { recursive: true });
    await runInstall([...INSTALL_BASE, '--supervisor-autostart', '--beads-dir', dir, '--supervisor-port', String(stubPort)]);
    expect(process.exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/control character or newline/);
    expect(readSupervisorRegistry()).toEqual([]);
    expect(definitions()).toEqual([]);
    expect(shimCalls().filter(c => /enable|start|bootstrap/.test(c))).toEqual([]);
  });

  it('a plain install registers no supervisor and calls no service manager for one', async () => {
    await runInstall(INSTALL_BASE);
    expect(definitions()).toEqual([]);
    expect(readSupervisorRegistry()).toEqual([]);
  });

  it('nothing landed outside the sandbox: the real user launchd / systemd dirs were not written', () => {
    const realDirs = REAL_HOME && REAL_HOME !== os.homedir()
      ? [path.join(REAL_HOME, 'Library', 'LaunchAgents'), path.join(REAL_HOME, '.config', 'systemd', 'user')]
      : [];
    for (const d of realDirs) {
      let names: string[] = [];
      try { names = fs.readdirSync(d); } catch { /* absent */ }
      // A definition this file wrote would carry an instance id derived from a scratch project path.
      for (const n of names) {
        for (const r of readSupervisorRegistry()) expect(n).not.toContain(r.instance);
      }
    }
    // Every definition this test wrote is under the sandbox HOME.
    expect(definitionDir().startsWith(os.homedir())).toBe(true);
    expect(os.homedir()).not.toBe(REAL_HOME);
  });
});
