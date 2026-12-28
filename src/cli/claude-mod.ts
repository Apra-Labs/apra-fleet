/**
 * The fleet-status Claude Code mod (plugins/claude-code/fleet-status/): a
 * plugin with function hooks that shows apra-fleet member status in Claude
 * Code's status line and a /fleet-status pane, reading the fleet_snapshot MCP
 * tool. `apra-fleet install --llm claude` installs it in place of the
 * statusLine script; uninstall removes it.
 *
 * The same marketplace also carries the fleet-kb plugin
 * (plugins/claude-code/fleet-kb/): a SessionStart hook with the session's KB
 * scope, and a /fleet-kb:kb skill. It is installed after
 * fleet-status; its failure never affects fleet-status or the statusLine.
 * fleet-kb was first published as an interim copy in the public plugin
 * marketplace (fleet-kb@apra). Claude Code loads only one plugin of a given
 * name -- the one enabled first -- so a leftover interim copy would shadow this
 * one: install removes it.
 *
 * Layout on disk -- a local folder marketplace under the apra-fleet home:
 *   <FLEET_BASE>/claude-plugins/.claude-plugin/marketplace.json  (apra-fleet-local)
 *   <FLEET_BASE>/claude-plugins/fleet-status/...                  (the status plugin)
 *   <FLEET_BASE>/claude-plugins/fleet-kb/...                      (the KB plugin)
 * A plugin installed from a folder marketplace whose entry is a relative path
 * is read from that folder, so an upgrade only re-copies the files.
 *
 * Every `claude` call is argv-based (no shell, no variable expansion), with
 * windowsHide and an explicit timeout. This module must not import install.ts:
 * uninstall.ts uses it and its tests mock install.ts wholesale.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isAbsoluteWindowsPath, windowsExecutable } from '../os/windows-executable.js';
import { FLEET_BASE, readConfig, writeConfig, type ProviderInstallConfig } from './config.js';
import { findExecutableOnPath, splitPath } from '../utils/find-on-path.js';

export const CLAUDE_MOD_MARKETPLACE = 'apra-fleet-local';
export const CLAUDE_MOD_PLUGIN = 'fleet-status';
export const CLAUDE_MOD_ID = `${CLAUDE_MOD_PLUGIN}@${CLAUDE_MOD_MARKETPLACE}`;
/** Repo-relative source folder of the mod (packaged as the claudePlugins manifest section). */
export const CLAUDE_MOD_SOURCE_DIR = 'plugins/claude-code/fleet-status';

export const CLAUDE_KB_PLUGIN = 'fleet-kb';
export const CLAUDE_KB_ID = `${CLAUDE_KB_PLUGIN}@${CLAUDE_MOD_MARKETPLACE}`;
/** Repo-relative source folder of the KB plugin (packaged in the same claudePlugins manifest section). */
export const CLAUDE_KB_SOURCE_DIR = 'plugins/claude-code/fleet-kb';
/** The interim copy of fleet-kb from the public plugin marketplace, which this one replaces. */
export const CLAUDE_KB_INTERIM_ID = `${CLAUDE_KB_PLUGIN}@apra`;

/** Every plugin apra-fleet ships into its local marketplace, in install order. */
export const CLAUDE_LOCAL_PLUGINS: ReadonlyArray<{ name: string; sourceDir: string; description: string }> = [
  { name: CLAUDE_MOD_PLUGIN, sourceDir: CLAUDE_MOD_SOURCE_DIR, description: 'apra-fleet member status in the status line and a /fleet-status pane.' },
  { name: CLAUDE_KB_PLUGIN, sourceDir: CLAUDE_KB_SOURCE_DIR, description: 'KB scope at session start, and a /fleet-kb:kb guide.' },
];

/**
 * Paths (relative to the mod folder, forward slashes) that are authoring-time
 * only and never shipped: generated type stubs (gitignored, ~1MB), tests, and
 * the tsconfig that extends those stubs. Mirrored EXACTLY by
 * scripts/gen-sea-config.mjs (claudeModRuntimeFile) so the SEA binary and a
 * dev/npm install ship the same tree.
 */
