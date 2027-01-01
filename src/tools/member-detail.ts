import { cloudSignInEndText, listVcsCredentials } from '../services/vcs-credential-record.js';
import { z } from 'zod';
import { getStrategy } from '../services/strategy.js';
import { getOsCommands } from '../os/index.js';
import { getProvider } from '../providers/index.js';
import { getAgentOS, getAgentShell, getStoredPid } from '../utils/agent-helpers.js';
import { getDetached } from '../services/detached-dispatch.js';
import { inFlightAgents } from '../services/in-flight-agents.js';
import { parseFleetProcessCheck } from '../services/session-status.js';
import { probeLlmAuthStatus } from '../services/llm-auth-label.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { updateAgent } from '../services/registry.js';
import type { Agent } from '../types.js';
import { DEFAULT_ICON } from '../services/icons.js';
import { writeStatusline } from '../services/statusline.js';
import { awsProvider } from '../services/cloud/aws.js';
import { estimateCost, formatUptimeDuration, uptimeHoursFromLaunch } from '../services/cloud/cost.js';
import { serverVersion } from '../version.js';
import { refreshMemberFleetMcp, getMemberFleetMcpDeps, fleetMcpFixLine } from '../services/member-fleet-install.js';
import { codeIntelAvailability, resolveProviderKey } from './code-intelligence.js';
import { knownRepoRemoteUrl } from '../services/member-remote-url.js';

export const memberDetailSchema = z.object({
  ...memberIdentifier,
  format: z.enum(['compact', 'json']).default('compact').describe('Output format: "compact" (default, few lines) or "json" (structured data for detailed rendering)'),
  refresh: z.boolean().optional().describe('Re-probe the member\'s own apra-fleet MCP (fleetMcp) now and record the new status. Without it the last recorded fleetMcp status is returned and nothing is probed. Re-probe after fixing the cause of an unavailable fleetMcp (no restart needed); this does not install.'),
});

export type MemberDetailInput = z.infer<typeof memberDetailSchema>;

function permissionConfigPathsOf(agent: Agent): string[] {
  try {
    return getProvider(agent.llmProvider).permissionConfigPaths(agent);
  } catch {
    return [];
  }
}

