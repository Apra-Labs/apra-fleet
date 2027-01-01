/**
 * CLI side of supervisor auto-start (`install --supervisor-autostart`,
 * `uninstall --supervisor-autostart`, and the `status` listing).
 *
 * The per-project OS service registration itself lives in
 * services/service-manager/supervisor-service.ts; this file is flag parsing,
 * the calls into it, the health wait and the text the operator reads. Every
 * side effect goes through the injectable deps bag so tests never touch a real
 * service manager, port or install.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WORKFLOWS_DIR } from './config.js';
import { fleetCommand } from './install-guard.js';
import { sprintsOfSupervisor, type DependentSprint } from './supervisor-sprints.js';
import { serverVersion } from '../version.js';
import {
  isRegisteredSupervisor, portIsOpen, readSupervisorHealth, SUPERVISOR_SERVE_SCRIPT, type SupervisorHealth,
} from '../services/service-manager/supervisor-identity.js';
import { missingSupervisorTools } from '../services/service-manager/supervisor-toolchain.js';
import { runningSupervisorsOf } from '../services/supervisor-service-cleanup.js';
import { processCommandLine } from '../utils/process-utils.js';
import {
  blockedLogPath, heldSupervisorLog, serviceStopCommand, registerSupervisorService, unregisterSupervisorService, querySupervisorService, resolveProjectDir,
  SCHEMAS_ENV, SUPERVISOR_DEFAULT_PORT, type SupervisorRegisterResult, type SupervisorPlatform,
} from '../services/service-manager/supervisor-service.js';
import { readSupervisorRegistry, type SupervisorServiceRecord } from '../services/service-manager/supervisor-registry.js';

export const SUPERVISOR_AUTOSTART_FLAG = '--supervisor-autostart';
export const SUPERVISOR_PORT_FLAG = '--supervisor-port';
export const BEADS_DIR_FLAG = '--beads-dir';

export interface SupervisorAutostartFlags {
  enabled: boolean;
  /** Absolute project directory (the folder that holds .beads); set when enabled. */
  beadsDir?: string;
  /** Explicit port; absent: the recorded one, else the service module's default. */
  port?: number;
}

/** Value of `--name <v>` or `--name=<v>`; `missing` when the flag is there without a usable value. */
function flagValue(args: readonly string[], name: string): { present: boolean; value?: string } {
  const eq = args.find(a => a.startsWith(`${name}=`));
  if (eq !== undefined) {
    const v = eq.slice(name.length + 1);
    return { present: true, value: v === '' ? undefined : v };
  }
  const i = args.indexOf(name);
  if (i < 0) return { present: false };
  const v = args[i + 1];
  return { present: true, value: v === undefined || v.startsWith('-') ? undefined : v };
}

export interface ParseDeps {
  /** Whether `<dir>/.beads` is a directory. */
  hasBeadsDir(projectDir: string): boolean;
  cwd(): string;
  platform: SupervisorPlatform;
}

export function defaultParseDeps(): ParseDeps {
  return {
    hasBeadsDir: (d) => { try { return fs.statSync(path.join(d, '.beads')).isDirectory(); } catch { return false; } },
    cwd: () => process.cwd(),
    platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
  };
}

/**
 * Parse and validate the auto-start flags of install or uninstall. Returns
 * `{ error }` for a combination that makes no sense, before anything is
 * written. With no auto-start flag at all it returns `{ flags: { enabled: false } }`.
 * `requireBeadsDirExists` (install) checks for a .beads directory; uninstall
 * accepts a project that has since been deleted.
 */
