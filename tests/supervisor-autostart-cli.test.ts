/**
 * CLI wiring of supervisor auto-start: install --supervisor-autostart,
 * uninstall --supervisor-autostart, the full-uninstall unregisterAll and the
 * status listing. The per-project service module is mocked; nothing here
 * touches a real service manager, file or port.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as readline from 'node:readline/promises';
import { runInstall, _setSeaOverride, _setManifestOverride, _setServiceHealthWaitOverride } from '../src/cli/install.js';
import { runUninstall } from '../src/cli/uninstall.js';
import * as install from '../src/cli/install.js';
import {
  parseSupervisorAutostartFlags, installSupervisorAutostart, uninstallSupervisorAutostart, supervisorAutostartStatusLines,
} from '../src/cli/supervisor-autostart.js';

const { svc, registry, mockGetSvcMgr, mockSvcMgr } = vi.hoisted(() => {
  const mockSvcMgr = {
    register: vi.fn().mockResolvedValue(undefined), start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    query: vi.fn().mockResolvedValue({ installed: false, running: false }),
    isInstalled: vi.fn().mockResolvedValue(false), unregister: vi.fn().mockResolvedValue(undefined),
  };
  return {
    mockSvcMgr,
    mockGetSvcMgr: vi.fn().mockResolvedValue(mockSvcMgr),
    svc: {
      register: vi.fn(), unregister: vi.fn(), unregisterAll: vi.fn(), query: vi.fn(),
    },
    registry: { records: [] as any[] },
  };
});

vi.mock('node:os', () => ({ default: { homedir: vi.fn(() => '/mock/home'), platform: vi.fn(() => 'linux') } }));
vi.mock('node:fs');
vi.mock('node:child_process');
vi.mock('node:readline/promises', () => ({ createInterface: vi.fn() }));
vi.mock('../src/services/service-manager/index.js', () => ({ getServiceManager: mockGetSvcMgr }));
vi.mock('../src/services/service-manager/supervisor-service.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/services/service-manager/supervisor-service.js')>();
  return {
    ...orig,
    registerSupervisorService: svc.register,
    unregisterSupervisorService: svc.unregister,
    unregisterAllSupervisorServices: svc.unregisterAll,
    querySupervisorService: svc.query,
  };
});
vi.mock('../src/services/service-manager/supervisor-registry.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/services/service-manager/supervisor-registry.js')>();
  return { ...orig, readSupervisorRegistry: () => registry.records };
});
vi.mock('../src/cli/install.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/cli/install.js')>();
  return { ...orig, isApraFleetRunning: vi.fn().mockReturnValue(false) };
});

const PROJECT = path.resolve('/work/proj');

function makeFsMock(opts: { beads?: boolean } = { beads: true }) {
  vi.mocked(fs.existsSync).mockImplementation((p: any) => {
    const ps = p.toString();
    return ps.includes('version.json') || ps.includes('hooks-config.json');
  });
  vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
    const ps = p.toString();
    if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.0' });
    if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
    if (ps.includes('install-config.json')) return JSON.stringify({ providers: { claude: { skill: 'all' } } });
    if (ps.includes('settings.json')) return JSON.stringify({});
    return '';
  });
  vi.mocked(fs.statSync).mockImplementation(((p: any) => {
    if (opts.beads && p.toString() === path.join(PROJECT, '.beads')) return { isDirectory: () => true } as any;
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }) as any);
  vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
  vi.mocked(fs.chmodSync).mockImplementation(() => {});
  vi.mocked(fs.copyFileSync).mockImplementation(() => {});
  vi.mocked(fs.writeFileSync).mockImplementation(() => {});
  vi.mocked(fs.rmSync).mockImplementation(() => undefined);
}

const okResult = (over: object = {}) => ({
  status: 'created', instance: 'abc123def456', name: 'apra-fleet-supervisor-abc123def456.service',
  port: 8790, projectDir: PROJECT, definitionPath: '/x/unit', ...over,
});

let logs: string[];
let errs: string[];
beforeEach(() => {
  vi.clearAllMocks();
  registry.records = [];
  vi.mocked(os.homedir).mockReturnValue('/mock/home');
  makeFsMock();
  _setManifestOverride({ version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {} });
  logs = []; errs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: any[]) => { logs.push(a.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...a: any[]) => { errs.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: any[]) => { errs.push(a.join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as any);
  process.exitCode = undefined;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'ok' }) }));
  svc.register.mockResolvedValue(okResult());
  svc.unregister.mockResolvedValue({ removed: true, instance: 'abc123def456' });
  svc.unregisterAll.mockResolvedValue({ removed: [] });
});
afterEach(() => {
  _setSeaOverride(null); _setManifestOverride(null); _setServiceHealthWaitOverride(null);
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe('parseSupervisorAutostartFlags', () => {
  const deps = { hasBeadsDir: (d: string) => d === PROJECT, cwd: () => '/work', platform: 'linux' as const };
  it('no flag: disabled', () => {
    expect(parseSupervisorAutostartFlags(['--skill', 'none'], 'install', true, deps)).toEqual({ flags: { enabled: false } });
  });
  it('resolves a relative dir to an absolute one and takes the port', () => {
    expect(parseSupervisorAutostartFlags(['--supervisor-autostart', '--beads-dir', 'proj', '--supervisor-port', '8790'], 'install', true, deps))
      .toEqual({ flags: { enabled: true, beadsDir: PROJECT, port: 8790 } });
  });
  it('accepts the project .beads dir and the = forms', () => {
    const r = parseSupervisorAutostartFlags(['--supervisor-autostart', '--beads-dir=/work/proj/.beads', '--supervisor-port=9000'], 'install', true, deps);
    expect(r).toEqual({ flags: { enabled: true, beadsDir: PROJECT, port: 9000 } });
  });
  it.each([
    [['--supervisor-autostart'], /needs --beads-dir/],
    [['--supervisor-autostart', '--beads-dir'], /needs --beads-dir/],
    [['--supervisor-port', '9000'], /only valid with --supervisor-autostart/],
    [['--beads-dir', '/work/proj'], /only valid with --supervisor-autostart/],
    [['--supervisor-autostart', '--beads-dir', '/work/proj', '--supervisor-port', 'x'], /TCP port/],
    [['--supervisor-autostart', '--beads-dir', '/work/proj', '--supervisor-port', '70000'], /TCP port/],
    [['--supervisor-autostart', '--beads-dir', '/work/nobeads'], /no \.beads directory/],
  ])('refuses %j', (args, re) => {
    const r = parseSupervisorAutostartFlags(args, 'install', true, deps);
    expect('error' in r && r.error).toMatch(re);
  });
  it('uninstall does not need .beads and refuses a port', () => {
    expect(parseSupervisorAutostartFlags(['--supervisor-autostart', '--beads-dir', '/gone'], 'uninstall', false, deps))
      .toEqual({ flags: { enabled: true, beadsDir: path.resolve('/gone'), port: undefined } });
    const r = parseSupervisorAutostartFlags(['--supervisor-autostart', '--beads-dir', '/gone', '--supervisor-port', '9'], 'uninstall', false, deps);
    expect('error' in r).toBe(true);
  });
});

describe('install --supervisor-autostart', () => {
  const base = ['--transport', 'http', '--skill', 'none'];

  it('registers once and prints the Supervisor line naming dir, instance and port', async () => {
    await runInstall([...base, '--supervisor-autostart', '--beads-dir', PROJECT, '--supervisor-port', '8790']);
    expect(svc.register).toHaveBeenCalledTimes(1);
    expect(svc.register).toHaveBeenCalledWith(PROJECT, { port: 8790 });
    const out = logs.join('\n');
    expect(out).toMatch(/Supervisor:\s+.*proj.*instance abc123def456.*port 8790/);
    // (a mocked child_process makes bd report a version mismatch, which sets exitCode 1 on its own)
    expect(errs.join('\n')).not.toMatch(/supervisor auto-start was not registered|NOT answering/);
  });

  it('a plain install makes no supervisor service call', async () => {
    await runInstall(base);
    expect(svc.register).not.toHaveBeenCalled();
    expect(svc.unregister).not.toHaveBeenCalled();
    expect(svc.unregisterAll).not.toHaveBeenCalled();
    expect(logs.join('\n')).not.toMatch(/Supervisor:/);
  });

  it.each([
    ['a dir without .beads', ['--supervisor-autostart', '--beads-dir', '/work/nobeads'], /no \.beads directory/],
    ['no dir argument', ['--supervisor-autostart'], /needs --beads-dir/],
    ['--supervisor-port alone', ['--supervisor-port', '8790'], /only valid with --supervisor-autostart/],
    ['--member', ['--member', '--supervisor-autostart', '--beads-dir', PROJECT], /not valid with --member/],
    ['--workflows none', ['--workflows', 'none', '--supervisor-autostart', '--beads-dir', PROJECT], /--workflows none/],
  ])('%s exits non-zero and writes nothing', async (_n, extra, re) => {
    await expect(runInstall([...base, ...extra])).rejects.toThrow('exit 1');
    expect(errs.join('\n')).toMatch(re);
    expect(svc.register).not.toHaveBeenCalled();
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
  });

  it('a register error exits non-zero with its message', async () => {
    svc.register.mockRejectedValue(new Error('E-SUPERVISOR-AUTOSTART: the systemd user manager is not reachable'));
    await runInstall([...base, '--supervisor-autostart', '--beads-dir', PROJECT]);
    expect(process.exitCode).toBe(1);
    expect(errs.join('\n')).toContain('the systemd user manager is not reachable');
    expect(logs.join('\n')).toMatch(/Supervisor:\s+NOT registered/);
  });
});

describe('installSupervisorAutostart (health and macOS no-GUI case)', () => {
  const flags = { enabled: true, beadsDir: PROJECT, port: 8790 };
  const clock = () => { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; } }; };

  it('waits for /api/health within the bound, then reports ok', async () => {
    const c = clock(); let calls = 0;
    const r = await installSupervisorAutostart(flags, { register: async () => okResult() as any, healthOk: async () => ++calls >= 3, ...c, healthWaitMs: 10_000, pollMs: 500 });
    expect(r.ok).toBe(true);
    expect(calls).toBe(3);
  });

  it('never answering within the bound fails loudly', async () => {
    const c = clock();
    const r = await installSupervisorAutostart(flags, { register: async () => okResult() as any, healthOk: async () => false, ...c, healthWaitMs: 2_000, pollMs: 500 });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/did not answer GET http:\/\/127\.0\.0\.1:8790\/api\/health/);
  });

  it('awaits-login: says it loads at next login, starts it now and succeeds when it answers', async () => {
    const startDirect = vi.fn().mockResolvedValue(undefined);
    const r = await installSupervisorAutostart(flags, { register: async () => okResult({ status: 'awaits-login' }) as any, healthOk: async () => true, startDirect });
    expect(startDirect).toHaveBeenCalledWith(PROJECT, 8790);
    expect(r.ok).toBe(true);
    expect(r.notes.join('\n')).toMatch(/next login/);
    expect(r.notes.join('\n')).toMatch(/apra-fleet supervisor --beads-dir/);
  });

  it('awaits-login: non-zero only when the immediate start also fails', async () => {
    const r = await installSupervisorAutostart(flags, { register: async () => okResult({ status: 'awaits-login' }) as any, startDirect: async () => { throw new Error('spawn ENOENT'); } });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toContain('spawn ENOENT');
  });
});

describe('uninstall --supervisor-autostart', () => {
  beforeEach(() => {
    (readline.createInterface as any).mockReturnValue({ question: vi.fn().mockResolvedValue('y'), close: vi.fn() });
  });

  it('removes only the named registration, leaves the server alone and says how to stop the supervisor', async () => {
    svc.query.mockResolvedValue({ record: { beadsDir: PROJECT, instance: 'abc123def456', port: 8790, createdAt: 'x' } });
    await runUninstall(['--supervisor-autostart', '--beads-dir', PROJECT]);
    expect(svc.unregister).toHaveBeenCalledTimes(1);
    expect(svc.unregister).toHaveBeenCalledWith(PROJECT);
    expect(svc.unregisterAll).not.toHaveBeenCalled();
    expect(mockSvcMgr.unregister).not.toHaveBeenCalled();
    expect(mockSvcMgr.stop).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/POST http:\/\/127\.0\.0\.1:8790\/api\/shutdown/);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('a dir with no registration exits 0 and says so', async () => {
    svc.query.mockResolvedValue({});
    svc.unregister.mockResolvedValue({ removed: false, instance: 'zzz' });
    await runUninstall(['--supervisor-autostart', '--beads-dir', PROJECT]);
    expect(logs.join('\n')).toMatch(/No supervisor auto-start registration is recorded/);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('dry-run removes nothing', async () => {
    svc.query.mockResolvedValue({});
    await runUninstall(['--supervisor-autostart', '--beads-dir', PROJECT, '--dry-run']);
    expect(svc.unregister).not.toHaveBeenCalled();
  });

  it('a removal failure exits non-zero', async () => {
    svc.query.mockResolvedValue({});
    svc.unregister.mockRejectedValue(new Error('schtasks /Delete failed'));
    await runUninstall(['--supervisor-autostart', '--beads-dir', PROJECT]);
    expect(process.exitCode).toBe(1);
    expect(errs.join('\n')).toContain('schtasks /Delete failed');
  });

  it.each([
    [['--supervisor-autostart'], /needs --beads-dir/],
    [['--beads-dir', PROJECT], /only valid with --supervisor-autostart/],
    [['--supervisor-autostart', '--beads-dir', PROJECT, '--llm', 'claude'], /cannot be combined/],
  ])('refuses %j and removes nothing', async (args, re) => {
    await runUninstall(args);
    expect(process.exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(re);
    expect(svc.unregister).not.toHaveBeenCalled();
  });

  it('a full uninstall calls unregisterAll; a partial one does not', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ providers: { claude: { skill: 'all' } } }));
    svc.unregisterAll.mockResolvedValue({ removed: ['abc123def456'] });
    await runUninstall(['--yes']);
    expect(svc.unregisterAll).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).toMatch(/Removed 1 supervisor auto-start registration/);
    svc.unregisterAll.mockClear();
    await runUninstall(['--yes', '--skill', 'fleet']);
    expect(svc.unregisterAll).not.toHaveBeenCalled();
  });
});

describe('status', () => {
  it('lists every recorded registration with its health result', async () => {
    registry.records = [
      { beadsDir: '/p/one', instance: 'aaaaaaaaaaaa', port: 8790, createdAt: 'x' },
      { beadsDir: '/p/two', instance: 'bbbbbbbbbbbb', port: 8791, createdAt: 'x' },
    ];
    const lines = await supervisorAutostartStatusLines({ records: () => registry.records, healthOk: async (p) => p === 8790 });
    const text = lines.join('\n');
    expect(text).toMatch(/\/p\/one\s+instance aaaaaaaaaaaa\s+port 8790\s+health: ok/);
    expect(text).toMatch(/\/p\/two\s+instance bbbbbbbbbbbb\s+port 8791\s+health: not answering/);
  });

  it('prints nothing when no registration is recorded', async () => {
    expect(await supervisorAutostartStatusLines({ records: () => [], healthOk: async () => true })).toEqual([]);
  });
});

describe('uninstallSupervisorAutostart', () => {
  it('names the default port when no record is known', async () => {
    const r = await uninstallSupervisorAutostart({ enabled: true, beadsDir: PROJECT }, {}, {
      findRecord: async () => undefined, unregister: async () => ({ removed: true, instance: 'q' }),
    });
    expect(r.out.join('\n')).toContain('8787');
  });
});
