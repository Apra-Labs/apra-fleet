/**
 * DRY helpers for common agent operations used across tool files.
 */
import type { Agent } from '../types.js';
import type { RemoteOS } from './platform.js';
import type { MemberShell } from '../os/os-commands.js';
import { getAgent, findAgentByName, updateAgent } from '../services/registry.js';
import { serverVersion } from '../version.js';

/**
 * Look up an agent by ID or return a formatted error string.
 * Eliminates the repeated pattern of getAgent() + "not found" check in every tool.
 */
export function getAgentOrFail(id: string): Agent | string {
  const agent = getAgent(id) ?? findAgentByName(id);
  if (!agent) {
    return `Member "${id}" not found.`;
  }
  return agent;
}

/**
 * Get the OS for an agent, defaulting to 'linux'.
 * Eliminates repeated `agent.os ?? 'linux'` casts.
 */
export function getAgentOS(agent: Agent): RemoteOS {
  return (agent.os ?? 'linux') as RemoteOS;
}

/**
 * Get the registered shell for an agent (undefined if none recorded/detected).
 * Pass alongside getAgentOS() to getOsCommands() so a gitbash Windows member
 * resolves to bash command strings instead of the PowerShell default.
 */
export function getAgentShell(agent: Agent): MemberShell | undefined {
  return agent.shell;
}

/**
 * True when `os`/`shell` resolve to a POSIX-speaking shell -- any non-Windows
 * OS, or a Windows member registered as Git-for-Windows bash
 * (apra-fleet-7dir.2.4/2.5). A Windows member with no shell recorded, or
 * pwsh7/powershell5, still resolves to PowerShell exactly as before.
 *
 * THE single definition of this predicate (apra-fleet-7dir.11) -- every
 * former private copy (member-home.ts, orphan-recovery.ts,
 * compose-permissions.ts, execute-prompt.ts's isPosixShellMember) now calls
 * through here so a future shell enum value (WSL, cmd) is added in exactly
 * one place.
 *
 * The first parameter also accepts a plain `isWindows` boolean, for the one
 * call site (compose-permissions.ts) that only ever had a boolean on hand --
 * behaviourally identical to passing 'windows' / a non-windows RemoteOS,
 * kept as an overload rather than forcing that caller to synthesize a
 * RemoteOS value it doesn't otherwise need. `os: RemoteOS` also accepts a
 * `TargetOS` (src/providers/provider.ts) value as-is: the two are the same
 * three-value string union, just declared independently.
 */
export function isPosixShell(os: RemoteOS, shell?: MemberShell): boolean;
export function isPosixShell(isWindows: boolean, shell?: MemberShell): boolean;
export function isPosixShell(osOrIsWindows: RemoteOS | boolean, shell?: MemberShell): boolean {
  const isWindows = typeof osOrIsWindows === 'boolean' ? osOrIsWindows : osOrIsWindows === 'windows';
  return !isWindows || shell === 'gitbash';
}

/**
 * Agent-taking convenience wrapper around isPosixShell -- reads the member's
 * os/shell off the Agent itself instead of requiring the caller to unpack
 * getAgentOS(agent)/getAgentShell(agent) first (apra-fleet-7dir.11; formerly
 * execute-prompt.ts's private isPosixShellMember).
 */
export function isPosixShellMember(agent: Agent): boolean {
  return isPosixShell(getAgentOS(agent), getAgentShell(agent));
}

/**
 * Format a host label for display.
 * Local agents show "(local)", relay agents show "(relay)", remote agents
 * show "host:port".
 */
export function formatAgentHost(agent: Agent): string {
  if (agent.agentType === 'local') return '(local)';
  if (agent.agentType === 'relay') return '(relay)';
  return `${agent.host}:${agent.port}`;
}

// T7: idle manager hook — registered by IdleManager.start() via setIdleTouchHook().
// Kept as a callback to avoid circular import:
//   idle-manager → activity → strategy → agent-helpers
let idleTouchHook: ((agentId: string) => void) | undefined;

/**
 * Register a callback invoked on every touchAgent call.
 * Called by IdleManager.start() to wire timer resets into tool calls.
 */
export function setIdleTouchHook(fn: (agentId: string) => void): void {
  idleTouchHook = fn;
}

const EXPIRY_WARNING_MS = 10 * 60 * 1000; // 10 minutes -- sized for GitHub App tokens (~1hr lifetime)

