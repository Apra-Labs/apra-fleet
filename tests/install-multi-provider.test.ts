import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { parse as parseToml } from 'smol-toml';
import { runInstall } from '../src/cli/install.js';
import { RETIRED_PM_PERMISSIONS, retiredPmAssetPaths } from '../src/cli/retired-pm-assets.js';
import { normalizeCommandSurfaceOutput, readCommandSurfaceFixture } from './helpers/regression-command-surface.js';

vi.mock('node:os', () => ({
  default: {
    homedir: vi.fn(() => '/mock/home'),
    platform: vi.fn(() => 'linux'),
  }
}));
vi.mock('node:fs');
vi.mock('node:child_process');

/** The apra-fleet entry written to ~/.claude.json by the last install (atomically, via an owner-only temp file), with the file mode it was written with. */
function claudeHttpRegistration(): { entry: any; mode: unknown } {
  const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c => /[\\/]mock[\\/]home[\\/]\.\.claude\.json\.\d+\.[0-9a-f]+\.tmp$|[\\/]mock[\\/]home[\\/]\.claude\.json$/.test(c[0].toString()));
  expect(writes.length).toBeGreaterThan(0);
  const last = writes[writes.length - 1];
  return { entry: JSON.parse(String(last[1])).mcpServers['apra-fleet'], mode: (last[2] as any)?.mode };
}

/** The ~/.claude.json path the mocked fs holds. */
const claudeJsonPath = () => path.join('/mock/home', '.claude.json');

