import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import { execSync, execFileSync } from 'node:child_process';
import { agentInstallRecordPath, runInstall, parseInstallLlms, _setSeaOverride, _setManifestOverride, MEMBER_INSTALL_NEXT_STEP } from '../src/cli/install.js';

// `apra-fleet install --llm a --llm b`: one install configures several LLM
// providers. Same sandbox as install-member.test.ts: os/fs/child_process are
// mocked (HOME is /mock/home, an in-memory file map), a stub service manager,
// so nothing real is registered or written.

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
vi.mock('../src/services/singleton.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/singleton.js')>()),
  isPortInUse: vi.fn().mockResolvedValue(false),
}));
const { modStep } = vi.hoisted(() => ({ modStep: { enabled: false } }));
vi.mock('../src/cli/claude-mod.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cli/claude-mod.js')>()),
  claudeModStepEnabled: () => modStep.enabled,
  installClaudeMod: () => ({ status: 'installed', dir: '/mock/home/.apra-fleet/claude-plugins/fleet-status' }),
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
const CLAUDE_JSON = `${HOME}/.claude.json`;
const CLAUDE_SETTINGS = `${HOME}/.claude/settings.json`;
const AGY_MCP = `${HOME}/.gemini/config/mcp_config.json`;
const AGY_SETTINGS = `${HOME}/.gemini/antigravity-cli/settings.json`;
const INSTALL_CONFIG = `${HOME}/.apra-fleet/data/install-config.json`;
const USER_SETTINGS = JSON.stringify({ permissions: { allow: ['Read(/x)'] }, theme: 'dark' }, null, 2);

let files: Map<string, string>;

function installMemFs() {
  files = new Map([[CLAUDE_SETTINGS, USER_SETTINGS]]);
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
  vi.mocked(fs.renameSync).mockImplementation(((from: any, to: any) => {
    const c = files.get(key(from));
    if (c !== undefined) { files.delete(key(from)); files.set(key(to), c); }
  }) as any);
  vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  vi.mocked(fs.mkdirSync).mockImplementation(() => undefined as any);
  vi.mocked(fs.chmodSync).mockImplementation(() => {});
  vi.mocked(fs.copyFileSync).mockImplementation(() => {});
  vi.mocked(fs.rmSync).mockImplementation(() => undefined);
}

const writtenPaths = () => vi.mocked(fs.writeFileSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/'));
const madeDirs = () => vi.mocked(fs.mkdirSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/'));
const removed = () => vi.mocked(fs.rmSync).mock.calls.map(c => String(c[0]).replace(/\\/g, '/'));
const out = () => vi.mocked(console.log).mock.calls.flat().join('\n').replace(/\\/g, '/');
const json = (p: string) => JSON.parse(files.get(p) ?? '{}');
const recordedProviders = () => Object.keys(json(INSTALL_CONFIG).providers ?? {}).sort();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(os.homedir).mockReturnValue(HOME);
  installMemFs();
  vi.mocked(execSync).mockImplementation((() => Buffer.from('')) as any);
  _setManifestOverride({
    version: '0.1.0', hooks: {}, scripts: {},
    // No skill files: SEA asset reads need a real SEA. The skill dirs are
    // still created (mkdirSync) per provider, which is what is asserted.
    skills: {}, fleetSkills: {}, agents: {},
  } as any);
  _setSeaOverride(true);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(execFileSync).mockImplementation(((cmd: string) => (String(cmd).endsWith('bd') ? 'bd version 1.3.0 (test)\n' : '')) as any);
  process.exitCode = undefined;
  modStep.enabled = false;
});

afterEach(() => {
  _setSeaOverride(null);
  _setManifestOverride(null);
  process.exitCode = undefined;
});

