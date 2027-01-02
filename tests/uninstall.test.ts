import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync, execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import * as readline from 'node:readline/promises';
import { runUninstall, deferredDeleteScript, unixNsToFileTime, type DeferredDeleteTarget } from '../src/cli/uninstall.js';
import * as config from '../src/cli/config.js';
import * as install from '../src/cli/install.js';
import { RETIRED_PM_PERMISSIONS, retiredPmAssetPaths } from '../src/cli/retired-pm-assets.js';
import { serverVersion } from '../src/version.js';
import { posixDefinitionArgv } from '../src/services/service-manager/supervisor-service.js';
import { supervisorRegistryPath } from '../src/services/service-manager/supervisor-registry.js';
import { fleetCommand } from '../src/cli/install-guard.js';
import { STOPPED_MARKER_PATH } from '../src/services/stopped-marker.js';
import { stopOwnedSupervisors } from '../src/services/supervisor-service-cleanup.js';
import {
  normalizeCommandSurfaceOutput,
  readCommandSurfaceFixture,
  fillFixturePlaceholders,
} from './helpers/regression-command-surface.js';

vi.mock('node:fs');
vi.mock('node:child_process');
const FAKE_POWERSHELL = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
vi.mock('../src/os/windows-executable.js', () => ({
  windowsExecutable: (name: string) => (name === 'powershell.exe' ? FAKE_POWERSHELL : name),
}));
const FAKE_CLAUDE = 'C:/Users/x/AppData/Roaming/npm/claude.exe';
vi.mock('../src/os/windows-command.js', () => ({
  windowsCommand: (name: string) => (name === 'claude'
    ? { kind: 'exe', file: FAKE_CLAUDE, args: [], shell: false, source: FAKE_CLAUDE, env: { NoDefaultCurrentDirectoryInExePath: '1' } }
    : null),
  planEnv: (plan: { env: Record<string, string> }) => ({ ...plan.env }),
}));
vi.mock('../src/cli/install.js', async (importOriginal) => ({
  agentInstallRecordPath: (await importOriginal<typeof install>()).agentInstallRecordPath,
  isApraFleetRunning: vi.fn().mockReturnValue(false),
  // The agent files install.ts ships into a provider's agents folder.
  loadAgentAssets: vi.fn().mockReturnValue([
    { relPath: 'doer.md', content: '' },
    { relPath: '_shared/role-rules.md', content: '' },
    { relPath: 'schemas/verdict.json', content: '' },
  ]),
}));
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(),
}));
// The service managers are stubbed so a test that stubs process.platform does
// not drive the real per-OS manager (its graceful server.json stop would poll).
// The supervisor cleanup does not use them. Each service id gets its own mock
// (with isInstalled) so a caller that also asks for the 'fleet-supervisor'
// manager never inflates the MCP-server manager's call counts.
const { mcpSvcMgr, supervisorSvcMgr } = vi.hoisted(() => {
  const make = () => ({ unregister: vi.fn(), stop: vi.fn(), isInstalled: vi.fn() });
  return { mcpSvcMgr: make(), supervisorSvcMgr: make() };
});
vi.mock('../src/services/service-manager/index.js', () => ({
  getServiceManager: vi.fn(async (id?: string) => (id === 'fleet-supervisor' ? supervisorSvcMgr : mcpSvcMgr)),
}));

/** fleet-supervisor unit/plist/wrapper paths (any OS). */
function isSupervisorRegistrationPath(p: unknown): boolean {
  if (typeof p !== 'string') return false;
  const s = p.replace(/\\/g, '/');
  return /\/(fleet-supervisor|apra-fleet-supervisor(-[0-9a-f]{12})?)\.service$/.test(s)
    || /\/com\.apra-fleet\.supervisor(\.[0-9a-f]{12})?\.plist$/.test(s)
    || /\/apra-fleet-supervisor-(service|[0-9a-f]{12})\.(bat|js)$/.test(s);
}

