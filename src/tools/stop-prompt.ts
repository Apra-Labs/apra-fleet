import { z } from 'zod';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { getStoredPid, clearStoredPidIf, getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { getStrategy } from '../services/strategy.js';
import { getOsCommands } from '../os/index.js';
import { tryKillPid, killMemberPid, isPidAlive } from '../utils/pid-helpers.js';
import { probeRemoteProcess } from '../services/orphan-recovery.js';
import { logLine } from '../utils/log-helpers.js';
import { inFlightAgents, runningDispatches, type RunningDispatch } from './execute-prompt.js';
import { writeStatusline } from '../services/statusline.js';
import { getStallDetector } from '../services/stall/index.js';
import { cancelPendingAuth } from '../services/auth-socket.js';
import type { Agent } from '../types.js';

export const stopPromptSchema = z.object({
  ...memberIdentifier,
  sprint_id: z.string().min(1).optional().describe(
    'Stop the running prompt only if its execute_prompt was sent with this sprint_id; any other prompt is left alone. '
    + 'The result then carries structuredContent.outcome: "stopped" (the prompt was shown to have ended), "not_running" '
    + '(no prompt of this sprint runs on the member), "not_confirmed" (it could not be shown to have ended; the member '
    + 'stays busy until it does) or "member_not_found".',
  ),
});

export type StopPromptInput = z.infer<typeof stopPromptSchema>;

export interface StopPromptStructured {
  outcome: 'stopped' | 'not_running' | 'not_confirmed' | 'member_not_found';
  /** One sentence: why, for the outcomes other than "stopped". */
  detail?: string;
  pid?: number;
  [key: string]: unknown;
}
export interface StopPromptResult { text: string; structuredContent: StopPromptStructured }

/** How long a stop with sprint_id tries to show that the prompt ended. */
export const STOP_CONFIRM_MS = 15_000;
/** A run on these members has no process this server can end, so waiting longer is no use. */
const UNREACHABLE_RUN_CONFIRM_MS = 2_000;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** True once the run is over: its process is gone, or it ended without ever reporting one. */
async function waitForRunEnd(agent: Agent, running: RunningDispatch, storedPid: number | undefined, isOver: () => boolean): Promise<boolean> {
  const strategy = getStrategy(agent);
  const os = getAgentOS(agent);
  const shell = getAgentShell(agent);
  if (storedPid !== undefined) await killMemberPid(agent, strategy, getOsCommands(os, shell), storedPid);
  while (!isOver()) {
    const pid = storedPid ?? running.latePid;
    if (pid === undefined) {
      if (runningDispatches.get(agent.id) !== running) return true;
    } else {
      const gone = agent.agentType === 'local'
        ? !isPidAlive(pid)
        : (await probeRemoteProcess(strategy, pid, os, shell)) === 'dead';
      if (gone) return true;
    }
    await sleep(100);
  }
  return false;
}

async function stopSprintPrompt(agent: Agent, sprintId: string): Promise<StopPromptResult> {
  const result = (mark: string, outcome: StopPromptStructured['outcome'], pid: number | undefined, detail: string): StopPromptResult => {
    logLine('stop_prompt', `sprint=${sprintId} outcome=${outcome} pid=${pid ?? 'none'}`, agent);
    return { text: `${mark} "${agent.friendlyName}": ${detail}`, structuredContent: { outcome, detail, ...(pid !== undefined ? { pid } : {}) } };
  };

  // Compared, marked and its pid read with no await in between: the run that
  // holds the member now is the one that is stopped, or nothing is.
  const running = runningDispatches.get(agent.id);
  if (!running || running.sprintId !== sprintId) {
    return result('[OK]', 'not_running', undefined, running
      ? 'the running prompt does not belong to this sprint and was left alone.'
      : 'no prompt of this sprint is running.');
  }
  running.stopped = true;
  const storedPid = getStoredPid(agent.id);
  cancelPendingAuth(agent.friendlyName);

  const outOfReach = agent.agentType === 'relay' || running.interactive === true;
  const limitMs = outOfReach ? UNREACHABLE_RUN_CONFIRM_MS : STOP_CONFIRM_MS;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>(r => { timer = setTimeout(() => { over = true; r(false); }, limitMs); });
  const ended = await Promise.race([waitForRunEnd(agent, running, storedPid, () => over).catch(() => false), limit]);
  clearTimeout(timer);
  over = true;
  const pid = storedPid ?? running.latePid;

  if (!ended) {
    // The busy lock and the stored pid stay: the run still holds the member and
    // gives it back when it ends.
    return result('[WARN]', 'not_confirmed', pid, agent.agentType === 'relay'
      ? 'the prompt runs on a cloud relay member and cannot be ended from here. It runs until it is done or reaches its time limit.'
      : running.interactive
        ? 'the prompt runs in an interactive session and cannot be ended from here. It runs until it is done.'
        : `the prompt could not be shown to have ended within ${limitMs / 1000}s${pid !== undefined ? ` (PID ${pid})` : ''}. It may still be running.`);
  }

  // The process is gone; let its run clean up, then free the member as a plain stop does.
  const deadline = Date.now() + 2000;
  while (runningDispatches.get(agent.id) === running && Date.now() < deadline) await sleep(50);
  if (runningDispatches.get(agent.id) === running) {
    getStallDetector().remove(agent.id);
    clearStoredPidIf(agent.id, storedPid);
    inFlightAgents.delete(agent.id);
    writeStatusline(new Map([[agent.id, 'idle']]));
  }
  return result('[OK]', 'stopped', pid, `the prompt of this sprint was ended${pid !== undefined ? ` (killed PID ${pid})` : ''}.`);
}

export async function stopPrompt(input: StopPromptInput & { sprint_id: string }): Promise<StopPromptResult>;
export async function stopPrompt(input: Omit<StopPromptInput, 'sprint_id'>): Promise<string>;
export async function stopPrompt(input: StopPromptInput): Promise<string | StopPromptResult>;
export async function stopPrompt(input: StopPromptInput): Promise<string | StopPromptResult> {
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') {
    if (!input.sprint_id) return agentOrError;
    return { text: agentOrError, structuredContent: { outcome: 'member_not_found', detail: agentOrError } };
  }
  const agent = agentOrError;
  if (input.sprint_id) return stopSprintPrompt(agent, input.sprint_id);

  const strategy = getStrategy(agent);
  const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));

  const pid = getStoredPid(agent.id);

  cancelPendingAuth(agent.friendlyName);
  // Before the kill: the run ends the moment its process dies.
  const running = runningDispatches.get(agent.id);
  if (running) running.stopped = true;
  await tryKillPid(agent, strategy, cmds);
  // Another caller can claim the member during any await here. From then on the
  // lock, the stall entry and the statusline are that run's.
  const heldByNewerRun = (): boolean => {
    const holder = runningDispatches.get(agent.id);
    return holder !== undefined && holder !== running;
  };
  if (!heldByNewerRun()) getStallDetector().remove(agent.id);

  if (pid !== undefined) {
    // Poll until execute_prompt's finally block clears inFlightAgents so a
    // re-dispatch immediately after stop_prompt doesn't race against cleanup.
    const deadline = Date.now() + 2000;
    while (inFlightAgents.has(agent.id) && !heldByNewerRun() && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }
  }

  // Clear busy state whether or not a pid was known -- handles pid=none case where inFlightAgents
  // still holds the agent but the process never recorded a PID.
  // An explicit 'idle' -- a bare writeStatusline() only re-renders and would
  // leave a stored busy in place.
  if (!heldByNewerRun()) {
    inFlightAgents.delete(agent.id);
    writeStatusline(new Map([[agent.id, 'idle']]));
  }

  logLine('stop_prompt', `pid=${pid ?? 'none'}`, agent);

  if (pid !== undefined) {
    return `🛑 Agent "${agent.friendlyName}" stopped (killed PID ${pid}).`;
  }
  if (running) {
    return `\u{1F6D1} Agent "${agent.friendlyName}" stopped (no process to kill was known yet; the current run will not launch anything more).`;
  }
  return `🛑 Agent "${agent.friendlyName}" stopped (no active session was running).`;
}
