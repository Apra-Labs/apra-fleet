/**
 * Install-time guard against upgrading under a running fleet-sprint
 * supervisor or sprint.
 *
 * A supervisor or sprint keeps running its old code after an upgrade, and
 * install --force replaces the fleet server underneath it. One started before
 * the member access secret existed (0.4.3 and earlier) never sends it, so
 * every call it makes gets HTTP 401 -- the sprint fails silently mid-run. In
 * general a running sprint should not have its server replaced underneath it,
 * so install refuses while one is running for
 * this OS user, unless the user explicitly passes IGNORE_RUNNING_SPRINTS_FLAG.
 * --force does NOT bypass this: --force only means "stop the running fleet
 * server", and `apra-fleet update` always passes it.
 *
 * A supervisor registered for auto-start (supervisor-registry.ts) is started
 * again at the end of the install that made the user stop it; one started by
 * hand is the user's to restart. The refusal says which is which.
 *
 * Signals:
 *   - sprints: every fleet-sprint engine run (supervisor-launched or a direct
 *     `apra-fleet workflow fleet-sprint`) holds a lock under
 *     APRA_FLEET_SPRINT_LOCK_DIR or <tmpdir>/apra-fleet-sprint-locks
 *     (fleet-sprint/sprint-lock.mjs): `<key>.lock.d/<start-time>-<pid>` and
 *     the pidfile `<key>.lock`, which is all that an older version has. A lock whose pid is alive is a running
 *     sprint. isPidAlive() is false on EPERM, so another user's sprints in a
 *     shared /tmp do not count. A lock left behind by a killed run can name a
 *     pid since reused by an unrelated process, so the pid's command line must
 *     also look like a fleet-sprint run. When it cannot be read (e.g. CIM
 *     "Access denied" for a key-auth SSH user on Windows) the live pid is
 *     treated as a running sprint, marked unverified (fail closed): the
 *     refusal names the pid and the lock file to delete if it is stale.
 *   - scoping (install target given): a supervisor or sprint is skipped only
 *     when its command line names an absolute path to another install's fleet
 *     script (commandLineOwner 'other'). One running under the target is
 *     refused; one that cannot be attributed (an in-process
 *     `apra-fleet workflow fleet-sprint` run not from the target prefix, or a
 *     command line naming no install path) is refused as unverified.
 *   - supervisor: GET /api/health on the default port 8787, on every port
 *     registered for auto-start, and on the port the supervisor last logged in <FLEET_SE_DATA_DIR or ~/.apra-fleet-se>/logs/
 *     supervisor.log; a 200 with status ok + seams + a live pid is the
 *     supervisor. GET /api/sprints then names its sprints for the stop steps.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isPidAlive, processCommandLine } from '../utils/process-utils.js';
import { WORKFLOWS_DIR, BIN_DIR } from './config.js';
import { fleetCommand } from './install-guard.js';
import { readSupervisorRegistry } from '../services/service-manager/supervisor-registry.js';

/** Installed supervisor entry point, resolved here (no shell ~ expansion). */
export const INSTALLED_SERVE_SCRIPT = path.join(WORKFLOWS_DIR, 'fleet-sprint', 'bin', 'serve.mjs');

export const IGNORE_RUNNING_SPRINTS_FLAG = '--ignore-running-sprints';
export const DEFAULT_SUPERVISOR_PORT = 8787;

export interface RunningSupervisor {
  pid: number; port: number;
  /** Command line of the supervisor pid could not be read: refused, not proven to belong to the target. */
  unverified?: boolean;
  /** Project folder, when this port is registered for auto-start. */
  registeredFor?: string;
}

/**
 * The install an upgrade writes: a supervisor or sprint belongs to it when its
 * command line runs a script under one of these roots (the workflow dir or the
 * binary prefix). Without a target the detector is unscoped (any supervisor/sprint).
 */
export interface FleetSeTarget { roots: string[] }

/** The default install target: this user's workflow dir and binary prefix. */
export function installFleetSeTarget(): FleetSeTarget {
  return { roots: [WORKFLOWS_DIR, BIN_DIR] };
}

