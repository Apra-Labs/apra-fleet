import fs from 'node:fs';
import { registerCommand, shutdownCommand, parseSupervisorAutostartFlags, uninstallSupervisorAutostart, SUPERVISOR_AUTOSTART_FLAG, BEADS_DIR_FLAG } from './supervisor-autostart.js';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execSync, spawn } from 'node:child_process';
import * as readlinePromises from 'node:readline/promises';
import { serverVersion } from '../version.js';
import { windowsExecutable } from '../os/windows-executable.js';
import { planEnv, windowsCommand } from '../os/windows-command.js';
import type { LlmProvider } from '../types.js';
import { agentInstallRecordPath, isApraFleetRunning, loadAgentAssets } from './install.js';
import { installedAgentRelPath } from './agent-transform.js';
import { readSupervisorRegistry } from '../services/service-manager/supervisor-registry.js';
import { holdUninstallMarker } from '../services/stopped-marker.js';
import { getServiceManager } from '../services/service-manager/index.js';
import { clearKbRulesNotes } from '../services/knowledge/kb-rules-notice.js';
import {
  SUPERVISOR_WINDOWS_TASK_NAME,
  cleanupSupervisorService,
  stopOwnedSupervisors,
  runningInstalledSupervisors,
  type SupervisorCleanupResult,
  type SupervisorRegistration,
} from '../services/supervisor-service-cleanup.js';
import {
  BIN_DIR,
  HOOKS_DIR,
  SCRIPTS_DIR,
  FLEET_BASE,
  NODE_MODULES_DIR,
  SCHEMAS_DIR,
  WORKFLOWS_DIR,
  GATEWAY_DIR,
  GATEWAY_HOME_DIR,
  getProviderInstallConfig,
  readConfig,
  writeConfig,
  readInstallConfig,
  INSTALLABLE_LLM_PROVIDERS,
  PROVIDER_STANDARD_MODELS,
  ProviderInstallConfig
} from './config.js';
import { fleetCommand, getRunningApraFleetProcesses, type RunningApraFleetProcess } from './install-guard.js';
import { removeRecordedUserPath } from './user-path.js';
import { BUILTIN_WORKFLOW_NAMES } from './workflow-assets.js';
import { RETIRED_WORKFLOW, removeRetiredPrAgents, removeRetiredPrWorkflow } from './retired-pr-reviewer.js';
import { removeRetiredPmAssets, withoutRetiredPmPermissions } from './retired-pm-assets.js';
import { claudePluginsDir, isApraFleetStatusLine, uninstallClaudeMod } from './claude-mod.js';

/**
 * Remove the apra-fleet MCP registration via the Claude CLI. On win32 claude is
 * resolved to an absolute path over absolute PATH entries only and started with
 * argv, never as a command string through cmd.exe (which would search the
 * current folder first, so a planted claude.cmd there would run). Throws when
 * claude cannot be resolved or fails; the caller treats that as "nothing to remove".
 */
export function removeClaudeMcpServer(): void {
  const args = ['mcp', 'remove', 'apra-fleet', '--scope', 'user'];
  const plan = process.platform === 'win32' ? windowsCommand('claude') : null;
  if (!plan) {
    run('claude mcp remove apra-fleet --scope user', { stdio: 'ignore' });
    return;
  }
  execFileSync(plan.file, [...plan.args, ...args], {
    stdio: 'ignore', windowsHide: true, shell: plan.shell, env: planEnv(plan),
  });
}

function run(cmd: string, opts?: Record<string, unknown>): void {
  const shellOpt = process.platform === 'win32' ? { shell: windowsExecutable('cmd.exe') } : {};
  execSync(cmd, { stdio: 'inherit', windowsHide: true, ...shellOpt, ...opts });
}

export function cleanupSettings(paths: ProviderInstallConfig, dryRun: boolean): boolean {
  const providerKey = paths.name === 'Antigravity' ? 'agy' : (paths.name.toLowerCase() as LlmProvider);
  const settings = readConfig(paths);
  let changed = false;

  // 1. MCP Servers
  if (providerKey === 'agy') {
    const mcpConfigFile = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
    if (fs.existsSync(mcpConfigFile)) {
      try {
        const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigFile, 'utf-8'));
        if (mcpConfig.mcpServers?.['apra-fleet']) {
          console.log(`  - Removing MCP server 'apra-fleet' from mcp_config.json`);
          if (!dryRun) {
            delete mcpConfig.mcpServers['apra-fleet'];
            fs.writeFileSync(mcpConfigFile, JSON.stringify(mcpConfig, null, 2) + '\n');
          }
          changed = true;
        }
      } catch {}
    }
  } else {
    if (settings.mcpServers?.['apra-fleet']) {
      console.log(`  - Removing MCP server 'apra-fleet' from settings`);
      if (!dryRun) delete settings.mcpServers['apra-fleet'];
      changed = true;
    }
    if (settings.mcp_servers?.['apra-fleet']) {
      console.log(`  - Removing MCP server 'apra-fleet' from settings (Codex format)`);
      if (!dryRun) delete settings.mcp_servers['apra-fleet'];
      changed = true;
    }
  }

  // 2. Permissions
  if (settings.permissions?.allow) {
    const originalCount = settings.permissions.allow.length;
    const skillsDirPosix = paths.skillsDir.replace(/\\/g, '/');
    const fleetSkillsDirPosix = paths.fleetSkillsDir.replace(/\\/g, '/');
    
    const filtered = withoutRetiredPmPermissions(settings.permissions.allow as string[]).filter(p => {
      // Remove specific MCP permission
      if (p === 'mcp__apra-fleet__*') return false;
      // Remove skills directory permissions
      if (p === `Read(${skillsDirPosix}/**)`) return false;
      if (p === `Read(${fleetSkillsDirPosix}/**)`) return false;
      // Remove generic Agent(*) ONLY if it was likely added by us (it's safe to keep if unsure)
      // but the plan says "filter out fleet-specific entries". 
      // Agent(*) is not fleet-specific, so we leave it to be safe.
      return true;
    });
    
    if (filtered.length !== originalCount) {
      console.log(`  - Removing ${originalCount - filtered.length} fleet permissions`);
      if (!dryRun) settings.permissions.allow = filtered;
      changed = true;
    }
  }

  // 3. Hooks
  if (providerKey === 'agy') {
    const hooksFile = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
    if (fs.existsSync(hooksFile)) {
      try {
        const hooksConfig = JSON.parse(fs.readFileSync(hooksFile, 'utf-8'));
        const hooksObj = hooksConfig.hooks || {};
        let hooksChanged = false;
        
        const hookEventNames = [
          'PostToolUse', 'PreToolUse', 'UserPromptSubmit', 'Stop', 'PreCompact',
          'AfterTool', 'BeforeTool', 'BeforeAgent', 'SessionEnd', 'PreCompress'
        ];
        for (const eventName of hookEventNames) {
          if (hooksObj[eventName]) {
            const originalCount = hooksObj[eventName].length;
            const filtered = (hooksObj[eventName] as any[]).filter(h =>
              !h.matcher?.includes('apra-fleet')
            );
            if (filtered.length !== originalCount) {
              console.log(`  - Removing ${originalCount - filtered.length} fleet hooks (${eventName}) from hooks.json`);
              if (!dryRun) hooksObj[eventName] = filtered;
              hooksChanged = true;
              changed = true;
            }
          }
        }
        // The fleet-kb SessionStart hook is its own top-level hook name.
        if (hooksConfig['apra-fleet-kb'] !== undefined) {
          console.log('  - Removing the fleet-kb SessionStart hook (apra-fleet-kb) from hooks.json');
          if (!dryRun) delete hooksConfig['apra-fleet-kb'];
          hooksChanged = true;
          changed = true;
        }
        if (hooksChanged && !dryRun) {
          if (hooksConfig.hooks !== undefined || Object.keys(hooksObj).length > 0) hooksConfig.hooks = hooksObj;
          fs.writeFileSync(hooksFile, JSON.stringify(hooksConfig, null, 2) + '\n');
        }
      } catch {}
    }
  } else {
    // "AfterTool" is kept alongside Claude's "PostToolUse" so uninstall still
    // cleans up hook entries left behind by a now-removed provider that used
    // that event name.
    const hookEventNames = ['PostToolUse', 'AfterTool'];
    for (const eventName of hookEventNames) {
      if (settings.hooks?.[eventName]) {
        const originalCount = settings.hooks[eventName].length;
        const filtered = (settings.hooks[eventName] as any[]).filter(h =>
          !h.matcher?.includes('apra-fleet')
        );
        if (filtered.length !== originalCount) {
          console.log(`  - Removing ${originalCount - filtered.length} fleet hooks (${eventName})`);
          if (!dryRun) settings.hooks[eventName] = filtered;
          changed = true;
        }
      }
    }
  }

  // 4. StatusLine
  if (isApraFleetStatusLine(settings.statusLine)) {
    console.log(`  - Removing statusLine configuration`);
    if (!dryRun) delete settings.statusLine;
    changed = true;
  }

  // 5. Default Model
  const standardModel = PROVIDER_STANDARD_MODELS[providerKey];
  if (settings.defaultModel === standardModel) {
    console.log(`  - Removing defaultModel '${standardModel}' (matches fleet standard)`);
    if (!dryRun) delete settings.defaultModel;
    changed = true;
  }

  if (changed && !dryRun) {
    writeConfig(paths, settings);
  }
  return changed;
}