// apra-fleet-5co8.5.1: long-lived PAT providers (Azure DevOps PATs run
// weeks/months per skills/fleet/auth-azdevops.md's "Set expiration"
// guidance, unlike a GitHub App token's ~1hr lifetime the 10-minute
// threshold above was designed for) need a heads-up long before the
// minute-scale check above would ever fire.
const DAY_SCALE_WARNING_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// apra-fleet-5co8.5.1: providers this day-scale threshold applies to.
// Deliberately scoped by provider rather than made unconditional: a
// GitHub App token's remaining lifetime is always well inside 7 days, so an
// unscoped check would spuriously warn on every fresh GitHub deploy and
// change existing GitHub short-lived-token behavior (see
// agent-helpers.test.ts 'returns null when token is not near expiry').
const DAY_SCALE_WARNING_PROVIDERS: ReadonlySet<NonNullable<Agent['vcsProvider']>> = new Set(['azure-devops']);

/**
 * Check if an agent's VCS token is expired or expiring soon.
 * Returns a warning string if action is needed, or null if OK / no expiry tracked.
 */
export function checkVcsTokenExpiry(agent: Agent, now: Date = new Date()): string | null {
  if (!agent.vcsTokenExpiresAt) return null;
  const expiresAt = new Date(agent.vcsTokenExpiresAt);
  const remaining = expiresAt.getTime() - now.getTime();
  if (remaining <= 0) {
    return `⚠️ VCS token expired at ${agent.vcsTokenExpiresAt} — re-run provision_vcs_auth to refresh.`;
  }
  if (remaining <= EXPIRY_WARNING_MS) {
    const mins = Math.ceil(remaining / 60000);
    return `⚠️ VCS token expires in ${mins} minute${mins === 1 ? '' : 's'} (${agent.vcsTokenExpiresAt}) — consider refreshing.`;
  }
  if (agent.vcsProvider && DAY_SCALE_WARNING_PROVIDERS.has(agent.vcsProvider) && remaining <= DAY_SCALE_WARNING_MS) {
    const days = Math.ceil(remaining / (24 * 60 * 60 * 1000));
    return `⚠️ VCS token expires in ${days} day${days === 1 ? '' : 's'} (${agent.vcsTokenExpiresAt}) — consider refreshing.`;
  }
  return null;
}

// In-memory PID store — transient, lives only for the server process lifetime.
// PIDs are OS-level resources; persisting them to disk would leave stale entries
// across restarts, so an in-memory map is the right storage layer here.
// The slot holds the pid of the member's execute_prompt run and nothing else:
// stop_prompt, cancel, the stall kill, the pre-retry kill, the busy check and
// member_detail all act on it. Only execute_prompt sets it; every other exec
// keeps the pid it captured to itself.
const _activePids = new Map<string, number>();

/** Return the stored PID for an agent, or undefined if none is recorded. */
export function getStoredPid(agentId: string): number | undefined {
  return _activePids.get(agentId);
}

/** Record the PID of the member's execute_prompt run. Only execute_prompt may call this. */
export function setStoredPid(agentId: string, pid: number): void {
  _activePids.set(agentId, pid);
}

/** Remove the stored PID for an agent, whichever it is. When a process ends, use clearStoredPidIf. */
export function clearStoredPid(agentId: string): void {
  _activePids.delete(agentId);
}

/**
 * Remove the stored PID only if it is `pid`: the process that ended may not be
 * the one stored (another command, or an earlier attempt or run). `pid` is
 * undefined for a process that never reported one, which clears nothing.
 */
export function clearStoredPidIf(agentId: string, pid: number | undefined): void {
  if (pid !== undefined && _activePids.get(agentId) === pid) _activePids.delete(agentId);
}

/**
 * Group items by category key, returning a map and alphabetically sorted keys
 * with `(uncategorized)` always last.
 */
export function groupByCategory<T>(
  items: T[],
  getCategory: (item: T) => string | null | undefined,
): { grouped: Map<string, T[]>; sortedKeys: string[] } {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = getCategory(item) || '(uncategorized)';
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(item);
  }
  const sortedKeys = [...grouped.keys()].sort((a, b) => {
    if (a === '(uncategorized)') return 1;
    if (b === '(uncategorized)') return -1;
    return a.localeCompare(b);
  });
  return { grouped, sortedKeys };
}

/**
 * Touch an agent's lastUsed timestamp and optionally update its sessionId.
 */
export function touchAgent(agentId: string, sessionId?: string): void {
  const updates: Record<string, unknown> = { lastUsed: new Date().toISOString() };
  if (sessionId !== undefined) {
    updates.sessionId = sessionId;
    updates.sessionServerVersion = serverVersion;
  }
  updateAgent(agentId, updates);
  idleTouchHook?.(agentId); // T7: notify idle manager to reset idle timer
}
