/**
 * CLI wiring of supervisor auto-start: install --supervisor-autostart,
 * uninstall --supervisor-autostart, and the status listing. The per-project service module is mocked; nothing here
 * touches a real service manager, file or port.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as readline from 'node:readline/promises';
import { runInstall, _setSeaOverride, _setManifestOverride, _setServiceHealthWaitOverride } from '../src/cli/install.js';
import { runUninstall } from '../src/cli/uninstall.js';
import { serverVersion } from '../src/version.js';
import {
  parseSupervisorAutostartFlags, supervisorPortChangeRefusal, installSupervisorAutostart, uninstallSupervisorAutostart, supervisorAutostartStatusLines,
  isRegistrationOnly, runRegistrationOnly, restartRegisteredSupervisors, supervisorStartWaitMs,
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
      register: vi.fn(), unregister: vi.fn(), query: vi.fn(),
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
    querySupervisorService: svc.query,
  };
});
// The default port may really be in use on the machine that runs the tests.
vi.mock('../src/services/service-manager/supervisor-identity.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/services/service-manager/supervisor-identity.js')>(), portIsOpen: async () => false,
}));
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
  port: 8790, projectDir: PROJECT, definitionPath: '/x/unit', logPath: '/x/log', argv: ['/n', '/s'], servicePath: '/b', ...over,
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
  // Port free, then the registered service answers on it once it was registered.
  const up = () => svc.register.mock.calls.length > 0;
  vi.mocked(fetch).mockImplementation((async () => { if (!up()) throw new Error('ECONNREFUSED'); return { ok: true, json: async () => ({ status: 'ok', pid: 77 }) }; }) as any);
  svc.query.mockImplementation(async () => (up() ? { pid: 77 } : {}));
  svc.unregister.mockResolvedValue({ removed: true, instance: 'abc123def456' });
});
afterEach(() => {
  _setSeaOverride(null); _setManifestOverride(null); _setServiceHealthWaitOverride(null);
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe('parseSupervisorAutostartFlags', () => {
  const deps = { hasBeadsDir: (d: string) => d === PROJECT, cwd: () => path.resolve('/work'), platform: process.platform };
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

const flags = { enabled: true, beadsDir: PROJECT, port: 8790 };
/** A machine where registering makes the service (pid 77) answer, `delay` polls later. */
function machine(over: Record<string, unknown> = {}, delay = 0) {
  let t = 0, registered = false, polls = 0;
  const register = vi.fn(async (_d: string, _p: object) => { registered = true; return okResult() as any; });
  const deps = {
    register, records: () => registry.records, findRecord: async (d: string) => registry.records.find((r: any) => r.beadsDir === d),
    health: async () => (registered && polls++ >= delay ? { pid: 77 } : null), portOpen: async () => false,
    servicePid: async () => (registered ? 77 : undefined), commandLine: () => null,
    startDirect: vi.fn(async () => {}), now: () => t, sleep: async (ms: number) => { t += ms; }, healthWaitMs: 10_000, pollMs: 500, ...over,
  };
  return { deps, register, elapsed: () => t };
}
const rec = (dir: string, port: number, id: string) => ({ beadsDir: dir, instance: id, port, createdAt: 'x' });

