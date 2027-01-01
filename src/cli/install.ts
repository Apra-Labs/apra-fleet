import fs from 'node:fs';
import { getOrCreateMemberAccessSecret, MEMBER_SECRET_HEADER, readMemberAccessSecret } from '../services/member-access-secret.js';
import { claudeUserConfigPath, refreshClaudeLocalScopeEntries, updateClaudeConfigFile, pruneLeakedTestProjectKeys } from '../services/claude-local-scope-mcp.js';
import path from 'node:path';
import os from 'node:os';
import { execSync, execFileSync } from 'node:child_process';
import { serverVersion } from '../version.js';
import type { LlmProvider } from '../types.js';
import { BUILTIN_DEFAULT_PORT, DEFAULT_PORT, DEFAULT_HOST, LOG_FILE_PATH, isNonDefaultInstance, recordedMemberInstallPort, resolveServerPort, validPort } from '../paths.js';
import { getServiceManager } from '../services/service-manager/index.js';
import type { ServiceManager } from '../services/service-manager/types.js';
import { awaitsLogin, LINUX_UNIT_NAME, MACOS_PLIST_LABEL, WINDOWS_TASK_NAME } from '../services/service-manager/types.js';
import {
  BIN_DIR,
  HOOKS_DIR,
  SCRIPTS_DIR,
  getProviderInstallConfig,
  readConfig,
  readFileBytesOrNull,
  readInstallConfig,
  writeOwnerOnlyFile,
  writeConfig,
  writeInstallConfig,
  PROVIDER_STANDARD_MODELS,
  INSTALLABLE_LLM_PROVIDERS,
  ProviderInstallConfig
} from './config.js';
import { transformAgentForOpenCode, transformAgentForAgy, transformAgentForClaude, transformAgentForCodex, installedAgentRelPath } from './agent-transform.js';
import { FLEET_DIR } from '../paths.js';
import { KB_CONFIG_PATH, KB_USAGE_RULES_OFF_PATH, kbConfigPresent, turnKbUsageRulesOff, writeEmptyKbConfigIfAbsent } from '../services/knowledge/kb-config.js';
import { extractWorkflowSubsystemAssets, extractGatewayAssets } from './workflow-assets.js';
import { isRetiredPrAgent, removeRetiredPrAgents } from './retired-pr-reviewer.js';
import { downloadAndExtractDolt, verifyDolt, probePathDolt } from './dolt-install.js';
import { installBeads, beadsMismatchLines, beadsLinkLossWarning, type BeadsInstallDeps, type BeadsInstallResult } from './beads-install.js';
import { DOLT_VERSION } from './dolt-install.js';
import { checkPinnedVersion } from './version-pin.js';
import { runUserPathStep, type UserPathStepOptions, type UserPathStepResult } from './user-path.js';
import {
  classifyRunningServer, relevantServerPids, getInstallDataDir, getProcessApraFleet, liveInstancePidForDataDir, memberForceMayStop, fullInstallRefusalText, selfInvocationLines, fleetCommand,
  writeMemberInstallMarker, clearMemberInstallMarker, recordFullInstallPort, FORCE_STOP_FULL_INSTALL_FLAG,
  CONVERT_MEMBER_HOST_FLAG, MEMBER_HOST_FULL_INSTALL_CODE, readMemberInstallMarker, memberHostRefusalText,
} from './install-guard.js';
import { FLEET_SE_MIN_NODE, nodeVersionSatisfies } from '../services/service-manager/supervisor-toolchain.js';
import { parseSupervisorAutostartFlags, installSupervisorAutostart, supervisorPortChangeRefusal, isRegistrationOnly, runRegistrationOnly, restartRegisteredSupervisors, SUPERVISOR_AUTOSTART_FLAG, SUPERVISOR_PORT_FLAG, BEADS_DIR_FLAG } from './supervisor-autostart.js';
import { detectRunningFleetSe, fleetSeRefusalText, fleetSeRerunArgs, realFleetSeProbes, installFleetSeTarget, IGNORE_RUNNING_SPRINTS_FLAG, type FleetSeProbes } from './fleet-se-guard.js';
import { clearKbRulesNotes, saveKbRulesNote, type KbRulesNote } from '../services/knowledge/kb-rules-notice.js';
import { writeServiceNotice, appendServiceNotice, clearServiceNoticeContaining, SERVICE_NOTICE_PATH } from '../services/service-notice.js';
import { convertClaudeAllowToAgyPermissions, formatAgyPermissionRules } from '../providers/agy.js';
import { isPidAlive, isApraFleetProcess } from '../utils/process-utils.js';
import { codeIntelPathWarning, findExecutableOnPath } from '../utils/find-on-path.js';
import { writeCodeIntelConfig, codeIntelInstallNotice, codeIntelInvalidConfigWarning } from './code-intel-config.js';
import { removeRetiredPmAssets, withoutRetiredPmPermissions } from './retired-pm-assets.js';
import { gitBashCandidates } from '../os/git-bash-candidates.js';
import {
  CLAUDE_KB_INTERIM_ID, CLAUDE_KB_PLUGIN, claudePluginsDir, nodeOnPath, CLAUDE_LOCAL_PLUGINS, CLAUDE_MOD_PLUGIN, claudeKbInterimInstalled, claudeModRegistered,
  claudeKbBuiltinOnDisk, claudeKbEnabled, claudeKbInterimEnabled, claudeKbRulesOff, claudeModStepEnabled, installClaudeMod, isApraFleetStatusLine,
  isClaudeModRuntimeFile, removeApraFleetStatusLine, type ClaudeModResult,
} from './claude-mod.js';

// --- Dolt CLI install step: injectable deps + explicit gate ---
//
// The dolt install step below does a REAL network download (~40MB from
// GitHub) and, unless already installed, a real `dolt version` / scratch
// `dolt sql-server` smoke test (see dolt-install.ts verifyDolt). That is
// correct behavior in production but far too slow and non-hermetic to run
// unconditionally from every unit test that happens to call runInstall()
// without caring about dolt at all. Mirrors the interactive-bootstrap gate
// in register-member.ts:
// 1. Dependency injection: doltStepDeps.downloadAndExtractDolt / .verifyDolt
//    default to the real implementations but can be swapped for fakes in tests.
// 2. Explicit gate: in NODE_ENV=test (set globally by tests/setup.ts), the
//    whole step is skipped (dolt reported as "not available", non-fatal, same
//    as a real failure) UNLESS APRA_FLEET_ENABLE_DOLT_INSTALL=1 is also set --
//    an explicit, opt-in escape hatch for tests that specifically want to
//    exercise this path (and are expected to inject fakes via
//    _setDoltStepDeps when they do).
export interface DoltStepDeps {
  downloadAndExtractDolt: typeof downloadAndExtractDolt;
  verifyDolt: typeof verifyDolt;
  probePathDolt: typeof probePathDolt;
}
const realDoltStepDeps: DoltStepDeps = { downloadAndExtractDolt, verifyDolt, probePathDolt };
let doltStepDeps: DoltStepDeps = realDoltStepDeps;
/** Test-only: inject fakes for the dolt CLI install step's download/verify calls. */
export function _setDoltStepDeps(overrides: Partial<DoltStepDeps>): void {
  doltStepDeps = { ...realDoltStepDeps, ...overrides };
}
/** Test-only: restore the real (non-mocked) dolt step dependencies. */
export function _resetDoltStepDeps(): void {
  doltStepDeps = realDoltStepDeps;
}

/** Real transports for the Beads step (execFileSync is mocked by the install tests). */
function beadsStepDeps(): BeadsInstallDeps {
  return {
    platform: process.platform,
    exec: (cmd, args, opts) => execFileSync(cmd, args, { stdio: 'pipe', encoding: 'utf-8', shell: opts.shell, windowsHide: true }) as unknown as string,
    findOnPath: name => findExecutableOnPath(name),
    existsSync: p => fs.existsSync(p),
    mkdirSync: p => { fs.mkdirSync(p, { recursive: true }); },
    rmSync: p => { fs.rmSync(p, { recursive: true, force: true }); },
    copyFileSync: (src, dest) => fs.copyFileSync(src, dest),
    chmodSync: (p, mode) => fs.chmodSync(p, mode),
  };
}

/** This host's name for the [!] lines; never throws. */
function installHostName(): string {
  try {
    const h = typeof os.hostname === 'function' ? os.hostname() : '';
    return h || 'this host';
  } catch {
    return 'this host';
  }
}

export { beadsMismatchLines };

function doltStepEnabled(): boolean {
  if (process.env.NODE_ENV !== 'test') return true;
  return process.env.APRA_FLEET_ENABLE_DOLT_INSTALL === '1';
}

// --- fleet-se prerequisite check (Node.js 22.16+ and npm on PATH) ---
//
// fleet-se (fleet-sprint, supervisor, bd) needs a SYSTEM Node.js >= 22.16.0
// and npm; apra-fleet core does not. Checked up front in runInstall (only when
// workflows are being installed) so a missing prerequisite fails loudly before
// anything is stopped or written. Same DI + NODE_ENV=test gate shape as the
// dolt step above: skipped under NODE_ENV=test unless
// APRA_FLEET_ENABLE_FLEET_SE_PREREQ_CHECK=1 (tests then inject fake probes).
export interface FleetSePrereqProbes {
  nodeVersion: () => string | null;
  npmVersion: () => string | null;
}

function probeVersion(cmd: string, shell: boolean): string | null {
  try {
    const out = execFileSync(cmd, ['--version'], { stdio: 'pipe', encoding: 'utf-8', timeout: 15_000, shell, windowsHide: true });
    return String(out).trim() || null;
  } catch {
    return null;
  }
}
// System node from PATH, NOT process.version (in SEA mode that is the embedded runtime).
// node/npm can be .cmd shims on Windows (nvm-windows, corporate wrappers), so both need shell:true.
const realFleetSePrereqProbes: FleetSePrereqProbes = {
  nodeVersion: () => probeVersion('node', true),
  npmVersion: () => probeVersion('npm', true),
};
let fleetSePrereqProbes: FleetSePrereqProbes = realFleetSePrereqProbes;
/** Test-only: the real (non-overridden) probes, to assert their exec options. */
export const _realFleetSePrereqProbes = realFleetSePrereqProbes;
/** Test-only: inject fake probes for the fleet-se prerequisite check. */
export function _setFleetSePrereqProbes(overrides: Partial<FleetSePrereqProbes>): void {
  fleetSePrereqProbes = { ...realFleetSePrereqProbes, ...overrides };
}
/** Test-only: restore the real fleet-se prerequisite probes. */
export function _resetFleetSePrereqProbes(): void {
  fleetSePrereqProbes = realFleetSePrereqProbes;
}

// Running fleet-sprint supervisor/sprint guard (fleet-se-guard.ts): same
// injectable-probes + NODE_ENV=test gate as the prereq check above, so unit
// tests never probe the real port 8787 or tmp lock dir.
let fleetSeProbes: FleetSeProbes = realFleetSeProbes;
/** Test-only: inject fake probes for the running fleet-sprint guard. */
export function _setFleetSeProbes(overrides: Partial<FleetSeProbes>): void {
  fleetSeProbes = { ...realFleetSeProbes, ...overrides };
}
/** Test-only: restore the real running fleet-sprint guard probes. */
export function _resetFleetSeProbes(): void {
  fleetSeProbes = realFleetSeProbes;
}
/**
 * True when a live apra-fleet server relevant to THIS install is recorded -- the
 * same classification the running-server guard uses. The fleet-sprint refusal
 * reads it to put --force on its rerun line. Overridable for tests.
 */
function realLiveServerProbe(): boolean {
  try {
    return (isSea() || isNpmGlobalInstall()) && isApraFleetRunning() && classifyRunningServer(BIN_DIR)?.relevant === true;
  } catch {
    return false;
  }
}
let liveServerProbe: () => boolean = realLiveServerProbe;
/** Test-only: replace the live-server probe used by the fleet-sprint refusal. */
export function _setLiveServerProbe(probe: (() => boolean) | null): void {
  liveServerProbe = probe ?? realLiveServerProbe;
}
/** The probes the running fleet-sprint guard uses (shared with update.ts). */
export function currentFleetSeProbes(): FleetSeProbes { return fleetSeProbes; }
export function fleetSeGuardEnabled(): boolean {
  if (process.env.NODE_ENV !== 'test') return true;
  return process.env.APRA_FLEET_ENABLE_FLEET_SE_GUARD === '1';
}

function fleetSePrereqCheckEnabled(): boolean {
  if (process.env.NODE_ENV !== 'test') return true;
  return process.env.APRA_FLEET_ENABLE_FLEET_SE_PREREQ_CHECK === '1';
}

export function checkFleetSePrereqs(probes: FleetSePrereqProbes): { ok: boolean; missing: string[]; message: string } {
  const missing: string[] = [];
  const causes: string[] = [];
  const minNode = FLEET_SE_MIN_NODE.join('.');
  const node = probes.nodeVersion();
  if (node === null) {
    missing.push('node');
    causes.push('Node.js not found on PATH');
  } else if (!nodeVersionSatisfies(node)) {
    missing.push('node');
    causes.push(`Node.js ${node.trim()} found, ${minNode}+ required`);
  }
  if (probes.npmVersion() === null) {
    missing.push('npm');
    causes.push('npm not found on PATH');
  }
  if (missing.length === 0) return { ok: true, missing, message: '' };
  const message = `${causes.join('; ')}. fleet-se requires Node.js 22.16+ and npm. Install them and re-run, or use --workflows none to install the core only.`;
  return { ok: false, missing, message };
}

// Detect SEA mode
let _seaOverride: boolean | null = null;
/** Override isSea() result -- for tests only. Pass null to restore default. */
export function _setSeaOverride(v: boolean | null): void { _seaOverride = v; }

/**
 * After the service step's start: wait until the server answers /health.
 * true = answering, false = not within the timeout, null = not checked
 * (APRA_FLEET_INSTALL_HEALTH_TIMEOUT_MS=0). Injectable for tests.
 */
export type ServiceHealthWait = () => Promise<boolean | null>;
let _serviceHealthWaitOverride: ServiceHealthWait | null = null;
export function _setServiceHealthWaitOverride(fn: ServiceHealthWait | null): void { _serviceHealthWaitOverride = fn; }

async function waitForServiceHealth(): Promise<boolean | null> {
  if (_serviceHealthWaitOverride) return _serviceHealthWaitOverride();
  const raw = parseInt(process.env.APRA_FLEET_INSTALL_HEALTH_TIMEOUT_MS ?? '', 10);
  const timeoutMs = Number.isFinite(raw) && raw >= 0 ? raw : 30_000;
  if (timeoutMs === 0) return null;
  const { checkRunningInstance } = await import('../services/singleton.js');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await checkRunningInstance()).running) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

export function isSea(): boolean {
  if (_seaOverride !== null) return _seaOverride;
  try {
    const sea = require('node:sea');
    return sea.isSea();
  } catch {
    return false;
  }
}

/**
 * Detect npm global install mode: the script runs from a node_modules-managed
 * location (npm bin) rather than the SEA binary or the project's own dev dist.
 * Returns false under SEA. Distinguishes npm global installs from `npm test` /
 * dev-mode runs (which execute the project's own dist/index.js).
 *
 * Key insight: when npm installs globally, findProjectRoot() resolves to the
 * npm package's root (where version.json is), which has no .git/. Dev mode has
 * a .git/ directory at or above the root. This allows us to distinguish them.
 */
export function isNpmGlobalInstall(): boolean {
  if (isSea()) return false;
  const scriptPath = process.argv[1];
  if (!scriptPath || !scriptPath.includes('node_modules')) return false;
  // Check if the resolved project root is a git repo (has .git). If not, we
  // assume npm global install mode. This is more reliable than comparing paths
  // because npm package root and git repo root differ when npm is global.
  try {
    const projectRoot = findProjectRoot();
    const hasGit = fs.existsSync(path.join(projectRoot, '.git'));
    return !hasGit; // npm mode if no .git at project root
  } catch {
    // If we can't find a project root, assume npm (not in a known git repo)
    return true;
  }
}

function getSeaAsset(key: string): string {
  const sea = require('node:sea');
  const buf = sea.getAsset(key);
  // getAsset returns ArrayBuffer - decode to string
  return new TextDecoder().decode(buf);
}

function getSeaAssetBuffer(key: string): Buffer {
  const sea = require('node:sea');
  return Buffer.from(sea.getAsset(key));
}

// Helper skill for the fleet-sprint workflow (`apra-fleet workflow
// fleet-sprint`), shipped inside the fleet-sprint package itself. NOT provider-
// specific: installed into <configDir>/skills/fleet-sprint-cli for every LLM
// provider (every provider's config layout is <configDir>/skills/<name>, same
// as the pm and fleet skills).
const FLEET_SPRINT_CLI_SKILL_NAME = 'fleet-sprint-cli';
const FLEET_SPRINT_CLI_SKILL_VENDOR_BASE =
  'packages/apra-fleet-se/fleet-sprint/skills/fleet-sprint-cli';

// KB usage guide, installed into <configDir>/skills/fleet-kb for every LLM
// provider. Its one source is the fleet-kb Claude Code plugin's skill
// (claudePlugins manifest section). Two things differ: the frontmatter name,
// since a standalone skill's name must match its folder, and the section about
// the plugin's own copies, which only applies to /fleet-kb:kb. In Claude Code
// the plugin carries the same guide as /fleet-kb:kb, so this copy is written
// there only when the plugin was not installed.
export const FLEET_KB_SKILL_NAME = 'fleet-kb';
const FLEET_KB_SKILL_SOURCE = 'skills/kb/SKILL.md';
const FLEET_KB_PLUGIN_ONLY_SECTION = "## Claude Code only: when apra-fleet's own copy is installed";

/** The standalone fleet-kb skill from the plugin's SKILL.md, or null when this build does not package it. */
export function fleetKbSkillContent(manifest: AssetManifest): string | null {
  const file = claudePluginFiles(manifest, CLAUDE_KB_PLUGIN).find((f) => f.relPath === FLEET_KB_SKILL_SOURCE);
  if (!file) return null;
  return toStandaloneFleetKbSkill(file.content.toString('utf-8'));
}

/** The plugin's SKILL.md text as the standalone fleet-kb skill; throws when its shape has drifted. */
export function toStandaloneFleetKbSkill(text: string): string {
  const renamed = text.replace(/^(---\r?\n(?:[^\n]*\n)*?)name: kb(\r?\n)/, `$1name: ${FLEET_KB_SKILL_NAME}$2`);
  if (renamed === text) throw new Error(`fleet-kb skill: no 'name: kb' in the frontmatter of ${FLEET_KB_SKILL_SOURCE}`);
  const start = renamed.indexOf(`\n${FLEET_KB_PLUGIN_ONLY_SECTION}`);
  const end = start < 0 ? -1 : renamed.indexOf('\n## ', start + 1);
  if (end < 0) throw new Error(`fleet-kb skill: no '${FLEET_KB_PLUGIN_ONLY_SECTION}' section followed by another in ${FLEET_KB_SKILL_SOURCE}`);
  return renamed.slice(0, start) + renamed.slice(end);
}

// Antigravity CLI SessionStart hook: the fleet-kb plugin's hook script run with
// --format=agy, which tells each agy session its KB scope and the KB usage rules
// (agy does not show MCP server instructions to the model). agy reads global hooks from ~/.gemini/config/hooks.json,
// whose top-level keys are hook names; this one is AGY_KB_HOOK_NAME.
export const AGY_KB_HOOK_NAME = 'apra-fleet-kb';
export const KB_HOOK_SCRIPT = 'fleet-kb-session-start.mjs';

/**
 * The node that runs the fleet-kb hooks, as an absolute path: the hook command
 * is resolved against the session's PATH, which can lack node (a client started
 * from a GUI or a service), and a bare `node` then fails without a word. An npm
 * install runs on node itself (process.execPath); a single-executable build is
 * not node, so it takes the node found on PATH now. Null: no node to run them.
 */
export function kbHookRuntime(): string | null {
  return isSea() ? nodeOnPath() : process.execPath;
}