describe('uninstall', () => {
  const home = '/home/user';
  const fleetBase = path.join(home, '.apra-fleet');
  const installConfigPath = path.join(fleetBase, 'data', 'install-config.json');

  beforeEach(() => {
    vi.clearAllMocks();
    for (const mgr of [mcpSvcMgr, supervisorSvcMgr]) {
      mgr.unregister.mockResolvedValue(undefined);
      mgr.stop.mockResolvedValue(true);
    }
    // Mirrors the default fs mock below, which has no supervisor registrations.
    mcpSvcMgr.isInstalled.mockResolvedValue(true);
    supervisorSvcMgr.isInstalled.mockResolvedValue(false);
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    
    // The default dry-run fixture has no supervisor registration or PM agent record.
    vi.spyOn(fs, 'existsSync').mockImplementation(p =>
      !isSupervisorRegistrationPath(p) && !path.basename(String(p)).startsWith('agent-install-record-'));
    // ...and no ApraFleetSupervisor scheduled task on win32 (schtasks /Query
    // exits non-zero for a missing task).
    vi.mocked(execFileSync).mockImplementation(((cmd: string, args?: readonly string[]) => {
      if (cmd === 'schtasks' && args?.includes('/Query')) throw new Error('ERROR: The system cannot find the file specified.');
      return '' as any;
    }) as any);
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({ providers: { claude: { skill: 'all' } } }));
    // No built-in/user workflow dirs by default; individual tests override this.
    vi.spyOn(fs, 'readdirSync').mockReturnValue([]);

    // Default mock for readline
    (readline.createInterface as any).mockReturnValue({
      question: vi.fn().mockResolvedValue('y'),
      close: vi.fn(),
    });
  });

  it('shows help', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(runUninstall(['--help'])).rejects.toThrow('exit');
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
  });

  it('aborts if user says no', async () => {
    (readline.createInterface as any).mockReturnValue({
      question: vi.fn().mockResolvedValue('n'),
      close: vi.fn(),
    });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(runUninstall([])).rejects.toThrow('exit');
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Aborted.'));
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it('performs dry-run without deleting files', async () => {
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runUninstall(['--dry-run', '--yes']);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('(DRY RUN)'));
    expect(fs.rmSync).not.toHaveBeenCalled();
    expect(fs.unlinkSync).not.toHaveBeenCalled();
  });

  // Regression guard (apra-fleet-7pm.14): uninstall --dry-run output must stay
  // byte-for-byte unchanged versus
  // tests/fixtures/regression-command-surface/uninstall-dry-run.txt after this
  // epic's install.ts/uninstall.ts/update.ts/index.ts edits land. Relies on
  // the default beforeEach mocks (single claude provider, skill 'all', no
  // settings changes, empty workflows dir listing) which reproduce the exact
  // scenario the fixture was captured from.
  // The same fixture must hold on every host OS (the default mocks report no
  // fleet-supervisor registration whatever process.platform says).
  it.each(['host', 'linux', 'darwin', 'win32'] as const)('--dry-run output is byte-for-byte unchanged versus its fixture (apra-fleet-7pm.14) [platform: %s]', async (platform) => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    if (platform !== 'host') Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    onTestFinished(() => { Object.defineProperty(process, 'platform', origPlatform); });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runUninstall(['--dry-run', '--yes']);

    const claudePaths = config.getProviderInstallConfig('claude');
    const actual = normalizeCommandSurfaceOutput(consoleSpy.mock.calls.map(c => c.join(' ')).join('\n'));
    const expected = fillFixturePlaceholders(readCommandSurfaceFixture('uninstall-dry-run.txt'), {
      VERSION: serverVersion,
      PM_SKILLS_DIR: claudePaths.skillsDir,
      RETIRED_WORKFLOW: retiredPmAssetPaths(claudePaths.configDir).workflow,
      RETIRED_SKILL_DIR: retiredPmAssetPaths(claudePaths.configDir).skillDir,
      CLI_SKILL_DIR: path.join(claudePaths.configDir, 'skills', 'fleet-sprint-cli'),
      SUPERVISOR_SKILL_DIR: path.join(claudePaths.configDir, 'skills', 'fleet-supervisor'),
      KB_SKILL_DIR: path.join(claudePaths.configDir, 'skills', 'fleet-kb'),
      GATEWAY_SKILL_DIR: path.join(claudePaths.configDir, 'skills', 'fleet-gateway-setup'),
      GATEWAY_DIR: config.GATEWAY_DIR,
      AGENTS_DIR: claudePaths.agentsDir!,
      FLEET_SKILLS_DIR: claudePaths.fleetSkillsDir,
      NODE_MODULES_DIR: config.NODE_MODULES_DIR,
      SCHEMAS_DIR: config.SCHEMAS_DIR,
      WORKFLOWS_DIR: config.WORKFLOWS_DIR,
      FLEET_DATA_DIR: path.join(config.FLEET_BASE, 'data'),
      FLEET_KEY_PATH: path.join(config.FLEET_BASE, 'fleet.key'),
      CLAUDE_PLUGINS_DIR: path.join(config.FLEET_BASE, 'claude-plugins'),
    });
    expect(actual).toBe(normalizeCommandSurfaceOutput(expected));
  });

  it('removes recorded providers by default', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: {
        claude: { skill: 'all' },
        agy: { skill: 'fleet' }
      }
    }));
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runUninstall(['--yes']);

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Claude...'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Antigravity...'));
    expect(fs.rmSync).toHaveBeenCalled();
  });

  it('calls Claude CLI to remove MCP', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({ 
      providers: { claude: { skill: 'all' } } 
    }));
    
    await runUninstall(['--yes']);
    
    if (process.platform === 'win32') {
      // absolute program + argv, never a command string through cmd.exe
      expect(execFileSync).toHaveBeenCalledWith(
        FAKE_CLAUDE,
        ['mcp', 'remove', 'apra-fleet', '--scope', 'user'],
        expect.objectContaining({ shell: false }),
      );
    } else {
      expect(execSync).toHaveBeenCalledWith(
        expect.stringContaining('claude mcp remove apra-fleet'),
        expect.any(Object)
      );
    }
  });

  it('removes only specific skills if requested', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { agy: { skill: 'all' } }
    }));
    
    // Only PM skills
    await runUninstall(['--skill', 'pm', '--yes']);
    expect(fs.rmSync).toHaveBeenCalledWith(expect.stringMatching(/[\\/]pm$/), expect.any(Object));
    expect(fs.rmSync).not.toHaveBeenCalledWith(expect.stringMatching(/[\\/]fleet$/), expect.any(Object));

    vi.clearAllMocks();
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);

    // Only Fleet skills
    await runUninstall(['--skill', 'fleet', '--yes']);
    expect(fs.rmSync).not.toHaveBeenCalledWith(expect.stringMatching(/[\\/]pm$/), expect.any(Object));
    expect(fs.rmSync).toHaveBeenCalledWith(expect.stringMatching(/[\\/]fleet$/), expect.any(Object));
  });

  it('removes specific LLM only', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: {
        claude: { skill: 'all' },
        agy: { skill: 'fleet' }
      }
    }));
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runUninstall(['--llm', 'agy', '--yes']);

    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('Cleaning up Claude...'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Antigravity...'));
  });

  it('refuses several --llm providers instead of silently using the first', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const prevExit = process.exitCode;
    try {
      for (const argv of [['--llm', 'claude', '--llm', 'agy', '--yes'], ['--llm=claude,agy', '--yes']]) {
        process.exitCode = undefined;
        await runUninstall(argv);
        expect(process.exitCode).toBe(1);
      }
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('uninstall takes one --llm provider'));
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Cleaning up'));
    } finally {
      process.exitCode = prevExit;
    }
  });

  it.each([
    ['--skill', ['--skill', 'flet']],
    ['--skill', ['--skill=']],
    ['--skill', ['--skill']],
    ['--skill', ['--skill=pm=extra']],
    ['--skill', ['--skill', 'fleet', '--skill', 'all']],
    ['--llm', ['--llm', 'cluade']],
    ['--llm', ['--llm=']],
    ['--llm', ['--llm']],
    ['--llm', ['--llm', '--yes']],
    ['--llm', ['--llm=claude=extra']],
  ] as const)('rejects malformed %s in %j before uninstalling', async (flag, args) => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const prevExit = process.exitCode;
    onTestFinished(() => { process.exitCode = prevExit; });
    process.exitCode = undefined;

    await runUninstall(['--force', '--yes', ...args]);

    expect(fs.rmSync).not.toHaveBeenCalled();
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(mcpSvcMgr.stop).not.toHaveBeenCalled();
    expect(mcpSvcMgr.unregister).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(flag));
  });

  it('cleans up settings keys', async () => {
    const mockSettings = {
      mcpServers: { 'apra-fleet': {} },
      permissions: { allow: ['mcp__apra-fleet__*', ...RETIRED_PM_PERMISSIONS, 'other'] },
      hooks: { PostToolUse: [{ matcher: 'apra-fleet' }, { matcher: 'other' }] },
      statusLine: { command: 'fleet-statusline.sh' }
    };
    vi.spyOn(fs, 'readFileSync').mockImplementation((p: any) => {
      if (typeof p === 'string' && p.includes('settings.json')) return JSON.stringify(mockSettings);
      return JSON.stringify({ providers: { claude: { skill: 'all' } } });
    });
    const writeSpy = vi.spyOn(fs, 'writeFileSync');

    await runUninstall(['--yes']);

    expect(writeSpy).toHaveBeenCalled();
    const saved = JSON.parse(writeSpy.mock.calls.find(c => c[0] !== STOPPED_MARKER_PATH)![1] as string);
    expect(saved.mcpServers['apra-fleet']).toBeUndefined();
    expect(saved.permissions.allow).toEqual(['other']);
    expect(saved.hooks.PostToolUse).toEqual([{ matcher: 'other' }]);
    expect(saved.statusLine).toBeUndefined();
  });

  it('removes defaultModel only if it matches fleet standard', async () => {
    const standardModel = config.PROVIDER_STANDARD_MODELS.claude;
    
    // Case 1: Matches standard
    vi.spyOn(fs, 'readFileSync').mockImplementation((p: any) => {
      if (typeof p === 'string' && p.includes('settings.json')) return JSON.stringify({ defaultModel: standardModel });
      return JSON.stringify({ providers: { claude: { skill: 'all' } } });
    });
    let writeSpy = vi.spyOn(fs, 'writeFileSync');
    await runUninstall(['--yes']);
    let saved = JSON.parse(writeSpy.mock.calls[0][1] as string);
    expect(saved.defaultModel).toBeUndefined();

    vi.clearAllMocks();
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);

    // Case 2: Custom model (should be preserved)
    vi.spyOn(fs, 'readFileSync').mockImplementation((p: any) => {
      if (typeof p === 'string' && p.includes('settings.json')) {
        return JSON.stringify({ 
          mcpServers: { 'apra-fleet': {} }, // Trigger a change
          defaultModel: 'custom-model' 
        });
      }
      return JSON.stringify({ providers: { claude: { skill: 'all' } } });
    });
    writeSpy = vi.spyOn(fs, 'writeFileSync');
    await runUninstall(['--yes']);
    saved = JSON.parse(writeSpy.mock.calls.find(c => c[0] !== STOPPED_MARKER_PATH)![1] as string);
    expect(saved.defaultModel).toBe('custom-model');
  });

  it('a full uninstall drops a pending note about the KB rules; a partial one keeps it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dropped = () => vi.mocked(fs.rmSync).mock.calls.some(([p]) => String(p).endsWith('kb-rules-notice.json'));
    await runUninstall(['--llm', 'claude', '--yes']);
    expect(dropped()).toBe(false);
    await runUninstall(['--yes']);
    expect(dropped()).toBe(true);
  });

  it('migrates old install-config format', async () => {
    // Mock old format
    vi.spyOn(fs, 'readFileSync').mockImplementation((p: any) => {
      if (typeof p === 'string' && p.includes('install-config.json')) {
        return JSON.stringify({ llm: 'agy', skill: 'pm' });
      }
      return '{}';
    });

    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runUninstall(['--yes']);

    // Should clean up Antigravity (agy)
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Antigravity...'));
  });

  it('falls back to scanning if no config exists', async () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((p: any) => {
      if (p === installConfigPath) return false;
      return true;
    });
    vi.spyOn(fs, 'readFileSync').mockImplementation((p: any) => {
      if (p === installConfigPath) throw new Error('not found');
      return '{}';
    });
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runUninstall(['--yes']);

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('No recorded installations found'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Claude...'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Codex...'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Copilot...'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Cleaning up Antigravity...'));
  });

  describe('--skill workflows', () => {
    const workflowsDir = config.WORKFLOWS_DIR;
    const nodeModulesDir = config.NODE_MODULES_DIR;
    const schemasDir = config.SCHEMAS_DIR;

    function mockWorkflowsLayout(userDirs: string[]) {
      const builtinDirs = ['fleet-sprint', 'hello-world'];
      const allDirs = [...builtinDirs, ...userDirs];
      vi.spyOn(fs, 'readFileSync').mockImplementation((p: any) => {
        if (typeof p === 'string' && p.includes('.installed.json')) {
          return JSON.stringify({ version: '1.0.0', builtin: builtinDirs });
        }
        return JSON.stringify({ providers: { claude: { skill: 'all' } } });
      });
      vi.spyOn(fs, 'readdirSync').mockImplementation((p: any) => {
        if (p === workflowsDir) {
          return allDirs.map(name => ({ name, isDirectory: () => true })) as any;
        }
        return [] as any;
      });
    }

    it('removes builtin workflows and the empty workflows/ root (empty-after case)', async () => {
      mockWorkflowsLayout([]);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--skill', 'workflows', '--yes']);

      expect(fs.rmSync).toHaveBeenCalledWith(nodeModulesDir, expect.any(Object));
      expect(fs.rmSync).toHaveBeenCalledWith(schemasDir, expect.any(Object));
      expect(fs.rmSync).toHaveBeenCalledWith(path.join(workflowsDir, 'fleet-sprint'), expect.any(Object));
      expect(fs.rmSync).toHaveBeenCalledWith(path.join(workflowsDir, 'hello-world'), expect.any(Object));
      expect(fs.rmSync).toHaveBeenCalledWith(workflowsDir, expect.any(Object));
      expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('kept user workflows'));
    });

    it('keeps user-authored workflows and the workflows/ root (non-empty-after case)', async () => {
      mockWorkflowsLayout(['my-custom']);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--skill', 'workflows', '--yes']);

      expect(fs.rmSync).toHaveBeenCalledWith(path.join(workflowsDir, 'fleet-sprint'), expect.any(Object));
      expect(fs.rmSync).toHaveBeenCalledWith(path.join(workflowsDir, 'hello-world'), expect.any(Object));
      expect(fs.rmSync).not.toHaveBeenCalledWith(workflowsDir, expect.any(Object));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('kept user workflows: my-custom'));
    });

    it('--dry-run prints the identical plan for both cases without deleting anything', async () => {
      mockWorkflowsLayout(['my-custom']);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--skill', 'workflows', '--dry-run', '--yes']);

      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(`Removing workflow runtime: ${nodeModulesDir}`));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(`Removing workflow schemas: ${schemasDir}`));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(`Removing built-in workflow: ${path.join(workflowsDir, 'fleet-sprint')}`));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(`Removing built-in workflow: ${path.join(workflowsDir, 'hello-world')}`));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('kept user workflows: my-custom'));
    });

    it('is included in --skill all', async () => {
      mockWorkflowsLayout([]);

      await runUninstall(['--yes']);

      expect(fs.rmSync).toHaveBeenCalledWith(nodeModulesDir, expect.any(Object));
      expect(fs.rmSync).toHaveBeenCalledWith(workflowsDir, expect.any(Object));
    });
  });

  it('removes the retired PM workflow and helper skill for claude PM uninstall', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { claude: { skill: 'all' } }
    }));

    await runUninstall(['--skill', 'pm', '--yes']);

    const retired = retiredPmAssetPaths(config.getProviderInstallConfig('claude').configDir);
    expect(fs.rmSync).toHaveBeenCalledWith(retired.workflow, expect.any(Object));
    expect(fs.rmSync).toHaveBeenCalledWith(retired.skillDir, expect.any(Object));
  });

  it('does not remove the retired PM paths for non-claude providers', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { agy: { skill: 'all' } }
    }));

    await runUninstall(['--skill', 'pm', '--yes']);

    const rmCalls = vi.mocked(fs.rmSync).mock.calls.map(c => c[0].toString());
    const retired = retiredPmAssetPaths(config.getProviderInstallConfig('agy').configDir);
    expect(rmCalls).not.toContain(retired.workflow);
    expect(rmCalls).not.toContain(retired.skillDir);
  });

  it('removes the installed fleet-gateway and its setup skill, and keeps the gateway home', async () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: any) =>
      (String(p) === config.FLEET_BASE ? ['data', 'gateway-home'] : [])) as any);
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runUninstall(['--yes']);

    const rmCalls = vi.mocked(fs.rmSync).mock.calls.map(c => c[0].toString());
    expect(rmCalls).toContain(config.GATEWAY_DIR);
    expect(rmCalls).toContain(path.join(config.getProviderInstallConfig('claude').configDir, 'skills', 'fleet-gateway-setup'));
    expect(rmCalls).not.toContain(config.GATEWAY_HOME_DIR);
    const out = consoleSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(out).toContain(`${config.GATEWAY_HOME_DIR}: fleet-gateway settings and signing keys (kept;`);
  });

  it('removes only the shipped PM agent files for claude PM uninstall, never the agents folder', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { claude: { skill: 'all' } }
    }));
    const agentsDir = config.getProviderInstallConfig('claude').agentsDir!;

    await runUninstall(['--skill', 'pm', '--yes']);

    const rmCalls = vi.mocked(fs.rmSync).mock.calls.map(c => c[0].toString());
    expect(rmCalls).toContain(path.join(agentsDir, 'doer.md'));
    expect(rmCalls).toContain(path.join(agentsDir, '_shared', 'role-rules.md'));
    expect(rmCalls).toContain(path.join(agentsDir, 'schemas', 'verdict.json'));
    // ~/.claude/agents also holds the user's own agents: it is never removed.
    expect(rmCalls).not.toContain(agentsDir);
    expect(rmCalls.filter(p => p.startsWith(agentsDir + path.sep))).toHaveLength(3);
  });

  it('removes PM agent records for all uninstalled providers on full uninstall', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { claude: { skill: 'all' }, agy: { skill: 'pm' } },
    }));
    vi.spyOn(fs, 'existsSync').mockImplementation(p => !isSupervisorRegistrationPath(p));

    await runUninstall(['--yes']);

    const rmCalls = vi.mocked(fs.rmSync).mock.calls.map(c => c[0]);
    expect(rmCalls).toContain(install.agentInstallRecordPath('claude'));
    expect(rmCalls).toContain(install.agentInstallRecordPath('agy'));
  });

  it('clears only the selected PM agent record, even if its agents directory is already missing', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { claude: { skill: 'all' }, agy: { skill: 'all' } },
    }));
    const agentsDir = config.getProviderInstallConfig('claude').agentsDir;
    vi.spyOn(fs, 'existsSync').mockImplementation(p => p !== agentsDir && !isSupervisorRegistrationPath(p));
    const claudeRecord = install.agentInstallRecordPath('claude');
    const agyRecord = install.agentInstallRecordPath('agy');

    await runUninstall(['--yes', '--llm', 'claude', '--skill', 'pm', '--dry-run']);
    expect(fs.rmSync).not.toHaveBeenCalled();

    await runUninstall(['--yes', '--llm', 'claude', '--skill', 'fleet']);
    const rmCalls = () => vi.mocked(fs.rmSync).mock.calls.map(c => c[0]);
    expect(rmCalls()).not.toContain(claudeRecord);
    expect(rmCalls()).not.toContain(agyRecord);

    await runUninstall(['--yes', '--llm', 'claude', '--skill', 'pm']);
    expect(rmCalls()).toContain(claudeRecord);
    expect(rmCalls()).not.toContain(agyRecord);
  });

  it('removes an emptied _shared/ or schemas/ subfolder but keeps one with user files', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { claude: { skill: 'all' } }
    }));
    const agentsDir = config.getProviderInstallConfig('claude').agentsDir!;
    const schemasDir = path.join(agentsDir, 'schemas');
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: any) =>
      p.toString() === schemasDir ? ['my-schema.json'] : []) as any);

    await runUninstall(['--skill', 'pm', '--yes']);

    const rmdirCalls = vi.mocked(fs.rmdirSync).mock.calls.map(c => c[0].toString());
    expect(rmdirCalls).toContain(path.join(agentsDir, '_shared'));
    expect(rmdirCalls).not.toContain(schemasDir);
    expect(rmdirCalls).not.toContain(agentsDir);
  });

  it('removes the Codex role agents by their installed .toml names, never the agents folder', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { codex: { skill: 'pm' } }
    }));
    const agentsDir = config.getProviderInstallConfig('codex').agentsDir!;
    expect(agentsDir).toBe(path.join(path.dirname(config.getProviderInstallConfig('codex').settingsFile), 'agents'));

    await runUninstall(['--llm', 'codex', '--skill', 'pm', '--yes']);

    const rmCalls = vi.mocked(fs.rmSync).mock.calls.map(c => c[0].toString());
    expect(rmCalls).toContain(path.join(agentsDir, 'doer.toml'));
    expect(rmCalls).not.toContain(path.join(agentsDir, 'doer.md'));
    expect(rmCalls).toContain(path.join(agentsDir, '_shared', 'role-rules.md'));
    expect(rmCalls).toContain(path.join(agentsDir, 'schemas', 'verdict.json'));
    // ~/.codex/agents also holds the user's own Codex agents: it is never removed.
    expect(rmCalls).not.toContain(agentsDir);
  });

  it('does not remove agentsDir for providers with no agent files (copilot)', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { copilot: { skill: 'pm' } }
    }));

    await runUninstall(['--llm', 'copilot', '--skill', 'pm', '--yes']);

    const rmCalls = vi.mocked(fs.rmSync).mock.calls.map(c => c[0].toString());
    expect(rmCalls.some(p => p.endsWith('agents') || p.includes(`agents${path.sep}`))).toBe(false);
  });

  it('does not remove agentsDir when only fleet skills are requested', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
      providers: { claude: { skill: 'all' } }
    }));

    await runUninstall(['--skill', 'fleet', '--yes']);

    const rmCalls = vi.mocked(fs.rmSync).mock.calls.map(c => c[0].toString());
    expect(rmCalls.some(p => p.endsWith('agents'))).toBe(false);
  });

  describe('fleet-supervisor OS service removal and Kept section', () => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const unitDir = path.join(home, '.config', 'systemd', 'user');
    const plistPath = path.join(home, 'Library', 'LaunchAgents', 'com.apra-fleet.supervisor.plist');
    const wrapperBat = path.join(config.BIN_DIR, 'apra-fleet-supervisor-service.bat');
    const wrapperJs = path.join(config.BIN_DIR, 'apra-fleet-supervisor-service.js');
    const installedServeMjs = path.join(config.WORKFLOWS_DIR, 'fleet-sprint', 'bin', 'serve.mjs');
    const devServeMjs = '/path/to/apra-fleet/packages/apra-fleet-se/bin/serve.mjs';
    const MUTATING = new Set(['systemctl', 'launchctl', 'taskkill', FAKE_POWERSHELL]);

    function setPlatform(p: NodeJS.Platform) {
      Object.defineProperty(process, 'platform', { value: p, configurable: true });
    }

    afterEach(() => {
      Object.defineProperty(process, 'platform', origPlatform);
    });

    /** The read-only listing of supervisors that still run. */
    const isListing = (call: string[]) => call[0] === FAKE_POWERSHELL && Buffer.from(call.at(-1)!, 'base64').toString('utf16le').includes("Name='node.exe'");

    /** execFileSync calls as [cmd, ...args] arrays. */
    function execCalls(): string[][] {
      return vi.mocked(execFileSync).mock.calls.map(c => [String(c[0]), ...((c[1] as string[] | undefined) ?? [])]).filter(c => !isListing(c));
    }

    function mutatingCalls(): string[][] {
      return execCalls().filter(([cmd, ...args]) =>
        MUTATING.has(cmd) || (cmd === 'schtasks' && !args.includes('/Query')));
    }

    function callOrder(pred: (args: string[]) => boolean): number {
      const mock = vi.mocked(execFileSync).mock;
      const i = mock.calls.findIndex(c => pred([String(c[0]), ...((c[1] as string[] | undefined) ?? [])]));
      expect(i).toBeGreaterThanOrEqual(0);
      return mock.invocationCallOrder[i];
    }

    function rmOrder(p: string): number {
      const mock = vi.mocked(fs.rmSync).mock;
      const i = mock.calls.findIndex(c => c[0] === p);
      expect(i).toBeGreaterThanOrEqual(0);
      return mock.invocationCallOrder[i];
    }

    function unitText(execStart: string): string {
      return ['[Unit]', 'Description=Apra Fleet Sprint Supervisor', '', '[Service]', `ExecStart=${execStart}`, '', '[Install]', 'WantedBy=default.target', ''].join('\n');
    }

    function plistText(args: string[]): string {
      return [
        '<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0">', '<dict>',
        '    <key>Label</key>', '    <string>com.apra-fleet.supervisor</string>',
        '    <key>ProgramArguments</key>', '    <array>',
        ...args.map(a => `        <string>${a}</string>`),
        '    </array>', '</dict>', '</plist>', '',
      ].join('\n');
    }

    function taskXml(command: string, args: string): string {
      return `<?xml version="1.0" encoding="UTF-16"?>\n<Task version="1.2"><Actions Context="Author"><Exec><Command>${command}</Command><Arguments>${args}</Arguments></Exec></Actions></Task>`;
    }

    /**
     * Stateful fs: `files` maps an existing path to its content; every other
     * path exists unless it is a supervisor registration path or was removed.
     */
    function mockFs(files: Record<string, string>, opts: { topLevel?: string[]; workflowDirs?: string[]; listings?: Record<string, string[]> } = {}) {
      const removed = new Set<string>();
      vi.spyOn(fs, 'existsSync').mockImplementation((p: any) => {
        if (removed.has(p)) return false;
        if (p in files) return true;
        return !isSupervisorRegistrationPath(p);
      });
      vi.spyOn(fs, 'readFileSync').mockImplementation((p: any) => {
        if (p in files) return files[p];
        if (typeof p === 'string' && p.includes('.installed.json')) {
          return JSON.stringify({ version: '1.0.0', builtin: ['fleet-sprint', 'hello-world'] });
        }
        return JSON.stringify({ providers: { claude: { skill: 'all' } } });
      });
      vi.spyOn(fs, 'readdirSync').mockImplementation((p: any) => {
        if (p === config.WORKFLOWS_DIR) {
          return (opts.workflowDirs ?? ['fleet-sprint']).map(name => ({ name, isDirectory: () => true })) as any;
        }
        if (p === config.FLEET_BASE) return (opts.topLevel ?? []) as any;
        if (opts.listings && p in opts.listings) return opts.listings[p] as any;
        return [] as any;
      });
      vi.mocked(fs.rmSync).mockImplementation(((p: any) => { removed.add(p); }) as any);
      vi.mocked(fs.unlinkSync).mockImplementation(((p: any) => { removed.add(p); }) as any);
      return removed;
    }

    function mockExec(overrides: (cmd: string, args: string[]) => unknown) {
      vi.mocked(execFileSync).mockImplementation(((cmd: string, args?: readonly string[]) => {
        const out = overrides(cmd, [...(args ?? [])]);
        if (out !== undefined) return out as any;
        if (cmd === 'schtasks' && args?.includes('/Query')) throw new Error('ERROR: The system cannot find the file specified.');
        return '' as any;
      }) as any);
    }

    function logged(spy: ReturnType<typeof vi.spyOn>): string {
      return spy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    }

    it.each(['fleet-supervisor.service', 'apra-fleet-supervisor.service'])(
      'linux: disables --now, unlinks and daemon-reloads an installed-tree %s on full uninstall',
      async (unit) => {
        setPlatform('linux');
        const unitPath = path.join(unitDir, unit);
        const removed = mockFs({ [unitPath]: unitText(`/usr/bin/node ${installedServeMjs}`) });
        mockExec(() => undefined);
        const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        await runUninstall(['--yes']);

        expect(execCalls()).toContainEqual(['systemctl', '--user', 'disable', '--now', unit]);
        expect(removed.has(unitPath)).toBe(true);
        const disable = callOrder(a => a.join(' ') === `systemctl --user disable --now ${unit}`);
        const reload = callOrder(a => a.join(' ') === 'systemctl --user daemon-reload');
        expect(reload).toBeGreaterThan(disable);
        expect(logged(consoleSpy)).toContain(`  - Removing fleet-supervisor service registration: ${unit}`);
      },
    );

    it('linux: removes the v0.5 shape (BIN_DIR/apra-fleet supervisor) too', async () => {
      setPlatform('linux');
      const unitPath = path.join(unitDir, 'fleet-supervisor.service');
      const removed = mockFs({ [unitPath]: unitText(`${path.join(config.BIN_DIR, 'apra-fleet')} supervisor --managed-service`) });
      mockExec(() => undefined);
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      expect(execCalls()).toContainEqual(['systemctl', '--user', 'disable', '--now', 'fleet-supervisor.service']);
      expect(removed.has(unitPath)).toBe(true);
    });

    it('darwin: boots out com.apra-fleet.supervisor and unlinks its plist', async () => {
      setPlatform('darwin');
      const removed = mockFs({ [plistPath]: plistText([path.join(config.BIN_DIR, 'apra-fleet'), 'supervisor', '--managed-service']) });
      mockExec(() => undefined);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      const bootout = execCalls().filter(([cmd, sub]) => cmd === 'launchctl' && sub === 'bootout');
      expect(bootout).toHaveLength(1);
      expect(bootout[0][2]).toMatch(/^gui\/\d+\/com\.apra-fleet\.supervisor$/);
      expect(removed.has(plistPath)).toBe(true);
      expect(logged(consoleSpy)).toContain('  - Removing fleet-supervisor service registration: com.apra-fleet.supervisor');
    });

    describe('per-project supervisor instances', () => {
      const ID_OURS = '0123456789ab';
      const ID_OTHER = 'fedcba987654';
      const tools = { nodePath: '/usr/bin/node', bdPath: '/usr/bin/bd' };
      const installedArgv = (dir: string) => posixDefinitionArgv(tools, installedServeMjs, dir, 8787);
      const quoted = (argv: string[]) => argv.map(a => `"${a}"`).join(' ');

      it('linux: removes a per-project unit that runs the installed binary and keeps one that does not', async () => {
        setPlatform('linux');
        const ours = path.join(unitDir, `apra-fleet-supervisor-${ID_OURS}.service`);
        const other = path.join(unitDir, `apra-fleet-supervisor-${ID_OTHER}.service`);
        const removed = mockFs({
          [ours]: unitText(quoted(installedArgv('/home/user/My Proj'))),
          [other]: unitText(`/usr/bin/node ${devServeMjs} --beads-dir /home/user/x`),
        }, { listings: { [unitDir]: [path.basename(ours), path.basename(other), 'unrelated.service'] } });
        mockExec(() => undefined);
        const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        await runUninstall(['--yes']);

        expect(execCalls()).toContainEqual(['systemctl', '--user', 'disable', '--now', path.basename(ours)]);
        expect(removed.has(ours)).toBe(true);
        expect(removed.has(other)).toBe(false);
        expect(execCalls().some(c => c.includes(path.basename(other)))).toBe(false);
        expect(logged(consoleSpy)).toContain(`  - Removing fleet-supervisor service registration: ${path.basename(ours)}`);
        expect(logged(consoleSpy)).toContain(`fleet-supervisor service registration ${path.basename(other)}`);
      });

      it('darwin: removes a per-project plist that runs the installed binary and keeps one that does not', async () => {
        setPlatform('darwin');
        const agents = path.join(home, 'Library', 'LaunchAgents');
        const ours = path.join(agents, `com.apra-fleet.supervisor.${ID_OURS}.plist`);
        const other = path.join(agents, `com.apra-fleet.supervisor.${ID_OTHER}.plist`);
        const removed = mockFs({
          [ours]: plistText(installedArgv("/Users/user/My Proj &amp; x")),
          [other]: plistText(['/usr/local/bin/node', devServeMjs]),
        }, { listings: { [agents]: [path.basename(ours), path.basename(other), 'com.apra-fleet.server.plist'] } });
        mockExec(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => {});

        await runUninstall(['--yes']);

        const bootout = execCalls().filter(([cmd, sub]) => cmd === 'launchctl' && sub === 'bootout');
        expect(bootout.map(c => c[2])).toEqual([expect.stringMatching(new RegExp(`/com\\.apra-fleet\\.supervisor\\.${ID_OURS}$`))]);
        expect(removed.has(ours)).toBe(true);
        expect(removed.has(other)).toBe(false);
      });

      it('win32: deletes a per-project task whose launcher is in BIN_DIR, ending only its own processes and no tree (sprints are children)', async () => {
        setPlatform('win32');
        const bat = path.join(config.BIN_DIR, `apra-fleet-supervisor-${ID_OURS}.bat`);
        const js = path.join(config.BIN_DIR, `apra-fleet-supervisor-${ID_OURS}.js`);
        const removed = mockFs({ [bat]: '@echo off', [js]: '// launcher' }, { listings: { [config.BIN_DIR]: [path.basename(bat), path.basename(js), 'apra-fleet.exe'] } });
        mockExec((cmd, args) => {
          if (cmd === 'schtasks' && args.includes('/Query') && args.includes(`ApraFleetSupervisor-${ID_OURS}`)) {
            return taskXml('C:\\Windows\\System32\\wscript.exe', `//B //Nologo //E:JScript "${js}"`);
          }
          if (cmd === FAKE_POWERSHELL) return '5151\r\n';
          return undefined;
        });
        vi.spyOn(console, 'log').mockImplementation(() => {});

        await runUninstall(['--yes']);

        expect(execCalls()).toContainEqual(['schtasks', '/Delete', '/TN', `ApraFleetSupervisor-${ID_OURS}`, '/F']);
        expect(execCalls()).not.toContainEqual(['schtasks', '/Delete', '/TN', 'ApraFleetSupervisor', '/F']);
        expect(execCalls()).toContainEqual(['taskkill', '/F', '/PID', '5151']);
        expect(execCalls().some(c => c[0] === 'taskkill' && c.includes('/T'))).toBe(false);
        expect(removed.has(bat)).toBe(true);
        expect(removed.has(js)).toBe(true);
        // The process search names only this instance's wrapper and launcher.
        const ps = vi.mocked(execFileSync).mock.calls.find(c => c[0] === FAKE_POWERSHELL)!;
        const script = Buffer.from(String((ps[1] as string[]).at(-1)), 'base64').toString('utf16le');
        expect(script).toContain(path.basename(bat).toLowerCase());
        expect(script).not.toContain('apra-fleet-supervisor-service');
        expect(script).not.toContain('serve.mjs');
      });

      it.each(['linux', 'darwin'] as const)('%s: a running supervisor is asked to stop before its definition goes; one that is not ours is not asked', async (platform) => {
        setPlatform(platform);
        const dirOf = platform === 'linux' ? unitDir : path.join(home, 'Library', 'LaunchAgents');
        const file = (id: string) => path.join(dirOf, platform === 'linux' ? `apra-fleet-supervisor-${id}.service` : `com.apra-fleet.supervisor.${id}.plist`);
        const text = (argv: string[]) => (platform === 'linux' ? unitText(quoted(argv)) : plistText(argv.map(a => a.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))));
        const rec = (id: string, beadsDir: string, port: number) => ({ beadsDir, instance: id, port, createdAt: 'x' });
        const removed = mockFs({
          [file(ID_OURS)]: text(installedArgv('/p/ours')), [file(ID_OTHER)]: text(['/usr/bin/node', devServeMjs]),
          [supervisorRegistryPath()]: JSON.stringify({ version: 1, services: [rec(ID_OURS, '/p/ours', 8790), rec(ID_OTHER, '/p/other', 8791), rec('aaaaaaaaaaaa', '/p/stale', 8792)] }),
        }, { listings: { [dirOf]: [path.basename(file(ID_OURS)), path.basename(file(ID_OTHER))] } });
        mockExec(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const stop = vi.fn(async () => { expect(removed.has(file(ID_OURS))).toBe(false); return 'stopped' as const; });
        await stopOwnedSupervisors(stop);
        expect(stop.mock.calls).toEqual([[{ projectDir: '/p/ours', port: 8790 }]]);

        const asked: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (u: string) => { if (!removed.has(file(ID_OURS))) asked.push(String(u)); throw new Error('ECONNREFUSED'); }));
        try { await runUninstall(['--yes']); } finally { vi.unstubAllGlobals(); }
        expect(asked).toContain('http://127.0.0.1:8790/api/health');
        expect(asked).not.toContain('http://127.0.0.1:8791/api/health');
        expect(removed.has(file(ID_OURS))).toBe(true);
        expect(removed.has(file(ID_OTHER))).toBe(false);
      });

      it('nothing installed: no stopped mark is written', async () => {
        setPlatform('linux');
        mockFs({});
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
        mockExec(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        await runUninstall(['--yes']);
        expect(vi.mocked(fs.writeFileSync).mock.calls.filter(c => c[0] === STOPPED_MARKER_PATH)).toEqual([]);
      });

      it.each([false, true])('full uninstall: the stopped mark, then the supervisors, then the server; a refusal (%s) takes the mark back', async (refused) => {
        setPlatform('linux');
        vi.mocked(install.isApraFleetRunning).mockReturnValueOnce(true);
        const unit = path.join(unitDir, `apra-fleet-supervisor-${ID_OURS}.service`);
        const exe = path.join(config.BIN_DIR, 'apra-fleet.exe');
        const removed = mockFs({
          [unit]: unitText(quoted(installedArgv('/p/ours'))), ...(refused ? { [exe]: '' } : {}),
          [supervisorRegistryPath()]: JSON.stringify({ version: 1, services: [{ beadsDir: '/p/ours', instance: ID_OURS, port: 8790, createdAt: 'x' }] }),
        }, { listings: { [unitDir]: [path.basename(unit)] } });
        const steps: string[] = [];
        vi.mocked(fs.writeFileSync).mockImplementation(((f: string, t: string) => { if (f === STOPPED_MARKER_PATH) steps.push(`mark by ${JSON.parse(t).by}`); }) as any);
        mcpSvcMgr.stop.mockImplementationOnce(async () => { steps.push('server'); });
        mcpSvcMgr.unregister.mockImplementationOnce(async () => { steps.push('unregister'); });
        mockExec((_c, args) => (args.includes('command=') ? `/usr/bin/node ${installedServeMjs} --foreground --beads-dir /p/ours --port 8790` : undefined));
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        let alive = true;
        vi.spyOn(process, 'kill').mockImplementation(((pid: number) => { if (pid === 4711 && !alive) throw new Error('ESRCH'); return true; }) as any);
        vi.stubGlobal('fetch', vi.fn(async (u: string) => {
          if (!alive) throw new Error('ECONNREFUSED');
          if (String(u).endsWith('/shutdown')) { steps.push('supervisor'); alive = false; }
          return { ok: true, json: async () => ({ status: 'ok', pid: 4711 }) };
        }));
        try {
          const run = runUninstall(['--yes', '--force'], refused ? { platform: 'win32', probeLocked: () => Object.assign(new Error('x'), { code: 'EBUSY' }), sleep: () => {} } : {});
          if (refused) await expect(run).rejects.toThrow('exit'); else await run;
        } finally { vi.unstubAllGlobals(); }
        expect(steps).toEqual(['mark by apra-fleet uninstall', 'supervisor', 'server', ...(refused ? [] : ['unregister'])]);
        expect(removed.has(STOPPED_MARKER_PATH) || vi.mocked(fs.unlinkSync).mock.calls.some(c => c[0] === STOPPED_MARKER_PATH)).toBe(refused);
        const err = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
        if (refused) expect(err).toMatch(/supervisor for \/p\/ours was stopped above; start it again with: .*--beads-dir .*\/p\/ours/);
      });
    });

    it('darwin: a plist that exists but is not loaded is not a failure', async () => {
      setPlatform('darwin');
      const removed = mockFs({ [plistPath]: plistText(['/usr/local/bin/node', installedServeMjs]) });
      mockExec((cmd) => {
        if (cmd === 'launchctl') throw Object.assign(new Error('Boot-out failed: 3: No such process'), { status: 3 });
        return undefined;
      });
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      expect(removed.has(plistPath)).toBe(true);
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('win32: tree-kills the wrapper process, then deletes ApraFleetSupervisor and the wrapper', async () => {
      setPlatform('win32');
      const removed = mockFs({ [wrapperBat]: '@echo off', [wrapperJs]: '// launcher' });
      mockExec((cmd, args) => {
        if (cmd === 'schtasks' && args.includes('/Query')) {
          return taskXml('C:\\Windows\\System32\\wscript.exe', `//B //Nologo //E:JScript "${wrapperJs}"`);
        }
        if (cmd === FAKE_POWERSHELL) return '4242\r\n';
        return undefined;
      });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      expect(execCalls()).toContainEqual(['taskkill', '/F', '/T', '/PID', '4242']);
      expect(execCalls()).toContainEqual(['schtasks', '/Delete', '/TN', 'ApraFleetSupervisor', '/F']);
      const kill = callOrder(a => a[0] === 'taskkill');
      const del = callOrder(a => a[0] === 'schtasks' && a.includes('/Delete'));
      expect(kill).toBeLessThan(del);
      expect(removed.has(wrapperBat)).toBe(true);
      expect(logged(consoleSpy)).toContain('  - Removing fleet-supervisor service registration: ApraFleetSupervisor');
    });

    it('--skill workflows removes the supervisor unit before deleting workflows/fleet-sprint', async () => {
      setPlatform('linux');
      const unitPath = path.join(unitDir, 'fleet-supervisor.service');
      mockFs({ [unitPath]: unitText(`/usr/bin/node ${installedServeMjs}`) });
      mockExec(() => undefined);
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--skill', 'workflows', '--yes']);

      const disable = callOrder(a => a.join(' ') === 'systemctl --user disable --now fleet-supervisor.service');
      expect(disable).toBeLessThan(rmOrder(path.join(config.WORKFLOWS_DIR, 'fleet-sprint')));
      expect(vi.mocked(fs.unlinkSync)).toHaveBeenCalledWith(unitPath);
    });

    it('removing only a supervisor registration does not print "Nothing to remove"', async () => {
      setPlatform('linux');
      const unitPath = path.join(unitDir, 'fleet-supervisor.service');
      mockFs({ [unitPath]: unitText(`/usr/bin/node ${installedServeMjs}`) });
      // Nothing else is installed: only the unit exists.
      vi.spyOn(fs, 'existsSync').mockImplementation((p: any) => p === unitPath);
      mockExec(() => undefined);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--skill', 'workflows', '--yes']);

      expect(logged(consoleSpy)).toContain('Removing fleet-supervisor service registration: fleet-supervisor.service');
      expect(logged(consoleSpy)).not.toContain('Nothing to remove');
    });

    it.each(['linux', 'darwin', 'win32'] as const)('%s: --dry-run prints the planned removal and runs no mutating command', async (platform) => {
      setPlatform(platform);
      const files: Record<string, string> = platform === 'linux'
        ? { [path.join(unitDir, 'fleet-supervisor.service')]: unitText(`/usr/bin/node ${installedServeMjs}`) }
        : platform === 'darwin'
          ? { [plistPath]: plistText(['/usr/local/bin/node', installedServeMjs]) }
          : { [wrapperBat]: '@echo off' };
      mockFs(files);
      mockExec((cmd, args) => (cmd === 'schtasks' && args.includes('/Query')
        ? taskXml(wrapperBat, '') : undefined));
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--dry-run', '--yes']);

      expect(logged(consoleSpy)).toMatch(/ {2}- Removing fleet-supervisor service registration: (fleet-supervisor\.service|com\.apra-fleet\.supervisor|ApraFleetSupervisor)/);
      expect(mutatingCalls()).toEqual([]);
      expect(fs.unlinkSync).not.toHaveBeenCalled();
      expect(fs.rmSync).not.toHaveBeenCalled();
    });

    it.each(['linux', 'win32'] as const)('%s: a supervisor that runs without a registration is named with its pid, port and stop command, and not stopped', async (platform) => {
      setPlatform(platform);
      const listing = [`  41 /opt/node/bin/node ${installedServeMjs} --foreground --beads-dir /p --port 18790`, `42 vi ${installedServeMjs}`, `43 node ${devServeMjs} --port 1`].join('\n');
      mockExec((cmd, args) => (cmd === 'ps' && args.includes('-axww') ? listing : isListing([cmd, ...args]) ? listing : undefined));
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      const out = logged(consoleSpy);
      expect(out).toMatch(/supervisor of this install is still running: pid 41, port 18790\.\n.*curl(\.exe)? -X POST http:\/\/127\.0\.0\.1:18790\/api\/shutdown/);
      expect(out).not.toMatch(/pid 4[23]|not registered for auto-start/);
      expect(mutatingCalls()).toEqual([]);
    });

    it.each(['linux', 'darwin', 'win32'] as const)('%s: no supervisor registration -> no supervisor command and nothing extra printed', async (platform) => {
      setPlatform(platform);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await runUninstall(['--yes']);

      expect(mutatingCalls()).toEqual([]);
      expect(logged(consoleSpy)).not.toContain('fleet-supervisor service');
      expect(errSpy).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
    });

    it.each([
      ['linux', 'fleet-supervisor.service', 'Failed to disable unit: Access denied'],
      ['darwin', 'com.apra-fleet.supervisor', 'Boot-out failed: 5: Input/output error'],
      ['win32', 'ApraFleetSupervisor', 'ERROR: Access is denied.'],
    ] as const)('%s: a stop/remove failure on %s names it, prints one accurate final line and exits 1', async (platform, name, failure) => {
      setPlatform(platform);
      const files: Record<string, string> = platform === 'linux'
        ? { [path.join(unitDir, name)]: unitText(`/usr/bin/node ${installedServeMjs}`) }
        : platform === 'darwin'
          ? { [plistPath]: plistText(['/usr/local/bin/node', installedServeMjs]) }
          : { [wrapperBat]: '@echo off' };
      mockFs(files);
      mockExec((cmd, args) => {
        if (cmd === 'schtasks' && args.includes('/Query')) return taskXml(wrapperBat, '');
        if (platform === 'linux' && cmd === 'systemctl' && args.includes('disable')) throw new Error(failure);
        if (platform === 'darwin' && cmd === 'launchctl') throw Object.assign(new Error(failure), { status: 5 });
        if (platform === 'win32' && cmd === 'schtasks' && args.includes('/Delete')) throw Object.assign(new Error(failure), { status: 1 });
        return undefined;
      });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(runUninstall(['--yes'])).rejects.toThrow('exit');

      expect(process.exit).toHaveBeenCalledWith(1);
      const errors = logged(errSpy);
      expect(errors).toContain(name);
      expect(errors).toContain(failure);
      expect(errors).toContain('Uninstall incomplete');
      // No contradictory "complete" line before the "incomplete" one.
      expect(logged(consoleSpy)).not.toContain('Uninstall complete.');
    });

    it('a successful removal still ends with "Uninstall complete."', async () => {
      setPlatform('linux');
      mockFs({ [path.join(unitDir, 'fleet-supervisor.service')]: unitText(`/usr/bin/node ${installedServeMjs}`) });
      mockExec(() => undefined);
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await runUninstall(['--yes']);

      expect(logged(consoleSpy)).toContain('Uninstall complete.');
      expect(logged(errSpy)).not.toContain('Uninstall incomplete');
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('win32: a taskkill "not found" (process already gone) is not a failure', async () => {
      setPlatform('win32');
      const removed = mockFs({ [wrapperBat]: '@echo off' });
      mockExec((cmd, args) => {
        if (cmd === 'schtasks' && args.includes('/Query')) return taskXml(wrapperBat, '');
        if (cmd === FAKE_POWERSHELL) return '4242\r\n';
        if (cmd === 'taskkill') {
          throw Object.assign(new Error('ERROR: The process "4242" not found.'), { status: 128 });
        }
        return undefined;
      });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await runUninstall(['--yes']);

      expect(execCalls()).toContainEqual(['taskkill', '/F', '/T', '/PID', '4242']);
      expect(execCalls()).toContainEqual(['schtasks', '/Delete', '/TN', 'ApraFleetSupervisor', '/F']);
      expect(removed.has(wrapperBat)).toBe(true);
      expect(errSpy).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('win32: the process search matches only full paths under this user\'s BIN_DIR/WORKFLOWS_DIR, never a bare filename', async () => {
      setPlatform('win32');
      mockFs({ [wrapperBat]: '@echo off' });
      mockExec((cmd, args) => (cmd === 'schtasks' && args.includes('/Query') ? taskXml(wrapperBat, '') : undefined));
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      const ps = execCalls().filter(([cmd]) => cmd === FAKE_POWERSHELL);
      expect(ps).toHaveLength(1);
      const encoded = ps[0][ps[0].indexOf('-EncodedCommand') + 1];
      const script = Buffer.from(encoded, 'base64').toString('utf16le');
      const needles = [...script.matchAll(/\.Contains\('((?:[^']|'')*)'\)/g)].map(m => m[1].replace(/''/g, "'"));
      expect(needles).toEqual([wrapperBat, wrapperJs, installedServeMjs].map(p => p.toLowerCase()));
      for (const n of needles) expect(path.isAbsolute(n), `${n} is not a full path`).toBe(true);
      expect(needles).not.toContain('apra-fleet-supervisor-service.bat');
    });

    it.each([
      ['linux', 'apra-fleet-supervisor.service'],
      ['darwin', 'com.apra-fleet.supervisor'],
      ['win32', 'ApraFleetSupervisor'],
    ] as const)('%s: a known-name registration pointing at a dev checkout (%s) is kept, not removed, and listed in Kept', async (platform, name) => {
      setPlatform(platform);
      const files: Record<string, string> = platform === 'linux'
        ? { [path.join(unitDir, name)]: unitText(`/usr/bin/node ${devServeMjs}`) }
        : platform === 'darwin'
          ? { [plistPath]: plistText(['/usr/local/bin/node', devServeMjs]) }
          : {};
      const removed = mockFs(files);
      mockExec((cmd, args) => (cmd === 'schtasks' && args.includes('/Query')
        ? taskXml('node', devServeMjs) : undefined));
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      expect(mutatingCalls()).toEqual([]);
      for (const p of Object.keys(files)) expect(removed.has(p)).toBe(false);
      const out = logged(consoleSpy);
      expect(out).not.toContain('Removing fleet-supervisor service registration');
      const kept = out.slice(out.indexOf('Kept (intentionally):'));
      expect(out).toContain('Kept (intentionally):');
      expect(kept).toContain(`fleet-supervisor service registration ${name} (target: `);
      expect(kept).toContain(devServeMjs);
      expect(kept).toContain('not installed by apra-fleet, left in place');
    });

    it('full uninstall prints a Kept section naming fleet.key, data/, user workflows and leftovers; nothing remaining is unlisted', async () => {
      const topLevel = ['bin', 'hooks', 'scripts', 'node_modules', 'schemas', 'workflows', 'data', 'fleet.key', 'supervisor', 'settle-it'];
      const removed = mockFs({}, { topLevel, workflowDirs: ['fleet-sprint', 'hello-world', 'my-custom'] });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--yes']);

      const out = logged(consoleSpy);
      expect(out).toContain('Kept (intentionally):');
      const kept = out.slice(out.indexOf('Kept (intentionally):'));
      const keyPath = path.join(config.FLEET_BASE, 'fleet.key');
      expect(kept).toContain(`  - ${keyPath}: JWT signing key -- lives OUTSIDE data/`);
      expect(kept).toContain(`  - ${path.join(config.FLEET_BASE, 'data')}: registry, logs and credentials`);
      expect(kept).toContain(`  - ${config.WORKFLOWS_DIR}: user-authored workflows: my-custom`);
      expect(kept).toContain(`  - ${path.join(config.FLEET_BASE, 'supervisor')}: left in place`);
      expect(kept).toContain(`  - ${path.join(config.FLEET_BASE, 'settle-it')}: left in place`);
      // Falsifiable property: every top-level entry was removed or is listed.
      for (const name of topLevel) {
        const abs = path.join(config.FLEET_BASE, name);
        expect(removed.has(abs) || kept.includes(`  - ${abs}: `), `${name} neither removed nor listed`).toBe(true);
      }
    });

    it('--dry-run Kept section lists only what the plan leaves, without mutating anything', async () => {
      const topLevel = ['bin', 'hooks', 'scripts', 'node_modules', 'schemas', 'workflows', 'data', 'fleet.key', 'supervisor'];
      mockFs({}, { topLevel, workflowDirs: ['fleet-sprint'] });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--dry-run', '--yes']);

      const out = logged(consoleSpy);
      const kept = out.slice(out.indexOf('Kept (intentionally):'));
      expect(kept).toContain(path.join(config.FLEET_BASE, 'fleet.key'));
      expect(kept).toContain(path.join(config.FLEET_BASE, 'supervisor'));
      for (const gone of ['bin', 'hooks', 'scripts', 'node_modules', 'schemas', 'workflows']) {
        expect(kept).not.toContain(`  - ${path.join(config.FLEET_BASE, gone)}: `);
      }
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(fs.unlinkSync).not.toHaveBeenCalled();
    });

    it('partial uninstall (--llm) prints no Kept section', async () => {
      mockFs({}, { topLevel: ['data', 'fleet.key'] });
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--llm', 'claude', '--skill', 'pm', '--yes']);

      expect(logged(consoleSpy)).not.toContain('Kept (intentionally):');
    });

    it('leaves the MCP-server unregister path unchanged', async () => {
      await runUninstall(['--yes']);
      expect(mcpSvcMgr.unregister).toHaveBeenCalledTimes(1);
    });
  });

  it('aborts if apra-fleet server is running', async () => {
    vi.mocked(install.isApraFleetRunning).mockReturnValue(true);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    
    await expect(runUninstall(['--yes'])).rejects.toThrow('exit');
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('server is currently running'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(`    ${fleetCommand(['uninstall', '--force'])}\n`));
  });

  it('an unknown option names a help command that runs without PATH', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runUninstall(['--nope'])).rejects.toThrow('exit');
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(`run: ${fleetCommand(['uninstall', '--help'])}`));
  });

  describe('confirmation precedes every side effect', () => {
    beforeEach(() => { vi.mocked(install.isApraFleetRunning).mockReturnValue(false); });

    function answer(a: string) {
      (readline.createInterface as any).mockReturnValue({ question: vi.fn().mockResolvedValue(a), close: vi.fn() });
    }

    it('N without --force: nothing stopped, unregistered or removed, prints Aborted.', async () => {
      answer('n');
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runUninstall([])).rejects.toThrow('exit');

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Aborted.'));
      expect(mcpSvcMgr.unregister).not.toHaveBeenCalled();
      expect(mcpSvcMgr.stop).not.toHaveBeenCalled();
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(fs.unlinkSync).not.toHaveBeenCalled();
    });

    it('N with --force and a running server: stop and unregister are NOT called', async () => {
      vi.mocked(install.isApraFleetRunning).mockReturnValue(true);
      answer('n');
      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(runUninstall(['--force'])).rejects.toThrow('exit');

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Aborted.'));
      expect(mcpSvcMgr.stop).not.toHaveBeenCalled();
      expect(mcpSvcMgr.unregister).not.toHaveBeenCalled();
      expect(fs.rmSync).not.toHaveBeenCalled();
    });

    it('--force --yes with a running server still stops, then unregisters', async () => {
      vi.mocked(install.isApraFleetRunning).mockReturnValue(true);
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(['--force', '--yes']);

      expect(mcpSvcMgr.stop).toHaveBeenCalledTimes(1);
      expect(mcpSvcMgr.unregister).toHaveBeenCalledTimes(1);
      expect(mcpSvcMgr.stop.mock.invocationCallOrder[0]).toBeLessThan(mcpSvcMgr.unregister.mock.invocationCallOrder[0]);
    });

    it('input closed before an answer: aborts non-zero naming --yes, nothing stopped/unregistered/removed', async () => {
      vi.mocked(install.isApraFleetRunning).mockReturnValue(true);
      // REAL readline over a stream that ends without an answer: its question()
      // never settles on EOF, so a rejecting mock would not prove the fix.
      const actual = await vi.importActual<typeof import('node:readline/promises')>('node:readline/promises');
      const input = new PassThrough();
      (readline.createInterface as any).mockImplementation(() => actual.createInterface({ input, output: new PassThrough() }));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const run = runUninstall(['--force']);
      setImmediate(() => input.end());
      await expect(run).rejects.toThrow('exit');

      const errors = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(errors).toContain('--yes');
      expect(process.exit).toHaveBeenCalledWith(1);
      expect(mcpSvcMgr.stop).not.toHaveBeenCalled();
      expect(mcpSvcMgr.unregister).not.toHaveBeenCalled();
      expect(fs.rmSync).not.toHaveBeenCalled();
    });

    it.each([
      [['--llm', 'claude', '--yes']],
      [['--skill', 'pm', '--yes']],
    ])('partial uninstall %j leaves the service registered', async (args) => {
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await runUninstall(args);

      expect(mcpSvcMgr.unregister).not.toHaveBeenCalled();
    });
  });

  describe('Windows locked running exe and removal failures', () => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const origExecPath = Object.getOwnPropertyDescriptor(process, 'execPath')!;
    const exePath = path.join(config.BIN_DIR, 'apra-fleet.exe');
    const doltPath = path.join(config.BIN_DIR, 'dolt.exe');

    function setProcess(platform: NodeJS.Platform) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      Object.defineProperty(process, 'execPath', { value: exePath, configurable: true });
    }

    beforeEach(() => {
      vi.mocked(install.isApraFleetRunning).mockReturnValue(false);
      vi.spyOn(fs, 'readdirSync').mockImplementation(((p: any) => (
        p === config.BIN_DIR ? ['apra-fleet.exe', 'dolt.exe', 'other.dll'] : []
      )) as any);
      // The running exe is renamed aside, then stat'ed for its identity.
      vi.mocked(fs.renameSync).mockImplementation(() => {});
      vi.spyOn(fs, 'statSync').mockImplementation(((p: any) => (
        String(p).endsWith('.uninstalling') ? { size: 4242n, mtimeNs: 1_700_000_000_123_456_700n } : undefined
      )) as any);
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', origPlatform);
      Object.defineProperty(process, 'execPath', origExecPath);
    });

    function failing(failOn: Record<string, string>) {
      const removed: string[] = [];
      const remove = vi.fn((p: string) => {
        if (failOn[p]) throw Object.assign(new Error(`${failOn[p]}: ${p}`), { code: failOn[p] });
        removed.push(p);
      });
      return { remove, removed };
    }

    it('win32 + EPERM only on process.execPath: removes the rest, spawns a deferred delete, exits 0', async () => {
      setProcess('win32');
      const { remove, removed } = failing({ [exePath]: 'EPERM' });
      const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const consoleSpy = vi.spyOn(console, 'log');

      await runUninstall(['--yes'], { remove, startDeferredDelete, sleep: () => {} });

      for (const p of [doltPath, path.join(config.BIN_DIR, 'other.dll'), config.HOOKS_DIR, config.SCRIPTS_DIR]) {
        expect(removed).toContain(p);
      }
      expect(vi.mocked(fs.unlinkSync)).toHaveBeenCalledWith(path.join(config.FLEET_BASE, 'data', 'install-config.json'));
      expect(startDeferredDelete).toHaveBeenCalledTimes(1);
      const target = startDeferredDelete.mock.calls[0][0] as unknown as DeferredDeleteTarget;
      expect(target.pid).toBe(process.pid);
      expect(target.binDir).toBe(config.BIN_DIR);
      expect(path.isAbsolute(target.markerPath)).toBe(true);
      // The running exe was renamed to a unique name inside bin/ BEFORE the
      // launch, and the target is that moved file with its captured identity.
      expect(path.dirname(target.exePath)).toBe(config.BIN_DIR);
      expect(path.basename(target.exePath)).toMatch(new RegExp(`^apra-fleet\\.exe\\.${process.pid}-\\d+\\.uninstalling$`));
      expect(vi.mocked(fs.renameSync)).toHaveBeenCalledWith(exePath, target.exePath);
      expect(target.size).toBe(4242n);
      expect(target.lastWriteFileTime).toBe(unixNsToFileTime(1_700_000_000_123_456_700n));
      const script = deferredDeleteScript(target);
      expect(script).toContain(`Wait-Process -Id ${process.pid}`);
      expect(script).toContain(config.BIN_DIR);
      // The marker is written BEFORE the wait, so it proves the script really ran.
      expect(script.indexOf(target.markerPath)).toBeLessThan(script.indexOf('Wait-Process'));
      // ...and removed again at the very end.
      expect(script.lastIndexOf(target.markerPath)).toBeGreaterThan(script.indexOf('Remove-Item -LiteralPath $exe'));
      const out = consoleSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(out).toContain(exePath);
      // The hint deletes only the moved-aside file, never bin/ recursively:
      // after a chained reinstall bin/ is legitimately there.
      expect(out).toContain(`Remove-Item -LiteralPath '${target.exePath}' -Force`);
      expect(out).not.toContain('-Recurse');
      expect(errSpy).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
    });

    function runFailing(deferred: (...a: any[]) => any) {
      setProcess('win32');
      const { remove } = failing({ [exePath]: 'EPERM' });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const consoleSpy = vi.spyOn(console, 'log');
      return {
        run: () => runUninstall(['--yes'], { remove, startDeferredDelete: deferred as any, sleep: () => {} }),
        out: () => consoleSpy.mock.calls.map(c => c.join(' ')).join('\n'),
        err: () => errSpy.mock.calls.map(c => c.join(' ')).join('\n'),
      };
    }
    const manualCmd = () => `Remove-Item -LiteralPath '${config.BIN_DIR}' -Recurse -Force`;
    const keptBlock = (text: string) => (text.split('Kept (intentionally):')[1] ?? '').split(/\r?\n\r?\n/)[0];
    const BACKGROUND_LINE = 'a background process will delete that file';

    for (const [label, deferred] of [
      ['launch throws', () => { throw new Error('WMI launch failed'); }],
      ['non-zero ReturnValue (launcher throws)', () => { throw new Error('Win32_Process.Create failed with code 9'); }],
      ['marker never appears', () => ({ started: false, detail: 'no start marker' })],
    ] as Array<[string, () => unknown]>) {
      it(`win32 deferred delete not started (${label}): manual command, no background line, exit 1, bin reported once`, async () => {
        const h = runFailing(vi.fn(deferred));
        await expect(h.run()).rejects.toThrow('exit');
        expect(process.exit).toHaveBeenCalledWith(1);
        const all = h.out() + '\n' + h.err();
        expect(all).toContain(manualCmd());
        expect(all).not.toContain(BACKGROUND_LINE);
        expect(all).not.toContain('Uninstall complete.');
        expect(all).toContain('NOT removed');
        // bin/ is not repeated under the Kept section.
        const kept = keptBlock(h.out());
        expect(kept).not.toContain(config.BIN_DIR);
        // The moved-aside exe is put back: a failed uninstall never leaves
        // the install without its apra-fleet.exe.
        const renames = vi.mocked(fs.renameSync).mock.calls.map(c => [String(c[0]), String(c[1])]);
        expect(renames).toHaveLength(2);
        expect(renames[0][0]).toBe(exePath);
        expect(renames[1]).toEqual([renames[0][1], exePath]);
      });
    }

    it('win32 deferred delete started through the detached fallback: says WMI was not available and why, exit 0', async () => {
      const h = runFailing(vi.fn(() => ({ started: true, fallbackReason: 'Win32_Process.Create: Access denied' })));
      await h.run();
      expect(process.exit).not.toHaveBeenCalled();
      expect(h.out()).toContain(BACKGROUND_LINE);
      expect(h.out()).toContain('WMI was not available -- Win32_Process.Create: Access denied');
      expect(h.out()).toContain('Uninstall complete.');
      // Not put back: the background process deletes it.
      expect(vi.mocked(fs.renameSync)).toHaveBeenCalledTimes(1);
    });

    it('win32 deferred delete started: background line printed, exit 0, bin not repeated under Kept', async () => {
      const h = runFailing(vi.fn(() => ({ started: true })));
      await h.run();
      expect(process.exit).not.toHaveBeenCalled();
      expect(h.out()).toContain(BACKGROUND_LINE);
      expect(h.out()).not.toContain(manualCmd());
      expect(h.out()).toMatch(/Remove-Item -LiteralPath '[^']*apra-fleet\.exe\.\d+-\d+\.uninstalling' -Force/);
      expect(h.out()).toContain('Uninstall complete.');
      const kept = keptBlock(h.out());
      expect(kept).not.toContain(config.BIN_DIR);
    });

    it('win32: process.execPath in a different case / separator style still counts as the locked exe', async () => {
      setProcess('win32');
      // execPath's case can differ from the readdir join that names the failure.
      Object.defineProperty(process, 'execPath', { value: exePath.toUpperCase().replace(/\\/g, '/'), configurable: true });
      const { remove } = failing({ [exePath]: 'EPERM' });
      const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await runUninstall(['--yes'], { remove, startDeferredDelete, sleep: () => {} });

      expect(startDeferredDelete).toHaveBeenCalledTimes(1);
      expect(errSpy).not.toHaveBeenCalled();
      expect(process.exit).not.toHaveBeenCalled();
    });

    it('win32 + EPERM on a different BIN_DIR file: retried, reported, exit 1, the rest still removed', async () => {
      setProcess('win32');
      const { remove, removed } = failing({ [doltPath]: 'EPERM' });
      const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(runUninstall(['--yes'], { remove, startDeferredDelete, sleep: () => {} })).rejects.toThrow('exit');

      expect(remove.mock.calls.filter(c => c[0] === doltPath).length).toBeGreaterThan(1);
      expect(startDeferredDelete).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
      expect(errSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain(doltPath);
      for (const p of [exePath, config.HOOKS_DIR, config.SCRIPTS_DIR]) expect(removed).toContain(p);
    });

    it('win32: the running exe cannot be moved aside: NOT removed, manual command, exit 1, nothing launched', async () => {
      vi.mocked(fs.renameSync).mockImplementation(() => { throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' }); });
      const deferred = vi.fn(() => ({ started: true }));
      const h = runFailing(deferred);
      await expect(h.run()).rejects.toThrow('exit');
      expect(deferred).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
      const all = h.out() + '\n' + h.err();
      expect(all).toContain('NOT removed');
      expect(all).toContain(manualCmd());
      expect(all).not.toContain('Uninstall complete.');
    });

    describe('deferredDeleteScript never deletes a reinstall chained after the uninstall', () => {
      const target: DeferredDeleteTarget = {
        pid: 4321,
        binDir: "C:\\Users\\o'brien\\.apra-fleet\\bin",
        exePath: "C:\\Users\\o'brien\\.apra-fleet\\bin\\apra-fleet.exe.4321-1.uninstalling",
        size: 4242n,
        lastWriteFileTime: 133000000001234567n,
        markerPath: 'C:\\Temp\\m.started',
      };
      const script = deferredDeleteScript(target);

      it('has no recursive removal anywhere', () => {
        expect(script).not.toMatch(/-Recurse/i);
        expect(script).not.toMatch(/Delete\(\$bin,\s*\$true\)/i);
      });

      it('deletes only the moved-aside exe, and only while its size and last-write time match', () => {
        expect(script).toContain("$exe = 'C:\\Users\\o''brien\\.apra-fleet\\bin\\apra-fleet.exe.4321-1.uninstalling'");
        expect(script).toContain('$f.Length -ne 4242');
        expect(script).toContain('$f.LastWriteTimeUtc.ToFileTimeUtc() -ne 133000000001234567');
        // The identity check precedes the only Remove-Item of a bin/ file.
        expect(script.indexOf('ToFileTimeUtc()')).toBeLessThan(script.indexOf('Remove-Item -LiteralPath $exe'));
        const removes = script.split('\n').filter(l => /Remove-Item/.test(l));
        expect(removes).toHaveLength(2); // the exe, and the marker
        expect(removes.every(l => l.includes('$exe') || l.includes(target.markerPath))).toBe(true);
      });

      it('removes bin/ non-recursively and only while it is empty', () => {
        expect(script).toContain("$bin = 'C:\\Users\\o''brien\\.apra-fleet\\bin'");
        expect(script).toContain('[System.IO.Directory]::Delete($bin, $false)');
        expect(script.indexOf('Get-ChildItem -LiteralPath $bin')).toBeLessThan(script.indexOf('[System.IO.Directory]::Delete'));
      });

      it('unixNsToFileTime matches the Windows FILETIME epoch', () => {
        expect(unixNsToFileTime(0n)).toBe(116444736000000000n);
        expect(unixNsToFileTime(1_000_000_123n)).toBe(116444736010000001n);
      });
    });

    describe('installed exe held by ANOTHER process: refused before anything is removed', () => {
      // platform and removability come through UninstallDeps, so this runs on every host OS.
      const otherExec = path.join(os.tmpdir(), 'elsewhere', 'node.exe');
      const busy = (p: string) => Object.assign(new Error(`EBUSY: resource busy or locked, open '${p}'`), { code: 'EBUSY' });
      beforeEach(() => {
        Object.defineProperty(process, 'execPath', { value: otherExec, configurable: true });
      });

      function assertNothingRemoved(remove: ReturnType<typeof vi.fn>) {
        expect(remove).not.toHaveBeenCalled();
        expect(vi.mocked(fs.rmSync)).not.toHaveBeenCalled();
        // Only the stopped mark was written, and it was taken back.
        expect(vi.mocked(fs.writeFileSync).mock.calls.map(c => c[0])).toEqual([STOPPED_MARKER_PATH]);
        expect(vi.mocked(fs.unlinkSync).mock.calls).toEqual([[STOPPED_MARKER_PATH]]);
        // No supervisor service command (schtasks/taskkill/systemctl/launchctl), no claude CLI call.
        expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
        expect(vi.mocked(execSync)).not.toHaveBeenCalled();
        expect(mcpSvcMgr.unregister).not.toHaveBeenCalled();
      }

      it('win32 full uninstall: exits 1 naming the exe and the holder; no service, workflow, skill, hook, setting or BIN_DIR entry is touched', async () => {
        const probeLocked = vi.fn((p: string) => busy(p));
        const remove = vi.fn();
        const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
        const sleep = vi.fn();
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(runUninstall(['--yes'], { platform: 'win32', probeLocked, remove, startDeferredDelete, sleep })).rejects.toThrow('exit');

        expect(process.exit).toHaveBeenCalledWith(1);
        expect(probeLocked).toHaveBeenCalledWith(exePath);
        // Retried while a just-stopped process exits, then refused.
        expect(probeLocked).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);
        assertNothingRemoved(remove);
        expect(startDeferredDelete).not.toHaveBeenCalled();
        const err = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
        expect(err).toContain(exePath);
        expect(err).toContain('EBUSY');
        expect(err).toContain('Nothing was uninstalled');
        expect(err).toMatch(/server or fleet-sprint supervisor/);
        expect(err).toContain('/api/shutdown');
        expect(err).toContain('schtasks /End /TN ApraFleetSupervisor');
      });

      it('win32 --force with a running server: the server is stopped first, the refusal says how to bring it back', async () => {
        vi.mocked(install.isApraFleetRunning).mockReturnValue(true);
        const probeLocked = vi.fn((p: string) => busy(p));
        const remove = vi.fn();
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(runUninstall(['--yes', '--force'], { platform: 'win32', probeLocked, remove, sleep: () => {} })).rejects.toThrow('exit');

        expect(mcpSvcMgr.stop).toHaveBeenCalledTimes(1);
        // The probe runs AFTER the stop (the server's own handle is released by it).
        expect(mcpSvcMgr.stop.mock.invocationCallOrder[0]).toBeLessThan(probeLocked.mock.invocationCallOrder[0]);
        expect(process.exit).toHaveBeenCalledWith(1);
        assertNothingRemoved(remove);
        expect(errSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain(`bring it back with: ${fleetCommand(['start'])}`);
      });

      it('win32: a lock released while the stopped server exits is not a refusal -- the uninstall proceeds', async () => {
        let calls = 0;
        const probeLocked = vi.fn((p: string) => (++calls === 1 ? busy(p) : null));
        const { remove, removed } = failing({});
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await runUninstall(['--yes'], { platform: 'win32', probeLocked, remove, sleep: () => {} });

        expect(probeLocked).toHaveBeenCalledTimes(2);
        expect(process.exit).not.toHaveBeenCalled();
        for (const p of [exePath, doltPath, config.HOOKS_DIR, config.SCRIPTS_DIR]) expect(removed).toContain(p);
      });

      it('self-uninstall (the locked exe IS process.execPath): no refusal, the deferred delete still runs', async () => {
        Object.defineProperty(process, 'execPath', { value: exePath, configurable: true });
        const probeLocked = vi.fn((p: string) => busy(p));
        const { remove, removed } = failing({ [exePath]: 'EPERM' });
        const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await runUninstall(['--yes'], { platform: 'win32', probeLocked, remove, startDeferredDelete, sleep: () => {} });

        expect(probeLocked).not.toHaveBeenCalled();
        expect(startDeferredDelete).toHaveBeenCalledTimes(1);
        for (const p of [doltPath, config.HOOKS_DIR, config.SCRIPTS_DIR]) expect(removed).toContain(p);
        expect(mcpSvcMgr.unregister).toHaveBeenCalled();
        expect(errSpy).not.toHaveBeenCalled();
        expect(process.exit).not.toHaveBeenCalled();
      });

      it('self-uninstall while ANOTHER process runs the same exe: E-UNINSTALL-EXE-IN-USE naming its pid, nothing removed', async () => {
        Object.defineProperty(process, 'execPath', { value: exePath, configurable: true });
        const runningProcesses = vi.fn(() => [
          { pid: 4321, exePath: exePath.toUpperCase() },
          { pid: 999, exePath: path.join(os.tmpdir(), 'other', 'apra-fleet.exe') },
        ]);
        const remove = vi.fn();
        const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
        const sleep = vi.fn();
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(runUninstall(['--yes'], { platform: 'win32', runningProcesses, remove, startDeferredDelete, sleep })).rejects.toThrow('exit');

        expect(process.exit).toHaveBeenCalledWith(1);
        expect(runningProcesses).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);
        assertNothingRemoved(remove);
        expect(startDeferredDelete).not.toHaveBeenCalled();
        const err = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
        expect(err).toContain('E-UNINSTALL-EXE-IN-USE');
        expect(err).toContain('pid 4321');
        expect(err).not.toMatch(/\b999\b/);
        expect(err).toContain('Nothing was uninstalled');
      });

      it('self-uninstall: our own pid, our parent, other exes and unresolved paths do not block; a holder that exits does not either', async () => {
        Object.defineProperty(process, 'execPath', { value: exePath, configurable: true });
        let calls = 0;
        const runningProcesses = vi.fn(() => [
          { pid: process.pid, exePath },
          { pid: process.ppid, exePath },
          { pid: 999, exePath: path.join(os.tmpdir(), 'other', 'apra-fleet.exe') },
          { pid: 1000, exePath: null },
          ...(++calls === 1 ? [{ pid: 4321, exePath }] : []),
        ]);
        const { remove, removed } = failing({ [exePath]: 'EPERM' });
        const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await runUninstall(['--yes'], { platform: 'win32', runningProcesses, remove, startDeferredDelete, sleep: () => {} });

        expect(runningProcesses).toHaveBeenCalledTimes(2);
        expect(process.exit).not.toHaveBeenCalled();
        expect(startDeferredDelete).toHaveBeenCalledTimes(1);
        for (const p of [doltPath, config.HOOKS_DIR, config.SCRIPTS_DIR]) expect(removed).toContain(p);
      });

      it.each([
        ['linux', ['--yes']],
        ['win32', ['--yes', '--dry-run']],
        ['win32', ['--yes', '--llm', 'claude']],
      ] as const)('%s %j: the probe is not run (only a real full Windows uninstall decides removability)', async (platform, args) => {
        const probeLocked = vi.fn((p: string) => busy(p));
        await runUninstall([...args], { platform, probeLocked, remove: vi.fn(), startDeferredDelete: vi.fn(), sleep: () => {} }).catch(() => {});
        expect(probeLocked).not.toHaveBeenCalled();
      });
    });

    it.each(['EPERM', 'EIO'])('non-Windows %s on the exe: exit 1, other targets still removed, no deferred delete', async (code) => {
      setProcess('linux');
      const { remove, removed } = failing({ [exePath]: code });
      const startDeferredDelete = vi.fn((..._a: unknown[]) => ({ started: true }));
      vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(runUninstall(['--yes'], { remove, startDeferredDelete, sleep: () => {} })).rejects.toThrow('exit');

      expect(startDeferredDelete).not.toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(1);
      for (const p of [doltPath, config.HOOKS_DIR, config.SCRIPTS_DIR]) expect(removed).toContain(p);
    });
  });
});
