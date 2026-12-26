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
import { escapeWindowsArg } from '../utils/shell-escape.js';
import { commandInWorkFolder, resolveCommandShell } from '../tools/execute-command.js';
import { runningDispatches } from '../tools/execute-prompt.js';
import { stopPrompt } from '../tools/stop-prompt.js';
import { getStoredPid } from '../utils/agent-helpers.js';
import { setDispatchPidListener } from '../utils/dispatch-pid-hook.js';
import { providerForHost } from './cloud-device-upload.js';
import { createOrderRunner, type OrderRunner } from './cloud-order-run.js';
import { createOrderSupervisor } from './cloud-order-supervisor.js';
import { CLOUD_ORDER_WORK_FILE, createOrderWork } from './cloud-order-work.js';
import { remoteKey } from './cloud-sprint-sync.js';
import { credentialResolve } from './credential-store.js';
import { getGitHubApp } from './git-config.js';
import { loadPrivateKey, readDefaultBranch } from './github-app.js';
import { getAgent, getAllAgents } from './registry.js';
import { hasOpenConnection } from './ssh.js';
import { getStrategy } from './strategy.js';

/** The line that a member gets. PowerShell would go on in another folder when it cannot go to this one: there it ends. */
export function orderCommandLine(agent: Agent, command: string): string {
  const sh = resolveCommandShell(agent);
  return sh.posix ? commandInWorkFolder(sh, agent.workFolder, command)
    : commandInWorkFolder(sh, '.', `try { Set-Location "${escapeWindowsArg(agent.workFolder)}" -ErrorAction Stop } catch { exit 1 }; ${command}`);
}

/** Fixed commands, in the member's work folder and its own shell; without that folder none is run and the code is not 0. */
export async function runOnMember(agent: Agent, command: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  // A command cannot even be started there; it is answered as the shell of a remote member does.
  if (agent.agentType === 'local' && !fs.existsSync(agent.workFolder)) return { code: 1, stdout: '', stderr: 'cd: no such work folder' };
  const r = await getStrategy(agent).execCommand(orderCommandLine(agent, command), timeoutMs);
  return { code: r.code ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** The secret that a sprint gives a remote member again, by provider: fleet-sprint/vcs-providers. */
const STORED_TOKEN: Readonly<Record<string, string>> = { bitbucket: 'bitbucket_api_token', 'azure-devops': 'azdevops_pat' };

/**
 * Whether a sprint may repair the sign-in of a member to its repository by
 * itself, as the engine does it before the work of a member (createVcsAuthPreflightCallback
 * in fleet-sprint/vcs-auth.mjs). False only when it certainly cannot; what is not clear is true.
 */
export function mayRenewAccess(agent: Pick<Agent, 'friendlyName' | 'agentType' | 'vcsProvider'>, url: string | null): boolean {
  // A token is no help for a key.
  if (url !== null && !/^(?:git\+)?https?:\/\//i.test(url.trim())) return false;
  const host = url === null ? undefined : remoteKey(url)?.split('/')[0].replace(/^www\./, '');
  const provider = (host === undefined ? undefined : providerForHost(host)) ?? agent.vcsProvider;
  if (provider === undefined) return url === null;
  try {
    if (provider === 'github') return getGitHubApp() !== undefined;
    // The token of a local member is its owner's: a sprint never writes it.
    if (agent.agentType === 'local') return false;
    const stored = credentialResolve(STORED_TOKEN[provider], agent.friendlyName);
    return stored !== null && 'plaintext' in stored;
  } catch { return true; }
}

/** The default branch of a repository on GitHub, when this server has an App for it: that does not rest on the sign-in of a member. */
export async function askDefaultBranch(url: string, timeoutMs: number): Promise<string | null> {
  const [host, ...repo] = remoteKey(url)?.split('/') ?? [];
  if (host === undefined || providerForHost(host.replace(/^www\./, '')) !== 'github' || repo.length !== 2) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const app = getGitHubApp();
    if (!app) return null;
    const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); });
    return await Promise.race([readDefaultBranch(app.appId, loadPrivateKey(app.privateKeyPath), app.installationId, repo.join('/')), late]);
  } catch { return null; } finally { clearTimeout(timer); }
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
    mayRenewAccess,
    askDefaultBranch,
    online: (agent) => agent.agentType === 'local' || hasOpenConnection(agent),
    runningPrompt: (memberId) => { const d = runningDispatches.get(memberId); return d === undefined ? undefined : d.sprintId ?? null; },
    log,
    now: Date.now,
    monotonic: () => performance.now(),
  });
}