function normalizeForMatch(p: string): string {
  const n = p.split('\\').join('/');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function rootPrefix(root: string): string {
  let r = normalizeForMatch(root);
  if (!r.endsWith('/')) r += '/';
  return r;
}

/** True when `cmd` mentions a path at or under one of the target roots (normalized). */
export function commandLineRunsUnderTarget(cmd: string, target: FleetSeTarget): boolean {
  const hay = normalizeForMatch(cmd);
  return target.roots.some(root => {
    const r = rootPrefix(root);
    return r !== '/' && hay.includes(r);
  });
}

/** Command-line tokens: a double-quoted string or a run of non-blanks. */
function commandLineTokens(cmd: string): string[] {
  return [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);
}

/**
 * True when `cmd` names an absolute path to a fleet script (a path with an
 * apra-fleet / fleet-sprint / fleet-se component) outside every target root:
 * positive evidence that the process runs another install's code.
 */
export function commandLineRunsOutsideTarget(cmd: string, target: FleetSeTarget): boolean {
  const roots = target.roots.map(rootPrefix).filter(r => r !== '/');
  return commandLineTokens(cmd).some(tok => {
    const p = normalizeForMatch(tok);
    const absolute = p.startsWith('/') || /^[a-z]:\//i.test(p);
    if (!absolute) return false;
    if (!p.split('/').some(s => /apra-fleet|fleet-sprint|fleet-se/i.test(s))) return false;
    return !roots.some(r => p.startsWith(r));
  });
}

/** The in-process form: `<apra-fleet executable or script> workflow fleet-sprint ...`. */
export function isInProcessFleetSprintCommandLine(cmd: string): boolean {
  return /\bworkflow\s+fleet-sprint\b/i.test(cmd);
}

/**
 * Who runs a live process, for a scoped guard: 'target' (its command line runs
 * code under the target install), 'other' (it names another install's fleet
 * script and none of the target's), or 'unknown' (it cannot be attributed, so
 * the caller fails closed).
 *
 * An in-process `... workflow fleet-sprint` run is never 'other': workflow.ts
 * loads the sprint entry from the WORKFLOWS_DIR of the process's own HOME, not
 * from beside its executable, so the executable path (an npm-global
 * node_modules entry, a POSIX npm shim such as /usr/local/bin/apra-fleet, a SEA
 * copied anywhere, or a bare `apra-fleet` from PATH) does not say which
 * install's workflow runs. Only the target's own binary prefix attributes it.
 */
export function commandLineOwner(cmd: string, target: FleetSeTarget): 'target' | 'other' | 'unknown' {
  if (commandLineRunsUnderTarget(cmd, target)) return 'target';
  if (isInProcessFleetSprintCommandLine(cmd)) return 'unknown';
  return commandLineRunsOutsideTarget(cmd, target) ? 'other' : 'unknown';
}
export interface RunningSprint {
  pid: number; sprintId?: string; lockFile?: string;
  /** Port of the supervisor that runs it, when that is not the first one found. */
  supervisorPort?: number;
  /** Live lock pid whose command line could not be read: refused, not proven a sprint. */
  unverified?: boolean;
  /**
   * With unverified: the command line was read and looks like a fleet-sprint
   * run, but it names no install path, so it cannot be ruled out as a sprint
   * of the target install (refused, fail closed).
   */
  unattributed?: boolean;
}
export interface RunningFleetSe {
  supervisor: RunningSupervisor | null;
  /** Further running supervisors: only ports registered for auto-start are looked at. */
  moreSupervisors?: RunningSupervisor[];
  sprints: RunningSprint[];
  /** Detection caveats the caller prints as WARNINGs. */
  warnings?: string[];
}

/**
 * A fleet-sprint engine run: the supervisor's `node .../bin/cli.mjs ...`
 * (installed tree or an apra-fleet-se checkout) or the SEA's
 * `apra-fleet workflow fleet-sprint ...`.
 */
export function isFleetSprintCommandLine(cmd: string): boolean {
  return /apra-fleet|fleet-sprint|fleet-se|runner\.js|cli\.mjs/i.test(cmd);
}

export interface FleetSeProbes {
  lockDir: () => string;
  supervisorLogPath: () => string;
  readDir: (dir: string) => string[];
  readFile: (file: string) => string;
  isPidAlive: (pid: number) => boolean;
  /** Command line of a live pid, or null when it cannot be read. */
  commandLine: (pid: number) => string | null;
  /** Parsed JSON body of a 200 response, or null (refused, timeout, non-200, bad JSON). */
  getJson: (url: string) => Promise<unknown>;
  /** Supervisors registered for auto-start. */
  registered?: () => { port: number; beadsDir: string }[];
  /** This process's own pid; a lock holding it is never a running sprint. */
  selfPid: () => number;
}

async function getJsonWithTimeout(url: string): Promise<unknown> {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(tid);
  }
}