// Workflow subsystem cleanup (Phase 3 - Task 8): removes the shared
// ~/.apra-fleet/{node_modules,schemas} runtime and ONLY the built-in
// workflow subdirectories recorded in workflows/.installed.json's `builtin`
// array. workflows/ root is only removed if empty of user-authored content
// afterward; otherwise a "kept user workflows: <names>" message is printed.
// dry-run prints the identical plan without mutating the filesystem -- every
// mutation below is gated by `!dryRun` while the console output that
// describes the plan runs unconditionally, mirroring cleanupSettings() above.
interface WorkflowsCleanupResult {
  anythingRemoved: boolean;
  /** User-authored workflows/<name>/ dirs left in place (workflows/ root kept). */
  keptUserWorkflows: string[];
}

export function cleanupWorkflows(dryRun: boolean): WorkflowsCleanupResult {
  let anythingRemoved = false;
  let keptUserWorkflows: string[] = [];

  if (!fs.existsSync(WORKFLOWS_DIR) && !fs.existsSync(NODE_MODULES_DIR) && !fs.existsSync(SCHEMAS_DIR) && !fs.existsSync(GATEWAY_DIR)) {
    return { anythingRemoved: false, keptUserWorkflows };
  }

  console.log('Cleaning up workflow subsystem...');

  if (fs.existsSync(NODE_MODULES_DIR)) {
    console.log(`  - Removing workflow runtime: ${NODE_MODULES_DIR}`);
    if (!dryRun) fs.rmSync(NODE_MODULES_DIR, { recursive: true, force: true });
    anythingRemoved = true;
  }

  if (fs.existsSync(SCHEMAS_DIR)) {
    console.log(`  - Removing workflow schemas: ${SCHEMAS_DIR}`);
    if (!dryRun) fs.rmSync(SCHEMAS_DIR, { recursive: true, force: true });
    anythingRemoved = true;
  }

  // The installed fleet-gateway package (it runs on the runtime removed above). The operator's
  // files in GATEWAY_HOME_DIR (config, Entra ids, signing keys) are kept -- see printKeptSection.
  if (fs.existsSync(GATEWAY_DIR)) {
    console.log(`  - Removing fleet-gateway: ${GATEWAY_DIR}`);
    if (!dryRun) fs.rmSync(GATEWAY_DIR, { recursive: true, force: true });
    anythingRemoved = true;
  }

  if (fs.existsSync(WORKFLOWS_DIR)) {
    // Determine the built-in list from .installed.json (written by install.ts's
    // workflow-install step); fall back to the static built-in name list if the
    // manifest is missing so uninstall still cleans up a partially-installed tree.
    let builtinNames: string[] = BUILTIN_WORKFLOW_NAMES;
    const installedJsonPath = path.join(WORKFLOWS_DIR, '.installed.json');
    if (fs.existsSync(installedJsonPath)) {
      try {
        const installed = JSON.parse(fs.readFileSync(installedJsonPath, 'utf-8'));
        if (Array.isArray(installed.builtin)) builtinNames = installed.builtin;
      } catch { /* fall back to the static list */ }
    }

    // The old name can hold the user's own files, so it is never removed as a whole.
    builtinNames = builtinNames.filter(name => name !== RETIRED_WORKFLOW);
    const retired = removeRetiredPrWorkflow(WORKFLOWS_DIR, dryRun);
    for (const file of retired) {
      console.log(`  - Removing retired workflow file: ${file}`);
      anythingRemoved = true;
    }

    const entries = (fs.readdirSync(WORKFLOWS_DIR, { withFileTypes: true }) || []) as fs.Dirent[];
    // In a dry run the old folder is still there, although nothing of the user's is in it.
    const oldFolderGoes = retired.length > 0 && dryRun && fs.readdirSync(path.join(WORKFLOWS_DIR, RETIRED_WORKFLOW)).length === retired.length;
    const dirNames = entries.filter(e => e.isDirectory() && !(oldFolderGoes && e.name === RETIRED_WORKFLOW)).map(e => e.name);
    keptUserWorkflows = dirNames.filter(name => !builtinNames.includes(name));

    for (const name of dirNames) {
      if (!builtinNames.includes(name)) continue;
      const dir = path.join(WORKFLOWS_DIR, name);
      console.log(`  - Removing built-in workflow: ${dir}`);
      if (!dryRun) fs.rmSync(dir, { recursive: true, force: true });
      anythingRemoved = true;
    }

    if (keptUserWorkflows.length === 0) {
      console.log(`  - Removing workflows directory: ${WORKFLOWS_DIR}`);
      if (!dryRun) fs.rmSync(WORKFLOWS_DIR, { recursive: true, force: true });
      anythingRemoved = true;
    } else {
      console.log(`  - kept user workflows: ${keptUserWorkflows.join(', ')}`);
    }
  }

  return { anythingRemoved, keptUserWorkflows };
}

