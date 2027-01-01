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
import { BIN_DIR } from './config.js';
import {
  registerSupervisorService, unregisterSupervisorService, querySupervisorService, resolveProjectDir,
  SUPERVISOR_DEFAULT_PORT, type SupervisorRegisterResult, type SupervisorPlatform,
} from '../services/service-manager/supervisor-service.js';
import { readSupervisorRegistry, type SupervisorServiceRecord } from '../services/service-manager/supervisor-registry.js';

export const SUPERVISOR_AUTOSTART_FLAG = '--supervisor-autostart';
export const SUPERVISOR_PORT_FLAG = '--supervisor-port';
export const BEADS_DIR_FLAG = '--beads-dir';

export interface SupervisorAutostartFlags {
  enabled: boolean;
  /** Absolute project directory (the folder that holds .beads); set when enabled. */
  beadsDir?: string;
  /** Explicit port; the service module applies its default when absent. */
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

export interface AutostartDeps {
  register(beadsDir: string, params: { port?: number }): Promise<SupervisorRegisterResult>;
  unregister(beadsDir: string): Promise<{ removed: boolean; instance: string }>;
  /** The recorded registration for a project, if any. */
  findRecord(beadsDir: string): Promise<SupervisorServiceRecord | undefined>;
  records(): SupervisorServiceRecord[];
  /** GET /api/health on the port answers ok. */
  healthOk(port: number): Promise<boolean>;
  /** Launch the supervisor directly (macOS with no GUI login domain). */
  startDirect(beadsDir: string, port: number): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Upper bound of the health wait. */
  healthWaitMs: number;
  pollMs: number;
}

export async function probeSupervisorHealth(port: number, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal });
    if (!res.ok) return false;
    try {
      const body = await res.json() as { status?: unknown };
      return body?.status === undefined || body.status === 'ok';
    } catch { return true; }
  } catch {
    return false;
  } finally {
    clearTimeout(tid);
  }
}

/** Launch BIN_DIR/apra-fleet supervisor detached, so it outlives the installer. */
export async function startSupervisorDirect(beadsDir: string, port: number): Promise<void> {
  const binary = path.join(BIN_DIR, process.platform === 'win32' ? 'apra-fleet.exe' : 'apra-fleet');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, ['supervisor', BEADS_DIR_FLAG, beadsDir, '--port', String(port)], {
      cwd: beadsDir, detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

export function defaultAutostartDeps(): AutostartDeps {
  return {
    register: (d, p) => registerSupervisorService(d, p),
    unregister: (d) => unregisterSupervisorService(d),
    findRecord: async (d) => (await querySupervisorService(d)).record,
    records: () => readSupervisorRegistry(),
    healthOk: (port) => probeSupervisorHealth(port),
    startDirect: startSupervisorDirect,
    sleep: (ms) => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now(),
    healthWaitMs: 30_000,
    pollMs: 500,
  };
}

async function waitForHealth(port: number, deps: AutostartDeps): Promise<boolean> {
  const deadline = deps.now() + deps.healthWaitMs;
  for (;;) {
    if (await deps.healthOk(port)) return true;
    if (deps.now() >= deadline) return false;
    await deps.sleep(deps.pollMs);
  }
}

export interface InstallAutostartOutcome {
  ok: boolean;
  /** The `Supervisor:` summary line (leading newline and indentation included). */
  line: string;
  /** Messages for stderr: the typed error text or the health failure. */
  errors: string[];
  /** Messages for stdout. */
  notes: string[];
}

/** Register the project's supervisor, start it and confirm it answers /api/health. */
export async function installSupervisorAutostart(
  flags: SupervisorAutostartFlags, depsOverride: Partial<AutostartDeps> = {},
): Promise<InstallAutostartOutcome> {
  const deps = { ...defaultAutostartDeps(), ...depsOverride };
  const dir = flags.beadsDir!;
  const notes: string[] = [];
  let result: SupervisorRegisterResult;
  try {
    result = await deps.register(dir, { port: flags.port });
  } catch (err) {
    const msg = (err as Error).message;
    return { ok: false, line: `\n  Supervisor:  NOT registered for ${dir} (see the error above)`, errors: [`Error: supervisor auto-start was not registered: ${msg}`], notes };
  }
  const who = `${dir} (instance ${result.instance}, port ${result.port})`;
  if (result.status === 'awaits-login') {
    notes.push(`Note: nobody is logged in at the screen, so launchd cannot load ${result.name} yet: it loads at the next login. Starting the supervisor directly now instead; to start it by hand later: apra-fleet supervisor --beads-dir ${dir} --port ${result.port}`);
    try {
      await deps.startDirect(dir, result.port);
    } catch (err) {
      return { ok: false, line: `\n  Supervisor:  registered for ${who}, loads at next login; NOT started now`,
        errors: [`Error: the supervisor is registered but could not be started now: ${(err as Error).message}`], notes };
    }
  }
  const answering = await waitForHealth(result.port, deps);
  if (!answering) {
    return { ok: false, line: `\n  Supervisor:  registered for ${who}, but NOT answering /api/health`,
      errors: [`Error: the supervisor for ${dir} was registered but did not answer GET http://127.0.0.1:${result.port}/api/health within ${Math.round(deps.healthWaitMs / 1000)}s. Check its log under the supervisor data directory (logs/supervisor.log), or run: apra-fleet supervisor --beads-dir ${dir} --port ${result.port}`], notes };
  }
  const state = result.status === 'unchanged' ? 'already registered' : result.status === 'awaits-login' ? 'started now, loads at next login' : 'registered and running';
  return { ok: true, line: `\n  Supervisor:  ${who} -- ${state}`, errors: [], notes };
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
      `The supervisor itself keeps running until it exits. To stop it: POST http://127.0.0.1:${port}/api/shutdown (e.g. curl -X POST http://127.0.0.1:${port}/api/shutdown).`,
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
    const ok = await deps.healthOk(r.port).catch(() => false);
    lines.push(`    ${r.beadsDir}  instance ${r.instance}  port ${r.port}  health: ${ok ? 'ok' : 'not answering'}`);
  }
  return lines;
}
