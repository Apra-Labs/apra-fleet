import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import { runInstall, _setSeaOverride, _setManifestOverride, _setFleetSeProbes, _resetFleetSeProbes, _setLiveServerProbe } from '../src/cli/install.js';
import { processCommandLine } from '../src/utils/process-utils.js';
import { detectRunningFleetSe, installFleetSeTarget, fleetSeRefusalText, fleetSeRerunArgs, INSTALLED_SERVE_SCRIPT, type FleetSeProbes } from '../src/cli/fleet-se-guard.js';

// Upgrading under a running fleet-sprint supervisor/sprint breaks them with
// HTTP 401 (old process, no member access secret). install must refuse before
// stopping or writing anything; --force must not bypass it; only
// --ignore-running-sprints does. All detection seams are injected fakes.

vi.mock('node:os', () => ({
  default: { homedir: vi.fn(() => '/mock/home'), platform: vi.fn(() => 'linux'), tmpdir: vi.fn(() => '/tmp') },
}));
vi.mock('node:fs');
vi.mock('node:child_process');

const BASE_MANIFEST = {
  version: '0.1.0', hooks: {}, scripts: {}, skills: {}, fleetSkills: {}, agents: {},
};
const ENOENT = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
const LOCK_DIR = path.join('/locks');

function fakeProbes(o: {
  locks?: Record<string, string>;
  alive?: number[];
  health?: Record<number, unknown>;
  sprints?: Record<number, unknown>;
  log?: string;
  cmd?: Record<number, string | null>;
  registered?: { port: number; beadsDir: string }[];
} = {}): FleetSeProbes {
  const alive = new Set(o.alive ?? []);
  const cmd = o.cmd ?? {};
  return {
    lockDir: () => LOCK_DIR,
    supervisorLogPath: () => '/se/logs/supervisor.log',
    readDir: () => (o.locks ? Object.keys(o.locks) : ENOENT()),
    readFile: (f: string) => {
      if (f === '/se/logs/supervisor.log') return o.log ?? ENOENT();
      const name = path.basename(f);
      return o.locks && name in o.locks ? o.locks[name] : ENOENT();
    },
    isPidAlive: (pid: number) => alive.has(pid),
    commandLine: (pid: number) => (pid in cmd ? cmd[pid] : 'node /mock/home/.apra-fleet/workflows/fleet-sprint/bin/cli.mjs --branch b'),
    getJson: async (url: string) => {
      const m = url.match(/:(\d+)\/api\/(health|sprints)$/);
      if (!m) return null;
      const table = m[2] === 'health' ? o.health : o.sprints;
      return table?.[Number(m[1])] ?? null;
    },
    // Never a fake lock pid, so the real worker pid can never collide.
    selfPid: () => 1,
    ...(o.registered ? { registered: () => o.registered! } : {}),
  };
}

const SUPERVISOR_HEALTH = { status: 'ok', pid: 500, seams: { ledger: 'wired' } };

