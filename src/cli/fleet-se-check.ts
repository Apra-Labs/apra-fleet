/**
 * `apra-fleet fleet-se-check`: read-only. Runs the SAME detection the install
 * guard (E-FLEET-SE-RUNNING) uses and prints tagged lines, so a caller (the
 * replace-full pre-check, run with the staged binary on a member host) sees a
 * supervisor or sprint exactly as the guard that would later refuse sees it,
 * including supervisors too old to write a heartbeat. Always exits 0; the tag
 * lines carry the answer.
 *
 *   FLEET_SE_CHECK ok
 *   FLEET_SE supervisor pid=<pid> port=<port> [unverified]
 *   FLEET_SE sprint pid=<pid> [id=<sprintId>] [unverified [unattributed] lock=<lock file>]
 *
 * unverified alone: the command line could not be read. unverified
 * unattributed: it was read and looks like a fleet-sprint run, but names no
 * path under this install, so it cannot be ruled out as this install's (both
 * fail closed). lock= is last on the line: the path runs to the end of the
 * line (it may hold spaces). An engine has two lock files; they are joined by
 * " and ".
 */
import { detectRunningFleetSe, installFleetSeTarget, realFleetSeProbes } from './fleet-se-guard.js';

export async function runFleetSeCheck(): Promise<void> {
  let found: Awaited<ReturnType<typeof detectRunningFleetSe>>;
  try {
    found = await detectRunningFleetSe(realFleetSeProbes, installFleetSeTarget());
  } catch (err) {
    console.log(`FLEET_SE_CHECK error ${(err as Error).message}`);
    return;
  }
  console.log('FLEET_SE_CHECK ok');
  for (const sup of [found.supervisor, ...(found.moreSupervisors ?? [])]) if (sup) console.log(`FLEET_SE supervisor pid=${sup.pid} port=${sup.port}${sup.unverified ? ' unverified' : ''}`);
  for (const s of found.sprints) {
    const tag = s.unverified ? ` unverified${s.unattributed ? ' unattributed' : ''} lock=${s.lockFile ?? ''}` : '';
    console.log(`FLEET_SE sprint pid=${s.pid}${s.sprintId ? ` id=${s.sprintId}` : ''}${tag}`);
  }
  for (const w of found.warnings ?? []) console.log(`FLEET_SE warning ${w}`);
}
