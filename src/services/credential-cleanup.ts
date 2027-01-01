import { getAgent, getAllAgents } from './registry.js';
import { changeVcsRecord, listVcsCredentials, expireVcsCredential } from './vcs-credential-record.js';
import { removeCloudSignInFile, revokeVcsCredential, describeLegacyGlobalKey } from './vcs-credential-revoke.js';
import { asVcsUpkeep } from './vcs-sign-in-guard.js';
import { logWarn } from '../utils/log-helpers.js';
import { getStrategy } from './strategy.js';
import { getOsCommands } from '../os/index.js';
import type { Agent } from '../types.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';

// apra-fleet-5co8.5.1: setTimeout's delay is a signed 32-bit int internally;
// Node (and browsers) SILENTLY CLAMP an overflowing delay to ~1ms rather than
// running it after the full requested duration (see Node's lib/timers.js
// `timeoutInfo` overflow handling / the Node TimeoutOverflowWarning). A
// long-lived Azure DevOps PAT (skills/fleet/auth-azdevops.md recommends 90
// days, i.e. ~7.8e9 ms) blows well past this ceiling -- scheduling a raw
// setTimeout for it would auto-revoke the credential we just deployed
// almost immediately, the exact opposite of "warn, never delete" this task
// was scoped to.
const MAX_TIMEOUT_MS = 2 ** 31 - 1; // ~24.8 days

/** The next try when a sign-in from a cloud secret could not be removed; it doubles each time, up to the longest. */
export const CLEANUP_RETRY_MS = 60_000;
export const CLEANUP_RETRY_MAX_MS = 30 * 60_000;

const cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();


/** Timer key: one cleanup timer per member AND label (labels and member ids never contain '|'). */
export function cleanupTimerKey(agentId: string, label: string | undefined): string {
  return `${agentId}|${label ?? ''}`;
}

/**
 * Schedule the auto-revoke of ONE label's credential on one member. Only that
 * label's previous timer is replaced: the other labels of the same member keep
 * theirs (a member can hold several labels at once -- see
 * src/services/vcs-credential-record.ts).
 */
