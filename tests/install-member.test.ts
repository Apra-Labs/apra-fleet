import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { execSync, execFileSync, spawn } from 'node:child_process';
import { runInstall, _setSeaOverride, _setManifestOverride, MEMBER_INSTALL_NEXT_STEP, resolveMemberInstallPort, _setServiceHealthWaitOverride } from '../src/cli/install.js';
import { _setPortHolderProbeOverride, PORT_HELD_BY_OTHER_USER_CODE } from '../src/services/port-holder.js';
import path from 'node:path';

// `apra-fleet install --member`: server + user-mode auto-start only. Runs
// against an in-memory filesystem rooted at a fake HOME (os/fs/child_process
// are mocked -- same pattern as install-service.test.ts), a stub service
// manager and a stubbed `claude` CLI, so nothing real is registered or
// written. "State" asserted here is the in-memory file map, the recorded
// shell commands and the stub service manager's calls.

const { mockSvcMgr } = vi.hoisted(() => ({
  mockSvcMgr: {
    register: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    start: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    stop: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    query: vi.fn().mockResolvedValue({ installed: false, running: false }),
    isInstalled: vi.fn().mockResolvedValue(false),
    unregister: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));

const { mockPortInUse } = vi.hoisted(() => ({
  mockPortInUse: vi.fn<(port: number, host?: string) => Promise<boolean>>().mockResolvedValue(false),
}));
vi.mock('../src/services/singleton.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/singleton.js')>()),
  isPortInUse: mockPortInUse,
}));

// The test runner sandboxes APRA_FLEET_DATA_DIR, which makes every run a
// non-default instance; the default-instance paths need it switchable.
const { nonDefault } = vi.hoisted(() => ({ nonDefault: { value: false } }));
vi.mock('../src/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/paths.js')>()),
  isNonDefaultInstance: () => nonDefault.value,
}));

vi.mock('node:os', () => ({ default: { homedir: vi.fn(() => '/mock/home'), platform: vi.fn(() => 'linux'), userInfo: vi.fn(() => ({ username: 'installer-user' })) } }));
vi.mock('node:fs');
vi.mock('node:child_process');
vi.mock('../src/services/service-manager/index.js', () => ({
  getServiceManager: vi.fn(async () => mockSvcMgr),
}));
vi.mock('../src/cli/install.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/cli/install.js')>();
  return { ...orig, isApraFleetRunning: vi.fn().mockReturnValue(false) };
});

const HOME = '/mock/home';
const CLAUDE_MD = `${HOME}/.claude/CLAUDE.md`;
const SETTINGS = `${HOME}/.claude/settings.json`;
const USER_CLAUDE_MD = '# my own rules\nBe terse.\n';
const USER_SETTINGS = JSON.stringify({ permissions: { allow: ['Read(/x)'] }, theme: 'dark' }, null, 2);

let files: Map<string, string>;
let shellCmds: string[];

