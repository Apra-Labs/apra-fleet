import { z } from 'zod';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { getStoredPid, getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { getStrategy } from '../services/strategy.js';
import { getOsCommands } from '../os/index.js';
import { tryKillPid } from '../utils/pid-helpers.js';
import { logLine } from '../utils/log-helpers.js';
import { inFlightAgents, runningDispatches } from './execute-prompt.js';
import { writeStatusline } from '../services/statusline.js';
import { getStallDetector } from '../services/stall/index.js';
import { cancelPendingAuth } from '../services/auth-socket.js';

export const stopPromptSchema = z.object({
  ...memberIdentifier,
});

export type StopPromptInput = z.infer<typeof stopPromptSchema>;

export async function stopPrompt(input: StopPromptInput): Promise<string> {
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return agentOrError;
  const agent = agentOrError;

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
