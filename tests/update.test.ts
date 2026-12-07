import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runUpdate } from '../src/cli/update.js';
import { fleetSeGuardEnabled, currentFleetSeProbes } from '../src/cli/install.js';
import { serverVersion } from '../src/version.js';

// Simulate SEA mode so the existing update tests exercise the binary-download path.
// The npm-redirect path is tested separately in tests/update-npm.test.ts.
vi.mock('../src/cli/install.js', () => ({
  isSea: vi.fn(() => true),
  isNpmGlobalInstall: vi.fn(() => false),
  _setSeaOverride: vi.fn(),
  fleetSeGuardEnabled: vi.fn(() => false),
  currentFleetSeProbes: vi.fn(),
}));

vi.mock('node:fs');
vi.mock('node:os', () => {
  const mockOs = {
    homedir: vi.fn(() => '/mock/home'),
    tmpdir: vi.fn(() => '/tmp'),
    platform: vi.fn(() => 'linux'),
  };
  return {
    ...mockOs,
    default: mockOs,
  };
});
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({
    unref: vi.fn(),
  })),
}));
vi.mock('../src/services/service-notice.js', () => ({ showPendingServiceNotice: vi.fn() }));
import { showPendingServiceNotice } from '../src/services/service-notice.js';

describe('runUpdate (T6)', () => {
  const mockTmpDir = '/tmp';
  // The asset is picked by platform AND arch; pin x64 so these linux-x64
  // cases hold on an arm64 runner too.
  const realArch = Object.getOwnPropertyDescriptor(process, 'arch')!;
  const mockConfigPath = '/mock/home/.apra-fleet/data/install-config.json';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    vi.mocked(os.tmpdir).mockReturnValue(mockTmpDir);
    Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Mock fs.createWriteStream
    vi.mocked(fs.createWriteStream).mockReturnValue({
      write: vi.fn(),
      end: vi.fn(function(this: any) {
        if (this._onFinish) this._onFinish();
      }),
      on: vi.fn(function(this: any, event, cb) {
        if (event === 'finish') this._onFinish = cb;
      }),
    } as any);

    // Default fs behavior
    // Every path exists except the member-install marker: by default this is
    // not a fleet member host (see the member-host case below).
    vi.mocked(fs.existsSync).mockImplementation((p: any) => !String(p).replace(/\\/g, '/').endsWith('/member-install.json'));
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ llm: 'gemini', skill: 'pm' }));
    vi.mocked(fs.chmodSync).mockImplementation(() => {});
    vi.mocked(fs.renameSync).mockImplementation(() => undefined as any);
    vi.mocked(fs.rmSync).mockImplementation(() => undefined as any);
    vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
    vi.mocked(fs.writeFileSync).mockImplementation(() => undefined as any);
    vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  });

  afterEach(() => {
    Object.defineProperty(process, 'arch', realArch);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('already up to date -- prints message and exits', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ tag_name: serverVersion.split('_')[0] }),
    } as any);

    await runUpdate();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('is up to date.'));
    expect(fetch).toHaveBeenCalledTimes(1); // Only check, no download
    expect(spawn).not.toHaveBeenCalled();
  });

  it('newer available -- downloads and spawns installer', async () => {
    const newerVersion = 'v99.9.9';
    const assetUrl = 'https://example.com/installer.exe';
    
    // Mock API response
    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (url.toString().includes('releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: newerVersion,
            assets: [
              { name: `apra-fleet-installer-linux-x64`, browser_download_url: assetUrl }
            ]
          }),
        } as any;
      }
      if (url === assetUrl) {
        return {
          ok: true,
          body: {
            pipeTo: async () => {}
          }
        } as any;
      }
      return { ok: false } as any;
    });

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`Updating to ${newerVersion}`));
    expect(fetch).toHaveBeenCalledWith(assetUrl);
    
    // Check installer spawn
    expect(spawn).toHaveBeenCalledWith(
      expect.stringContaining('apra-fleet-installer-linux-x64'),
      ['install', '--force', '--llm', 'gemini', '--skill', 'pm', '--workflows', 'all'],
      expect.objectContaining({ detached: true })
    );
    expect(process.exit).toHaveBeenCalledWith(0);
    // The detached installer has no console: point the user at status, and
    // show any guidance the previous detached install left behind.
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Run 'apra-fleet status'"));
    expect(showPendingServiceNotice).toHaveBeenCalledTimes(1);
  });

  it('newer available but a fleet-sprint supervisor is running -- refuses in the console, spawns nothing', async () => {
    const assetUrl = 'https://example.com/installer';
    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (url.toString().includes('releases/latest')) {
        return { ok: true, json: async () => ({ tag_name: 'v99.9.9', assets: [{ name: 'apra-fleet-installer-linux-x64', browser_download_url: assetUrl }] }) } as any;
      }
      return { ok: true, body: { pipeTo: async () => {} } } as any;
    });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.mocked(fleetSeGuardEnabled).mockReturnValue(true);
    vi.mocked(currentFleetSeProbes).mockReturnValue({
      lockDir: () => '/tmp/locks',
      supervisorLogPath: () => '/nope/supervisor.log',
      readDir: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
      readFile: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
      isPidAlive: () => true,
      commandLine: () => null,
      getJson: async (url: string) => url.endsWith('/api/health') ? { status: 'ok', seams: {}, pid: 4242 } : { sprints: [] },
    });
    const prevExitCode = process.exitCode;
    try {
      await runUpdate();
      expect(spawn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      const err = vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n');
      expect(err).toContain('E-FLEET-SE-RUNNING');
      expect(err).toContain('pid 4242');
      expect(err).toContain('--ignore-running-sprints');
    } finally {
      process.exitCode = prevExitCode;
      vi.mocked(fleetSeGuardEnabled).mockReturnValue(false);
    }
  });

  describe('update guard is scoped to the install target like the installer it spawns', () => {
    const probesFor = (supCmd: string) => ({
      lockDir: () => '/tmp/locks',
      supervisorLogPath: () => '/nope/supervisor.log',
      readDir: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
      readFile: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
      isPidAlive: () => true,
      commandLine: () => supCmd,
      getJson: async (url: string) => url.endsWith('/api/health') ? { status: 'ok', seams: {}, pid: 4242 } : { sprints: [] },
      selfPid: () => 1,
    });
    beforeEach(() => {
      vi.mocked(fetch).mockImplementation(async (url: any) => {
        if (url.toString().includes('releases/latest')) {
          return { ok: true, json: async () => ({ tag_name: 'v99.9.9', assets: [{ name: 'apra-fleet-installer-linux-x64', browser_download_url: 'https://example.com/installer' }] }) } as any;
        }
        return { ok: true, body: { pipeTo: async () => {} } } as any;
      });
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      vi.mocked(fleetSeGuardEnabled).mockReturnValue(true);
    });
    afterEach(() => { vi.mocked(fleetSeGuardEnabled).mockReturnValue(false); });

    it('a supervisor running from another install does not block the update', async () => {
      vi.mocked(currentFleetSeProbes).mockReturnValue(probesFor('node /other/home/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs'));
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
      try {
        await runUpdate();
        expect(spawn).toHaveBeenCalled();
        const err = vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n');
        expect(err).not.toContain('E-FLEET-SE-RUNNING');
      } finally { exitSpy.mockRestore(); }
    });

    it('a supervisor running from this user own install refuses', async () => {
      vi.mocked(currentFleetSeProbes).mockReturnValue(probesFor('node /mock/home/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs'));
      const prevExitCode = process.exitCode;
      try {
        await runUpdate();
        expect(spawn).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(1);
        const err = vi.mocked(console.error).mock.calls.map(c => String(c[0])).join('\n');
        expect(err).toContain('E-FLEET-SE-RUNNING');
      } finally { process.exitCode = prevExitCode; }
    });
  });

  it('missing install-config.json -- uses defaults with warning', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (url.toString().includes('releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v99.9.9',
            assets: [{ name: `apra-fleet-installer-linux-x64`, browser_download_url: 'http://foo' }]
          }),
        } as any;
      }
      return {
        ok: true,
        body: { pipeTo: async () => {} }
      } as any;
    });

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('install-config.json missing'));
    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--force', '--llm', 'claude', '--skill', 'all', '--workflows', 'all'],
      expect.anything()
    );
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it('invalid install-config.json -- uses defaults with warning', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue('invalid json');

    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (url.toString().includes('releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v99.9.9',
            assets: [{ name: `apra-fleet-installer-linux-x64`, browser_download_url: 'http://foo' }]
          }),
        } as any;
      }
      return {
        ok: true,
        body: { pipeTo: async () => {} }
      } as any;
    });

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Could not parse install-config.json'));
    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--force', '--llm', 'claude', '--skill', 'all', '--workflows', 'all'],
      expect.anything()
    );
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  // A fleet member host (member-install marker in the data dir) must be updated
  // with a member install: a full install there refuses, invisibly (detached).
  it('fleet member host -- re-invokes the installer with install --member --force', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (url.toString().includes('releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v99.9.9',
            assets: [{ name: `apra-fleet-installer-linux-x64`, browser_download_url: 'http://foo' }]
          }),
        } as any;
      }
      return { ok: true, body: { pipeTo: async () => {} } } as any;
    });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--llm', 'gemini', '--member', '--workflows', 'none', '--transport', 'http', '--force'],
      expect.anything()
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('fleet member host'));
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  // apra-fleet-7pm.10 -- read-back of persisted workflowsMode threaded into the
  // re-invoked install --force so a prior `--workflows none` choice survives an
  // update instead of silently reverting to the `all` default.
  it('install-config.json with workflowsMode "none" -- threads --workflows none into the re-invoked install', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      providers: {
        gemini: { skill: 'pm', workflowsMode: 'none', installedAt: '2026-01-01T00:00:00.000Z' },
      },
    }));

    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (url.toString().includes('releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v99.9.9',
            assets: [{ name: `apra-fleet-installer-linux-x64`, browser_download_url: 'http://foo' }]
          }),
        } as any;
      }
      return { ok: true, body: { pipeTo: async () => {} } } as any;
    });

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--force', '--llm', 'gemini', '--skill', 'pm', '--workflows', 'none'],
      expect.anything()
    );
  });

  const mockRelease = () => vi.mocked(fetch).mockImplementation(async (url: any) => {
    if (url.toString().includes('releases/latest')) {
      return {
        ok: true,
        json: async () => ({
          tag_name: 'v99.9.9',
          assets: [{ name: `apra-fleet-installer-linux-x64`, browser_download_url: 'http://foo' }]
        }),
      } as any;
    }
    return { ok: true, body: { pipeTo: async () => {} } } as any;
  });

  it('several recorded providers with the same modes -- one install refreshes all of them', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      providers: {
        claude: { skill: 'all', workflowsMode: 'all', installedAt: '2026-01-01T00:00:00.000Z' },
        agy: { skill: 'all', workflowsMode: 'all', installedAt: '2026-01-01T00:00:00.000Z' },
      },
    }));
    mockRelease();
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--force', '--llm', 'claude', '--llm', 'agy', '--skill', 'all', '--workflows', 'all'],
      expect.anything()
    );
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('not refreshed'));
  });

  it('recorded providers with different modes -- one installer, the others named with their refresh command', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      providers: {
        claude: { skill: 'all', workflowsMode: 'all', installedAt: '2026-01-01T00:00:00.000Z' },
        agy: { skill: 'fleet', workflowsMode: 'none', installedAt: '2026-01-01T00:00:00.000Z' },
        codex: { skill: 'all', installedAt: '2026-01-01T00:00:00.000Z' },
      },
    }));
    mockRelease();
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--force', '--llm', 'claude', '--llm', 'codex', '--skill', 'all', '--workflows', 'all'],
      expect.anything()
    );
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('agy was installed with different'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/^ {2}\S.* install --force --llm agy --skill fleet --workflows none$/));
  });

  it('install-config.json with workflowsMode field absent (older format) -- defaults to --workflows all', async () => {
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      providers: {
        gemini: { skill: 'pm', installedAt: '2026-01-01T00:00:00.000Z' },
      },
    }));

    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (url.toString().includes('releases/latest')) {
        return {
          ok: true,
          json: async () => ({
            tag_name: 'v99.9.9',
            assets: [{ name: `apra-fleet-installer-linux-x64`, browser_download_url: 'http://foo' }]
          }),
        } as any;
      }
      return { ok: true, body: { pipeTo: async () => {} } } as any;
    });

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    await runUpdate();

    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      ['install', '--force', '--llm', 'gemini', '--skill', 'pm', '--workflows', 'all'],
      expect.anything()
    );
  });

  // The installer is chosen by OS AND CPU arch: an ARM64 Linux host must not
  // get linux-x64, an Intel Mac must not get darwin-arm64.
  describe('picks the installer by CPU arch', () => {
    const ALL = [
      'apra-fleet-installer-linux-x64', 'apra-fleet-installer-linux-arm64',
      'apra-fleet-installer-darwin-arm64', 'apra-fleet-installer-darwin-x64',
      'apra-fleet-installer-win-x64.exe',
    ];
    function releaseWithAllAssets() {
      vi.mocked(fetch).mockImplementation(async (url: any) => {
        if (url.toString().includes('releases/latest')) {
          return {
            ok: true,
            json: async () => ({
              tag_name: 'v99.9.9',
              assets: ALL.map((name) => ({ name, browser_download_url: `https://example.com/${name}` })),
            }),
          } as any;
        }
        return { ok: true, body: { pipeTo: async () => {} } } as any;
      });
    }

    it.each([
      ['linux', 'x64', 'apra-fleet-installer-linux-x64'],
      ['linux', 'arm64', 'apra-fleet-installer-linux-arm64'],
      ['darwin', 'arm64', 'apra-fleet-installer-darwin-arm64'],
      ['darwin', 'x64', 'apra-fleet-installer-darwin-x64'],
      ['win32', 'x64', 'apra-fleet-installer-win-x64.exe'],
    ])('%s/%s downloads %s', async (platform, arch, asset) => {
      releaseWithAllAssets();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      Object.defineProperty(process, 'arch', { value: arch, configurable: true });

      await runUpdate();

      expect(fetch).toHaveBeenCalledWith(`https://example.com/${asset}`);
      expect(spawn).toHaveBeenCalledWith(expect.stringContaining(asset), expect.anything(), expect.anything());
    });

    it.each([
      ['linux', 'ia32'],
      ['win32', 'arm64'],
      ['freebsd', 'x64'],
    ])('%s/%s has no installer: a clear named error, no download', async (platform, arch) => {
      releaseWithAllAssets();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      Object.defineProperty(process, 'arch', { value: arch, configurable: true });

      await runUpdate();

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`no apra-fleet installer is published for ${platform}/${arch}`));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(spawn).not.toHaveBeenCalled();
    });
  });
});
