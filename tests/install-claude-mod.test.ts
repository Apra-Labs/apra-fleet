/**
 * fleet-status Claude Code mod: `apra-fleet install --llm claude` installs it
 * into a local folder marketplace (<FLEET_BASE>/claude-plugins) and registers
 * it with the claude CLI; only when that succeeds is apra-fleet's own
 * statusLine entry removed. A user's own statusLine is never touched (any
 * provider). The same marketplace carries fleet-kb, installed after the mod;
 * it replaces the interim fleet-kb@apra copy. Uninstall removes both.
 *
 * Real filesystem under an isolated temp HOME (never the real profile); the
 * claude CLI is faked through _setClaudeModDeps.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { applyIsolatedHome } from './helpers/isolated-home.mjs';

const iso = await applyIsolatedHome('apra-fleet-claude-mod-');
// config.ts / paths.ts read the home at module load: import them only now.
vi.resetModules();
const mod = await import('../src/cli/claude-mod.js');
const config = await import('../src/cli/config.js');
const install = await import('../src/cli/install.js');
// Each test runs one or two whole installs: too slow for the 5 s default under the full parallel suite.
vi.setConfig({ testTimeout: 30_000 });

const HOME = iso.tempHome;
const FLEET_BASE = path.join(HOME, '.apra-fleet');
const PLUGINS_DIR = path.join(FLEET_BASE, 'claude-plugins');
const claudePaths = () => config.getProviderInstallConfig('claude');
const OUR_STATUSLINE = () => ({ type: 'command', command: path.join(FLEET_BASE, 'scripts', 'fleet-statusline.sh') });
const FOREIGN_STATUSLINE = { type: 'command', command: '/usr/local/bin/my-own-status.sh', padding: 1 };

function readSettings(): any {
  const f = claudePaths().settingsFile;
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : {};
}
function writeSettings(obj: any): void {
  const f = claudePaths().settingsFile;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
}

/** A fake claude CLI recording argv; `fail` makes the matching subcommand exit non-zero. */
function fakeClaude(opts: { missing?: boolean; noNode?: boolean; fail?: (args: string[]) => boolean } = {}) {
  const calls: string[][] = [];
  mod._setClaudeModDeps({
    resolveClaude: () => (opts.missing ? null : '/fake/bin/claude'),
    resolveNode: () => (opts.noNode ? null : '/fake/bin/node'),
    exec: (file, args, timeoutMs) => {
      expect(file).toBe('/fake/bin/claude');
      expect(timeoutMs).toBeGreaterThan(0);
      calls.push(args);
      if (opts.fail?.(args)) {
        throw Object.assign(new Error('exited 1'), { status: 1, stderr: "error: unknown command 'plugin'\n" });
      }
    },
  });
  return calls;
}

const MARKETPLACE_ADD = ['plugin', 'marketplace', 'add', PLUGINS_DIR, '--scope', 'user'];
const PLUGIN_INSTALL = ['plugin', 'install', 'fleet-status@apra-fleet-local', '--scope', 'user'];
const KB_INSTALL = ['plugin', 'install', 'fleet-kb@apra-fleet-local', '--scope', 'user'];
const INTERIM_UNINSTALL = ['plugin', 'uninstall', 'fleet-kb@apra', '--scope', 'user'];

// A small manifest over the REAL repo assets the install step needs (dev mode:
// asset keys are repo-relative paths), plus the real mod section.
function testManifest(withMod = true, withKb = true): any {
  const real = install._buildDevManifestForTest(path.resolve(__dirname, '..'));
  const claudePlugins = Object.fromEntries(Object.entries(real.claudePlugins ?? {})
    .filter(([k]) => withKb || !k.startsWith('fleet-kb/')));
  return {
    version: '0.0.0-test',
    hooks: { 'hooks-config.json': 'hooks/hooks-config.json' },
    scripts: { 'fleet-statusline.sh': 'scripts/fleet-statusline.sh' },
    skills: {}, fleetSkills: {}, agents: {},
    ...(withMod ? { claudePlugins } : {}),
  };
}

async function runClaudeInstall(): Promise<string> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await install.runInstall(['--llm', 'claude', '--skill', 'none', '--workflows', 'none']);
  return log.mock.calls.map((c) => c.join(' ')).join('\n');
}

beforeAll(() => {
  expect(config.FLEET_BASE).toBe(FLEET_BASE); // isolation took effect
});
afterAll(async () => {
  await iso.restore();
});

