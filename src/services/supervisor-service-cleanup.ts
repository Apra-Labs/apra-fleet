/**
 * Uninstall-side cleanup of the fleet-sprint supervisor OS service.
 *
 * A supervisor is registered per project by `install --supervisor-autostart`
 * (service-manager/supervisor-service.ts). One fixed-name registration can also
 * be left on a machine by another install or by an operator. Uninstall
 * deletes the installed workflows/fleet-sprint tree that such a unit runs, so
 * a unit left behind keeps a dead (or still-running, now orphaned) supervisor
 * registered across reboots.
 *
 * Known registration names (all defined in service-manager/supervisor-names.ts):
 *   - Linux:   systemd --user units fleet-supervisor.service (v0.5) and
 *              apra-fleet-supervisor.service (SKILL.md recipe), plus the
 *              per-project units apra-fleet-supervisor-<id>.service
 *   - macOS:   launchd label com.apra-fleet.supervisor, plus the per-project
 *              labels com.apra-fleet.supervisor.<id>
 *   - Windows: scheduled task ApraFleetSupervisor, plus the wrapper
 *              BIN_DIR/apra-fleet-supervisor-service.bat and its .js launcher;
 *              per-project tasks ApraFleetSupervisor-<id> with the wrapper
 *              BIN_DIR/apra-fleet-supervisor-<id>.bat and its .js launcher
 * Per-project instances are found from their definition files (unit dir,
 * LaunchAgents, the wrapper files in BIN_DIR) and the recorded list
 * (supervisor-registry.ts); a removed instance is also dropped from that list.
 *
 * A known name alone is NOT proof of ownership: the SKILL.md recipe uses the
 * same macOS/Windows names but points at a dev checkout. A registration is
 * removed ONLY when its target references the installed tree:
 *   - the v0.5 shape  BIN_DIR/apra-fleet supervisor (Windows: via the wrapper
 *     or launcher in BIN_DIR), or
 *   - FLEET_BASE/workflows/fleet-sprint/bin/serve.mjs, run by a Node.
 * Anything else (including a target that cannot be read) is kept and reported.
 *
 * The supervisor writes no server.json, so the MCP server's graceful
 * HTTP-shutdown stop path cannot stop it. A per-project one is asked to shut
 * down on its recorded port first (stopOwnedSupervisors), which also reaches one
 * the platform manager did not start; then the platform manager stops it. Every command is an argv array -- no shell interpolation.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { BIN_DIR, WORKFLOWS_DIR } from '../cli/config.js';
import { windowsExecutable } from '../os/windows-executable.js';
import {
  SUPERVISOR_LINUX_UNIT_NAMES, SUPERVISOR_MACOS_LABEL, SUPERVISOR_WINDOWS_TASK_NAME, SUPERVISOR_WINDOWS_WRAPPER_FILE,
  SUPERVISOR_LINUX_INSTANCE_UNIT_RE, SUPERVISOR_MACOS_INSTANCE_PLIST_RE, SUPERVISOR_WINDOWS_INSTANCE_WRAPPER_RE,
  supervisorInstanceNames,
} from './service-manager/supervisor-names.js';
import { forgetSupervisorRecord, readSupervisorRegistry, type SupervisorServiceRecord } from './service-manager/supervisor-registry.js';
import { isRegisteredSupervisor, stopRegisteredSupervisor, SUPERVISOR_SERVE_SCRIPT } from './service-manager/supervisor-identity.js';

export { SUPERVISOR_LINUX_UNIT_NAMES, SUPERVISOR_MACOS_LABEL, SUPERVISOR_WINDOWS_TASK_NAME, SUPERVISOR_WINDOWS_WRAPPER_FILE };

const QUIET = { stdio: 'pipe', windowsHide: true, timeout: 30_000 } as const;

export type SupervisorPlatform = 'linux' | 'darwin' | 'win32';

export interface SupervisorRegistration {
  platform: SupervisorPlatform;
  /** Unit / launchd label / scheduled task name. */
  name: string;
  /** The unit file or plist path (absent for a Windows scheduled task). */
  definitionPath?: string;
  /** The command the registration runs, or null when it could not be read. */
  target: string | null;
  /** True only when target references the installed tree (see module doc). */
  installedByFleet: boolean;
  /** Per-project instance id (absent for a legacy fixed-name registration). */
  instance?: string;
}

function linuxUnitDir(): string {
  return path.join(os.homedir(), '.config', 'systemd', 'user');
}

function macosLaunchAgentsDir(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents');
}

function macosPlistPath(label: string = SUPERVISOR_MACOS_LABEL): string {
  return path.join(macosLaunchAgentsDir(), `${label}.plist`);
}

