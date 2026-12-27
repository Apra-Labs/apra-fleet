/**
 * Whether a fleet-sprint uses a member's clone, so that the cloud runs no bd
 * command in it: bd holds the beads lock while it runs, and a sprint fails
 * when another process holds that lock for long. This is the only place that
 * decides it.
 *
 * A clone is one work folder on one machine; every member registered on it
 * counts. A sprint is seen in
 *  - a sprint lock of this computer (fleet-sprint/sprint-lock.mjs): every
 *    engine run holds one, started by the supervisor or from the command line;
 *  - a sprint of this user's supervisor that is not known to be over: live, or
 *    without a status and with a process (a supervisor that restarted lists a
 *    running sprint as not live until it knows its port);
 *  - a reservation at this server (member_reservation), which also covers a
 *    launch before its lock exists.
 * The clone is in use when a sprint names one of its members, and by a sprint
 * that names none of them when that sprint can still run bd in it:
 *  - the clone is the supervisor's backlog member's: every sprint of the
 *    supervisor runs its beads commands there, and none of the three lists it;
 *  - a member of the clone is unreservable and a sprint holds a lock or is
 *    listed: it can not be named by a reservation;
 *  - the sprint holds a lock and the supervisor does not list it (a command
 *    line run): its role map can name members that its lock does not.
 * A reservation alone, which may be left behind, counts for the clones of its
 * member and for the backlog clone only.
 * Only files, this server's registry and the local supervisor are read, and
 * only when the cloud is about to run bd.
 *
 * Left behind state does not hold a clone back for good: a lock counts while
 * its process lives and is not by its command line another program (the
 * process id was given out again), and only if it was written since this
 * computer started; a
 * sprint listed with a dead process does not count; a reservation alone, or a
 * listed sprint without a process id, counts for a day.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isFleetSprintCommandLine, realFleetSeProbes, sprintLockEntryPid } from '../cli/fleet-se-guard.js';
import { readSupervisorLiveness, type SupervisorLiveness } from '../cli/supervisor-liveness.js';
import { windowsExecutable } from '../os/windows-executable.js';
import { NATIVE_CMDLINE_CS } from '../utils/process-utils.js';
import { getAllAgents } from './registry.js';
import type { Agent } from '../types.js';

export type CloneUse = 'free' | 'in-use' | 'unknown';

export const RESERVATION_ALONE_MS = 24 * 60 * 60 * 1000;
/** A file that a running writer replaces or fills at once: older and unreadable is left behind. */
export const LEFT_BEHIND_MS = 60 * 1000;
/** How long what a lock's process was found to run is kept. */
export const COMMAND_LINE_KEPT_MS = 30 * 60 * 1000;
const SUPERVISOR_TIMEOUT_MS = 10 * 1000;

export interface CloneUseDeps {
  listAgents(): Agent[];
  lockDir(): string;
  isPidAlive(pid: number): boolean;
  /** Command line of a live pid, or null when it can not be read. Never blocks the server. */
  commandLine(pid: number): Promise<string | null>;
  /** When this computer started, in ms since the epoch. */
  bootedAt(): number;
  now(): number;
  supervisor(): SupervisorLiveness;
  fetch: typeof fetch;
}

/** One program's output, or null. Never blocks the server. */
function outputOf(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 }, (err, out) => resolve(err ? null : String(out).trim() || null));
    } catch {
      resolve(null);
    }
  });
}

/**
 * processCommandLine() without blocking: the command line of a live pid, or
 * null when it can not be read. On Windows the reader without WMI first (WMI
 * is denied to a key-auth SSH user), then WMI.
 */