/** The Windows 8.3 short form of `p` (no spaces), or null when the volume has none. */
export function win32ShortPath(p: string): string | null {
  try {
    // Node runs this as cmd.exe /d /s /c "<command>"; the path never holds a quote.
    const out = execSync(`for %I in ("${p}") do @echo %~sI`, {
      shell: 'cmd.exe', encoding: 'utf-8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out && !/\s/.test(out) ? out : null;
  } catch {
    return null;
  }
}

let _shortPathOverride: ((p: string) => string | null) | null = null;
/** Test-only: replace win32ShortPath (null restores it). */
export function _setShortPathOverride(fn: ((p: string) => string | null) | null): void { _shortPathOverride = fn; }

/**
 * The first word of a fleet-kb hook command: `runtime` written so every shell
 * a client may run the command in takes it as the program. Claude Code runs
 * hooks through sh, Git Bash on Windows, or PowerShell when Git Bash is
 * missing; agy runs them through sh (seen on Linux) and its Windows shell is
 * not documented. A quoted first word is a string, not a command, in
 * PowerShell and loses its quotes under cmd /c, so on Windows the path goes
 * unquoted: as is when it has no space, else as its 8.3 short form. With
 * neither, null: the caller falls back to a bare `node` and says so.
 */
export function kbHookNodeWord(
  runtime: string, platform: NodeJS.Platform = process.platform,
  shortPath: (p: string) => string | null = _shortPathOverride ?? win32ShortPath,
): string | null {
  if (platform !== 'win32') return `"${runtime.replace(/[\\"$`]/g, '\\$&')}"`;
  const unquotable = (p: string | null): p is string => !!p && /^[\p{L}\p{N}_:\\/.~+-]+$/u.test(p);
  const word = unquotable(runtime) ? runtime : shortPath(runtime);
  return unquotable(word) ? word.replace(/\\/g, '/') : null;
}

/**
 * A fleet-kb hook command: `word` (kbHookNodeWord, or 'node') running `args`.
 * The path in `word` goes stale when node moves, and a hook that cannot start
 * must not show an error in every session. On POSIX (sh) it then tries the node
 * on PATH, and exits 0 when there is none either; the script itself always
 * exits 0, so it never runs twice. On Windows no fallback is written the same
 * way for Git Bash and PowerShell 5.1, so there the command only exits 0: the
 * session has no scope line until the next install.
 */
export function kbHookCommand(word: string, args: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `${word} ${args} ; exit 0`;
  return word === 'node' ? `node ${args} || exit 0` : `${word} ${args} || node ${args} || exit 0`;
}

/** The agy SessionStart command running the hook script at `script` with `word`. */
export function agyKbHookCommand(word: string, script: string, platform: NodeJS.Platform = process.platform): string {
  return kbHookCommand(word, `"${script.replace(/\\/g, '/')}" --format=agy`, platform);
}

/**
 * fleet-kb's hooks/hooks.json with each `node ...` command run by `word`
 * (kbHookNodeWord) instead of a bare node. The repo copy keeps `node`: it is
 * the same file as the marketplace copy. Throws when no command starts with
 * `node `, so a drifted hooks.json cannot ship with a bare node unnoticed.
 */
export function withKbHookRuntime(hooksJson: string, word: string, platform: NodeJS.Platform = process.platform): string {
  const parsed = JSON.parse(hooksJson);
  let rewritten = 0;
  for (const entries of Object.values(parsed?.hooks ?? {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      for (const hook of Array.isArray(entry?.hooks) ? entry.hooks : []) {
        if (typeof hook?.command === 'string' && hook.command.startsWith('node ')) {
          hook.command = kbHookCommand(word, hook.command.slice('node '.length), platform);
          rewritten++;
        }
      }
    }
  }
  if (rewritten === 0) throw new Error("fleet-kb hooks.json: no command starts with 'node '");
  return JSON.stringify(parsed, null, 2) + '\n';
}

/**
 * The node word of the fleet-kb hooks.json an earlier install wrote, or null.
 * An update run where no node is found (a single executable with a narrow
 * PATH) keeps it, rather than putting a bare `node` back into a plugin Claude
 * reads in place.
 */
export function installedKbHookNodeWord(): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(claudePluginsDir(), CLAUDE_KB_PLUGIN, 'hooks', 'hooks.json'), 'utf-8'));
    const command: unknown = parsed?.hooks?.SessionStart?.[0]?.hooks?.[0]?.command;
    const m = typeof command === 'string' ? /^(.+?) "\$\{CLAUDE_PLUGIN_ROOT\}\//.exec(command) : null;
    return m && m[1] !== 'node' ? m[1] : null;
  } catch {
    return null;
  }
}

/** fleet-kb's plugin files with hooks/hooks.json run by `word` (see withKbHookRuntime). */
export function kbPluginFilesForRuntime(
  files: Array<{ relPath: string; content: Buffer }>, word: string,
): Array<{ relPath: string; content: Buffer }> {
  return files.map((f) => (f.relPath.replace(/\\/g, '/') === 'hooks/hooks.json'
    ? { relPath: f.relPath, content: Buffer.from(withKbHookRuntime(f.content.toString('utf-8'), word)) }
    : f));
}

const BARE_NODE_NOTE = "no space-free path to node (no 8.3 short name), so it runs a bare 'node' and needs node on the session's PATH";

/**
 * The interim fleet-kb@apra copy printed the KB usage rules in every session.
 * Once the built-in copy is on disk, both copies leave the rules to the
 * apra-fleet server, which sends them only on an install with a KB config. A
 * user of the interim copy with no config would lose them on this upgrade, so
 * an empty config is written for them (it sets nothing: they keep the local KB
 * they already use) and `note` gets the message for the user, who must learn
 * that their other clients get the rules too. Not for a user who had turned
 * the rules off (claudeKbRulesOff). Never throws.
 */
export function keepKbRulesForInterimUser(interimEnabled: boolean, rulesOff = false, note: KbRulesNote = (_kind, text) => console.log(text)): void {
  if (!interimEnabled || rulesOff || !claudeKbBuiltinOnDisk() || kbConfigPresent()) return;
  try {
    if (writeEmptyKbConfigIfAbsent()) {
      note('kept', [
        `[!] Your KB usage rules from the ${CLAUDE_KB_INTERIM_ID} plugin are kept.`,
        '    - apra-fleet now sends them itself, so your other AI clients get them too, not only Claude Code.',
        '    - They cost about 500 tokens per session.',
        '    - To stop them in every client, create this empty file:',
        `      ${KB_USAGE_RULES_OFF_PATH}`,
        `    - Your KB stays as it was. An empty KB config was written: ${KB_CONFIG_PATH}`,
      ].join('\n'));
    }
  } catch (err) {
    note('not-kept', [
      `[!] Your KB usage rules from the ${CLAUDE_KB_INTERIM_ID} plugin could not be kept: Claude Code no longer gets them.`,
      `    - Reason: could not write the KB config ${KB_CONFIG_PATH} (${err instanceof Error ? err.message : String(err)}).`,
      '    - To get them back, fix that and run: apra-fleet kb profile full',
      '    - Your other AI clients then get them too, about 500 tokens per session.',
    ].join('\n'));
  }
}

/**
 * A user who turned the fleet-kb hook's rules off (claudeKbRulesOff) must not
 * get them from the server instead, which cannot see that switch: turn them off
 * there too. Returns whether the rules are off. Never throws.
 */
export function keepKbRulesOff(note: KbRulesNote = (_kind, text) => console.log(text)): boolean {
  let off = false;
  try {
    off = claudeKbRulesOff(getProviderInstallConfig('claude'));
    if (off && turnKbUsageRulesOff()) {
      note('off', [
        '[!] Your KB usage rules stay off, as you had set for the fleet-kb plugin in Claude Code.',
        '    - They are off in every AI client now, because apra-fleet would send them to all of them.',
        '    - This file keeps them off:',
        `      ${KB_USAGE_RULES_OFF_PATH}`,
        `    - To get them, first remove your setting (FLEET_KB_HOOK, APRA_FLEET_KB_RULES or the disabled ${CLAUDE_KB_INTERIM_ID}), then delete the file.`,
      ].join('\n'));
    }
  } catch (err) {
    note('off-unknown', [
      '[!] Could not check whether you had turned the KB usage rules off, or could not keep them off.',
      `    - Reason: ${err instanceof Error ? err.message : String(err)}`,
      '    - apra-fleet may send them to every AI client. To stop them, create this empty file:',
      `      ${KB_USAGE_RULES_OFF_PATH}`,
    ].join('\n'));
  }
  return off;
}

/** Install (or refresh) the agy KB hook (scope and rules). Returns a reason when skipped, else null. */
export function installAgyKbHook(manifest: AssetManifest): string | null {
  const runtime = kbHookRuntime();
  if (!runtime) return "Node.js was not found on PATH (the hook runs with node)";
  const script = claudePluginFiles(manifest, CLAUDE_KB_PLUGIN).find((f) => f.relPath === 'hooks/session-start.mjs');
  if (!script) return 'not in this build';
  let word = kbHookNodeWord(runtime);
  if (!word) {
    console.log(`    fleet-kb SessionStart hook: ${BARE_NODE_NOTE}`);
    word = 'node';
  }
  const dest = path.join(HOOKS_DIR, KB_HOOK_SCRIPT);
  fs.mkdirSync(HOOKS_DIR, { recursive: true });
  fs.writeFileSync(dest, script.content);
  const hooksFile = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
  fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
  const hooks = readAgyConfigForMerge(hooksFile);
  hooks[AGY_KB_HOOK_NAME] = {
    SessionStart: [{ type: 'command', command: agyKbHookCommand(word, dest) }],
  };
  fs.writeFileSync(hooksFile, JSON.stringify(hooks, null, 2) + '\n', { mode: 0o600 });
  return null;
}

// Helper skill for driving fleet-sprints via the supervisor HTTP API
// (start/check/kill), as opposed to FLEET_SPRINT_CLI_SKILL_NAME above (direct
// CLI invocation). Ships alongside it, same provider-agnostic rationale.
const FLEET_SUPERVISOR_SKILL_NAME = 'fleet-supervisor';
const FLEET_SUPERVISOR_SKILL_VENDOR_BASE =
  'packages/apra-fleet-se/fleet-sprint/skills/fleet-supervisor';

// Setup skill for fleet-gateway (an identity-aware front for the supervisor, published through Azure
// Relay): drives an agent through the deploy kit, dry run first. Provider-agnostic, installed like
// the two skills above.
export const FLEET_GATEWAY_SETUP_SKILL_NAME = 'fleet-gateway-setup';
const FLEET_GATEWAY_SETUP_SKILL_VENDOR_BASE =
  'packages/apra-fleet-gateway/skills/fleet-gateway-setup';

// fleet-gateway package, installed to ~/.apra-fleet/gateway (GATEWAY_DIR). SECURITY: it is shipped
// from this explicit ALLOWLIST, never as a whole tree -- a checkout that ran the deploy kit can hold
// a live private signing key and deployment files (keys/, config.env, .state.env, gateway.json) that
// must never enter a manifest or a binary. Entries: 'dir/' = every file below it; 'dir/*.ext' = files
// directly in dir with that extension; anything else = one file. isGatewaySecretPath() is applied on
// top, to every candidate. scripts/gen-sea-config.mjs holds an identical copy of both (parity is
// tested in tests/install-gateway.test.ts) -- keep them in lockstep.
export const GATEWAY_PACKAGE_BASE = 'packages/apra-fleet-gateway';
export const GATEWAY_SHIP_ALLOWLIST: readonly string[] = [
  'package.json',
  'README.md',
  'bin/',
  'src/',
  'web/',
  'deploy/azure/*.sh',
  'deploy/azure/*.mjs',
  'deploy/azure/infra/',
  'deploy/azure/config.example.env',
  'deploy/azure/README.md',
  'examples/*.json',
  'docs/setup-azure.md',
  'docs/identity-providers.md',
  'docs/transports.md',
  'docs/security.md',
];

/** True for a package-relative path that may hold a key, a deployment's settings or local state. */
export function isGatewaySecretPath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, '/').split('/');
  const base = parts[parts.length - 1];
  if (parts.slice(0, -1).some((d) => d === 'keys' || d === 'node_modules' || d.startsWith('.'))) return true;
  if (base.startsWith('.')) return true;
  if (/\.(pem|key|pfx|p12|crt|cer)$/i.test(base)) return true;
  return base === 'config.env' || base === 'gateway.json' || base === 'supervisor.env';
}

/**
 * The fleet-gateway files to ship, keyed by package-relative path, valued by root-relative path.
 * Regular files only (symbolic links are skipped). Empty when the package is not present.
 */
export function collectGatewayShipFiles(root: string): Record<string, string> {
  const pkgDir = path.join(root, ...GATEWAY_PACKAGE_BASE.split('/'));
  const found: string[] = [];
  if (!fs.existsSync(path.join(pkgDir, 'package.json'))) return {};
  const walk = (rel: string): void => {
    const dir = path.join(pkgDir, ...rel.split('/'));
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(childRel);
      else if (e.isFile()) found.push(childRel);
    }
  };
  for (const entry of GATEWAY_SHIP_ALLOWLIST) {
    if (entry.endsWith('/')) {
      walk(entry.slice(0, -1));
    } else if (entry.includes('*')) {
      const slash = entry.lastIndexOf('/');
      const rel = entry.slice(0, slash);
      const ext = entry.slice(slash + 2); // after '/*'
      const dir = path.join(pkgDir, ...rel.split('/'));
      if (!fs.existsSync(dir)) continue;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(ext)) found.push(`${rel}/${e.name}`);
      }
    } else {
      const p = path.join(pkgDir, ...entry.split('/'));
      if (fs.existsSync(p) && fs.lstatSync(p).isFile()) found.push(entry);
    }
  }
  const out: Record<string, string> = {};
  for (const rel of [...new Set(found)].sort()) {
    if (!isGatewaySecretPath(rel)) out[rel] = `${GATEWAY_PACKAGE_BASE}/${rel}`;
  }
  return out;
}

interface AssetManifest {
  version: string;
  hooks: Record<string, string>;
  scripts: Record<string, string>;
  skills: Record<string, string>;
  fleetSkills: Record<string, string>;
  agents: Record<string, string>;
  // Optional: added for the workflow subsystem (apra-fleet workflow <name>).
  // Older manifests / existing tests that don't know about these keys still
  // work unmodified since they are additive-only.
  workflowRuntime?: Record<string, string>;
  agentSchemas?: Record<string, string>;
  builtinWorkflows?: Record<string, string>;
  // Optional for the same additive-only reason: older manifests (built before
  // the fleet-sprint rename) simply omit it and the install step skips.
  fleetSprintCliSkill?: Record<string, string>;
  // Optional for the same additive-only reason: older manifests (built before
  // this skill existed) simply omit it and the install step skips.
  fleetSupervisorSkill?: Record<string, string>;
  // Optional for the same additive-only reason: older manifests (built before
  // fleet-gateway shipped) simply omit both and the install step skips them.
  // gatewayPackage: package-relative path -> asset key, from GATEWAY_SHIP_ALLOWLIST
  // only; extracted to ~/.apra-fleet/gateway. fleetGatewaySetupSkill: the setup
  // skill, installed like fleetSupervisorSkill.
  gatewayPackage?: Record<string, string>;
  fleetGatewaySetupSkill?: Record<string, string>;
  // Optional for the same additive-only reason: older manifests (built before
  // the fleet-status Claude Code mod shipped) simply omit it and the install
  // keeps the statusLine script. Keys are '<plugin>/<path in plugin>'
  // (e.g. 'fleet-status/hooks/register.tsx'), values the repo-relative asset
  // path; only runtime files (isClaudeModRuntimeFile) are listed.
  claudePlugins?: Record<string, string>;
}

import { fileURLToPath } from 'url';
import { dirname } from 'path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Find project root - works for both tsc (dist/cli/install.js) and esbuild (dist/sea-bundle.cjs)
function findProjectRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(dir, 'version.json'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('Cannot find project root (version.json not found)');
}

// Collect files recursively - used by dev-mode manifest generation
function collectFilesRec(dir: string, base: string, rootBase?: string): Record<string, string> {
  const effectiveRootBase = rootBase ?? base;
  const results: Record<string, string> = {};
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.join(base, entry.name).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      Object.assign(results, collectFilesRec(fullPath, relPath, effectiveRootBase));
    } else {
      results[path.relative(effectiveRootBase, relPath).replace(/\\/g, '/')] = relPath;
    }
  }
  return results;
}

// Directory names excluded (recursively) when collecting a package tree for
// the workflow-runtime / agent-schemas / built-in-workflow sections -- mirrors
// scripts/gen-sea-config.mjs's PACKAGE_TREE_EXCLUDE_DIRS.
const PACKAGE_TREE_EXCLUDE_DIRS = new Set(['test', 'docs', 'scripts', 'examples']);

/**
 * Resolve a runtime dependency's package directory by walking the node_modules
 * chain upward from `root`, the way Node's own resolver does.
 *
 * Why this exists: gen-sea-config.mjs (the SEA parity source) can assume every
 * runtime dep sits at `root/node_modules/<pkg>` because it always runs from the
 * git/workspace checkout, where nothing is hoisted above the repo root. But
 * buildDevManifest() also runs at `apra-fleet install` time inside a REAL
 * npm-installed tree, where `root` is `node_modules/@apralabs/apra-fleet` and
 * npm HOISTS shared deps (ajv, undici, fast-uri, ...) up to a PARENT
 * node_modules. A fixed `root/node_modules/<pkg>` probe misses every hoisted
 * dep there, so the whole workflow-runtime section fails its existsSync gate and
 * silently drops out -- leaving `apra-fleet workflow fleet-sprint` dead with no
 * error (the exact class of failure tests/install-dev-manifest.test.ts guards).
 * Walking up the chain resolves the dep wherever npm actually placed it; in a
 * dev checkout the first candidate (`root/node_modules/<pkg>`) still wins, so
 * the manifest is byte-identical there. Returns null when the dep is nowhere on
 * the chain.
 */
function resolveNodeModulesDir(root: string, pkg: string): string | null {
  let dir = root;
  for (;;) {
    const candidate = path.join(dir, 'node_modules', pkg);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null; // reached filesystem root
    dir = parent;
  }
}

// Runtime deps of the workflow subsystem that live under node_modules (as
// opposed to the first-party packages/ trees). Each tuple is [package name on
// disk, manifest prefix]; the two coincide today but are kept explicit to
// mirror gen-sea-config.mjs's collectPackageTree(..., '<prefix>') calls exactly.
const WORKFLOW_RUNTIME_NODE_MODULES_DEPS: ReadonlyArray<readonly [string, string]> = [
  ['ajv', 'ajv'],
  ['fast-deep-equal', 'fast-deep-equal'],
  ['fast-uri', 'fast-uri'],
  ['json-schema-traverse', 'json-schema-traverse'],
  ['require-from-string', 'require-from-string'],
  // undici is a direct runtime dependency of apra-fleet-client's transport
  // (packages/apra-fleet-client/src/client/transport.mjs). undici-types is a
  // types-only peer dependency (no runtime require of it in undici's lib), so
  // it is intentionally not bundled here.
  ['undici', 'undici'],
];

function collectFilesFilteredRec(
  dir: string, base: string, rootBase: string, excludeDirs: Set<string>
): Record<string, string> {
  const results: Record<string, string> = {};
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && excludeDirs.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const relPath = path.join(base, entry.name).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      Object.assign(results, collectFilesFilteredRec(fullPath, relPath, rootBase, excludeDirs));
    } else {
      results[path.relative(rootBase, relPath).replace(/\\/g, '/')] = relPath;
    }
  }
  return results;
}

/**
 * Collects a package/module tree using its real root-relative path (so values
 * stay valid `join(root, value)` disk paths -- and thus valid dev-mode
 * extractAsset() keys), then re-keys the result under `manifestPrefix` so
 * multiple trees merge into one manifest section without key collisions.
 * Mirrors scripts/gen-sea-config.mjs's collectPackageTree exactly, so the
 * namespaced keys install.ts's workflow-install step consumes are identical
 * in dev mode and SEA mode.
 */
function collectPackageTree(
  root: string, sourceDir: string, manifestPrefix: string,
  excludeDirs: Set<string> = PACKAGE_TREE_EXCLUDE_DIRS
): Record<string, string> {
  const rootRelBase = path.relative(root, sourceDir).replace(/\\/g, '/');
  const raw = collectFilesFilteredRec(sourceDir, rootRelBase, rootRelBase, excludeDirs);
  const results: Record<string, string> = {};
  for (const [shortKey, diskPath] of Object.entries(raw)) {
    results[`${manifestPrefix}/${shortKey}`] = diskPath;
  }
  return results;
}

