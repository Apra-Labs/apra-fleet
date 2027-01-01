/**
 * Which process answers on a registered supervisor's port, and how that one
 * supervisor is stopped. Anything can listen on a port, so an answer counts
 * only when it comes from the service's own process, or from one whose command
 * line runs the installed serve.mjs for this project on this port.
 */
import net from 'node:net';
import path from 'node:path';
import { WORKFLOWS_DIR } from '../../cli/config.js';
import { isPidAlive, processCommandLine } from '../../utils/process-utils.js';

/** The installed supervisor entry point. */
export const SUPERVISOR_SERVE_SCRIPT = path.join(WORKFLOWS_DIR, 'fleet-sprint', 'bin', 'serve.mjs');

/** What the supervisor is started with after serve.mjs. Foreground: on a console serve.mjs would detach. */
export function supervisorServeArgs(projectDir: string, port: number): string[] {
  return ['--foreground', '--beads-dir', projectDir, '--port', String(port)];
}

export interface SupervisorHealth { pid?: number; beadsDir?: string; beadsWarning?: string }

/** GET /api/health of a supervisor on `port`; null when nothing answers it. */
export async function readSupervisorHealth(port: number, timeoutMs = 1500): Promise<SupervisorHealth | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const b = await res.json() as { status?: unknown; pid?: unknown; beads?: { dir?: unknown } | null; beadsWarning?: unknown } | null;
    if (b?.status !== 'ok') return null;
    return {
      ...(typeof b.pid === 'number' ? { pid: b.pid } : {}),
      ...(typeof b.beads?.dir === 'string' ? { beadsDir: b.beads.dir } : {}),
      ...(typeof b.beadsWarning === 'string' ? { beadsWarning: b.beadsWarning } : {}),
    };
  } catch {
    return null;
  }
}

/** True when something accepts connections on the loopback port, whatever it speaks. */
export function portIsOpen(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.connect({ port, host: '127.0.0.1' });
    const done = (open: boolean) => { s.destroy(); resolve(open); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export interface SupervisorSlot { projectDir: string; port: number; /** The service manager's pid, when it gives one. */ servicePid?: number }

function comparable(s: string, platform: NodeJS.Platform): string {
  const t = s.replace(/"/g, '');
  return platform === 'win32' ? t.replace(/\//g, '\\').toLowerCase() : t;
}

/** Whether the process that gave `health` is the supervisor registered in `slot`. */
export function isRegisteredSupervisor(
  health: SupervisorHealth, slot: SupervisorSlot,
  opts: { commandLine?: (pid: number) => string | null; platform?: NodeJS.Platform; serveScript?: string } = {},
): boolean {
  const platform = opts.platform ?? process.platform;
  if (health.pid === undefined) return false;
  if (slot.servicePid !== undefined) return slot.servicePid === health.pid;
  const cmd = (opts.commandLine ?? processCommandLine)(health.pid);
  const norm = (s: string) => comparable(s, platform);
  if (cmd !== null) {
    return `${norm(cmd)} `.includes(`${norm(`${opts.serveScript ?? SUPERVISOR_SERVE_SCRIPT} ${supervisorServeArgs(slot.projectDir, slot.port).join(' ')}`)} `);
  }
  // The command line cannot be read: the beads folder it reports is the next best evidence.
  return health.beadsDir !== undefined && [slot.projectDir, path.join(slot.projectDir, '.beads')].map(norm).includes(norm(health.beadsDir));
}

export type StopSupervisorOutcome = 'stopped' | 'not-running' | 'not-ours' | 'failed';

/**
 * Stop the registered supervisor on its port and wait for its process to end.
 * Only that one process is ever ended, so the sprints it started keep running.
 */
export async function stopRegisteredSupervisor(slot: SupervisorSlot, opts: {
  health?: (port: number) => Promise<SupervisorHealth | null>; commandLine?: (pid: number) => string | null; waitMs?: number;
} = {}): Promise<StopSupervisorOutcome> {
  const health = await (opts.health ?? readSupervisorHealth)(slot.port);
  if (!health) return 'not-running';
  if (!isRegisteredSupervisor(health, slot, { commandLine: opts.commandLine })) return 'not-ours';
  const pid = health.pid!;
  const gone = async (ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; ;) {
      if (!isPidAlive(pid)) {
        // Windows reports the process as gone a moment before its port is free.
        for (let i = 0; i < 10 && await portIsOpen(slot.port, 500); i++) await new Promise(r => setTimeout(r, 100));
        return true;
      }
      if (Date.now() >= end) return false;
      await new Promise(r => setTimeout(r, 200));
    }
  };
  try {
    await fetch(`http://127.0.0.1:${slot.port}/api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10_000) });
  } catch { /* the kill below covers it */ }
  if (await gone(opts.waitMs ?? 30_000)) return 'stopped';
  try { process.kill(pid, 'SIGKILL'); } catch { /* ended meanwhile, or not permitted */ }
  return await gone(5_000) ? 'stopped' : 'failed';
}