describe('installSupervisorAutostart', () => {
  it('waits for the registered supervisor within the bound, then reports ok', async () => {
    const m = machine({}, 2);
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(r.ok).toBe(true);
    expect(m.elapsed()).toBe(1000);
  });

  it('never answering within the bound fails loudly and names the log', async () => {
    const r = await installSupervisorAutostart(flags, machine({ health: async () => null }).deps);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/did not answer GET http:\/\/127\.0\.0\.1:8790\/api\/health within 10s/);
    expect(r.errors.join('\n')).toMatch(process.platform === 'linux' ? /journalctl --user -u/ : /\/x\/log/);
  });

  it('another supervisor on the port: refused before anything is registered, naming it', async () => {
    const m = machine({ health: async () => ({ pid: 5, beadsDir: '/other/.beads' }) });
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(r.ok).toBe(false);
    expect(m.register).not.toHaveBeenCalled();
    expect(r.errors.join('\n')).toMatch(/another supervisor \(pid 5\) for \/other\/\.beads answers on port 8790/);
  });

  it('another program on the port: refused before anything is registered', async () => {
    const m = machine({ portOpen: async () => true });
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(r.ok).toBe(false);
    expect(m.register).not.toHaveBeenCalled();
    expect(r.errors.join('\n')).toMatch(/another program uses port 8790/);
  });

  it('registered, but the answer comes from another process than the service: fails and names it', async () => {
    let up = false;
    const m = machine({
      register: async () => { up = true; return okResult() as any; },
      health: async () => (up ? { pid: 5, beadsDir: PROJECT } : null),
    });
    m.deps.servicePid = async () => 77;
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/is registered but is not the one running: another supervisor \(pid 5\)/);
  });

  it('this project already running under its registration: register is told so', async () => {
    registry.records = [rec(PROJECT, 8790, 'abc123def456')];
    const m = machine({ health: async () => ({ pid: 77 }), servicePid: async () => 77 });
    expect((await installSupervisorAutostart(flags, m.deps)).ok).toBe(true);
    expect(m.register).toHaveBeenCalledWith(PROJECT, { port: 8790, running: true });
  });

  it('a refused change with the previous registration put back is not called "not registered"', async () => {
    const r = await installSupervisorAutostart(flags, machine({ register: async () => { throw Object.assign(new Error('refused'), { previousRestored: true }); } }).deps);
    expect(r.ok).toBe(false);
    expect(r.line).toMatch(/NOT changed for .*the previous registration is back in place/);
    expect(r.line).not.toMatch(/NOT registered/);
  });

  it('awaits-login: says it loads at next login, starts it now and succeeds when it answers', async () => {
    const m = machine();
    m.register.mockImplementation(async () => okResult({ status: 'awaits-login' }) as any);
    let started = false;
    m.deps.startDirect = vi.fn(async () => { started = true; });
    m.deps.health = async () => (started ? { pid: 9, beadsDir: PROJECT } : null);
    m.deps.servicePid = async () => undefined;
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(m.deps.startDirect).toHaveBeenCalledWith(expect.objectContaining({ argv: ['/n', '/s'], servicePath: '/b' }));
    expect(r.ok).toBe(true);
    expect(r.notes.join('\n')).toMatch(/next login/);
    expect(r.notes.join('\n')).toMatch(/ install --supervisor-autostart --beads-dir/);
  });

  it('awaits-login: non-zero when the immediate start fails', async () => {
    const m = machine({ startDirect: async () => { throw new Error('spawn ENOENT'); } });
    m.register.mockImplementation(async () => okResult({ status: 'awaits-login' }) as any);
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toContain('spawn ENOENT');
  });

  it('waits at least as long as the supervisor waits for the fleet server', () => {
    expect(supervisorStartWaitMs({})).toBe(75_000);
    expect(supervisorStartWaitMs({ APRA_FLEET_AUTOSTART_TIMEOUT_MS: '90000' })).toBe(120_000);
  });
});