const CLAUDE_MOD_EXCLUDED_DIRS = new Set(['tests', 'test', 'node_modules']);
export function isClaudeModRuntimeFile(relPath: string): boolean {
  const p = relPath.replace(/\\/g, '/');
  if (p === 'tsconfig.json') return false;
  if (p.startsWith('.claude-plugin/types/')) return false;
  const parts = p.split('/');
  if (parts.slice(0, -1).some((d) => CLAUDE_MOD_EXCLUDED_DIRS.has(d))) return false;
  if (parts[parts.length - 1] === '.gitignore') return false;
  return true;
}

/** <apra-fleet home>/claude-plugins -- the local marketplace root. */
export function claudePluginsDir(): string {
  return path.join(FLEET_BASE, 'claude-plugins');
}

/** The marketplace manifest written next to the plugin folders; lists only the plugins written. */
export function claudeModMarketplaceJson(names: readonly string[] = CLAUDE_LOCAL_PLUGINS.map((p) => p.name)): string {
  return JSON.stringify({
    name: CLAUDE_MOD_MARKETPLACE,
    owner: { name: 'Apra Labs' },
    description: 'Claude Code plugins installed locally by apra-fleet.',
    plugins: CLAUDE_LOCAL_PLUGINS.filter((p) => names.includes(p.name)).map((p) => ({
      name: p.name,
      source: `./${p.name}`,
      description: p.description,
    })),
  }, null, 2) + '\n';
}

// --- statusLine ownership (all providers) ---

/**
 * True when `statusLine` is the entry apra-fleet install wrote: its command
 * runs apra-fleet's fleet-statusline script. Anything else is the user's own
 * and is never overwritten or removed.
 */
export function isApraFleetStatusLine(statusLine: unknown): boolean {
  const cmd = (statusLine as { command?: unknown } | null | undefined)?.command;
  return typeof cmd === 'string' && cmd.includes('fleet-statusline');
}

/** Remove the statusLine from `paths`' settings only if apra-fleet wrote it. Returns true when removed. */
export function removeApraFleetStatusLine(paths: ProviderInstallConfig): boolean {
  const settings = readConfig(paths);
  if (!settings.statusLine || !isApraFleetStatusLine(settings.statusLine)) return false;
  delete settings.statusLine;
  writeConfig(paths, settings);
  return true;
}

// --- claude CLI: injectable deps + explicit test-mode gate ---
//
// Same pattern as install.ts's dolt / fleet-se steps: the real step spawns the
// user's `claude` binary and edits ~/.claude/settings.json, so in NODE_ENV=test
// it is skipped UNLESS APRA_FLEET_ENABLE_CLAUDE_MOD_STEP=1 is set (tests that
// opt in inject fakes via _setClaudeModDeps and never reach the real HOME).

export interface ClaudeModDeps {
  /** Absolute path of the claude executable, or null when it is not on PATH. */
  resolveClaude: () => string | null;
  /** Absolute path of node, or null when it is not on PATH (fleet-kb's hook needs it). */
  resolveNode: () => string | null;
  /** Run `file args...`; resolves on exit 0, throws (with stderr/stdout attached) otherwise. */
  exec: (file: string, args: string[], timeoutMs: number) => void;
}

/** Quote one argument for a cmd.exe command line (Windows paths never contain `"`). */
function cmdQuote(arg: string): string {
  return /[\s"&|<>^()%!,;=]/.test(arg) ? `"${arg}"` : arg;
}

/**
 * The spawn for `file args...` without a shell. Node refuses to spawn a
 * .cmd/.bat (npm's claude.cmd) without a shell (CVE-2024-27980), and
 * shell:true would join argv unquoted -- so for those the cmd.exe line is
 * built here with every argument quoted and passed verbatim. Exported for tests.
 */
export function claudeSpawnSpec(
  file: string, args: string[], platform: NodeJS.Platform = process.platform, comSpec = process.env.ComSpec,
): { cmd: string; argv: string[]; verbatim: boolean } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    // A ComSpec that is not an absolute path to cmd.exe would be searched in the cwd: use the resolver instead.
    const comSpecOk = !!comSpec && isAbsoluteWindowsPath(comSpec) && /^cmd\.exe$/i.test(path.win32.basename(comSpec));
    return { cmd: comSpecOk ? comSpec! : windowsExecutable('cmd.exe'), argv: ['/d', '/s', '/c', `"${[file, ...args].map(cmdQuote).join(' ')}"`], verbatim: true };
  }
  return { cmd: file, argv: args, verbatim: false };
}