describe('detectRunningFleetSe', () => {
  it('nothing running: no lock dir, no supervisor', async () => {
    expect(await detectRunningFleetSe(fakeProbes())).toEqual({ supervisor: null, sprints: [], warnings: [] });
  });

  it('finds the entries of a lock directory by the pid in their name', async () => {
    const dirs: Record<string, string[]> = {
      [LOCK_DIR]: ['a.lock', 'b.lock.d', 'gone.lock.d'],
      [path.join(LOCK_DIR, 'b.lock.d')]: ['1796451251146-222', '1796451251147-333', 'notes.txt'],
    };
    const r = await detectRunningFleetSe({
      ...fakeProbes({ locks: { 'a.lock': '111' }, alive: [111, 222] }),
      readDir: (dir) => dirs[dir] ?? ENOENT(),
    });
    expect(r.sprints).toEqual([
      { pid: 111, lockFile: path.join(LOCK_DIR, 'a.lock') },
      { pid: 222, lockFile: path.join(LOCK_DIR, 'b.lock.d', '1796451251146-222') },
    ]);
  });

  it('names both lock files of a pid, and reads its command line once', async () => {
    const entries = path.join(LOCK_DIR, 'a.lock.d');
    const commandLine = vi.fn(() => null);
    const r = await detectRunningFleetSe({
      ...fakeProbes({ locks: { 'a.lock': '111' }, alive: [111] }),
      readDir: (dir) => (dir === entries ? ['1-111'] : ['a.lock', 'a.lock.d']),
      commandLine,
    });
    expect(r.sprints).toEqual([{ pid: 111, lockFile: `${path.join(LOCK_DIR, 'a.lock')} and ${path.join(entries, '1-111')}`, unverified: true }]);
    expect(fleetSeRefusalText(r, { platform: 'linux', rerunLines: [], ignoreLines: [] })).toContain(`delete the lock files ${path.join(LOCK_DIR, 'a.lock')} and ${path.join(entries, '1-111')} and re-run`);
    expect(commandLine).toHaveBeenCalledTimes(1);
  });

  it('reads the command line of a reused pid once for its two lock files', async () => {
    const commandLine = vi.fn(() => 'notepad.exe');
    const r = await detectRunningFleetSe({
      ...fakeProbes({ locks: { 'a.lock': '111' }, alive: [111] }),
      readDir: (dir) => (dir === LOCK_DIR ? ['a.lock', 'a.lock.d'] : ['1-111']),
      commandLine,
    });
    expect(r.sprints).toEqual([]);
    expect(commandLine).toHaveBeenCalledTimes(1);
  });

  it.each(['EPERM', 'EBUSY', 'EINVAL', 'EACCES', 'ENOTDIR'])('a lock directory that cannot be listed (%s) does not hide the other sprints', async (code) => {
    const failing = (failed: string) => detectRunningFleetSe({
      ...fakeProbes({ locks: { 'b.lock': '222' }, alive: [222] }),
      readDir: (dir) => {
        if (dir === failed) throw Object.assign(new Error(code), { code });
        return ['a.lock.d', 'b.lock'];
      },
    });
    const r = await failing(path.join(LOCK_DIR, 'a.lock.d'));
    expect(r.sprints).toEqual([{ pid: 222, lockFile: path.join(LOCK_DIR, 'b.lock') }]);
    expect(r.warnings).toEqual([expect.stringContaining('a.lock.d')]);
    await expect(failing(LOCK_DIR)).rejects.toThrow(code);
  });

  it('a stale lock whose pid was reused by an unrelated process is not a running sprint', async () => {
    const r = await detectRunningFleetSe(fakeProbes({
      locks: { 'a.lock': '111', 'b.lock': '222' },
      alive: [111, 222],
      cmd: { 111: 'C:\\Windows\\System32\\svchost.exe -k netsvcs', 222: 'apra-fleet workflow fleet-sprint --branch b' },
    }));
    expect(r.sprints).toEqual([{ pid: 222, lockFile: path.join(LOCK_DIR, 'b.lock') }]);
    expect(r.warnings).toEqual([]);
  });

  it('an unreadable command line of a live lock pid fails closed: an unverified running sprint', async () => {
    const r = await detectRunningFleetSe(fakeProbes({ locks: { 'a.lock': '111' }, alive: [111], cmd: { 111: null } }));
    expect(r.sprints).toEqual([{ pid: 111, lockFile: path.join(LOCK_DIR, 'a.lock'), unverified: true }]);
    expect(r.warnings).toEqual([]);
  });

  it('a lock pid that exits while its command line is read is a stale lock, not a refusal', async () => {
    let alive = true;
    const r = await detectRunningFleetSe({
      ...fakeProbes({ locks: { 'a.lock': '111' } }),
      isPidAlive: () => alive,
      commandLine: () => { alive = false; return null; },
    });
    expect(r.sprints).toEqual([]);
  });

  it('a dead lock pid is skipped without reading its command line (stale lock path unchanged)', async () => {
    const commandLine = vi.fn(() => null);
    const r = await detectRunningFleetSe({ ...fakeProbes({ locks: { 'a.lock': '111' }, alive: [] }), commandLine });
    expect(r.sprints).toEqual([]);
    expect(commandLine).not.toHaveBeenCalled();
  });

  it('with both Windows readers (native and WMI) yielding null the guard still reports an unverified sprint', async () => {
    const readers = { platform: 'win32' as const, native: vi.fn(() => null), wmi: vi.fn(() => null) };
    const probes = { ...fakeProbes({ locks: { 'a.lock': '111' }, alive: [111] }), commandLine: (pid: number) => processCommandLine(pid, readers) };
    const r = await detectRunningFleetSe(probes);
    expect(readers.native).toHaveBeenCalledWith(111);
    expect(readers.wmi).toHaveBeenCalledWith(111);
    expect(r.sprints).toEqual([{ pid: 111, lockFile: path.join(LOCK_DIR, 'a.lock'), unverified: true }]);
  });

  it('an unverified lock pid that the supervisor names as its sprint child is verified', async () => {
    const r = await detectRunningFleetSe(fakeProbes({
      locks: { 'x.lock': '700' },
      alive: [500, 700],
      cmd: { 700: null },
      health: { 8787: SUPERVISOR_HEALTH },
      sprints: { 8787: { sprints: [{ sprintId: 'sprint-1', childPid: 700 }] } },
    }));
    expect(r.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), sprintId: 'sprint-1' }]);
    expect(r.sprints[0]).not.toHaveProperty('unverified');
  });

  it('a lock holding our own pid is skipped', async () => {
    const r = await detectRunningFleetSe({ ...fakeProbes({ locks: { 'a.lock': '111', 'b.lock': '222' }, alive: [111, 222] }), selfPid: () => 222 });
    expect(r.sprints).toEqual([{ pid: 111, lockFile: path.join(LOCK_DIR, 'a.lock') }]);
  });

  it('a live sprint lock is a running sprint; a dead pid (or another user, EPERM) is not', async () => {
    const r = await detectRunningFleetSe(fakeProbes({ locks: { 'a.lock': '111', 'b.lock': '222', 'c.txt': '333' }, alive: [111, 333] }));
    expect(r.supervisor).toBeNull();
    expect(r.sprints).toEqual([{ pid: 111, lockFile: path.join(LOCK_DIR, 'a.lock') }]);
  });

  it('supervisor on 8787 is detected and its sprints are named from GET /api/sprints', async () => {
    const r = await detectRunningFleetSe(fakeProbes({
      locks: { 'x.lock': '700' },
      alive: [500, 700],
      health: { 8787: SUPERVISOR_HEALTH },
      sprints: { 8787: { sprints: [{ sprintId: 'sprint-1', childPid: 700 }, { sprintId: 'gone', childPid: 999 }] } },
    }));
    expect(r.supervisor).toEqual({ pid: 500, port: 8787 });
    expect(r.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), sprintId: 'sprint-1' }]);
  });

  it('finds a supervisor on the non-default port it last logged', async () => {
    const r = await detectRunningFleetSe(fakeProbes({
      alive: [500],
      log: '[supervisor] listening on http://localhost:8787 (pid 1)\n[supervisor] listening on http://localhost:9911 (pid 500)\n',
      health: { 9911: SUPERVISOR_HEALTH },
    }));
    expect(r.supervisor).toEqual({ pid: 500, port: 9911 });
  });

  it('a non-supervisor answering on 8787 (no seams) or a dead health pid is not a supervisor', async () => {
    expect((await detectRunningFleetSe(fakeProbes({ alive: [500], health: { 8787: { status: 'ok', pid: 500 } } }))).supervisor).toBeNull();
    expect((await detectRunningFleetSe(fakeProbes({ health: { 8787: SUPERVISOR_HEALTH } }))).supervisor).toBeNull();
  });

  it('an unexpected read error propagates (the caller warns and proceeds)', async () => {
    const p = fakeProbes();
    p.readDir = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    await expect(detectRunningFleetSe(p)).rejects.toThrow('EACCES');
  });
});

