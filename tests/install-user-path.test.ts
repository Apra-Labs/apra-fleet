/**
 * The PATH step as `apra-fleet install` and `apra-fleet uninstall` run it: real
 * files in this test file's own temp home, a fake registry, no service, no bd.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const server = vi.hoisted(() => ({ running: false }));
const svc = vi.hoisted(() => ({
  register: vi.fn(), start: vi.fn(), stop: vi.fn(), unregister: vi.fn(), isInstalled: vi.fn(async () => false),
  query: vi.fn(async () => ({ installed: false, running: false })),
}));
vi.mock('../src/services/service-manager/index.js', () => ({ getServiceManager: vi.fn(async () => svc) }));
vi.mock('../src/services/supervisor-service-cleanup.js', () => ({
  SUPERVISOR_WINDOWS_TASK_NAME: 'x', stopOwnedSupervisors: async () => {}, cleanupSupervisorService: () => ({ removed: [], kept: [], failed: [] }),
}));
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn((cmd: string) => { if (/(^|[\\/])bd(\.exe)?$/.test(cmd)) return 'bd version 1.3.4 (test)\n'; throw new Error(`not run in this test: ${cmd}`); }),
  // The process list, and nothing else: it holds a server while one is said to run.
  execSync: vi.fn((cmd: string) => {
    if (server.running && /^tasklist/.test(cmd)) return '"apra-fleet.exe","4242","x"';
    if (server.running && /^pgrep/.test(cmd)) return '4242';
    throw new Error('not run in this test');
  }),
}));
vi.mock('../src/cli/install-guard.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/cli/install-guard.js')>();
  return {
    ...real,
    classifyRunningServer: (dir: string) => (server.running ? { relevant: true, reason: 'data-dir', detail: 'pid 4242' } : real.classifyRunningServer(dir)),
  };
});

import { runInstall, _setManifestOverride, _setSeaOverride } from '../src/cli/install.js';
import { runUninstall } from '../src/cli/uninstall.js';
import { BIN_DIR, FLEET_BASE, HOOKS_DIR, INSTALL_CONFIG_PATH } from '../src/cli/config.js';
import { SERVICE_NOTICE_PATH } from '../src/services/service-notice.js';
import { _setUserPathDeps, type UserPathDeps } from '../src/cli/user-path.js';

const HOME = path.dirname(FLEET_BASE);
let reg: { value: string | null; fail: boolean };
let out: string[];
let dataDir: string | undefined;

const install = (...flags: string[]) => runInstall(['install', '--force', '--llm', 'claude', '--skill', 'none', '--workflows', 'none', ...flags]);
const entries = () => (reg.value ?? '').split(';');

beforeEach(() => {
  // The default instance: this file's data folder is <home>/.apra-fleet/data only without the override.
  dataDir = process.env.APRA_FLEET_DATA_DIR;
  delete process.env.APRA_FLEET_DATA_DIR;
  fs.rmSync(FLEET_BASE, { recursive: true, force: true });
  fs.rmSync(SERVICE_NOTICE_PATH, { force: true });
  reg = { value: 'C:\\Tools', fail: false };
  const deps: UserPathDeps = {
    platform: 'win32', env: {}, home: HOME, accountHome: () => HOME, accountShell: () => null, binDir: BIN_DIR, fs,
    registry: {
      read: () => { if (reg.fail) throw new Error('access denied'); return { value: reg.value, kind: 'String', machinePath: '' }; },
      write: ({ next }) => { reg.value = next; },
    },
  };
  _setUserPathDeps(deps);
  _setSeaOverride(true);
  // No packaged assets in a test: the one file install reads back is put in place.
  fs.mkdirSync(HOOKS_DIR, { recursive: true });
  fs.writeFileSync(path.join(HOOKS_DIR, 'hooks-config.json'), '{"hooks":{"PostToolUse":[]}}');
  _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {}, agents: {} } as any);
  // The installer copies its own executable, which is a whole node here.
  vi.spyOn(fs, 'copyFileSync').mockImplementation((_from, to) => fs.writeFileSync(to, 'binary'));
  out = [];
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as never);
  process.exitCode = undefined;
});

afterEach(() => {
  server.running = false;
  _setUserPathDeps(null);
  _setSeaOverride(null);
  _setManifestOverride(null);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (dataDir !== undefined) process.env.APRA_FLEET_DATA_DIR = dataDir;
});

describe('install and uninstall change PATH', () => {
  it('a full install adds the entry, ends with how to run it, and keeps the news for the next service command', async () => {
    await install();
    expect(entries()).toEqual(['C:\\Tools', BIN_DIR]);
    expect(out[out.length - 1]).toContain('Open a new terminal, then run: apra-fleet status');
    expect(JSON.parse(fs.readFileSync(SERVICE_NOTICE_PATH, 'utf8')).text).toContain('Open a new terminal');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('a registry that fails changes neither the exit code nor the rest of the install', async () => {
    reg.fail = true;
    await install();
    expect(process.exitCode ?? 0).toBe(0);
    expect(out.join('\n')).toContain('could not be put on PATH (access denied). Use the full path: ');
    expect(out.join('\n')).toContain('installed successfully');
    expect(out[out.length - 1]).toContain('To check it, run:');
  });

  it('a slow PowerShell gets the time it needs: 90 s to read, and 30 s are left to look again after a write', async () => {
    const limits: number[] = [];
    const deps: UserPathDeps = {
      platform: 'win32', env: {}, home: HOME, accountHome: () => HOME, accountShell: () => null, binDir: BIN_DIR, fs,
      registry: {
        read: (ms) => { limits.push(ms); return { value: reg.value, kind: 'String', machinePath: '' }; },
        // Changed, but the answer never came: only the second look can tell.
        write: ({ next }, ms) => { limits.push(ms); reg.value = next; throw new Error('PowerShell did not answer in time'); },
      },
    };
    _setUserPathDeps(deps);
    await install();
    expect(entries()).toEqual(['C:\\Tools', BIN_DIR]);
    expect(out[out.length - 1]).toContain('Open a new terminal, then run: apra-fleet status');
    expect(limits[0]).toBe(90_000);
    expect(limits[1]).toBeGreaterThan(80_000);
    expect(limits[2]).toBe(30_000);
  });

  it('a service that cannot start leaves PATH done', async () => {
    svc.register.mockRejectedValueOnce(new Error('no service manager'));
    await install();
    expect(entries()).toContain(BIN_DIR);
  });

  it('--no-path survives the installer an update runs, which knows neither flag', async () => {
    await install();
    await install('--no-path');
    expect(entries()).toEqual(['C:\\Tools']);
    await install();
    expect(entries()).toEqual(['C:\\Tools']);
    await install('--path');
    expect(entries()).toContain(BIN_DIR);
  });

  it('--path with --no-path is refused before anything is written', async () => {
    await expect(install('--path', '--no-path')).rejects.toThrow('exit 1');
    expect(fs.existsSync(BIN_DIR)).toBe(false);
    expect(entries()).toEqual(['C:\\Tools']);
  });

  it('a member install, and an install with its own data folder, leave PATH alone', async () => {
    await install('--member');
    expect(entries()).toEqual(['C:\\Tools']);
    fs.rmSync(path.join(FLEET_BASE, 'data'), { recursive: true, force: true });
    process.env.APRA_FLEET_DATA_DIR = path.join(HOME, 'other-data');
    await install();
    expect(entries()).toEqual(['C:\\Tools']);
  });

  it('a full uninstall takes the entry off; a dry run and a partial one do not', async () => {
    await install();
    await runUninstall(['--dry-run', '--yes', '--force']);
    expect(out.join('\n')).toContain(`Removing ${BIN_DIR} from your user Path`);
    await runUninstall(['--yes', '--force', '--skill', 'fleet']);
    expect(entries()).toContain(BIN_DIR);
    // The only provider goes, the record stays for the full uninstall.
    await runUninstall(['--yes', '--force', '--llm', 'claude']);
    expect(entries()).toContain(BIN_DIR);
    await runUninstall(['--yes', '--force'], { platform: 'linux' });
    expect(entries()).toEqual(['C:\\Tools']);
    expect(fs.existsSync(INSTALL_CONFIG_PATH)).toBe(false);
  });

  it('a full uninstall also cleans up when a data folder override is set, since it removes the same bin folder', async () => {
    await install();
    process.env.APRA_FLEET_DATA_DIR = path.join(HOME, 'other-data');
    await runUninstall(['--yes', '--force'], { platform: 'linux' });
    expect(entries()).toEqual(['C:\\Tools']);
  });
});

describe('install --path / --no-path alone', () => {
  it('the last line says for which kind of shell the bare name does not work yet', async () => {
    await install('--no-path');
    const home = fs.mkdtempSync(path.join(HOME, 'h-'));
    const posix = home.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
    _setUserPathDeps({
      platform: 'linux', env: { SHELL: '/bin/bash', PATH: '/usr/bin' }, home: posix, accountHome: () => posix, accountShell: () => null, binDir: `${posix}/bin`,
      registry: { read: () => { throw new Error('no registry'); }, write: () => { throw new Error('no registry'); } },
      fs: { ...fs, symlinkSync: (() => {}) as any },
    });
    await runInstall(['--path']);
    expect(out[out.length - 1]).toContain('Open a new terminal (a login shell, for example over SSH, does not find it yet), then run: apra-fleet status');
  });

  /** Every file of the home with its content and time, without install-config.json. */
  const snapshot = () => Object.fromEntries((fs.readdirSync(HOME, { recursive: true, withFileTypes: true }))
    .filter(e => e.isFile())
    .map(e => path.join(e.parentPath, e.name))
    .filter(f => f !== INSTALL_CONFIG_PATH)
    .map(f => [f, `${fs.statSync(f, { bigint: true }).mtimeNs} ${fs.readFileSync(f, 'latin1')}`]));
  const providers = () => JSON.parse(fs.readFileSync(INSTALL_CONFIG_PATH, 'utf8')).providers;

  it.each([
    ['a Claude install with skills', ['--llm', 'claude', '--skill', 'fleet', '--workflows', 'none']],
    ['Codex only', ['--llm', 'codex', '--skill', 'none', '--workflows', 'none']],
    ['core only', ['--llm', 'claude', '--skill', 'none', '--workflows', 'none']],
  ])('%s, server running: only PATH changes, off and on again', async (_name, options) => {
    await runInstall(['--force', ...options]);
    const files = snapshot();
    const before = providers();
    vi.clearAllMocks();
    server.running = true;

    await runInstall(['--no-path']);
    expect(process.exitCode).toBe(0);
    expect(entries()).toEqual(['C:\\Tools']);
    expect(out.join('\n')).toContain('PATH is left alone from now on');
    expect(out.join('\n')).toContain('nothing was installed or upgraded');
    await runInstall(['install', '--path']);
    expect(process.exitCode).toBe(0);
    expect(entries()).toEqual(['C:\\Tools', BIN_DIR]);
    expect(out[out.length - 1]).toContain('Open a new terminal');

    expect(snapshot()).toEqual(files);
    expect(providers()).toEqual(before);
    for (const call of Object.values(svc)) expect(call).not.toHaveBeenCalled();
  });

  it('with another option it is part of a full install, which a running server refuses', async () => {
    await install();
    server.running = true;
    await expect(runInstall(['--no-path', '--skill', 'none', '--workflows', 'none'])).rejects.toThrow('exit 1');
    expect(entries()).toContain(BIN_DIR);
  });

  it.each(['--path', '--no-path'])('%s without an install: says so, exits 1 and writes nothing', async flag => {
    const files = snapshot();
    await runInstall([flag]);
    expect(process.exitCode).toBe(1);
    expect(out.join('\n')).toContain('there is no standalone install of apra-fleet');
    expect(entries()).toEqual(['C:\\Tools']);
    expect(snapshot()).toEqual(files);
    expect(fs.existsSync(INSTALL_CONFIG_PATH)).toBe(false);
  });

  it.each(['--path', '--no-path'])('%s that cannot be done exits 1', async flag => {
    await install();
    reg.fail = true;
    await runInstall([flag]);
    expect(process.exitCode).toBe(1);
    expect(out.join('\n')).toContain('access denied');
  });
});