describe('a port change while sprints run', () => {
  const sprint = { pid: 41, id: 'one-1-abc', listed: true };
  /** The project is registered on 8787 (pid 77 answers there); the flags ask for 8790. */
  const registered = (over: Record<string, unknown> = {}) => {
    registry.records = [rec(PROJECT, 8787, 'abc123def456')];
    const m = machine(over);
    const after = m.deps.health;
    if (!over.health) m.deps.health = (async (p: number) => (p === 8787 ? { pid: 77 } : after())) as any;
    m.deps.servicePid = async () => 77;
    return m;
  };

  it('is refused before anything is registered, naming the sprints and how to stop them', async () => {
    const liveSprints = vi.fn(async () => [sprint]);
    const m = registered({ liveSprints });
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(r.ok).toBe(false);
    expect(m.register).not.toHaveBeenCalled();
    expect(liveSprints).toHaveBeenCalledWith(8787);
    expect(r.errors.join('\n')).toMatch(/not changed from 8787 to 8790[\s\S]*one-1-abc \(pid 41\)[\s\S]*:8787\/api\/sprints\/one-1-abc\/stop[\s\S]*leave out --supervisor-port/);
    expect(r.line).toMatch(/NOT changed .*still registered on port 8787/);
  });

  it('a sprint that the supervisor does not list gets its pid, not a stop command that answers 404', async () => {
    const m = registered({ liveSprints: async () => [{ pid: 42, id: 'b__m', listed: false }] });
    const text = (await installSupervisorAutostart(flags, m.deps)).errors.join('\n');
    expect(text).toMatch(/b__m: the supervisor does not list it, so end its process \(pid 42\)/);
    expect(text).not.toMatch(/\/stop/);
  });

  it('a de-registered supervisor that still holds the log: refused first, with its pid, port and stop command', async () => {
    const m = machine({ logHolders: async () => ({ log: 'C:\\x.log', runs: [{ pid: 51, port: 8787 }] }) });
    for (const port of [8790, 8787, undefined]) {
      const r = await installSupervisorAutostart({ ...flags, port }, m.deps);
      expect(r.errors.join('\n')).toMatch(/still runs \(pid 51, port 8787\)[\s\S]*Nothing was changed[\s\S]*:8787\/api\/shutdown/);
      expect(r.line).toMatch(/NOT registered/);
    }
    expect(m.register).not.toHaveBeenCalled();
    expect((await supervisorPortChangeRefusal(flags, m.deps))?.error).toMatch(/pid 51/);
    const unknown = await installSupervisorAutostart(flags, machine({ logHolders: async () => ({ log: 'C:\\x.log', runs: [] }) }).deps);
    expect(unknown.errors.join('\n')).toMatch(/something holds C:\\x\.log/);
  });

  it('runs on a port that cannot be read: says how to stop it', async () => {
    const m = machine({ definedPort: async () => null, stopCommand: () => 'STOP-IT' });
    expect((await installSupervisorAutostart(flags, m.deps)).errors.join('\n')).toMatch(/port cannot be read[\s\S]*To stop it:\n {2}STOP-IT$/);
    expect(m.register).not.toHaveBeenCalled();
  });

  it('is refused when it cannot be told whether sprints run', async () => {
    const m = registered({ liveSprints: async () => { throw new Error('the command line of process 41 (x) cannot be read'); } });
    const r = await installSupervisorAutostart(flags, m.deps);
    expect(m.register).not.toHaveBeenCalled();
    expect(r.errors.join('\n')).toMatch(/cannot be told.*process 41/);
  });

  it('is refused also when the supervisor is down, and when only its definition says the old port', async () => {
    const m = registered({ liveSprints: async () => [sprint], health: async () => null, definedPort: async () => 8787 });
    expect((await installSupervisorAutostart(flags, m.deps)).errors.join('\n')).toMatch(/The supervisor is not running\. To stop them, start it first: .*--beads-dir/);
    registry.records = [];
    expect((await installSupervisorAutostart(flags, m.deps)).ok).toBe(false);
    expect(m.register).not.toHaveBeenCalled();
  });

  it('goes ahead without live sprints, and when another supervisor has the old port', async () => {
    const free = registered({ liveSprints: async () => [] });
    expect(await installSupervisorAutostart(flags, free.deps)).toMatchObject({ ok: true, moved: true });
    const taken: ReturnType<typeof registered> = registered({ liveSprints: async () => [sprint], health: async (p: number) => (p === 8787 ? { pid: 5 } : taken.register.mock.calls.length > 0 ? { pid: 77 } : null) });
    expect((await installSupervisorAutostart(flags, taken.deps)).ok).toBe(true);
  });

  it('a change that keeps the port goes on with live sprints; a lost record does not move the supervisor to the default port', async () => {
    const m = registered({ liveSprints: async () => [sprint], definedPort: async () => 8790 });
    registry.records = [rec(PROJECT, 8790, 'abc123def456')];
    expect((await installSupervisorAutostart(flags, m.deps)).ok).toBe(true);
    const lost = machine({ liveSprints: async () => [sprint], definedPort: async () => 8790 });
    registry.records = [];
    await installSupervisorAutostart({ enabled: true, beadsDir: PROJECT }, lost.deps);
    expect(lost.register).toHaveBeenLastCalledWith(PROJECT, { port: 8790 });
  });

  it('a full install with another port is refused before it writes anything', async () => {
    svc.query.mockResolvedValue({ record: rec(PROJECT, 8787, 'abc123def456') });
    await expect(runInstall(['--transport', 'http', '--skill', 'none', '--ignore-running-sprints', '--supervisor-autostart', '--beads-dir', PROJECT, '--supervisor-port', '8790'])).rejects.toThrow('exit 1');
    expect(errs.join('\n')).toMatch(/not changed from 8787 to 8790: it cannot be told/);
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.copyFileSync)).not.toHaveBeenCalled();
    expect(svc.register).not.toHaveBeenCalled();
  });
});