function windowsWrapperPath(instance?: string): string {
  return path.join(BIN_DIR, instance ? supervisorInstanceNames(instance).windowsWrapperFile : SUPERVISOR_WINDOWS_WRAPPER_FILE);
}

function windowsLauncherPath(instance?: string): string {
  return windowsWrapperPath(instance).replace(/\.bat$/i, '') + '.js';
}

/** Names of the entries of `dir` (empty when it cannot be listed). */
function listDir(dir: string): string[] {
  try {
    const out = fs.readdirSync(dir);
    return Array.isArray(out) ? out.map(e => (typeof e === 'string' ? e : String((e as { name?: unknown })?.name ?? ''))) : [];
  } catch {
    return [];
  }
}

/**
 * Per-project instance ids present on this OS: from the definition files the
 * platform keeps (matched by name pattern) plus the recorded list. Sorted,
 * de-duplicated.
 */
function instanceIds(platform: SupervisorPlatform): string[] {
  const ids = new Set<string>(readSupervisorRegistry().map(r => r.instance));
  const [dir, re] = platform === 'linux' ? [linuxUnitDir(), SUPERVISOR_LINUX_INSTANCE_UNIT_RE]
    : platform === 'darwin' ? [macosLaunchAgentsDir(), SUPERVISOR_MACOS_INSTANCE_PLIST_RE]
      : [BIN_DIR, SUPERVISOR_WINDOWS_INSTANCE_WRAPPER_RE];
  for (const name of listDir(dir)) {
    const m = re.exec(name);
    if (m) ids.add(m[1].toLowerCase());
  }
  return [...ids].sort();
}

function macosUid(): string {
  return typeof process.getuid === 'function' ? String(process.getuid()) : '501';
}