export function parseSupervisorAutostartFlags(
  args: readonly string[], command: 'install' | 'uninstall', requireBeadsDirExists: boolean, depsOverride: Partial<ParseDeps> = {},
): { flags: SupervisorAutostartFlags } | { error: string } {
  const deps = { ...defaultParseDeps(), ...depsOverride };
  const enabled = args.includes(SUPERVISOR_AUTOSTART_FLAG);
  const dir = flagValue(args, BEADS_DIR_FLAG);
  const port = flagValue(args, SUPERVISOR_PORT_FLAG);
  if (!enabled) {
    if (dir.present) return { error: `${BEADS_DIR_FLAG} is only valid with ${SUPERVISOR_AUTOSTART_FLAG}. Nothing was done.` };
    if (port.present) return { error: `${SUPERVISOR_PORT_FLAG} is only valid with ${SUPERVISOR_AUTOSTART_FLAG}. Nothing was done.` };
    return { flags: { enabled: false } };
  }
  if (!dir.present || dir.value === undefined) {
    return { error: `${SUPERVISOR_AUTOSTART_FLAG} needs ${BEADS_DIR_FLAG} <project dir>: the project whose supervisor to ${command === 'install' ? 'register' : 'de-register'}. Nothing was done.` };
  }
  let portNumber: number | undefined;
  if (port.present) {
    if (command === 'uninstall') return { error: `${SUPERVISOR_PORT_FLAG} is only valid with install ${SUPERVISOR_AUTOSTART_FLAG}. Nothing was done.` };
    const n = port.value === undefined || !/^\d+$/.test(port.value) ? NaN : Number(port.value);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      return { error: `${SUPERVISOR_PORT_FLAG} needs a TCP port number (1-65535), got ${JSON.stringify(port.value ?? '')}. Nothing was done.` };
    }
    portNumber = n;
  }
  const api = deps.platform === 'win32' ? path.win32 : path.posix;
  const projectDir = resolveProjectDir(api.resolve(deps.cwd(), dir.value), deps.platform, false);
  if (requireBeadsDirExists && !deps.hasBeadsDir(projectDir)) {
    return { error: `${JSON.stringify(projectDir)} has no .beads directory, so it is not a beads project. Pass ${BEADS_DIR_FLAG} with the project folder (or its .beads directory). Nothing was written.` };
  }
  return { flags: { enabled: true, beadsDir: projectDir, port: portNumber } };
}

/** The command that registers (or starts again) one project's supervisor. */
export function registerCommand(dir: string, port?: number): string {
  return fleetCommand(['install', SUPERVISOR_AUTOSTART_FLAG, BEADS_DIR_FLAG, dir, ...(port === undefined ? [] : [SUPERVISOR_PORT_FLAG, String(port)])]);
}

function postCommand(port: number, route: string): string {
  return `${process.platform === 'win32' ? 'curl.exe' : 'curl'} -X POST http://127.0.0.1:${port}/api/${route} -H "Content-Type: application/json"`;
}

export function shutdownCommand(port: number): string {
  return postCommand(port, 'shutdown');
}