describe('parseInstallLlms', () => {
  it('reads every --llm, both forms and comma lists, in order, deduplicated; claude when none', () => {
    expect(parseInstallLlms([])).toEqual(['claude']);
    expect(parseInstallLlms(['--llm', 'codex'])).toEqual(['codex']);
    expect(parseInstallLlms(['--llm=agy'])).toEqual(['agy']);
    expect(parseInstallLlms(['--llm', 'claude', '--llm', 'agy'])).toEqual(['claude', 'agy']);
    expect(parseInstallLlms(['--llm=claude,agy', '--skill', 'none'])).toEqual(['claude', 'agy']);
    expect(parseInstallLlms(['--llm', 'agy', '--llm=agy,claude', '--llm', 'claude'])).toEqual(['agy', 'claude']);
  });
});

describe('install with several --llm providers', () => {
  it('warns and preserves the previous PM agents and record when no assets are available', async () => {
    const recordPath = agentInstallRecordPath('claude').replace(/\\/g, '/');
    const agentPath = `${HOME}/.claude/agents/old-role.md`;
    const previousRecord = '["old-role.md"]\n';
    files.set(recordPath, previousRecord);
    files.set(agentPath, 'old agent');

    await runInstall(['--transport', 'http', '--llm', 'claude', '--skill', 'pm']);

    expect(removed()).not.toContain(agentPath);
    expect(files.get(recordPath)).toBe(previousRecord);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('PM agent source not found'));
  });

  it('--llm claude --llm agy configures both: MCP entries, settings, skills, recorded providers and summary', async () => {
    await runInstall(['--transport', 'http', '--llm', 'claude', '--llm', 'agy']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(json(CLAUDE_JSON).mcpServers?.['apra-fleet']?.url).toBe('http://localhost:7523/mcp');
    expect(json(AGY_MCP).mcpServers?.['apra-fleet']?.url).toBe('http://localhost:7523/mcp');
    const w = writtenPaths();
    expect(w).toContain(AGY_SETTINGS);
    const made = madeDirs();
    for (const d of [`${HOME}/.claude/skills/fleet`, `${HOME}/.claude/skills/pm`,
      `${HOME}/.gemini/antigravity-cli/skills/fleet`, `${HOME}/.gemini/antigravity-cli/skills/pm`,
      `${HOME}/.claude/agents`, `${HOME}/.gemini/antigravity-cli/agents`]) {
      expect(made).toContain(d);
    }
    expect(recordedProviders()).toEqual(['agy', 'claude']);
    const o = out();
    expect(o).toContain('installed successfully for Claude, Antigravity.');
    expect(o).toMatch(/\n  Claude:\n    Settings:    \/mock\/home\/.claude\/settings.json/);
    expect(o).toMatch(/\n  Antigravity:\n    Settings:    \/mock\/home\/.gemini\/antigravity-cli\/settings.json/);
    expect(o).toContain('Run /mcp in Claude Code to load the server.');
    expect(o).toContain('Restart Antigravity to load the server.');
    // Shared steps run once.
    expect(mockSvcMgr.register).toHaveBeenCalledTimes(1);
    expect(o.match(/Installing binary/g)).toHaveLength(1);
  });

  it('the claude fleet-status mod result does not leak into the next provider: agy still gets its statusLine', async () => {
    modStep.enabled = true;
    await runInstall(['--transport', 'http', '--llm', 'claude', '--llm', 'agy', '--skill', 'none']);
    expect(json(AGY_SETTINGS).statusLine).toBeDefined();
    expect(out()).toContain('Claude mod:  fleet-status installed');
  });

  it('--llm=claude,agy (comma list) configures both', async () => {
    await runInstall(['--transport', 'http', '--llm=claude,agy', '--skill', 'none']);
    expect(json(CLAUDE_JSON).mcpServers?.['apra-fleet']).toBeDefined();
    expect(json(AGY_MCP).mcpServers?.['apra-fleet']).toBeDefined();
    expect(recordedProviders()).toEqual(['agy', 'claude']);
  });

  it('duplicates are configured once', async () => {
    await runInstall(['--transport', 'http', '--llm=agy,agy', '--llm', 'agy', '--skill', 'none']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(out().match(/Configuring Antigravity settings/g)).toHaveLength(1);
    expect(out()).toContain('installed successfully for Antigravity.');
    expect(recordedProviders()).toEqual(['agy']);
  });

  it('an unknown provider anywhere in the list is refused before anything is written', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    try {
      await expect(runInstall(['--transport', 'http', '--llm', 'claude', '--llm', 'bogus'])).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
      const err = vi.mocked(console.error).mock.calls.flat().join('\n');
      expect(err).toContain('Unsupported LLM provider "bogus". Supported: claude, codex, copilot, agy, opencode');
      expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
      expect(vi.mocked(fs.mkdirSync)).not.toHaveBeenCalled();
      expect(mockSvcMgr.register).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('a single --llm keeps the single-provider output: no provider blocks or step suffixes', async () => {
    await runInstall(['--transport', 'http', '--llm', 'agy']);
    const o = out();
    expect(o).toMatch(/Installing Apra Fleet \S+ for Antigravity\.\.\./);
    expect(o).toContain('installed successfully for Antigravity.');
    expect(o).toMatch(/\n  Scripts: {5}[^\n]*\n  Settings: {4}\/mock\/home\/.gemini\/antigravity-cli\/settings.json\n  Fleet Skill: /);
    expect(o).not.toMatch(/\(Antigravity\)\.\.\./);
    expect(o).not.toMatch(/\n  Antigravity:\n/);
    expect(json(CLAUDE_JSON).mcpServers?.['apra-fleet']).toBeUndefined();
    expect(recordedProviders()).toEqual(['agy']);
  });

  it('--member with two providers records both and writes no client config for either', async () => {
    await runInstall(['--transport', 'http', '--member', '--llm', 'claude', '--llm', 'agy']);
    expect(process.exitCode ?? 0).toBe(0);
    expect(recordedProviders()).toEqual(['agy', 'claude']);
    expect(files.get(CLAUDE_SETTINGS)).toBe(USER_SETTINGS);
    expect(files.has(CLAUDE_JSON) && json(CLAUDE_JSON).mcpServers?.['apra-fleet']).toBeFalsy();
    expect(files.has(AGY_MCP)).toBe(false);
    expect(files.has(AGY_SETTINGS)).toBe(false);
    expect(writtenPaths().filter(p => p.includes('/skills/'))).toEqual([]);
    const o = out();
    expect(o).toContain('installed successfully for Claude, Antigravity.');
    expect(o).toMatch(/\n  Claude:\n    Recorded only/);
    expect(o).toMatch(/\n  Antigravity:\n    Recorded only/);
    expect(o).toContain(MEMBER_INSTALL_NEXT_STEP);
    expect(o).not.toContain('Run /mcp');
    expect(mockSvcMgr.register).toHaveBeenCalledTimes(1);
  });

  it('reinstalling with only another provider keeps the first provider\'s client config', async () => {
    await runInstall(['--transport', 'http', '--llm', 'claude']);
    const claudeEntry = json(CLAUDE_JSON).mcpServers['apra-fleet'];
    const claudeSettings = files.get(CLAUDE_SETTINGS);
    vi.mocked(fs.rmSync).mockClear();
    vi.mocked(fs.writeFileSync).mockClear();
    await runInstall(['--transport', 'http', '--llm', 'agy']);
    // Nothing under ~/.claude was removed or cleared (skills, agents).
    expect(removed().filter(p => p.startsWith(`${HOME}/.claude/`))).toEqual([]);
    expect(json(CLAUDE_JSON).mcpServers['apra-fleet']).toEqual(claudeEntry);
    expect(files.get(CLAUDE_SETTINGS)).toBe(claudeSettings);
    expect(json(AGY_MCP).mcpServers?.['apra-fleet']).toBeDefined();
    expect(recordedProviders()).toEqual(['agy', 'claude']);
  });
});
