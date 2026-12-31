/**
 * apra-fleet-lqdz.9: per-member record of the process-tree kills fleet ran
 * (timeout, max_total_s, stall, cancel) and the pids each reported still alive
 * afterwards (the FLEET_KILL_SURVIVORS line of killPid, parsed by
 * parseKillSurvivors).
 *
 * The kills are fired from places that do not return a result to the tool
 * (the strategy timers, the SSH kill channel, the stall callback), so they
 * register their outcome here and execute_prompt collects it when it builds
 * the typed max_total_time / stalled result -- a survivor is reported in the
 * structured result instead of being dropped silently.
 */

import { FLEET_KILL_SURVIVORS_MARKER } from '../os/os-commands.js';

/**
 * The pids a killPid run reported still alive: its last FLEET_KILL_SURVIVORS
 * line. [] when the line is absent (a kill command that reports nothing, e.g.
 * the Git Bash one) or empty (the whole tree is gone).
 */
export function parseKillSurvivors(stdout: string | undefined): number[] {
  if (!stdout) return [];
  let found: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const at = line.indexOf(FLEET_KILL_SURVIVORS_MARKER);
    if (at >= 0) found = line.slice(at + FLEET_KILL_SURVIVORS_MARKER.length);
  }
  if (found === undefined) return [];
  const out: number[] = [];
  for (const tok of found.trim().split(/\s+/)) {
    const n = Number.parseInt(tok, 10);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

const pendingKills = new Map<string, Promise<number[]>[]>();

/** Most kills kept per member until a dispatch collects or clears them. */
export const MAX_TRACKED_KILLS = 16;

/** Register a running (or finished) tree kill for `agentId`. Its promise must
 *  resolve to the surviving pids ([] when the tree is gone) and never reject. */
export function trackTreeKill(agentId: string, outcome: Promise<number[]>): void {
  const list = pendingKills.get(agentId) ?? [];
  list.push(outcome.catch(() => []));
  // Only execute_prompt collects or clears these; a member that only ever
  // runs execute_command must not grow the list without bound.
  if (list.length > MAX_TRACKED_KILLS) list.splice(0, list.length - MAX_TRACKED_KILLS);
  pendingKills.set(agentId, list);
}

/** Forget every tracked kill of `agentId` (a new dispatch starts clean). */
export function clearTreeKills(agentId: string): void {
  pendingKills.delete(agentId);
}

/**
 * Wait (at most `capMs`) for every tree kill tracked for `agentId`, forget
 * them, and return the union of the pids they reported alive. `undefined`
 * when no kill was tracked, or none finished within the cap.
 */
export async function collectTreeKills(agentId: string, capMs = 20_000): Promise<number[] | undefined> {
  const list = pendingKills.get(agentId);
  if (!list || list.length === 0) return undefined;
  pendingKills.delete(agentId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), capMs);
    timer.unref?.();
  });
  const settled = await Promise.race([Promise.all(list), cap]);
  if (timer) clearTimeout(timer);
  if (!settled) return undefined;
  const out: number[] = [];
  for (const pids of settled) for (const p of pids) if (!out.includes(p)) out.push(p);
  return out;
}