export function scheduleCredentialCleanup(agentId: string, label: string | undefined, expiresAt?: string): void {
  cancelCredentialCleanup(agentId, label);

  // No known real expiry: do NOT fall back to a blind default-TTL
  // self-destruct (a prior version used a hardcoded 55-minute
  // DEFAULT_TTL_MS here, unrelated to the deployed credential's actual
  // lifetime -- every PAT-mode deploy scheduled its own near-arbitrary
  // self-revoke and looked like "tokens keep expiring too fast"). Skipping
  // scheduling entirely trades that for a real tradeoff of its own: a
  // credential deployed with no derivable expiry now lives on disk/in git
  // config until something explicit revokes it (revoke_vcs_auth, or a later
  // provision_vcs_auth call that supersedes it -- see the supersession-revoke
  // in provision-vcs-auth.ts) -- it is NOT auto-revoked at all, and unlike the
  // beyond-setTimeout-ceiling case below, checkVcsTokenExpiry has no warning
  // to offer either: it is only called (provision-vcs-auth.ts) when an
  // expiresAt actually exists, so a no-expiry credential gets no reactive
  // backstop of any kind. This is a deliberate, real security-posture
  // tradeoff (an indefinitely-live unrevoked credential vs. a blind
  // self-destruct at an arbitrary time), not a resolved one.
  if (!expiresAt) return;

  const expiresMs = new Date(expiresAt).getTime();
  if (isNaN(expiresMs)) return;

  const untilExpiry = expiresMs - Date.now();
  if (untilExpiry > MAX_TIMEOUT_MS) {
    // Beyond setTimeout's ceiling: do not schedule an auto-revoke that
    // would silently fire near-immediately instead of at the real
    // expiry. checkVcsTokenExpiry's day-scale warning (fired on the next
    // provision/preflight check) and reactive AUTH_EXPIRED
    // classification are the backstop for this horizon instead.
    return;
  }
  const delayMs = Math.max(0, untilExpiry);

  const key = cleanupTimerKey(agentId, label);
  let tries = 0;
  let told = false;

  /**
   * One try for a sign-in made from a cloud secret, or one that may hold its
   * value. The record is all that knows of the file, so it goes only when the
   * file is gone. A provision or a revoke that runs at the same time is waited
   * for ('busy'), and the record is read again after it. True: nothing is left to do.
   */
  const removeCloudSignIn = async (agent: Agent, cloudLabel: string): Promise<boolean | 'busy'> => {
    const strategy = getStrategy(agent);
    if (!(await strategy.testConnection()).ok) return false;
    return asVcsUpkeep(agentId, cloudLabel, async () => {
      const entry = listVcsCredentials(getAgent(agentId) ?? { ...agent, vcsCredentials: {} }).find(e => e.label === cloudLabel);
      if (!entry || entry.expiresAt !== expiresAt) return true;
      const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
      const exec = async (cmd: string) => (await strategy.execCommand(cmd, 15000)).stdout;
      const result = await revokeVcsCredential(agent, entry, cmds, exec);
      const notice = describeLegacyGlobalKey(result);
      if (notice) logWarn('credential_cleanup', notice, agent);
      if (!result.success || !await removeCloudSignInFile(agent, { provider: entry.provider, label: cloudLabel, scopeUrl: entry.scopeUrl, memberScoped: true }, cmds, exec)) return false;
      expireVcsCredential(agentId, cloudLabel, expiresAt);
      return true;
    });
  };

  /**
   * The token of a live secret ran out: its file goes, the record stays, because
   * the next dispatch makes a new one from it (live-vcs-renewal.ts). Nothing is
   * tried again: a file that could not be removed holds a dead token.
   */
  const removeLiveFile = (agent: Agent, liveLabel: string): Promise<void | 'busy'> => asVcsUpkeep(agentId, liveLabel, async () => {
    const entry = listVcsCredentials(getAgent(agentId) ?? { ...agent, vcsCredentials: {} }).find(e => e.label === liveLabel);
    if (!entry?.liveSecret || entry.expiresAt !== expiresAt) return;
    changeVcsRecord(agentId, liveLabel, (r) => (r.liveSecret ? { ...r, liveSecret: { ...r.liveSecret, digest: undefined } } : undefined));
    const strategy = getStrategy(agent);
    if (!(await strategy.testConnection()).ok) return;
    const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
    await revokeVcsCredential(agent, entry, cmds, async (cmd) => (await strategy.execCommand(cmd, 15000)).stdout);
  });

  const cleanUp = async (): Promise<void> => {
    cleanupTimers.delete(key);
    try {
      const agent = getAllAgents().find(a => a.id === agentId);
      if (!agent) return;
      // Revoke the SAME label/scopeUrl/provider this label's deploy recorded
      // (provision-vcs-auth.ts) -- never another label's, and never an
      // unlabeled/default-host guess that could unset a different, still-valid
      // credential's git-config entry and/or delete the wrong on-disk file.
      const entry = listVcsCredentials(agent).find(e => e.label === label);
      if (!entry) return;
      // Only the credential this timer was scheduled for may be revoked. The
      // registry is shared on disk by every fleet server process on the host
      // (each agent session can run its own), and timers are per process: when
      // another process re-provisioned this label since, the record now holds
      // a newer, still-valid token with a later expiry, and revoking here
      // would delete it from under every reader long before it expires. The
      // process that re-provisioned it scheduled its own timer.
      if (entry.expiresAt !== expiresAt) return;

      const rec = label === undefined ? undefined : agent.vcsCredentials?.[label];
      if (rec?.cloudSecret || rec?.unsettled) {
        const done = await removeCloudSignIn(agent, label!).catch(() => false);
        // A timer that is there already is that of a newer sign-in.
        if (done === true || cleanupTimers.has(key)) return;
        if (done === false && !told) {
          told = true;
          logWarn('credential_cleanup', `the git sign-in "${label}" has expired, but it could not be removed from the member (it cannot be reached, or another program holds the file); it is tried again until it is gone`, agent);
        }
        arm(Math.min(CLEANUP_RETRY_MAX_MS, CLEANUP_RETRY_MS * 2 ** Math.min(tries++, 10)));
        return;
      }

      if (rec?.liveSecret) {
        if (await removeLiveFile(agent, label!) === 'busy' && !cleanupTimers.has(key)) arm(CLEANUP_RETRY_MS);
        return;
      }

      const strategy = getStrategy(agent);
      const conn = await strategy.testConnection();
      if (!conn.ok) return;

      const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
      const exec = async (cmd: string) => {
        const result = await strategy.execCommand(cmd, 15000);
        return result.stdout;
      };

      const result = await revokeVcsCredential(agent, entry, cmds, exec);
      const notice = describeLegacyGlobalKey(result);
      if (notice) logWarn('credential_cleanup', notice, agent);
      if (result.success) expireVcsCredential(agentId, entry.label, expiresAt);
    } catch { /* silent -- best-effort cleanup */ }
  };
  const arm = (ms: number): void => {
    const timer = setTimeout(cleanUp, ms);
    if (timer.unref) timer.unref();
    cleanupTimers.set(key, timer);
  };
  arm(delayMs);
}

/**
 * Cancel the cleanup timer of one label of a member, or -- with no label
 * argument -- every cleanup timer of that member (remove_member).
 */
export function cancelCredentialCleanup(agentId: string, ...label: [string | undefined] | []): void {
  const keys = label.length > 0
    ? [cleanupTimerKey(agentId, label[0])]
    : [...cleanupTimers.keys()].filter(k => k.startsWith(`${agentId}|`));
  for (const key of keys) {
    const timer = cleanupTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      cleanupTimers.delete(key);
    }
  }
}

export function _getCleanupTimers(): Map<string, ReturnType<typeof setTimeout>> {
  return cleanupTimers;
}