beforeEach(() => {
  process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP = '1';
  install._setSeaOverride(false);
  install._setManifestOverride(testManifest());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fs.rmSync(path.join(HOME, '.claude'), { recursive: true, force: true });
  fs.rmSync(FLEET_BASE, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP;
  mod._resetClaudeModDeps();
  install._setSeaOverride(null);
  install._setManifestOverride(null);
  vi.restoreAllMocks();
});

describe('packaging', () => {
  it('dev manifest ships only the plugins runtime files', () => {
    const m = install._buildDevManifestForTest(path.resolve(__dirname, '..'));
    expect(Object.keys(m.claudePlugins ?? {}).sort()).toEqual([
      'fleet-kb/.claude-plugin/plugin.json',
      'fleet-kb/LICENSE',
      'fleet-kb/README.md',
      'fleet-kb/hooks/hooks.json',
      'fleet-kb/hooks/session-start.mjs',
      'fleet-kb/skills/kb/SKILL.md',
      'fleet-status/.claude-plugin/plugin.json',
      'fleet-status/hooks/hooks.json',
      'fleet-status/hooks/register.tsx',
      'fleet-status/types/index.d.ts',
    ]);
    expect(m.claudePlugins!['fleet-status/hooks/register.tsx']).toBe('plugins/claude-code/fleet-status/hooks/register.tsx');
  });

  it('isClaudeModRuntimeFile excludes authoring-only files', () => {
    expect(mod.isClaudeModRuntimeFile('hooks/register.tsx')).toBe(true);
    expect(mod.isClaudeModRuntimeFile('tsconfig.json')).toBe(false);
    expect(mod.isClaudeModRuntimeFile('.claude-plugin/types/claude-code/index.d.ts')).toBe(false);
    expect(mod.isClaudeModRuntimeFile('tests/fleet-status.test.tsx')).toBe(false);
    expect(mod.isClaudeModRuntimeFile('.claude-plugin/plugin.json')).toBe(true);
  });
});

describe('claude spawn (no shell)', () => {
  it('POSIX / claude.exe: argv passed as-is', () => {
    expect(mod.claudeSpawnSpec('/usr/bin/claude', ['plugin', 'install', 'x'], 'linux'))
      .toEqual({ cmd: '/usr/bin/claude', argv: ['plugin', 'install', 'x'], verbatim: false });
    expect(mod.claudeSpawnSpec('C:\\bin\\claude.exe', ['a b'], 'win32').verbatim).toBe(false);
  });

  it('win32 claude.cmd: explicit cmd.exe line with every spaced path quoted', () => {
    const spec = mod.claudeSpawnSpec(
      'C:\\Program Files\\nodejs\\claude.cmd',
      ['plugin', 'marketplace', 'add', 'C:\\Users\\First Last\\.apra-fleet\\claude-plugins', '--scope', 'user'],
      'win32', 'C:\\Windows\\system32\\cmd.exe');
    expect(spec.cmd).toBe('C:\\Windows\\system32\\cmd.exe');
    expect(spec.verbatim).toBe(true);
    expect(spec.argv).toEqual(['/d', '/s', '/c',
      '""C:\\Program Files\\nodejs\\claude.cmd" plugin marketplace add "C:\\Users\\First Last\\.apra-fleet\\claude-plugins" --scope user"']);
  });
});

describe('install --llm claude: fleet-status mod', () => {
  it('success: lays out the marketplace, runs both claude commands, removes OUR statusLine', async () => {
    writeSettings({ statusLine: OUR_STATUSLINE(), theme: 'dark' });
    const calls = fakeClaude();

    const out = await runClaudeInstall();

    expect(calls).toEqual([MARKETPLACE_ADD, PLUGIN_INSTALL, KB_INSTALL]);
    const market = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, '.claude-plugin', 'marketplace.json'), 'utf-8'));
    expect(market.name).toBe('apra-fleet-local');
    expect(market.plugins).toEqual([
      expect.objectContaining({ name: 'fleet-status', source: './fleet-status' }),
      expect.objectContaining({ name: 'fleet-kb', source: './fleet-kb' }),
    ]);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-kb', 'hooks', 'session-start.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-kb', 'tests'))).toBe(false);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-status', '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-status', 'hooks', 'register.tsx'))).toBe(true);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-status', 'tsconfig.json'))).toBe(false);

    const s = readSettings();
    expect(s.statusLine).toBeUndefined();
    expect(s.theme).toBe('dark');
    expect(out).toContain('Claude mod:  fleet-status installed');
    expect(out).toContain('Claude KB:   fleet-kb installed');
    expect(out).not.toContain('interim');
  });

  it('success with no statusLine at all: none is written', async () => {
    fakeClaude();
    await runClaudeInstall();
    expect(readSettings().statusLine).toBeUndefined();
  });

  it('claude missing: keeps (writes) the statusLine script and says why', async () => {
    const calls = fakeClaude({ missing: true });
    const out = await runClaudeInstall();
    expect(calls).toEqual([]);
    expect(mod.isApraFleetStatusLine(readSettings().statusLine)).toBe(true);
    expect(out).toContain("fleet-status mod not installed: the 'claude' CLI was not found on PATH");
    expect(out).toContain('Claude mod:  fleet-status skipped:');
  });

  it('mod already registered but claude now missing: refreshes the files, keeps the statusLine off', async () => {
    fakeClaude();
    await runClaudeInstall();
    writeSettings({ ...readSettings(), enabledPlugins: { 'fleet-status@apra-fleet-local': true } });
    const stale = path.join(PLUGINS_DIR, 'fleet-status', 'hooks', 'old-module.tsx');
    fs.writeFileSync(stale, '// stale');
    const calls = fakeClaude({ missing: true });

    const out = await runClaudeInstall();

    expect(calls).toEqual([]);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-status', 'hooks', 'register.tsx'))).toBe(true);
    expect(readSettings().statusLine).toBeUndefined();
    expect(out).toContain('already registered; files refreshed');
  });

  // A scanner or indexer can hold a file for a moment; Windows refuses the delete meanwhile.
  it.runIf(process.platform === 'win32')('a plugin file locked for a moment does not stop the refresh', async () => {
    fakeClaude();
    await runClaudeInstall();
    const held = path.join(PLUGINS_DIR, 'fleet-status', 'hooks', 'register.tsx');
    const files = Object.entries(testManifest().claudePlugins).filter(([k]) => k.startsWith('fleet-status/'))
      .map(([k, v]) => ({ relPath: k.slice('fleet-status/'.length), content: fs.readFileSync(path.resolve(__dirname, '..', v as string)) }));
    const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
      `$f=[IO.File]::Open('${held}','Open','Read','None'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds 700; $f.Close()`],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise((r) => holder.stdout!.once('data', r));
      expect(() => fs.openSync(held, 'r')).toThrow(); // really held
      // Called directly: a whole install takes long enough for the lock to be gone.
      expect(mod.installClaudeMod(files)).toMatchObject({ status: 'installed' });
      expect(fs.existsSync(held)).toBe(true);
    } finally {
      holder.kill();
    }
  });

  it('old claude (plugin subcommand fails): keeps the statusLine and reports the failing command', async () => {
    writeSettings({ statusLine: OUR_STATUSLINE() });
    const calls = fakeClaude({ fail: (a) => a[0] === 'plugin' });
    const out = await runClaudeInstall();
    expect(calls).toEqual([MARKETPLACE_ADD]); // stops at the first failure
    expect(mod.isApraFleetStatusLine(readSettings().statusLine)).toBe(true);
    expect(out).toMatch(/fleet-status mod not installed: 'claude plugin marketplace add' failed \(exit 1: error: unknown command 'plugin'\)/);
  });

  it('plugin install fails after marketplace add: keeps the statusLine', async () => {
    writeSettings({ statusLine: OUR_STATUSLINE() });
    fakeClaude({ fail: (a) => a[1] === 'install' });
    const out = await runClaudeInstall();
    expect(mod.isApraFleetStatusLine(readSettings().statusLine)).toBe(true);
    expect(out).toContain("'claude plugin install fleet-status@apra-fleet-local' failed");
  });

  it('build without the mod packaged: keeps the statusLine, never calls claude', async () => {
    install._setManifestOverride(testManifest(false));
    const calls = fakeClaude();
    const out = await runClaudeInstall();
    expect(calls).toEqual([]);
    expect(mod.isApraFleetStatusLine(readSettings().statusLine)).toBe(true);
    expect(out).toContain('not packaged');
  });

  it('a foreign statusLine is never removed on success', async () => {
    writeSettings({ statusLine: FOREIGN_STATUSLINE });
    fakeClaude();
    await runClaudeInstall();
    expect(readSettings().statusLine).toEqual(FOREIGN_STATUSLINE);
  });

  it('a foreign statusLine is never overwritten on failure', async () => {
    writeSettings({ statusLine: FOREIGN_STATUSLINE });
    fakeClaude({ missing: true });
    const out = await runClaudeInstall();
    expect(readSettings().statusLine).toEqual(FOREIGN_STATUSLINE);
    expect(out).toContain('Kept your existing statusLine');
  });

  it('re-install is idempotent and drops files a newer mod no longer ships', async () => {
    const calls = fakeClaude();
    await runClaudeInstall();
    const stale = path.join(PLUGINS_DIR, 'fleet-status', 'hooks', 'old-module.tsx');
    fs.writeFileSync(stale, '// left over from an older mod version');

    await runClaudeInstall();

    expect(calls).toEqual([MARKETPLACE_ADD, PLUGIN_INSTALL, KB_INSTALL, MARKETPLACE_ADD, PLUGIN_INSTALL, KB_INSTALL]);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-status', 'hooks', 'register.tsx'))).toBe(true);
    expect(readSettings().statusLine).toBeUndefined();
  });

  it('test-mode gate: without the opt-in env var the step never runs and the statusLine is kept', async () => {
    delete process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP;
    const calls = fakeClaude();
    const out = await runClaudeInstall();
    expect(calls).toEqual([]);
    expect(fs.existsSync(PLUGINS_DIR)).toBe(false);
    expect(mod.isApraFleetStatusLine(readSettings().statusLine)).toBe(true);
    expect(out).not.toContain('Claude mod:');
  });
});