function installMemFs() {
  files = new Map([[CLAUDE_MD, USER_CLAUDE_MD], [SETTINGS, USER_SETTINGS]]);
  const key = (p: any) => p.toString().replace(/\\/g, '/');
  vi.mocked(fs.existsSync).mockImplementation((p: any) => {
    const k = key(p);
    if (k.includes('version.json') || k.includes('hooks-config.json')) return true;
    return files.has(k);
  });
  vi.mocked(fs.readFileSync).mockImplementation(((p: any) => {
    const k = key(p);
    if (files.has(k)) return files.get(k)!;
    if (k.includes('version.json')) return JSON.stringify({ version: '0.1.0' });
    if (k.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }) as any);
  vi.mocked(fs.writeFileSync).mockImplementation(((p: any, d: any) => { files.set(key(p), String(d)); }) as any);
  vi.mocked(fs.appendFileSync).mockImplementation(((p: any, d: any) => { files.set(key(p), (files.get(key(p)) ?? '') + String(d)); }) as any);
  vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
  vi.mocked(fs.chmodSync).mockImplementation(() => {});
  vi.mocked(fs.copyFileSync).mockImplementation(() => {});
  vi.mocked(fs.rmSync).mockImplementation(() => undefined);
}

const writtenPaths = () => vi.mocked(fs.writeFileSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/'));
const mcpAdds = () => shellCmds.filter(c => c.includes('claude mcp add'));

beforeEach(() => {
  vi.clearAllMocks();
  mockSvcMgr.register.mockResolvedValue(undefined);
  vi.mocked(os.homedir).mockReturnValue(HOME);
  installMemFs();
  shellCmds = [];
  vi.mocked(execSync).mockImplementation(((cmd: string) => { shellCmds.push(cmd); return Buffer.from(''); }) as any);
  _setManifestOverride({
    version: '0.1.0', hooks: {}, scripts: {},
    skills: { 'SKILL.md': 'x' }, fleetSkills: { 'SKILL.md': 'x' },
  } as any);
  _setSeaOverride(true);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // The Beads step checks bd --version against the pin; answer with a pinned bd.
  vi.mocked(execFileSync).mockImplementation(((cmd: string) => (String(cmd).endsWith('bd') ? 'bd version 1.3.0 (test)\n' : '')) as any);
  process.exitCode = undefined;
  nonDefault.value = false;
  mockPortInUse.mockResolvedValue(false);
  _setPortHolderProbeOverride(null);
});

afterEach(() => {
  _setSeaOverride(null);
  _setManifestOverride(null);
  process.exitCode = undefined;
});

describe('install --member', () => {
  it('an off-pin bd on PATH does not fail a member install: exit 0, and the last stderr line carries the code, found, expected and fix', async () => {
    vi.mocked(execFileSync).mockImplementation(((cmd: string) => (String(cmd).endsWith('bd') ? 'bd version 1.0.4 (old)\n' : '')) as any);
    await runInstall(['--transport', 'http', '--member']);
    // A non-zero exit would make the orchestrator report install-failed and strip the member's fleet tools.
    expect(process.exitCode ?? 0).toBe(0);
    const lastErr = vi.mocked(console.error).mock.calls.at(-1)?.join(' ') ?? '';
    expect(lastErr).toContain('E-BD-VERSION-MISMATCH');
    expect(lastErr).toContain('found 1.0.4 (PATH)');
    expect(lastErr).toContain('expected 1.3');
    expect(lastErr).toContain('Fix: install the pinned');
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain('installed successfully');
  });

  it('installs no skills and no workflows', async () => {
    await runInstall(['--transport', 'http', '--member']);
    const w = writtenPaths();
    expect(w.filter(p => p.includes('/skills/'))).toEqual([]);
    expect(w.filter(p => p.includes('/workflows/'))).toEqual([]);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toMatch(/Installing (fleet|PM) skill|Installing workflow runtime/);
  });

  it('leaves ~/.claude/CLAUDE.md and the permission settings byte-identical', async () => {
    await runInstall(['--transport', 'http', '--member']);
    expect(files.get(CLAUDE_MD)).toBe(USER_CLAUDE_MD);
    expect(files.get(SETTINGS)).toBe(USER_SETTINGS);
  });

  it('writes no user-scope apra-fleet MCP entry', async () => {
    await runInstall(['--transport', 'http', '--member']);
    expect(mcpAdds()).toEqual([]);
    for (const [p, content] of files) {
      if (p.endsWith('.json') && p.startsWith(`${HOME}/.claude`)) expect(content).not.toContain('"apra-fleet"');
    }
  });

  it('registers no supervisor service -- only the server auto-start', async () => {
    await runInstall(['--transport', 'http', '--member']);
    expect(mockSvcMgr.register).toHaveBeenCalledTimes(1);
    expect(mockSvcMgr.register).toHaveBeenCalledWith(expect.stringContaining('apra-fleet'), ['--transport', 'http'], expect.any(String));
    expect(mockSvcMgr.start).toHaveBeenCalledTimes(1);
    expect(shellCmds.filter(c => /supervisor/i.test(c))).toEqual([]);
  });

  it('--skill none WITHOUT --member still registers the user-scope MCP entry', async () => {
    await runInstall(['--transport', 'http', '--skill', 'none']);
    // registered via a direct write to ~/.claude.json (no secret in argv), not 'claude mcp add'
    expect(mcpAdds().length).toBe(0);
    // written atomically: owner-only temp file in the same dir, then renamed
    const claudeJson = /\.claude\.json(\.\d+\.[0-9a-f]+\.tmp)?$/;
    const f = writtenPaths().filter(p => claudeJson.test(p));
    expect(f.length).toBeGreaterThan(0);
    expect(JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.filter(c => claudeJson.test(String(c[0]))).pop()![1] as string).mcpServers['apra-fleet'].type).toBe('http');
  });

  it('reports a typed non-success status when the auto-start cannot be registered', async () => {
    mockSvcMgr.register.mockRejectedValueOnce(new Error('systemd --user unavailable'));
    await runInstall(['--transport', 'http', '--member']);
    expect(process.exitCode).toBe(1);
    const err = vi.mocked(console.error).mock.calls.flat().join('\n');
    expect(err).toContain('E-MEMBER-AUTOSTART');
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('installed successfully');
  });

  it('a failed auto-start still leaves data/member-install.json (the fleet owns the install it started)', async () => {
    mockSvcMgr.register.mockRejectedValueOnce(new Error('systemd --user unavailable'));
    await runInstall(['--transport', 'http', '--member']);
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('E-MEMBER-AUTOSTART');
    expect([...files.keys()].filter(k => k.includes('member-install'))).toEqual([expect.stringContaining('member-install.json')]);
  });

  describe('macOS with nobody logged in at the screen', () => {
    const noGui = () => Object.assign(new Error('Command failed: launchctl bootstrap gui/501 x\nBootstrap failed: 125: Domain does not support specified action'), { awaitsLogin: true });
    const said = (m: 'log' | 'warn' | 'error') => vi.mocked(console[m]).mock.calls.flat().join('\n');

    const spawnedCalls = () => vi.mocked(spawn).mock.calls;
    beforeEach(() => {
      vi.mocked(spawn).mockReturnValue({ unref: vi.fn() } as any);
    });
    afterEach(() => { _setServiceHealthWaitOverride(null); });

    it.each([[[]], [['--force']]])('launches the server directly when the health probe answers: exit 0, running now, plist kept (%j)', async (extra) => {
      _setServiceHealthWaitOverride(async () => true);
      mockSvcMgr.register.mockRejectedValueOnce(noGui());
      await runInstall(['--transport', 'http', '--member', ...extra]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(said('error')).not.toContain('E-MEMBER-AUTOSTART');
      expect(spawnedCalls().length).toBe(1);
      expect(spawnedCalls()[0][1]).toEqual(expect.arrayContaining(['--transport', 'http']));
      expect(said('log')).toContain('installed successfully');
      expect(said('log')).toContain('Service:     running now');
      expect(said('log')).not.toContain('starts at the next login');
      expect(mockSvcMgr.start).not.toHaveBeenCalled();
      expect(mockSvcMgr.unregister).not.toHaveBeenCalled();
    });

    it('exits non-zero naming launchctl 125, the log and apra-fleet start when the health probe never answers', async () => {
      _setServiceHealthWaitOverride(async () => false);
      mockSvcMgr.register.mockRejectedValueOnce(noGui());
      await runInstall(['--transport', 'http', '--member', '--force']);
      expect(process.exitCode).toBe(1);
      const err = said('error');
      expect(err).toContain('launchctl failed with 125');
      expect(err).toMatch(/then start it with:\n\s+\S.* start$/m);
      expect(err).toContain('.log');
      expect(said('log')).not.toContain('installed successfully');
      expect(mockSvcMgr.unregister).not.toHaveBeenCalled();
    });

    it('a kickstart (start) that fails with 125 after a good bootstrap takes the same direct launch and keeps the plist', async () => {
      _setServiceHealthWaitOverride(async () => true);
      mockSvcMgr.start.mockRejectedValueOnce(noGui());
      await runInstall(['--transport', 'http', '--member', '--force']);
      expect(process.exitCode ?? 0).toBe(0);
      expect(spawnedCalls().length).toBe(1);
      expect(said('log')).toContain('Service:     running now');
      expect(mockSvcMgr.unregister).not.toHaveBeenCalled();
    });

    it('a sandboxed instance keeps the warning-only behaviour: no direct launch', async () => {
      nonDefault.value = true;
      mockSvcMgr.register.mockRejectedValueOnce(noGui());
      await runInstall(['--transport', 'http', '--member']);
      expect(process.exitCode ?? 0).toBe(0);
      expect(spawnedCalls().length).toBe(0);
      expect(said('warn')).toContain('nobody is logged in at the screen');
      expect(said('log')).toContain('Service:     starts at the next login (see the warning above)');
    });

    it('a launch that throws fails loudly too', async () => {
      vi.mocked(spawn).mockImplementation((() => { throw new Error('spawn EACCES'); }) as any);
      mockSvcMgr.register.mockRejectedValueOnce(noGui());
      await runInstall(['--transport', 'http', '--member']);
      expect(process.exitCode).toBe(1);
      expect(said('error')).toContain('spawn EACCES');
    });

    it('a full install reports it as any other registration failure', async () => {
      mockSvcMgr.register.mockRejectedValueOnce(noGui());
      await runInstall(['--transport', 'http', '--skill', 'none']);
      expect(said('warn')).toContain('Service registration skipped: Command failed: launchctl bootstrap gui/501');
      expect(said('warn')).not.toContain('nobody is logged in');
      expect(said('log')).toContain('Service:     registration skipped');
    });
  });

  describe('what apra-fleet update runs on a member, through the real installer', () => {
    // The data dir the installer targets (APRA_FLEET_DATA_DIR in the test sandbox, else under HOME).
    const MARKER = `${(process.env.APRA_FLEET_DATA_DIR ?? `${HOME}/.apra-fleet/data`).replace(/\\/g, '/')}/member-install.json`;
    const markerRemoved = () => vi.mocked(fs.rmSync).mock.calls.some(c => String(c[0]).replace(/\\/g, '/').endsWith('member-install.json'));

    beforeEach(() => { files.set(MARKER, JSON.stringify({ version: 'old', port: 7523 })); });

    it('the arguments update now passes keep the marker', async () => {
      const { memberInstallArgs } = await import('../src/services/member-fleet-install.js');
      await runInstall(memberInstallArgs('claude').slice(1));
      expect(markerRemoved()).toBe(false);
      expect(files.has(MARKER)).toBe(true);
    });

    // Both member update paths run these arguments: apra-fleet update on the member
    // (src/cli/update.ts) and the orchestrator-driven update (buildInstallCommand).
    it.each(['claude', 'codex'] as const)('keeps credentials.json with a live record byte-identical (%s)', async (llm) => {
      // The data dir the installer targets (APRA_FLEET_DATA_DIR in the test sandbox).
      const { getInstallDataDir } = await import('../src/cli/install-guard.js');
      const CREDS = `${getInstallDataDir().replace(/\\/g, '/')}/credentials.json`;
      expect(path.posix.dirname(CREDS)).toBe(path.posix.dirname(MARKER));
      const body = JSON.stringify({
        version: '2.0',
        credentials: {
          R: { kind: undefined, encrypted: 'ciphertext-R' },
          tok: { kind: 'live', program: '/home/u/helpers/tok.sh', args: [], env: [{ env: 'X', secret: 'R' }] },
        },
      }, null, 2);
      files.set(CREDS, body);
      const { memberInstallArgs } = await import('../src/services/member-fleet-install.js');
      await runInstall(memberInstallArgs(llm).slice(1));
      const norm = (p: unknown) => String(p).replace(/\\/g, '/');
      // The file itself, or a folder that holds it.
      const hits = (p: unknown) => CREDS === norm(p) || CREDS.startsWith(`${norm(p).replace(/\/$/, '')}/`);
      expect(files.get(CREDS)).toBe(body);
      expect(files.has(MARKER)).toBe(true);
      expect(vi.mocked(fs.writeFileSync).mock.calls.filter((c) => hits(c[0]))).toEqual([]);
      expect(vi.mocked(fs.rmSync).mock.calls.filter((c) => hits(c[0]))).toEqual([]);
      expect(vi.mocked(fs.unlinkSync).mock.calls.filter((c) => hits(c[0]))).toEqual([]);
      expect(vi.mocked(fs.renameSync).mock.calls.filter((c) => hits(c[0]) || hits(c[1]))).toEqual([]);
    });

    it('the full-install arguments update used to pass are refused on a member host; converting on purpose clears the marker', async () => {
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
      await expect(runInstall(['--force', '--llm', 'claude', '--skill', 'none', '--workflows', 'none'])).rejects.toThrow('exit');
      expect(exit).toHaveBeenCalledWith(1);
      expect(markerRemoved()).toBe(false);
      exit.mockRestore();
      await runInstall(['--force', '--convert-member-host', '--llm', 'claude', '--skill', 'none', '--workflows', 'none']);
      expect(markerRemoved()).toBe(true);
    });
  });

  it('install step labels are sequential: no duplicate or skipped numbers', async () => {
    for (const args of [['--member'], ['--skill', 'none']]) {
      vi.mocked(console.log).mockClear();
      // Each run starts on a host with no member install: the full install in
      // the second iteration would otherwise (correctly) refuse on the marker
      // the first iteration's member install left behind.
      for (const k of [...files.keys()]) if (k.endsWith('/member-install.json')) files.delete(k);
      await runInstall(['--transport', 'http', ...args]);
      const out = vi.mocked(console.log).mock.calls.flat().join('\n');
      const labels = [...out.matchAll(/^\s*\[(\d+)\/(\d+)\]/gm)].map(m => [Number(m[1]), Number(m[2])]);
      expect(labels.length).toBeGreaterThan(3);
      const total = labels[0][1];
      expect(labels.every(l => l[1] === total)).toBe(true);
      expect(labels.map(l => l[0])).toEqual(labels.map((_, i) => i + 1));
      expect(labels.at(-1)![0]).toBe(total);
    }
  });

  it('fails with E-MEMBER-AUTOSTART for --transport stdio and installs nothing', async () => {
    await runInstall(['--transport', 'stdio', '--member']);
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('E-MEMBER-AUTOSTART');
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('installed successfully');
    expect(mockSvcMgr.register).not.toHaveBeenCalled();
    expect(mcpAdds()).toEqual([]);
  });

  it('fails with E-MEMBER-AUTOSTART for a non-SEA install', async () => {
    _setSeaOverride(false);
    await runInstall(['--transport', 'http', '--member']);
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('E-MEMBER-AUTOSTART');
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain('installed successfully');
    expect(mockSvcMgr.register).not.toHaveBeenCalled();
  });

  it('summary names only what it did plus the member next step (no settings, /mcp or restart lines)', async () => {
    for (const extra of [[], ['--force']]) {
      vi.mocked(console.log).mockClear();
      await runInstall(['--transport', 'http', '--member', ...extra]);
      const out = vi.mocked(console.log).mock.calls.flat().join('\n');
      expect(out).toContain('installed successfully');
      expect(out).not.toContain('Settings:');
      expect(out).not.toContain('Run /mcp');
      expect(out).not.toMatch(/Restart Claude Code/);
      expect(out).toContain(MEMBER_INSTALL_NEXT_STEP);
    }
  });

  it('a full install still prints the settings file and the /mcp step', async () => {
    await runInstall(['--transport', 'http', '--skill', 'none']);
    const out = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(out).toContain('Settings:');
    expect(out).toContain('Run /mcp in Claude Code');
    expect(out).not.toContain(MEMBER_INSTALL_NEXT_STEP);
  });
});

describe('install --member records its port in the marker', () => {
  const marker = () => {
    const k = [...files.keys()].find(f => f.endsWith('member-install.json'));
    return k ? JSON.parse(files.get(k)!) : undefined;
  };

  it('--port <n> is recorded', async () => {
    await runInstall(['--transport', 'http', '--member', '--port', '7611']);
    expect(marker()).toMatchObject({ port: 7611 });
  });

  it('no --port records the built-in default (an upgrade keeps an earlier recorded port)', async () => {
    const prevEnv = process.env.APRA_FLEET_PORT;
    delete process.env.APRA_FLEET_PORT;
    try {
      await runInstall(['--transport', 'http', '--member']);
      expect(marker()).toMatchObject({ port: 7523 });
      const k = [...files.keys()].find(f => f.endsWith('member-install.json'))!;
      files.set(k, JSON.stringify({ version: '0.0.1', port: 7644 }));
      await runInstall(['--transport', 'http', '--member', '--force']);
      expect(marker()).toMatchObject({ port: 7644 });
    } finally {
      if (prevEnv !== undefined) process.env.APRA_FLEET_PORT = prevEnv;
    }
  });

  it('--port without --member is refused', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as any);
    try {
      await expect(runInstall(['--transport', 'http', '--port', '7611'])).rejects.toThrow('exit 1');
      expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('--port is only valid with --member');
    } finally {
      exit.mockRestore();
    }
  });
});