// docs/ is excluded from the package tree (PACKAGE_TREE_EXCLUDE_DIRS), except
// the docs the runtime itself points operators at: the beads size warning
// names the installed playbook path. Keep in step with
// scripts/gen-sea-config.mjs FLEET_SPRINT_SHIPPED_DOCS (and package.json files).
export const FLEET_SPRINT_SHIPPED_DOCS = ['docs/beads-maintenance-playbook.md'];
function collectShippedDocs(root: string, fleetSprintDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const base = path.relative(root, fleetSprintDir).replace(/\\/g, '/');
  for (const rel of FLEET_SPRINT_SHIPPED_DOCS) {
    if (fs.existsSync(path.join(fleetSprintDir, ...rel.split('/')))) out[`fleet-sprint/${rel}`] = `${base}/${rel}`;
  }
  return out;
}

// Exported for tests: the dev-mode manifest is what gates the entire workflow
// subsystem install, and its inputs are filesystem paths that can silently go
// stale when directories move (see agentSchemasDir below).
export function buildDevManifest(root: string): AssetManifest {
  const hooks: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(root, 'hooks'))) {
    hooks[entry] = `hooks/${entry}`;
  }
  const scripts: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(root, 'scripts'), { withFileTypes: true })) {
    if (!entry.isFile()) continue; // skip subdirectories (e.g. agent-doc-partials/)
    if (entry.name.endsWith('.mjs')) continue; // skip build scripts
    scripts[entry.name] = `scripts/${entry.name}`;
  }

  // Source PM skills from apra-pm local package copy (dev mode), fall back to
  // dist/ for npm global installs. Skills have no
  // build-time resolution step, so reading directly is safe.
  const vendorPmSkills = path.join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'skills', 'pm');
  const pmSkillsDir = fs.existsSync(vendorPmSkills) ? vendorPmSkills : path.join(root, 'dist', 'skills', 'pm');
  const pmBase = fs.existsSync(vendorPmSkills) ? 'packages/apra-fleet-se/apra-pm/skills/pm' : 'dist/skills/pm';

  // Read straight from the local package copy -- same as skills above.
  const agentsDir = path.join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'agents');
  const agentsBase = 'packages/apra-fleet-se/apra-pm/agents';

  const skills = collectFilesRec(pmSkillsDir, pmBase, pmBase);
  const agents = collectFilesRec(agentsDir, agentsBase, agentsBase);
  const fleetSkills = collectFilesRec(path.join(root, 'skills', 'fleet'), 'skills/fleet');

  // fleet-sprint-cli helper skill (ships inside the fleet-sprint package;
  // documents the `apra-fleet workflow fleet-sprint` CLI flag contract).
  // Provider-agnostic -- installed for every LLM provider.
  const vendorCliSkill = path.join(root, ...FLEET_SPRINT_CLI_SKILL_VENDOR_BASE.split('/'));
  const distCliSkill = path.join(root, 'dist', 'skills', FLEET_SPRINT_CLI_SKILL_NAME);
  const cliSkillDir = fs.existsSync(vendorCliSkill) ? vendorCliSkill : distCliSkill;
  const cliSkillBase = fs.existsSync(vendorCliSkill)
    ? FLEET_SPRINT_CLI_SKILL_VENDOR_BASE
    : `dist/skills/${FLEET_SPRINT_CLI_SKILL_NAME}`;
  const fleetSprintCliSkill = collectFilesRec(cliSkillDir, cliSkillBase, cliSkillBase);

  // fleet-supervisor helper skill (ships inside the fleet-sprint package;
  // documents the supervisor HTTP API contract for starting/checking/killing
  // sprints). Provider-agnostic -- installed for every LLM provider.
  const vendorSupervisorSkill = path.join(root, ...FLEET_SUPERVISOR_SKILL_VENDOR_BASE.split('/'));
  const distSupervisorSkill = path.join(root, 'dist', 'skills', FLEET_SUPERVISOR_SKILL_NAME);
  const supervisorSkillDir = fs.existsSync(vendorSupervisorSkill) ? vendorSupervisorSkill : distSupervisorSkill;
  const supervisorSkillBase = fs.existsSync(vendorSupervisorSkill)
    ? FLEET_SUPERVISOR_SKILL_VENDOR_BASE
    : `dist/skills/${FLEET_SUPERVISOR_SKILL_NAME}`;
  const fleetSupervisorSkill = collectFilesRec(supervisorSkillDir, supervisorSkillBase, supervisorSkillBase);

  // Workflow subsystem parity (mirrors scripts/gen-sea-config.mjs) so `node
  // dist/index.js install` behaves identically to the SEA binary. Each source
  // tree is optional -- an npm global install missing any piece simply omits
  // the section, same as an older SEA manifest built before this epic; the
  // install step warns and skips. The first-party packages/ trees resolve
  // relative to root (shipped inside the tarball by the files allowlist); the
  // node_modules runtime deps resolve via resolveNodeModulesDir() so a real
  // npm-installed tree (which hoists them above root) still finds them.
  const workflowRuntimeDir = path.join(root, 'packages', 'apra-fleet-workflow');
  const clientDir = path.join(root, 'packages', 'apra-fleet-client');
  const resolvedRuntimeDeps = WORKFLOW_RUNTIME_NODE_MODULES_DEPS.map(
    ([pkg, prefix]) => [prefix, resolveNodeModulesDir(root, pkg)] as const
  );
  const allRuntimeDepsResolved = resolvedRuntimeDeps.every(([, dir]) => dir !== null);
  let workflowRuntime: Record<string, string> | undefined;
  if (fs.existsSync(workflowRuntimeDir) && fs.existsSync(clientDir) && allRuntimeDepsResolved) {
    workflowRuntime = {
      ...collectPackageTree(root, workflowRuntimeDir, '@apralabs/apra-fleet-workflow'),
      ...collectPackageTree(root, clientDir, '@apralabs/apra-fleet-client'),
    };
    for (const [prefix, dir] of resolvedRuntimeDeps) {
      Object.assign(workflowRuntime, collectPackageTree(root, dir as string, prefix));
    }
  }

  // fleet-gateway (mirrors scripts/gen-sea-config.mjs): its one runtime dependency, ws, ships in the
  // shared runtime node_modules (the installed gateway resolves it from ~/.apra-fleet/node_modules),
  // and the package itself from the allowlist. Both are omitted together when ws or the workflow
  // runtime is unavailable (an npm tree without them), so an installed gateway always has ws.
  const wsDir = resolveNodeModulesDir(root, 'ws');
  let gatewayPackage: Record<string, string> | undefined;
  if (workflowRuntime && wsDir) {
    const gatewayFiles = collectGatewayShipFiles(root);
    if (Object.keys(gatewayFiles).length > 0) {
      Object.assign(workflowRuntime, collectPackageTree(root, wsDir, 'ws'));
      gatewayPackage = gatewayFiles;
    }
  }
  const fleetGatewaySetupSkill = collectFilesRec(
    path.join(root, ...FLEET_GATEWAY_SETUP_SKILL_VENDOR_BASE.split('/')),
    FLEET_GATEWAY_SETUP_SKILL_VENDOR_BASE, FLEET_GATEWAY_SETUP_SKILL_VENDOR_BASE);

  const agentSchemasDir = path.join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'agents', 'schemas');
  let agentSchemas: Record<string, string> | undefined;
  if (fs.existsSync(agentSchemasDir)) {
    agentSchemas = collectPackageTree(root, agentSchemasDir, 'agentSchemas');
  }

  const fleetSprintDir = path.join(root, 'packages', 'apra-fleet-se');
  const helloWorldDir = path.join(root, 'examples', 'workflows', 'hello-world');
  const prReviewerDir = path.join(fleetSprintDir, 'workflows', 'apra-pr-reviewer');
  let builtinWorkflows: Record<string, string> | undefined;
  if (fs.existsSync(fleetSprintDir) || fs.existsSync(helloWorldDir)) {
    builtinWorkflows = {
      ...(fs.existsSync(fleetSprintDir) ? collectPackageTree(root, fleetSprintDir, 'fleet-sprint') : {}),
      ...collectShippedDocs(root, fleetSprintDir),
      ...(fs.existsSync(helloWorldDir) ? collectPackageTree(root, helloWorldDir, 'hello-world') : {}),
      ...(fs.existsSync(prReviewerDir) ? collectPackageTree(root, prReviewerDir, 'apra-pr-reviewer') : {}),
    };
  }

  // Claude Code plugins of the local marketplace, fleet-status and fleet-kb
  // (mirrors scripts/gen-sea-config.mjs's claudePlugins section): runtime files
  // only, keyed '<plugin>/<rel path>'.
  const claudePlugins: Record<string, string> = {};
  for (const plugin of CLAUDE_LOCAL_PLUGINS) {
    const raw = collectFilesRec(path.join(root, ...plugin.sourceDir.split('/')), plugin.sourceDir, plugin.sourceDir);
    for (const [rel, diskPath] of Object.entries(raw)) {
      if (isClaudeModRuntimeFile(rel)) claudePlugins[`${plugin.name}/${rel}`] = diskPath;
    }
  }

  const vf = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf-8'));
  return {
    version: vf.version, hooks, scripts, skills, fleetSkills, agents,
    workflowRuntime, agentSchemas, builtinWorkflows,
    fleetSprintCliSkill, fleetSupervisorSkill, claudePlugins,
    gatewayPackage, fleetGatewaySetupSkill,
  };
}

let _manifestOverride: AssetManifest | null = null;
/** Inject a manifest for tests - avoids SEA asset extraction. Pass null to restore default. */
export function _setManifestOverride(m: AssetManifest | null): void { _manifestOverride = m; }

/**
 * Test-only escape hatch to exercise the real buildDevManifest() (against the
 * real filesystem, not the mocked node:fs used elsewhere in
 * tests/install-workflows.test.ts) so regressions like apra-fleet-eft.19
 * (dev-mode install omitting undici from the workflowRuntime bundle) are
 * caught by a direct assertion on the generated manifest, not just on the
 * mocked-fs runInstall() flow.
 */
export function _buildDevManifestForTest(root: string): AssetManifest { return buildDevManifest(root); }

function loadManifest(): AssetManifest {
  if (_manifestOverride !== null) return _manifestOverride;
  if (isSea()) {
    return JSON.parse(getSeaAsset('manifest.json'));
  }
  // Dev mode: generate manifest on-the-fly from project files
  return buildDevManifest(findProjectRoot());
}

/**
 * Recursively load every agent asset (role agents + _shared/ + schemas/) as
 * {relPath, content} pairs, relPath relative to the agents dir root.
 * Shared by install (writes to disk) and agent-provisioner (hashes for remote diffing).
 */
export function loadAgentAssets(): Array<{ relPath: string; content: string }> {
  const results: Array<{ relPath: string; content: string }> = [];
  if (isSea()) {
    const manifest = loadManifest();
    for (const [relPath, assetKey] of Object.entries(manifest.agents)) {
      results.push({ relPath, content: extractAsset(assetKey) });
    }
    return results;
  }

  const root = findProjectRoot();
  const vendorAgents = path.join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'agents');
  const agentsSrc = fs.existsSync(vendorAgents) ? vendorAgents : path.join(root, 'dist', 'agents');
  const agentsBase = fs.existsSync(vendorAgents) ? 'packages/apra-fleet-se/apra-pm/agents' : 'dist/agents';

  const collected = collectFilesRec(agentsSrc, agentsBase, agentsBase);
  for (const [relPath, rootRelativeLabel] of Object.entries(collected)) {
    results.push({ relPath, content: fs.readFileSync(path.join(root, rootRelativeLabel), 'utf-8') });
  }
  return results;
}

function extractAsset(key: string): string {
  if (isSea()) {
    return getSeaAsset(key);
  }
  const root = findProjectRoot();
  return fs.readFileSync(path.join(root, key), 'utf-8');
}

function extractAssetBuffer(key: string): Buffer {
  if (isSea()) {
    return getSeaAssetBuffer(key);
  }
  const root = findProjectRoot();
  return fs.readFileSync(path.join(root, key));
}

function clearDirSync(dir: string): void {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * Where install records the agent files it wrote into a provider's agents
 * folder. The folder is shared with the user's own agents, so it can never be
 * cleared; this record is what lets the next install tell a file it shipped
 * earlier (and may now retire) from one the user created.
 */
export function agentInstallRecordPath(llm: string): string {
  return path.join(FLEET_DIR, `agent-install-record-${llm}.json`);
}

/**
 * Removes agent files a previous install recorded for this provider that the
 * current release no longer ships, then records the current set. A missing or
 * unreadable record prunes nothing. Returns the files removed.
 */
export function pruneRetiredAgentFiles(agentsDir: string, llm: string, shipped: string[]): string[] {
  const recordPath = agentInstallRecordPath(llm);
  let previous: string[] = [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(recordPath, 'utf-8'));
    if (Array.isArray(parsed)) previous = parsed.filter((p): p is string => typeof p === 'string');
  } catch {
    // No record yet (first install, or one from before records existed).
  }
  const current = new Set(shipped.map(p => path.normalize(p)));
  const removed = removeRetiredPrAgents(agentsDir);
  for (const relPath of previous) {
    const rel = path.normalize(relPath);
    // Only paths inside agentsDir that this release dropped.
    if (current.has(rel) || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..' || isRetiredPrAgent(rel)) continue;
    const file = path.join(agentsDir, rel);
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
      removed.push(file);
    }
  }
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  fs.writeFileSync(recordPath, JSON.stringify([...current].sort(), null, 2) + '\n');
  return removed;
}

function writeAssetFile(destPath: string, content: string): void {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, content);
}