function realExec(file: string, args: string[], timeoutMs: number): void {
  const spec = claudeSpawnSpec(file, args);
  const r = spawnSync(spec.cmd, spec.argv, {
    stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, windowsHide: true, encoding: 'utf-8', windowsVerbatimArguments: spec.verbatim,
  });
  if (r.error) throw Object.assign(r.error, { stdout: r.stdout, stderr: r.stderr });
  if (r.status !== 0) {
    throw Object.assign(new Error(`exited ${r.status ?? r.signal}`), { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr });
  }
}

/**
 * The claude executable on PATH, without a shell. On Windows only real
 * launchers count (claude.exe from the native installer, claude.cmd/.bat from
 * npm): npm also drops an extensionless POSIX `claude` shim next to the .cmd,
 * which a plain PATHEXT walk ('' first) would pick and which cannot be spawned.
 */
function resolveClaudeOnPath(): string | null {
  if (process.platform !== 'win32') return findExecutableOnPath('claude');
  for (const dir of splitPath(process.env.PATH ?? '', 'win32')) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const candidate = path.win32.join(dir, `claude${ext}`);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* not here */ }
    }
  }
  return null;
}

const realClaudeModDeps: ClaudeModDeps = {
  resolveClaude: resolveClaudeOnPath,
  resolveNode: () => findExecutableOnPath('node'),
  exec: realExec,
};
let claudeModDeps: ClaudeModDeps = realClaudeModDeps;
/** Test-only: inject fakes for the claude CLI calls. */
export function _setClaudeModDeps(overrides: Partial<ClaudeModDeps>): void {
  claudeModDeps = { ...realClaudeModDeps, ...overrides };
}
/** Test-only: restore the real claude CLI deps. */
export function _resetClaudeModDeps(): void {
  claudeModDeps = realClaudeModDeps;
}
export function claudeModStepEnabled(): boolean {
  if (process.env.NODE_ENV !== 'test') return true;
  return process.env.APRA_FLEET_ENABLE_CLAUDE_MOD_STEP === '1';
}

/** Per-call timeout for each `claude plugin ...` command. */
const CLAUDE_CLI_TIMEOUT_MS = 60_000;

/** One printable ASCII line describing why a claude call failed. */
function failureText(err: unknown): string {
  const e = err as { code?: string; status?: number | null; signal?: string | null; stderr?: unknown; stdout?: unknown; message?: string };
  if (e?.code === 'ETIMEDOUT' || e?.signal === 'SIGTERM') return `timed out after ${CLAUDE_CLI_TIMEOUT_MS / 1000}s`;
  if (e?.code === 'ENOENT') return 'claude executable could not be started (ENOENT)';
  const pick = (v: unknown) => String(v ?? '').split(/\r?\n/).map((l) => l.replace(/[^\x20-\x7e]/g, '').trim()).find(Boolean);
  const detail = pick(e?.stderr) ?? pick(e?.stdout) ?? pick(e?.message) ?? 'unknown error';
  return typeof e?.status === 'number' ? `exit ${e.status}: ${detail}` : detail;
}

/** The fleet-kb part of an install: its own outcome, never the mod's. */
export type ClaudeKbResult =
  | { status: 'installed'; interim?: 'removed' | { failed: string } }
  | { status: 'skipped'; reason: string };

export type ClaudeModResult =
  | { status: 'installed'; dir: string; note?: string; kb?: ClaudeKbResult }
  | { status: 'skipped'; reason: string };