/** The apra-fleet version whose fleet-sprint is installed, or null. */
function installedFleetSprintVersion(): string | null {
  try {
    if (!fs.existsSync(SUPERVISOR_SERVE_SCRIPT)) return null;
    const v = (JSON.parse(fs.readFileSync(path.join(WORKFLOWS_DIR, '.installed.json'), 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' ? v : null;
  } catch { return null; }
}

/**
 * True when install only has to register a supervisor: the auto-start flags are
 * the only ones given and this very version is installed already. Any other
 * flag, or another version, asks for a real install.
 */
export function isRegistrationOnly(args: readonly string[], installedVersion: () => string | null = installedFleetSprintVersion): boolean {
  const rest = args.filter((a, i) => a !== SUPERVISOR_AUTOSTART_FLAG
    && ![BEADS_DIR_FLAG, SUPERVISOR_PORT_FLAG].some(f => a === f || a.startsWith(`${f}=`) || args[i - 1] === f));
  return rest.length === 0 && installedVersion() === serverVersion;
}

export interface AutostartDeps {
  register(beadsDir: string, params: { port?: number; running?: boolean }): Promise<SupervisorRegisterResult>;
  unregister(beadsDir: string): Promise<{ removed: boolean; instance: string }>;
  /** The recorded registration for a project, if any. */
  findRecord(beadsDir: string): Promise<SupervisorServiceRecord | undefined>;
  records(): SupervisorServiceRecord[];
  /** The port of the project's service when no record says it; null: it runs, but on which port cannot be told. */
  definedPort(beadsDir: string): Promise<number | null | undefined>;
  /** Windows: the supervisors that still hold the project's service log (none found: runs is empty), or null. */
  logHolders(beadsDir: string): Promise<{ log: string; runs: { pid: number; port: number }[] } | null>;
  /** The service manager's command that stops the project's supervisor. */
  stopCommand(beadsDir: string): string;
  /** The live sprints that use the supervisor on the port; throws when that cannot be told. */
  liveSprints(port: number): Promise<DependentSprint[]>;
  /** What answers GET /api/health on the port, or null. */
  health(port: number): Promise<SupervisorHealth | null>;
  /** Anything at all accepts connections on the port. */
  portOpen(port: number): Promise<boolean>;
  /** The pid the service manager gives for the project's service, when it gives one. */
  servicePid(beadsDir: string): Promise<number | undefined>;
  commandLine(pid: number): string | null;
  /** Launch the supervisor directly (macOS with no GUI login domain). */
  startDirect(reg: SupervisorRegisterResult): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Upper bound of the health wait. */
  healthWaitMs: number;
  pollMs: number;
}

/**
 * Launch the supervisor detached with what its definition runs, so it outlives
 * the installer. Its output goes to the log the definition names.
 */
export async function startSupervisorDirect(reg: SupervisorRegisterResult): Promise<void> {
  fs.mkdirSync(path.dirname(reg.logPath), { recursive: true });
  const log = fs.openSync(reg.logPath, 'a');
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(reg.argv[0], reg.argv.slice(1), {
        cwd: reg.projectDir, detached: true, stdio: ['ignore', log, log], windowsHide: true,
        env: { ...process.env, PATH: reg.servicePath, [SCHEMAS_ENV]: process.env[SCHEMAS_ENV] || reg.schemasDir },
      });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  } finally { fs.closeSync(log); }
}

/**
 * The supervisor binds its port only after it has reached the fleet server,
 * which it may have to start first (APRA_FLEET_AUTOSTART_TIMEOUT_MS, 45 s by
 * default). The same bound as serve.mjs --detach uses (detach.mjs).
 */
export function supervisorStartWaitMs(env: Record<string, string | undefined> = process.env): number {
  return (Number(env.APRA_FLEET_AUTOSTART_TIMEOUT_MS) || 45_000) + 30_000;
}

export function defaultAutostartDeps(): AutostartDeps {
  return {
    register: (d, p) => registerSupervisorService(d, p),
    unregister: (d) => unregisterSupervisorService(d),
    findRecord: async (d) => (await querySupervisorService(d)).record,
    records: () => readSupervisorRegistry(),
    definedPort: async (d) => { const q = await querySupervisorService(d); return q.definedPort ?? (q.running ? null : undefined); },
    logHolders: async (d) => {
      // One that was just stopped gives the log free in a moment.
      for (const end = Date.now() + 5_000; ;) {
        const log = heldSupervisorLog(d);
        if (log === null) return null;
        let runs: { pid: number; port: number }[] = [];
        try { runs = runningSupervisorsOf(d); } catch { /* the text then names the log */ }
        if (runs.length > 0 || Date.now() >= end) return { log, runs };
        await new Promise(r => setTimeout(r, 300));
      }
    },
    stopCommand: (d) => serviceStopCommand(d),
    liveSprints: (port) => sprintsOfSupervisor(port),
    health: (port) => readSupervisorHealth(port),
    portOpen: (port) => portIsOpen(port),
    servicePid: async (d) => (await querySupervisorService(d)).pid,
    commandLine: (pid) => processCommandLine(pid),
    startDirect: startSupervisorDirect,
    sleep: (ms) => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now(),
    healthWaitMs: supervisorStartWaitMs(),
    pollMs: 500,
  };
}

/** Who answers on the port: 'ours' is the registered supervisor itself. */
async function whoAnswers(dir: string, port: number, deps: AutostartDeps): Promise<{ who: 'nobody' | 'ours' | 'other'; health?: SupervisorHealth; /** It is the service manager's own process. */ service?: boolean }> {
  const health = await deps.health(port);
  if (!health) return { who: 'nobody' };
  const slot = { projectDir: dir, port };
  // The service's own process, or, when it was not the service manager that started it, its exact command line.
  const servicePid = await deps.servicePid(dir).catch(() => undefined);
  const ours = (servicePid !== undefined && isRegisteredSupervisor(health, { ...slot, servicePid }))
    || (servicePid === undefined && isRegisteredSupervisor(health, slot, { commandLine: deps.commandLine }));
  return { who: ours ? 'ours' : 'other', health, service: ours && servicePid !== undefined };
}

function otherSupervisorText(port: number, h: SupervisorHealth | undefined): string {
  return h
    ? `another supervisor${h.pid === undefined ? '' : ` (pid ${h.pid})`}${h.beadsDir ? ` for ${h.beadsDir}` : ''} answers on port ${port}. Stop it (${shutdownCommand(port)}) or pass another ${SUPERVISOR_PORT_FLAG}`
    : `another program uses port ${port}. Stop it or pass another ${SUPERVISOR_PORT_FLAG}`;
}

/** The port the project's supervisor is registered on now, if it is registered. */
async function registeredPort(dir: string, record: SupervisorServiceRecord | undefined, deps: AutostartDeps): Promise<number | null | undefined> {
  return record?.port ?? await deps.definedPort(dir).catch(() => undefined);
}

const notRegisteredRefusal = (dir: string, why: string) => (
  { error: `Error: ${why}`, line: `\n  Supervisor:  NOT registered for ${dir} (see the error above)` });

/** Windows: a de-registered supervisor runs on outside Task Scheduler, and a second one could not open the log they share. */
async function heldLogRefusal(dir: string, record: SupervisorServiceRecord | undefined, deps: AutostartDeps): Promise<{ error: string; line: string } | null> {
  const held = record ? null : await deps.logHolders(dir);
  if (!held) return null;
  return notRegisteredRefusal(dir, [
    `a supervisor of ${dir} that was registered before still runs${held.runs.map(r => ` (pid ${r.pid}, port ${r.port})`).join(',')}, so another one cannot be registered. Nothing was changed.`,
    ...(held.runs.length > 0
      ? ['Once its sprints are done, stop it, then run the command again. To stop it:', ...held.runs.map(r => `  ${shutdownCommand(r.port)}`)]
      : [`Its process was not found, but something holds ${held.log}. End the process that has this file open, then run the command again.`]),
  ].join('\n'));
}

/**
 * Why the project's supervisor may not move to the port asked for, or null. A
 * running sprint keeps the supervisor address it got at launch, so a move would
 * make it fail at its next beads push.
 */
export async function supervisorPortChangeRefusal(
  flags: SupervisorAutostartFlags, depsOverride: Partial<AutostartDeps> = {},
): Promise<{ error: string; line: string } | null> {
  const deps = { ...defaultAutostartDeps(), ...depsOverride };
  const dir = flags.beadsDir!;
  const record = await deps.findRecord(dir).catch(() => undefined);
  const held = await heldLogRefusal(dir, record, deps);
  if (held) return held;
  const from = await registeredPort(dir, record, deps);
  if (from === null) {
    const pid = await deps.servicePid(dir).catch(() => undefined);
    return notRegisteredRefusal(dir, [
      `the supervisor of ${dir} runs without a registration${pid === undefined ? '' : ` (pid ${pid})`}, and its port cannot be read, so a new registration could take it away from its running sprints. Nothing was changed.`,
      'Once its sprints are done, stop it, then run the command again. To stop it:',
      `  ${pid === undefined || process.platform === 'win32' ? deps.stopCommand(dir) : `kill ${pid}`}`,
    ].join('\n'));
  }
  if (flags.port === undefined || from === undefined || flags.port === from) return null;
  const { who } = await whoAnswers(record?.beadsDir ?? dir, from, deps);
  // Another supervisor has the old address: the sprints that use it are not affected.
  if (who === 'other') return null;
  const refused = (why: string) => ({
    error: `Error: the supervisor port of ${dir} was not changed from ${from} to ${flags.port}: ${why}\nNothing was changed. To keep port ${from}, leave out ${SUPERVISOR_PORT_FLAG}.`,
    line: `\n  Supervisor:  NOT changed for ${dir}: ${record ? 'still registered' : 'its service is still'} on port ${from} (see the error above)`,
  });
  let live: DependentSprint[];
  try { live = await deps.liveSprints(from); } catch (err) {
    return refused(`it cannot be told whether its sprints are running (${(err as Error).message}), and a running sprint would lose its supervisor. Fix that, or wait until no sprint runs, then run the command again.`);
  }
  if (live.length === 0) return null;
  return refused([
    'its running sprints use the supervisor at the old port and would fail at their next beads push:',
    ...live.map(s => `  - ${s.id} (pid ${s.pid})`),
    'Let them finish or stop them, then run the command again. A sprint that has ended counts until its process exits, up to 5 minutes later.',
    ...(who === 'ours' ? ['To stop them:', ...live.map(s => (s.listed ? `  ${postCommand(from, `sprints/${encodeURIComponent(s.id)}/stop`)}`
      : `  ${s.id}: the supervisor does not list it, so end its process (pid ${s.pid})`))]
      : [`The supervisor is not running. To stop them, start it first: ${registerCommand(dir)}`]),
  ].join('\n'));
}

export interface InstallAutostartOutcome {
  ok: boolean;
  /** The registration moved to another port (refused while sprints run). */
  moved?: boolean;
  /** The project's running supervisor was replaced, because its registration changed. */
  restarted?: boolean;
  /** The `Supervisor:` summary line (leading newline and indentation included). */
  line: string;
  /** Messages for stderr: the typed error text or the health failure. */
  errors: string[];
  /** Messages for stdout. */
  notes: string[];
}

/** Register the project's supervisor, start it and confirm that it is the one answering on its port. */
export async function installSupervisorAutostart(
  flags: SupervisorAutostartFlags, depsOverride: Partial<AutostartDeps> = {},
): Promise<InstallAutostartOutcome> {
  const deps = { ...defaultAutostartDeps(), ...depsOverride };
  const dir = flags.beadsDir!;
  const notes: string[] = [];
  const notRegistered = (msg: string): InstallAutostartOutcome => (
    { ok: false, line: `\n  Supervisor:  NOT registered for ${dir} (see the error above)`, errors: [`Error: supervisor auto-start was not registered: ${msg}`], notes });
  let result: SupervisorRegisterResult;
  let moved = false;
  try {
    const record = await deps.findRecord(dir).catch(() => undefined);
    const from = await registeredPort(dir, record, deps);
    const wanted = flags.port ?? from ?? SUPERVISOR_DEFAULT_PORT;
    // Said first: the process on the port may be the one that was de-registered.
    const held = await heldLogRefusal(dir, record, deps);
    if (held) return { ok: false, line: held.line, errors: [held.error], notes };
    // The supervisor has no fallback port: with the port taken it would exit at
    // once while the other program keeps answering. A port that another project
    // has registered is refused by register itself, which names that project.
    const before = await whoAnswers(record?.beadsDir ?? dir, wanted, deps);
    const claimed = deps.records().some(r => r.port === wanted && r.instance !== record?.instance);
    // Without a record, one started by hand holds the port. One that the service
    // manager still runs after a de-registration is replaced by the registration.
    if (!record && before.who === 'ours' && !before.service) before.who = 'other';
    if (!claimed && (before.who === 'other' || (before.who === 'nobody' && await deps.portOpen(wanted)))) {
      return notRegistered(`${otherSupervisorText(wanted, before.health)}, then run the command again.`);
    }
    const refusal = await supervisorPortChangeRefusal(flags, deps);
    if (refusal) return { ok: false, line: refusal.line, errors: [refusal.error], notes };
    moved = typeof from === 'number' && from !== wanted;
    // A lost record must not move the supervisor to the default port.
    result = await deps.register(dir, { port: flags.port ?? (record ? undefined : from ?? undefined), ...(before.who === 'ours' ? { running: true } : {}) });
  } catch (err) {
    const failed = notRegistered((err as Error).message);
    if ((err as { previousRestored?: boolean }).previousRestored) {
      failed.line = `\n  Supervisor:  NOT changed for ${dir}: the previous registration is back in place (see the error above)`;
    }
    return failed;
  }
  const who = `${dir} (instance ${result.instance}, port ${result.port})`;
  if (result.status === 'awaits-login') {
    notes.push(`Note: nobody is logged in at the screen, so launchd cannot load ${result.name} yet: it loads at the next login. Starting the supervisor directly now instead; to start it again later: ${registerCommand(dir)}`);
    try {
      await deps.startDirect(result);
    } catch (err) {
      return { ok: false, line: `\n  Supervisor:  registered for ${who}, loads at next login; NOT started now`,
        errors: [`Error: the supervisor is registered but could not be started now: ${(err as Error).message}`], notes };
    }
  }
  const deadline = deps.now() + deps.healthWaitMs;
  let answer = await whoAnswers(result.projectDir, result.port, deps);
  // A supervisor that is being replaced may still answer for a moment.
  const otherUntil = Math.min(deadline, deps.now() + 5_000);
  while (answer.who !== 'ours' && deps.now() < (answer.who === 'nobody' ? deadline : otherUntil)) {
    await deps.sleep(deps.pollMs);
    answer = await whoAnswers(result.projectDir, result.port, deps);
  }
  if (answer.who === 'other') {
    return { ok: false, line: `\n  Supervisor:  registered for ${who}, but another process answers on its port`,
      errors: [`Error: the supervisor for ${dir} is registered but is not the one running: ${otherSupervisorText(result.port, answer.health)}, then run: ${registerCommand(dir)}`], notes };
  }
  if (answer.who === 'nobody') {
    const blocked = blockedLogPath(result.logPath);
    const log = process.platform === 'linux' ? `journalctl --user -u ${result.name}`
      : process.platform === 'win32' && fs.existsSync(blocked) ? blocked : result.logPath;
    return { ok: false, line: `\n  Supervisor:  registered for ${who}, but NOT answering /api/health`,
      errors: [`Error: the supervisor for ${dir} was registered but did not answer GET http://127.0.0.1:${result.port}/api/health within ${Math.round(deps.healthWaitMs / 1000)}s. Check its log (${log}, and logs/supervisor.log in the supervisor data directory), then run: ${registerCommand(dir)}`], notes };
  }
  if (answer.health?.beadsWarning) notes.push(`Note: the supervisor for ${dir} reports: ${answer.health.beadsWarning}`);
  const state = result.status === 'unchanged' ? 'already registered' : result.status === 'awaits-login' ? 'started now, loads at next login' : 'registered and running';
  return { ok: true, restarted: result.restarted, moved, line: `\n  Supervisor:  ${who} -- ${state}`, errors: [], notes };
}

/** install with only the auto-start flags, on a machine where this version is installed. Returns the exit code. */
export async function runRegistrationOnly(flags: SupervisorAutostartFlags, depsOverride: Partial<AutostartDeps> = {}): Promise<number> {
  const outcome = await installSupervisorAutostart(flags, depsOverride);
  for (const n of outcome.notes) console.log(n);
  for (const e of outcome.errors) console.error(e);
  const done = !outcome.ok ? 'nothing was reinstalled.'
    : outcome.restarted ? `nothing was reinstalled. This project's supervisor was restarted, because its registration changed; ${outcome.moved ? 'no sprint of it was running' : 'its running sprints go on'}.`
      : 'nothing was reinstalled or stopped.';
  console.log(`Apra Fleet ${serverVersion} is already installed; ${done}${outcome.line}\n`);
  return outcome.ok ? 0 : 1;
}

/**
 * After an install: start every registered supervisor again on the new files
 * (they had to be stopped for it), and renew its definition. One that was left
 * running (--ignore-running-sprints) is not touched: its sprints need it.
 */
export async function restartRegisteredSupervisors(
  except?: string, depsOverride: Partial<AutostartDeps> = {},
): Promise<{ lines: string[]; warnings: string[] }> {
  const deps = { ...defaultAutostartDeps(), ...depsOverride };
  const lines: string[] = [];
  const warnings: string[] = [];
  const records = deps.records();
  const done = except !== undefined && records.length > 0 ? await deps.findRecord(except).catch(() => undefined) : undefined;
  for (const r of records) {
    if (r.instance === done?.instance) continue;
    if ((await whoAnswers(r.beadsDir, r.port, deps)).who === 'ours') {
      lines.push(`\n  Supervisor:  ${r.beadsDir} (instance ${r.instance}, port ${r.port}) -- still running the previous version`);
      warnings.push(`WARNING: the supervisor for ${r.beadsDir} was left running, so it still runs the previous version. When its sprints are done, stop it (${shutdownCommand(r.port)}) and start it again: ${registerCommand(r.beadsDir)}`);
      continue;
    }
    const o = await installSupervisorAutostart({ enabled: true, beadsDir: r.beadsDir, port: r.port }, depsOverride);
    lines.push(o.line);
    for (const n of o.notes) console.log(n);
    if (!o.ok) warnings.push(`${o.errors.join('\n')}\nIt was registered before this install. If the project is gone, remove the registration: ${fleetCommand(['uninstall', SUPERVISOR_AUTOSTART_FLAG, BEADS_DIR_FLAG, r.beadsDir])}`);
  }
  return { lines, warnings };
}

export interface UninstallAutostartOutcome { exitCode: number; out: string[]; err: string[] }

/** De-register one project's supervisor; the running supervisor is left alone. */
export async function uninstallSupervisorAutostart(
  flags: SupervisorAutostartFlags, opts: { dryRun?: boolean } = {}, depsOverride: Partial<AutostartDeps> = {},
): Promise<UninstallAutostartOutcome> {
  const deps = { ...defaultAutostartDeps(), ...depsOverride };
  const dir = flags.beadsDir!;
  let record: SupervisorServiceRecord | undefined;
  try { record = await deps.findRecord(dir); } catch (err) {
    return { exitCode: 1, out: [], err: [`Error: could not look up the supervisor registration for ${dir}: ${(err as Error).message}`] };
  }
  if (opts.dryRun) {
    return { exitCode: 0, out: [record ? `  [dry-run] would remove the supervisor auto-start registration ${record.instance} for ${dir}` : `  [dry-run] no supervisor auto-start registration is recorded for ${dir}`], err: [] };
  }
  let removed: { removed: boolean; instance: string };
  try { removed = await deps.unregister(dir); } catch (err) {
    return { exitCode: 1, out: [], err: [`Error: supervisor auto-start was not removed: ${(err as Error).message}`] };
  }
  if (!removed.removed && !record) {
    return { exitCode: 0, out: [`No supervisor auto-start registration is recorded for ${dir}; nothing to remove.`], err: [] };
  }
  const port = record?.port ?? SUPERVISOR_DEFAULT_PORT;
  return {
    exitCode: 0,
    out: [
      `Removed the supervisor auto-start registration ${removed.instance} for ${dir}.`,
      `The supervisor itself keeps running until it exits. To stop it: ${shutdownCommand(port)}`,
    ],
    err: [],
  };
}

/** The `apra-fleet status` lines for every recorded registration (none when nothing is recorded). */
export async function supervisorAutostartStatusLines(depsOverride: Partial<AutostartDeps> = {}): Promise<string[]> {
  const deps = { ...defaultAutostartDeps(), ...depsOverride };
  let records: SupervisorServiceRecord[];
  try { records = deps.records(); } catch { return []; }
  if (records.length === 0) return [];
  const lines = ['  Supervisor auto-start:'];
  for (const r of records) {
    const { who } = await whoAnswers(r.beadsDir, r.port, deps).catch(() => ({ who: 'nobody' as const }));
    const health = who === 'ours' ? 'ok' : who === 'other' ? 'another process answers on this port' : 'not answering';
    lines.push(`    ${r.beadsDir}  instance ${r.instance}  port ${r.port}  health: ${health}`);
    const gone = missingSupervisorTools(r);
    if (gone.length > 0) lines.push(`      ${gone.join(' and ')} ${gone.length > 1 ? 'are' : 'is'} missing, so it cannot start again. Install what is missing if needed, then run: ${registerCommand(r.beadsDir)}`);
    else if (who === 'nobody') lines.push(`      To start it: ${registerCommand(r.beadsDir)}`);
  }
  return lines;
}