function readAgyConfigForMerge(file: string): any {
  const content = readFileBytesOrNull(file);
  if (content === null) return {};

  // An empty or malformed read can be a partial write. Seeding {} would drop the user's config.
  const refuse = (why: string) => new Error(`${file} is ${why}; it was left untouched. Close Antigravity, fix or remove the file, then re-run 'apra-fleet install'`);
  let settings: any;
  try {
    settings = JSON.parse(content.toString('utf-8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw refuse(`not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) throw refuse('not a JSON object');
  return settings;
}

/** A key the merge writes into must be absent or a plain object; anything else would be lost or corrupted. */
function requireAgyObjectKey(file: string, settings: any, key: string): void {
  const v = settings[key];
  if (v === undefined || v === null) return;
  if (typeof v !== 'object' || Array.isArray(v)) {
    throw new Error(`${file}: "${key}" is not a JSON object; it was left untouched. Fix this key in the file, then re-run 'apra-fleet install'`);
  }
}

function mergeHooksConfig(paths: ProviderInstallConfig, hooksConfig: any, provider: LlmProvider): void {
  let settingsFile = paths.settingsFile;
  const isAgy = provider === 'agy';

  let settings: any;
  if (isAgy) {
    const configDir = path.join(os.homedir(), '.gemini', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    settingsFile = path.join(configDir, 'hooks.json');
    settings = readAgyConfigForMerge(settingsFile);
    requireAgyObjectKey(settingsFile, settings, 'hooks');
  } else {
    settings = readConfig(paths);
  }

  settings.hooks = settings.hooks || {};

  for (const [claudeName, hookEntries] of Object.entries(hooksConfig.hooks || {})) {
    const eventName = claudeName;

    settings.hooks[eventName] = settings.hooks[eventName] || [];

    for (const newHook of hookEntries as any[]) {
      const idx = (settings.hooks[eventName] as any[]).findIndex(
        (h: any) => h.matcher === newHook.matcher
      );
      if (idx >= 0) {
        settings.hooks[eventName][idx] = newHook;
      } else {
        settings.hooks[eventName].push(newHook);
      }
    }
  }

  if (isAgy) {
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  } else {
    writeConfig(paths, settings);
  }
}



const CLAUDE_INVALID_RULES = ['tracker_*'];

/** AGY validates every permissions.allow entry against this regex (verbatim
 *  from the agy CLI binary, 1.2.8) and ignores anything that fails it. */
const AGY_RULE_RE = /^(command|read_file|write_file|read_url|mcp|execute_url|unsandboxed)\s*\(.*\)$/;

export function pruneInvalidRules(allow: string[], providerName: string): string[] {
  if (providerName === 'Antigravity') {
    // Self-heal: strip Claude-syntax entries a previous install wrote into
    // AGY's settings.json (mcp__apra-fleet__*, Agent(*), tracker_*, ...). AGY
    // rejects them already, so removing them changes no effective grant -- it
    // only stops fleet from leaving junk in a file the human user also owns.
    return allow.filter(rule => AGY_RULE_RE.test(rule));
  }
  if (providerName !== 'Claude') return allow;
  return allow.filter(rule => !CLAUDE_INVALID_RULES.includes(rule));
}

export function buildRequiredPerms(paths: ProviderInstallConfig): string[] {
  const perms = [
    'mcp__apra-fleet__*',
    'activate_skill(*)',
    'Agent(*)',
    `Read(${paths.skillsDir.replace(/\\/g, '/')}/**)`,
    `Read(${paths.fleetSkillsDir.replace(/\\/g, '/')}/**)`,
    `Read(${path.join(paths.configDir, 'skills').replace(/\\/g, '/')}/**)`,
  ];
  if (paths.agentsDir) {
    perms.push(`Read(${paths.agentsDir.replace(/\\/g, '/')}/**)`);
  }
  if (paths.name !== 'Claude') {
    perms.push('tracker_*');
  }
  return perms;
}

function mergePermissions(paths: ProviderInstallConfig, extraPerms: string[] = []): void {
  const settings = readConfig(paths);

  if (paths.name === 'Codex') {
    // Codex reserves this table for typed profiles. Remove legacy Claude rules.
    const allow = settings.permissions?.allow;
    if (Array.isArray(allow) && allow.every(rule => typeof rule === 'string')) {
      delete settings.permissions.allow;
      if (Object.keys(settings.permissions).length === 0) delete settings.permissions;
      writeConfig(paths, settings);
    }
    return;
  }

  let requiredPerms = [...buildRequiredPerms(paths), ...extraPerms];
  if (paths.name === 'Antigravity') {
    // buildRequiredPerms speaks Claude's permission vocabulary. AGY accepts
    // only `action(target)` strings from a fixed action set, so the Read(<dir>)
    // grants are translated to read_file(<dir>) and the tokens with no AGY
    // equivalent (mcp__apra-fleet__*, activate_skill(*), Agent(*), tracker_*)
    // are dropped -- same "no Antigravity equivalent" handling the agent
    // transform already applies to unsupported tools. Writing them verbatim
    // left AGY with an allow-list it discarded wholesale, so every headless
    // dispatch hit the auto-deny wall on its first tool call.
    requiredPerms = formatAgyPermissionRules(convertClaudeAllowToAgyPermissions(requiredPerms));
  }

  settings.permissions = settings.permissions || {};
  settings.permissions.allow = settings.permissions.allow || [];
  settings.permissions.allow = withoutRetiredPmPermissions(
    pruneInvalidRules(settings.permissions.allow as string[], paths.name),
  );
  const existing = new Set(settings.permissions.allow as string[]);
  for (const perm of requiredPerms) {
    if (!existing.has(perm)) {
      settings.permissions.allow.push(perm);
    }
  }

  writeConfig(paths, settings);
}

/**
 * Point the provider's statusLine at apra-fleet's statusline script -- unless
 * the user already has a statusLine of their own (one whose command is not
 * apra-fleet's script), which is never overwritten. Returns 'kept-foreign'
 * in that case so the caller can say so.
 */
function configureStatusline(paths: ProviderInstallConfig, scriptPath: string, llm?: LlmProvider): 'written' | 'kept-foreign' {
  const settings = readConfig(paths);
  if (settings.statusLine && !isApraFleetStatusLine(settings.statusLine)) return 'kept-foreign';
  let command: string;

  if (process.platform === 'win32') {
    if (llm === 'agy') {
      const formattedScriptPath = scriptPath.replace(/\\/g, '/');
      const candidates = gitBashCandidates(process.env.LOCALAPPDATA);
      const gitBash = candidates.find(c => fs.existsSync(c));
      if (gitBash) {
        const gitBin = path.dirname(gitBash);
        command = `set PATH=${gitBin};%PATH% && bash '${formattedScriptPath}'`;
      } else {
        command = `bash '${formattedScriptPath}'`;
      }
    } else {
      command = `bash "${scriptPath}"`;
    }
  } else {
    command = scriptPath;
  }

  settings.statusLine = {
    type: 'command',
    command,
  };
  writeConfig(paths, settings);
  return 'written';
}

/**
 * One local-marketplace plugin's runtime files from the asset manifest (SEA or
 * dev), relative to its folder. Empty when this build does not package it.
 */
function claudePluginFiles(manifest: AssetManifest, plugin: string): Array<{ relPath: string; content: Buffer }> {
  const prefix = `${plugin}/`;
  return Object.entries(manifest.claudePlugins ?? {})
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, assetKey]) => ({ relPath: key.slice(prefix.length), content: extractAssetBuffer(assetKey) }));
}

function mergeAgyConfig(paths: ProviderInstallConfig, mcpConfig: any): void {
  const configDir = path.join(os.homedir(), '.gemini', 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const mcpConfigFile = path.join(configDir, 'mcp_config.json');

  const settings = readAgyConfigForMerge(mcpConfigFile);
  requireAgyObjectKey(mcpConfigFile, settings, 'mcpServers');
  settings.mcpServers = settings.mcpServers || {};
  settings.mcpServers['apra-fleet'] = mcpConfig;

  const out = JSON.stringify(settings, null, 2) + '\n';
  if (mcpConfig.headers) writeOwnerOnlyFile(mcpConfigFile, out);
  else fs.writeFileSync(mcpConfigFile, out);
}

function writeDefaultModel(paths: ProviderInstallConfig, standardModel: string): void {
  const settings = readConfig(paths);
  if (!settings.defaultModel) {
    settings.defaultModel = standardModel;
    writeConfig(paths, settings);
  }
}

function mergeCopilotConfig(paths: ProviderInstallConfig, mcpConfig: any): void {
  const settings = readConfig(paths);
  settings.mcpServers = settings.mcpServers || {};
  settings.mcpServers['apra-fleet'] = mcpConfig;

  writeConfig(paths, settings, { ownerOnly: !!mcpConfig.headers });
}

function mergeOpenCodeConfig(paths: ProviderInstallConfig, mcpConfig: any): void {
  const settings = readConfig(paths);
  settings.mcp = settings.mcp || {};
  settings.mcp['apra-fleet'] = mcpConfig.url
    ? { type: 'remote', url: mcpConfig.url, enabled: true, ...(mcpConfig.headers ? { headers: mcpConfig.headers } : {}) }
    : {
        type: 'local',
        command: [mcpConfig.command, ...(mcpConfig.args || [])],
        enabled: true,
      };
  writeConfig(paths, settings, { ownerOnly: !!mcpConfig.headers });
}

function mergeCodexConfig(paths: ProviderInstallConfig, mcpConfig: any): void {
  const settings = readConfig(paths);
  settings.mcp_servers = settings.mcp_servers || {};
  if (mcpConfig.url) {
    settings.mcp_servers['apra-fleet'] = { url: mcpConfig.url, ...(mcpConfig.headers ? { http_headers: mcpConfig.headers } : {}) };
  } else {
    settings.mcp_servers['apra-fleet'] = {
      command: mcpConfig.command.replace(/\\/g, '/'),
      args: mcpConfig.args.map((a: string) => a.replace(/\\/g, '/')),
    };
  }

  writeConfig(paths, settings, { ownerOnly: !!mcpConfig.headers });
}

export { claudeUserConfigPath } from '../services/claude-local-scope-mcp.js';

/**
 * Register the http apra-fleet server in claude's user scope WITHOUT putting
 * the access secret in argv (`claude mcp add --header` is visible to other
 * local users via ps): the entry is merged into the claude config file
 * directly, which is kept owner-only. An existing file that is empty,
 * unparseable or not a JSON object is never overwritten: an empty read can be
 * Claude Code mid-rewrite, and seeding `{}` from it would drop every other key.
 */
export function registerClaudeHttpMcp(url: string, headers: Record<string, string>): void {
  const file = claudeUserConfigPath();
  // Compare-and-swap: the entry is re-applied onto a fresh read whenever
  // Claude Code (or another writer) saved the file in between.
  updateClaudeConfigFile(file, (content) => {
    let settings: any = {};
    if (content !== null) {
      const refuse = (what: string) => new Error(`${file} is ${what}; it was left untouched. Close Claude Code, fix or remove the file, then re-run 'apra-fleet install'`);
      const raw = content.trim();
      if (!raw) throw refuse('empty (not valid JSON)');
      try { settings = JSON.parse(raw); } catch {
        throw refuse('not valid JSON');
      }
      if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) throw refuse('not a JSON object (not valid JSON for a claude config)');
    }
    settings.mcpServers = settings.mcpServers || {};
    settings.mcpServers['apra-fleet'] = { type: 'http', url, headers };
    return JSON.stringify(settings, null, 2) + '\n';
  });
}

/**
 * Install/upgrade step: removes the claude config project keys older
 * apra-fleet test runs leaked into it (pruneLeakedTestProjectKeys), reporting
 * the count through `log`. Never throws: a failure is reported as a warning
 * and the install carries on. Returns the number removed.
 */
export function pruneLeakedClaudeTestProjects(log: (msg: string) => void = console.log): number {
  const file = claudeUserConfigPath();
  try {
    const removed = pruneLeakedTestProjectKeys(file);
    if (removed > 0) log(`    claude: removed ${removed} leaked apra-fleet test project entr${removed === 1 ? 'y' : 'ies'} from ${file}`);
    return removed;
  } catch (err) {
    log(`    [!] could not prune leaked apra-fleet test project entries from ${file}: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

/** Write the http (url + access-secret header) apra-fleet registration for one provider. */
export function registerHttpMcp(provider: LlmProvider, paths: ProviderInstallConfig, url: string, headers: Record<string, string>): void {
  if (provider === 'claude') registerClaudeHttpMcp(url, headers);
  else if (provider === 'codex') mergeCodexConfig(paths, { url, headers });
  else if (provider === 'copilot') mergeCopilotConfig(paths, { url, type: 'http', headers });
  else if (provider === 'agy') mergeAgyConfig(paths, { url, headers });
  else if (provider === 'opencode') mergeOpenCodeConfig(paths, { url, headers });
}

/** The apra-fleet MCP entry `provider` has registered (parsed), or undefined. Never throws. */
function registeredMcpEntry(provider: LlmProvider, paths: ProviderInstallConfig): any {
  try {
    if (provider === 'claude') return readJsonOrEmpty(claudeUserConfigPath()).mcpServers?.['apra-fleet'];
    if (provider === 'agy') return readJsonOrEmpty(path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json')).mcpServers?.['apra-fleet'];
    const settings = readConfig(paths);
    if (provider === 'codex') return settings.mcp_servers?.['apra-fleet'];
    if (provider === 'copilot') return settings.mcpServers?.['apra-fleet'];
    if (provider === 'opencode') return settings.mcp?.['apra-fleet'];
  } catch { /* unreadable -> unknown */ }
  return undefined;
}

/**
 * Key-order-independent serialization of `provider`'s apra-fleet entry, to
 * tell whether a registration write changed it (formatting and the rest of
 * the file do not count).
 */
function mcpRegistrationSnapshot(provider: LlmProvider, paths: ProviderInstallConfig): string {
  const canon = (v: any): any => Array.isArray(v) ? v.map(canon)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
  return JSON.stringify(canon(registeredMcpEntry(provider, paths)) ?? null);
}

function readJsonOrEmpty(file: string): any {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '')) : {};
  } catch {
    return {};
  }
}

/**
 * The transport of the apra-fleet MCP entry `provider` currently has
 * registered, read from the provider's own config (install-config.json
 * records no transport): 'stdio' (a command entry), 'http' (a url entry), or
 * undefined (no entry / unreadable config). Never throws.
 */
export function registeredMcpTransport(provider: LlmProvider, paths: ProviderInstallConfig): 'http' | 'stdio' | undefined {
  const classify = (e: any): 'http' | 'stdio' | undefined =>
    !e || typeof e !== 'object' ? undefined : e.url ? 'http' : e.command ? 'stdio' : undefined;
  const e = registeredMcpEntry(provider, paths);
  if (provider === 'opencode') {
    return e?.type === 'remote' || e?.url ? 'http' : e?.type === 'local' || e?.command ? 'stdio' : undefined;
  }
  return classify(e);
}

function run(cmd: string, opts?: Record<string, unknown>): void {
  // Windows needs a shell for .cmd executables (e.g. claude.cmd)
  const shellOpt = process.platform === 'win32' ? { shell: 'cmd.exe' } : {};
  execSync(cmd, { stdio: 'inherit', windowsHide: true, ...shellOpt, ...opts });
}

/** Is `cmd` resolvable on PATH? Used before shelling out to a provider's own
 *  CLI (e.g. `claude`) so a missing binary degrades to a clear warning
 *  instead of install crashing with a raw "Command failed" error. */
function isCommandAvailable(cmd: string): boolean {
  try {
    const checkCmd = process.platform === 'win32' ? `where ${cmd}` : `command -v ${cmd}`;
    execSync(checkCmd, { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * PIDs of every apra-fleet process currently running other than this one, as
 * strings.
 *
 * OS-global on purpose -- isApraFleetRunning() is defined in terms of this and
 * is the install guard's cheap first filter and uninstall.ts's running check.
 * It is NOT what install --force stops or watches: that is scoped to
 * relevantServerPids() (install-guard.ts). The current process is always
 * excluded: the installer may itself be named apra-fleet (the fleet's member
 * upgrade runs <home>/.apra-fleet/staging/apra-fleet, and a self-update runs
 * the installed binary).
 */
export function apraFleetPids(): string[] {
  try {
    const currentPid = process.pid.toString();
    if (process.platform === 'win32') {
      let listed: string[];
      try {
        const out = execSync('tasklist /FI "IMAGENAME eq apra-fleet.exe" /NH /FO CSV', { encoding: 'utf-8', stdio: 'pipe', windowsHide: true });
        // Each CSV line: "apra-fleet.exe","<PID>","..."
        listed = out.split('\n')
          .map(line => line.match(/"apra-fleet\.exe","(\d+)"/))
          .filter((match): match is RegExpMatchArray => match !== null)
          .map(match => match[1]);
      } catch {
        // tasklist failed (seen for a key-auth SSH user): ask Get-Process.
        listed = (getProcessApraFleet() ?? []).map(p => String(p.pid));
      }
      // The server recorded live for this data dir counts even when neither
      // lister sees it -- unless that pid is known NOT to be apra-fleet (a
      // stale server.json whose pid was reused). Exclude this process.
      const live = liveInstancePidForDataDir();
      if (live !== null && live !== process.pid && !listed.includes(String(live)) && isApraFleetProcess(live) !== false) {
        listed.push(String(live));
      }
      return listed.filter(pid => pid !== currentPid);
    } else {
      // -x = exact name match; the installer itself may be named apra-fleet,
      // so the current PID is excluded.
      const out = execSync('pgrep -x apra-fleet', { encoding: 'utf-8', stdio: 'pipe', windowsHide: true });
      return out.split('\n')
        .map(line => line.trim())
        .filter(pid => pid !== '' && pid !== currentPid);
    }
  } catch {
    return [];
  }
}

export function isApraFleetRunning(): boolean {
  return apraFleetPids().length > 0;
}

/**
 * Signal the given apra-fleet pids -- by PID, never by process name. A
 * name-based kill (pkill -x apra-fleet / taskkill /IM apra-fleet.exe) also
 * matches the installer when it is named apra-fleet, which killed the fleet's
 * member upgrade mid-install (exit 143), and every unrelated apra-fleet server
 * of the same user (apra-fleet-b4g.72). This process is never signalled, even
 * when passed in. A pid that already exited is ignored.
 */
export function killApraFleet(pids: ReadonlyArray<number | string>, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): void {
  for (const raw of pids) {
    const pid = Number(raw);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      if (process.platform === 'win32') {
        // taskkill /F is already forceful -- no softer signal to escalate from,
        // so SIGKILL escalation on Windows just reissues the same command.
        execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', windowsHide: true });
      } else {
        process.kill(pid, signal);
      }
    } catch {
      // Already gone (ESRCH / taskkill "not found"): nothing to stop.
    }
  }
}

/** Manual stop advice: the pids still running, plus the by-name fallback. */
function manualStopHint(pids: string[]): string {
  const byName = process.platform === 'win32' ? '    taskkill /F /IM apra-fleet.exe' : '    pkill -x apra-fleet';
  if (pids.length === 0) return byName;
  const byPid = process.platform === 'win32'
    ? pids.map(pid => `    taskkill /F /PID ${pid}`).join('\n')
    : `    kill ${pids.join(' ')}`;
  return `${byPid}\n  or, when no other apra-fleet server of yours must keep running:\n${byName}`;
}

// --- install --force termination polling: bounded wait + SIGKILL escalation ---
//
// killApraFleet() above only sends SIGTERM (or the already-forceful Windows
// taskkill /F). A singleton that is mid-request can take longer than a flat
// sleep to exit, which previously produced ETXTBSY on fs.copyFileSync (the
// old apra-fleet binary was still open). waitForApraFleetToStop() polls the
// pids relevant to this install over a grace window instead of sleeping a
// fixed duration, and escalates to SIGKILL against those still alive once
// that window elapses.
export interface InstallForceTiming {
  pollIntervalMs: number;
  graceMs: number;
  killGraceMs: number;
}
const PROD_INSTALL_FORCE_TIMING: InstallForceTiming = { pollIntervalMs: 200, graceMs: 3000, killGraceMs: 2000 };
// Tests run with NODE_ENV=test (see tests/setup.ts) and don't fake these timers,
// so default to a much shorter window there to keep the suite fast, unless a
// test explicitly overrides via _setInstallForceTimingOverride() to exercise
// the escalation path directly.
const TEST_INSTALL_FORCE_TIMING: InstallForceTiming = { pollIntervalMs: 2, graceMs: 20, killGraceMs: 20 };
let _installForceTimingOverride: InstallForceTiming | null = null;
/** Test-only: override the poll/grace timing used by waitForApraFleetToStop(). Pass null to restore default. */
export function _setInstallForceTimingOverride(t: InstallForceTiming | null): void {
  _installForceTimingOverride = t;
}
function installForceTiming(): InstallForceTiming {
  if (_installForceTimingOverride) return _installForceTimingOverride;
  return process.env.NODE_ENV === 'test' ? TEST_INSTALL_FORCE_TIMING : PROD_INSTALL_FORCE_TIMING;
}

/**
 * Wait for the relevant apra-fleet pids (`listPids`, re-evaluated on every
 * poll; never this process) to exit after killApraFleet() sends SIGTERM. If
 * any is still alive once the grace window elapses, escalates to SIGKILL
 * against exactly those and polls again over a second (shorter) window.
 * Returns as soon as none is detected, or once both windows have elapsed --
 * callers should not assume termination is guaranteed in the latter case (see
 * apra-fleet-l7n.3 for surfacing that failure to the operator instead of
 * asserting success).
 */
export async function waitForApraFleetToStop(listPids: () => string[]): Promise<void> {
  const { pollIntervalMs, graceMs, killGraceMs } = installForceTiming();

  let deadline = Date.now() + graceMs;
  let pids = listPids();
  while (pids.length > 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    pids = listPids();
  }

  if (pids.length === 0) return;

  // Grace window elapsed and a relevant apra-fleet process is still alive -- escalate.
  killApraFleet(pids, 'SIGKILL');
  deadline = Date.now() + killGraceMs;
  while (listPids().length > 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
}

// --- install --force service-aware stop ---
//
// killApraFleet() signals the server's pid directly. When the server is
// registered with the platform service manager that is a race the installer
// cannot win: the macOS LaunchAgent this installer writes declares
// KeepAlive/SuccessfulExit=false (src/services/service-manager/macos.ts), so
// launchd relaunches the server under a NEW pid the instant a SIGKILL takes it
// down, and the liveness poll below then reports "still running" forever. The
// systemd unit's Restart=on-failure has the same shape. The remedy is to stop
// the SERVICE first: ServiceManager.stop() performs a graceful shutdown that
// exits 0, which neither supervisor restarts.

/**
 * The platform ServiceManager, but only when a service is actually registered.
 * Any failure to determine that (no systemd, unsupported platform, adapter
 * error) is indistinguishable from "nothing registered" for the guard's
 * purposes, so it degrades to the historical kill path rather than throwing.
 */
async function registeredServiceManager(): Promise<ServiceManager | null> {
  try {
    const mgr = await getServiceManager();
    return (await mgr.isInstalled()) ? mgr : null;
  } catch {
    return null;
  }
}

/** Exact command an operator can run to bring the registered service back up. */
export function serviceRestartCommand(): string {
  switch (process.platform) {
    // A stop disables the task (its repeating trigger would undo the stop);
    // apra-fleet start re-enables it before running it.
    case 'win32': return 'apra-fleet start';
    case 'linux': return `systemctl --user start ${LINUX_UNIT_NAME}`;
    case 'darwin': return `launchctl kickstart -k gui/${macosGuiUid()}/${MACOS_PLIST_LABEL}`;
    default: return 'apra-fleet install';
  }
}

/** Exact command an operator can run to take the registered service down. */
export function serviceStopCommand(): string {
  switch (process.platform) {
    // apra-fleet stop disables the task (its repeating trigger would undo a
    // bare /end) and records the stop so nothing restarts the server.
    case 'win32': return 'apra-fleet stop';
    case 'linux': return `systemctl --user stop ${LINUX_UNIT_NAME}`;
    case 'darwin': return `launchctl bootout gui/${macosGuiUid()}/${MACOS_PLIST_LABEL}`;
    default: return 'apra-fleet uninstall';
  }
}

// Resolved in JS, never left to shell expansion: the printed command must be
// copy-pasteable as-is (mirrors getUid() in service-manager/macos.ts).
function macosGuiUid(): string {
  return typeof process.getuid === 'function' ? String(process.getuid()) : '501';
}

/**
 * Poll for the server to disappear after ServiceManager.stop(), WITHOUT
 * signalling it -- signalling is exactly what loses the race against a
 * supervisor relaunch. Returns the pids still observed once the window closes
 * (empty when the service is down).
 */
async function waitForServiceStop(listPids: () => string[]): Promise<string[]> {
  const { pollIntervalMs, graceMs } = installForceTiming();
  const deadline = Date.now() + graceMs;
  let pids = listPids();
  while (pids.length > 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    pids = listPids();
  }
  return pids;
}

/**
 * Write empty .ignore overlay files into a LOCAL agy member's workspace to block
 * the global apra-fleet MCP server and PM/fleet skills from loading inside that
 * workspace.  Idempotent -- safe to call multiple times for the same folder.
 *
 * Only meaningful for LOCAL members (they share ~/.gemini/antigravity-cli/ with
 * the PM).  REMOTE members have their own home dir and no conflict.
 */
export function writeAgyWorkspaceOverlays(workFolder: string): void {
  const overlayPaths = [
    path.join(workFolder, '.gemini', 'antigravity-cli', 'mcp', 'apra-fleet', '.ignore'),
    path.join(workFolder, '.gemini', 'antigravity-cli', 'skills', 'fleet', '.ignore'),
    path.join(workFolder, '.gemini', 'antigravity-cli', 'skills', 'pm', '.ignore'),
  ];
  for (const filePath of overlayPaths) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '', { mode: 0o644 });
  }
}

// T3.4 (F9b, D8): copy the repo's committed .fleet/kb-canonical-global.json
// (when present) into the shared global KB data dir
// (~/.apra-fleet/data/knowledge/global/kb-canonical-global.json) so EVERY
// project on this machine can see the platform-level global bible without
// carrying it in its own repo. NON-FATAL on every path: absent source file ->
// skip silently (not an error -- most repos never carry this file); any
// read/copy failure (permissions, disk full, malformed path) -> warn and
// continue. The installer must never fail because of the bible.
function copyGlobalBible(repoCwd: string): void {
  try {
    const srcPath = path.join(repoCwd, '.fleet', 'kb-canonical-global.json');
    if (!fs.existsSync(srcPath)) return;

    const destDir = path.join(FLEET_DIR, 'knowledge', 'global');
    fs.mkdirSync(destDir, { recursive: true });
    const destPath = path.join(destDir, 'kb-canonical-global.json');
    fs.copyFileSync(srcPath, destPath);
    console.log('    [OK] Global knowledge bible copied to ' + destDir);
  } catch (err) {
    console.warn('    [WARN] Global knowledge bible copy skipped:', err instanceof Error ? err.message : String(err));
  }
}

/** The one next step a member install prints: the orchestrator registers the
 *  member, which also writes its per-folder apra-fleet MCP entry. */
export const MEMBER_INSTALL_NEXT_STEP =
  'Next step (on the orchestrator): run update_member {member_id, fleet_install: "auto"} (or register_member) for this member; ' +
  'it registers the member on this install and writes its per-folder apra-fleet MCP entry.';

/**
 * The port a member install records: --port <n> / --port=<n>, else
 * APRA_FLEET_PORT, else the port an earlier member install in this data dir
 * recorded (an upgrade keeps it), else the built-in default. `explicit` is
 * true when --port was passed. --port that disagrees with APRA_FLEET_PORT is
 * an error: the two would put the server and its record on different ports.
 */
export function resolveMemberInstallPort(
  args: string[],
  envPort: string | undefined,
  recordedPort: number | undefined,
): { port: number; explicit: boolean } | { error: string } {
  let raw: string | undefined;
  const eq = args.find(a => a.startsWith('--port='));
  if (eq) raw = eq.slice('--port='.length);
  else {
    const i = args.indexOf('--port');
    if (i >= 0) {
      raw = args[i + 1];
      if (raw === undefined || raw.startsWith('-')) return { error: '--port requires a port number (1-65535).' };
    }
  }
  const env = envPort !== undefined && envPort !== '' ? validPort(envPort) : undefined;
  if (raw !== undefined) {
    const port = validPort(raw);
    if (port === undefined) return { error: `--port must be a port number (1-65535), got "${raw}".` };
    if (env !== undefined && env !== port) {
      return { error: `--port ${port} disagrees with APRA_FLEET_PORT=${env}; pass one of them.` };
    }
    return { port, explicit: true };
  }
  return { port: env ?? recordedPort ?? BUILTIN_DEFAULT_PORT, explicit: false };
}

/** Restart-sessions text shown after an install that changed an MCP registration (ASCII only). */
export const ACCESS_RESTART_NOTE = '[!] Restart every open LLM CLI session (Claude Code, Codex, ...): sessions started before this install keep their old MCP registration without the access secret, and the server refuses them (Claude Code shows "Dynamic Client Registration rejected (HTTP 404)").';

/**
 * Persist ACCESS_RESTART_NOTE as a pending service notice when an install
 * changed a (non-member) registration. `shownInline` (stdout is a console)
 * marks it already shown, so an interactive install does not repeat it on the
 * next service verb; a detached install (apra-fleet update) leaves it pending.
 */
export function recordAccessRestartNotice(changed: boolean, shownInline: boolean, file: string = SERVICE_NOTICE_PATH): void {
  if (!changed) return;
  // Append, never overwrite: registration may have left unshown legacy-task guidance.
  appendServiceNotice(ACCESS_RESTART_NOTE, file, new Date(), shownInline);
}

/**
 * The --llm providers an install targets, in the order given and deduplicated.
 * --llm is repeatable (`--llm claude --llm agy`) and takes comma lists
 * (`--llm=claude,agy`). None given -> ['claude']. Values are not validated here.
 */
export function parseInstallLlms(args: string[]): string[] {
  const raw: string[] = [];
  const add = (value: string) => {
    const parts = value.split(',').map(p => p.trim());
    // A bare empty value (--llm=) stays as-is so it is refused as unsupported.
    raw.push(...(value === '' ? [''] : parts.filter(p => p !== '')));
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--llm=')) add(a.slice('--llm='.length));
    else if (a === '--llm' && i < args.length - 1) add(args[++i]);
  }
  const unique = raw.filter((v, i) => raw.indexOf(v) === i);
  return unique.length > 0 ? unique : ['claude'];
}

/** How to run the installed binary: the bare name works in new terminals only, and only when PATH was changed. */
function pathHint({ added, only }: Pick<UserPathStepResult, 'added' | 'only'>, binaryPath: string): string[] {
  const full = selfInvocationLines({ platform: process.platform, execPath: binaryPath, sea: true, args: ['status'] });
  if (!added) return full.length === 1 ? [`To check it, run: ${full[0]}`] : ['To check it, run:', ...full.map(l => `  ${l}`)];
  const open = only === 'login' ? 'Open a new login shell (for example over SSH; other terminals do not find it yet)'
    : only === 'not-login' ? 'Open a new terminal (a login shell, for example over SSH, does not find it yet)'
      : 'Open a new terminal';
  return full.length === 1
    ? [`${open}, then run: apra-fleet status   (in this one: ${full[0]})`]
    : [`${open}, then run: apra-fleet status`, 'In this one:', ...full.map(l => `  ${l}`)];
}

/**
 * `install --path` / `install --no-path` with no other option: the PATH part of
 * the install that is there, and nothing else. Returns the exit code.
 */
function runPathOnly(flag: NonNullable<UserPathStepOptions['flag']>): number {
  const installed = path.join(BIN_DIR, process.platform === 'win32' ? 'apra-fleet.exe' : 'apra-fleet');
  if (!fs.existsSync(installed)) {
    console.error(`Error: there is no standalone install of apra-fleet in ${BIN_DIR}, so PATH was not changed.`);
    console.error(flag === 'path'
      ? 'Install it first: a full install with the standalone installer puts it on PATH.'
      : 'To install without changing PATH, also say what to install, for example: install --llm claude --no-path');
    return 1;
  }
  // The installed binary counts, not the program that runs this.
  const step = runUserPathStep({ flag, packaged: true, member: false, nonDefaultInstance: isNonDefaultInstance() });
  for (const note of step.notes) (step.failed ? console.error : console.log)(note);
  if (flag === 'path' && !step.added && step.notes.length === 0) console.log('apra-fleet is on your PATH already.');
  console.log('Only PATH was handled: nothing was installed or upgraded.');
  console.log(pathHint(step, installed).join('\n'));
  return step.failed ? 1 : 0;
}

export async function runInstall(args: string[]): Promise<void> {
  // --help / -h guard - must come first, before any side effects (#142)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`apra-fleet install

Install the apra-fleet binary, hooks, MCP server registration, and skills.

Usage:
  apra-fleet install                   Install binary + hooks + statusline + MCP + fleet & PM skills (default)
  apra-fleet install --skill all       Same as bare install (all skills)
  apra-fleet install --skill fleet     Install fleet skill only
  apra-fleet install --skill pm        Install PM skill (also installs fleet -- PM depends on fleet)
  apra-fleet install --skill none      Skip skill installation
  apra-fleet install --no-skill        Same as --skill none
  apra-fleet install --workflows none  Skip installing the workflow runtime + built-in workflows
  apra-fleet install --member          Member install: server + user-mode auto-start only (see below)
  apra-fleet install --supervisor-autostart --beads-dir <dir> [--supervisor-port <n>]
                                       Also start the fleet-sprint supervisor for the project in <dir>
                                       at every login/boot (see below)
  apra-fleet install --force           Stop a running server before installing
  apra-fleet install --no-path         Only take apra-fleet off PATH; installs nothing (see below)
  apra-fleet install --path            Only put apra-fleet on PATH again; installs nothing
  apra-fleet install --llm <provider>  Target LLM provider: claude (default), codex, copilot, agy, opencode
  apra-fleet install --llm claude --llm agy
                                       Configure several providers in one install
  apra-fleet install --transport http  Register MCP server with HTTP transport (default)
  apra-fleet install --transport stdio Register MCP server with stdio transport (legacy)
  apra-fleet install --help            Show this help

Options:
  --llm <provider>        LLM provider to configure. Supported: claude, codex, copilot, agy, opencode.
                          Defaults to claude. Repeat it, or give a comma list (--llm=claude,agy),
                          to configure several providers: the server, data dir, auto-start and
                          workflows are installed once; MCP registration, settings, skills,
                          agents and permissions are written for each provider. Every provider
                          is checked before anything is written.
  --transport <mode>      MCP transport to use: http (default) or stdio. HTTP uses the singleton
                          fleet server at http://localhost:7523/mcp. stdio runs fleet as a subprocess.
  --skill <mode>          Which skills to install: all (default), fleet, pm, or none.
  --no-skill              Alias for --skill none.
  --member                Install only the server and its user-mode auto-start. Implies
                          --skill none --workflows none; writes NO user-scope MCP entry,
                          hooks/statusline/permissions settings or ~/.claude/CLAUDE.md block.
                          Fails with E-MEMBER-AUTOSTART if the auto-start cannot be registered.
  --workflows <mode>      Which workflow assets to install: all (default) or none. Installs
                          ~/.apra-fleet/node_modules (workflow runtime), /schemas (agent role
                          schemas), and /workflows/{fleet-sprint,hello-world,apra-pr-reviewer}
                          (built-in workflows).
                          fleet-se requires Node.js 22.16+ and npm.
  --no-path               Leave PATH alone, now and at each later update, and take off what an
                          earlier install added. Given alone, it changes only PATH of the install
                          that is there, also while the server runs. With other options, it is
                          part of that install. Without it the standalone installer appends its
                          bin folder to your user Path (Windows), or puts a link in ~/.local/bin
                          and, when that folder is not on PATH, a marked block in your shell's
                          start-up files (Linux, macOS). A --member install does this only with --path.
  --path                  Put apra-fleet on PATH again after --no-path or after you took it off.
                          Given alone, it changes only PATH, like --no-path.
  --force                 Stop a running apra-fleet server before installing (SEA mode only).
                          With --member, only a server a previous member install left behind
                          is stopped; anything else is refused (E-FULL-INSTALL-RUNNING).
  --ignore-running-sprints
                          Install even while a fleet-sprint supervisor or sprint is running for this
                          user; the server is replaced underneath them (ones started under 0.4.3 or
                          earlier then fail with HTTP 401 until restarted). Without it install
                          refuses (E-FLEET-SE-RUNNING); --force does not override this.
  --force-stop-full-install
                          With --member --force: also stop a running server that was not started
                          by a member install (e.g. a full install on a shared machine).
  --supervisor-autostart  Register (and start now) a per-project fleet-sprint supervisor with the OS
                          service manager (launchd, systemd --user or Task Scheduler). Opt-in: a plain
                          install registers nothing. Needs --beads-dir <dir>, a project folder that
                          holds .beads; --supervisor-port <n> picks its port (default 8787;
                          a change is refused while its sprints run). Remove it
                          with: apra-fleet uninstall --supervisor-autostart --beads-dir <dir>
  --convert-member-host   Without --member: install a full install over a fleet member host (one
                          whose data dir holds member-install.json), removing the member install.
                          Without it a full install there refuses (E-MEMBER-HOST-FULL-INSTALL);
                          upgrade a member host with install --member --force instead.
  --port <n>              With --member: the port this member install's server listens on
                          (default: APRA_FLEET_PORT, else the port a previous member install
                          recorded, else 7523). Recorded in the member-install marker; use a
                          different port for each Unix user's member install on one host.`);
    process.exit(0);
    return;
  }

  // Parse --llm (repeatable, comma lists allowed). Every provider is validated
  // here, before anything is stopped or written.
  const requestedLlms = parseInstallLlms(args);
  const supported = INSTALLABLE_LLM_PROVIDERS;
  const unsupportedLlms = requestedLlms.filter(l => !supported.includes(l as LlmProvider));
  if (unsupportedLlms.length > 0) {
    for (const bad of unsupportedLlms) {
      console.error(`Error: Unsupported LLM provider "${bad}". Supported: ${supported.join(', ')}`);
    }
    process.exit(1);
  }
  // One entry per provider, in the order given. Shared steps run once;
  // provider steps loop over this list.
  const targets = (requestedLlms as LlmProvider[]).map(llm => ({ llm, paths: getProviderInstallConfig(llm) }));
  const multi = targets.length > 1;
  const targetLlms = targets.map(t => t.llm);
  const targetNames = targets.map(t => t.paths.name).join(', ');
  /** Step-header suffix naming the provider, only when several are installed. */
  const forName = (name: string) => multi ? ` (${name})` : '';

  // Parse --skill flag: default (no flag) = all; accepts all|fleet|pm|none; --no-skill = synonym for none
  type SkillMode = 'none' | 'all' | 'fleet' | 'pm';
  let skillMode: SkillMode = 'all';
  const skillEqualArg = args.find(a => a.startsWith('--skill='));
  if (skillEqualArg) {
    const val = skillEqualArg.split('=')[1];
    if (val === 'all' || val === 'fleet' || val === 'pm' || val === 'none') {
      skillMode = val;
    } else {
      console.error(`Error: --skill value must be one of: all, fleet, pm, none (got "${val}")`);
      process.exit(1);
    }
  } else {
    const skillIdx = args.indexOf('--skill');
    if (skillIdx >= 0) {
      const nextArg = args[skillIdx + 1];
      if (nextArg && !nextArg.startsWith('--') && (nextArg === 'all' || nextArg === 'fleet' || nextArg === 'pm' || nextArg === 'none')) {
        skillMode = nextArg;
      } else {
        // --skill with no value - install both (backwards-compat)
        skillMode = 'all';
      }
    }
  }

  // --no-skill is a synonym for --skill none
  if (args.includes('--no-skill')) {
    skillMode = 'none';
  }

  // Parse --workflows flag: default (no flag) = all; accepts all|none
  type WorkflowsMode = 'all' | 'none';
  let workflowsMode: WorkflowsMode = 'all';
  const workflowsEqualArg = args.find(a => a.startsWith('--workflows='));
  if (workflowsEqualArg) {
    const val = workflowsEqualArg.split('=')[1];
    if (val === 'all' || val === 'none') {
      workflowsMode = val;
    } else {
      console.error(`Error: --workflows value must be one of: all, none (got "${val}")`);
      process.exit(1);
    }
  } else {
    const workflowsIdx = args.indexOf('--workflows');
    if (workflowsIdx >= 0) {
      const nextArg = args[workflowsIdx + 1];
      if (nextArg === 'all' || nextArg === 'none') {
        workflowsMode = nextArg;
      } else {
        console.error(`Error: --workflows requires a value: all or none.`);
        process.exit(1);
      }
    }
  }

  // Parse --force flag
  const force = args.includes('--force');
  const forceStopFullInstall = args.includes(FORCE_STOP_FULL_INSTALL_FLAG);

  // Parse --transport flag (default: http)
  type TransportMode = 'http' | 'stdio';
  let transport: TransportMode = 'http';
  const transportEqualArg = args.find(a => a.startsWith('--transport='));
  if (transportEqualArg) {
    const val = transportEqualArg.split('=')[1];
    if (val === 'http' || val === 'stdio') {
      transport = val;
    } else {
      console.error(`Error: --transport value must be one of: http, stdio (got "${val}")`);
      process.exit(1);
    }
  } else {
    const transportIdx = args.indexOf('--transport');
    if (transportIdx >= 0 && transportIdx < args.length - 1) {
      const val = args[transportIdx + 1];
      if (val === 'http' || val === 'stdio') {
        transport = val;
      } else {
        console.error(`Error: --transport value must be one of: http, stdio (got "${val}")`);
        process.exit(1);
      }
    }
  }

  // Reject unknown flags to catch typos early
  const memberMode = args.includes('--member');
  if (memberMode) {
    // A member install carries the server only: no skills, no workflows.
    skillMode = 'none';
    workflowsMode = 'none';
  }

  const knownFlagPrefixes = ['--llm=', '--skill=', '--transport=', '--workflows=', '--port=', `${SUPERVISOR_PORT_FLAG}=`, `${BEADS_DIR_FLAG}=`];
  const knownFlagExact = new Set(['--member', '--llm', '--skill', '--no-skill', '--workflows', '--path', '--no-path', '--force', FORCE_STOP_FULL_INSTALL_FLAG, CONVERT_MEMBER_HOST_FLAG, IGNORE_RUNNING_SPRINTS_FLAG, '--transport', '--port', '--help', '-h', SUPERVISOR_AUTOSTART_FLAG, SUPERVISOR_PORT_FLAG, BEADS_DIR_FLAG]);
  for (const a of args) {
    if (knownFlagExact.has(a)) continue;
    if (knownFlagPrefixes.some(p => a.startsWith(p))) continue;
    if (!a.startsWith('-')) continue; // non-flag positional (e.g. value token for --skill)
    console.error(`Error: Unknown option "${a}". Run apra-fleet install --help for usage.`);
    process.exit(1);
  }

  // Supervisor auto-start (opt-in): every check runs before anything is written.
  const autostartParsed = parseSupervisorAutostartFlags(args, 'install', true);
  if ('error' in autostartParsed) {
    console.error(`Error: ${autostartParsed.error}`);
    process.exit(1);
  }
  const supervisorAutostart = autostartParsed.flags;
  if (supervisorAutostart.enabled && memberMode) {
    console.error(`Error: ${SUPERVISOR_AUTOSTART_FLAG} is not valid with --member (a member install carries the server only). Nothing was done.`);
    process.exit(1);
  }
  if (supervisorAutostart.enabled && workflowsMode === 'none') {
    console.error(`Error: ${SUPERVISOR_AUTOSTART_FLAG} needs the installed fleet-sprint workflow, which --workflows none skips. Nothing was done.`);
    process.exit(1);
  }
  // This version is installed already: register only. Nothing is reinstalled or
  // stopped, so the guards against a running server or sprint do not apply.
  if (supervisorAutostart.enabled && isRegistrationOnly(args)) {
    process.exitCode = await runRegistrationOnly(supervisorAutostart);
    return;
  }

  if (args.includes('--path') && args.includes('--no-path')) {
    console.error('Error: give either --path or --no-path, not both.');
    process.exit(1);
  }
  const pathFlag = args.includes('--path') ? 'path' as const : args.includes('--no-path') ? 'no-path' as const : undefined;
  if (pathFlag && !args.some(a => a.startsWith('-') && a !== '--path' && a !== '--no-path')) {
    process.exitCode = runPathOnly(pathFlag);
    return;
  }

  // The port a member install's server listens on, recorded in the marker
  // (the server reads it back at launch; the orchestrator reads it for the
  // member's MCP URL). Only a member install takes --port.
  const memberPortChoice = resolveMemberInstallPort(args, process.env.APRA_FLEET_PORT, recordedMemberInstallPort());
  if ('error' in memberPortChoice) {
    console.error(`Error: ${memberPortChoice.error}`);
    process.exit(1);
  }
  if (memberPortChoice.explicit && !memberMode) {
    console.error('Error: --port is only valid with --member (a full install uses APRA_FLEET_PORT).');
    process.exit(1);
  }
  const memberPort = memberPortChoice.port;

  // Member-host guard: a full install clears the member-install marker, which
  // silently turns a fleet member host into a full install. Refuse before
  // anything is stopped or written unless the conversion is explicit. Scoped to
  // the targeted data dir, so an isolated APRA_FLEET_DATA_DIR is unaffected.
  const convertMemberHost = args.includes(CONVERT_MEMBER_HOST_FLAG);
  const memberMarker = memberMode ? null : readMemberInstallMarker();
  if (memberMarker && !convertMemberHost) {
    const rerunArgs = ['install', '--member', ...args.filter(a => a !== '--member' && a !== '--force'
      && a !== CONVERT_MEMBER_HOST_FLAG && a !== IGNORE_RUNNING_SPRINTS_FLAG), '--force'];
    const text = memberHostRefusalText(memberMarker, selfInvocationLines({
      platform: process.platform, execPath: process.execPath, scriptPath: process.argv[1], sea: isSea(), args: rerunArgs,
    }));
    console.error(text);
    // apra-fleet update runs install detached with no console: persist it.
    writeServiceNotice(text.trim(), undefined, new Date(), Boolean(process.stderr.isTTY));
    process.exit(1);
    return;
  }

  const installFleet = skillMode === 'fleet' || skillMode === 'pm' || skillMode === 'all';
  const installPm = skillMode === 'pm' || skillMode === 'all';
  // Agents go to every target provider with an agents dir (copilot has none).
  const installAgents = installPm && targets.some(t => t.paths.agentsDir !== undefined);
  const installWorkflows = workflowsMode === 'all';

  // fleet-se prerequisites: fail before the running-process guard so nothing is stopped or written.
  if (installWorkflows && fleetSePrereqCheckEnabled()) {
    const prereq = checkFleetSePrereqs(fleetSePrereqProbes);
    if (!prereq.ok) {
      console.error(`Error: ${prereq.message}`);
      process.exit(1);
    }
  }

  // Running fleet-sprint supervisor/sprint guard: before the running-server
  // guard so a refusal stops and writes nothing. --force does not bypass it
  // (update always passes --force); only the dedicated flag does. A member
  // install is exempt: it installs no fleet-se and is driven remotely by the
  // orchestrator, whose own host runs the sprints.
  if (!memberMode && !args.includes(IGNORE_RUNNING_SPRINTS_FLAG)
      && (isSea() || isNpmGlobalInstall()) && fleetSeGuardEnabled()) {
    let found: Awaited<ReturnType<typeof detectRunningFleetSe>> | null = null;
    try {
      found = await detectRunningFleetSe(fleetSeProbes, installFleetSeTarget());
    } catch (err) {
      console.warn(`WARNING: could not check for a running fleet-sprint supervisor or sprint (${(err as Error).message}). If one is running, stop it before upgrading.`);
    }
    for (const w of found?.warnings ?? []) console.warn(`WARNING: ${w}`);
    if (found && (found.supervisor || found.sprints.length > 0)) {
      const self = (a: string[]) => selfInvocationLines({
        platform: process.platform, execPath: process.execPath, scriptPath: process.argv[1], sea: isSea(), args: ['install', ...a],
      });
      const text = fleetSeRefusalText(found, {
        platform: process.platform,
        rerunLines: self(fleetSeRerunArgs(args, liveServerProbe())),
        ignoreLines: self([...args, IGNORE_RUNNING_SPRINTS_FLAG]),
      });
      console.error(text);
      // apra-fleet update runs install detached with no console: persist it
      // for the next service verb.
      writeServiceNotice(text.trim(), undefined, new Date(), Boolean(process.stderr.isTTY));
      process.exit(1);
      return;
    }
  }
  // Checked again at the registration, but here nothing is written yet.
  const portRefusal = supervisorAutostart.enabled ? await supervisorPortChangeRefusal(supervisorAutostart) : null;
  if (portRefusal) {
    console.error(portRefusal.error);
    process.exit(1);
    return;
  }
  // Past the guard: a refusal persisted by an earlier (detached) install is
  // obsolete and must not be shown after this install succeeds. All OSes --
  // only the Windows service manager clears notices on registration.
  clearServiceNoticeContaining('E-FLEET-SE-RUNNING');
  clearServiceNoticeContaining(MEMBER_HOST_FULL_INSTALL_CODE);

  const serviceStep = isSea() && transport === 'http';
  // A member install exists to leave an auto-starting server behind. With no
  // service step (stdio transport or non-SEA install) nothing would register
  // the auto-start, so fail loudly before touching anything.
  if (memberMode && !serviceStep) {
    const why = transport !== 'http'
      ? `--transport ${transport} has no auto-start (use --transport http)`
      : 'a non-SEA (dev) install has no auto-start (use the SEA binary)';
    console.error(`
Error: E-MEMBER-AUTOSTART: --member requires the user-mode auto-start, but ${why}.
Nothing was installed.
`);
    process.exitCode = 1;
    return;
  }
  let totalSteps = (installFleet && installPm) ? 8 : installFleet ? 7 : installPm ? 8 : 6;
  if (installAgents) totalSteps++;
  if (installPm) totalSteps++; // retired PM asset cleanup step
  if (installWorkflows) totalSteps++; // workflow-subsystem runtime/schemas/built-ins step
  totalSteps++; // dolt CLI install step (apra-fleet-ire.3) -- unconditional, mirrors Beads step
  totalSteps++; // KB + code intelligence setup -- unconditional, runs after Beads
  if (serviceStep) totalSteps++;

  // --- Running-process guard (SEA + npm modes -- dev mode runs via node, not a managed binary) ---
  //
  // isApraFleetRunning() is OS-global on purpose (uninstall.ts depends on
  // that). It is only the cheap first filter here:
  // classifyRunningServer() then decides whether the running server is actually
  // relevant to THIS install -- recorded live in the target data dir, or running
  // from the install prefix we are about to overwrite (ETXTBSY). An unrelated
  // server (isolated HOME/APRA_FLEET_DATA_DIR/prefix, e.g. ci.yml's clean temp
  // prefix step) no longer blocks the install. See apra-fleet-1aw.
  const runningScope = (isSea() || isNpmGlobalInstall()) && isApraFleetRunning()
    ? classifyRunningServer(BIN_DIR)
    : null;
  if (runningScope && !runningScope.relevant) {
    console.log(`\n  Note: an unrelated apra-fleet server is running -- ${runningScope.detail}.\n  It is not associated with this install (data dir ${getInstallDataDir()}, prefix ${BIN_DIR}), so it is left running.\n`);
  }
  // Set when the --force guard below stopped a REGISTERED service, so the
  // binary-copy step can bring it back up instead of leaving it down.
  let guardServiceMgr: ServiceManager | null = null;
  let guardStoppedService = false;
  // The service manager's stop() resolved false: a server pid was left running
  // because it could not be verified as apra-fleet (so it was not killed).
  let guardStopLeftRunning = false;
  // The guard restarted the service itself (no final service step to do it).
  let guardRestartedService = false;
  if (runningScope?.relevant) {
    if (!force) {
      const killHint = process.platform === 'win32'
        ? '    taskkill /F /IM apra-fleet.exe'
        : '    pkill -x apra-fleet';
      // Name THIS executable, not "apra-fleet": a downloaded installer is
      // usually not on PATH, and PATH may resolve to the older installed one.
      const forceHint = selfInvocationLines({
        platform: process.platform,
        execPath: process.execPath,
        scriptPath: process.argv[1],
        sea: isSea(),
        args: ['install', ...args.filter(a => a !== '--force'), '--force'],
      }).map(l => `    ${l}`).join('\n');
      console.error(`
Error: apra-fleet is currently running. Stop the server before installing.
  (${runningScope.detail})

  Run with --force to stop it automatically:
${forceHint}

  Or stop it manually:
${killHint}
`);
      process.exit(1);
    }
    // A member install (fleet's remote upgrade path) never stops a server it
    // did not start unless explicitly told to: nothing has been stopped yet.
    if (!memberForceMayStop({ memberMode, overridden: forceStopFullInstall })) {
      console.error(fullInstallRefusalText(runningScope.detail));
      process.exit(3);
    }
    // Only the pids relevant to THIS install are stopped or watched -- by pid,
    // never by name, never this process (which may itself be named apra-fleet).
    // Unrelated apra-fleet servers of the same user are left alone.
    const relevantPids = (): string[] => relevantServerPids(BIN_DIR).map(String);
    // Snapshot BEFORE anything is stopped: a pid that is present afterwards but
    // absent here is a supervisor relaunch, not a process refusing to die.
    const pidsBeforeStop = relevantPids();
    guardServiceMgr = await registeredServiceManager();

    if (guardServiceMgr) {
      // A service is registered: stop the SERVICE, never pkill first.
      console.log('  Registered service detected -- stopping it through the service manager.');
      try {
        const stopped = await guardServiceMgr.stop({ reason: 'install' });
        guardStoppedService = true;
        if (stopped === false) guardStopLeftRunning = true;
      } catch (err) {
        console.warn(`    Service stop failed: ${(err as Error).message}`);
      }
      const stillUp = await waitForServiceStop(relevantPids);
      // Escalate ONLY when the very same pids are still there -- i.e. nothing
      // relaunched the server and there is no supervisor race to lose. If a NEW
      // pid appeared, signalling is futile and is deliberately skipped so the
      // relaunch is reported instead of retried forever.
      if (stillUp.length > 0 && stillUp.every(pid => pidsBeforeStop.includes(pid))) {
        killApraFleet(stillUp);
        await waitForApraFleetToStop(relevantPids);
      }
    } else {
      // No service registered: signal the relevant pids directly.
      killApraFleet(pidsBeforeStop);
      await waitForApraFleetToStop(relevantPids);
    }

    const pidsAfterStop = relevantPids();
    if (pidsAfterStop.length > 0) {
      const relaunchedPids = pidsAfterStop.filter(pid => !pidsBeforeStop.includes(pid));
      if (relaunchedPids.length > 0) {
        console.error(`
Error: the apra-fleet server was RELAUNCHED by its service supervisor while
install --force was stopping it -- the observed pid changed between polls (was
${pidsBeforeStop.join(', ') || 'none'}, now ${pidsAfterStop.join(', ')}), so it did not merely refuse to die.
Signalling the process cannot win that race. Stop the service itself,
then re-run the install:
    ${serviceStopCommand()}
`);
        process.exit(1);
      }
      console.error(`
Error: could not stop the running apra-fleet server (it is still running after
SIGTERM and a SIGKILL escalation). Stop it manually before installing:
${manualStopHint(pidsAfterStop)}
`);
      process.exit(1);
    }
    // The stop reported a pid it would not force-kill: do not claim it stopped --
    // but only say it is still running if a candidate pid actually is. It may
    // have exited while waiting for the service stop, in which case the normal
    // message is the truthful one.
    let stillRunningWho: string | null = null;
    if (guardStopLeftRunning) {
      const { readServerInfoPid } = await import('../services/singleton.js');
      const leftPid = readServerInfoPid();
      const candidates = [...(leftPid !== undefined ? [String(leftPid)] : []), ...pidsBeforeStop]
        .filter((pid, i, all) => all.indexOf(pid) === i)
        .filter(pid => isPidAlive(Number(pid)));
      if (candidates.length > 0) stillRunningWho = `pid ${candidates.join(', ')}`;
    }
    if (stillRunningWho) {
      console.warn(`  The server ${stillRunningWho} is still running: it did not exit after the stop request and could not be verified as an apra-fleet process, so it was not force-killed. Install continues without stopping it; check ${stillRunningWho} yourself.`);
    } else {
      console.log(pidsBeforeStop.length > 0 || guardStoppedService
        ? '  Stopped running server.'
        : '  No running server process of this install was found to stop.');
    }
  }

  console.log(`\nInstalling Apra Fleet ${serverVersion} for ${targetNames}...\n`);
  // Installing is an explicit (re)start intent: end a previous 'apra-fleet stop'.
  {
    const { clearStoppedMarker } = await import('../services/stopped-marker.js');
    clearStoppedMarker();
  }

  // --- Step 1: Copy binary ---
  let binaryPath = '';
  if (isSea()) {
    console.log(`  [1/${totalSteps}] Installing binary...`);
    fs.mkdirSync(BIN_DIR, { recursive: true });
    const binaryName = process.platform === 'win32' ? 'apra-fleet.exe' : 'apra-fleet';
    binaryPath = path.join(BIN_DIR, binaryName);
    fs.copyFileSync(process.execPath, binaryPath);
    // A Windows uninstall moves its running exe aside as
    // apra-fleet.exe.<pid>-<ms>.uninstalling for a background delete; clear
    // any that delete left behind (one still in use is skipped).
    if (process.platform === 'win32') {
      for (const name of (() => { try { return fs.readdirSync(BIN_DIR); } catch { return []; } })()) {
        if (/^apra-fleet\.exe\.\d+-\d+\.uninstalling$/.test(String(name))) {
          try { fs.unlinkSync(path.join(BIN_DIR, String(name))); } catch { /* still in use: its own deferred delete removes it */ }
        }
      }
    }
    if (process.platform !== 'win32') {
      fs.chmodSync(binaryPath, 0o755);
    }
  } else if (isNpmGlobalInstall()) {
    console.log(`  [1/${totalSteps}] npm global install detected -- skipping binary copy`);
    binaryPath = process.argv[1];
  } else {
    console.log(`  [1/${totalSteps}] Dev mode -- skipping binary copy`);
  }

  // A registered service that the --force guard stopped must never be left
  // permanently down. When serviceStep is set the final install step
  // re-registers and starts it, so restarting here would only add a redundant
  // bootout/bootstrap cycle mid-install; otherwise nothing else would ever
  // bring it back, so start it now that the new binary is in place. Either way
  // the exact restart command is printed, so a failure at any later step stays
  // recoverable by hand.
  if (guardStoppedService && guardServiceMgr) {
    if (serviceStep) {
      console.log(`  The registered service was stopped by --force; the final install step re-registers and starts it. (Only if a later step fails, restart it with: ${serviceRestartCommand()})`);
    } else {
      console.log(`  The registered service was stopped by --force; restarting it now. (If that fails -- Restart command: ${serviceRestartCommand()})`);
    }
    if (!serviceStep) {
      try {
        await guardServiceMgr.start();
        guardRestartedService = true;
        console.log('  Restarted the registered service.');
      } catch (err) {
        console.warn(`  [WARN] Could not restart the registered service: ${(err as Error).message}`);
        // No service step ran, so nothing else prints the legacy-task guidance
        // (the install-reason stop suppressed it): print it once here.
        let guidance: string | null = null;
        try { guidance = guardServiceMgr.legacyGuidance?.() ?? null; } catch { /* generic warning stands */ }
        if (guidance) console.warn(guidance);
      }
    }
  }

  // --- Step 2: Extract hooks ---
  console.log(`  [2/${totalSteps}] Installing hooks...`);
  const manifest = loadManifest();

  for (const [name, assetKey] of Object.entries(manifest.hooks)) {
    const content = extractAsset(assetKey);
    const destPath = path.join(HOOKS_DIR, name);
    writeAssetFile(destPath, content);
    if (process.platform !== 'win32') {
      fs.chmodSync(destPath, 0o755);
    }
  }

  // --- Step 3: Extract scripts ---
  console.log(`  [3/${totalSteps}] Installing scripts...`);
  for (const [name, assetKey] of Object.entries(manifest.scripts)) {
    const content = extractAsset(assetKey);
    const destPath = path.join(SCRIPTS_DIR, name);
    writeAssetFile(destPath, content);
    if (process.platform !== 'win32') {
      fs.chmodSync(destPath, 0o755);
    }
  }

  // --- Step 4: Configure hooks + statusline in settings.json ---
  let claudeModResult: ClaudeModResult | null = null;
  // For every provider: the server's rules reach Claude Code whichever client this install is for.
  // Said in full at the end, below the summary: this step scrolls away. Saved
  // at once, so a service verb shows it when this install stops early or has
  // no console; said in full here when it cannot be saved.
  const kbRulesNotes: string[] = [];
  const noteKbRules: KbRulesNote = (kind, text) => {
    if (!saveKbRulesNote(kind, text)) { console.log(text); return; }
    kbRulesNotes.push(text);
    console.log("    [!] Your KB usage rules: see the note at the end of this output. If the install stops early, 'apra-fleet status' shows it.");
  };
  const rulesOff = memberMode ? false : keepKbRulesOff(noteKbRules);
  for (const { llm, paths } of targets) {
    console.log(`  [4/${totalSteps}] Configuring ${paths.name} settings...`);
    // OpenCode has a strict config schema -- hooks/statusLine/defaultModel are not valid keys
    if (memberMode) {
      console.log('    Skipped (--member): user-scope settings are left untouched.');
    } else if (llm !== 'opencode') {
      const installedHooksConfig = JSON.parse(
        fs.readFileSync(path.join(HOOKS_DIR, 'hooks-config.json'), 'utf-8')
      );
      mergeHooksConfig(paths, installedHooksConfig, llm);
      if (llm === 'agy') {
        const skipped = installAgyKbHook(manifest);
        if (skipped) console.log(`    fleet-kb SessionStart hook not installed: ${skipped}`);
      }

      // Claude: install the fleet-status mod (status line entry + /fleet-status
      // pane). Only when it installed does the statusLine script go away (and
      // only apra-fleet's own entry); otherwise today's statusLine stays.
      // Runs before configureStatusline and between the settings writes: the
      // claude CLI edits the same settings.json, and every helper re-reads it.
      // Scoped to this provider: the mod result must not steer another
      // provider's statusLine in the same run.
      let modResult: ClaudeModResult | null = null;
      if (llm === 'claude' && claudeModStepEnabled()) {
        let modFiles: Array<{ relPath: string; content: Buffer }> = [];
        try { modFiles = claudePluginFiles(manifest, CLAUDE_MOD_PLUGIN); } catch { /* unreadable asset -> reported as not packaged */ }
        let kbFiles: Array<{ relPath: string; content: Buffer }> = [];
        try { kbFiles = claudePluginFiles(manifest, CLAUDE_KB_PLUGIN); } catch { /* unreadable asset -> fleet-kb not packaged */ }
        const kbRuntime = kbHookRuntime();
        let kbWord = kbRuntime ? kbHookNodeWord(kbRuntime) : installedKbHookNodeWord();
        if (kbRuntime && !kbWord) {
          console.log(`    fleet-kb hook: ${BARE_NODE_NOTE}`);
          kbWord = 'node';
        }
        if (kbWord && kbFiles.length > 0) {
          try { kbFiles = kbPluginFilesForRuntime(kbFiles, kbWord); } catch (err) {
            console.warn(`  [!] fleet-kb plugin not installed: ${err instanceof Error ? err.message : String(err)}`);
            kbFiles = [];
          }
        }
        // Read before the interim copy is uninstalled below.
        const interimEnabled = claudeKbInterimEnabled(paths);
        modResult = installClaudeMod(modFiles, {
          alreadyRegistered: claudeModRegistered(paths), kbFiles, kbInterimInstalled: claudeKbInterimInstalled(paths), kbHookRuntime: kbRuntime,
          onFilesWritten: () => keepKbRulesForInterimUser(interimEnabled, rulesOff, noteKbRules),
        });
        claudeModResult = modResult;
        const kb = modResult.status === 'installed' ? modResult.kb : undefined;
        if (kb?.status === 'installed' && kb.interim === 'removed') {
          console.log(`    Removed the interim ${CLAUDE_KB_INTERIM_ID} plugin (apra-fleet now installs fleet-kb itself).`);
        } else if (kb?.status === 'installed' && typeof kb.interim === 'object') {
          console.log(`    Could not remove the interim ${CLAUDE_KB_INTERIM_ID} plugin (${kb.interim.failed}); run: claude plugin uninstall ${CLAUDE_KB_INTERIM_ID}`);
        } else if (kb?.status === 'skipped') {
          console.log(`    fleet-kb plugin not installed: ${kb.reason}`);
        }
      }
      if (modResult?.status === 'installed') {
        if (removeApraFleetStatusLine(paths)) {
          console.log('    Removed the apra-fleet statusLine entry (the fleet-status mod replaces it).');
        }
      } else {
        if (modResult?.status === 'skipped') {
          console.log(`    fleet-status mod not installed: ${modResult.reason} -- keeping the statusLine script.`);
        }
        const statuslineScript = path.join(SCRIPTS_DIR, 'fleet-statusline.sh');
        if (configureStatusline(paths, statuslineScript, llm) === 'kept-foreign') {
          console.log(`    Kept your existing statusLine in ${paths.settingsFile} (not apra-fleet's; left unchanged).`);
        }
      }

      const standardModel = PROVIDER_STANDARD_MODELS[llm] ?? PROVIDER_STANDARD_MODELS['claude'];
      writeDefaultModel(paths, standardModel);
    }
  }

  // --- Step 5: Register MCP server ---
  console.log(`  [5/${totalSteps}] Registering MCP server...`);

  const fleetPort = DEFAULT_PORT;
  const fleetUrl = `http://localhost:${fleetPort}/mcp`;
  // The server refuses an /mcp session without this install's access secret
  // (an owner-only file in its data dir), so every http registration carries
  // it as a header. Re-running install rewrites existing registrations.
  const secretExisted = readMemberAccessSecret() !== null;
  const fleetAccessHeaders = { [MEMBER_SECRET_HEADER]: getOrCreateMemberAccessSecret() };
  // Open LLM CLI sessions keep the MCP config they started with; a new secret
  // or a rewritten registration needs them restarted (reported at the end).
  // stdio registrations are not gated by the secret.
  let registrationChanged = !secretExisted && transport === 'http';

  // Older test runs leaked work-folder project keys into this user's claude
  // config (thousands on a dev host); every install/upgrade removes exactly
  // those. Runs in member mode too: it only ever removes leaked test keys.
  pruneLeakedClaudeTestProjects();

  if (memberMode) {
    // The per-folder member entry is written by compose_permissions; a member
    // install must never register apra-fleet in any provider's user-scope config.
    console.log('    Skipped (--member): no user-scope MCP registration.');
  } else if (transport === 'http') {
    for (const { llm, paths } of targets) {
      const before = mcpRegistrationSnapshot(llm, paths);
      registerHttpMcp(llm, paths, fleetUrl, fleetAccessHeaders);
      if (mcpRegistrationSnapshot(llm, paths) !== before) registrationChanged = true;
      if (multi) console.log(`    ${llm}: registered`);
    }
    // Upgrade path: every OTHER provider this install registered earlier holds a
    // header-less http entry the server now refuses; rewrite those too. Each
    // provider keeps its own transport: a stdio entry (its own server process,
    // not gated by the access secret) is left untouched, and a provider with
    // no apra-fleet entry is not given one by another provider's install.
    for (const other of Object.keys(readInstallConfig().providers) as LlmProvider[]) {
      if (targetLlms.includes(other) || !INSTALLABLE_LLM_PROVIDERS.includes(other)) continue;
      try {
        const otherPaths = getProviderInstallConfig(other);
        const existing = registeredMcpTransport(other, otherPaths);
        if (existing !== 'http') {
          console.log(`    ${other}: ${existing === 'stdio' ? 'stdio registration kept as is' : 'no apra-fleet registration, skipped'}`);
          continue;
        }
        const otherBefore = mcpRegistrationSnapshot(other, otherPaths);
        registerHttpMcp(other, otherPaths, fleetUrl, fleetAccessHeaders);
        if (mcpRegistrationSnapshot(other, otherPaths) !== otherBefore) registrationChanged = true;
      } catch (err) {
        console.warn(`    [!] could not refresh the ${other} MCP registration with the access secret: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Claude LOCAL-scope entries for this URL (e.g. an older `claude mcp add
    // apra-fleet` without --scope) win over the user-scope entry and stay
    // header-less: rewrite them with the secret too.
    try {
      const rewritten = refreshClaudeLocalScopeEntries(claudeUserConfigPath(), fleetUrl, fleetAccessHeaders);
      for (const project of rewritten) console.log(`    claude: local-scope apra-fleet entry for ${project} rewritten with the access secret`);
      if (rewritten.length) registrationChanged = true;
    } catch (err) {
      console.warn(`    [!] could not refresh claude local-scope apra-fleet entries: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    // 'run --transport stdio' starts the stdio MCP server; passed as trailing args so
    // LLM providers invoke `apra-fleet run` (or `node dist/index.js run`) and the no-arg
    // default (installation) is never accidentally triggered by the MCP host.
    const mcpConfig = isSea()
      ? { command: binaryPath, args: ['run', '--transport', 'stdio'] }
      : isNpmGlobalInstall()
      ? { command: process.execPath, args: [process.argv[1], 'run', '--transport', 'stdio'] }
      : { command: 'node', args: [path.join(findProjectRoot(), 'dist', 'index.js'), 'run', '--transport', 'stdio'] };

    for (const { llm, paths } of targets) {
      if (llm === 'claude') {
        // Build the claude MCP command from the actual mcpConfig structure.
        // All args are quoted and joined so paths with spaces (e.g. Windows "Program Files") work.
        const quotedArgs = mcpConfig.args.map((a: string) => `"${a.replace(/"/g, '\\"')}"`).join(' ');
        const cmd = `claude mcp add --scope user apra-fleet -- "${mcpConfig.command}" ${quotedArgs}`;
        if (!isCommandAvailable('claude')) {
          console.warn(
            `  Warning: the 'claude' CLI was not found on PATH -- skipping MCP server registration.\n` +
            `  Install Claude Code (https://claude.com/claude-code), then re-run 'apra-fleet install'\n` +
            `  to register apra-fleet with it, or register manually with:\n` +
            `    ${cmd}`
          );
        } else {
          try {
            run('claude mcp remove apra-fleet --scope user', { stdio: 'ignore' });
          } catch { /* not registered */ }
          run(cmd);
        }
      } else if (llm === 'codex') {
        mergeCodexConfig(paths, mcpConfig);
      } else if (llm === 'copilot') {
        mergeCopilotConfig(paths, mcpConfig);
      } else if (llm === 'agy') {
        mergeAgyConfig(paths, mcpConfig);
      } else if (llm === 'opencode') {
        mergeOpenCodeConfig(paths, mcpConfig);
      }
    }
  }

  // --- Step 6: Install fleet skill (optional) ---
  if (skillMode === 'pm') {
    console.warn(`\n- Note: PM skill depends on fleet skill - installing fleet skill first.\n`);
  }
  for (const { llm, paths } of targets) {
    if (installFleet) {
      console.log(`  [6/${totalSteps}] Installing fleet skill${forName(paths.name)}...`);
      clearDirSync(paths.fleetSkillsDir);
      if (isSea()) {
        fs.mkdirSync(paths.fleetSkillsDir, { recursive: true });
        for (const [name, assetKey] of Object.entries(manifest.fleetSkills)) {
          const content = extractAsset(assetKey);
          writeAssetFile(path.join(paths.fleetSkillsDir, name), content);
        }
      } else {
        // Dev mode: copy from project skills/fleet/
        const fleetSrc = path.join(findProjectRoot(), 'skills', 'fleet');
        copyDirSync(fleetSrc, paths.fleetSkillsDir);
      }
    }

    // --- Step 7: Install PM skill (optional) ---
    if (installPm) {
      console.log(`  [7/${totalSteps}] Installing PM skill${forName(paths.name)}...`);
      clearDirSync(paths.skillsDir);
      if (isSea()) {
        fs.mkdirSync(paths.skillsDir, { recursive: true });
        for (const [name, assetKey] of Object.entries(manifest.skills)) {
          const content = extractAsset(assetKey);
          writeAssetFile(path.join(paths.skillsDir, name), content);
        }
      } else {
        // Dev/npm mode: prefer apra-pm local copy, fall back to dist/
        const root = findProjectRoot();
        const vendorPm = path.join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'skills', 'pm');
        const pmSrc = fs.existsSync(vendorPm) ? vendorPm : path.join(root, 'dist', 'skills', 'pm');
        copyDirSync(pmSrc, paths.skillsDir);
      }
    }

    // --- Step 8: remove retired PM assets an older release left behind ---
    // cost.js needs no step of its own: it ships inside skills/pm (step 7).
    // The cleanup runs for every Claude install (not only PM ones) so an
    // upgraded user who reinstalls without PM still loses the stale copies.
    if (installPm) console.log(`  [8/${totalSteps}] Removing retired PM assets${forName(paths.name)}...`);
    if (llm === 'claude' && !memberMode) removeRetiredPmAssets(paths.configDir);

    // --- fleet-sprint-cli helper skill (all providers) ---
    // Documents the `apra-fleet workflow fleet-sprint` CLI contract for any LLM
    // driving apra-fleet. Deliberately NOT gated on provider (every provider gets
    // it) and NOT gated on installPm (fleet-sprint ships independently of the PM
    // skill) -- only on "skills are being installed at all".
    if (installFleet || installPm) {
      const cliSkillDest = path.join(paths.configDir, 'skills', FLEET_SPRINT_CLI_SKILL_NAME);
      const cliSkillEntries = isSea()
        ? Object.entries(manifest.fleetSprintCliSkill ?? {}).map(([relPath, assetKey]) => ({
            relPath,
            content: extractAsset(assetKey),
          }))
        : (() => {
            const root = findProjectRoot();
            const vendorCliSkill = path.join(root, ...FLEET_SPRINT_CLI_SKILL_VENDOR_BASE.split('/'));
            const distCliSkill = path.join(root, 'dist', 'skills', FLEET_SPRINT_CLI_SKILL_NAME);
            const cliSkillSrc = fs.existsSync(vendorCliSkill) ? vendorCliSkill : distCliSkill;
            const cliSkillBase = fs.existsSync(vendorCliSkill)
              ? FLEET_SPRINT_CLI_SKILL_VENDOR_BASE
              : `dist/skills/${FLEET_SPRINT_CLI_SKILL_NAME}`;
            const collected = collectFilesRec(cliSkillSrc, cliSkillBase, cliSkillBase);
            return Object.entries(collected).map(([relPath, rootRelativeLabel]) => ({
              relPath,
              content: fs.readFileSync(path.join(root, rootRelativeLabel), 'utf-8'),
            }));
          })();

      if (cliSkillEntries.length > 0) {
        clearDirSync(cliSkillDest);
        for (const { relPath, content } of cliSkillEntries) {
          writeAssetFile(path.join(cliSkillDest, relPath), content);
        }
      } else {
        console.warn(`  [!] ${FLEET_SPRINT_CLI_SKILL_NAME} skill source not found -- skill not installed`);
      }
    }

    // --- fleet-supervisor helper skill (all providers) ---
    // Documents the supervisor HTTP API contract for starting/checking/killing
    // sprints. Same gating as fleet-sprint-cli above.
    if (installFleet || installPm) {
      const supervisorSkillDest = path.join(paths.configDir, 'skills', FLEET_SUPERVISOR_SKILL_NAME);
      const supervisorSkillEntries = isSea()
        ? Object.entries(manifest.fleetSupervisorSkill ?? {}).map(([relPath, assetKey]) => ({
            relPath,
            content: extractAsset(assetKey),
          }))
        : (() => {
            const root = findProjectRoot();
            const vendorSupervisorSkill = path.join(root, ...FLEET_SUPERVISOR_SKILL_VENDOR_BASE.split('/'));
            const distSupervisorSkill = path.join(root, 'dist', 'skills', FLEET_SUPERVISOR_SKILL_NAME);
            const supervisorSkillSrc = fs.existsSync(vendorSupervisorSkill) ? vendorSupervisorSkill : distSupervisorSkill;
            const supervisorSkillBase = fs.existsSync(vendorSupervisorSkill)
              ? FLEET_SUPERVISOR_SKILL_VENDOR_BASE
              : `dist/skills/${FLEET_SUPERVISOR_SKILL_NAME}`;
            const collected = collectFilesRec(supervisorSkillSrc, supervisorSkillBase, supervisorSkillBase);
            return Object.entries(collected).map(([relPath, rootRelativeLabel]) => ({
              relPath,
              content: fs.readFileSync(path.join(root, rootRelativeLabel), 'utf-8'),
            }));
          })();

      if (supervisorSkillEntries.length > 0) {
        clearDirSync(supervisorSkillDest);
        for (const { relPath, content } of supervisorSkillEntries) {
          writeAssetFile(path.join(supervisorSkillDest, relPath), content);
        }
      } else {
        console.warn(`  [!] ${FLEET_SUPERVISOR_SKILL_NAME} skill source not found -- skill not installed`);
      }
    }

    // --- fleet-gateway-setup skill (all providers) ---
    // Same gating as fleet-supervisor above. Read through the manifest in both
    // modes (dev-mode manifest values are root-relative paths extractAsset reads).
    if (installFleet || installPm) {
      const gatewaySkillDest = path.join(paths.configDir, 'skills', FLEET_GATEWAY_SETUP_SKILL_NAME);
      const gatewaySkillEntries = Object.entries(manifest.fleetGatewaySetupSkill ?? {});
      if (gatewaySkillEntries.length > 0) {
        clearDirSync(gatewaySkillDest);
        for (const [relPath, assetKey] of gatewaySkillEntries) {
          writeAssetFile(path.join(gatewaySkillDest, relPath), extractAsset(assetKey));
        }
      } else {
        console.warn(`  [!] ${FLEET_GATEWAY_SETUP_SKILL_NAME} skill not in this build -- skill not installed`);
      }
    }

    // --- fleet-kb skill (all providers) ---
    // Same gating as the helper skills above. Claude with the fleet-kb plugin
    // installed already has the guide (/fleet-kb:kb): a copy left by an earlier
    // install there is removed so the guide is not listed twice.
    if (installFleet || installPm) {
      const kbSkillDest = path.join(paths.configDir, 'skills', FLEET_KB_SKILL_NAME);
      const viaPlugin = llm === 'claude' && claudeModResult?.status === 'installed' &&
        (claudeModResult.kb ? claudeModResult.kb.status === 'installed' : claudeKbBuiltinOnDisk() && claudeKbEnabled(paths)); // no kb: files refreshed without the claude CLI
      let kbSkill: string | null = null;
      try { kbSkill = viaPlugin ? null : fleetKbSkillContent(manifest); } catch (err) {
        console.warn(`  [!] ${FLEET_KB_SKILL_NAME} skill not installed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (viaPlugin) {
        fs.rmSync(kbSkillDest, { recursive: true, force: true });
      } else if (kbSkill !== null) {
        clearDirSync(kbSkillDest);
        writeAssetFile(path.join(kbSkillDest, 'SKILL.md'), kbSkill);
      } else {
        console.warn(`  [!] ${FLEET_KB_SKILL_NAME} skill not in this build -- skill not installed`);
      }
    }

    if (!installFleet && !installPm && llm === targetLlms[0]) {
      console.log(`  Skipping skills (use --skill all to install, or omit --skill for default)`);
    }

    // --- Agent install step (only when agentsDir is defined and PM is installed) ---
    if (installPm && paths.agentsDir !== undefined) {
      const agentStep = (installFleet && installPm) ? 9 : installPm ? 9 : 7;
      console.log(`  [${agentStep}/${totalSteps}] Installing PM agents${forName(paths.name)}...`);
      const agentsDestDir = paths.agentsDir!;
      fs.mkdirSync(agentsDestDir, { recursive: true });
      // #336's loadAgentAssets() unifies SEA and dev-mode sourcing; its
      // dev-mode path reads packages/apra-fleet-se/apra-pm/agents directly (dist/agents only
      // as a fallback), preserving this branch's no-dist/agents rule, and it
      // recurses into _shared/ and schemas/ which the old flat readdir missed.
      const agentAssets = loadAgentAssets();
      if (agentAssets.length === 0) {
        console.warn('  [!] PM agent source not found -- agents not installed');
        continue;
      }
      for (const removed of pruneRetiredAgentFiles(agentsDestDir, llm, agentAssets.map(a => installedAgentRelPath(llm, a.relPath)))) {
        console.log(`    Removed retired agent file: ${removed}`);
      }
      for (const { relPath, content: rawContent } of agentAssets) {
        // Every branch runs a transform -- the default one is NOT a passthrough. Claude
        // keeps the source frontmatter and every conditional's if-branch, but the
        // conditional markers themselves still have to be stripped or they ship
        // verbatim into the installed agent file (apra-fleet-oomh.1).
        const content = llm === 'opencode'
          ? transformAgentForOpenCode(rawContent, relPath)
          : llm === 'agy'
          ? transformAgentForAgy(rawContent, relPath)
          : llm === 'codex'
          ? transformAgentForCodex(rawContent, relPath)
          : transformAgentForClaude(rawContent, relPath);
        writeAssetFile(path.join(agentsDestDir, installedAgentRelPath(llm, relPath)), content);
      }
    }
  }

  // --- Workflow-subsystem install step (optional, --workflows all|none) ---
  // Writes ~/.apra-fleet/{node_modules,schemas,workflows/{fleet-sprint,hello-world,apra-pr-reviewer}}.
  // See docs/workflow-subsystem-plan.md Section 6 / Section 2.1 for the layout.
  if (installWorkflows) {
    // Two steps follow workflows (dolt, then Beads) before the optional service step.
    const workflowsStepNum = serviceStep ? totalSteps - 4 : totalSteps - 3;
    console.log(`  [${workflowsStepNum}/${totalSteps}] Installing workflow runtime...`);
    // Extraction itself (node_modules / schemas / built-in workflows / .installed.json)
    // lives in workflow-assets.ts -- the SAME code path workflow.ts's self-heal
    // launcher path uses on-demand (apra-fleet-7pm.8).
    extractWorkflowSubsystemAssets({
      manifest,
      extractAssetBuffer,
      version: serverVersion,
    });
    // fleet-gateway -> ~/.apra-fleet/gateway (replaced wholesale; operator files live in
    // ~/.apra-fleet/gateway-home, which no install touches).
    extractGatewayAssets({ manifest, extractAssetBuffer });
  }

  // --- Dolt CLI install step (apra-fleet-ire.3) ---
  // Portable dolt binary, downloaded straight into BIN_DIR (never system PATH).
  // Mirrors the Beads install step immediately below: already-installed check
  // first, download+extract+verify otherwise. NON-FATAL, same as Beads -- a
  // missing/broken dolt must never fail "apra-fleet install".
  // Version pin: an existing BIN_DIR dolt whose major.minor differs from
  // DOLT_VERSION is replaced with the pinned download (BIN_DIR is fleet-owned)
  // and re-verified; a replacement that fails or still mismatches is reported
  // loudly with found/expected/fix, never as a silent skip.
  const doltStep = serviceStep ? totalSteps - 3 : totalSteps - 2;
  console.log(`  [${doltStep}/${totalSteps}] Installing Dolt CLI...`);
  let doltVersion = 'not available';
  if (doltStepEnabled()) {
    const doltBinaryName = process.platform === 'win32' ? 'dolt.exe' : 'dolt';
    const doltPath = path.join(BIN_DIR, doltBinaryName);
    const doltFix = `re-run the install with network access so the pinned dolt ${DOLT_VERSION} is downloaded into ${BIN_DIR} (or remove ${doltPath} first)`;
    let staleDolt: string | null = null;
    try {
      let installed = false;
      // Check if already installed
      if (fs.existsSync(doltPath)) {
        try {
          const result = await doltStepDeps.verifyDolt(doltPath);
          const check = checkPinnedVersion(result.version, DOLT_VERSION);
          if (check.ok) {
            doltVersion = result.version;
            installed = true;
          } else {
            staleDolt = check.found;
            console.log(`  - ${doltPath} reports dolt ${check.found}, expected ${check.expected}.x -- replacing it with the pinned download`);
          }
        } catch {
          // existing binary is broken/unusable -- fall through and (re)download
        }
      }
      if (!installed) {
        // not installed (or broken, or the wrong version) -- download and verify it
        const extractedPath = await doltStepDeps.downloadAndExtractDolt(BIN_DIR);
        const result = await doltStepDeps.verifyDolt(extractedPath);
        const check = checkPinnedVersion(result.version, DOLT_VERSION);
        if (!check.ok) throw new Error(`the downloaded dolt reports ${check.found}, expected ${check.expected}`);
        doltVersion = result.version;
      }
      // A different dolt earlier on PATH than the fleet-owned one: only reported
      // (never modified), like a PATH bd outside the pin.
      const shadow = doltStepDeps.probePathDolt(doltPath);
      if (shadow && !checkPinnedVersion(shadow.version, DOLT_VERSION).ok) {
        const shadowFix = `remove or update ${shadow.location} (it is not fleet-owned and is left untouched), or put ${BIN_DIR} first on PATH`;
        console.warn(`  [!] Dolt on PATH differs from the fleet-owned dolt on ${installHostName()}: ${shadow.location} reports ${shadow.version}; ${doltPath} reports ${doltVersion} (pinned).`);
        console.warn(`  [!] Fix: ${shadowFix}`);
        doltVersion = `${doltVersion} (WARNING: PATH dolt ${shadow.version} at ${shadow.location} shadows it. Fix: ${shadowFix})`;
      }
    } catch (err) {
      const why = (err as Error).message;
      if (staleDolt) {
        // A wrong-version dolt is left in BIN_DIR: say so loudly, never "skipped".
        const expected = DOLT_VERSION.replace(/^v/, '');
        console.warn(`  [!] Dolt version mismatch on ${installHostName()}: found ${staleDolt} at ${doltPath}, expected ${expected} (pinned major.minor); replacing it failed: ${why}`);
        console.warn(`  [!] Fix: ${doltFix}`);
        doltVersion = `MISMATCH -- found ${staleDolt}, expected ${expected}. Fix: ${doltFix}`;
      } else {
        // non-fatal: warn but don't fail the install
        console.warn(`  Dolt install skipped -- ${why}`);
      }
    }
  }

  // --- Beads install step ---
  // PATH first, then BIN_DIR, then npm -g, then a user-level install into
  // BIN_DIR (see beads-install.ts). NON-FATAL like dolt, but LOUD: a member
  // without bd cannot run sprint work, so the reason and the fix are printed
  // and repeated in the summary.
  // KB + code intelligence is the final step (before the optional service step),
  // so Beads sits one slot earlier than it does on main.
  const beadsStep = serviceStep ? totalSteps - 2 : totalSteps - 1;
  console.log(`  [${beadsStep}/${totalSteps}] Installing Beads task tracker...`);
  const beadsResult = installBeads(BIN_DIR, beadsStepDeps());
  if (beadsResult.state === 'installed' && beadsResult.location === 'bin-dir') {
    console.log(`  - bd installed for this user at ${beadsResult.binPath} (fleet commands find it there; to use bd by hand, ${BIN_DIR} must be on your PATH)`);
  } else if (beadsResult.state === 'missing') {
    console.warn(`  [!] Beads (bd) NOT installed: ${beadsResult.reason}`);
    console.warn(`  [!] Fix: ${beadsResult.fix}`);
    console.warn('  - Beads install skipped - sprint work on this machine needs bd and will fail until it is installed');
  } else if (beadsResult.state === 'version-mismatch') {
    // LOUD (a bd of another major.minor can migrate the shared beads database
    // one way and lock out every other clone). A full install then exits 1
    // (set after every other step finishes); a member install completes.
    for (const line of beadsMismatchLines(beadsResult, installHostName())) console.warn(`  [!] ${line}`);
  }
  // Non-fatal: a bd in the pinned minor can still be in the conflicted-pull link-loss range.
  const linkLoss = beadsLinkLossWarning(beadsResult);
  if (linkLoss) console.warn(`  [!] ${linkLoss}`);

  // --- KB + code intelligence setup step ---
  // Only runs when the installer is invoked from inside a git repository.
  const kbStep = serviceStep ? totalSteps - 1 : totalSteps;
  console.log(`  [${kbStep}/${totalSteps}] Setting up Knowledge Bank and code intelligence...`);
  const repoCwd = process.cwd();
  if (fs.existsSync(path.join(repoCwd, '.git'))) {
    // Clean up prior installs: remove legacy gitnexus entry from .mcp.json if present
    try {
      const mcpJsonPath = path.join(repoCwd, '.mcp.json');
      if (fs.existsSync(mcpJsonPath)) {
        const existing = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf-8'));
        if (existing.mcpServers?.gitnexus) {
          delete existing.mcpServers.gitnexus;
          fs.writeFileSync(mcpJsonPath, JSON.stringify(existing, null, 2));
          console.log('    [OK] Removed legacy gitnexus entry from .mcp.json');
        }
      }
    } catch (err) {
      console.warn('    [!] .mcp.json cleanup skipped:', err instanceof Error ? err.message : String(err));
    }
  } else {
    console.log('    Skipped: not in a git repository. Run apra-fleet install from your project root to set up KB.');
  }

  // T3.4 (F9b, D8): distribute the committed global bible (if this repo
  // carries one) to every project on the machine via the shared global KB
  // data dir. Independent of the .git check above -- the source file's own
  // presence is the only gate, and the step is fully non-fatal.
  copyGlobalBible(repoCwd);

  // Write code intelligence provider config (provider-agnostic; fleet serves code intelligence tools).
  // A provider the user already chose (including 'none') is kept, then one line says what runs.
  try {
    const ciConfigDir = path.join(os.homedir(), '.apra-fleet', 'data', 'code-intelligence');
    const ci = writeCodeIntelConfig(ciConfigDir);
    if (ci.invalid !== undefined) {
      console.warn(`    [!] ${codeIntelInvalidConfigWarning(ci.configPath, ci.invalid)}`);
    } else {
      console.log(`    [OK] Code intelligence provider config ${ci.kept ? 'kept' : 'written'}`);
      console.log(`    ${codeIntelInstallNotice(ci.provider, ci.configPath)}`);
    }
  } catch (err) {
    console.warn('    [!] Code intelligence config skipped:', err instanceof Error ? err.message : String(err));
  }

  // Code intelligence runs through npx: warn now (inside this step, no new
  // numbered step) when node/npx cannot be resolved from the installer PATH.
  const codeIntelPathWarn = codeIntelPathWarning();
  if (codeIntelPathWarn) console.warn(`    [!] ${codeIntelPathWarn}`);

  // Write code intelligence routing instruction to ~/.claude/CLAUDE.md
  // (never for a --member install: that file belongs to the member's user)
  if (!memberMode) try {
    const claudeMdPath = path.join(os.homedir(), '.claude', 'CLAUDE.md');
    const sentinel = '<!-- apra-fleet:code-intelligence -->';
    const block = `\n${sentinel}\nWhen code_graph, code_impact, code_query, or code_context tools are available,\nuse them for symbol lookups, call chain tracing, and impact analysis.\nNever use grep or file reads for structural questions when these tools are present.\n<!-- /apra-fleet:code-intelligence -->\n`;
    const existing = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath, 'utf-8') : '';
    if (!existing.includes(sentinel)) {
      fs.mkdirSync(path.dirname(claudeMdPath), { recursive: true });
      fs.appendFileSync(claudeMdPath, block);
      console.log('    [OK] Code intelligence routing instruction written to ~/.claude/CLAUDE.md');
    }
  } catch (err) {
    console.warn('    [!] ~/.claude/CLAUDE.md update skipped:', err instanceof Error ? err.message : String(err));
  }

  // OpenCode uses --dangerously-skip-permissions and per-agent permission: frontmatter;
  // a top-level "permissions" key is invalid in opencode.json
  for (const { llm, paths } of targets) {
    if (llm !== 'opencode' && !memberMode) {
      const extraPerms = (llm === 'claude' && installPm)
        ? ['Bash(*)']
        : [];
      mergePermissions(paths, extraPerms);
    }

    // Write install-config.json (merge provider entry)
    writeInstallConfig(llm, skillMode, workflowsMode);
  }

  // The fleet owns this install from here on: record the marker BEFORE the
  // auto-start registration, which can fail. A failed auto-start still exits
  // non-zero (E-MEMBER-AUTOSTART) but leaves the marker, so the next fleet_install
  // "auto" recognises its own half-finished install and retries.
  if (memberMode) writeMemberInstallMarker(serverVersion, memberPort);
  // A full install records its port (or clears the record) the same way, so
  // start / service launch / logon autostart bind what the MCP registration says.
  else recordFullInstallPort(serverVersion);

  // Every install holds a member access secret (owner-only, in its data dir):
  // its server accepts a ?member= session only with it, so another local
  // user's session cannot use this install. Created once, kept on reinstall
  // (sessions configured with it keep working). Best effort here -- the server
  // creates it at start too.
  try {
    const { getOrCreateMemberAccessSecret, memberAccessSecretPath } = await import('../services/member-access-secret.js');
    getOrCreateMemberAccessSecret(memberAccessSecretPath(getInstallDataDir()));
  } catch (err) {
    console.warn('    [!] member access secret not created:', err instanceof Error ? err.message : String(err));
  }
  // Windows: make the data dir and the secret owner-only NOW, and say so
  // loudly when icacls fails (the server only logs it). POSIX keeps its
  // chmod path (0600 file mode, 0700 dirs at server start).
  if (process.platform === 'win32') {
    try {
      const { ownerOnlyInstallWarnings } = await import('../utils/owner-only-fs.js');
      const { memberAccessSecretPath } = await import('../services/member-access-secret.js');
      const dataDir = getInstallDataDir();
      for (const line of ownerOnlyInstallWarnings([{ path: dataDir, kind: 'dir' }, { path: memberAccessSecretPath(dataDir), kind: 'file' }])) {
        console.warn(line);
      }
    } catch (err) {
      console.warn('    [!] owner-only permissions not checked:', err instanceof Error ? err.message : String(err));
    }
  }

  // --- PATH (no numbered step; never fails the install) ---
  // Before the service step, whose failure can end the install although the binary is in place.
  const pathStep = runUserPathStep({ flag: pathFlag, packaged: isSea(), member: memberMode, nonDefaultInstance: isNonDefaultInstance() });
  for (const note of pathStep.notes) console.warn(`  [PATH] ${note}`);
  const runLines = isSea() && (!memberMode || pathFlag) ? pathHint(pathStep, binaryPath) : [];
  // apra-fleet update runs install with no console: keep the news for the next
  // status/start/stop. Called after the service step, which can clear notices.
  const recordPathNotice = () => {
    const lines = [...pathStep.notes, ...(pathStep.added ? runLines : [])];
    if (lines.length > 0) appendServiceNotice(lines.join('\n'), undefined, new Date(), Boolean(process.stdout.isTTY));
  };

  // --- Step N: Register and start service (SEA + HTTP mode only) ---
  let serviceRegistered = false;
  let serviceHealthy: boolean | null = null;
  let serviceReused = false;
  let serviceRunKey = false;
  let serviceAwaitsLogin = false;
  let serviceDirectLaunch = false;
  if (serviceStep) {
    console.log(`  [${totalSteps}/${totalSteps}] Registering and starting service...`);
    // The server refuses to start when its configured port is taken (no
    // random-port fallback, GitHub #584) -- say so here rather than leaving a
    // service that exits on every launch with the reason only in the log.
    {
      const { checkRunningInstance, isPortInUse, portInUseMessage, readServerInfoPid } = await import('../services/singleton.js');
      const probe = await checkRunningInstance();
      const serverPort = resolveServerPort();
      if (probe.state === 'gone' && await isPortInUse(serverPort, DEFAULT_HOST)) {
        const { findPortHolder, describePortConflict } = await import('../services/port-holder.js');
        const conflict = describePortConflict(serverPort, portInUseMessage(serverPort, readServerInfoPid()), await findPortHolder(serverPort), memberMode ? 'member' : 'full');
        // Another user's process holds this install's port (a second member
        // install on this host): the server can never start here, so fail
        // now with who holds it and the remedy, not after a dead service.
        if (conflict.foreign) {
          console.error(`
Error: ${conflict.message}
`);
          // The registrations are already rewritten: keep the restart notice
          // pending (never shown inline on this exit) for the next verb.
          recordAccessRestartNotice(registrationChanged && !memberMode, false);
          recordPathNotice();
          process.exitCode = 1;
          return;
        }
        console.warn(`    Warning: ${conflict.message}`);
      }
    }
    const svcMgr = await getServiceManager();
    try {
      const registered = await svcMgr.register(binaryPath, ['--transport', 'http'], LOG_FILE_PATH);
      serviceReused = registered === 'reused';
      serviceRunKey = registered === 'run-key';
      if (serviceReused) console.log('    Could not recreate the service task -- existing task reused.');
      if (serviceRunKey) {
        console.log('    Could not create the scheduled task -- registered a per-user logon entry (HKCU Run) instead.');
        console.log('    This starts the server at logon but does NOT restart it if it stops; use apra-fleet start.');
      }
      try {
        await svcMgr.start();
        serviceRegistered = true;
        // Never report "running" on the strength of the start call alone (a
        // launcher that cannot run, a refused port, a crash): ask /health.
        serviceHealthy = await waitForServiceHealth();
        if (serviceHealthy === false) {
          console.warn(`    Service registered, but the server is not answering /health. Check ${LOG_FILE_PATH} and run apra-fleet status.`);
        }
      } catch (startErr) {
        // Never delete a reused task: it predates this install (e.g. elevated).
        // A member install that only awaits a login keeps its plist: launchd loads it then.
        const keepForLogin = memberMode && awaitsLogin(startErr) && !isNonDefaultInstance();
        if (!serviceReused && !keepForLogin) { try { await svcMgr.unregister(); } catch {} }
        throw startErr;
      }
    } catch (err) {
      serviceAwaitsLogin = memberMode && awaitsLogin(err);
      console.warn(`    Service registration skipped: ${(err as Error).message}`);
      // A member install exists to leave an auto-starting server behind; without
      // the auto-start it is not a success, so say so with a typed status.
      if (serviceAwaitsLogin) {
        console.warn(`    Warning: nobody is logged in at the screen of this Mac, so launchd could not load the auto-start now.
    It loads at the next login. Until then a fleet client starts the server when it needs one; to start it now: apra-fleet start`);
        // Over SSH (launchctl 125) the server would stay down until that login:
        // launch it directly, the way 'apra-fleet start' does, and verify /health.
        // A sandboxed instance keeps the warning-only behaviour.
        if (!isNonDefaultInstance()) {
          let launchErr = '';
          try {
            const { directSpawn } = await import('./start.js');
            directSpawn();
            serviceHealthy = await waitForServiceHealth();
            if (serviceHealthy === false) launchErr = 'the server did not answer /health after the direct launch';
          } catch (spawnErr) {
            launchErr = `the direct launch failed: ${(spawnErr as Error).message}`;
          }
          if (launchErr) {
            console.error(`
Error: E-MEMBER-AUTOSTART: launchctl failed with 125 (Domain does not support specified action:
no login session for this user, e.g. over SSH) and ${launchErr}. The server binary is
installed and the auto-start loads at the next login, but the server is NOT running now.
Check ${LOG_FILE_PATH}, then start it with:
    ${fleetCommand(['start'])}
`);
            recordPathNotice();
            process.exitCode = 1;
            return;
          }
          serviceDirectLaunch = true;
        }
      } else if (memberMode) {
        console.error(`
Error: E-MEMBER-AUTOSTART: the member install could not register the user-mode
auto-start (${(err as Error).message}). The server binary is installed but will
not start automatically.
`);
        process.exitCode = 1;
        return;
      }
      // --force stopped the server; reporting success would leave it down silently.
      if (force && !serviceAwaitsLogin && (runningScope?.relevant || guardStoppedService)) {
        // A reused legacy (e.g. elevated) task refused the start; 'apra-fleet start'
        // hits the same refusal, so give the upgrade guidance instead.
        let legacyHint: string | null = null;
        if (serviceReused) { try { legacyHint = svcMgr.legacyGuidance?.() ?? null; } catch { /* keep the generic hint */ } }
        // register() already printed the full guidance for a reused legacy task:
        // point at it instead of repeating it, so it appears once per install.
        const alreadyShown = legacyHint !== null && (svcMgr.legacyGuidanceShown?.() ?? false);
        const restartHint = alreadyShown ? 'The task could not be started; follow the steps printed above for the existing scheduled task, then re-run install --force.'
          : legacyHint ? legacyHint
          : guardStoppedService
          ? `Start it with:\n    ${serviceRestartCommand()}\nthen run 'apra-fleet status' for how to repair the service (apra-fleet never needs an elevated install).`
          : 'Start it with:\n    apra-fleet start';
        console.error(`
Error: install --force stopped the running apra-fleet server, but the service
could not be registered/started, so the server is NOT running.
${restartHint}
`);
        // After register() (which may clear a stale notice): the registrations
        // changed, so the restart notice must survive this exit. Not shown
        // inline here, so it stays pending for the next status/start/update.
        recordAccessRestartNotice(registrationChanged && !memberMode, false);
        recordPathNotice();
        process.exit(1);
      }
    }
  }

  // --- Supervisor auto-start (opt-in) ---
  let supervisorLine = '';
  if (supervisorAutostart.enabled) {
    const outcome = await installSupervisorAutostart(supervisorAutostart);
    for (const n of outcome.notes) console.log(n);
    for (const e of outcome.errors) console.error(e);
    if (!outcome.ok) process.exitCode = 1;
    supervisorLine = outcome.line;
  }
  // Registered supervisors had to be stopped for this install: start them again.
  if (!memberMode) {
    const again = await restartRegisteredSupervisors(supervisorAutostart.beadsDir);
    supervisorLine += again.lines.join('');
    for (const w of again.warnings) {
      console.warn(w);
      // apra-fleet update runs install detached with no console: persist it.
      appendServiceNotice(w, undefined, new Date(), Boolean(process.stderr.isTTY));
    }
  }

  // --- Done ---
  if (!memberMode) {
    clearMemberInstallMarker();
    if (memberMarker) {
      console.log(`\n  Converted this fleet member host to a full install (${CONVERT_MEMBER_HOST_FLAG}): removed the member-install marker ${memberMarker.path}.`);
    }
  }
  const beadsVersion = beadsResult.state === 'missing'
    ? `not available -- ${beadsResult.reason}. Fix: ${beadsResult.fix}`
    : beadsResult.state === 'version-mismatch'
      ? `MISMATCH -- found ${beadsResult.found} (${beadsResult.where}), expected ${beadsResult.expected}. Fix: ${beadsResult.fix}`
      : `${beadsResult.version}${beadsResult.location === 'bin-dir' ? ` (${beadsResult.binPath})` : ''}`;

  const clientNames = targets.map(({ llm, paths }) => llm === 'claude' ? 'Claude Code' : paths.name).join(', ');
  // A member install touched no user-scope settings or MCP registration, so it
  // names only what it did and the member's one next step (on the orchestrator).
  const instructions = memberMode
    ? MEMBER_INSTALL_NEXT_STEP
    : targets.map(({ llm, paths }) => llm === 'claude' ? 'Run /mcp in Claude Code to load the server.' : `Restart ${paths.name} to load the server.`).join('\n');
  const forceNote = force && !memberMode ? `\nRestart ${clientNames} to reload the MCP server.` : '';
  const accessNote = registrationChanged && !memberMode ? `
${ACCESS_RESTART_NOTE}` : '';
  // apra-fleet update runs install detached with stdio ignored, so the note above
  // never reaches that user: persist it for the next status/start/update.
  recordAccessRestartNotice(registrationChanged && !memberMode, Boolean(process.stdout.isTTY));
  recordPathNotice();
  // What was configured for each provider. One provider: the lines sit at the
  // top level; several: one indented block per provider.
  const providerLines = targets.map(({ paths }) => {
    const ind = multi ? '    ' : '  ';
    const lines = [
      ...(memberMode ? [] : [`${ind}Settings:    ${paths.settingsFile}`]),
      ...(installFleet ? [`${ind}Fleet Skill: ${paths.fleetSkillsDir}`] : []),
      ...(installPm ? [`${ind}PM Skill:    ${paths.skillsDir}`] : []),
      ...(installPm && paths.agentsDir !== undefined ? [`${ind}Agents:      ${paths.agentsDir}`] : []),
    ];
    if (!multi) return lines.map(l => `\n${l}`).join('');
    if (lines.length === 0) lines.push(`${ind}Recorded only (--member writes no settings, MCP entry, skills or agents)`);
    return `\n  ${paths.name}:${lines.map(l => `\n${l}`).join('')}`;
  }).join('');
  const serviceState = serviceHealthy === true ? 'registered and running' : serviceHealthy === false ? 'registered, but NOT answering /health (see the warning above)' : 'registered (health not checked)';
  const claudeKb = claudeModResult?.status === 'installed' ? claudeModResult.kb : undefined;
  const claudeModLine = claudeModResult
    ? `\n  Claude mod:  fleet-status ${claudeModResult.status === 'installed' ? `installed (${claudeModResult.dir}${claudeModResult.note ? `; ${claudeModResult.note}` : ''})` : `skipped: ${claudeModResult.reason}`}` +
      (claudeKb ? `\n  Claude KB:   fleet-kb ${claudeKb.status === 'installed' ? 'installed' : `skipped: ${claudeKb.reason}`}` : '')
    : '';
  const serviceLine = !serviceStep && guardStoppedService
    ? `\n  Service:     ${guardRestartedService ? 'restarted after --force stop' : 'NOT restarted (see the warning above; start it with ' + serviceRestartCommand() + ')'}`
    : serviceStep ? `\n  Service:     ${serviceRegistered ? `${serviceState}${serviceReused ? ' (existing task reused)' : ''}${serviceRunKey ? ' (logon autostart via HKCU Run, no automatic restart)' : ''}` : serviceAwaitsLogin && serviceDirectLaunch ? `running now (started directly${serviceHealthy === null ? ', health not checked' : ''}: launchd has no login session here); the auto-start loads at the next login`
      : serviceAwaitsLogin ? 'starts at the next login (see the warning above)' : 'registration skipped'}` : '';
  console.log(`
Apra Fleet ${serverVersion} installed successfully for ${targetNames}.
  Binary:      ${BIN_DIR}
  Hooks:       ${HOOKS_DIR}
  Scripts:     ${SCRIPTS_DIR}${providerLines}
  Beads:       ${beadsVersion}
  Dolt:        ${doltVersion}${claudeModLine}${serviceLine}${supervisorLine}

${instructions}${forceNote}${accessNote}${kbRulesNotes.map((n) => `\n\n${n}`).join('')}
`);
  if (kbRulesNotes.length > 0 && process.stdout.isTTY) clearKbRulesNotes(); // shown now

  if (beadsResult.state === 'version-mismatch') {
    // Last line on stderr, so a caller that keeps only the output tail (the
    // member fleet_install path) still names the mismatch. The install itself
    // is complete. A member install exits 0 so the member keeps its fleet
    // tools (the orchestrator reads the code above and reports the mismatch
    // and fix); a full install exits 1. The sprint-start and supervisor checks
    // still stop sprints on an off-pin bd, and 'apra-fleet status' warns.
    console.error(`[!] ${beadsMismatchLines(beadsResult, installHostName()).join(' ')}`);
    if (!memberMode) process.exitCode = 1;
  }

  if (targetLlms.includes('claude') && installPm) {
    console.log('  /pm                            (provider-agnostic skill, fleet-ready)');
    console.log('');
  }
  if (runLines.length > 0) console.log(runLines.join('\n'));
}