describe('detectRunningFleetSe scoped to the install target', () => {
  const TARGET = { roots: ['/inst/B/workflows', '/inst/B/bin'] };
  const A_SERVE = 'node /inst/A/workflows/fleet-sprint/bin/serve.mjs';
  const A_SPRINT = 'node /inst/A/workflows/fleet-sprint/bin/cli.mjs --branch b';
  const B_SERVE = 'node /inst/B/workflows/fleet-sprint/bin/serve.mjs';
  const world = (cmd: Record<number, string | null>) => fakeProbes({
    locks: { 'x.lock': '700' },
    alive: [500, 700],
    cmd,
    health: { 8787: SUPERVISOR_HEALTH },
    sprints: { 8787: { sprints: [{ sprintId: 'sprint-1', childPid: 700 }] } },
  });

  it('a supervisor and sprint running from another install are not of the target', async () => {
    const r = await detectRunningFleetSe(world({ 500: A_SERVE, 700: A_SPRINT }), TARGET);
    expect(r.supervisor).toBeNull();
    expect(r.sprints).toEqual([]);
  });

  it('a supervisor and sprint running from the target own install are refused as today', async () => {
    const r = await detectRunningFleetSe(world({ 500: B_SERVE, 700: 'node /inst/B/workflows/fleet-sprint/bin/cli.mjs' }), TARGET);
    expect(r.supervisor).toEqual({ pid: 500, port: 8787 });
    expect(r.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), sprintId: 'sprint-1' }]);
  });

  it('an SEA run from the target prefix counts; a sibling dir with the same name prefix is not the target', async () => {
    const t = { roots: ['/inst/B/bin'] };
    const lockOnly = (c: string) => fakeProbes({ locks: { 'x.lock': '700' }, alive: [700], cmd: { 700: c } });
    const r1 = await detectRunningFleetSe(lockOnly('/inst/B/bin/apra-fleet workflow fleet-sprint'), t);
    expect(r1.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock') }]);
    // Not attributed to the target (B/binary is not B/bin), but an in-process
    // run cannot be attributed elsewhere either: refused as unverified.
    const r2 = await detectRunningFleetSe(lockOnly('/inst/B/binary/apra-fleet workflow fleet-sprint'), t);
    expect(r2.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), unverified: true, unattributed: true }]);
    // A script path in the sibling dir is another install's code: skipped.
    const r3 = await detectRunningFleetSe(lockOnly('node /inst/B/binary/fleet-sprint/bin/cli.mjs'), t);
    expect(r3.sprints).toEqual([]);
  });

  it('a POSIX npm-global shim or a SEA copied outside the prefix running an in-process sprint is refused as unverified', async () => {
    for (const c of [
      'node /usr/local/bin/apra-fleet workflow fleet-sprint --branch b',
      'node /home/u/.nvm/versions/node/v22.16.0/bin/apra-fleet workflow fleet-sprint',
      '/home/u/Downloads/apra-fleet workflow fleet-sprint',
      '/inst/A/bin/apra-fleet workflow fleet-sprint',
    ]) {
      const r = await detectRunningFleetSe(fakeProbes({ locks: { 'x.lock': '700' }, alive: [700], cmd: { 700: c } }), TARGET);
      expect(r.sprints, c).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), unverified: true, unattributed: true }]);
    }
  });

  it('an unreadable command line of a live lock pid or of the supervisor pid still refuses (unverified)', async () => {
    const r = await detectRunningFleetSe(world({ 500: null, 700: null }), TARGET);
    expect(r.supervisor).toEqual({ pid: 500, port: 8787, unverified: true });
    expect(r.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), sprintId: 'sprint-1' }]);
    const r2 = await detectRunningFleetSe(fakeProbes({ locks: { 'a.lock': '111' }, alive: [111], cmd: { 111: null } }), TARGET);
    expect(r2.sprints).toEqual([{ pid: 111, lockFile: path.join(LOCK_DIR, 'a.lock'), unverified: true }]);
  });

  it('an in-process sprint from a bare PATH command (no install path) is refused as unverified, not skipped', async () => {
    const r = await detectRunningFleetSe(fakeProbes({
      locks: { 'x.lock': '700' }, alive: [700], cmd: { 700: 'apra-fleet workflow fleet-sprint --branch b' },
    }), TARGET);
    expect(r.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), unverified: true, unattributed: true }]);
  });

  it('an npm-global in-process sprint (node_modules entry point shared by every HOME) is refused as unverified', async () => {
    const r = await detectRunningFleetSe(fakeProbes({
      locks: { 'x.lock': '700' }, alive: [700],
      cmd: { 700: 'node /usr/lib/node_modules/apra-fleet/dist/index.js workflow fleet-sprint --branch b' },
    }), TARGET);
    expect(r.sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock'), unverified: true, unattributed: true }]);
    const w = await detectRunningFleetSe(fakeProbes({
      locks: { 'x.lock': '700' }, alive: [700],
      cmd: { 700: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\apra-fleet\\dist\\index.js" workflow fleet-sprint' },
    }), TARGET);
    expect(w.sprints.map(s => s.unattributed)).toEqual([true]);
  });

  it('a supervisor whose command line names no install path is refused as unverified', async () => {
    const r = await detectRunningFleetSe(world({ 500: 'node serve.mjs', 700: A_SPRINT }), TARGET);
    expect(r.supervisor).toEqual({ pid: 500, port: 8787, unverified: true });
  });

  it('a quoted Windows path to another install is attributed to it; a quoted path under the target is refused', async () => {
    const t = { roots: ['C:\\Users\\b\\.apra-fleet\\workflows', 'C:\\Users\\b\\.apra-fleet\\bin'] };
    const other = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\a\\.apra-fleet\\workflows\\fleet-sprint\\bin\\cli.mjs" --branch b';
    const mine = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\b\\.apra-fleet\\workflows\\fleet-sprint\\bin\\cli.mjs" --branch b';
    const probe = (c: string) => fakeProbes({ locks: { 'x.lock': '700' }, alive: [700], cmd: { 700: c } });
    expect((await detectRunningFleetSe(probe(other), t)).sprints).toEqual([]);
    expect((await detectRunningFleetSe(probe(mine), t)).sprints).toEqual([{ pid: 700, lockFile: path.join(LOCK_DIR, 'x.lock') }]);
  });

  it('the refusal text explains an unattributed sprint and offers the override', () => {
    const text = fleetSeRefusalText({ supervisor: null, sprints: [{ pid: 700, lockFile: '/locks/x.lock', unverified: true, unattributed: true }] },
      { platform: 'linux', rerunLines: ['apra-fleet install'], ignoreLines: ['apra-fleet install --ignore-running-sprints'] });
    expect(text).toContain('pid 700 is a fleet-sprint run whose command line names no install path');
    expect(text).not.toContain('could not be read');
  });

  it('the default install target is the user workflow dir and binary prefix', () => {
    expect(installFleetSeTarget().roots).toEqual([
      path.join('/mock/home', '.apra-fleet', 'workflows'), path.join('/mock/home', '.apra-fleet', 'bin'),
    ]);
  });
});