/** The supervisor's data dir: FLEET_SE_DATA_DIR (resolved) or ~/.apra-fleet-se. */
export function resolveSupervisorDataDir(): string {
  return process.env.FLEET_SE_DATA_DIR ? path.resolve(process.env.FLEET_SE_DATA_DIR) : path.join(os.homedir(), '.apra-fleet-se');
}

export const realFleetSeProbes: FleetSeProbes = {
  lockDir: () => process.env.APRA_FLEET_SPRINT_LOCK_DIR || path.join(os.tmpdir(), 'apra-fleet-sprint-locks'),
  supervisorLogPath: () => path.join(resolveSupervisorDataDir(), 'logs', 'supervisor.log'),
  readDir: dir => fs.readdirSync(dir),
  readFile: file => fs.readFileSync(file, 'utf8'),
  isPidAlive,
  commandLine: processCommandLine,
  getJson: getJsonWithTimeout,
  registered: () => readSupervisorRegistry(),
  selfPid: () => process.pid,
};

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/** Port from the supervisor's last "listening on http://localhost:<port>" log line, or null. */
function loggedSupervisorPort(probes: FleetSeProbes): number | null {
  let text: string;
  try { text = probes.readFile(probes.supervisorLogPath()); } catch (err) { if (isEnoent(err)) return null; throw err; }
  const matches = [...text.matchAll(/\[supervisor\] listening on http:\/\/localhost:(\d+)/g)];
  const port = matches.length > 0 ? Number(matches[matches.length - 1][1]) : NaN;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** The pid in the name of a `<key>.lock.d/<start-time>-<pid>` entry, or null. A copy of ENTRY_NAME_RE in sprint-lock.mjs. */
export function sprintLockEntryPid(name: string): number | null {
  const m = /^\d+-(\d+)$/.exec(name);
  return m ? Number(m[1]) : null;
}

/** "lock file <path>", or "lock files <path> and <path>" for an engine that has two. */
export function lockFilesText(lockFile: string): string {
  return `lock file${lockFile.includes(' and ') ? 's' : ''} ${lockFile}`;
}

export interface SprintLockFile {
  /** `<branch>__<member+member>`, as sprint-lock.mjs writes it. */
  key: string;
  lockFile: string;
  /** From the entry's name; null for a `<key>.lock` pidfile, whose content names the pid. */
  pid: number | null;
}

/**
 * Every sprint lock under `lockDir`: the entries of each `<key>.lock.d` and the
 * `<key>.lock` pidfiles. A running engine has one of each. `onDirError` gets the
 * error of a directory that cannot be listed, and that directory; unless it
 * throws, that directory is skipped.
 */
export function listSprintLocks(lockDir: string, readDir: (dir: string) => string[], onDirError: (err: unknown, dir: string) => void): SprintLockFile[] {
  const list = (dir: string): string[] => {
    try { return readDir(dir); } catch (err) { onDirError(err, dir); return []; }
  };
  return list(lockDir).flatMap((f): SprintLockFile[] => {
    const file = path.join(lockDir, f);
    if (f.endsWith('.lock')) return [{ key: f.slice(0, -'.lock'.length), lockFile: file, pid: null }];
    if (!f.endsWith('.lock.d')) return [];
    const key = f.slice(0, -'.lock.d'.length);
    return list(file).flatMap((name) => {
      const pid = sprintLockEntryPid(name);
      return pid === null ? [] : [{ key, lockFile: path.join(file, name), pid }];
    });
  });
}

/**
 * What fleet-se work is running for this OS user. Throws only on an
 * unexpected detection error (the caller then warns and proceeds).
 */
export async function detectRunningFleetSe(probes: FleetSeProbes = realFleetSeProbes, target?: FleetSeTarget): Promise<RunningFleetSe> {
  const sprints = new Map<number, RunningSprint>();
  const warnings: string[] = [];

  const lockDir = probes.lockDir();
  const locks = listSprintLocks(lockDir, probes.readDir, (err, dir) => {
    // One directory that cannot be listed (an engine that ends removes its own)
    // must not hide the other sprints.
    if (isEnoent(err)) return;
    if (dir === lockDir) throw err;
    warnings.push(`could not list the sprint lock directory ${dir}: ${(err as Error).message}`);
  });
  const probed = new Set<number>();
  for (const { lockFile: file, pid: entryPid } of locks) {
    let pid: number;
    try { pid = entryPid ?? parseInt(probes.readFile(file).trim(), 10); } catch (err) { if (isEnoent(err)) continue; throw err; }
    if (!Number.isInteger(pid) || pid <= 0 || pid === probes.selfPid() || !probes.isPidAlive(pid)) continue;
    if (probed.has(pid)) {
      // Its other lock file: a stale lock is only gone when both are deleted.
      const known = sprints.get(pid);
      if (known) known.lockFile += ` and ${file}`;
      continue;
    }
    probed.add(pid);
    const lockFile = file;
    const cmd = probes.commandLine(pid);
    if (cmd === null) {
      // It may have exited between the two probes: then it is a stale lock.
      if (!probes.isPidAlive(pid)) continue;
      // Fail closed: a live pid we cannot identify may be a sprint.
      sprints.set(pid, { pid, lockFile, unverified: true });
      continue;
    }
    // A stale lock whose pid was reused by an unrelated process.
    if (!isFleetSprintCommandLine(cmd)) continue;
    const owner = target ? commandLineOwner(cmd, target) : 'target';
    // Another install's sprint does not block this install.
    if (owner === 'other') continue;
    // A sprint that names no install path (an in-process `apra-fleet workflow
    // fleet-sprint` run) may be the target's own: fail closed.
    sprints.set(pid, owner === 'unknown' ? { pid, lockFile, unverified: true, unattributed: true } : { pid, lockFile });
  }

  let supervisor: RunningSupervisor | null = null;
  const moreSupervisors: RunningSupervisor[] = [];
  const registered = new Map((probes.registered?.() ?? []).map(r => [r.port, r.beadsDir]));
  const logged = loggedSupervisorPort(probes);
  const ports = new Set([DEFAULT_SUPERVISOR_PORT, ...(logged !== null ? [logged] : []), ...registered.keys()]);
  for (const port of ports) {
    if (supervisor && !registered.has(port)) continue;
    const health = await probes.getJson(`http://127.0.0.1:${port}/api/health`) as
      { status?: unknown; seams?: unknown; pid?: unknown } | null;
    if (!health || health.status !== 'ok' || typeof health.seams !== 'object' || health.seams === null) continue;
    if (typeof health.pid !== 'number' || !probes.isPidAlive(health.pid)) continue;
    let unverifiedSup = false;
    if (target) {
      const supCmd = probes.commandLine(health.pid);
      if (supCmd === null) unverifiedSup = true; // fail closed
      else {
        const owner = commandLineOwner(supCmd, target);
        if (owner === 'other') continue; // another install's supervisor
        if (owner === 'unknown') unverifiedSup = true; // names no install path: fail closed
      }
    }
    const registeredFor = registered.get(port);
    const sup: RunningSupervisor = { pid: health.pid, port, ...(unverifiedSup ? { unverified: true } : {}), ...(registeredFor !== undefined ? { registeredFor } : {}) };
    const first = supervisor === null;
    if (first) supervisor = sup; else moreSupervisors.push(sup);
    const list = await probes.getJson(`http://127.0.0.1:${port}/api/sprints`) as
      { sprints?: Array<{ sprintId?: unknown; childPid?: unknown }> } | null;
    for (const s of list?.sprints ?? []) {
      if (typeof s.childPid !== 'number' || !probes.isPidAlive(s.childPid)) continue;
      const sprintId = typeof s.sprintId === 'string' ? s.sprintId : undefined;
      // The supervisor naming this pid as its child verifies it as a sprint.
      const { unverified: _unverified, unattributed: _unattributed, ...prev } = sprints.get(s.childPid) ?? { pid: s.childPid };
      sprints.set(s.childPid, { ...prev, pid: s.childPid, sprintId, ...(first ? {} : { supervisorPort: port }) });
    }
  }

  return { supervisor, ...(moreSupervisors.length > 0 ? { moreSupervisors } : {}), sprints: [...sprints.values()], warnings };
}

/**
 * The args of the step-3 rerun line. When a live apra-fleet server is recorded
 * the rerun must carry --force (once), or the running-server check refuses the
 * copied command again; with no live server the args are unchanged.
 */
export function fleetSeRerunArgs(args: string[], liveServer: boolean): string[] {
  return liveServer && !args.includes('--force') ? [...args, '--force'] : args;
}

/** The refusal printed when fleet-se work is running. */
export function fleetSeRefusalText(found: RunningFleetSe, opts: {
  platform: NodeJS.Platform; rerunLines: string[]; ignoreLines: string[];
  /** Supervisor script to restart; defaults to the installed one. */
  serveScript?: string;
}): string {
  const serveScript = opts.serveScript ?? INSTALLED_SERVE_SCRIPT;
  const curl = opts.platform === 'win32' ? 'curl.exe' : 'curl';
  // The supervisor refuses a mutating request without a JSON content type
  // (cross-site request guard); the double-quoted header works unchanged in
  // cmd.exe, PowerShell and POSIX shells.
  const jsonHeader = '-H "Content-Type: application/json"';
  const sup = found.supervisor;
  const sups = [...(sup ? [sup] : []), ...(found.moreSupervisors ?? [])];
  const byHand = sups.filter(s => s.registeredFor === undefined);
  const base = sup ? `http://localhost:${sup.port}` : `http://localhost:${DEFAULT_SUPERVISOR_PORT}`;
  const running: string[] = [];
  for (const s of sups) running.push(`  - fleet-sprint supervisor${s.registeredFor === undefined ? '' : ` for ${s.registeredFor} (registered for auto-start)`}: pid ${s.pid}, http://localhost:${s.port}`);
  for (const s of found.sprints) {
    const what = s.sprintId ? `sprint ${s.sprintId}` : s.unverified ? 'possible fleet-sprint run' : 'fleet-sprint run';
    running.push(`  - ${what}: pid ${s.pid}${s.lockFile ? ` (${lockFilesText(s.lockFile)})` : ''}`);
    if (s.unverified && s.unattributed && !s.sprintId) {
      running.push(`      pid ${s.pid} is a fleet-sprint run whose command line names no install path, so it cannot`);
      running.push('      be ruled out as a sprint of this install. Stop it, or, if it belongs to another install,');
      running.push('      install anyway with the override below.');
    } else if (s.unverified && !s.sprintId) {
      running.push(`      pid ${s.pid} is alive but its command line could not be read, so it cannot be ruled out`);
      running.push('      as a sprint. Stop that process, or, if it is not a fleet-sprint (a stale lock whose pid');
      running.push(`      was reused), delete the ${lockFilesText(s.lockFile ?? '(none recorded)')} and re-run.`);
    }
  }
  const steps: string[] = [];
  if (found.sprints.length > 0) {
    steps.push('  1. Stop the running sprints or let them finish.');
    for (const s of found.sprints) {
      if (sup && s.sprintId) steps.push(`       ${curl} -X POST ${s.supervisorPort === undefined ? base : `http://localhost:${s.supervisorPort}`}/api/sprints/${s.sprintId}/stop ${jsonHeader}`);
    }
    if (found.sprints.some(s => !(sup && s.sprintId))) {
      steps.push('     A sprint started directly (apra-fleet workflow fleet-sprint) is stopped with Ctrl-C in its');
      steps.push('     console, or by ending its pid shown above. If that pid is not a fleet-sprint (a stale');
      steps.push('     lock whose pid was reused), delete the lock file instead.');
    }
    steps.push('     A sprint stopped by an older fleet (0.4.3 and earlier) keeps its dashboard child alive for');
    steps.push('     up to 300 seconds and holds its lock meanwhile, so this check keeps refusing until that');
    steps.push('     child exits: wait up to 5 minutes and re-run, or end the pid shown above.');
  } else {
    steps.push('  1. No sprint is running.');
  }
  steps.push(sup
    ? [`  2. Stop the supervisor${sups.length > 1 ? 's' : ''}:`, ...sups.map(s => `       ${curl} -X POST http://localhost:${s.port}/api/shutdown ${jsonHeader}`)].join('\n')
    : '  2. No supervisor is running.');
  steps.push('  3. Upgrade:');
  for (const l of opts.rerunLines) steps.push(`       ${l}`);
  if (byHand.length < sups.length) {
    steps.push('  4. Nothing to do for a supervisor registered for auto-start: the upgrade starts it again');
    steps.push(`     on the new version. Check it, then relaunch sprints: ${fleetCommand(['status'])}`);
  }
  if (byHand.length > 0 || !sup) steps.push(sup
    ? [
      `  ${byHand.length < sups.length ? '5. Restart the other supervisor' : '4. Restart the supervisor'} from your project folder (the one holding .beads), or add`,
      '     --beads-dir <project folder>, then relaunch sprints:',
      `       node "${serveScript}"`,
    ].join('\n')
    : '  4. Relaunch the sprints.');
  return [
    '',
    'Error: E-FLEET-SE-RUNNING: fleet-sprint work is running for this user. Installing now replaces',
    'the fleet server underneath it while it keeps running its old code; a supervisor or sprint',
    'started before the member access secret existed (0.4.3 and earlier) then fails every call',
    'with HTTP 401. Nothing was stopped or installed.',
    '',
    'Running:',
    ...running,
    '',
    'To upgrade safely:',
    ...steps,
    '',
    'To install anyway (the processes above will fail until restarted):',
    ...opts.ignoreLines.map(l => `    ${l}`),
    '',
  ].join('\n');
}