describe('resolveMemberInstallPort', () => {
  it('parses --port n and --port=n', () => {
    expect(resolveMemberInstallPort(['--port', '7611'], undefined, undefined)).toEqual({ port: 7611, explicit: true });
    expect(resolveMemberInstallPort(['--port=7612'], undefined, undefined)).toEqual({ port: 7612, explicit: true });
  });
  it('falls back to APRA_FLEET_PORT, then the recorded port, then 7523', () => {
    expect(resolveMemberInstallPort([], '7700', 7644)).toEqual({ port: 7700, explicit: false });
    expect(resolveMemberInstallPort([], undefined, 7644)).toEqual({ port: 7644, explicit: false });
    expect(resolveMemberInstallPort([], '', undefined)).toEqual({ port: 7523, explicit: false });
  });
  it('rejects a bad value, a missing value, and a value that disagrees with APRA_FLEET_PORT', () => {
    expect(resolveMemberInstallPort(['--port', 'abc'], undefined, undefined)).toHaveProperty('error');
    expect(resolveMemberInstallPort(['--port', '70000'], undefined, undefined)).toHaveProperty('error');
    expect(resolveMemberInstallPort(['--port'], undefined, undefined)).toHaveProperty('error');
    expect(resolveMemberInstallPort(['--port', '7611'], '7700', undefined)).toHaveProperty('error');
    expect(resolveMemberInstallPort(['--port', '7611'], '7611', undefined)).toEqual({ port: 7611, explicit: true });
  });
});