describe('supervisors registered for auto-start', () => {
  const sup = (pid: number) => ({ status: 'ok', pid, seams: { ledger: 'wired' } });
  const probes = () => fakeProbes({
    registered: [{ port: 8801, beadsDir: '/p/one' }, { port: 8802, beadsDir: '/p/two' }, { port: 8803, beadsDir: '/p/down' }],
    health: { 8787: sup(500), 8801: sup(501), 8802: sup(502) },
    sprints: { 8802: { sprints: [{ sprintId: 's-two', childPid: 702, status: 'running' }] } },
    alive: [500, 501, 502, 702],
  });
  const opts = { platform: 'linux' as const, rerunLines: ['x'], ignoreLines: ['y'] };

  it('each one that runs is found, next to the one on the default port, with its sprints', async () => {
    const found = await detectRunningFleetSe(probes());
    expect(found.supervisor).toMatchObject({ pid: 500, port: 8787 });
    expect(found.moreSupervisors).toMatchObject([{ pid: 501, port: 8801, registeredFor: '/p/one' }, { pid: 502, port: 8802, registeredFor: '/p/two' }]);
    expect(found.sprints).toMatchObject([{ pid: 702, sprintId: 's-two', supervisorPort: 8802 }]);
  });

  it('the refusal names all of them with their own ports and says who starts again by itself', async () => {
    const text = fleetSeRefusalText(await detectRunningFleetSe(probes()), opts);
    expect(text).toContain('fleet-sprint supervisor for /p/one (registered for auto-start): pid 501, http://localhost:8801');
    expect(text).toContain('http://localhost:8802/api/sprints/s-two/stop');
    for (const p of [8787, 8801, 8802]) expect(text).toContain(`http://localhost:${p}/api/shutdown`);
    expect(text).toMatch(/4\. Nothing to do for a supervisor registered for auto-start: the upgrade starts it again/);
    expect(text).toMatch(/5\. Restart the other supervisor/);
    expect(/^[\x00-\x7F]*$/.test(text)).toBe(true);
  });

  it('only registered ones: no restart step for the user', async () => {
    const found = await detectRunningFleetSe(fakeProbes({ registered: [{ port: 8801, beadsDir: '/p/one' }], health: { 8801: sup(501) }, alive: [501] }));
    expect(found.supervisor).toMatchObject({ pid: 501, registeredFor: '/p/one' });
    expect(fleetSeRefusalText(found, opts)).not.toContain('Restart the');
  });
});

