/**
 * The fleet-kb skill (KB usage guide) is installed for every provider into
 * <configDir>/skills/fleet-kb, from the fleet-kb plugin's skills/kb/SKILL.md
 * with the frontmatter name changed and the plugin-only section dropped. In Claude Code the plugin already
 * carries it (/fleet-kb:kb), so a Claude install whose plugin installed writes
 * no standalone copy and removes an old one. Uninstall removes it per provider
 * (its dry-run line is pinned by tests/uninstall.test.ts's fixture).
 *
 * Real filesystem under an isolated temp HOME; the claude CLI is faked.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { applyIsolatedHome } from './helpers/isolated-home.mjs';

const iso = await applyIsolatedHome('apra-fleet-kb-skill-');
vi.resetModules();
const mod = await import('../src/cli/claude-mod.js');
const config = await import('../src/cli/config.js');
const install = await import('../src/cli/install.js');
// Each test runs one or two whole installs: too slow for the 5 s default under the full parallel suite.
vi.setConfig({ testTimeout: 30_000 });

const HOME = iso.tempHome;
const PLUGIN_SKILL = path.resolve(__dirname, '..', 'plugins', 'claude-code', 'fleet-kb', 'skills', 'kb', 'SKILL.md');
const PROVIDERS = ['claude', 'agy', 'codex', 'copilot', 'opencode'] as const;
const skillFile = (llm: string) => path.join(config.getProviderInstallConfig(llm as any).configDir, 'skills', 'fleet-kb', 'SKILL.md');

function testManifest(withKb = true): any {
  const real = install._buildDevManifestForTest(path.resolve(__dirname, '..'));
  const claudePlugins = Object.fromEntries(Object.entries(real.claudePlugins ?? {})
    .filter(([k]) => withKb || !k.startsWith('fleet-kb/')));
  return {
    version: '0.0.0-test',
    hooks: { 'hooks-config.json': 'hooks/hooks-config.json' },
    scripts: { 'fleet-statusline.sh': 'scripts/fleet-statusline.sh' },
    skills: {}, fleetSkills: {}, agents: {}, claudePlugins,
  };
}

async function runInstall(llm: string, skill = 'fleet'): Promise<string> {
  const warn = vi.mocked(console.warn);
  await install.runInstall(['--llm', llm, '--skill', skill, '--workflows', 'none']);
  return warn.mock.calls.map((c) => c.join(' ')).join('\n');
}

beforeAll(() => { expect(config.FLEET_BASE).toBe(path.join(HOME, '.apra-fleet')); });
afterAll(async () => { await iso.restore(); });

beforeEach(() => {
  install._setSeaOverride(false);
  install._setManifestOverride(testManifest());
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP;
  mod._resetClaudeModDeps();
  install._setSeaOverride(null);
  install._setManifestOverride(null);
  vi.restoreAllMocks();
  for (const d of ['.claude', '.gemini', '.codex', '.copilot', '.config', '.apra-fleet']) {
    fs.rmSync(path.join(HOME, d), { recursive: true, force: true });
  }
});

describe('fleet-kb skill content', () => {
  const PLUGIN_ONLY = "## Claude Code only: when apra-fleet's own copy is installed";

  it('is the plugin skill with the frontmatter name changed and the plugin-only section dropped', () => {
    const plugin = fs.readFileSync(PLUGIN_SKILL, 'utf-8');
    const standalone = install.fleetKbSkillContent(testManifest())!;
    expect(standalone).toMatch(/^---\r?\nname: fleet-kb\r?\n/);
    expect(standalone).not.toContain(PLUGIN_ONLY);
    expect(standalone).not.toContain('apra-fleet-local');
    const start = plugin.indexOf(`\n${PLUGIN_ONLY}`);
    const end = plugin.indexOf('\n## ', start + 1);
    expect(start).toBeGreaterThan(0);
    const expected = plugin.slice(0, start) + plugin.slice(end);
    expect(standalone.replace(/^(---\r?\n)name: fleet-kb/, '$1name: kb')).toBe(expected);
    expect(standalone).toContain('\n## Scope: which KB a call uses');
  });

  it('refuses a plugin skill whose plugin-only section is missing, rather than copying it unchecked', () => {
    const plugin = fs.readFileSync(PLUGIN_SKILL, 'utf-8');
    expect(() => install.toStandaloneFleetKbSkill(plugin.replace(PLUGIN_ONLY, '## Renamed'))).toThrow(/no '## Claude Code only/);
    expect(() => install.toStandaloneFleetKbSkill(plugin.replace('name: kb', 'name: other'))).toThrow(/no 'name: kb'/);
  });

  it('a build without the plugin packaged has no skill to install', () => {
    expect(install.fleetKbSkillContent(testManifest(false))).toBeNull();
  });
});

describe('install: fleet-kb skill for every provider', () => {
  it.each(PROVIDERS)('%s: written to <configDir>/skills/fleet-kb', async (llm) => {
    await runInstall(llm);
    expect(fs.readFileSync(skillFile(llm), 'utf-8')).toBe(install.fleetKbSkillContent(testManifest()));
  });

  it('--skill none writes no skill', async () => {
    await runInstall('codex', 'none');
    expect(fs.existsSync(skillFile('codex'))).toBe(false);
  });

  it('a build without it warns and writes nothing', async () => {
    install._setManifestOverride(testManifest(false));
    const warnings = await runInstall('opencode');
    expect(fs.existsSync(skillFile('opencode'))).toBe(false);
    expect(warnings).toContain('fleet-kb skill not in this build');
  });

  function fakeClaude(opts: { noNode?: boolean } = {}) {
    mod._setClaudeModDeps({
      resolveClaude: () => '/fake/bin/claude',
      resolveNode: () => (opts.noNode ? null : '/fake/bin/node'),
      exec: () => {},
    });
  }

  it('claude with the fleet-kb plugin installed: no standalone copy, and an old one is removed', async () => {
    await runInstall('claude');
    expect(fs.existsSync(skillFile('claude'))).toBe(true);
    process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP = '1';
    fakeClaude();
    await runInstall('claude');
    expect(fs.existsSync(path.dirname(skillFile('claude')))).toBe(false);
    expect(fs.existsSync(path.join(config.FLEET_BASE, 'claude-plugins', 'fleet-kb', 'skills', 'kb', 'SKILL.md'))).toBe(true);
  });

  it('claude and codex in one install: the plugin replaces only claude\'s copy, codex still gets its own', async () => {
    process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP = '1';
    fakeClaude();
    await install.runInstall(['--llm', 'claude', '--llm', 'codex', '--skill', 'fleet', '--workflows', 'none']);
    expect(fs.existsSync(path.join(config.FLEET_BASE, 'claude-plugins', 'fleet-kb', 'skills', 'kb', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.dirname(skillFile('claude')))).toBe(false);
    expect(fs.readFileSync(skillFile('codex'), 'utf-8')).toBe(install.fleetKbSkillContent(testManifest()));
  });

  it('claude whose fleet-kb plugin was skipped (no node): the standalone copy is written', async () => {
    process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP = '1';
    fakeClaude({ noNode: true });
    await runInstall('claude');
    expect(fs.existsSync(skillFile('claude'))).toBe(true);
  });
});