/** True when Claude's settings already have the mod enabled (an earlier install registered it). */
export function claudeModRegistered(paths: ProviderInstallConfig): boolean {
  return hasKey(readConfig(paths).enabledPlugins, CLAUDE_MOD_ID);
}

/** True when Claude's user settings have the built-in fleet-kb enabled. */
export function claudeKbEnabled(paths: ProviderInstallConfig): boolean {
  return readConfig(paths).enabledPlugins?.[CLAUDE_KB_ID] === true;
}

/** True when Claude's user settings list the interim marketplace copy of fleet-kb. */
export function claudeKbInterimInstalled(paths: ProviderInstallConfig): boolean {
  return hasKey(readConfig(paths).enabledPlugins, CLAUDE_KB_INTERIM_ID);
}

/** True when Claude's user settings have the interim copy of fleet-kb enabled (listed as false: not enabled). */
export function claudeKbInterimEnabled(paths: ProviderInstallConfig): boolean {
  const enabled = readConfig(paths).enabledPlugins as Record<string, unknown> | undefined;
  return hasKey(enabled, CLAUDE_KB_INTERIM_ID) && enabled![CLAUDE_KB_INTERIM_ID] === true;
}

/**
 * True when the user turned the fleet-kb hook's rules off, in this environment
 * or in the env block of Claude's user settings: the switches of hookMode in
 * the plugin's hooks/session-start.mjs (FLEET_KB_HOOK, APRA_FLEET_KB_RULES), or
 * the interim plugin disabled.
 */
export function claudeKbRulesOff(paths: ProviderInstallConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  const settings = readConfig(paths);
  if (settings.enabledPlugins?.[CLAUDE_KB_INTERIM_ID] === false) return true;
  const settingsEnv = settings.env as Record<string, unknown> | undefined;
  return [env, settingsEnv ?? {}].some((e) =>
    /^off$/i.test(String(e.APRA_FLEET_KB_RULES ?? '')) ||
    ['off', '0', 'false', 'no', 'scope-only'].includes(String(e.FLEET_KB_HOOK ?? '').trim().toLowerCase()));
}

/**
 * True when the local marketplace holds the built-in fleet-kb: the same check
 * the plugin's hook makes (builtinInstalled in hooks/session-start.mjs). Once
 * it holds, the interim copy's hook stops printing the rules, whatever the
 * claude CLI steps did.
 */
export function claudeKbBuiltinOnDisk(): boolean {
  const dir = claudePluginsDir();
  try {
    if (!fs.existsSync(path.join(dir, CLAUDE_KB_PLUGIN, '.claude-plugin', 'plugin.json'))) return false;
    const market = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'), 'utf-8'));
    return market?.name === CLAUDE_MOD_MARKETPLACE && Array.isArray(market.plugins) &&
      market.plugins.some((p: { name?: unknown } | null) => p?.name === CLAUDE_KB_PLUGIN);
  } catch {
    return false;
  }
}

/**
 * Install (or upgrade) the fleet-status mod for Claude Code. `files` are the
 * mod's runtime files relative to the mod folder. Never throws: any failure is
 * returned as `skipped` with a one-line reason, and the caller keeps the
 * statusLine fallback. `installed` only when BOTH
 *   claude plugin marketplace add <dir> --scope user
 *   claude plugin install fleet-status@apra-fleet-local --scope user
 * exited 0 (both are idempotent: re-running them on an existing install exits 0).
 *
 * `opts.kbFiles` are the fleet-kb plugin's files (relative to its folder). When
 * packaged, they are written beside the mod and, once the mod is installed,
 * `claude plugin install fleet-kb@apra-fleet-local` runs; after that succeeds and
 * `opts.kbInterimInstalled` says the interim copy is enabled,
 * `claude plugin uninstall fleet-kb@apra --scope user` removes it. Both report in
 * `kb` and never change the mod's own result. fleet-kb's hook runs with node
 * (`opts.kbHookRuntime`), so it is skipped when there is none.
 */