describe('fleetSeRefusalText', () => {
  it('names what runs, the stop steps, the upgrade command and the override; ASCII only', () => {
    const text = fleetSeRefusalText(
      { supervisor: { pid: 500, port: 8787 }, sprints: [{ pid: 700, sprintId: 'sprint-1' }, { pid: 800, lockFile: '/l/x.lock' }] },
      { platform: 'win32', rerunLines: ['C:\\inst.exe install --force'], ignoreLines: ['C:\\inst.exe install --force --ignore-running-sprints'] },
    );
    expect(text).toContain('E-FLEET-SE-RUNNING');
    expect(text).toContain('replaces\nthe fleet server underneath it');
    expect(text).toContain('started before the member access secret existed (0.4.3 and earlier)');
    expect(text).toContain('HTTP 401');
    expect(text).toContain('fleet-sprint supervisor: pid 500, http://localhost:8787');
    expect(text).toContain('sprint sprint-1: pid 700');
    expect(text).toContain('fleet-sprint run: pid 800 (lock file /l/x.lock)');
    expect(text).toContain('curl.exe -X POST http://localhost:8787/api/sprints/sprint-1/stop -H "Content-Type: application/json"');
    expect(text).toContain('curl.exe -X POST http://localhost:8787/api/shutdown -H "Content-Type: application/json"');
    expect(text).toContain('C:\\inst.exe install --force\n');
    expect(text).toContain('C:\\inst.exe install --force --ignore-running-sprints');
    expect(text).toContain('Restart the supervisor');
    expect(/^[\x00-\x7F]*$/.test(text)).toBe(true);
  });

  it('restart step names the installed serve.mjs as a resolved path, never a nonexistent fleet-se command', () => {
    const text = fleetSeRefusalText(
      { supervisor: { pid: 500, port: 8787 }, sprints: [] },
      { platform: 'linux', rerunLines: ['x'], ignoreLines: ['y'] },
    );
    // Same layout install writes fleet-sprint to (WORKFLOWS_DIR/fleet-sprint),
    // resolved from the mocked home dir -- no shell ~ or $HOME left to expand.
    expect(INSTALLED_SERVE_SCRIPT).toBe(path.join('/mock/home', '.apra-fleet', 'workflows', 'fleet-sprint', 'bin', 'serve.mjs'));
    expect(text).toContain(`node "${INSTALLED_SERVE_SCRIPT}"`);
    expect(text).toContain('--beads-dir <project folder>');
    expect(text).not.toMatch(/fleet-se serve|fleet-se-serve/);
    expect(text).not.toMatch(/~[\\/]|\$HOME/);
  });

  it('restart step uses an injected serve script path verbatim (e.g. a Windows path with spaces)', () => {
    const win = 'C:\\Users\\A B\\.apra-fleet\\workflows\\fleet-sprint\\bin\\serve.mjs';
    const text = fleetSeRefusalText(
      { supervisor: { pid: 500, port: 8787 }, sprints: [] },
      { platform: 'win32', rerunLines: ['x'], ignoreLines: ['y'], serveScript: win },
    );
    expect(text).toContain(`node "${win}"`);
  });

  it('omits the restart command when no supervisor is running', () => {
    const text = fleetSeRefusalText(
      { supervisor: null, sprints: [{ pid: 700, lockFile: '/l/x.lock' }] },
      { platform: 'linux', rerunLines: ['x'], ignoreLines: ['y'] },
    );
    expect(text).not.toContain('serve.mjs');
    expect(text).toContain('4. Relaunch the sprints.');
  });
});