/**
 * Full-uninstall "Kept (intentionally)" section: every top-level entry under
 * FLEET_BASE that is still present (real run) or that the plan would leave
 * (dry-run), plus any fleet-supervisor registration left in place because it
 * is not ours -- so nothing is left behind silently.
 *
 * Real run: lists what actually exists AFTER cleanup (a failed delete still
 * shows up). Dry-run: subtracts the entries the plan removes.
 */
function printKeptSection(
  dryRun: boolean,
  keptUserWorkflows: string[],
  keptSupervisorRegs: SupervisorRegistration[],
  claudeModPlanned: boolean,
  reportedElsewhere: string[] = [],
): void {
  // Names reported once already (bin/ when its deferred removal is pending or
  // failed) are never repeated under Kept.
  const plannedRemovals = new Set<string>(reportedElsewhere);
  if (dryRun) {
    for (const p of [BIN_DIR, HOOKS_DIR, SCRIPTS_DIR, NODE_MODULES_DIR, SCHEMAS_DIR, GATEWAY_DIR]) plannedRemovals.add(path.basename(p));
    if (claudeModPlanned) plannedRemovals.add(path.basename(claudePluginsDir()));
    if (keptUserWorkflows.length === 0) plannedRemovals.add(path.basename(WORKFLOWS_DIR));
  }

  let topLevel: string[] = [];
  try {
    topLevel = ((fs.readdirSync(FLEET_BASE) || []) as unknown[]).map(e => String(e));
  } catch { /* FLEET_BASE absent: nothing else to list */ }
  const names = ['data', 'fleet.key', ...topLevel.filter(n => n !== 'data' && n !== 'fleet.key')];

  const lines: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (plannedRemovals.has(name)) continue;
    const abs = path.join(FLEET_BASE, name);
    if (!fs.existsSync(abs)) continue;
    let reason: string;
    if (name === 'data') {
      reason = 'registry, logs and credentials (kept so a reinstall keeps your fleet)';
    } else if (name === 'fleet.key') {
      reason = 'JWT signing key -- lives OUTSIDE data/, so back it up separately from data/';
    } else if (name === path.basename(GATEWAY_HOME_DIR)) {
      reason = 'fleet-gateway settings and signing keys (kept; delete by hand after tearing the deployment down)';
    } else if (name === path.basename(WORKFLOWS_DIR) && keptUserWorkflows.length > 0) {
      reason = `user-authored workflows: ${keptUserWorkflows.join(', ')}`;
    } else {
      reason = 'left in place (uninstall does not remove it)';
    }
    lines.push(`  - ${abs}: ${reason}`);
  }
  for (const reg of keptSupervisorRegs) {
    lines.push(`  - fleet-supervisor service registration ${reg.name} (target: ${reg.target ?? 'unknown'}): not installed by apra-fleet, left in place`);
  }

  if (lines.length === 0) return;
  console.log('\nKept (intentionally):');
  for (const line of lines) console.log(line);
}

/**
 * Test seams for runUninstall: the remover, the deferred-delete spawn and the
 * retry pause are injectable so the locked-exe path can be driven on any OS.
 */
export interface UninstallDeps {
  /** Remove one path (recursive, forced). Default: fs.rmSync. */
  remove?: (p: string) => void;
  /**
   * Start the deferred removal of the moved-aside exe, then of the (empty)
   * bin dir, once target.pid exits, and confirm it began (marker file written
   * at target.markerPath). Returns started:false (with detail) when it did not
   * start; may also throw. Default: launchDeferredDelete.
   */
  startDeferredDelete?: (target: DeferredDeleteTarget) => DeferredDeleteResult;
  /** Pause between removal retries. Default: a short synchronous wait. */
  sleep?: (ms: number) => void;
  /** Host platform. Default: process.platform. */
  platform?: NodeJS.Platform;
  /**
   * Whether another process holds `p` open so it cannot be deleted: returns the
   * error that says so (EBUSY/EPERM/EACCES), or null when it is free or absent.
   * Never modifies the file. Default: an exclusive read-write open, closed at once.
   */
  probeLocked?: (p: string) => NodeJS.ErrnoException | null;
  /** Other running apra-fleet processes with their exe paths. Default: getRunningApraFleetProcesses. */
  runningProcesses?: () => RunningApraFleetProcess[];
}

const REMOVE_ATTEMPTS = 3;
const REMOVE_RETRY_MS = 150;
/** Pause between exe-lock probes: a just-stopped server needs a moment to exit. */
const LOCK_RETRY_MS = 500;

function defaultRemove(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
}

function defaultSleep(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ }
}

const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/**
 * Windows maps a running executable's image, so opening it for write fails
 * with a sharing violation (EBUSY) while any process runs it -- the same
 * condition that makes its deletion fail. The open neither truncates nor
 * changes the file.
 */
function defaultProbeLocked(p: string): NodeJS.ErrnoException | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(p, 'r+');
    return null;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return err && LOCK_CODES.has(err.code ?? '') ? err : null;
  } finally {
    if (typeof fd === 'number') { try { fs.closeSync(fd); } catch { /* best effort */ } }
  }
}

/** The installed Windows executable apra-fleet deletes on a full uninstall. */
export function installedWindowsExe(): string {
  return path.join(BIN_DIR, 'apra-fleet.exe');
}

interface RemovalFailure {
  path: string;
  error: unknown;
}

/**
 * Same Windows path (case-insensitive, separators normalised): execPath's case
 * can differ from a readdir join, and either side can be an 8.3 short name
 * (C:\PROGRA~1\...) of the other. An existing path is first resolved with
 * fs.realpathSync.native (GetFinalPathNameByHandle, which expands short
 * names); a path that cannot be resolved is compared as given.
 */