export function installClaudeMod(
  files: Array<{ relPath: string; content: Buffer | string }>,
  opts: {
    alreadyRegistered?: boolean; kbFiles?: Array<{ relPath: string; content: Buffer | string }>; kbInterimInstalled?: boolean;
    /** The node the fleet-kb hook runs with (install's kbHookRuntime); undefined: the node on PATH. */
    kbHookRuntime?: string | null;
    /** Runs once the files are on disk, before any claude CLI step (so before the interim copy is removed). */
    onFilesWritten?: () => void;
  } = {},
): ClaudeModResult {
  const runtime = files.filter((f) => isClaudeModRuntimeFile(f.relPath));
  if (!hasManifest(runtime)) {
    return { status: 'skipped', reason: 'the mod files are not packaged in this apra-fleet build' };
  }
  const kbRuntime = (opts.kbFiles ?? []).filter((f) => isClaudeModRuntimeFile(f.relPath));
  const kbPackaged = hasManifest(kbRuntime);
  const deps = claudeModDeps;
  let claude: string | null;
  try { claude = deps.resolveClaude(); } catch { claude = null; }
  const dir = claudePluginsDir();
  // An earlier install already registered the mod, which Claude reads in place
  // from `dir`: refresh the files even without the CLI (e.g. an update run with
  // a narrow PATH), rather than falling back to the statusLine script and
  // showing fleet status twice.
  const refreshOnly = !claude && opts.alreadyRegistered === true && fs.existsSync(dir);
  if (!claude && !refreshOnly) return { status: 'skipped', reason: "the 'claude' CLI was not found on PATH" };

  try {
    writePluginFolder(path.join(dir, CLAUDE_MOD_PLUGIN), runtime);
    // A build without fleet-kb leaves no stale copy behind.
    if (kbPackaged) writePluginFolder(path.join(dir, CLAUDE_KB_PLUGIN), kbRuntime);
    else removePluginFolder(path.join(dir, CLAUDE_KB_PLUGIN));
    fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'),
      claudeModMarketplaceJson(kbPackaged ? [CLAUDE_MOD_PLUGIN, CLAUDE_KB_PLUGIN] : [CLAUDE_MOD_PLUGIN]));
  } catch (err) {
    return { status: 'skipped', reason: `could not write ${dir}: ${(err as Error).message}` };
  }

  opts.onFilesWritten?.();

  if (!claude) {
    return { status: 'installed', dir, note: "already registered; files refreshed (the 'claude' CLI was not found on PATH)" };
  }

  const steps: string[][] = [
    ['plugin', 'marketplace', 'add', dir, '--scope', 'user'],
    ['plugin', 'install', CLAUDE_MOD_ID, '--scope', 'user'],
  ];
  for (const args of steps) {
    try {
      deps.exec(claude, args, CLAUDE_CLI_TIMEOUT_MS);
    } catch (err) {
      // An old claude without the `plugin` subcommand lands here too (non-zero exit).
      return { status: 'skipped', reason: `'claude ${args.slice(0, 3).join(' ')}' failed (${failureText(err)})` };
    }
  }
  if (!kbPackaged) return { status: 'installed', dir };
  const hookRuntime = opts.kbHookRuntime !== undefined ? opts.kbHookRuntime : nodeOnPath();
  return { status: 'installed', dir, kb: installClaudeKb(claude, opts.kbInterimInstalled === true, hookRuntime) };
}

function hasManifest(files: Array<{ relPath: string }>): boolean {
  return files.some((f) => f.relPath.replace(/\\/g, '/') === '.claude-plugin/plugin.json');
}

/**
 * Delete a plugin folder, retrying for up to about 5 s: a scanner or indexer can
 * hold a file open for a moment on Windows, and giving up leaves it half deleted.
 */