describe('fleetSeRerunArgs (step-3 rerun line)', () => {
  it('plain install with a live server gets --force', () => {
    expect(fleetSeRerunArgs([], true)).toEqual(['--force']);
    expect(fleetSeRerunArgs(['--llm', 'claude'], true)).toEqual(['--llm', 'claude', '--force']);
  });
  it('already --force: no duplicate flag', () => {
    expect(fleetSeRerunArgs(['--force', '--llm', 'claude'], true)).toEqual(['--force', '--llm', 'claude']);
  });
  it('no live server: unchanged', () => {
    expect(fleetSeRerunArgs([], false)).toEqual([]);
    expect(fleetSeRerunArgs(['--llm', 'claude'], false)).toEqual(['--llm', 'claude']);
  });
});

describe('fleetSeRefusalText step 1 and a lingering 0.4.3 sprint', () => {
  const text = fleetSeRefusalText(
    { supervisor: { pid: 500, port: 8787 }, sprints: [{ pid: 700, sprintId: 'sprint-1' }] },
    { platform: 'linux', rerunLines: ['x install'], ignoreLines: ['x install --ignore-running-sprints'] },
  );
  it('tells the user a stopped older sprint keeps its dashboard child, and lock, for up to 300 seconds', () => {
    expect(text).toContain('0.4.3 and earlier');
    expect(text).toContain('up to 300 seconds');
    expect(text).toContain('holds its lock');
    expect(/^[\x00-\x7F]*$/.test(text)).toBe(true);
    expect(text).not.toMatch(/apra-fleet-[a-z0-9]{3,4}(?![a-z0-9-])/);
  });
  it('is not printed when no sprint is listed', () => {
    const none = fleetSeRefusalText({ supervisor: { pid: 500, port: 8787 }, sprints: [] },
      { platform: 'linux', rerunLines: ['x install'], ignoreLines: [] });
    expect(none).not.toContain('300 seconds');
  });
});