export function sameWin32Path(a: string, b: string): boolean {
  const canonical = (p: string): string => {
    let r = p;
    try { const real = fs.realpathSync.native(p); if (typeof real === 'string' && real) r = real; } catch { /* missing / unresolvable: lexical */ }
    return path.win32.normalize(r).toLowerCase();
  };
  return canonical(a) === canonical(b);
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

export interface DeferredDeleteResult {
  started: boolean;
  detail?: string;
  /**
   * Set when the process started, but not through WMI: why WMI was not used.
   * The fallback is a detached child, which a session that kills its
   * processes on exit (some SSH servers) may end before it deletes.
   */
  fallbackReason?: string;
}

const DEFERRED_START_WAIT_MS = 10000;
const DEFERRED_START_POLL_MS = 100;

/**
 * What the deferred delete may remove. `exePath` is the running exe AFTER it
 * was renamed to a unique name inside `binDir`, so a reinstall that writes a
 * fresh apra-fleet.exe into the same bin/ never shares its path (a same-version
 * reinstall copies the exe with copyFileSync, which keeps size AND last-write
 * time, so size+time alone could not tell the two apart). `size` and
 * `lastWriteFileTime` (Windows FILETIME, 100ns since 1601 UTC) are the moved
 * file's identity, captured before the launch.
 */
export interface DeferredDeleteTarget {
  pid: number;
  binDir: string;
  exePath: string;
  size: bigint;
  lastWriteFileTime: bigint;
  markerPath: string;
}

/** Unix-epoch nanoseconds -> Windows FILETIME (what PowerShell's ToFileTimeUtc() returns). */
export function unixNsToFileTime(ns: bigint): bigint {
  return ns / 100n + 116444736000000000n;
}

/**
 * PowerShell that first writes the start marker (proof it really runs), then
 * waits for this PID to exit. It deletes ONLY target.exePath, and only while
 * its size and last-write time still match; then it removes bin/
 * NON-recursively and only while bin/ is empty. A reinstall chained right
 * after the uninstaller (`uninstall && install --force`) therefore survives:
 * none of its files is deleted and a non-empty bin/ is left alone. Finally the
 * marker is removed (a launcher that saw it has already consumed it).
 */
export function deferredDeleteScript(t: DeferredDeleteTarget): string {
  const q = (v: string): string => v.replace(/'/g, "''");
  return [
    `Set-Content -LiteralPath '${q(t.markerPath)}' -Value 'started'`,
    `try { Wait-Process -Id ${t.pid} -ErrorAction SilentlyContinue } catch {}`,
    `$exe = '${q(t.exePath)}'`,
    `$bin = '${q(t.binDir)}'`,
    `for ($i = 0; $i -lt 30; $i++) {`,
    `  $f = Get-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue`,
    `  if (-not $f) { break }`,
    `  if ($f.Length -ne ${t.size} -or $f.LastWriteTimeUtc.ToFileTimeUtc() -ne ${t.lastWriteFileTime}) { break }`,
    `  try { Remove-Item -LiteralPath $exe -Force -ErrorAction Stop; break } catch { Start-Sleep -Seconds 1 }`,
    `}`,
    `for ($i = 0; $i -lt 10; $i++) {`,
    `  if (-not (Test-Path -LiteralPath $bin)) { break }`,
    `  if (@(Get-ChildItem -LiteralPath $bin -Force -ErrorAction SilentlyContinue).Count -gt 0) { break }`,
    `  try { [System.IO.Directory]::Delete($bin, $false); break } catch { Start-Sleep -Seconds 1 }`,
    `}`,
    `Remove-Item -LiteralPath '${q(t.markerPath)}' -Force -ErrorAction SilentlyContinue`,
  ].join('\n');
}

function encodePs(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function deferredDeleteArgs(target: DeferredDeleteTarget): string[] {
  return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePs(deferredDeleteScript(target))];
}

/**
 * The PowerShell launcher launchDeferredDelete runs first: it creates the
 * deferred delete process through WMI. Any failure (WMI access denied -- the
 * case for a non-admin key-auth SSH user -- or a non-zero ReturnValue) prints
 * one plain line on stderr and exits 1.
 */
export function deferredDeleteLauncherScript(target: DeferredDeleteTarget): string {
  const ps = windowsExecutable('powershell.exe');
  const q = (v: string): string => v.replace(/'/g, "''");
  const commandLine = `"${ps}" ${deferredDeleteArgs(target).join(' ')}`;
  return [
    `try { $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${q(commandLine)}' } -ErrorAction Stop }`,
    `catch { [Console]::Error.WriteLine("Win32_Process.Create: $($_.Exception.Message)"); exit 1 }`,
    `if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine("Win32_Process.Create failed with code $($r.ReturnValue)"); exit 1 }`,
  ].join('\n');
}

/** A short, single-line reason from a failed launcher (its stderr, never the encoded command line). */
function launcherFailure(e: unknown): string {
  const err = e as { stderr?: Buffer | string; status?: number | null; message?: string } | undefined;
  const stderr = String(err?.stderr ?? '').replace(/\s+/g, ' ').trim();
  if (stderr) return stderr.slice(0, 300);
  if (err && typeof err.status === 'number') return `the WMI launcher exited ${err.status}`;
  return String(err?.message ?? e).split('\n')[0].slice(0, 300);
}

function waitForMarker(markerPath: string): boolean {
  for (let waited = 0; waited <= DEFERRED_START_WAIT_MS; waited += DEFERRED_START_POLL_MS) {
    if (fs.existsSync(markerPath)) {
      try { fs.unlinkSync(markerPath); } catch { /* best effort */ }
      return true;
    }
    defaultSleep(DEFERRED_START_POLL_MS);
  }
  return false;
}

export interface DeferredLaunchers {
  /** Start the deferred delete through WMI; throws on failure. */
  wmi: (target: DeferredDeleteTarget) => void;
  /** Start it as a detached child; throws on failure. */
  detached: (target: DeferredDeleteTarget) => void;
}

export const defaultDeferredLaunchers: DeferredLaunchers = {
  wmi: (target) => {
    execFileSync(windowsExecutable('powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePs(deferredDeleteLauncherScript(target))],
      { stdio: 'pipe', windowsHide: true, timeout: 30000 });
  },
  detached: (target) => {
    // Through `cmd /c start`: a powershell.exe spawned directly with
    // detached:true (DETACHED_PROCESS, no console) exits 0 without running
    // its -EncodedCommand; `start` gives it its own (minimized) console. The
    // arguments are plain (paths without spaces, base64), so verbatim is safe.
    const ps = windowsExecutable('powershell.exe');
    const line = `/d /s /c "start "" /min "${ps}" ${deferredDeleteArgs(target).join(' ')}"`;
    const child = spawn(windowsExecutable('cmd.exe'), [line], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
    child.unref();
  },
};

/**
 * Start the deferred delete and wait a bounded time for its start marker.
 * Windows only. Removes the marker once seen.
 *
 * First through WMI (Win32_Process.Create), which -- like execute_command's
 * long_running tasks -- creates the process outside the caller's job object,
 * so it survives the caller's session ending. WMI is Access denied for a
 * non-admin user reached over key-auth SSH, so when WMI fails (or its process
 * never confirms) a detached child is started instead and the WMI reason is
 * returned as fallbackReason. That child outlives this process; a session that
 * kills its processes on exit may end it early, which leaves only the
 * moved-aside exe behind (a reinstall clears it).
 */
export function launchDeferredDelete(target: DeferredDeleteTarget, launchers: DeferredLaunchers = defaultDeferredLaunchers): DeferredDeleteResult {
  let wmiReason: string;
  try {
    launchers.wmi(target);
    if (waitForMarker(target.markerPath)) return { started: true };
    wmiReason = `the WMI-started process did not confirm it started within ${DEFERRED_START_WAIT_MS / 1000}s`;
  } catch (e) {
    wmiReason = launcherFailure(e);
  }
  try {
    launchers.detached(target);
  } catch (e) {
    return { started: false, detail: `WMI: ${wmiReason}; detached start: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (waitForMarker(target.markerPath)) return { started: true, fallbackReason: wmiReason };
  return { started: false, detail: `WMI: ${wmiReason}; the detached process did not confirm it started within ${DEFERRED_START_WAIT_MS / 1000}s` };
}

/**
 * Wait for the confirmation answer. readline/promises question() never
 * settles on end-of-input, so it is raced against the interface's close event;
 * returns null when the input closed before an answer.
 */
async function askConfirmation(prompt: string): Promise<string | null> {
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const closed = new Promise<null>(resolve => {
      if (typeof (rl as any).once === 'function') (rl as any).once('close', () => resolve(null));
    });
    return await Promise.race([rl.question(prompt), closed]);
  } finally {
    rl.close();
  }
}

/**
 * Removes the agent files install.ts writes (loadAgentAssets() relPaths) from
 * a provider's agents folder, then any subfolder of it they leave empty. Files
 * it does not ship -- the user's own agents -- and the folder itself are kept.
 * Returns how many shipped files were present.
 */
export function removeShippedAgentFiles(agentsDir: string, llm: LlmProvider, dryRun: boolean): number {
  const subdirs = new Set<string>();
  let present = removeRetiredPrAgents(agentsDir, dryRun).length;
  for (const { relPath } of loadAgentAssets()) {
    const file = path.join(agentsDir, installedAgentRelPath(llm, relPath));
    if (!fs.existsSync(file)) continue;
    present++;
    if (!dryRun) fs.rmSync(file, { force: true });
    for (let dir = path.dirname(file); dir.startsWith(agentsDir + path.sep); dir = path.dirname(dir)) {
      subdirs.add(dir);
    }
  }
  if (!dryRun) {
    // Deepest first, so a parent is checked after its children are gone.
    for (const dir of [...subdirs].sort((a, b) => b.length - a.length)) {
      try {
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch {
        // Missing or not empty: keep it.
      }
    }
  }
  return present;
}

export async function runUninstall(args: string[], deps: UninstallDeps = {}): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`apra-fleet uninstall

Uninstall apra-fleet binary, hooks, MCP registration, and skills.

Usage:
  apra-fleet uninstall                   Full uninstall (all recorded providers)
  apra-fleet uninstall --llm <provider>  Uninstall for specific provider only
  apra-fleet uninstall --skill <mode>    Uninstall specific skills (fleet|pm|workflows|all)
  apra-fleet uninstall --dry-run         Log actions without modifying files
  apra-fleet uninstall --force           Stop running server automatically before uninstall
  apra-fleet uninstall --yes             Skip confirmation prompt
  apra-fleet uninstall --help            Show this help

Options:
  --llm <provider>   Specific provider to clean up: claude, codex, copilot, agy, opencode.
  --skill <mode>     Skills to remove: fleet, pm, workflows, or all (default). "workflows" removes
                      the ~/.apra-fleet/{node_modules,schemas} runtime and built-in workflow dirs,
                      leaving any user-authored workflows/<name>/ directories in place.
  --dry-run          Preview the uninstall process without modifying anything.
  --force            Automatically stop the running server before uninstalling.
  --yes              Bypass confirmation prompt.
  --supervisor-autostart --beads-dir <dir>
                     Remove only the supervisor auto-start registration of that project (the running
                     supervisor keeps running; stop it with POST /api/shutdown). Nothing else is
                     uninstalled. A full uninstall stops and removes every registered supervisor.`);
    process.exit(0);
    return;
  }

  const dryRun = args.includes('--dry-run');
  const force = args.includes('--force');
  const skipConfirm = args.includes('--yes');

  // Parse --llm: one provider, or none for all recorded providers.
  const llmValues = args.flatMap((a, i) =>
    a.startsWith('--llm=') ? [a.slice('--llm='.length)] : a === '--llm' ? [args[i + 1] ?? ''] : []);
  if (llmValues.length > 1 || llmValues.some(v => v.includes(','))) {
    console.error('Error: uninstall takes one --llm provider. Run it once per provider, or omit --llm to uninstall all recorded providers.');
    process.exitCode = 1;
    return;
  }
  const [llm] = llmValues;
  if (llm !== undefined && !INSTALLABLE_LLM_PROVIDERS.includes(llm as LlmProvider)) {
    console.error(`Error: --llm requires one of: ${INSTALLABLE_LLM_PROVIDERS.join(', ')}.`);
    process.exitCode = 1;
    return;
  }
  const targetLlm = (llm as LlmProvider | undefined) ?? 'all';

  // Parse --skill
  type SkillMode = 'fleet' | 'pm' | 'workflows' | 'all';
  const skillModes = ['fleet', 'pm', 'workflows', 'all'];
  const skillValues = args.flatMap((a, i) =>
    a.startsWith('--skill=') ? [a.slice('--skill='.length)] : a === '--skill' ? [args[i + 1] ?? ''] : []);
  const [skill = 'all'] = skillValues;
  if (skillValues.length > 1 || !skillModes.includes(skill)) {
    console.error(`Error: --skill requires one of: ${skillModes.join(', ')}.`);
    process.exitCode = 1;
    return;
  }
  const skillMode = skill as SkillMode;

  // Reject unknown flags before any prompting
  const knownFlagPrefixes = ['--llm=', '--skill=', `${BEADS_DIR_FLAG}=`];
  const knownFlagExact = new Set(['--llm', '--skill', '--dry-run', '--force', '--yes', '--help', '-h', SUPERVISOR_AUTOSTART_FLAG, BEADS_DIR_FLAG]);
  for (const a of args) {
    if (knownFlagExact.has(a)) continue;
    if (knownFlagPrefixes.some(p => a.startsWith(p))) continue;
    if (!a.startsWith('-')) continue; // positional value (e.g. provider name after --llm)
    console.error(`Error: Unknown option "${a}". For usage, run: ${fleetCommand(['uninstall', '--help'])}`);
    process.exit(1);
  }

  // De-register one project's supervisor auto-start only: nothing else is touched.
  const autostartParsed = parseSupervisorAutostartFlags(args, 'uninstall', false);
  if ('error' in autostartParsed) {
    console.error(`Error: ${autostartParsed.error}`);
    process.exitCode = 1;
    return;
  }
  if (autostartParsed.flags.enabled) {
    if (llm !== undefined || skillValues.length > 0 || force) {
      console.error(`Error: ${SUPERVISOR_AUTOSTART_FLAG} removes one supervisor registration only; it cannot be combined with --llm, --skill or --force. Nothing was done.`);
      process.exitCode = 1;
      return;
    }
    const outcome = await uninstallSupervisorAutostart(autostartParsed.flags, { dryRun });
    for (const l of outcome.out) console.log(l);
    for (const l of outcome.err) console.error(l);
    process.exitCode = outcome.exitCode;
    return;
  }

  console.log(`\nUninstalling Apra Fleet ${serverVersion}...${dryRun ? ' (DRY RUN)' : ''}\n`);

  const svcMgr = await getServiceManager();
  const isFullUninstall = targetLlm === 'all' && skillMode === 'all';

  // (1) Refuse while the server runs, unless --force.
  const serverRunning = isApraFleetRunning();
  if (serverRunning && !force) {
    console.error(`Error: apra-fleet server is currently running.\n\n  Run with --force to stop it automatically:\n    ${fleetCommand(['uninstall', '--force'])}\n`);
    process.exit(1);
    return;
  }

  const installConfig = readInstallConfig();
  const recordedProviders = Object.keys(installConfig.providers) as LlmProvider[];
  const isFallback = recordedProviders.length === 0;
  const providersToClean = targetLlm === 'all' 
    ? (recordedProviders.length > 0 ? recordedProviders : (['claude', 'codex', 'copilot', 'agy'] as LlmProvider[]))
    : [targetLlm];

  if (isFallback && targetLlm === 'all') {
    console.log('No recorded installations found. Scanning all known provider paths...');
  }

  // (2) Confirm before any side effect (stop/unregister/removals).
  if (!skipConfirm && !dryRun) {
    const answer = await askConfirmation(`Are you sure you want to uninstall Apra Fleet? (y/N): `);
    if (answer === null) {
      console.error('Aborted: no confirmation received (input closed). Re-run with --yes to uninstall non-interactively.');
      process.exit(1);
      return;
    }
    if (answer.toLowerCase() !== 'y') {
      console.log('Aborted.');
      process.exit(0);
      return;
    }
  }

  // (3) Full uninstall: the mark comes first, so that no supervisor or sprint
  // starts the server again while it is being removed; the next install clears
  // it. Then the registered supervisors, which use the server, then the server.
  // An end before the first removal takes it back.
  const installed = serverRunning || recordedProviders.length > 0 || fs.existsSync(BIN_DIR) || fs.existsSync(WORKFLOWS_DIR);
  const mark = isFullUninstall && !dryRun && installed ? holdUninstallMarker(fleetCommand(['status'])) : null;
  const stoppedSupervisors = isFullUninstall && !dryRun ? await stopOwnedSupervisors() : [];
  // A refusal below leaves everything installed: take the mark back and say what was stopped.
  const undoStop = (): void => {
    mark?.release();
    if (serverRunning) console.error(`  The apra-fleet server was stopped above; bring it back with: ${fleetCommand(['start'])}`);
    for (const s of stoppedSupervisors) console.error(`  The supervisor for ${s.beadsDir} was stopped above; start it again with: ${registerCommand(s.beadsDir)}`);
  };

  // --force server stop.
  if (serverRunning) {
    if (dryRun) {
      console.log('  Note: apra-fleet server is currently running (would be stopped by --force).');
    } else {
      let left = false;
      try { left = (await svcMgr.stop()) === false; } catch {}
      if (!left) console.log('  Stopped running server.');
    }
  }

  // (3b) Windows full uninstall: decide BEFORE the first removal whether the
  // installed exe can be deleted. Another process running it (a server not
  // stopped above, or a fleet-sprint supervisor) would otherwise leave the
  // host half-uninstalled: service, workflows, skills and settings gone, the
  // exe still there. Probed after the --force stop, which releases the
  // server's handle, and retried briefly while that process exits. When the
  // exe is the one this process runs from, the open probe cannot tell our own
  // handle from another's, so any OTHER process running the same exe is
  // looked up by path instead; the deferred delete below handles our own.
  const platform = deps.platform ?? process.platform;
  if (!dryRun && isFullUninstall && platform === 'win32') {
    const exe = installedWindowsExe();
    if (fs.existsSync(exe) && sameWin32Path(exe, process.execPath)) {
      const running = deps.runningProcesses ?? getRunningApraFleetProcesses;
      const sleep = deps.sleep ?? defaultSleep;
      let others: number[] = [];
      for (let i = 0; i < REMOVE_ATTEMPTS; i++) {
        others = running()
          .filter(p => p.pid !== process.pid && p.pid !== process.ppid && p.exePath !== null && sameWin32Path(p.exePath, exe))
          .map(p => p.pid);
        if (others.length === 0) break;
        if (i < REMOVE_ATTEMPTS - 1) sleep(LOCK_RETRY_MS);
      }
      if (others.length > 0) {
        console.error(`\nError E-UNINSTALL-EXE-IN-USE: ${exe} is also run by another process (pid ${others.join(', pid ')}), so it cannot be removed.`);
        console.error('  Nothing was uninstalled: no service, workflow, skill, hook or setting was touched.');
        undoStop();
        console.error('  The likely holder is an apra-fleet server or fleet-sprint supervisor started from that exe. Stop it, then re-run the uninstall:');
        console.error(`    - by pid:         taskkill /PID ${others.join(' /PID ')}`);
        console.error('    - the supervisor: stop its sprints, then POST /api/shutdown on its port (Content-Type application/json, body {}),');
        console.error(`                      and if it runs as the ${SUPERVISOR_WINDOWS_TASK_NAME} scheduled task: schtasks /End /TN ${SUPERVISOR_WINDOWS_TASK_NAME}`);
        console.error(`                      (one registered per project runs as ${SUPERVISOR_WINDOWS_TASK_NAME}-<id>; to list them with their ports: ${fleetCommand(['status'])})`);
        process.exit(1);
        return;
      }
    }
    if (fs.existsSync(exe) && !sameWin32Path(exe, process.execPath)) {
      const probe = deps.probeLocked ?? defaultProbeLocked;
      const sleep = deps.sleep ?? defaultSleep;
      let locked: NodeJS.ErrnoException | null = null;
      for (let i = 0; i < REMOVE_ATTEMPTS; i++) {
        locked = probe(exe);
        if (!locked) break;
        if (i < REMOVE_ATTEMPTS - 1) sleep(LOCK_RETRY_MS);
      }
      if (locked) {
        console.error(`\nError: ${exe} is in use by another process (${locked.code ?? 'locked'}), so it cannot be removed.`);
        console.error('  Nothing was uninstalled: no service, workflow, skill, hook or setting was touched.');
        undoStop();
        console.error('  The likely holder is a running apra-fleet server or fleet-sprint supervisor started from that exe. Stop it, then re-run the uninstall:');
        console.error(`    - the server:     & '${exe.replace(/'/g, "''")}' stop`);
        console.error('    - the supervisor: stop its sprints, then POST /api/shutdown on its port (Content-Type application/json, body {}),');
        console.error(`                      and if it runs as the ${SUPERVISOR_WINDOWS_TASK_NAME} scheduled task: schtasks /End /TN ${SUPERVISOR_WINDOWS_TASK_NAME}`);
        console.error(`                      (one registered per project runs as ${SUPERVISOR_WINDOWS_TASK_NAME}-<id>; to list them with their ports: ${fleetCommand(['status'])})`);
        process.exit(1);
        return;
      }
    }
  }

  // (4) Remove the service unit (idempotent -- tolerates "not installed"),
  // only on a full uninstall: a partial one leaves the service registered.
  if (!dryRun && isFullUninstall) {
    await mark?.keep();
    try { await svcMgr.unregister(); } catch {}
  }

  let anythingRemoved = false;
  let claudeModPlanned = false;

  for (const llm of providersToClean) {
    const paths = getProviderInstallConfig(llm);
    console.log(`Cleaning up ${paths.name}...`);

    if (skillMode === 'all') {
      if (llm === 'claude') {
        console.log(`  - Removing MCP server via Claude CLI`);
        if (!dryRun) {
          try {
            removeClaudeMcpServer();
            anythingRemoved = true;
          } catch { /* already removed or not found */ }
        }
        // fleet-status Claude Code mod: before cleanupSettings, since the
        // claude CLI edits the same settings file.
        if (uninstallClaudeMod(paths, dryRun)) {
          anythingRemoved = true;
          claudeModPlanned = true;
        }
      }

      if (cleanupSettings(paths, dryRun)) anythingRemoved = true;
    }

    // Skill removal (Phase 2 - Task T4)
    if (skillMode === 'all' || skillMode === 'pm') {
      if (fs.existsSync(paths.skillsDir)) {
        console.log(`  - Removing PM skills: ${paths.skillsDir}`);
        if (!dryRun) fs.rmSync(paths.skillsDir, { recursive: true, force: true });
        anythingRemoved = true;
      }
      // Retired assets an older release installed next to the PM skill
      // (claude-only) -- see retired-pm-assets.ts.
      if (llm === 'claude' && removeRetiredPmAssets(paths.configDir, dryRun).length > 0) {
        anythingRemoved = true;
      }
      // PM agent files (role .md files, schemas/, _shared/). paths.agentsDir is
      // the provider's shared agents folder (e.g. ~/.claude/agents), which also
      // holds the user's own agents, so remove only the files install.ts ships.
      if (paths.agentsDir && fs.existsSync(paths.agentsDir)) {
        if (removeShippedAgentFiles(paths.agentsDir, llm, dryRun) > 0) {
          console.log(`  - Removing PM agent files: ${paths.agentsDir}`);
          anythingRemoved = true;
        }
      }
      const recordPath = agentInstallRecordPath(llm);
      if (fs.existsSync(recordPath)) {
        console.log(`  - Removing PM agent install record: ${recordPath}`);
        if (!dryRun) fs.rmSync(recordPath, { force: true });
        anythingRemoved = true;
      }
    }
    // fleet-sprint-cli helper skill is provider-agnostic and installed outside
    // both skillsDir and fleetSkillsDir (into <configDir>/skills/fleet-sprint-cli)
    // by install.ts whenever either skill set is installed -- so remove it for
    // 'all', 'pm', or 'fleet', for every provider.
    if (skillMode === 'all' || skillMode === 'pm' || skillMode === 'fleet') {
      const cliSkillDir = path.join(paths.configDir, 'skills', 'fleet-sprint-cli');
      if (fs.existsSync(cliSkillDir)) {
        console.log(`  - Removing fleet-sprint-cli skill: ${cliSkillDir}`);
        if (!dryRun) fs.rmSync(cliSkillDir, { recursive: true, force: true });
        anythingRemoved = true;
      }
    }
    // fleet-supervisor helper skill -- same provider-agnostic install/removal
    // rationale as fleet-sprint-cli above.
    if (skillMode === 'all' || skillMode === 'pm' || skillMode === 'fleet') {
      const supervisorSkillDir = path.join(paths.configDir, 'skills', 'fleet-supervisor');
      if (fs.existsSync(supervisorSkillDir)) {
        console.log(`  - Removing fleet-supervisor skill: ${supervisorSkillDir}`);
        if (!dryRun) fs.rmSync(supervisorSkillDir, { recursive: true, force: true });
        anythingRemoved = true;
      }
      // fleet-kb skill (KB usage guide) -- same provider-agnostic install/removal.
      const kbSkillDir = path.join(paths.configDir, 'skills', 'fleet-kb');
      if (fs.existsSync(kbSkillDir)) {
        console.log(`  - Removing fleet-kb skill: ${kbSkillDir}`);
        if (!dryRun) fs.rmSync(kbSkillDir, { recursive: true, force: true });
        anythingRemoved = true;
      }
      // fleet-gateway-setup skill -- same provider-agnostic install/removal.
      const gatewaySkillDir = path.join(paths.configDir, 'skills', 'fleet-gateway-setup');
      if (fs.existsSync(gatewaySkillDir)) {
        console.log(`  - Removing fleet-gateway-setup skill: ${gatewaySkillDir}`);
        if (!dryRun) fs.rmSync(gatewaySkillDir, { recursive: true, force: true });
        anythingRemoved = true;
      }
    }
    if (skillMode === 'all' || skillMode === 'fleet') {
      if (fs.existsSync(paths.fleetSkillsDir)) {
        console.log(`  - Removing fleet skills: ${paths.fleetSkillsDir}`);
        if (!dryRun) fs.rmSync(paths.fleetSkillsDir, { recursive: true, force: true });
        anythingRemoved = true;
      }
    }
  }

  // Workflow subsystem removal (Phase 3 - Task 8): shared ~/.apra-fleet assets,
  // not tied to any specific --llm target.
  let stillRunning: { pid: number; port: number }[] = [];
  let supervisorCleanup: SupervisorCleanupResult = { removed: [], kept: [], failed: [] };
  let keptUserWorkflows: string[] = [];
  if (skillMode === 'all' || skillMode === 'workflows') {
    // The fleet-sprint supervisor OS service runs serve.mjs out of
    // workflows/fleet-sprint, so it is stopped and unregistered BEFORE that
    // tree is deleted -- and unconditionally here, not inside
    // cleanupWorkflows(), which returns early when the tree is already gone
    // (a re-run after an uninstall that left the unit behind).
    if (!dryRun && !isFullUninstall) await stopOwnedSupervisors(); // a full one did it above
    const registeredPorts = dryRun ? readSupervisorRegistry().map(r => r.port) : [];
    supervisorCleanup = cleanupSupervisorService(dryRun);
    // One that is not registered any more (or was started by hand) is not ours to stop.
    try {
      stillRunning = runningInstalledSupervisors().filter(s => !registeredPorts.includes(s.port));
    } catch (err) {
      console.warn(`  WARNING: could not check for a supervisor that still runs: ${(err as Error).message.split('\n')[0]}`);
    }
    if (supervisorCleanup.removed.length > 0 || supervisorCleanup.failed.length > 0) anythingRemoved = true;
    // A full uninstall reports foreign registrations in its Kept section
    // below; a partial one reports them here.
    if (!isFullUninstall) {
      for (const reg of supervisorCleanup.kept) {
        console.log(`  - Keeping fleet-supervisor service registration ${reg.name} (target: ${reg.target ?? 'unknown'}): not installed by apra-fleet, left in place`);
      }
    }
    const workflowsCleanup = cleanupWorkflows(dryRun);
    if (workflowsCleanup.anythingRemoved) anythingRemoved = true;
    keptUserWorkflows = workflowsCleanup.keptUserWorkflows;
  }

  // What install added to the user's PATH. Read from install-config.json, so
  // before that file goes; a failure is named but does not fail the uninstall.
  if (isFullUninstall) {
    const onPath = removeRecordedUserPath(dryRun);
    if (onPath.removed.length + onPath.failed.length > 0) console.log('\nCleaning up PATH...');
    for (const what of onPath.removed) console.log(`  - Removing ${what}`);
    for (const why of onPath.failed) console.warn(`  [!] ${why}. Take it off by hand.`);
    if (onPath.removed.length > 0) anythingRemoved = true;
  }

  const removalFailures: RemovalFailure[] = [];
  let deferredDelete: { dir: string; file: string; command: string; fallbackReason?: string } | null = null;
  let binDeferred: { dir: string; command: string } | null = null;
  if (!dryRun && isFullUninstall) {
    const remove = deps.remove ?? defaultRemove;
    const sleep = deps.sleep ?? defaultSleep;
    const removeWithRetry = (p: string): boolean => {
      let last: unknown;
      for (let i = 0; i < REMOVE_ATTEMPTS; i++) {
        try { remove(p); return true; } catch (e) {
          last = e;
          if (i < REMOVE_ATTEMPTS - 1) sleep(REMOVE_RETRY_MS);
        }
      }
      removalFailures.push({ path: p, error: last });
      return false;
    };

    console.log('\nCleaning up global fleet files...');
    if (fs.existsSync(BIN_DIR)) {
      console.log(`  - Removing binary dir: ${BIN_DIR}`);
      // Each entry independently, so one locked file (the running exe on
      // Windows) never skips the rest.
      let entries: string[] | null = null;
      try { entries = ((fs.readdirSync(BIN_DIR) || []) as unknown[]).map(e => String(e)); } catch { entries = null; }
      let binClean = true;
      for (const name of entries ?? []) {
        if (!removeWithRetry(path.join(BIN_DIR, name))) binClean = false;
      }
      if (entries === null || binClean) removeWithRetry(BIN_DIR);
    }
    if (fs.existsSync(HOOKS_DIR)) {
      console.log(`  - Removing hooks dir: ${HOOKS_DIR}`);
      removeWithRetry(HOOKS_DIR);
    }
    if (fs.existsSync(SCRIPTS_DIR)) {
      console.log(`  - Removing scripts dir: ${SCRIPTS_DIR}`);
      removeWithRetry(SCRIPTS_DIR);
    }
    // Note: we don't remove FLEET_BASE/data to preserve logs/registry if user reinstalls.
    // But we should remove the install-config.json if it was a full uninstall.
    clearKbRulesNotes(); // about rules that nothing sends any more
    const configPath = path.join(FLEET_BASE, 'data', 'install-config.json');
    if (fs.existsSync(configPath)) {
      try { fs.unlinkSync(configPath); } catch (e) { removalFailures.push({ path: configPath, error: e }); }
    }

    // Windows: the running exe cannot be unlinked. When that is the ONLY
    // failure, hand BIN_DIR's removal to a detached process that waits for us.
    const lockedExeOnly = platform === 'win32'
      && removalFailures.length > 0
      && removalFailures.every(f => sameWin32Path(f.path, process.execPath) && (errCode(f.error) === 'EPERM' || errCode(f.error) === 'EBUSY'));
    if (lockedExeOnly) {
      const manual = `Remove-Item -LiteralPath '${BIN_DIR.replace(/'/g, "''")}' -Recurse -Force`;
      binDeferred = { dir: BIN_DIR, command: manual };
      const markerPath = path.join(os.tmpdir(), `apra-fleet-uninstall-${process.pid}-${Date.now()}.started`);
      let failure: unknown = null;
      let movedTo: string | null = null;
      try {
        // Move the running exe aside first (a running exe can be renamed, not
        // deleted): a reinstall chained after this uninstall then writes its
        // own apra-fleet.exe, which the deferred delete never touches.
        const pending = path.join(BIN_DIR, `${path.basename(process.execPath)}.${process.pid}-${Date.now()}.uninstalling`);
        fs.renameSync(process.execPath, pending);
        movedTo = pending;
        const st = fs.statSync(pending, { bigint: true });
        const res = (deps.startDeferredDelete ?? launchDeferredDelete)({
          pid: process.pid, binDir: BIN_DIR, exePath: pending,
          size: st.size, lastWriteFileTime: unixNsToFileTime(st.mtimeNs), markerPath,
        });
        if (res.started) {
          // The hint names only the moved-aside file: after a chained
          // reinstall bin/ is legitimately there and must not be wiped.
          deferredDelete = { dir: BIN_DIR, file: pending, command: `Remove-Item -LiteralPath '${pending.replace(/'/g, "''")}' -Force`, fallbackReason: res.fallbackReason };
          removalFailures.length = 0;
        } else {
          failure = new Error(res.detail ?? 'the deferred delete process did not start');
        }
      } catch (e) {
        failure = e;
      }
      if (failure) {
        // Nothing will delete the moved-aside exe: put it back, so a failed
        // uninstall never leaves the install without its apra-fleet.exe.
        if (movedTo) {
          try { fs.renameSync(movedTo, process.execPath); } catch (e) {
            failure = new Error(`${failure instanceof Error ? failure.message : String(failure)}; the executable stays at ${movedTo} (moving it back failed: ${e instanceof Error ? e.message : String(e)})`);
          }
        }
        removalFailures.length = 0;
        removalFailures.push({ path: BIN_DIR, error: new Error(`NOT removed: ${failure instanceof Error ? failure.message : String(failure)}`) });
      }
    }
  }

  if (isFullUninstall) {
    printKeptSection(dryRun, keptUserWorkflows, supervisorCleanup.kept, claudeModPlanned,
      binDeferred ? [path.basename(BIN_DIR)] : []);
  }

  // One final status line: "Uninstall complete." only when nothing failed;
  // a failed supervisor removal ends with "Uninstall incomplete" + exit 1.
  const incomplete = supervisorCleanup.failed.length > 0 || removalFailures.length > 0;
  if (anythingRemoved) {
    if (!incomplete) console.log('\nUninstall complete.');
    console.log('\n⚠ Note: Surgical cleanup of settings (MCP, permissions, hooks) was performed.');
    console.log('  If you manually modified these settings, some entries might remain.');
    console.log('  Please review your provider settings files if you suspect residual config.');
  } else {
    console.log('\nNothing to remove — no apra-fleet installation found for the specified scope.');
  }

  for (const s of stillRunning) {
    console.log(`\nA fleet-sprint supervisor of this install ${dryRun ? 'is running and would keep running' : 'is still running'}: pid ${s.pid}, port ${s.port}.`);
    console.log(`  Its files ${dryRun ? 'would be' : 'are'} removed, so stop it once its sprints are done: ${shutdownCommand(s.port)}`);
  }

  if (deferredDelete) {
    console.log(`\nThe running executable (${process.execPath}) cannot be deleted while it runs.`);
    console.log(`  It was moved aside to ${deferredDelete.file}; a background process will delete that file once this command exits, then remove ${deferredDelete.dir} if it is empty.`);
    if (deferredDelete.fallbackReason) console.log(`  (Started as a detached process: WMI was not available -- ${deferredDelete.fallbackReason}. A session that ends its processes on exit may stop it early; a reinstall removes the leftover file.)`);
    console.log('  If that file is still there later, delete it with:');
    console.log(`    ${deferredDelete.command}`);
  }

  if (incomplete) {
    if (supervisorCleanup.failed.length > 0) {
      console.error('\nUninstall incomplete: the following fleet-supervisor service registration(s) could not be removed:');
      for (const { reg, error } of supervisorCleanup.failed) {
        console.error(`  - ${reg.name}: ${error}`);
      }
    }
    if (removalFailures.length > 0) {
      console.error('\nUninstall incomplete: the following path(s) could not be removed:');
      for (const f of removalFailures) {
        console.error(`  - ${f.path}: ${f.error instanceof Error ? f.error.message : String(f.error)}`);
      }
      if (binDeferred && removalFailures.some(f => f.path === binDeferred!.dir)) {
        console.error('  Remove it manually with:');
        console.error(`    ${binDeferred.command}`);
      }
    }
    process.exit(1);
  }
}