function normalizeForMatch(s: string, platform: SupervisorPlatform): string {
  let out = s.replace(/["']/g, '');
  if (platform === 'win32') out = out.replace(/\//g, '\\').toLowerCase();
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether a registration target references the INSTALLED apra-fleet tree. */
export function targetIsInstalledTree(target: string | null, platform: SupervisorPlatform): boolean {
  if (!target) return false;
  const t = normalizeForMatch(target, platform);
  const norm = (p: string) => normalizeForMatch(p, platform);
  const serveMjs = norm(path.join(WORKFLOWS_DIR, 'fleet-sprint', 'bin', 'serve.mjs'));
  if (t.includes(serveMjs)) return true;
  const binary = escapeRegExp(norm(path.join(BIN_DIR, 'apra-fleet')));
  if (new RegExp(`${binary}(\\.exe)?\\s+supervisor(\\s|$)`, platform === 'win32' ? 'i' : '').test(t)) return true;
  if (platform === 'win32') {
    if (t.includes(norm(windowsWrapperPath())) || t.includes(norm(windowsLauncherPath()))) return true;
    // A per-project wrapper or launcher in this user's BIN_DIR.
    const dir = escapeRegExp(norm(BIN_DIR) + '\\');
    if (new RegExp(`${dir}apra-fleet-supervisor-[0-9a-f]{12}\\.(bat|js)(\\s|$)`, 'i').test(t)) return true;
  }
  return false;
}

/** ExecStart of a systemd unit, with systemd's exec prefixes stripped. */
export function parseUnitExecStart(unitText: string): string | null {
  const m = /^\s*ExecStart\s*=\s*(.+)$/m.exec(unitText);
  if (!m) return null;
  const v = m[1].trim().replace(/^[-@+!:]+/, '').trim();
  return v || null;
}

function xmlUnescape(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** The ProgramArguments of a launchd plist joined with spaces, or null. */
export function parsePlistProgramArguments(plistText: string): string | null {
  const m = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(plistText);
  if (!m) return null;
  const args = [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/gi)].map(x => xmlUnescape(x[1].trim()));
  return args.length > 0 ? args.join(' ') : null;
}

function decodeSchtasks(raw: Buffer | string): string {
  const text = typeof raw === 'string' ? raw
    : raw.toString(raw[0] === 0xff && raw[1] === 0xfe ? 'utf16le' : 'utf8');
  return text.replace(/\u0000/g, '');
}

/** The Exec action (Command + Arguments) of a task XML definition, or null. */
export function parseTaskXmlAction(xml: string): string | null {
  const cmd = /<Command>([\s\S]*?)<\/Command>/i.exec(xml);
  if (!cmd) return null;
  const args = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(xml);
  return [xmlUnescape(cmd[1].trim()), args ? xmlUnescape(args[1].trim()) : ''].join(' ').trim() || null;
}

function readTextOrNull(p: string): string | null {
  try {
    const raw = fs.readFileSync(p, 'utf8');
    return typeof raw === 'string' ? raw : String(raw ?? '');
  } catch {
    return null;
  }
}

function currentPlatform(): SupervisorPlatform | null {
  const p = process.platform;
  return p === 'linux' || p === 'darwin' || p === 'win32' ? p : null;
}

/**
 * Every known-name supervisor registration present on this OS. Read-only:
 * file reads, and on Windows one `schtasks /Query /XML` (no mutating command).
 */
export function findSupervisorRegistrations(): SupervisorRegistration[] {
  const platform = currentPlatform();
  const found: SupervisorRegistration[] = [];
  if (platform === 'linux') {
    const units: { name: string; instance?: string }[] = [
      ...SUPERVISOR_LINUX_UNIT_NAMES.map(name => ({ name })),
      ...instanceIds(platform).map(id => ({ name: supervisorInstanceNames(id).linuxUnit, instance: id })),
    ];
    for (const { name, instance } of units) {
      const unitPath = path.join(linuxUnitDir(), name);
      if (!fs.existsSync(unitPath)) continue;
      const text = readTextOrNull(unitPath);
      const target = text === null ? null : parseUnitExecStart(text);
      found.push({ platform, name, definitionPath: unitPath, target, installedByFleet: targetIsInstalledTree(target, platform), ...(instance ? { instance } : {}) });
    }
  } else if (platform === 'darwin') {
    const labels: { label: string; instance?: string }[] = [
      { label: SUPERVISOR_MACOS_LABEL },
      ...instanceIds(platform).map(id => ({ label: supervisorInstanceNames(id).macosLabel, instance: id })),
    ];
    for (const { label, instance } of labels) {
      const plistPath = macosPlistPath(label);
      if (!fs.existsSync(plistPath)) continue;
      const text = readTextOrNull(plistPath);
      const target = text === null ? null : parsePlistProgramArguments(text);
      found.push({
        platform, name: label, definitionPath: plistPath, target,
        installedByFleet: targetIsInstalledTree(target, platform), ...(instance ? { instance } : {}),
      });
    }
  } else if (platform === 'win32') {
    const tasks: { name: string; instance?: string }[] = [
      { name: SUPERVISOR_WINDOWS_TASK_NAME },
      ...instanceIds(platform).map(id => ({ name: supervisorInstanceNames(id).windowsTask, instance: id })),
    ];
    for (const { name, instance } of tasks) {
      let xml: string | null = null;
      try {
        const raw = execFileSync(windowsExecutable('schtasks'), ['/Query', '/TN', name, '/XML'], QUIET);
        xml = raw == null ? null : decodeSchtasks(raw as Buffer | string);
      } catch {
        xml = null; // task not registered
      }
      if (xml !== null && /<Task[\s>]/i.test(xml)) {
        const target = parseTaskXmlAction(xml);
        found.push({
          platform, name, target,
          installedByFleet: targetIsInstalledTree(target, platform), ...(instance ? { instance } : {}),
        });
      }
    }
  }
  return found;
}

function errText(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const stderr = e?.stderr ? String(e.stderr).trim() : '';
  return (stderr || e?.message || String(err)).trim();
}

/** Removes `p` if present; pushes a failure when the unlink itself fails. */
function unlinkIfPresent(p: string, failures: string[]): void {
  if (!fs.existsSync(p)) return;
  try {
    fs.unlinkSync(p);
  } catch (err) {
    failures.push(`could not delete ${p}: ${errText(err)}`);
  }
}

function removeLinux(reg: SupervisorRegistration, failures: string[]): void {
  try {
    execFileSync('systemctl', ['--user', 'disable', '--now', reg.name], QUIET);
  } catch (err) {
    failures.push(`systemctl --user disable --now ${reg.name} failed: ${errText(err)}`);
  }
  if (reg.definitionPath) unlinkIfPresent(reg.definitionPath, failures);
  try {
    execFileSync('systemctl', ['--user', 'daemon-reload'], QUIET);
  } catch (err) {
    failures.push(`systemctl --user daemon-reload failed: ${errText(err)}`);
  }
}

function removeMacos(reg: SupervisorRegistration, failures: string[]): void {
  try {
    execFileSync('launchctl', ['bootout', `gui/${macosUid()}/${reg.name}`], QUIET);
  } catch (err) {
    // A plist that exists but is not loaded is fine: there is nothing to stop.
    const status = (err as { status?: number }).status;
    const text = errText(err);
    if (!(status === 3 || status === 113 || /no such process|could not find/i.test(text))) {
      failures.push(`launchctl bootout gui/${macosUid()}/${reg.name} failed: ${text}`);
    }
  }
  if (reg.definitionPath) unlinkIfPresent(reg.definitionPath, failures);
}

/**
 * PIDs whose command line references this user's supervisor wrapper, its
 * launcher, or the installed serve.mjs. Every needle is a FULL path under this
 * user's BIN_DIR / WORKFLOWS_DIR, never a bare filename: Win32_Process lists
 * every user's processes to an elevated caller, and a bare-name match would
 * tree-kill another user's supervisor.
 */
function findWindowsSupervisorPids(instance?: string): number[] {
  // A per-project instance matches only its own wrapper, its launcher and the
  // serve.mjs on its recorded port, so removing one instance never kills
  // another project's supervisor.
  const serveMjs = path.join(WORKFLOWS_DIR, 'fleet-sprint', 'bin', 'serve.mjs');
  const port = instance && readSupervisorRegistry().find(r => r.instance === instance)?.port;
  const needles: string[][] = instance
    ? [[windowsWrapperPath(instance)], [windowsLauncherPath(instance)], ...(port ? [[serveMjs, `"--port" "${port}"`]] : [])]
    : [[windowsWrapperPath()], [windowsLauncherPath()], [serveMjs]];
  const cond = needles.map(all => `(${all.map(n => `$_.CommandLine.ToLower().Contains('${n.toLowerCase().replace(/'/g, "''")}')`).join(' -and ')})`).join(' -or ');
  const script = [
    'Get-CimInstance Win32_Process',
    `Where-Object { $_.CommandLine -and (${cond}) }`,
    'ForEach-Object { $_.ProcessId }',
  ].join(' | ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const out = execFileSync(windowsExecutable('powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', ...QUIET,
  });
  return String(out ?? '')
    .split(/\r?\n/)
    .map(line => Number.parseInt(line.trim(), 10))
    .filter(pid => Number.isInteger(pid) && pid > 0);
}

function removeWindows(reg: SupervisorRegistration, failures: string[]): void {
  // Discover and kill BEFORE deleting the task: deleting the task does not
  // stop a running wrapper, and its child (the process holding the port) would
  // survive as an orphan. A per-project instance is ended process by process:
  // the sprints are children of the supervisor, and a tree kill would end them.
  const tree = reg.instance ? [] : ['/T'];
  let pids: number[] = [];
  try {
    pids = findWindowsSupervisorPids(reg.instance);
  } catch (err) {
    failures.push(`could not determine whether the ${reg.name} process tree is running: ${errText(err)}`);
  }
  for (const pid of pids) {
    try {
      execFileSync(windowsExecutable('taskkill'), ['/F', ...tree, '/PID', String(pid)], QUIET);
    } catch (err) {
      const status = (err as { status?: number }).status;
      const text = errText(err);
      if (status === 128 || /not found/i.test(text)) continue; // already gone
      failures.push(`taskkill /F ${tree.length > 0 ? '/T ' : ''}/PID ${pid} failed: ${text}`);
    }
  }
  try {
    execFileSync(windowsExecutable('schtasks'), ['/Delete', '/TN', reg.name, '/F'], QUIET);
  } catch (err) {
    failures.push(`schtasks /Delete /TN ${reg.name} /F failed: ${errText(err)}`);
  }
  unlinkIfPresent(windowsWrapperPath(reg.instance), failures);
  unlinkIfPresent(windowsLauncherPath(reg.instance), failures);
}

/**
 * Stop, disable and remove one registration. Throws an Error naming every
 * step that failed (after attempting all of them).
 */
export function removeSupervisorRegistration(reg: SupervisorRegistration): void {
  const failures: string[] = [];
  if (reg.platform === 'linux') removeLinux(reg, failures);
  else if (reg.platform === 'darwin') removeMacos(reg, failures);
  else removeWindows(reg, failures);
  if (failures.length > 0) throw new Error(failures.join('; '));
  if (reg.instance) {
    try { forgetSupervisorRecord(reg.instance); } catch { /* the registration itself is gone; a stale record is harmless */ }
  }
}

/**
 * Ask every registered supervisor that runs the installed tree to shut down,
 * and wait for it, before its definition is removed. This also ends one the
 * service manager does not know, such as one started directly on a Mac with
 * nobody logged in. A process on the port that is not that supervisor is left
 * alone; so are the sprints. Resolves the ones it stopped.
 */
export async function stopOwnedSupervisors(stop: typeof stopRegisteredSupervisor = stopRegisteredSupervisor): Promise<SupervisorServiceRecord[]> {
  const stopped: SupervisorServiceRecord[] = [];
  const records = readSupervisorRegistry();
  if (records.length === 0) return stopped;
  const owned = new Set(findSupervisorRegistrations().filter(r => r.installedByFleet).map(r => r.instance));
  for (const r of records) {
    if (!owned.has(r.instance)) continue;
    const outcome = await stop({ projectDir: r.beadsDir, port: r.port });
    if (outcome === 'stopped') {
      stopped.push(r);
      console.log(`  - Stopped the supervisor for ${r.beadsDir} (port ${r.port})`);
    }
    if (outcome === 'failed') console.error(`  [FAIL] The supervisor for ${r.beadsDir} (port ${r.port}) did not stop. Stop it by hand.`);
  }
  return stopped;
}

/** A `node <installed serve.mjs> ...` command line: its port, or null for any other process. */
export function supervisorPortOf(cmd: string, serveScript: string = SUPERVISOR_SERVE_SCRIPT, platform: NodeJS.Platform = process.platform): number | null {
  const norm = (s: string) => (platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s);
  const at = norm(cmd).indexOf(norm(serveScript));
  if (at < 0 || !/node(\.exe)?"?(\s+-\S+)*\s+"?$/i.test(cmd.slice(0, at))) return null;
  return Number(/--port[\s="]+(\d+)/.exec(cmd.slice(at))?.[1] ?? 8787);
}

/** Every running supervisor of the installed tree, registered or not. Throws when processes cannot be listed. */
export function runningInstalledSupervisors(): { pid: number; port: number }[] {
  return listInstalledSupervisors().map(({ pid, port }) => ({ pid, port }));
}

/** The running supervisors that a service definition of this project started, registered or not. Throws as above. */
export function runningSupervisorsOf(projectDir: string): { pid: number; port: number }[] {
  return listInstalledSupervisors()
    .filter(({ pid, port, cmd }) => isRegisteredSupervisor({ pid }, { projectDir, port }, { commandLine: () => cmd }))
    .map(({ pid, port }) => ({ pid, port }));
}

function listInstalledSupervisors(): { pid: number; port: number; cmd: string }[] {
  const out = process.platform === 'win32'
    ? execFileSync(windowsExecutable('powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop | Where-Object { $_.CommandLine } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`, 'utf16le').toString('base64')], { encoding: 'utf8', ...QUIET })
    : execFileSync('ps', ['-axww', '-o', 'pid=', '-o', 'command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...QUIET });
  return String(out ?? '').split(/\r?\n/).flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    const port = m ? supervisorPortOf(m[2]) : null;
    return port === null ? [] : [{ pid: Number(m![1]), port, cmd: m![2] }];
  });
}

export interface SupervisorCleanupResult {
  /** Registrations removed (or, under dry-run, that would be removed). */
  removed: SupervisorRegistration[];
  /** Known-name registrations left in place because they are not ours. */
  kept: SupervisorRegistration[];
  /** Registrations whose removal failed, with the error text. */
  failed: { reg: SupervisorRegistration; error: string }[];
}

/**
 * Find and remove every installed-tree supervisor registration on this OS,
 * printing one line per registration. Under dryRun prints the same plan and
 * runs no mutating command.
 */
export function cleanupSupervisorService(dryRun: boolean): SupervisorCleanupResult {
  const result: SupervisorCleanupResult = { removed: [], kept: [], failed: [] };
  const regs = findSupervisorRegistrations();
  if (!dryRun) {
    // A record whose definition is gone already: nothing is left to remove but the record.
    for (const r of readSupervisorRegistry()) {
      if (!regs.some(reg => reg.instance === r.instance)) { try { forgetSupervisorRecord(r.instance); } catch { /* harmless */ } }
    }
  }
  if (regs.length === 0) return result;
  const ours = regs.filter(r => r.installedByFleet);
  result.kept = regs.filter(r => !r.installedByFleet);
  if (ours.length === 0) return result;

  console.log('Cleaning up fleet-supervisor service...');
  for (const reg of ours) {
    console.log(`  - Removing fleet-supervisor service registration: ${reg.name}`);
    if (dryRun) {
      result.removed.push(reg);
      continue;
    }
    try {
      removeSupervisorRegistration(reg);
      result.removed.push(reg);
    } catch (err) {
      const error = (err as Error).message;
      console.error(`  [FAIL] Could not remove fleet-supervisor service registration ${reg.name}: ${error}`);
      result.failed.push({ reg, error });
    }
  }
  return result;
}