describe('install --llm claude: fleet-kb', () => {
  it('removes the interim fleet-kb@apra copy only after fleet-kb@apra-fleet-local installed', async () => {
    writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
    const calls = fakeClaude();
    const out = await runClaudeInstall();
    expect(calls).toEqual([MARKETPLACE_ADD, PLUGIN_INSTALL, KB_INSTALL, INTERIM_UNINSTALL]);
    expect(out).toContain('Removed the interim fleet-kb@apra plugin');
  });

  it('the installed hooks.json runs the resolved node, never a bare one (the repo copy keeps node)', async () => {
    fakeClaude();
    await runClaudeInstall();
    const installed = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, 'fleet-kb', 'hooks', 'hooks.json'), 'utf-8'));
    const commands = installed.hooks.SessionStart.flatMap((e: any) => e.hooks.map((h: any) => h.command));
    const word = install.kbHookNodeWord(process.execPath)!;
    expect(commands).toEqual([install.kbHookCommand(word, '"${CLAUDE_PLUGIN_ROOT}/hooks/session-start.mjs"')]);
    for (const c of commands) expect(c).not.toMatch(/^node\b/);
    if (process.platform === 'win32') expect(commands[0]).not.toMatch(/^"/); // PowerShell would read a string
    // An update run with no node to resolve keeps the installed word, never a bare node.
    expect(install.installedKbHookNodeWord()).toBe(word);
    const repo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'plugins', 'claude-code', 'fleet-kb', 'hooks', 'hooks.json'), 'utf-8'));
    expect(repo.hooks.SessionStart[0].hooks[0].command).toMatch(/^node /);
    expect(() => install.withKbHookRuntime('{"hooks":{"SessionStart":[{"hooks":[{"command":"other"}]}]}}', '/n')).toThrow(/no command starts with 'node '/);
  });

  describe('interim fleet-kb@apra enabled, no KB config: the KB rules survive the upgrade', () => {
    const KB_CONFIG = () => path.join(FLEET_BASE, 'data', 'knowledge', 'config.json');
    const RULES_KEPT = '[!] Your KB usage rules from the fleet-kb@apra plugin are kept.';
    const RULES_OFF = () => path.join(FLEET_BASE, 'data', 'knowledge', 'usage-rules-off');

    it('the config is written before the interim copy is uninstalled, so a stopped install loses nothing', async () => {
      writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
      let atUninstall: boolean | undefined;
      fakeClaude({ fail: (a) => { if (a[2] === 'fleet-kb@apra') atUninstall = fs.existsSync(KB_CONFIG()); return false; } });
      await runClaudeInstall();
      expect(atUninstall).toBe(true);
      expect(fs.existsSync(RULES_OFF())).toBe(false);
    });

    it('rules turned off with a KB config present: the server sends none after the upgrade, also when only codex is installed', async () => {
      fs.mkdirSync(path.dirname(KB_CONFIG()), { recursive: true });
      fs.writeFileSync(KB_CONFIG(), JSON.stringify({ provider: 'sqlite' }));
      for (const settings of [{ env: { FLEET_KB_HOOK: 'scope-only' } }, { enabledPlugins: { 'fleet-kb@apra': false } }]) {
        fs.rmSync(RULES_OFF(), { force: true });
        writeSettings(settings);
        expect(install.keepKbRulesOff()).toBe(true);
        expect(await fullScopeInstructions()).toBeUndefined();
      }
    });

    async function fullScopeInstructions(): Promise<string | undefined> {
      const { createHttpTransport } = await import('../src/services/http-transport.js');
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const { memberSecretRequestInit } = await import('./test-helpers.js');
      const handle = await createHttpTransport({ registerTools: async () => {}, preferredPort: 0 });
      const client = new Client({ name: 'kb-upgrade-client', version: '1.0.0' }, { capabilities: {} });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), {
          reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
          requestInit: memberSecretRequestInit(),
        }));
        return client.getInstructions();
      } finally {
        try { await client.close(); } catch { /* ignore */ }
        await handle.close();
      }
    }

    it('install writes an empty config, says so, and a full-scope session then receives the rules', async () => {
      const { KB_USAGE_INSTRUCTIONS } = await import('../src/services/knowledge/kb-usage-instructions.generated.js');
      writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
      expect(fs.existsSync(KB_CONFIG())).toBe(false);
      expect(await fullScopeInstructions()).toBeUndefined(); // the regression: no config, no rules
      fakeClaude();
      const out = await runClaudeInstall();
      expect(JSON.parse(fs.readFileSync(KB_CONFIG(), 'utf-8'))).toEqual({});
      if (process.platform !== 'win32') expect(fs.statSync(KB_CONFIG()).mode & 0o777).toBe(0o600);
      // One clear message, after the summary: what is kept, who else gets it, the cost, how to stop it.
      const note = out.slice(out.indexOf(RULES_KEPT));
      expect(out.split(RULES_KEPT)).toHaveLength(2);
      expect(out.indexOf(RULES_KEPT)).toBeGreaterThan(out.indexOf('installed successfully for'));
      expect(note).toContain('your other AI clients get them too, not only Claude Code');
      expect(note).toContain('about 500 tokens per session');
      expect(note).toContain(`To stop them in every client, create this empty file:\n      ${RULES_OFF()}\n`);
      expect(note.indexOf(KB_CONFIG())).toBeGreaterThan(note.indexOf(RULES_OFF()));
      expect(await fullScopeInstructions()).toBe(KB_USAGE_INSTRUCTIONS);
      // It chooses no KB: a later `kb-setup --keep` toward a remote KB still goes ahead.
      const { kbConfigMatch, readKbConfigFromDisk } = await import('../src/services/knowledge/kb-config.js');
      expect(kbConfigMatch('https://kb.example.test', 'KB')).toBe('missing');
      expect(readKbConfigFromDisk()).toEqual({ provider: 'sqlite' });
    });

    it.each([
      ['settings env FLEET_KB_HOOK=scope-only', { FLEET_KB_HOOK: 'scope-only' }, {}],
      ['settings env FLEET_KB_HOOK=off', { FLEET_KB_HOOK: 'off' }, {}],
      ['settings env APRA_FLEET_KB_RULES=off', { APRA_FLEET_KB_RULES: 'off' }, {}],
      ['shell env FLEET_KB_HOOK=0', {}, { FLEET_KB_HOOK: '0' }],
    ])('not written for a user who had turned the rules off (%s)', async (_case, settingsEnv, shellEnv) => {
      for (const [k, v] of Object.entries(shellEnv)) vi.stubEnv(k, v as string);
      try {
        writeSettings({ env: settingsEnv, enabledPlugins: { 'fleet-kb@apra': true } });
        fakeClaude();
        const out = await runClaudeInstall();
        expect(fs.existsSync(KB_CONFIG())).toBe(false);
        expect(out).not.toContain(RULES_KEPT);
        const note = out.slice(out.indexOf('[!] Your KB usage rules stay off, as you had set for the fleet-kb plugin in Claude Code.'));
        expect(note).toContain('off in every AI client now');
        expect(note).toContain(`This file keeps them off:\n      ${RULES_OFF()}\n`);
        expect(note).toContain('first remove your setting (FLEET_KB_HOOK, APRA_FLEET_KB_RULES or the disabled fleet-kb@apra), then delete the file');
        // A KB set up later does not bring them either.
        fs.writeFileSync(KB_CONFIG(), '{}');
        expect(await fullScopeInstructions()).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      ['the interim uninstall fails', (a: string[]) => a[1] === 'uninstall' && a[2] === 'fleet-kb@apra'],
      ['the built-in plugin install fails', (a: string[]) => a[2] === 'fleet-kb@apra-fleet-local'],
    ])('also when %s: the built-in copy on disk already silences the interim hook', async (_case, fail) => {
      writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
      fakeClaude({ fail });
      await runClaudeInstall();
      expect(fs.existsSync(KB_CONFIG())).toBe(true);
    });

    it('a config that cannot be written: says the rules stop in Claude Code, why, and how to get them back', async () => {
      writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
      const dir = path.dirname(KB_CONFIG());
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.writeFileSync(dir, 'a file where the folder should be');
      try {
        fakeClaude();
        const out = await runClaudeInstall();
        expect(out).not.toContain(RULES_KEPT);
        const note = out.slice(out.indexOf('could not be kept: Claude Code no longer gets them.'));
        expect(note).toContain(`Reason: could not write the KB config ${KB_CONFIG()} (`);
        expect(note).toContain('run: apra-fleet kb profile full');
      } finally {
        fs.rmSync(dir, { force: true });
      }
    });

    describe('the note reaches a person', () => {
      const NOTICE = () => path.join(FLEET_BASE, 'data', 'kb-rules-notice.json');
      const POINTER = "see the note at the end of this output. If the install stops early, 'apra-fleet status' shows it.";
      /** What `apra-fleet status` prints on stderr, by default on a console. */
      async function status(isTTY = true): Promise<string> {
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        err.mockClear();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        const { runStatus } = await import('../src/cli/status.js');
        await onConsole(isTTY, () => runStatus([]).catch(() => {}));
        return err.mock.calls.map((c) => c.join(' ')).join('\n');
      }
      async function onConsole<T>(isTTY: boolean, fn: () => Promise<T>): Promise<T> {
        const streams = [process.stdout, process.stderr];
        const had = streams.map((s) => Object.getOwnPropertyDescriptor(s, 'isTTY'));
        for (const s of streams) Object.defineProperty(s, 'isTTY', { value: isTTY, configurable: true });
        try { return await fn(); } finally {
          streams.forEach((s, i) => { if (had[i]) Object.defineProperty(s, 'isTTY', had[i]!); else delete (s as any).isTTY; });
        }
      }
      async function upgrade(isTTY = false): Promise<string> {
        writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
        fakeClaude();
        return onConsole(isTTY, runClaudeInstall);
      }

      it('install without a console: the next status shows it once, not twice', async () => {
        const out = await upgrade();
        expect(out).toContain(POINTER);
        expect((await status()).split(RULES_KEPT)).toHaveLength(2);
        expect(await status()).not.toContain('KB usage rules');
        expect(fs.existsSync(NOTICE())).toBe(false);
      });

      it('a program that runs status without a console neither gets the note nor uses it up', async () => {
        await upgrade();
        expect(await status(false)).not.toContain('KB usage rules');
        expect((await status()).split(RULES_KEPT)).toHaveLength(2);
        expect(await status()).not.toContain('KB usage rules');
      });

      it('a client auto-start (APRA_FLEET_AUTOSTART=1) leaves it for a person, also on a console', async () => {
        await upgrade();
        vi.stubEnv('APRA_FLEET_AUTOSTART', '1');
        try { expect(await status()).not.toContain('KB usage rules'); } finally { vi.unstubAllEnvs(); }
        expect((await status()).split(RULES_KEPT)).toHaveLength(2);
      });

      it('install on a console printed it: status does not repeat it', async () => {
        expect(await upgrade(true)).toContain(RULES_KEPT);
        expect(await status()).not.toContain('KB usage rules');
      });

      it('a later step fails, also on a console: only the pointer line was printed, and status shows the note', async () => {
        writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
        fakeClaude();
        const lines: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((...a) => {
          lines.push(a.join(' '));
          if (/^ {2}\[5\//.test(lines.at(-1)!)) throw new Error('step 5 fails');
        });
        await onConsole(true, () => expect(install.runInstall(['--llm', 'claude', '--skill', 'none', '--workflows', 'none'])).rejects.toThrow('step 5 fails'));
        expect(lines.join('\n')).toContain(POINTER);
        expect(lines.join('\n')).not.toContain(RULES_KEPT);
        expect((await status()).split(RULES_KEPT)).toHaveLength(2);
      });

      it('the Windows service step, which clears or replaces the service notice, leaves it alone', async () => {
        const { WindowsServiceManager } = await import('../src/services/service-manager/windows.js');
        const { writeServiceNotice, SERVICE_NOTICE_PATH } = await import('../src/services/service-notice.js');
        expect(SERVICE_NOTICE_PATH.startsWith(FLEET_BASE)).toBe(true);
        await upgrade();
        writeServiceNotice('old service guidance');
        const svc = new WindowsServiceManager(() => '', path.join(FLEET_BASE, 'svc', 'service.bat'), {
          runReg: () => '', env: { SystemRoot: 'C:\\Windows' }, whoami: () => 'HOST\\u', probeWsh: () => true,
        });
        expect(await svc.register('/x/apra-fleet', [], path.join(FLEET_BASE, 'svc', 'log.txt'))).toBe('created');
        writeServiceNotice('new service guidance');
        const out = await status();
        expect(out).not.toContain('old service guidance');
        expect(out).toContain('new service guidance');
        expect(out).toContain(RULES_KEPT);
      });

      it('a note that is no longer true is dropped: rules turned off since', async () => {
        await upgrade();
        fs.writeFileSync(RULES_OFF(), '');
        expect(await status()).not.toContain('KB usage rules');
        fs.rmSync(RULES_OFF());
        expect(await status()).not.toContain('KB usage rules'); // dropped, not postponed
      });

      it('could not keep the rules off: says so, why, and how to stop them; status shows it once', async () => {
        writeSettings({ env: { FLEET_KB_HOOK: 'off' } });
        const dir = path.dirname(RULES_OFF());
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        fs.writeFileSync(dir, 'a file where the folder should be');
        fakeClaude();
        const HEAD = '[!] Could not check whether you had turned the KB usage rules off, or could not keep them off.';
        const out = await onConsole(false, runClaudeInstall);
        const note = out.slice(out.indexOf(HEAD));
        expect(out.split(HEAD)).toHaveLength(2);
        expect(note).toContain('    - Reason: ');
        expect(note).toContain(`To stop them, create this empty file:\n      ${RULES_OFF()}\n`);
        expect((await status()).split(HEAD)).toHaveLength(2);
        expect(await status()).not.toContain(HEAD);
      });

      it('nobody else gets a notice file', async () => {
        writeSettings({});
        fakeClaude();
        const out = await runClaudeInstall();
        expect(out).not.toContain('KB usage rules');
        expect(fs.existsSync(NOTICE())).toBe(false);
      });
    });

    it('not written: interim listed but disabled, not listed at all, or the built-in copy never laid out', async () => {
      writeSettings({ enabledPlugins: { 'fleet-kb@apra': false } });
      fakeClaude();
      const first = await runClaudeInstall();
      expect(first).not.toContain(RULES_KEPT);
      expect(fs.existsSync(KB_CONFIG())).toBe(false);

      fs.rmSync(RULES_OFF(), { force: true });
      writeSettings({});
      fakeClaude();
      const both = await runClaudeInstall(); // the recorded output holds the first run too
      expect(both.startsWith(first)).toBe(true);
      expect(both.slice(first.length)).toContain('installed successfully for');
      expect(both.slice(first.length)).not.toContain('Your KB usage rules');
      expect(fs.existsSync(KB_CONFIG())).toBe(false);

      fs.rmSync(FLEET_BASE, { recursive: true, force: true });
      writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
      install._setManifestOverride(testManifest(true, false));
      fakeClaude();
      await runClaudeInstall();
      expect(fs.existsSync(KB_CONFIG())).toBe(false); // the interim copy still prints the rules itself
    });

    it('an existing KB config is never touched', async () => {
      const existing = JSON.stringify({ provider: 'http', url: 'https://kb.example.test', token_ref: '{{secret.KB}}' });
      fs.mkdirSync(path.dirname(KB_CONFIG()), { recursive: true });
      fs.writeFileSync(KB_CONFIG(), existing);
      writeSettings({ enabledPlugins: { 'fleet-kb@apra': true } });
      fakeClaude();
      const out = await runClaudeInstall();
      expect(fs.readFileSync(KB_CONFIG(), 'utf-8')).toBe(existing);
      expect(out).not.toContain('Your KB usage rules');
    });
  });

  it('a failing interim removal is reported, never fatal', async () => {
    writeSettings({ statusLine: OUR_STATUSLINE(), enabledPlugins: { 'fleet-kb@apra': true } });
    fakeClaude({ fail: (a) => a[1] === 'uninstall' });
    const out = await runClaudeInstall();
    expect(readSettings().statusLine).toBeUndefined(); // the mod still counts as installed
    expect(out).toContain('Could not remove the interim fleet-kb@apra plugin');
    expect(out).toContain('run: claude plugin uninstall fleet-kb@apra');
    expect(out).toContain('Claude KB:   fleet-kb installed');
  });

  it('a failing fleet-kb install leaves the mod installed and the interim copy in place', async () => {
    writeSettings({ statusLine: OUR_STATUSLINE(), enabledPlugins: { 'fleet-kb@apra': true } });
    const calls = fakeClaude({ fail: (a) => a[2] === 'fleet-kb@apra-fleet-local' });
    const out = await runClaudeInstall();
    expect(calls).toEqual([MARKETPLACE_ADD, PLUGIN_INSTALL, KB_INSTALL]);
    expect(readSettings().statusLine).toBeUndefined();
    expect(out).toContain('Claude mod:  fleet-status installed');
    expect(out).toContain("Claude KB:   fleet-kb skipped: 'claude plugin install' failed");
  });

  it('npm install without node on PATH: fleet-kb still installs, run by the node install runs on', async () => {
    const calls = fakeClaude({ noNode: true });
    await runClaudeInstall();
    expect(calls).toEqual([MARKETPLACE_ADD, PLUGIN_INSTALL, KB_INSTALL]);
  });

  it('no node to run the hook (a single executable without node on PATH): fleet-kb is skipped, the mod is not', () => {
    const calls = fakeClaude({ noNode: true });
    const files = (plugin: string) => Object.entries(testManifest().claudePlugins)
      .filter(([k]) => k.startsWith(`${plugin}/`))
      .map(([k, v]) => ({ relPath: k.slice(plugin.length + 1), content: fs.readFileSync(path.resolve(__dirname, '..', v as string)) }));
    const result = mod.installClaudeMod(files('fleet-status'), { kbFiles: files('fleet-kb'), kbHookRuntime: null });
    expect(calls).toEqual([MARKETPLACE_ADD, PLUGIN_INSTALL]);
    expect(result.status === 'installed' && result.kb).toEqual({ status: 'skipped', reason: "Node.js was not found on PATH (fleet-kb's hook runs with node)" });
  });

  it('build without fleet-kb packaged: marketplace lists only the mod and no stale fleet-kb folder stays', async () => {
    fakeClaude();
    await runClaudeInstall();
    vi.mocked(console.log).mockRestore(); // keep only the second run's output
    install._setManifestOverride(testManifest(true, false));
    const calls = fakeClaude();
    const out = await runClaudeInstall();
    expect(calls).toEqual([MARKETPLACE_ADD, PLUGIN_INSTALL]);
    const market = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, '.claude-plugin', 'marketplace.json'), 'utf-8'));
    expect(market.plugins.map((p: any) => p.name)).toEqual(['fleet-status']);
    expect(fs.existsSync(path.join(PLUGINS_DIR, 'fleet-kb'))).toBe(false);
    expect(out).not.toContain('Claude KB:');
  });
});