function removePluginFolder(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Replace one plugin folder with `files`; clearing first drops files a newer version no longer ships. */
function writePluginFolder(pluginDir: string, files: Array<{ relPath: string; content: Buffer | string }>): void {
  removePluginFolder(pluginDir);
  for (const f of files) {
    const dest = path.join(pluginDir, ...f.relPath.replace(/\\/g, '/').split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.content);
  }
}

/** Absolute path of node on PATH, or null (the fleet-kb hook runs with node, in every client). */
export function nodeOnPath(): string | null {
  try { return claudeModDeps.resolveNode(); } catch { return null; }
}

/** Register fleet-kb with the claude CLI, then remove the interim copy it replaces. Never throws. */
function installClaudeKb(claude: string, interimInstalled: boolean, runtime: string | null): ClaudeKbResult {
  const deps = claudeModDeps;
  if (!runtime) return { status: 'skipped', reason: "Node.js was not found on PATH (fleet-kb's hook runs with node)" };
  try {
    deps.exec(claude, ['plugin', 'install', CLAUDE_KB_ID, '--scope', 'user'], CLAUDE_CLI_TIMEOUT_MS);
  } catch (err) {
    return { status: 'skipped', reason: `'claude plugin install' failed (${failureText(err)})` };
  }
  if (!interimInstalled) return { status: 'installed' };
  try {
    deps.exec(claude, ['plugin', 'uninstall', CLAUDE_KB_INTERIM_ID, '--scope', 'user'], CLAUDE_CLI_TIMEOUT_MS);
    return { status: 'installed', interim: 'removed' };
  } catch (err) {
    return { status: 'installed', interim: { failed: failureText(err) } };
  }
}

function hasKey(obj: unknown, key: string): boolean {
  return !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Remove the fleet-status mod and fleet-kb: best-effort `claude plugin uninstall` and
 * `claude plugin marketplace remove` (non-zero exits mean "already gone"),
 * then the claude-plugins folder, and finally any leftover plugin/marketplace
 * keys in Claude's settings (for when the claude CLI is unavailable). Prints
 * one plan line (also under --dry-run). Returns true when anything was found.
 */
export function uninstallClaudeMod(paths: ProviderInstallConfig, dryRun: boolean): boolean {
  const dir = claudePluginsDir();
  const settings = readConfig(paths);
  const inSettings = hasKey(settings.enabledPlugins, CLAUDE_MOD_ID) || hasKey(settings.enabledPlugins, CLAUDE_KB_ID) ||
    hasKey(settings.extraKnownMarketplaces, CLAUDE_MOD_MARKETPLACE);
  const onDisk = fs.existsSync(dir);
  if (!onDisk && !inSettings) return false;

  console.log(`  - Removing fleet-status Claude Code mod (${CLAUDE_MOD_ID}): ${dir}`);
  if (dryRun) return true;

  if (claudeModStepEnabled()) {
    let claude: string | null = null;
    try { claude = claudeModDeps.resolveClaude(); } catch { /* not on PATH */ }
    if (claude) {
      for (const args of [
        ['plugin', 'uninstall', CLAUDE_MOD_ID, '--scope', 'user'],
        ['plugin', 'uninstall', CLAUDE_KB_ID, '--scope', 'user'],
        ['plugin', 'marketplace', 'remove', CLAUDE_MOD_MARKETPLACE],
      ]) {
        try { claudeModDeps.exec(claude, args, CLAUDE_CLI_TIMEOUT_MS); } catch { /* already removed */ }
      }
    }
  }

  if (onDisk) removePluginFolder(dir);

  // Re-read: the claude CLI above edits the same settings file.
  const after = readConfig(paths);
  let changed = false;
  for (const id of [CLAUDE_MOD_ID, CLAUDE_KB_ID]) {
    if (hasKey(after.enabledPlugins, id)) {
      delete after.enabledPlugins[id];
      changed = true;
    }
  }
  if (hasKey(after.extraKnownMarketplaces, CLAUDE_MOD_MARKETPLACE)) {
    delete after.extraKnownMarketplaces[CLAUDE_MOD_MARKETPLACE];
    changed = true;
  }
  if (changed) writeConfig(paths, after);
  return true;
}