describe('registration only', () => {
  const only = ['--supervisor-autostart', '--beads-dir', PROJECT];
  it('needs just the auto-start flags and this very version installed', () => {
    const same = () => serverVersion;
    expect(isRegistrationOnly([...only, '--supervisor-port', '9'], same)).toBe(true);
    expect(isRegistrationOnly(['--supervisor-autostart', `--beads-dir=${PROJECT}`, '--supervisor-port=9'], same)).toBe(true);
    expect(isRegistrationOnly([...only, '--force'], same)).toBe(false);
    expect(isRegistrationOnly([...only, '--skill', 'none'], same)).toBe(false);
    expect(isRegistrationOnly(only, () => 'v0.0.1')).toBe(false);
    expect(isRegistrationOnly(only, () => null)).toBe(false);
  });

  it('install registers a second project without stopping or writing anything, whatever is running', async () => {
    const serve = path.join('workflows', 'fleet-sprint', 'bin', 'serve.mjs');
    const exists = vi.mocked(fs.existsSync).getMockImplementation()!;
    const read = vi.mocked(fs.readFileSync).getMockImplementation()!;
    vi.mocked(fs.existsSync).mockImplementation((p: any) => p.toString().endsWith(serve) || exists(p));
    vi.mocked(fs.readFileSync).mockImplementation(((p: any, o: any) => (p.toString().endsWith('.installed.json') ? JSON.stringify({ version: serverVersion }) : read(p, o))) as any);
    _setSeaOverride(true);
    await runInstall([...only, '--supervisor-port', '8790']);
    expect(svc.register).toHaveBeenCalledWith(PROJECT, { port: 8790 });
    expect(logs.join('\n')).toMatch(/nothing was reinstalled or stopped/);
    expect(process.exitCode ?? 0).toBe(0);
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.copyFileSync)).not.toHaveBeenCalled();
    expect(mockSvcMgr.stop).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.some(c => /shutdown/.test(String(c[0])))).toBe(false);
  });

  it('says so when this project\'s own supervisor was restarted, and claims nothing after a failure', async () => {
    const m = machine();
    const register = m.register.getMockImplementation()!;
    m.register.mockImplementation(async (d, p) => ({ ...await register(d, p), restarted: true }));
    expect(await runRegistrationOnly(flags, m.deps)).toBe(0);
    expect(logs.join('\n')).toMatch(/nothing was reinstalled\. This project's supervisor was restarted/);
    await runRegistrationOnly(flags, machine({ portOpen: async () => true }).deps);
    expect(logs.join('\n')).not.toMatch(/or stopped/);
  });

  it('a failed registration exits 1', async () => {
    expect(await runRegistrationOnly(flags, machine({ portOpen: async () => true }).deps)).toBe(1);
  });
});

describe('registered supervisors after an install', () => {
  it('a stopped one is registered and started again; one left running is reported, not touched', async () => {
    registry.records = [rec('/p/one', 8790, 'aaaaaaaaaaaa'), rec('/p/two', 8791, 'bbbbbbbbbbbb'), rec(PROJECT, 8792, 'abc123def456')];
    const m = machine();
    const started = m.deps.health;
    m.deps.health = (async (port: number) => (port === 8791 ? { pid: 5, beadsDir: '/p/two' } : started())) as any;
    m.deps.servicePid = (async (d: string) => (d === '/p/two' ? 5 : m.register.mock.calls.length > 0 ? 77 : undefined)) as any;
    const r = await restartRegisteredSupervisors(PROJECT, m.deps);
    expect(m.register.mock.calls).toEqual([['/p/one', { port: 8790 }]]);
    expect(r.lines.join('\n')).toMatch(/\/p\/one .*registered and running/);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/\/p\/two was left running.*previous version[\s\S]*8791\/api\/shutdown[\s\S]*--beads-dir \/p\/two/);
  });

  it('one that cannot start is a warning with its cause', async () => {
    registry.records = [rec('/p/one', 8790, 'aaaaaaaaaaaa')];
    const r = await restartRegisteredSupervisors(undefined, machine({ register: async () => { throw new Error('Node.js was not found on PATH'); } }).deps);
    expect(r.warnings.join('\n')).toMatch(/Node\.js was not found on PATH[\s\S]* uninstall --supervisor-autostart/);
  });

  it('a full install starts them again', async () => {
    registry.records = [rec('/p/one', 8790, 'aaaaaaaaaaaa')];
    await runInstall(['--transport', 'http', '--skill', 'none']);
    expect(svc.register).toHaveBeenCalledWith('/p/one', { port: 8790 });
    expect(logs.join('\n')).toMatch(/Supervisor:\s+\/p\/one/);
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
});

describe('status', () => {
  it('lists every recorded registration with who answers and which tools are missing', async () => {
    registry.records = [
      rec('/p/one', 8790, 'aaaaaaaaaaaa'), { ...rec('/p/two', 8791, 'bbbbbbbbbbbb'), nodePath: '/gone/node', bdPath: '/gone/bd' }, rec('/p/three', 8792, 'cccccccccccc'),
    ];
    const lines = await supervisorAutostartStatusLines({
      records: () => registry.records, commandLine: () => null, servicePid: async () => 7,
      health: async (p) => (p === 8790 ? { pid: 7 } : p === 8792 ? { pid: 8 } : null),
    });
    const text = lines.join('\n');
    expect(text).toMatch(/\/p\/one\s+instance aaaaaaaaaaaa\s+port 8790\s+health: ok/);
    expect(text).toMatch(/\/p\/two\s+instance bbbbbbbbbbbb\s+port 8791\s+health: not answering\n\s+\/gone\/node and \/gone\/bd are missing.* install --supervisor-autostart --beads-dir \/p\/two/);
    expect(text).toMatch(/\/p\/three .*health: another process answers/);
  });

  it('prints nothing when no registration is recorded', async () => {
    expect(await supervisorAutostartStatusLines({ records: () => [], health: async () => null })).toEqual([]);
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