describe('runInstall running fleet-sprint guard', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const running = () => fakeProbes({
    locks: { 'x.lock': '700' },
    alive: [500, 700],
    health: { 8787: SUPERVISOR_HEALTH },
    sprints: { 8787: { sprints: [{ sprintId: 'sprint-1', childPid: 700 }] } },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue('/mock/home');
    vi.mocked(fs.existsSync).mockReturnValue(false);
    _setSeaOverride(true);
    _setLiveServerProbe(() => false);
    _setManifestOverride(BASE_MANIFEST as any);
    process.env.APRA_FLEET_ENABLE_FLEET_SE_GUARD = '1';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as any);
  });

  afterEach(() => {
    _setSeaOverride(null);
    _setManifestOverride(null);
    _resetFleetSeProbes();
    _setLiveServerProbe(null);
    delete process.env.APRA_FLEET_ENABLE_FLEET_SE_GUARD;
    vi.restoreAllMocks();
  });

  const errors = () => errorSpy.mock.calls.map(c => c.join(' ')).join('\n');

  it.each([[[]], [['--force']]])('refuses with %j before anything is stopped or the binary is written', async (args) => {
    _setFleetSeProbes(running());

    await expect(runInstall(args as string[])).rejects.toThrow('process.exit(1)');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errors()).toContain('E-FLEET-SE-RUNNING');
    expect(errors()).toContain('sprint sprint-1: pid 700');
    expect(errors()).toContain('--ignore-running-sprints');
    // Nothing stopped or installed: no process listing/kill, no binary copy.
    expect(execSync).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(fs.copyFileSync).not.toHaveBeenCalled();
    // Persisted for a detached install (apra-fleet update) that has no console.
    expect(vi.mocked(fs.writeFileSync).mock.calls.some(c => String(c[0]).endsWith('service-notice.json'))).toBe(true);
  });

  it.each([
    [[], true, true],
    [['--force'], true, true],
    [[], false, false],
  ])('the printed rerun line for %j (live server %s) %s --force', async (args, live, wantForce) => {
    _setLiveServerProbe(() => live as boolean);
    _setFleetSeProbes(running());
    await expect(runInstall(args as string[])).rejects.toThrow('process.exit(1)');
    const lines = errors().split('  3. Upgrade:')[1].split('  4.')[0].split('\n').filter(l => l.trim());
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect((l.match(/--force/g) ?? []).length).toBe(wantForce ? 1 : 0);
  });

  it('--ignore-running-sprints proceeds past the guard without probing', async () => {
    const getJson = vi.fn(async () => SUPERVISOR_HEALTH);
    _setFleetSeProbes({ ...running(), getJson });
    // The rest of the (fully mocked) install may or may not complete; only the gate matters here.
    await runInstall(['--ignore-running-sprints']).catch(() => {});
    expect(getJson).not.toHaveBeenCalled();
    expect(errors()).not.toContain('E-FLEET-SE-RUNNING');
  });

  it('nothing running: no refusal, and an obsolete persisted refusal notice is cleared', async () => {
    _setFleetSeProbes(fakeProbes());
    vi.mocked(fs.readFileSync).mockImplementation(((p: unknown) => {
      if (String(p).endsWith('service-notice.json')) return JSON.stringify({ createdAt: 'x', text: 'Error: E-FLEET-SE-RUNNING: ...' });
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }) as any);
    await runInstall([]).catch(() => {});
    expect(errors()).not.toContain('E-FLEET-SE-RUNNING');
    expect(vi.mocked(fs.unlinkSync).mock.calls.some(c => String(c[0]).endsWith('service-notice.json'))).toBe(true);
  });

  it('an unrelated pending notice is kept', async () => {
    _setFleetSeProbes(fakeProbes());
    vi.mocked(fs.readFileSync).mockImplementation(((p: unknown) => {
      if (String(p).endsWith('service-notice.json')) return JSON.stringify({ createdAt: 'x', text: 'legacy task guidance' });
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }) as any);
    await runInstall([]).catch(() => {});
    expect(vi.mocked(fs.unlinkSync).mock.calls.some(c => String(c[0]).endsWith('service-notice.json'))).toBe(false);
  });

  it('a live lock pid whose command line cannot be read refuses (fail closed), naming the pid and lock file', async () => {
    _setFleetSeProbes(fakeProbes({ locks: { 'a.lock': '111' }, alive: [111], cmd: { 111: null } }));
    await expect(runInstall([])).rejects.toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const text = errors();
    expect(text).toContain('E-FLEET-SE-RUNNING');
    expect(text).toContain('possible fleet-sprint run: pid 111');
    expect(text).toContain('pid 111 is alive but its command line could not be read');
    expect(text).toContain(`delete the lock file ${path.join(LOCK_DIR, 'a.lock')}`);
    expect(text).toContain('--ignore-running-sprints');
    expect(fs.copyFileSync).not.toHaveBeenCalled();
    expect(/^[\x00-\x7F]*$/.test(text)).toBe(true);
  });

  it('--ignore-running-sprints still bypasses an unverifiable lock pid', async () => {
    const commandLine = vi.fn(() => null);
    _setFleetSeProbes({ ...fakeProbes({ locks: { 'a.lock': '111' }, alive: [111] }), commandLine });
    await runInstall(['--ignore-running-sprints']).catch(() => {});
    expect(commandLine).not.toHaveBeenCalled();
    expect(errors()).not.toContain('E-FLEET-SE-RUNNING');
  });

  it('a detection error warns and proceeds (fail open)', async () => {
    _setFleetSeProbes({ ...fakeProbes(), readDir: () => { throw new Error('boom'); } });
    const warnSpy = vi.mocked(console.warn);
    await runInstall([]).catch(() => {});
    expect(warnSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain('WARNING: could not check for a running fleet-sprint supervisor');
    expect(errors()).not.toContain('E-FLEET-SE-RUNNING');
  });

  it('a member install is exempt', async () => {
    const getJson = vi.fn(async () => SUPERVISOR_HEALTH);
    _setFleetSeProbes({ ...running(), getJson });
    await runInstall(['--member']).catch(() => {});
    expect(getJson).not.toHaveBeenCalled();
    expect(errors()).not.toContain('E-FLEET-SE-RUNNING');
  });

  describe('isolated install while another install supervisor and sprint run', () => {
    const otherInstall = () => fakeProbes({
      locks: { 'x.lock': '700' },
      alive: [500, 700],
      cmd: {
        500: 'node /other/install-A/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs',
        700: 'node /other/install-A/.apra-fleet/workflows/fleet-sprint/bin/cli.mjs --branch b',
      },
      health: { 8787: SUPERVISOR_HEALTH },
      sprints: { 8787: { sprints: [{ sprintId: 'sprint-1', childPid: 700 }] } },
    });

    it('install into B proceeds past the guard (no E-FLEET-SE-RUNNING)', async () => {
      _setFleetSeProbes(otherInstall());
      await runInstall([]).catch(() => {});
      expect(errors()).not.toContain('E-FLEET-SE-RUNNING');
      expect(exitSpy).not.toHaveBeenCalledWith(1);
    });

    it('install into A (the install those processes run from) is refused, naming supervisor and sprint', async () => {
      _setFleetSeProbes(fakeProbes({
        locks: { 'x.lock': '700' },
        alive: [500, 700],
        cmd: {
          500: 'node /mock/home/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs',
          700: 'node /mock/home/.apra-fleet/workflows/fleet-sprint/bin/cli.mjs --branch b',
        },
        health: { 8787: SUPERVISOR_HEALTH },
        sprints: { 8787: { sprints: [{ sprintId: 'sprint-1', childPid: 700 }] } },
      }));
      await expect(runInstall([])).rejects.toThrow('process.exit(1)');
      expect(errors()).toContain('E-FLEET-SE-RUNNING');
      expect(errors()).toContain('fleet-sprint supervisor: pid 500');
      expect(errors()).toContain('sprint sprint-1: pid 700');
    });
  });
});
