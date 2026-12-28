/**
 * The fleet-kb skill (KB usage guide) is installed for every provider into
 * <configDir>/skills/fleet-kb, from the fleet-kb plugin's skills/kb/SKILL.md
 * with the frontmatter name changed and the plugin-only section dropped. In Claude Code the plugin already
 * carries it (/fleet-kb:kb), so a Claude install whose plugin installed writes
 * no standalone copy and removes an old one. Uninstall removes it per provider
 * (its dry-run line is pinned by tests/uninstall.test.ts's fixture).
 *
 * For the Antigravity CLI (agy), whose global hooks.json fleet already writes
 * and which has a SessionStart event, install also adds the fleet-kb scope
 * hook under its own hook name; uninstall removes it.
 *
 * Real filesystem under an isolated temp HOME; the claude CLI is faked.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { applyIsolatedHome } from './helpers/isolated-home.mjs';

const iso = await applyIsolatedHome('apra-fleet-kb-skill-');
vi.resetModules();
const mod = await import('../src/cli/claude-mod.js');
const config = await import('../src/cli/config.js');
const install = await import('../src/cli/install.js');
// Each test runs one or two whole installs: too slow for the 5 s default under the full parallel suite.
vi.setConfig({ testTimeout: 30_000 });
const uninstall = await import('../src/cli/uninstall.js');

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

  it('claude refreshed without its CLI on PATH: the enabled plugin still counts, no second copy', async () => {
    process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP = '1';
    fakeClaude();
    await runInstall('claude');
    const settingsFile = config.getProviderInstallConfig('claude').settingsFile;
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    settings.enabledPlugins = { 'fleet-status@apra-fleet-local': true, 'fleet-kb@apra-fleet-local': true };
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    mod._setClaudeModDeps({ resolveClaude: () => null });
    await runInstall('claude');
    expect(fs.existsSync(path.dirname(skillFile('claude')))).toBe(false);
  });

  it('claude and codex in one install: the plugin replaces only claude\'s copy, codex still gets its own', async () => {
    process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP = '1';
    fakeClaude();
    await install.runInstall(['--llm', 'claude', '--llm', 'codex', '--skill', 'fleet', '--workflows', 'none']);
    expect(fs.existsSync(path.join(config.FLEET_BASE, 'claude-plugins', 'fleet-kb', 'skills', 'kb', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.dirname(skillFile('claude')))).toBe(false);
    expect(fs.readFileSync(skillFile('codex'), 'utf-8')).toBe(install.fleetKbSkillContent(testManifest()));
  });

  it('claude whose fleet-kb plugin was skipped (its plugin install failed): the standalone copy is written', async () => {
    process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP = '1';
    mod._setClaudeModDeps({
      resolveClaude: () => '/fake/bin/claude',
      resolveNode: () => '/fake/bin/node',
      exec: (_f, args) => { if (args[2] === 'fleet-kb@apra-fleet-local') throw new Error('exit 1'); },
    });
    await runInstall('claude');
    expect(fs.existsSync(skillFile('claude'))).toBe(true);
  });
});

describe('agy: fleet-kb SessionStart hook', () => {
  const hooksFile = () => path.join(HOME, '.gemini', 'config', 'hooks.json');
  const readHooks = () => JSON.parse(fs.readFileSync(hooksFile(), 'utf-8'));
  const script = () => path.join(config.HOOKS_DIR, 'fleet-kb-session-start.mjs');

  it('adds the apra-fleet-kb SessionStart hook beside fleet\'s own hooks, running the plugin hook with --format=agy', async () => {
    await runInstall('agy', 'none');
    const hooks = readHooks();
    expect(hooks.hooks.PostToolUse).toBeDefined(); // fleet's existing hook stays
    expect(hooks['apra-fleet-kb']).toEqual({
      SessionStart: [{ type: 'command', command: install.agyKbHookCommand(install.kbHookNodeWord(process.execPath)!, script()) }],
    });
    expect(hooks['apra-fleet-kb'].SessionStart[0].command).not.toMatch(/^node\b/);
    const plugin = fs.readFileSync(path.resolve(__dirname, '..', 'plugins', 'claude-code', 'fleet-kb', 'hooks', 'session-start.mjs'));
    expect(fs.readFileSync(script())).toEqual(plugin);
  });

  it('the command runs the resolved node, never a bare one: npm install -> process.execPath, single executable -> node from PATH', () => {
    const script = '/h/.apra-fleet/hooks/fleet-kb-session-start.mjs';
    expect(install.agyKbHookCommand(install.kbHookNodeWord('/usr/local/bin/node', 'linux')!, script))
      .toMatch(new RegExp(`^"/usr/local/bin/node" "${script}" --format=agy `));
    // Windows: never a quoted first word (PowerShell, cmd /c); a path with a space goes as its 8.3 short form.
    const short = (p: string) => (p === 'C:\\Program Files\\nodejs\\node.exe' ? 'C:\\PROGRA~1\\nodejs\\node.exe' : null);
    expect(install.kbHookNodeWord('C:\\Program Files\\nodejs\\node.exe', 'win32', short)).toBe('C:/PROGRA~1/nodejs/node.exe');
    expect(install.kbHookNodeWord('C:\\nodejs\\node.exe', 'win32', () => { throw new Error('not called'); })).toBe('C:/nodejs/node.exe');
    expect(install.kbHookNodeWord('C:\\Program Files\\nodejs\\node.exe', 'win32', () => null)).toBeNull();
    expect(install.kbHookNodeWord('C:\\Program Files\\nodejs\\node.exe', 'win32', () => 'C:\\Program Files\\x')).toBeNull();
    expect(install.kbHookNodeWord('C:\\a,b\\node.exe', 'win32', () => null)).toBeNull(); // a comma splits the word in cmd and PowerShell
    expect(install.kbHookNodeWord('/opt/$x/node', 'linux')).toBe('"/opt/\\$x/node"');
    expect(install.agyKbHookCommand('C:/PROGRA~1/nodejs/node.exe', 'C:\\h\\hook.mjs', 'win32')).toBe('C:/PROGRA~1/nodejs/node.exe "C:/h/hook.mjs" --format=agy ; exit 0');
    expect(install.agyKbHookCommand('"/n"', '/h.mjs', 'linux')).toBe('"/n" "/h.mjs" --format=agy || node "/h.mjs" --format=agy || exit 0');
    install._setSeaOverride(false);
    expect(install.kbHookRuntime()).toBe(process.execPath);
    install._setSeaOverride(true);
    mod._setClaudeModDeps({ resolveNode: () => '/opt/node/bin/node' });
    expect(install.kbHookRuntime()).toBe('/opt/node/bin/node');
  });

  it('node moved after install: the command exits 0 in every shell, and on POSIX runs the node on PATH', () => {
    const probe = path.join(os.tmpdir(), `kb hook probe ${process.pid}.mjs`);
    fs.writeFileSync(probe, "process.stdout.write('ran')");
    const args = `"${probe.replace(/\\/g, '/')}"`;
    const run = (file: string, argv: string[], extra = {}) => spawnSync(file, argv, { encoding: 'utf8', windowsHide: true, timeout: 30_000, ...extra });
    try {
      if (process.platform === 'win32') {
        const shells = (cmd: string) => [
          run('powershell.exe', ['-NoProfile', '-Command', cmd]),
          run('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], { windowsVerbatimArguments: true }),
        ];
        const here = install.kbHookNodeWord(process.execPath) ?? 'node';
        for (const r of shells(install.kbHookCommand(here, args))) expect([r.status, r.stdout.trim()]).toEqual([0, 'ran']);
        const [ps] = shells(install.kbHookCommand('C:/gone/node.exe', args));
        expect([ps.status, ps.stdout.trim()]).toEqual([0, '']);
      } else {
        const PATH = `${path.dirname(process.execPath)}:${process.env.PATH}`;
        const sh = (cmd: string, env: Record<string, string>) => run('/bin/sh', ['-c', cmd], { env });
        expect(sh(install.kbHookCommand(`"${process.execPath}"`, args), { PATH }).stdout).toBe('ran'); // once
        const moved = sh(install.kbHookCommand('"/gone/node"', args), { PATH });
        expect([moved.status, moved.stdout]).toEqual([0, 'ran']);
        const none = sh(install.kbHookCommand('"/gone/node"', args), { PATH: '/nowhere' });
        expect([none.status, none.stdout]).toEqual([0, '']);
      }
    } finally {
      fs.rmSync(probe, { force: true });
    }
  });

  it('npm install without node on PATH: still installed, run by the node install runs on', async () => {
    mod._setClaudeModDeps({ resolveNode: () => null });
    await runInstall('agy', 'none');
    expect(readHooks()['apra-fleet-kb'].SessionStart[0].command).toBe(install.agyKbHookCommand(install.kbHookNodeWord(process.execPath)!, script()));
  });

  it('single executable without node on PATH: skipped with a reason, nothing written', () => {
    install._setSeaOverride(true);
    mod._setClaudeModDeps({ resolveNode: () => null });
    expect(install.kbHookRuntime()).toBeNull();
    expect(install.installAgyKbHook(testManifest())).toMatch(/Node\.js was not found on PATH/);
    expect(fs.existsSync(hooksFile())).toBe(false);
    expect(fs.existsSync(script())).toBe(false);
  });

  it('no space-free path to node on Windows: falls back to a bare node and says so', async () => {
    install._setShortPathOverride(() => null);
    try {
      const word = install.kbHookNodeWord(process.execPath);
      await runInstall('agy', 'none');
      const command = readHooks()['apra-fleet-kb'].SessionStart[0].command;
      if (word) {
        expect(command).toBe(install.agyKbHookCommand(word, script()));
      } else {
        expect(command).toBe(install.agyKbHookCommand('node', script()));
        expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain("runs a bare 'node'");
      }
    } finally {
      install._setShortPathOverride(null);
    }
  });

  it('no other provider gets it', async () => {
    for (const llm of ['codex', 'copilot', 'opencode']) await runInstall(llm, 'none');
    expect(fs.existsSync(hooksFile())).toBe(false);
  });

  it('uninstall removes it and leaves the rest of hooks.json', async () => {
    await runInstall('agy', 'none');
    const before = readHooks();
    before['my-own-hook'] = { Stop: [{ type: 'command', command: 'echo bye' }] };
    fs.writeFileSync(hooksFile(), JSON.stringify(before));
    uninstall.cleanupSettings(config.getProviderInstallConfig('agy'), false);
    const after = readHooks();
    expect(after['apra-fleet-kb']).toBeUndefined();
    expect(after['my-own-hook']).toEqual(before['my-own-hook']);
  });
});