describe('foreign statusLine, other providers', () => {
  it('agy install never overwrites a user statusLine', async () => {
    const paths = config.getProviderInstallConfig('agy');
    fs.mkdirSync(path.dirname(paths.settingsFile), { recursive: true });
    fs.writeFileSync(paths.settingsFile, JSON.stringify({ statusLine: FOREIGN_STATUSLINE }));
    const calls = fakeClaude();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await install.runInstall(['--llm', 'agy', '--skill', 'none', '--workflows', 'none']);
    expect(JSON.parse(fs.readFileSync(paths.settingsFile, 'utf-8')).statusLine).toEqual(FOREIGN_STATUSLINE);
    expect(calls).toEqual([]); // the mod is Claude-only
  });
});

it.each([
  ['malformed JSON', '{"hooks":', ' is not valid JSON', 'Close Antigravity, fix or remove the file'],
  ['empty file', '', ' is not valid JSON', 'Close Antigravity, fix or remove the file'],
  ['non-object hooks', '{"hooks":"invalid"}', ': "hooks" is not a JSON object', 'Fix this key in the file'],
])('agy install rejects hooks.json with %s without rewriting it', async (_case, content, reason, remedy) => {
  const file = path.join(HOME, '.gemini', 'config', 'hooks.json');
  const original = Buffer.from(content);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, original);
  vi.spyOn(console, 'log').mockImplementation(() => {});

  try {
    const result = install.runInstall(['--llm', 'agy', '--skill', 'none', '--workflows', 'none']);
    await expect.soft(result).rejects.toThrow(file + reason);
    await expect.soft(result).rejects.toThrow(`it was left untouched. ${remedy}, then re-run 'apra-fleet install'`);
    expect(fs.readFileSync(file)).toEqual(original);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

describe('uninstall: fleet-status mod', () => {
  // uninstallClaudeMod is what runUninstall calls for the claude provider
  // (under --skill all, before cleanupSettings); its wiring and --dry-run line
  // are pinned by tests/uninstall.test.ts's command-surface fixture.
  function uninstallMod(dryRun = false): string {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const found = mod.uninstallClaudeMod(claudePaths(), dryRun);
    const out = log.mock.calls.map((c) => c.join(' ')).join('\n');
    log.mockRestore();
    return `${found}\n${out}`;
  }

  it('runs plugin uninstall + marketplace remove, then removes the folder and leftover settings keys', async () => {
    fakeClaude();
    await runClaudeInstall();
    // what the real claude CLI leaves in settings after install
    writeSettings({ ...readSettings(), enabledPlugins: { 'fleet-status@apra-fleet-local': true, 'fleet-kb@apra-fleet-local': true, 'other@x': true },
      extraKnownMarketplaces: { 'apra-fleet-local': { source: { source: 'directory', path: PLUGINS_DIR } } },
      statusLine: FOREIGN_STATUSLINE });
    const calls = fakeClaude();

    const out = uninstallMod();

    expect(calls).toEqual([
      ['plugin', 'uninstall', 'fleet-status@apra-fleet-local', '--scope', 'user'],
      ['plugin', 'uninstall', 'fleet-kb@apra-fleet-local', '--scope', 'user'],
      ['plugin', 'marketplace', 'remove', 'apra-fleet-local'],
    ]);
    expect(fs.existsSync(PLUGINS_DIR)).toBe(false);
    const s = readSettings();
    expect(s.enabledPlugins).toEqual({ 'other@x': true });
    expect(s.extraKnownMarketplaces).toEqual({});
    expect(s.statusLine).toEqual(FOREIGN_STATUSLINE); // never ours to remove
    expect(out).toContain(`Removing fleet-status Claude Code mod (fleet-status@apra-fleet-local): ${PLUGINS_DIR}`);
  });

  it('is best-effort: claude CLI failures (already removed) do not stop the folder removal', async () => {
    fakeClaude();
    await runClaudeInstall();
    fakeClaude({ fail: () => true });
    expect(uninstallMod()).toMatch(/^true/);
    expect(fs.existsSync(PLUGINS_DIR)).toBe(false);
  });

  it('claude CLI missing: still removes the folder and the settings keys', async () => {
    fakeClaude();
    await runClaudeInstall();
    writeSettings({ enabledPlugins: { 'fleet-status@apra-fleet-local': true, 'fleet-kb@apra-fleet-local': true }, extraKnownMarketplaces: { 'apra-fleet-local': {} } });
    const calls = fakeClaude({ missing: true });
    uninstallMod();
    expect(calls).toEqual([]);
    expect(fs.existsSync(PLUGINS_DIR)).toBe(false);
    expect(readSettings()).toEqual({ enabledPlugins: {}, extraKnownMarketplaces: {} });
  });

  it('dry-run prints the plan and changes nothing', async () => {
    fakeClaude();
    await runClaudeInstall();
    const calls = fakeClaude();
    const out = uninstallMod(true);
    expect(calls).toEqual([]);
    expect(fs.existsSync(PLUGINS_DIR)).toBe(true);
    expect(out).toContain('Removing fleet-status Claude Code mod');
  });

  it('nothing installed: returns false, no line, no claude calls', () => {
    const calls = fakeClaude();
    const out = uninstallMod();
    expect(calls).toEqual([]);
    expect(out).toBe('false\n');
  });
});
