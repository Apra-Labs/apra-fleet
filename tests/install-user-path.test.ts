/**
 * The PATH step as `apra-fleet install` and `apra-fleet uninstall` run it: real
 * files in this test file's own temp home, a fake registry, no service, no bd.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const svc = vi.hoisted(() => ({
  register: vi.fn(), start: vi.fn(), stop: vi.fn(), unregister: vi.fn(), isInstalled: vi.fn(async () => false),
  query: vi.fn(async () => ({ installed: false, running: false })),
}));
vi.mock('../src/services/service-manager/index.js', () => ({ getServiceManager: vi.fn(async () => svc) }));
vi.mock('../src/services/supervisor-service-cleanup.js', () => ({
  SUPERVISOR_WINDOWS_TASK_NAME: 'x', cleanupSupervisorService: () => ({ removed: [], kept: [], failed: [] }),
}));
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn((cmd: string) => { if (/(^|[\\/])bd(\.exe)?$/.test(cmd)) return 'bd version 1.3.4 (test)\n'; throw new Error(`not run in this test: ${cmd}`); }),
  execSync: vi.fn(() => { throw new Error('not run in this test'); }),
}));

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
