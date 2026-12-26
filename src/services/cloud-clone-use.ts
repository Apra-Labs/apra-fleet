/**
 * Whether a fleet-sprint uses a member's clone, so that the cloud runs no bd
 * command in it: bd holds the beads lock while it runs, and a sprint fails
 * when another process holds that lock for long. This is the only place that
 * decides it.
 *
 * A clone is one work folder on one machine; every member registered on it
 * counts. It is in use when one of them is named by
 *  - a sprint lock of this computer (fleet-sprint/sprint-lock.mjs): every
 *    engine run holds one, started by the supervisor or from the command line;
 *  - a sprint of this user's supervisor that is not known to be over: live, or
 *    without a status and with a process (a supervisor that restarted lists a
 *    running sprint as not live until it knows its port);
 *  - a reservation at this server (member_reservation), which also covers a
 *    launch before its lock exists.
 * Only files, this server's registry and the local supervisor are read, and
 * only when the cloud is about to run bd.
 *
 * Left behind state does not hold a clone back for good: a lock counts while
 * its process lives and only if it was written since this computer started; a
 * sprint listed with a dead process does not count; a reservation alone, or a
 * listed sprint without a process id, counts for a day.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realFleetSeProbes } from '../cli/fleet-se-guard.js';
import { readSupervisorLiveness, type SupervisorLiveness } from '../cli/supervisor-liveness.js';
import { getAllAgents } from './registry.js';
import type { Agent } from '../types.js';

export type CloneUse = 'free' | 'in-use' | 'unknown';

export const RESERVATION_ALONE_MS = 24 * 60 * 60 * 1000;
/** A file that a running writer replaces or fills at once: older and unreadable is left behind. */
export const LEFT_BEHIND_MS = 60 * 1000;
const SUPERVISOR_TIMEOUT_MS = 10 * 1000;

export interface CloneUseDeps {
  listAgents(): Agent[];
  lockDir(): string;
  isPidAlive(pid: number): boolean;
  /** When this computer started, in ms since the epoch. */
  bootedAt(): number;
  now(): number;
  supervisor(): SupervisorLiveness;
  fetch: typeof fetch;
}

const realDeps = (): CloneUseDeps => ({
  listAgents: getAllAgents,
  lockDir: realFleetSeProbes.lockDir,
  isPidAlive: realFleetSeProbes.isPidAlive,
  bootedAt: () => Date.now() - os.uptime() * 1000,
  now: Date.now,
  supervisor: () => readSupervisorLiveness(),
  fetch: (...a) => globalThis.fetch(...a),
});

function cloneKey(a: Agent): string {
  const machine = a.agentType === 'local' ? 'local' : `${a.username ?? ''}@${a.host ?? ''}:${a.port ?? ''}`;
  const folder = String(a.workFolder ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  // Windows paths name the same folder in any case.
  return `${machine}|${/^[A-Za-z]:/.test(folder) ? folder.toLowerCase() : folder}`;
}

/** As sprint-lock.mjs writes a member into a lock file name. */
const lockName = (s: string) => s.replace(/[^a-zA-Z0-9._+-]/g, '_');

/** `<branch>__<member+member>.lock`. The branch may hold `__` too: every split counts. */
function lockNames(file: string, name: string): boolean {
  const parts = file.slice(0, -'.lock'.length).split('__');
  return parts.slice(1).some((_, i) => parts.slice(i + 1).join('__').split('+').includes(name));
}

function locks(deps: CloneUseDeps, names: string[]): CloneUse {
  const dir = deps.lockDir();
  let files: string[];
  try { files = fs.readdirSync(dir); } catch (err: any) { return err?.code === 'ENOENT' ? 'free' : 'unknown'; }
  let result: CloneUse = 'free';
  for (const f of files) {
    if (!f.endsWith('.lock') || !names.some((n) => lockNames(f, lockName(n)))) continue;
    try {
      const file = path.join(dir, f);
      const written = fs.statSync(file).mtimeMs;
      if (written < deps.bootedAt()) continue;
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        if (deps.isPidAlive(pid)) return 'in-use';
      } else if (deps.now() - written < LEFT_BEHIND_MS) result = 'unknown';
    } catch (err: any) {
      if (err?.code !== 'ENOENT') result = 'unknown';
    }
  }
  return result;
}

interface SprintRow { sprintId?: unknown; live?: unknown; status?: unknown; childPid?: unknown; members?: unknown }

/** `recorded` answers for a row with no process to ask: does it still count? */
function mayRun(deps: CloneUseDeps, row: SprintRow, recorded: (sprintId: string) => boolean): boolean {
  if (row.live === true) return true;
  // An ended sprint carries the status of its persisted run state.
  if (row.status !== null && row.status !== undefined) return false;
  if (typeof row.childPid === 'number') return deps.isPidAlive(row.childPid);
  return recorded(String(row.sprintId));
}

async function supervisorSprints(deps: CloneUseDeps, names: string[], recorded: (sprintId: string) => boolean): Promise<CloneUse> {
  const l = deps.supervisor();
  if (l.state === 'unreadable') {
    // A running supervisor rewrites its record every few seconds.
    try { return deps.now() - fs.statSync(l.file).mtimeMs < LEFT_BEHIND_MS ? 'unknown' : 'free'; } catch { return 'unknown'; }
  }
  if (l.state !== 'up') return 'free';
  if (!l.port) return 'unknown';
  try {
    const res = await deps.fetch(`http://127.0.0.1:${l.port}/api/sprints`, { redirect: 'error', signal: AbortSignal.timeout(SUPERVISOR_TIMEOUT_MS) });
    const body = res.status === 200 ? await res.json() as { sprints?: unknown } : null;
    if (!Array.isArray(body?.sprints)) return 'unknown';
    let result: CloneUse = 'free';
    for (const row of body.sprints as SprintRow[]) {
      if (!row || !mayRun(deps, row, recorded)) continue;
      if (!Array.isArray(row.members)) result = 'unknown';
      else if (row.members.some((m) => names.includes(String(m)))) return 'in-use';
    }
    return result;
  } catch {
    return 'unknown';
  }
}

export function createCloneUseCheck(deps: CloneUseDeps = realDeps()): (agent: Agent) => Promise<CloneUse> {
  /** A member's holder, or a listed sprint without a process -> when first seen. */
  const seen = new Map<string, number>();
  const withinADay = (key: string): boolean => {
    if (!seen.has(key)) seen.set(key, deps.now());
    return deps.now() - seen.get(key)! < RESERVATION_ALONE_MS;
  };

  function reserved(members: Agent[]): boolean {
    let held = false;
    for (const m of members) {
      const prefix = `${m.id}\n`;
      const key = `${prefix}${m.reservedBy}`;
      for (const k of seen.keys()) if (k.startsWith(prefix) && k !== key) seen.delete(k);
      if (m.reservedBy && withinADay(key)) held = true;
    }
    return held;
  }

  return async (agent) => {
    try {
      const clone = cloneKey(agent);
      const members = deps.listAgents().filter((a) => cloneKey(a) === clone);
      if (members.length === 0) members.push(agent);
      // A sprint names its members by name or id.
      const names = members.flatMap((m) => [m.friendlyName, m.id]).filter(Boolean);
      const isReserved = reserved(members);
      const locked = locks(deps, names);
      if (locked === 'in-use' || isReserved) return 'in-use';
      const supervised = await supervisorSprints(deps, names, (id) => withinADay(`sprint\n${id}`));
      return supervised === 'free' ? locked : supervised;
    } catch {
      return 'unknown';
    }
  };
}
