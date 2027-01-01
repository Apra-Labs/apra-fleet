/**
 * The live sprints that depend on the supervisor at one port. A sprint gets the
 * supervisor's address once, at launch (--service-url), and asks there for the
 * beads push lock: when the supervisor moves to another port, it fails.
 *
 * Candidates come from the sprint locks, the reservation ledger (also of a
 * supervisor that is down) and the supervisor itself; the command line of each
 * live one says which address it has. Throws when that cannot be told.
 */
import os from 'node:os';
import path from 'node:path';
import { isFleetSprintCommandLine, listSprintLocks, realFleetSeProbes, resolveSupervisorDataDir, type FleetSeProbes } from './fleet-se-guard.js';

export interface DependentSprint { pid: number; /** Its sprint id, or the key of its lock file. */ id: string; /** The running supervisor lists it, so it can stop it. */ listed: boolean }

/** The port in the --service-url of a sprint's command line, or null. */
export function sprintServicePort(cmd: string): number | null {
  const m = /--service-url[\s=]+"?https?:\/\/(?:\[[^\]]*\]|[^\s"/:]+):(\d+)/.exec(cmd);
  return m ? Number(m[1]) : null;
}

export async function sprintsOfSupervisor(
  port: number, probes: FleetSeProbes = realFleetSeProbes,
  dataDirs: string[] = [resolveSupervisorDataDir(), path.join(os.homedir(), '.apra-fleet-se')],
): Promise<DependentSprint[]> {
  const gone = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';
  const read = (file: string): string | null => {
    try { return probes.readFile(file); } catch (err) { if (gone(err)) return null; throw err; }
  };
  const ids = new Map<number, string>();
  const listed = new Set<number>();
  for (const { key, lockFile, pid } of listSprintLocks(probes.lockDir(), probes.readDir, (err) => { if (!gone(err)) throw err; })) {
    const p = pid ?? parseInt(read(lockFile) ?? '', 10);
    if (Number.isInteger(p)) ids.set(p, key);
  }
  for (const dir of new Set(dataDirs)) {
    const file = path.join(dir, 'reservations.json');
    const text = read(file);
    if (text === null) continue;
    let held: Record<string, { childPid?: unknown }> | undefined;
    try { held = (JSON.parse(text) as { reservations?: typeof held }).reservations; } catch { /* reported below */ }
    if (!held || typeof held !== 'object') throw new Error(`${file} cannot be read as the list of running sprints`);
    for (const [id, r] of Object.entries(held)) if (typeof r?.childPid === 'number') ids.set(r.childPid, id);
  }
  const health = await probes.getJson(`http://127.0.0.1:${port}/api/health`) as { status?: unknown } | null;
  if (health?.status === 'ok') {
    const list = await probes.getJson(`http://127.0.0.1:${port}/api/sprints`) as { sprints?: { sprintId?: unknown; childPid?: unknown }[] } | null;
    if (!Array.isArray(list?.sprints)) throw new Error(`the supervisor on port ${port} did not list its sprints`);
    for (const s of list.sprints) if (typeof s.childPid === 'number') { ids.set(s.childPid, String(s.sprintId)); listed.add(s.childPid); }
  }
  const found: DependentSprint[] = [];
  for (const [pid, id] of ids) {
    if (pid <= 0 || pid === probes.selfPid() || !probes.isPidAlive(pid)) continue;
    const cmd = probes.commandLine(pid);
    if (cmd === null) {
      if (!probes.isPidAlive(pid)) continue;
      throw new Error(`the command line of process ${pid} (${id}) cannot be read`);
    }
    if (isFleetSprintCommandLine(cmd) && sprintServicePort(cmd) === port) found.push({ pid, id, listed: listed.has(pid) });
  }
  return found;
}