export async function readCommandLine(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform !== 'win32') return outputOf('ps', ['-p', String(pid), '-o', 'command=']);
  const script = `$ProgressPreference = 'SilentlyContinue'; Add-Type -TypeDefinition @'
${NATIVE_CMDLINE_CS}
'@; $c = [FleetCmd]::Read(${pid}); if ($c) { [Console]::Out.Write($c) }`;
  const shell = windowsExecutable('powershell.exe');
  return await outputOf(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
    ?? outputOf(shell, ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`]);
}

const realDeps = (): CloneUseDeps => ({
  listAgents: getAllAgents,
  lockDir: realFleetSeProbes.lockDir,
  isPidAlive: realFleetSeProbes.isPidAlive,
  commandLine: readCommandLine,
  bootedAt: () => Date.now() - os.uptime() * 1000,
  now: Date.now,
  supervisor: () => readSupervisorLiveness(),
  fetch: (...a) => globalThis.fetch(...a),
});

function cloneKey(a: Agent): string {
  const machine = a.agentType === 'local' ? 'local' : `${a.username ?? ''}@${a.host ?? ''}:${a.port ?? ''}`;
  const folder = String(a.workFolder ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  // Windows paths name the same folder in any case.
  return `${machine}|${/^([A-Za-z]:|\/\/)/.test(folder) ? folder.toLowerCase() : folder}`;
}

/** As sprint-lock.mjs writes a member into a lock file name. */
const lockName = (s: string) => s.replace(/[^a-zA-Z0-9._+-]/g, '_');

/** `<branch>__<member+member>.lock` or `.lock.d`. The branch may hold `__` too: every split counts. */
function lockNames(file: string, name: string): boolean {
  const parts = file.replace(/\.lock(\.d)?$/, '').split('__');
  return parts.slice(1).some((_, i) => parts.slice(i + 1).join('__').split('+').includes(name));
}

/** What one source shows: whether a sprint names the clone, and the live sprints it lists. */
interface Seen {
  named: boolean;
  unknown: boolean;
  /** One entry per live sprint: what tells it apart (a process id, a sprint id or a holder). */
  live: (number | string)[];
}

const nothing = (): Seen => ({ named: false, unknown: false, live: [] });

/** `reused`: the lock's process id is now that of a program that is no sprint. */
async function locks(deps: CloneUseDeps, names: string[], reused: (file: string, written: number, pid: number) => Promise<boolean>, listed: (number | string)[]): Promise<Seen> {
  const dir = deps.lockDir();
  const seen = nothing();
  let files: string[];
  try { files = fs.readdirSync(dir); } catch (err: any) { seen.unknown = err?.code !== 'ENOENT'; return seen; }
  for (const f of files) {
    // Each run has its own entry in `<key>.lock.d`; `<key>.lock` is one file of an older version.
    let entries: string[];
    if (f.endsWith('.lock')) entries = [f];
    else if (f.endsWith('.lock.d')) {
      try { entries = fs.readdirSync(path.join(dir, f)).filter((e) => sprintLockEntryPid(e) !== null).map((e) => path.join(f, e)); }
      catch (err: any) { if (err?.code !== 'ENOENT') seen.unknown = true; continue; }
    } else continue;
    const named = names.some((n) => lockNames(f, lockName(n)));
    for (const entry of entries) {
      try {
        const file = path.join(dir, entry);
        const written = fs.statSync(file).mtimeMs;
        if (written < deps.bootedAt()) continue;
        const pid = entry === f ? Number(fs.readFileSync(file, 'utf8').trim()) : sprintLockEntryPid(path.basename(entry))!;
        if (Number.isInteger(pid) && pid > 0) {
          // A live sprint that the supervisor lists needs no look at its process.
          if (deps.isPidAlive(pid) && (listed.includes(pid) || !await reused(file, written, pid))) { seen.live.push(pid); seen.named ||= named; }
        } else if (deps.now() - written < LEFT_BEHIND_MS) seen.unknown = true;
      } catch (err: any) {
        if (err?.code !== 'ENOENT') seen.unknown = true;
      }
    }
  }
  return seen;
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

interface SupervisorSeen extends Seen {
  /** Process ids and sprint ids of everything the supervisor lists. */
  listed: Set<number | string>;
  port?: number;
}

async function getJson(deps: CloneUseDeps, port: number, route: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await deps.fetch(`http://127.0.0.1:${port}${route}`, { redirect: 'error', signal: AbortSignal.timeout(SUPERVISOR_TIMEOUT_MS) });
    const body = res.status === 200 ? await res.json() as unknown : null;
    return body && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function supervisorSprints(deps: CloneUseDeps, names: string[], recorded: (sprintId: string) => boolean): Promise<SupervisorSeen> {
  const seen: SupervisorSeen = { ...nothing(), listed: new Set() };
  const l = deps.supervisor();
  if (l.state === 'unreadable') {
    // A running supervisor rewrites its record every few seconds.
    try { seen.unknown = deps.now() - fs.statSync(l.file).mtimeMs < LEFT_BEHIND_MS; } catch { seen.unknown = true; }
    return seen;
  }
  if (l.state !== 'up') return seen;
  seen.port = l.port;
  const body = l.port ? await getJson(deps, l.port, '/api/sprints') : null;
  if (!Array.isArray(body?.sprints)) { seen.unknown = true; return seen; }
  for (const row of body.sprints as SprintRow[]) {
    if (!row) continue;
    const ids = [row.childPid, row.sprintId].filter((x): x is number | string => typeof x === 'number' || typeof x === 'string');
    for (const x of ids) seen.listed.add(x);
    if (!mayRun(deps, row, recorded)) continue;
    seen.live.push(ids[0] ?? '');
    if (!Array.isArray(row.members)) seen.unknown = true;
    else seen.named ||= row.members.some((m) => names.includes(String(m)));
  }
  return seen;
}

/** True when the clone is the supervisor's backlog member, or that can not be told. */
async function isBacklogClone(deps: CloneUseDeps, port: number, names: string[]): Promise<boolean> {
  const health = await getJson(deps, port, '/api/health');
  if (!health) return true;
  // No such field: this supervisor has no backlog member of its own.
  if (health.backlogMember === undefined) return false;
  const name = (health.backlogMember as { name?: unknown } | null)?.name;
  return typeof name !== 'string' || name === '' || names.includes(name);
}

export function createCloneUseCheck(deps: CloneUseDeps = realDeps()): (agent: Agent) => Promise<CloneUse> {
  /** A member's holder, or a listed sprint without a process -> when first seen. */
  const seen = new Map<string, number>();
  const withinADay = (key: string): boolean => {
    if (!seen.has(key)) seen.set(key, deps.now());
    return deps.now() - seen.get(key)! < RESERVATION_ALONE_MS;
  };

  /** Lock -> what its process's command line said. */
  const asked = new Map<string, { at: number; pid: number; reused: boolean }>();
  /** Drops what was found for a process that ended, and what is old. */
  const forget = (): void => {
    for (const [k, v] of asked) if (!deps.isPidAlive(v.pid) || deps.now() - v.at >= COMMAND_LINE_KEPT_MS) asked.delete(k);
  };
  const reused = async (file: string, written: number, pid: number): Promise<boolean> => {
    const key = `${file}\n${written}\n${pid}`;
    const known = asked.get(key);
    if (known) return known.reused;
    const cmd = await deps.commandLine(pid);
    // As the install guard reads it: a line that can not be read counts as a sprint.
    const answer = cmd !== null && !isFleetSprintCommandLine(cmd);
    asked.set(key, { at: deps.now(), pid, reused: answer });
    return answer;
  };

  function reservations(all: Agent[], names: string[]): Seen {
    const held = nothing();
    for (const m of all) {
      const prefix = `${m.id}\n`;
      const key = `${prefix}${m.reservedBy}`;
      for (const k of seen.keys()) if (k.startsWith(prefix) && k !== key) seen.delete(k);
      if (!m.reservedBy || !withinADay(key)) continue;
      held.live.push(m.reservedBy);
      held.named ||= names.includes(m.id);
    }
    return held;
  }

  return async (agent) => {
    try {
      const clone = cloneKey(agent);
      const all = deps.listAgents();
      const members = all.filter((a) => cloneKey(a) === clone);
      if (members.length === 0) members.push(agent);
      // A sprint names its members by name or id.
      const names = members.flatMap((m) => [m.friendlyName, m.id]).filter(Boolean);
      const reserved = reservations(all, names);
      const supervised = await supervisorSprints(deps, names, (id) => withinADay(`sprint\n${id}`));
      forget();
      const locked = await locks(deps, names, reused, supervised.live);
      if (reserved.named || locked.named || supervised.named) return 'in-use';
      const unknown = locked.unknown || supervised.unknown;
      // Sprints seen by a lock or a listing: a reservation alone may be left behind.
      const running = [...locked.live, ...supervised.live];
      if (running.length > 0) {
        if (members.some((m) => m.unreservable)) return 'in-use';
        // A sprint the supervisor does not list may run bd through a member it names nowhere.
        if (locked.live.some((x) => !supervised.listed.has(x))) return 'in-use';
      }
      if ((running.length > 0 || reserved.live.length > 0) && supervised.port && await isBacklogClone(deps, supervised.port, names)) return 'in-use';
      return unknown ? 'unknown' : 'free';
    } catch {
      return 'unknown';
    }
  };
}
