/**
 * The sprint orders with what this computer really has: its members, its
 * supervisor and the prompts of this server. Loaded with cloud-orders.ts, so
 * only on a joined device with cloud.deviceSync on. From then on the processes
 * of the prompts of order-started sprints are recorded (cloud-order-work.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { readSupervisorLiveness } from '../cli/supervisor-liveness.js';
import { FLEET_DIR } from '../paths.js';
import type { Agent } from '../types.js';
import { commandInWorkFolder, resolveCommandShell } from '../tools/execute-command.js';
import { runningDispatches } from '../tools/execute-prompt.js';
import { stopPrompt } from '../tools/stop-prompt.js';
import { getStoredPid } from '../utils/agent-helpers.js';
import { setDispatchPidListener } from '../utils/dispatch-pid-hook.js';
import { createOrderRunner, type OrderRunner } from './cloud-order-run.js';
import { createOrderSupervisor } from './cloud-order-supervisor.js';
import { CLOUD_ORDER_WORK_FILE, createOrderWork } from './cloud-order-work.js';
import { getAgent, getAllAgents } from './registry.js';
import { hasOpenConnection } from './ssh.js';
import { getStrategy } from './strategy.js';

/** Fixed git commands, in the member's work folder and its own shell. */
export async function runOnMember(agent: Agent, command: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  // A command cannot even be started there; it is answered as the shell of a remote member does.
  if (agent.agentType === 'local' && !fs.existsSync(agent.workFolder)) return { code: 1, stdout: '', stderr: 'cd: no such work folder' };
  const r = await getStrategy(agent).execCommand(commandInWorkFolder(resolveCommandShell(agent), agent.workFolder, command), timeoutMs);
  return { code: r.code ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function createDeviceOrderRunner(log: (msg: string) => void): OrderRunner {
  const work = createOrderWork({
    file: path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_ORDER_WORK_FILE),
    now: Date.now,
    log,
    getMember: getAgent,
    exec: (agent, command, timeoutMs) => getStrategy(agent).execCommand(command, timeoutMs),
    stopPrompt: async (member_id, sprint_id) => (await stopPrompt({ member_id, sprint_id })).structuredContent.outcome,
    currentPid: getStoredPid,
  });
  setDispatchPidListener(work.note, work.answered);
  return createOrderRunner({
    supervisor: createOrderSupervisor({
      fetch: (...a) => globalThis.fetch(...a),
      port: () => { const l = readSupervisorLiveness(); return l.state === 'up' ? l.port ?? null : null; },
    }),
    work,
    listMembers: getAllAgents,
    runOnMember,
    // A remote member: only an open connection proves it.
    online: (agent) => agent.agentType === 'local' || hasOpenConnection(agent),
    runningPrompt: (memberId) => { const d = runningDispatches.get(memberId); return d === undefined ? undefined : d.sprintId ?? null; },
    log,
    now: Date.now,
    monotonic: () => performance.now(),
  });
}