describe('runInstall multi-provider', () => {
  const mockHome = '/mock/home';
  const mockProjectRoot = '/mock/project';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    
    const fileState = new Map<string, string>();

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (fileState.has(ps)) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (fileState.has(ps)) return fileState.get(ps)!;
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
      return '';
    });

    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });

    vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  });

  it('install/upgrade prunes the leaked apra-fleet test project keys from ~/.claude.json, and only those', async () => {
    const mockOs = os as unknown as { tmpdir?: () => string };
    mockOs.tmpdir = vi.fn(() => '/mock/tmp');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const kept = {
        '/mock/tmp/unrelated-project': { hasTrustDialogAccepted: true },
        '/srv/work/apra-fleet-bootstrap-gate-repo': { allowedTools: ['Bash'] },
      };
      vi.mocked(fs.writeFileSync)(claudeJsonPath(), JSON.stringify({
        numStartups: 5,
        projects: {
          ...kept,
          '/mock/tmp/apra-fleet-regmember-compose-Ab12Cd': { hasTrustDialogAccepted: true },
          '/mock/tmp/apra-fleet-bootstrap-gate-Ef34Gh': { hasTrustDialogAccepted: true },
        },
      }));
      vi.mocked(fs.writeFileSync).mockClear();

      await runInstall([]);

      const after = JSON.parse(String(vi.mocked(fs.readFileSync)(claudeJsonPath())));
      expect(after.projects).toEqual(kept);
      expect(after.numStartups).toBe(5);
      expect(log.mock.calls.map(c => String(c[0])).some(m => /removed 2 leaked apra-fleet test project entries/.test(m))).toBe(true);
    } finally {
      log.mockRestore();
      delete mockOs.tmpdir;
    }
  });

  it('installs for Claude by default', async () => {
    await runInstall([]);
    
    // Check if Claude paths are used
    const claudeSettings = path.join(mockHome, '.claude', 'settings.json');
    expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(
      expect.stringContaining(claudeSettings),
      expect.any(String)
    );

    // The http registration is written to ~/.claude.json directly (the secret
    // header must never ride in argv), owner-only
    const reg = claudeHttpRegistration();
    expect(reg.entry).toMatchObject({ type: 'http', url: 'http://localhost:7523/mcp' });
    expect(reg.mode).toBe(0o600);
    expect(vi.mocked(execSync).mock.calls.some(c => c[0].toString().includes('claude mcp add'))).toBe(false);
  });

  it('tells the user to restart open LLM CLI sessions when it created the secret / rewrote a registration, and not on an unchanged re-run', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const restartNote = () => logSpy.mock.calls.map(c => c.join(' ')).join('\n').includes('Restart every open LLM CLI session');
    try {
      await runInstall([]); // fresh: secret created, registration written
      expect(restartNote()).toBe(true);
      logSpy.mockClear();
      await runInstall([]); // same secret, same registration bytes
      expect(restartNote()).toBe(false);
      // Claude Code re-saved the file: other keys, different key order and formatting, no trailing newline -> no note
      const claudeJson = claudeJsonPath();
      const saved = JSON.parse(String(vi.mocked(fs.readFileSync)(claudeJson)));
      const entry = saved.mcpServers['apra-fleet'];
      vi.mocked(fs.writeFileSync)(claudeJson, JSON.stringify({ numStartups: 9, mcpServers: { 'apra-fleet': { headers: entry.headers, url: entry.url, type: entry.type } } }));
      logSpy.mockClear();
      await runInstall([]);
      expect(restartNote()).toBe(false);
      // a header-less local-scope entry (hand-run `claude mcp add` without --scope) is rewritten -> note again
      const cfg = JSON.parse(String(vi.mocked(fs.readFileSync)(claudeJson)));
      cfg.projects = { '/mock/repo': { mcpServers: { 'apra-fleet': { type: 'http', url: 'http://localhost:7523/mcp' } } } };
      vi.mocked(fs.writeFileSync)(claudeJson, JSON.stringify(cfg));
      logSpy.mockClear();
      await runInstall([]);
      expect(restartNote()).toBe(true);
      const after = JSON.parse(String(vi.mocked(fs.readFileSync)(claudeJson)));
      expect(after.projects['/mock/repo'].mcpServers['apra-fleet'].headers['X-Apra-Fleet-Member-Secret']).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('a stdio install that only created the secret prints no restart note (stdio is not gated)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runInstall(['--transport', 'stdio']);
      expect(logSpy.mock.calls.map(c => c.join(' ')).join('\n')).not.toContain('Restart every open LLM CLI session');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('degrades gracefully (warns, does not throw, does not run claude mcp add) when the claude CLI is not on PATH (stdio registration)', async () => {
    vi.mocked(execSync).mockImplementation((cmd: any) => {
      const cmdStr = cmd.toString();
      if (cmdStr.includes('where claude') || cmdStr === 'command -v claude') {
        throw new Error('command not found');
      }
      return Buffer.from('');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(runInstall(['--transport', 'stdio'])).resolves.not.toThrow();

    // Never attempted to actually register or remove the MCP server
    const claudeMcpCalls = vi.mocked(execSync).mock.calls.filter(c => c[0].toString().includes('claude mcp'));
    expect(claudeMcpCalls).toHaveLength(0);

    // Warned clearly instead of crashing silently or swallowing the gap
    expect(warnSpy.mock.calls.some(c => c.join(' ').includes("'claude' CLI was not found on PATH"))).toBe(true);

    // Install still completed the rest of its steps (e.g. Claude settings written)
    const claudeSettings = path.join(mockHome, '.claude', 'settings.json');
    expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(
      expect.stringContaining(claudeSettings),
      expect.any(String)
    );

    warnSpy.mockRestore();
    // Restore the default no-throw implementation -- beforeEach only calls
    // clearAllMocks() (clears call history), not resetAllMocks(), so a
    // custom mockImplementation set here would otherwise leak into every
    // later test in this file.
    vi.mocked(execSync).mockImplementation(() => Buffer.from(''));
  });

  it('installs for Codex when --llm codex is passed', async () => {
    await runInstall(['--llm', 'codex']);
    
    // Check if Codex paths are used
    const codexConfig = path.join(mockHome, '.codex', 'config.toml');
    expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(
      expect.stringContaining(codexConfig),
      expect.any(String)
    );

    // Should have written to Codex config with [mcp_servers.apra-fleet]
    const codexWrite = vi.mocked(fs.writeFileSync).mock.calls.filter(c => c[0].toString().includes(codexConfig)).at(-1);
    expect(codexWrite).toBeDefined();
    expect(codexWrite![1].toString()).toMatch(/\[mcp_servers\.apra-fleet\]/);
    expect(parseToml(codexWrite![1].toString())).not.toHaveProperty('permissions');
  });

  it.each([
    { name: 'legacy allow-list only', legacy: '[permissions]\nallow = ["Agent(*)", "tracker_*"]\n', profile: '' },
    { name: 'legacy allow-list and user profile', legacy: '[permissions]\nallow = ["Agent(*)"]\n', profile: '[permissions.myprofile]\nnetwork = { enabled = true }\n' },
    { name: 'user profile only', legacy: '', profile: '[permissions.myprofile]\nnetwork = { enabled = true }\n' },
  ])('installs for Codex with $name in config.toml', async ({ legacy, profile }) => {
    const codexConfig = path.join(mockHome, '.codex', 'config.toml');
    const userConfig = 'model = "my-model"\n' + profile;
    vi.mocked(fs.writeFileSync)(codexConfig, 'model = "my-model"\n' + legacy + profile);
    vi.mocked(fs.writeFileSync).mockClear();

    await runInstall(['--llm', 'codex']);

    const codexWrite = vi.mocked(fs.writeFileSync).mock.calls.filter(c => c[0].toString() === codexConfig).at(-1);
    expect(codexWrite).toBeDefined();
    const parsed = parseToml(codexWrite![1].toString());
    const expected = parseToml(userConfig);
    expect(parsed.model).toBe(expected.model);
    expect(parsed.permissions).toEqual(expected.permissions);
  });

  it('installs for Copilot when --llm copilot is passed', async () => {
    await runInstall(['--llm', 'copilot']);
    
    // Check if Copilot paths are used
    const copilotSettings = path.join(mockHome, '.copilot', 'settings.json');
    expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(
      expect.stringContaining(copilotSettings),
      expect.any(String)
    );

    // Should have written to Copilot settings
    const copilotWrite = vi.mocked(fs.writeFileSync).mock.calls.filter(c => c[0].toString().includes(copilotSettings)).at(-1);
    expect(copilotWrite).toBeDefined();
    expect(copilotWrite![1].toString()).toContain('apra-fleet');
  });

  it('errors on unsupported provider', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--llm=unsupported'])).rejects.toThrow('exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    exitSpy.mockRestore();
  });

  it('errors on unsupported provider via space form (--llm badprovider)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--llm', 'badprovider'])).rejects.toThrow('exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    exitSpy.mockRestore();
  });

  it('accepts --llm=codex (equals form) and writes to ~/.codex/config.toml', async () => {
    await runInstall(['--llm=codex']);

    const codexConfig = path.join(mockHome, '.codex', 'config.toml');
    expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(
      expect.stringContaining(codexConfig),
      expect.any(String)
    );
  });

  it('creates configDir for each provider via mkdirSync', async () => {
    for (const [llm, dir] of [
      ['claude', path.join(mockHome, '.claude')],
      ['codex', path.join(mockHome, '.codex')],
      ['copilot', path.join(mockHome, '.copilot')],
    ] as [string, string][]) {
      vi.clearAllMocks();
      vi.mocked(os.homedir).mockReturnValue(mockHome);

      const fileState = new Map<string, string>();
      vi.mocked(fs.existsSync).mockImplementation((p: any) => {
        const ps = p.toString();
        if (ps.includes('version.json')) return true;
        if (ps.includes('hooks-config.json')) return true;
        if (fileState.has(ps)) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const ps = p.toString();
        if (fileState.has(ps)) return fileState.get(ps)!;
        if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
        if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
        return '';
      });
      vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
        fileState.set(p.toString(), content.toString());
      });
      vi.mocked(fs.readdirSync).mockReturnValue([] as any);

      await runInstall(['--llm', llm]);

      expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
        expect.stringContaining(dir),
        expect.objectContaining({ recursive: true })
      );
    }
  });

  it('Claude MCP registration uses --scope user flag', async () => {
    await runInstall(['--transport', 'stdio']);

    const calls = vi.mocked(execSync).mock.calls.map(c => c[0].toString());
    const addCall = calls.find(c => c.includes('claude mcp add'));
    expect(addCall).toBeDefined();
    expect(addCall).toContain('--scope user');
  });

  it('Codex MCP registration writes [mcp_servers.apra-fleet] TOML section', async () => {
        await runInstall(['--llm', 'codex']);

        const codexConfig = path.join(mockHome, '.codex', 'config.toml');
        const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
          c[0].toString().includes(codexConfig)
        );
        expect(writes.length).toBeGreaterThan(0);
        const lastWrite = writes.at(-1)![1].toString();
        expect(lastWrite).toMatch(/\[mcp_servers\.apra-fleet\]/);
        expect(lastWrite).toMatch(/command\s*=/);
      });

  it('installs skills to Codex directory when --skill --llm codex is passed', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    await runInstall(['--skill', '--llm', 'codex']);

    const codexSkillsDir = path.join(mockHome, '.codex', 'skills', 'pm');
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(codexSkillsDir),
      expect.any(Object)
    );

    expect(vi.mocked(fs.copyFileSync)).toHaveBeenCalledWith(
      expect.stringContaining('SKILL.md'),
      expect.stringContaining(codexSkillsDir)
    );
  });

  it('Copilot permissions include the provider-specific skill path', async () => {
    await runInstall(['--llm', 'copilot']);

    const copilotSettings = path.join(mockHome, '.copilot', 'settings.json');
    const copilotWrite = vi.mocked(fs.writeFileSync).mock.calls.filter(c => c[0].toString() === copilotSettings).at(-1);
    expect(copilotWrite).toBeDefined();
    const settings = JSON.parse(copilotWrite![1].toString());
    const skillsDir = path.join(mockHome, '.copilot', 'skills', 'pm').replace(/\\/g, '/');
    expect(settings.permissions.allow).toContain(`Read(${skillsDir}/**)`);
  });

  it('writes defaultModel for Claude (bare "sonnet" alias) to settings.json', async () => {
    await runInstall([]);

    const claudeSettings = path.join(mockHome, '.claude', 'settings.json');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(claudeSettings)
    );
    expect(writes.length).toBeGreaterThan(0);
    // Find the write that contains defaultModel
    const defaultModelWrite = writes.find(c => c[1].toString().includes('"defaultModel"'));
    expect(defaultModelWrite).toBeDefined();
    const parsed = JSON.parse(defaultModelWrite![1].toString());
    // "sonnet" auto-resolves to the current generation (confirmed via `claude --settings`
    // and `claude --help`) instead of a pinned dated ID that goes stale on each release.
    expect(parsed.defaultModel).toBe('sonnet');
  });

  it('writes defaultModel for Codex (gpt-5.4) to config.toml', async () => {
    await runInstall(['--llm', 'codex']);

    const codexConfig = path.join(mockHome, '.codex', 'config.toml');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(codexConfig)
    );
    expect(writes.length).toBeGreaterThan(0);
    const defaultModelWrite = writes.find(c => c[1].toString().includes('defaultModel'));
    expect(defaultModelWrite).toBeDefined();
    expect(defaultModelWrite![1].toString()).toContain('gpt-5.4');
  });

  it('Codex config.toml is valid TOML (HTTP transport, url key)', async () => {
    await runInstall(['--llm', 'codex']);

    const codexConfig = path.join(mockHome, '.codex', 'config.toml');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(codexConfig)
    );
    expect(writes.length).toBeGreaterThan(0);
    const finalContent = writes.at(-1)![1].toString();

    // Regression guard for #115: no bare/backslash-prefixed scalars.
    expect(finalContent).not.toMatch(/=\s*\\/);
    expect(finalContent).toMatch(/defaultModel\s*=\s*"gpt-5\.4"/);

    // Parsing back with smol-toml must succeed and round-trip.
    const parsed = parseToml(finalContent) as any;
    expect(parsed.defaultModel).toBe('gpt-5.4');
    // HTTP transport: url key, no command/args.
    expect(typeof parsed.mcp_servers['apra-fleet'].url).toBe('string');
    expect(parsed.mcp_servers['apra-fleet'].url).toContain('/mcp');
  });

  it('Codex config.toml is valid TOML — command/args for stdio transport (#115)', async () => {
    await runInstall(['--llm', 'codex', '--transport', 'stdio']);

    const codexConfig = path.join(mockHome, '.codex', 'config.toml');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(codexConfig)
    );
    expect(writes.length).toBeGreaterThan(0);
    const finalContent = writes.at(-1)![1].toString();

    // Regression guard for #115: no bare/backslash-prefixed scalars like `model = \gpt-5.3-codex`.
    // Every `key = value` scalar must either be quoted, a boolean, a number, a table, or an array.
    expect(finalContent).not.toMatch(/=\s*\\/);
    expect(finalContent).toMatch(/defaultModel\s*=\s*"gpt-5\.4"/);

    // Parsing back with smol-toml must succeed and round-trip defaultModel.
    const parsed = parseToml(finalContent) as any;
    expect(parsed.defaultModel).toBe('gpt-5.4');
    // stdio transport: mcp_servers.apra-fleet.command should be a plain string (proper TOML string literal).
    expect(typeof parsed.mcp_servers['apra-fleet'].command).toBe('string');
    expect(Array.isArray(parsed.mcp_servers['apra-fleet'].args)).toBe(true);
  });

  it('writes defaultModel for Copilot (claude-sonnet-4-5) to settings.json', async () => {
    await runInstall(['--llm', 'copilot']);

    const copilotSettings = path.join(mockHome, '.copilot', 'settings.json');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(copilotSettings)
    );
    expect(writes.length).toBeGreaterThan(0);
    const defaultModelWrite = writes.find(c => c[1].toString().includes('"defaultModel"'));
    expect(defaultModelWrite).toBeDefined();
    const parsed = JSON.parse(defaultModelWrite![1].toString());
    expect(parsed.defaultModel).toBe('claude-sonnet-4-5');
  });

  // --skill flag value tests

  it('--skill alone (no value) installs both fleet and pm skills', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    await runInstall(['--skill']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(fleetSkillsDir),
      expect.any(Object)
    );
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(pmSkillsDir),
      expect.any(Object)
    );
  });

  it('--skill all installs both fleet and pm skills', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    await runInstall(['--skill', 'all']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(fleetSkillsDir),
      expect.any(Object)
    );
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(pmSkillsDir),
      expect.any(Object)
    );
  });

  it('--skill fleet installs only fleet skill, not pm', async () => {
    await runInstall(['--skill', 'fleet']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');

    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(fleetSkillsDir),
      expect.any(Object)
    );
    const pmMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(pmSkillsDir)
    );
    expect(pmMkdir).toBeUndefined();
  });

  it('--skill pm installs both fleet and pm skills (fleet is a pm dependency)', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    await runInstall(['--skill', 'pm']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(fleetSkillsDir),
      expect.any(Object)
    );
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(pmSkillsDir),
      expect.any(Object)
    );
  });

  it('--skill=fleet (equals form) installs only fleet skill', async () => {
    await runInstall(['--skill=fleet']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(fleetSkillsDir),
      expect.any(Object)
    );
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    const pmMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(pmSkillsDir)
    );
    expect(pmMkdir).toBeUndefined();
  });

  it('--skill=pm (equals form) installs both fleet and pm skills', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    await runInstall(['--skill=pm']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(fleetSkillsDir),
      expect.any(Object)
    );
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(pmSkillsDir),
      expect.any(Object)
    );
  });

  it('--skill=invalid exits with error', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--skill=invalid'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    exitSpy.mockRestore();
  });

  it('bare install (no flags) defaults to all — installs fleet + pm skills', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    await runInstall([]);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(fleetSkillsDir),
      expect.any(Object)
    );
    expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(
      expect.stringContaining(pmSkillsDir),
      expect.any(Object)
    );
  });

  it('--skill none skips both fleet and pm skills', async () => {
    await runInstall(['--skill', 'none']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    const fleetMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(fleetSkillsDir)
    );
    const pmMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(pmSkillsDir)
    );
    expect(fleetMkdir).toBeUndefined();
    expect(pmMkdir).toBeUndefined();
  });

  it('--skill=none (equals form) skips both fleet and pm skills', async () => {
    await runInstall(['--skill=none']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    const fleetMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(fleetSkillsDir)
    );
    const pmMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(pmSkillsDir)
    );
    expect(fleetMkdir).toBeUndefined();
    expect(pmMkdir).toBeUndefined();
  });

  it('--no-skill skips both fleet and pm skills', async () => {
    await runInstall(['--no-skill']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');
    const fleetMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(fleetSkillsDir)
    );
    const pmMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
      c[0].toString().includes(pmSkillsDir)
    );
    expect(fleetMkdir).toBeUndefined();
    expect(pmMkdir).toBeUndefined();
  });

  // --help / -h guard tests (#142)

  it('--help prints usage and exits 0 with no side effects', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(runInstall(['--help'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(logSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain('apra-fleet install');
    // No file writes should have occurred
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  // Regression guard (apra-fleet-7pm.14): install --help output must stay
  // byte-for-byte unchanged versus tests/fixtures/regression-command-surface/install-help.txt
  // after this epic's install.ts/uninstall.ts/update.ts/index.ts edits land.
  it('--help output is byte-for-byte unchanged versus its fixture (apra-fleet-7pm.14)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(runInstall(['--help'])).rejects.toThrow('exit');

    const actual = normalizeCommandSurfaceOutput(logSpy.mock.calls.map(c => c.join(' ')).join('\n'));
    const expected = readCommandSurfaceFixture('install-help.txt');
    expect(actual).toBe(expected);

    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('-h prints usage and exits 0 with no side effects', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(runInstall(['-h'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();

    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('fleet skill is installed before pm skill (fleet-before-pm order)', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    await runInstall(['--skill', 'all']);

    const fleetSkillsDir = path.join(mockHome, '.claude', 'skills', 'fleet');
    const pmSkillsDir = path.join(mockHome, '.claude', 'skills', 'pm');

    const mkdirCalls = vi.mocked(fs.mkdirSync).mock.calls.map(c => c[0].toString());
    const fleetIdx = mkdirCalls.findIndex(p => p.includes(fleetSkillsDir));
    const pmIdx = mkdirCalls.findIndex(p => p.includes(pmSkillsDir));

    expect(fleetIdx).toBeGreaterThanOrEqual(0);
    expect(pmIdx).toBeGreaterThanOrEqual(0);
    expect(fleetIdx).toBeLessThan(pmIdx);
  });

  // ── Agent install tests ──────────────────────────────────────────────

  for (const llm of ['claude', 'agy'] as const) {
    it(`installs 4 agent files for ${llm}`, async () => {
      vi.mocked(fs.readdirSync).mockImplementation((p: any, opts?: any) => {
        const ps = p.toString();
        if (ps.includes('agents')) {
          return [
            { name: 'doer.md', isDirectory: () => false },
            { name: 'planner.md', isDirectory: () => false },
            { name: 'plan-reviewer.md', isDirectory: () => false },
            { name: 'reviewer.md', isDirectory: () => false },
          ] as any;
        }
        if (ps.includes('skills') && ps.includes('pm')) {
          return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
        }
        return [];
      });

      vi.mocked(fs.existsSync).mockImplementation((p: any) => {
        const ps = p.toString();
        if (ps.includes('version.json')) return true;
        if (ps.includes('hooks-config.json')) return true;
        if (ps.includes('apra-pm') && ps.includes('agents')) return true;
        return false;
      });

      await runInstall(['--llm', llm]);

      const writeAssetCalls = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
        c[0].toString().includes('agents') && c[0].toString().endsWith('.md')
      );
      expect(writeAssetCalls.length).toBe(4);
    });
  }

  it('installs transformed agent files for opencode', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any, opts?: any) => {
      const ps = p.toString();
      if (ps.includes('agents')) {
        return [
          { name: 'doer.md', isDirectory: () => false },
          { name: 'planner.md', isDirectory: () => false },
          { name: 'plan-reviewer.md', isDirectory: () => false },
          { name: 'reviewer.md', isDirectory: () => false },
        ] as any;
      }
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (ps.includes('apra-pm') && ps.includes('agents')) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
      if (ps.includes('agents') && ps.endsWith('.md')) {
        return '---\nname: test\ndescription: Test agent.\ntools: [Read, Write, Bash]\n---\n\n# Body';
      }
      return '';
    });

    await runInstall(['--llm', 'opencode']);

    const agentWrites = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes('agents') && c[0].toString().endsWith('.md')
    );
    expect(agentWrites.length).toBe(4);
    for (const [, content] of agentWrites) {
      const text = content.toString();
      expect(text).toContain('mode: subagent');
      expect(text).not.toContain('name: test');
      expect(text).toContain('# Body');
    }
  });

  for (const llm of ['copilot'] as const) {
    it(`skips agent install for ${llm} (agentsDir undefined)`, async () => {
      await runInstall(['--llm', llm]);

      const agentMkdir = vi.mocked(fs.mkdirSync).mock.calls.find(c =>
        c[0].toString().includes('agents')
      );
      expect(agentMkdir).toBeUndefined();
    });
  }

  // ── All 8 agents (deployer/harvester/ci-watcher/integ-test-runner) ──────

  const ALL_8_AGENTS = [
    'doer.md',
    'planner.md',
    'plan-reviewer.md',
    'reviewer.md',
    'deployer.md',
    'harvester.md',
    'ci-watcher.md',
    'integ-test-runner.md',
  ];

  for (const llm of ['claude', 'agy'] as const) {
    it(`all 8 agents (including deployer/harvester/ci-watcher/integ-test-runner) land for ${llm}`, async () => {
      vi.mocked(fs.readdirSync).mockImplementation((p: any, opts?: any) => {
        const ps = p.toString();
        if (ps.includes('agents')) {
          return ALL_8_AGENTS.map(name => ({ name, isDirectory: () => false })) as any;
        }
        if (ps.includes('skills') && ps.includes('pm')) {
          return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
        }
        return [];
      });

      vi.mocked(fs.existsSync).mockImplementation((p: any) => {
        const ps = p.toString();
        if (ps.includes('version.json')) return true;
        if (ps.includes('hooks-config.json')) return true;
        if (ps.includes('apra-pm') && ps.includes('agents')) return true;
        return false;
      });

      await runInstall(['--llm', llm]);

      const agentWrites = vi.mocked(fs.writeFileSync).mock.calls
        .filter(c => c[0].toString().includes('agents') && c[0].toString().endsWith('.md'))
        .map(c => path.basename(c[0].toString()));

      expect(agentWrites).toHaveLength(8);
      for (const agentFile of ALL_8_AGENTS) {
        expect(agentWrites).toContain(agentFile);
      }
    });
  }

  it('all 8 agents land for codex as <role>.toml custom agents in ~/.codex/agents', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('agents')) {
        return ALL_8_AGENTS.map(name => ({ name, isDirectory: () => false })) as any;
      }
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (ps.includes('apra-pm') && ps.includes('agents')) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
      if (ps.includes('agents') && ps.endsWith('.md')) {
        return '---\nname: test\ndescription: Test agent.\ntools: [Read, Write, Bash]\n---\n\n# Body';
      }
      return '';
    });

    await runInstall(['--llm', 'codex']);

    const codexAgentsDir = path.join(mockHome, '.codex', 'agents');
    const agentWrites = vi.mocked(fs.writeFileSync).mock.calls
      .filter(c => c[0].toString().startsWith(codexAgentsDir + path.sep));

    expect(agentWrites).toHaveLength(8);
    for (const [file, content] of agentWrites) {
      expect(file.toString()).toMatch(/\.toml$/);
      const text = content.toString();
      expect(text).toContain('name = "test"');
      expect(text).toContain('description = "Test agent."');
      expect(text).toContain('developer_instructions = ');
      expect(text).not.toContain('---');
    }
    const agentNames = agentWrites.map(c => path.basename(c[0].toString()));
    for (const agentFile of ALL_8_AGENTS) {
      expect(agentNames).toContain(agentFile.replace(/\.md$/, '.toml'));
    }

    // The record must hold the installed names, or retired roles are never pruned.
    const recordWrite = vi.mocked(fs.writeFileSync).mock.calls
      .find(c => path.basename(c[0].toString()) === 'agent-install-record-codex.json');
    expect(JSON.parse(recordWrite![1].toString()).sort()).toEqual([...agentNames].sort());
  });

  it('codex reinstall removes the .toml file of a retired role and keeps the shipped ones', async () => {
    const codexAgentsDir = path.join(mockHome, '.codex', 'agents');
    const shipped = ALL_8_AGENTS.map(name => name.replace(/\.md$/, '.toml'));

    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('agents')) {
        return ALL_8_AGENTS.map(name => ({ name, isDirectory: () => false })) as any;
      }
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (ps.includes('apra-pm') && ps.includes('agents')) return true;
      return path.dirname(ps) === codexAgentsDir;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
      // What the previous install recorded: the current roles plus one since retired.
      if (path.basename(ps) === 'agent-install-record-codex.json') {
        return JSON.stringify([...shipped, 'old-role.toml']);
      }
      if (ps.includes('agents') && ps.endsWith('.md')) {
        return '---\nname: test\ndescription: Test agent.\ntools: [Read, Write, Bash]\n---\n\n# Body';
      }
      return '';
    });

    await runInstall(['--llm', 'codex']);

    const removedAgents = vi.mocked(fs.rmSync).mock.calls
      .map(c => c[0].toString())
      .filter(p => path.dirname(p) === codexAgentsDir);
    expect(removedAgents).toEqual([path.join(codexAgentsDir, 'old-role.toml')]);
  });

  it('all 8 agents land for opencode with mode:subagent frontmatter', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any, opts?: any) => {
      const ps = p.toString();
      if (ps.includes('agents')) {
        return ALL_8_AGENTS.map(name => ({ name, isDirectory: () => false })) as any;
      }
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (ps.includes('apra-pm') && ps.includes('agents')) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
      if (ps.includes('agents') && ps.endsWith('.md')) {
        return '---\nname: test\ndescription: Test agent.\ntools: [Read, Write, Bash]\n---\n\n# Body';
      }
      return '';
    });

    await runInstall(['--llm', 'opencode']);

    const agentWrites = vi.mocked(fs.writeFileSync).mock.calls
      .filter(c => c[0].toString().includes('agents') && c[0].toString().endsWith('.md'));

    expect(agentWrites).toHaveLength(8);
    for (const [, content] of agentWrites) {
      const text = content.toString();
      expect(text).toContain('mode: subagent');
    }
    const agentNames = agentWrites.map(c => path.basename(c[0].toString()));
    for (const agentFile of ALL_8_AGENTS) {
      expect(agentNames).toContain(agentFile);
    }
  });

  // -- Phase D1: retired PM assets, claude-only perms --
  // cost.js now ships inside skills/pm (copied with the skill). Older
  // releases also installed a claude-only workflow, a helper skill and three
  // allow entries for them; an upgraded user re-runs install, which must
  // delete all of it.

  // Helper: a config dir that already holds the retired assets and allow entries.
  function setupRetiredMocks(configDir: string, settingsFile: string) {
    const fileState = new Map<string, string>();
    const retired = retiredPmAssetPaths(configDir);
    const present = new Set([retired.workflow, retired.skillDir]);
    fileState.set(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(npm:*)', ...RETIRED_PM_PERMISSIONS] } }));

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (present.has(ps)) return true;
      if (fileState.has(ps)) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (fileState.has(ps)) return fileState.get(ps)!;
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
      return '';
    });

    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });

    return { fileState, retired };
  }

  const removedPaths = () => vi.mocked(fs.rmSync).mock.calls.map(c => c[0].toString());

  it('claude install deletes the retired workflow, helper skill and allow entries, keeping Bash(*) and user entries', async () => {
    const configDir = path.join(mockHome, '.claude');
    const settingsFile = path.join(configDir, 'settings.json');
    const { fileState, retired } = setupRetiredMocks(configDir, settingsFile);

    await runInstall([]);

    expect(removedPaths()).toContain(retired.workflow);
    expect(removedPaths()).toContain(retired.skillDir);
    const allow: string[] = JSON.parse(fileState.get(settingsFile)!).permissions.allow;
    expect(allow).toContain('Bash(*)');
    expect(allow).toContain('Bash(npm:*)');
    for (const p of RETIRED_PM_PERMISSIONS) expect(allow).not.toContain(p);
  });

  it('claude install with --skill fleet still deletes the retired assets', async () => {
    const configDir = path.join(mockHome, '.claude');
    const { retired } = setupRetiredMocks(configDir, path.join(configDir, 'settings.json'));

    await runInstall(['--skill', 'fleet']);

    expect(removedPaths()).toContain(retired.workflow);
    expect(removedPaths()).toContain(retired.skillDir);
  });

  it.each([
    ['agy', path.join('/mock/home', '.gemini', 'antigravity-cli')],
    ['opencode', path.join('/mock/home', '.config', 'opencode')],
  ])('%s install does not touch the retired claude paths', async (llm, configDir) => {
    const claudeDir = path.join(mockHome, '.claude');
    setupRetiredMocks(claudeDir, path.join(claudeDir, 'settings.json'));

    await runInstall(['--llm', llm]);

    const claudeRetired = retiredPmAssetPaths(claudeDir);
    const providerRetired = retiredPmAssetPaths(configDir);
    for (const p of [claudeRetired.workflow, claudeRetired.skillDir, providerRetired.workflow, providerRetired.skillDir]) {
      expect(removedPaths()).not.toContain(p);
    }
  });

  // ── OpenCode strict-schema regression tests ───────────────────────────

  const OPENCODE_VALID_KEYS = new Set(['$schema', 'provider', 'model', 'mcp', 'permission', 'agent']);
  const OPENCODE_FORBIDDEN_KEYS = ['hooks', 'statusLine', 'defaultModel', 'mcpServers', 'permissions'];

  it('opencode install produces only valid opencode.json keys (no hooks/statusLine/defaultModel/mcpServers/permissions)', async () => {
    vi.mocked(fs.readdirSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('agents')) {
        return [
          { name: 'doer.md', isDirectory: () => false },
        ] as any;
      }
      if (ps.includes('skills') && ps.includes('pm')) {
        return [{ name: 'SKILL.md', isDirectory: () => false }] as any;
      }
      return [];
    });

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (ps.includes('apra-pm') && ps.includes('agents')) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [] } });
      if (ps.includes('agents') && ps.endsWith('.md')) {
        return '---\nname: test\ndescription: Test.\ntools: [Read]\n---\n\nBody';
      }
      return '';
    });

    const fileState = new Map<string, string>();
    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });

    await runInstall(['--llm', 'opencode']);

    const opencodeSettings = path.join(mockHome, '.config', 'opencode', 'opencode.json');
    const finalContent = fileState.get(opencodeSettings);
    expect(finalContent).toBeDefined();
    const parsed = JSON.parse(finalContent!);

    for (const key of OPENCODE_FORBIDDEN_KEYS) {
      expect(parsed).not.toHaveProperty(key);
    }
    for (const key of Object.keys(parsed)) {
      expect(OPENCODE_VALID_KEYS).toContain(key);
    }
  });

  it('opencode MCP is written under mcp["apra-fleet"] with type:local and command array', async () => {
    const fileState = new Map<string, string>();
    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });

    await runInstall(['--llm', 'opencode', '--transport', 'stdio']);

    const opencodeSettings = path.join(mockHome, '.config', 'opencode', 'opencode.json');
    const finalContent = fileState.get(opencodeSettings);
    expect(finalContent).toBeDefined();
    const parsed = JSON.parse(finalContent!);

    expect(parsed.mcp).toBeDefined();
    expect(parsed.mcp['apra-fleet']).toBeDefined();
    expect(parsed.mcp['apra-fleet'].type).toBe('local');
    expect(Array.isArray(parsed.mcp['apra-fleet'].command)).toBe(true);
    expect(parsed.mcp['apra-fleet'].enabled).toBe(true);
  });

  it('opencode MCP defaults to type:remote with fleet URL for http transport', async () => {
    const fileState = new Map<string, string>();
    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });

    await runInstall(['--llm', 'opencode']);

    const opencodeSettings = path.join(mockHome, '.config', 'opencode', 'opencode.json');
    const finalContent = fileState.get(opencodeSettings);
    expect(finalContent).toBeDefined();
    const parsed = JSON.parse(finalContent!);

    expect(parsed.mcp['apra-fleet'].type).toBe('remote');
    expect(parsed.mcp['apra-fleet'].url).toBe('http://localhost:7523/mcp');
    expect(parsed.mcp['apra-fleet'].enabled).toBe(true);
  });

  it('claude install still has hooks/statusLine/permissions/mcpServers (no regression)', async () => {
    const fileState = new Map<string, string>();

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (fileState.has(ps)) return true;
      return false;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (fileState.has(ps)) return fileState.get(ps)!;
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'test', hooks: [] }] } });
      return '';
    });
    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });
    vi.mocked(fs.readdirSync).mockReturnValue([] as any);

    await runInstall([]);

    const claudeSettings = path.join(mockHome, '.claude', 'settings.json');
    const finalContent = fileState.get(claudeSettings);
    expect(finalContent).toBeDefined();
    const parsed = JSON.parse(finalContent!);

    expect(parsed).toHaveProperty('hooks');
    expect(parsed).toHaveProperty('statusLine');
    expect(parsed).toHaveProperty('permissions');
  });

  it('agy install configures statusLine with Git Bash path on Windows', async () => {
    const fileState = new Map<string, string>();

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (ps.includes('Git\\bin\\bash.exe') || ps.includes('Git/bin/bash.exe')) return true;
      if (fileState.has(ps)) return true;
      return false;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (fileState.has(ps)) return fileState.get(ps)!;
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'test', hooks: [] }] } });
      return '';
    });
    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });
    vi.mocked(fs.readdirSync).mockReturnValue([] as any);

    await runInstall(['--llm', 'agy']);

    const agyConfig = path.join(mockHome, '.gemini', 'antigravity-cli', 'settings.json');
    const finalContent = fileState.get(agyConfig);
    expect(finalContent).toBeDefined();
    const parsed = JSON.parse(finalContent!);

    expect(parsed).toHaveProperty('statusLine');
    if (process.platform === 'win32') {
      expect(parsed.statusLine.command).toContain('set PATH=');
      expect(parsed.statusLine.command).toContain('fleet-statusline.sh');
      expect(parsed.statusLine.command).not.toContain('"');
    }
  });

  it('agy install configures statusLine fallback when Git Bash is not found on Windows', async () => {
    const fileState = new Map<string, string>();

    vi.mocked(fs.existsSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (ps.includes('version.json')) return true;
      if (ps.includes('hooks-config.json')) return true;
      if (fileState.has(ps)) return true;
      return false;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const ps = p.toString();
      if (fileState.has(ps)) return fileState.get(ps)!;
      if (ps.includes('version.json')) return JSON.stringify({ version: '0.1.3_62ec2e' });
      if (ps.includes('hooks-config.json')) return JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'test', hooks: [] }] } });
      return '';
    });
    vi.mocked(fs.writeFileSync).mockImplementation((p: any, content: any) => {
      fileState.set(p.toString(), content.toString());
    });
    // atomic writes (temp file + rename) land at the target
    vi.mocked(fs.renameSync).mockImplementation((from: any, to: any) => {
      const c = fileState.get(from.toString());
      if (c !== undefined) { fileState.delete(from.toString()); fileState.set(to.toString(), c); }
    });
    vi.mocked(fs.readdirSync).mockReturnValue([] as any);

    await runInstall(['--llm', 'agy']);

    const agyConfig = path.join(mockHome, '.gemini', 'antigravity-cli', 'settings.json');
    const finalContent = fileState.get(agyConfig);
    expect(finalContent).toBeDefined();
    const parsed = JSON.parse(finalContent!);

    expect(parsed).toHaveProperty('statusLine');
    if (process.platform === 'win32') {
      expect(parsed.statusLine.command).toMatch(/^bash '[^']+'$/);
      expect(parsed.statusLine.command).toContain('fleet-statusline.sh');
      expect(parsed.statusLine.command).not.toContain('"');
      expect(parsed.statusLine.command).not.toContain('set PATH=');
    }
  });

  // -- Transport flag tests --

  it('--transport http (default) uses URL-based Claude MCP registration', async () => {
    await runInstall([]);

    const reg = claudeHttpRegistration();
    expect(reg.entry.type).toBe('http');
    expect(reg.entry.url).toBe('http://localhost:7523/mcp');
    // the access secret is delivered in the file, never in a command line
    expect(reg.entry.headers['X-Apra-Fleet-Member-Secret']).toMatch(/^[0-9a-f]{64}$/);
    const calls = vi.mocked(execSync).mock.calls.map(c => c[0].toString());
    expect(calls.some(c => c.includes('claude mcp add') || c.includes(reg.entry.headers['X-Apra-Fleet-Member-Secret']))).toBe(false);
  });

  /** Run an http claude install with install-config recording claude+codex and codex's config.toml holding `codexToml`; returns the codex config writes. */
  async function installWithRecordedCodex(codexToml: string) {
    const prevExists = vi.mocked(fs.existsSync).getMockImplementation()!;
    const prevRead = vi.mocked(fs.readFileSync).getMockImplementation()!;
    const norm = (p: any) => p.toString().replace(/\\/g, '/');
    const isCfg = (p: any) => norm(p).endsWith('/data/install-config.json');
    const isCodex = (p: any) => norm(p).endsWith('/.codex/config.toml');
    vi.mocked(fs.existsSync).mockImplementation((p: any) => isCfg(p) || isCodex(p) ? true : prevExists(p));
    vi.mocked(fs.readFileSync).mockImplementation(((p: any, ...rest: any[]) => isCfg(p)
      ? JSON.stringify({ providers: { claude: { skill: 'all', installedAt: 'x' }, codex: { skill: 'all', installedAt: 'x' } } })
      : isCodex(p) ? codexToml
      : (prevRead as any)(p, ...rest)) as any);
    try {
      await runInstall(['--llm', 'claude']);
      return vi.mocked(fs.writeFileSync).mock.calls.filter(c => isCodex(c[0]));
    } finally {
      vi.mocked(fs.existsSync).mockImplementation(prevExists);
      vi.mocked(fs.readFileSync).mockImplementation(prevRead);
    }
  }

  it('upgrade path: an http install also rewrites the other registered providers\' header-less entries with the access secret', async () => {
    // a legacy http registration from before the access secret existed
    const codexWrites = await installWithRecordedCodex('[mcp_servers.apra-fleet]\nurl = "http://localhost:7523/mcp"\n');
    expect(codexWrites.length).toBeGreaterThan(0);
    const toml = parseToml(String(codexWrites[codexWrites.length - 1][1])) as any;
    expect(toml.mcp_servers['apra-fleet'].url).toBe('http://localhost:7523/mcp');
    expect(toml.mcp_servers['apra-fleet'].http_headers['X-Apra-Fleet-Member-Secret']).toMatch(/^[0-9a-f]{64}$/);
    expect((codexWrites[codexWrites.length - 1][2] as any)?.mode).toBe(0o600);
  });

  it('upgrade path preserves transport: a stdio-registered second provider is not rewritten as http', async () => {
    const codexWrites = await installWithRecordedCodex('[mcp_servers.apra-fleet]\ncommand = "/opt/apra-fleet"\nargs = ["run", "--transport", "stdio"]\n');
    expect(codexWrites).toEqual([]);
  });

  it('upgrade path does not add an apra-fleet registration to a recorded provider that has none', async () => {
    const codexWrites = await installWithRecordedCodex('model = "x"\n');
    expect(codexWrites).toEqual([]);
  });

  it('--transport stdio uses command+args Claude MCP registration', async () => {
    await runInstall(['--transport', 'stdio']);

    const calls = vi.mocked(execSync).mock.calls.map(c => c[0].toString());
    const addCall = calls.find(c => c.includes('claude mcp add'));
    expect(addCall).toBeDefined();
    expect(addCall).not.toContain('--transport http');
    expect(addCall).not.toContain('http://localhost:7523/mcp');
  });

  it('--transport http writes url+type for Copilot', async () => {
    await runInstall(['--llm', 'copilot']);

    const copilotSettings = path.join(mockHome, '.copilot', 'settings.json');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(copilotSettings)
    );
    expect(writes.length).toBeGreaterThan(0);
    const lastWrite = writes.at(-1)![1].toString();
    const parsed = JSON.parse(lastWrite);
    expect(parsed.mcpServers['apra-fleet'].url).toBe('http://localhost:7523/mcp');
    expect(parsed.mcpServers['apra-fleet'].type).toBe('http');
  });

  it('--transport stdio writes command+args for Copilot', async () => {
    await runInstall(['--llm', 'copilot', '--transport', 'stdio']);

    const copilotSettings = path.join(mockHome, '.copilot', 'settings.json');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(copilotSettings)
    );
    expect(writes.length).toBeGreaterThan(0);
    const lastWrite = writes.at(-1)![1].toString();
    const parsed = JSON.parse(lastWrite);
    expect(parsed.mcpServers['apra-fleet'].command).toBeDefined();
    expect(parsed.mcpServers['apra-fleet'].url).toBeUndefined();
  });

  it('--transport http writes url for Codex', async () => {
    await runInstall(['--llm', 'codex']);

    const codexConfig = path.join(mockHome, '.codex', 'config.toml');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(codexConfig)
    );
    expect(writes.length).toBeGreaterThan(0);
    const finalContent = writes.at(-1)![1].toString();
    const parsed = parseToml(finalContent) as any;
    expect(parsed.mcp_servers['apra-fleet'].url).toBe('http://localhost:7523/mcp');
    expect(parsed.mcp_servers['apra-fleet'].command).toBeUndefined();
  });

  it('--transport http writes url for agy', async () => {
    await runInstall(['--llm', 'agy']);

    const agyMcpConfig = path.join(mockHome, '.gemini', 'config', 'mcp_config.json');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(agyMcpConfig)
    );
    expect(writes.length).toBeGreaterThan(0);
    const lastWrite = writes.at(-1)![1].toString();
    const parsed = JSON.parse(lastWrite);
    expect(parsed.mcpServers['apra-fleet'].url).toBe('http://localhost:7523/mcp');
  });

  it('--transport stdio writes command+args for agy', async () => {
    await runInstall(['--llm', 'agy', '--transport', 'stdio']);

    const agyMcpConfig = path.join(mockHome, '.gemini', 'config', 'mcp_config.json');
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(c =>
      c[0].toString().includes(agyMcpConfig)
    );
    expect(writes.length).toBeGreaterThan(0);
    const lastWrite = writes.at(-1)![1].toString();
    const parsed = JSON.parse(lastWrite);
    expect(parsed.mcpServers['apra-fleet'].command).toBeDefined();
    expect(parsed.mcpServers['apra-fleet'].url).toBeUndefined();
  });

  it('--transport=invalid exits with error', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(runInstall(['--transport=invalid'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    exitSpy.mockRestore();
  });
});