export async function memberDetail(input: MemberDetailInput): Promise<string> {
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return agentOrError;
  const agent = agentOrError as Agent;

  const os = getAgentOS(agent);
  const cmds = getOsCommands(os, getAgentShell(agent));
  const isLocal = agent.agentType === 'local';
  const strategy = getStrategy(agent);

  const result: Record<string, unknown> = {
    server_version: serverVersion,
    name: agent.friendlyName,
    icon: agent.icon ?? DEFAULT_ICON,
    id: agent.id,
    type: agent.agentType,
    host: isLocal ? '(local)' : `${agent.host}:${agent.port}`,
    username: agent.username ?? undefined,
    os,
    shell: agent.shell ?? undefined,
    folder: agent.workFolder,
    // The origin URL of the repo `folder` is a clone of, when the registration
    // record proves it (knownRepoRemoteUrl's single-genuine-URL rule). This is
    // the fleet-sprint engine's ONLY source for it: runner.js has no registry
    // and reads member facts exclusively through this tool, so without this
    // field its kb_* calls carry repo_path alone and every remote member's
    // knowledge collapses into the shared 'default' KB.
    repo_remote_url: knownRepoRemoteUrl(agent),
    vcsProvider: agent.vcsProvider ?? undefined,
    // Every VCS credential label the member holds (never the token): label,
    // provider, scope URL, expiry and memberScoped -- true when the helper is
    // the member's own per-member file, which the fleet-sprint engine needs to
    // build the member-side helper path (its readers have no registry).
    vcsCredentials: listVcsCredentials(agent)
      .filter(e => e.label !== undefined)
      .map(e => ({ label: e.label!, provider: e.provider, scopeUrl: e.scopeUrl ?? null, expiresAt: e.expiresAt ?? null, memberScoped: e.memberScoped === true,
        // Only on a sign-in whose token comes from a live secret: its name. A person set it up, whatever its expiry says.
        ...(e.liveSecret ? { liveSecret: e.liveSecret } : {}),
        // Only on a sign-in made from a cloud secret: its name, and that the file on the member still has to go.
        ...(e.cloudSecret ? { cloudSecret: e.cloudSecret.name } : {}),
        ...(e.cloudSecret?.removal ? { removalPending: { reason: cloudSignInEndText(e.cloudSecret.removal.why), since: e.cloudSecret.removal.since } } : {}) })),
    // Sign-ins the GitHub App made that expired and were removed; not
    // credentials. The fleet-sprint engine may renew one of these.
    expiredAppSignIns: (agent.expiredAppSignIns ?? [])
      .map(m => ({ provider: m.provider, label: m.label, scopeUrl: m.scopeUrl, expiredAt: m.expiredAt, madeBy: m.madeBy })),
    // The git access level this member's VCS credentials are minted at
    // (register_member/update_member's git_access, stored as Agent.gitAccess).
    // Surfaced for the same reason as repo_remote_url above: the fleet-sprint
    // engine has no registry of its own, so member_detail is its ONLY source
    // for member facts. Its Sync-step workflows-permission preflight needs the
    // level ACTUALLY registered for this member -- a member registered 'read'
    // or 'issues' gets a token with no 'workflows' permission (see
    // mapAccessLevel in src/services/github-app.ts) and every push touching
    // .github/workflows/** will be rejected by GitHub. Without this field the
    // engine can only assume its own default level and the warning is
    // unreachable. Absent when the member was registered without an explicit
    // git_access (the engine then falls back to its provisioning default).
    gitAccess: agent.gitAccess ?? undefined,
    // The provider's composed per-folder permission config file(s)
    // (ProviderAdapter.permissionConfigPaths: work-folder-relative, or
    // home-anchored "~/..."). Same reason as repo_remote_url above: the
    // fleet-sprint engine has no provider layer of its own, and its member
    // preflight probes these files to re-compose a config lost to a re-clone
    // or `git clean -xdf` before dispatching. [] when the provider cannot name
    // them yet (agy before its project is provisioned -- compose_permissions
    // provisions it); a static fact, so reported even for an offline member.
    permissionConfigPaths: permissionConfigPathsOf(agent),
  };

  // -- fleetMcp: the recorded status; refresh:true re-probes (without installing) and records --
  let fleetMcp = agent.fleetMcp;
  if (input.refresh === true) {
    try {
      fleetMcp = await refreshMemberFleetMcp(agent, getMemberFleetMcpDeps(), { install: false });
    } catch (e: unknown) {
      fleetMcp = { state: 'unavailable', reason: 'probe-failed', detail: e instanceof Error ? e.message : String(e), checkedAt: new Date().toISOString() };
    }
  }
  result.fleetMcp = fleetMcp ?? null;
  // One-line fix when the member's KB/code tools are not usable; null otherwise.
  const fleetMcpFix = fleetMcpFixLine(fleetMcp);
  result.fleetMcpFix = fleetMcpFix;

  // As declared: the keys present are the tiers the member serves; null = every tier.
  result.modelTiers = agent.modelTiers ?? null;

  // -- codeIntel: provider, availability and (when unavailable) the cause and remedy --
  // Checked against THIS server's PATH, so it only describes a member whose
  // code tools run here; a remote member's own fleet MCP runs them on its host
  // (null here; member-init's code step exercises that path).
  result.codeIntel = null;
  if (isLocal) try {
    result.codeIntel = codeIntelAvailability(await resolveProviderKey(agent.id));
  } catch (e: unknown) {
    result.codeIntel = { provider: agent.codeIntelProvider ?? null, available: false, cause: e instanceof Error ? e.message : String(e), remedy: "run 'apra-fleet install' to configure a code intelligence provider, or update_member code_intel_provider" };
  }

  // -- Cloud Info (parallel with connectivity check) --
  let cloudSection: Record<string, unknown> | undefined;

  if (agent.cloud) {
    const [detailsResult, connResult] = await Promise.allSettled([
      awsProvider.getInstanceDetails(agent.cloud),
      strategy.testConnection(),
    ]);

    if (detailsResult.status === 'fulfilled') {
      const details = detailsResult.value;
      const uptimeHrs = uptimeHoursFromLaunch(details.launchTime);
      cloudSection = {
        instanceId: agent.cloud.instanceId,
        region: agent.cloud.region,
        state: details.state,
        publicIp: details.publicIp,
        instanceType: details.instanceType,
        uptime: details.launchTime ? formatUptimeDuration(uptimeHrs) : undefined,
        estimatedCost: estimateCost(details.instanceType, uptimeHrs),
        idleTimeoutMin: agent.cloud.idleTimeoutMin,
      };
    } else {
      cloudSection = {
        instanceId: agent.cloud.instanceId,
        region: agent.cloud.region,
        error: (detailsResult.reason as Error).message,
        idleTimeoutMin: agent.cloud.idleTimeoutMin,
      };
    }

    // Use connectivity result
    const conn = connResult.status === 'fulfilled' ? connResult.value : { ok: false as const, latencyMs: 0, error: 'check failed' };

    if (conn.ok) {
      result.connectivity = isLocal
        ? { status: 'connected', type: 'local' }
        : { status: 'connected', latencyMs: conn.latencyMs, auth: agent.authType, keyPath: agent.keyPath };
    } else {
      result.connectivity = { status: 'offline', error: conn.error, auth: agent.authType };
      result.offline = true;
      result.cloud = cloudSection;
      writeStatusline(new Map([[agent.id, 'offline']]));
      return JSON.stringify(result);
    }
  } else {
    // Non-cloud: original connectivity check
    const conn = await strategy.testConnection();
    if (conn.ok) {
      result.connectivity = isLocal
        ? { status: 'connected', type: 'local' }
        : { status: 'connected', latencyMs: conn.latencyMs, auth: agent.authType, keyPath: agent.keyPath };
    } else {
      result.connectivity = { status: 'offline', error: conn.error, auth: agent.authType };
      result.offline = true;
      writeStatusline(new Map([[agent.id, 'offline']]));
      return JSON.stringify(result);
    }
  }

  // -- Agent CLI --
  const provider = getProvider(agent.llmProvider);
  const cli: Record<string, unknown> = {};
  try {
    const versionResult = await strategy.execCommand(cmds.agentVersion(provider), 10000);
    cli.version = versionResult.stdout.trim();
    // Strip provider prefix: "Claude Code 2.1.92" -> "2.1.92"
    const vMatch = String(cli.version).match(/(\d+\.\d+\.\d+.*)$/);
    if (vMatch) cli.version = vMatch[1];
  } catch {
    cli.version = 'unknown';
  }

  // Same label list_members reports (see llm-auth-label.ts); with more than
  // one credential source authNote names the one the CLI uses.
  const authStatus = await probeLlmAuthStatus(provider, cmds, (c, t) => strategy.execCommand(c, t), 10000);
  cli.auth = authStatus.label;
  cli.authNote = authStatus.precedenceNote;
  result.llmProvider = agent.llmProvider ?? 'claude';
  if (agent.llmProvider === 'agy') {
    // The member's own agy project (--project <id>); null until provisioned.
    result.agyProjectId = agent.agyProjectId ?? null;
  }
  result.llm_cli = cli;
  if (agent.llmProvider === 'none') {
    result.tokenUsage = 'compute only';
  } else if (agent.tokenUsage) {
    result.tokenUsage = agent.tokenUsage;
  }

  // -- Session --
  const session: Record<string, unknown> = {
    id: agent.sessionId ?? null,
    lastActivity: agent.lastUsed ?? 'never',
    lastLlmActivityAt: agent.lastLlmActivityAt ?? null,
  };

  // Busy has two sources, reported in session.statusSource with the pid that
  // produced it (session.busyPid, null when none was captured):
  //   'in-flight-dispatch' -- this server has an execute_prompt running for the
  //                           member (inFlightAgents; pid = the stored dispatch pid);
  //   'fleet-process'      -- the member-side probe found a fleet-launched CLI
  //                           process (fleetProcessCheck: dispatch marker plus this
  //                           member's session id or quoted work folder), e.g. a
  //                           dispatch started by another fleet server.
  // Both are null when the member is not busy. Unrelated processes of the
  // same CLI name never count as busy.
  session.statusSource = null;
  session.busyPid = null;
  if (inFlightAgents.has(agent.id)) {
    session.status = 'busy';
    session.statusSource = 'in-flight-dispatch';
    session.busyPid = getStoredPid(agent.id) ?? null;
  } else if (agent.llmProvider === 'none' || !provider.processName) {
    session.status = 'idle';
  } else {
    try {
      const busyCheck = await strategy.execCommand(
        cmds.fleetProcessCheck(agent.workFolder, agent.sessionId, provider.processName),
        10000,
      );
      const probe = parseFleetProcessCheck(busyCheck.stdout);
      if (probe.state === 'fleet-busy') {
        session.status = 'busy';
        session.statusSource = 'fleet-process';
        session.busyPid = probe.pid ?? null;
      } else if (probe.state === 'other-busy') {
        session.status = `idle (unrelated ${provider.name} processes running)`;
      } else {
        session.status = 'idle';
      }
    } catch {
      session.status = 'unknown';
    }
  }
  if (session.status === 'busy' && agent.lastLlmActivityAt) {
    session.idleSecs = Math.round((Date.now() - new Date(agent.lastLlmActivityAt).getTime()) / 1000);
  }
  // A dispatch that outlived its disconnected MCP caller: still running, or
  // how it ended (outcome metadata only, never output).
  const detached = getDetached(agent.id);
  if (detached) session.detachedDispatch = detached;
  result.session = session;

  // -- System Resources --
  const resources: Record<string, string> = {};

  try {
    const cpuResult = await strategy.execCommand(cmds.cpuLoad(), 10000);
    resources.cpu = cpuResult.stdout.trim();
  } catch {
    resources.cpu = 'unavailable';
  }

  try {
    const memResult = await strategy.execCommand(cmds.memory(), 10000);
    resources.memory = cmds.parseMemory(memResult.stdout);
  } catch {
    resources.memory = 'unavailable';
  }

  try {
    const diskResult = await strategy.execCommand(cmds.disk(agent.workFolder), 10000);
    resources.disk = cmds.parseDisk(diskResult.stdout);
  } catch {
    resources.disk = 'unavailable';
  }

  // GPU utilization for cloud members
  if (agent.cloud) {
    try {
      const gpuResult = await strategy.execCommand(cmds.gpuUtilization(), 10000);
      const gpuStr = gpuResult.stdout.trim();
      if (gpuStr) {
        resources.gpu = gpuStr + '%';
        if (cloudSection) {
          cloudSection.gpuUtilization = parseInt(gpuStr, 10);
        }
      } else {
        resources.gpu = 'N/A';
      }
    } catch {
      resources.gpu = 'unavailable';
    }
  }

  result.resources = resources;

  let branch: string | undefined;
  try {
    const branchResult = await strategy.execCommand(cmds.gitCurrentBranch(agent.workFolder), 10000);
    const branchName = branchResult.stdout.trim();
    if (branchName) {
      branch = branchName;
      updateAgent(agent.id, { lastBranch: branch });
    }
  } catch { /* not a git repo -- ignore */ }

  if (branch) {
    result.branch = branch;
  }

  if (cloudSection) {
    result.cloud = cloudSection;
  }

  // Update statusline with observed state -- idle only, as fleet_status does.
  // A probed busy is NOT written: busy belongs to the dispatching call (which
  // releases it) and the stall detector; a busy written from a one-off probe
  // has no owner to ever clear it. A failed probe (unknown) leaves it as is.
  if (String(session.status).startsWith('idle')) {
    writeStatusline(new Map([[agent.id, 'idle']]));
  }

  if (input.format === 'json') {
    return JSON.stringify(result);
  }

  // Compact: pack key info into a few lines
  const connStatus = 'online';
  const authStr = String(cli.auth) + (cli.authNote ? ` (${String(cli.authNote)})` : '');
  const sessId = agent.sessionId ? agent.sessionId.substring(0, 8) + '...' : 'none';
  const sessStatus = String(session.status ?? 'unknown')
    + (session.statusSource ? ` via ${session.statusSource}${session.busyPid != null ? ` pid=${session.busyPid}` : ''}` : '');

  const icon = agent.icon ?? DEFAULT_ICON;
  const userStr = agent.username ? ` | user=${agent.username}` : '';
  const shellStr = agent.shell ? ` | shell=${agent.shell}` : '';
  let t = `${icon} ${agent.friendlyName} (${agent.agentType})${userStr} | ${connStatus} | os=${os}${shellStr} | provider=${agent.llmProvider ?? 'claude'} | cli=${cli.version}\n`;
  const tokenStr = agent.llmProvider === 'none'
    ? ' | compute only'
    : agent.tokenUsage ? ` | tokens=in:${agent.tokenUsage.input} out:${agent.tokenUsage.output}` : '';
  t += `  auth=${authStr} | session=${sessId} (${sessStatus}) | last=${agent.lastUsed ?? 'never'}${tokenStr}\n`;
  const branchStr = branch ? ` | branch=${branch}` : '';
  if (detached) {
    const end = detached.finishedAt
      ? `ended ${detached.outcome ?? 'without a result'}${detached.exitCode !== undefined ? ` exit=${detached.exitCode}` : ''}${detached.reason ? ` (${detached.reason})` : ''} at ${detached.finishedAt}${detached.sessionId ? ` | session=${detached.sessionId}` : ''}`
      : 'still running';
    t += `  detached ${detached.tool} (caller disconnected ${detached.disconnectedAt}, inv=${detached.inv}): ${end}
`;
  }
  t += `  cpu=${resources.cpu} | mem=${resources.memory} | disk=${resources.disk}${branchStr}\n`;

  if (fleetMcp) {
    t += `  fleetMcp=${fleetMcp.state}${fleetMcp.reason ? ` (${fleetMcp.reason})` : ''}${fleetMcp.version ? ` | v${fleetMcp.version.replace(/^v/, '')}` : ''}\n`;
    if (fleetMcp.installFailure) t += `  fleetMcp upgrade failed (${fleetMcp.installFailure.reason}): ${fleetMcp.detail ?? fleetMcp.installFailure.detail ?? ''}\n`;
    if (fleetMcpFix) t += `  fleetMcp fix: ${fleetMcpFix}\n`;
    if (fleetMcp.beads) t += `  bd=${fleetMcp.beads.state}: ${fleetMcp.beads.detail}\n  bd fix: ${fleetMcp.beads.fix}\n`;
  }

  const codeIntel = result.codeIntel as null | { provider: string | null; available: boolean; cause?: string; remedy?: string };
  if (codeIntel) t += `  codeIntel=${codeIntel.available ? 'available' : 'unavailable'} (${codeIntel.provider ?? 'unknown'})
`;
  if (codeIntel && !codeIntel.available) t += `  codeIntel cause: ${codeIntel.cause}
  codeIntel fix: ${codeIntel.remedy}
`;

  if (cloudSection) {
    const cs = cloudSection as Record<string, unknown>;
    const state = String(cs.state ?? 'unknown');
    const itype = cs.instanceType ? String(cs.instanceType) : 'unknown';
    const uptime = cs.uptime ? String(cs.uptime) : '-';
    const cost = cs.estimatedCost ? String(cs.estimatedCost) : '?';
    const gpu = resources.gpu ? ` | GPU: ${resources.gpu}` : '';
    t += `  cloud: ${state} | ${itype} | ${uptime} | est. ${cost}${gpu}\n`;
  }

  return t;
}