describe('install --member when another user holds the port', () => {
  const labelsOf = (out: string) => [...out.matchAll(/^\s*\[(\d+)\/(\d+)\]/gm)].map(m => [Number(m[1]), Number(m[2])]);

  it('fails non-zero naming the holding user, pid and remedy; registers no service; step labels unchanged', async () => {
    mockPortInUse.mockResolvedValue(true);
    _setPortHolderProbeOverride(async () => ({ pid: 4321, user: 'fleet-other-user', uid: 987654, command: 'apra-fleet' }));
    await runInstall(['--transport', 'http', '--member', '--port', '7611']);
    expect(process.exitCode).toBe(1);
    const err = vi.mocked(console.error).mock.calls.flat().join('\n');
    expect(err).toContain(PORT_HELD_BY_OTHER_USER_CODE);
    expect(err).toContain('"fleet-other-user"');
    expect(err).toContain('pid 4321');
    expect(err).toContain('--member --port');
    expect(mockSvcMgr.register).not.toHaveBeenCalled();
    const labels = labelsOf(vi.mocked(console.log).mock.calls.flat().join('\n'));
    const total = labels[0][1];
    expect(labels.every(l => l[1] === total)).toBe(true);
    expect(labels.map(l => l[0])).toEqual(labels.map((_, i) => i + 1));
    expect(labels.at(-1)![0]).toBe(total); // the service step label printed, nothing inserted
  });

  it('FULL install: fails non-zero with a full-install remedy, never --member', async () => {
    mockPortInUse.mockResolvedValue(true);
    _setPortHolderProbeOverride(async () => ({ pid: 4321, user: 'fleet-other-user', uid: 987654, command: 'apra-fleet' }));
    await runInstall(['--transport', 'http', '--skill', 'none', '--workflows', 'none']);
    expect(process.exitCode).toBe(1);
    const err = vi.mocked(console.error).mock.calls.flat().join('\n');
    expect(err).toContain(PORT_HELD_BY_OTHER_USER_CODE);
    expect(err).toContain('"apra-fleet stop"');
    expect(err).not.toContain('--member');
    expect(mockSvcMgr.register).not.toHaveBeenCalled();
  });

  it('a holder that is this user keeps the warning and still registers the service', async () => {
    mockPortInUse.mockResolvedValue(true);
    const { currentUser } = await import('../src/services/port-holder.js');
    _setPortHolderProbeOverride(async () => ({ pid: 2468, ...currentUser() }));
    await runInstall(['--transport', 'http', '--member']);
    expect(process.exitCode).toBeUndefined();
    expect(vi.mocked(console.warn).mock.calls.flat().join('\n')).toContain('pid 2468');
    expect(mockSvcMgr.register).toHaveBeenCalled();
  });
});
