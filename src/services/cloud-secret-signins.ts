/**
 * Upkeep of the git sign-ins that provision_vcs_auth made from a cloud secret:
 * a new value is written on the member again, and when the secret is gone (or
 * this computer no longer belongs to the workspace) the file on the member is
 * removed.
 *
 *  - Only records with `cloudSecret` are touched (VcsCredentialRecord). A
 *    sign-in from a local secret, a typed token or a GitHub App has none, and
 *    a label that was provisioned again has the record of the new sign-in.
 *  - The record is the list of open work: `cloudSecret.removal` is written
 *    before anything is sent to the member and is dropped, with the record,
 *    only once the member confirmed that the file is gone. So it survives a
 *    restart. From the mark on no command gets the sign-in.
 *  - Removing needs evidence: a list the cloud sent, a local delete, the expiry,
 *    another join. What is merely unknown changes nothing.
 *  - A member that cannot be reached is tried again, first after a minute, then
 *    at growing intervals up to half an hour. The log names the member.
 *
 * No text here quotes what a member or a transport answered: it could hold the
 * value that was sent.
 */
import type { Agent, CloudSignIn, CloudSignInEnd, VcsCredentialRecord } from '../types.js';
import type { CloudSecretStore } from './cloud-secret-store.js';
import { getOsCommands } from '../os/index.js';
import { GIT_HELPER_GONE } from '../os/os-commands.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { logSafe } from './cloud-http.js';
import { cancelCredentialCleanup } from './credential-cleanup.js';
import { cloudSidePolicy } from './credential-store.js';
import { deleteSecretFile, sweepSecretTemp } from './cloud-secret-file.js';
import { cloudSecretsPath } from './cloud-secret-gate.js';
import { getAgent, getAllAgents } from './registry.js';
import { getStrategy } from './strategy.js';
import { cloudSignInEndText, updateCloudSignIn } from './vcs-credential-record.js';
import { vcsProviderServices } from './vcs-credential-revoke.js';
import { PROVIDER_HOSTS } from './vcs/constants.js';
import { asVcsUpkeep } from './vcs-sign-in-guard.js';

export const RETRY_FIRST_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;
const COMMAND_TIMEOUT_MS = 15_000;
const MAX_TIMER_MS = 6 * 60 * 60_000;

export interface CloudSignInDeps {
  /** The store of the running sync; null when the use of cloud secrets has ended. */
  store: CloudSecretStore | null;
  /** This computer's join now; null when it cannot be read. */
  join(): { workspaceId: string; deviceId: string } | null;
  log(msg: string): void;
  now?(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

export interface CloudSignIns {
  /** Compares every sign-in with what is known now and starts the work that is open. */
  reconcile(): void;
  /** Every sign-in made from a cloud secret is to be removed. */
  endAll(why: CloudSignInEnd): void;
  /** True while a removal or a renewal is still to be done. */
  open(): boolean;
  /** Resolves when no pass is running (tests). */
  idle(): Promise<void>;
  stop(): void;
}

type CloudRecord = VcsCredentialRecord & { cloudSecret: CloudSignIn };
interface Job { agent: Agent; label: string; rec: CloudRecord; what: 'remove' | 'renew' }

function cloudRecords(agents: Agent[]): { agent: Agent; label: string; rec: CloudRecord }[] {
  return agents.flatMap((agent) => Object.entries(agent.vcsCredentials ?? {})
    .filter((e): e is [string, CloudRecord] => !!e[1].cloudSecret)
    .map(([label, rec]) => ({ agent, label, rec })));
}

export function createCloudSignIns(deps: CloudSignInDeps): CloudSignIns {
  const now = deps.now ?? (() => Date.now());
  const store = deps.store;
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;
  let attempt = 0;
  let retryTimer: unknown = null;
  let expiryTimer: unknown = null;
  let left = 0;
  const failing = new Set<string>();

  function agents(): Agent[] {
    try { return getAllAgents(); } catch { return []; }
  }

  /** Why a sign-in must go, or null while nothing says so for certain. */
  function endOf(agent: Agent, cs: CloudSignIn): CloudSignInEnd | null {
    const join = deps.join();
    if (join && (join.workspaceId !== cs.workspaceId || join.deviceId !== cs.deviceId)) return 'left';
    if (!store) return null;
    const { entry, detached, listed } = store.secretById(cs.id);
    const expiresAt = entry ? entry.expiresAt : cs.expiresAt ?? null;
    if (expiresAt !== null && now() >= expiresAt) return 'expired';
    if (detached) return 'detached';
    // From here on only a list the cloud sent since the start counts.
    if (!store.manifestKnown()) return null;
    if (!listed) return 'withdrawn';
    if (entry?.deviceLinked === false && Array.isArray(entry.members) && entry.members.every((m) => typeof m === 'string')) {
      const ids = new Set(store.cloudIdsOfMember(agent.id));
      if (agent.cloudMember?.deviceId === cs.deviceId) ids.add(agent.cloudMember.id);
      if (ids.size > 0 && !entry.members.some((m) => ids.has(m as string))) return 'not-for-member';
    }
    return null;
  }

  /** The value to write again, when the member holds another version and may have the new one. */
  function renewal(agent: Agent, cs: CloudSignIn): { value: string; valueVersion: number } | null {
    if (!store || cs.removal) return null;
    const entry = store.secretById(cs.id).entry;
    const now_ = entry && entry.valueVersion !== cs.valueVersion ? store.usableValue(cs.id) : null;
    if (!entry || !now_ || now_.valueVersion === cs.valueVersion) return null;
    const { members } = cloudSidePolicy(store, entry);
    return members === '*' || members.includes(agent.friendlyName) ? now_ : null;
  }

  function mark(agentId: string, label: string, cs: CloudSignIn, why: CloudSignInEnd): void {
    updateCloudSignIn(agentId, label, cs.id, (r) => (r.cloudSecret.removal ? r : { ...r, cloudSecret: { ...r.cloudSecret, removal: { why, since: new Date(now()).toISOString() } } }));
  }

  /** Marks what must go, notes a changed expiry, and lists the work. */
  function plan(): Job[] {
    for (const { agent, label, rec } of cloudRecords(agents())) {
      const cs = rec.cloudSecret;
      if (cs.removal) continue;
      const why = endOf(agent, cs);
      if (why) { mark(agent.id, label, cs, why); continue; }
      const entry = store?.secretById(cs.id).entry;
      const expiresAt = entry?.expiresAt ?? undefined;
      if (entry && expiresAt !== cs.expiresAt) {
        updateCloudSignIn(agent.id, label, cs.id, (r) => {
          const { expiresAt: _old, ...rest } = r.cloudSecret;
          return { ...r, cloudSecret: { ...rest, ...(expiresAt !== undefined ? { expiresAt } : {}) } };
        });
      }
    }
    return cloudRecords(agents()).flatMap(({ agent, label, rec }): Job[] => {
      if (rec.cloudSecret.removal) return [{ agent, label, rec, what: 'remove' }];
      return renewal(agent, rec.cloudSecret) ? [{ agent, label, rec, what: 'renew' }] : [];
    });
  }

  async function sendJob(job: Job): Promise<boolean> {
    const { agent, label } = job;
    const id = job.rec.cloudSecret.id;
    const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
    const strategy = getStrategy(agent);
    const exec = async (cmd: string): Promise<string> => {
      const r = await strategy.execCommand(cmd, COMMAND_TIMEOUT_MS);
      if (r.code !== 0) throw new Error('the command failed on the member');
      return r.stdout;
    };
    const removeFile = async (): Promise<boolean> => {
      await exec(cmds.gitCredentialHelperRemove(PROVIDER_HOSTS[job.rec.provider], label, job.rec.scopeUrl, agent.id)).catch(() => {});
      return (await exec(cmds.gitCredentialHelperCheck(label, agent.id))).includes(GIT_HELPER_GONE);
    };
    // The record now, not the one the plan saw.
    const rec = getAgent(agent.id)?.vcsCredentials?.[label];
    if (rec?.cloudSecret?.id !== id) return true;
    if (rec.cloudSecret.removal) {
      const { why } = rec.cloudSecret.removal;
      if (!await removeFile()) return false;
      if (updateCloudSignIn(agent.id, label, id, () => null)) {
        cancelCredentialCleanup(agent.id, label);
        deps.log(`cloud secret ${logSafe(rec.cloudSecret.name)}: the git sign-in "${label}" of member ${logSafe(agent.friendlyName)} was removed: ${cloudSignInEndText(why)}`);
      }
      return true;
    }
    const next = renewal(agent, rec.cloudSecret);
    if (!next) return true;
    const deployed = await vcsProviderServices[rec.provider].deploy(agent, cmds, exec, {
      // One field per provider; the others only end up in the metadata, which is dropped here.
      type: 'pat', token: next.value, api_token: next.value, pat: next.value, workspace: '', org_url: rec.scopeUrl, ghLogin: 'cloud-secret',
    }, label, rec.scopeUrl);
    if (!deployed.success) return false;
    const still = updateCloudSignIn(agent.id, label, id, (r) => {
      // The expiry the person gave was the old token's.
      const { expiresAt: _old, ...rest } = r;
      return { ...rest, cloudSecret: { ...r.cloudSecret, valueVersion: next.valueVersion } };
    });
    if (!still) {
      // The sign-in was dropped meanwhile (another process): leave no file nobody knows of.
      return getAgent(agent.id)?.vcsCredentials?.[label] ? true : removeFile();
    }
    cancelCredentialCleanup(agent.id, label);
    deps.log(`cloud secret ${logSafe(rec.cloudSecret.name)}: the git sign-in "${label}" of member ${logSafe(agent.friendlyName)} was written again with the new value`);
    return true;
  }

  /** The jobs of one member, one after the other. Returns how many are still open. */
  async function forMember(jobs: Job[]): Promise<number> {
    const { agent } = jobs[0];
    let reachable = false;
    try { reachable = (await getStrategy(agent).testConnection()).ok; } catch { /* not reachable */ }
    let open = 0;
    for (const job of jobs) {
      if (stopped) return open + 1;
      let done = false;
      let busy = false;
      if (reachable) {
        try {
          const r = await asVcsUpkeep(agent.id, job.label, () => sendJob(job));
          busy = r === 'busy';
          done = r === true;
        } catch { /* tried again */ }
      }
      const key = `${agent.id}|${job.label}|${job.what}`;
      if (done) { failing.delete(key); continue; }
      open++;
      if (busy || failing.has(key)) continue;
      failing.add(key);
      deps.log(`cloud secret ${logSafe(job.rec.cloudSecret.name)}: the git sign-in "${job.label}" of member ${logSafe(agent.friendlyName)} could not be ${job.what === 'remove' ? 'removed' : 'written again with the new value'} (${reachable ? 'the command did not work there' : 'the member cannot be reached'}); it is tried again until it works`);
    }
    return open;
  }

  async function pass(): Promise<void> {
    const byMember = new Map<string, Job[]>();
    for (const j of plan()) byMember.set(j.agent.id, [...(byMember.get(j.agent.id) ?? []), j]);
    left = byMember.size === 0 ? 0 : (await Promise.all([...byMember.values()].map(forMember))).reduce((a, b) => a + b, 0);
  }

  function armExpiry(): void {
    if (expiryTimer !== null) deps.clearTimeout(expiryTimer);
    expiryTimer = null;
    const next = cloudRecords(agents()).filter(({ rec }) => !rec.cloudSecret.removal && rec.cloudSecret.expiresAt !== undefined).map(({ rec }) => rec.cloudSecret.expiresAt!);
    if (stopped || next.length === 0) return;
    expiryTimer = deps.setTimeout(() => { expiryTimer = null; reconcile(); }, Math.min(MAX_TIMER_MS, Math.max(0, Math.min(...next) - now())));
  }

  function reconcile(): void {
    if (stopped) return;
    if (running) { again = true; return; }
    if (retryTimer !== null) { deps.clearTimeout(retryTimer); retryTimer = null; }
    running = (async () => {
      try { await pass(); } catch { left = Math.max(left, 1); }
    })().finally(() => {
      running = null;
      if (stopped) return;
      if (again) { again = false; reconcile(); return; }
      armExpiry();
      if (left === 0) { attempt = 0; return; }
      retryTimer = deps.setTimeout(() => { retryTimer = null; reconcile(); }, Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(attempt, 10)));
      attempt++;
    });
  }

  return {
    reconcile,
    endAll(why) {
      for (const { agent, label, rec } of cloudRecords(agents())) mark(agent.id, label, rec.cloudSecret, why);
      reconcile();
    },
    open: () => left > 0 || running !== null,
    async idle() { while (running) await running; },
    stop() {
      stopped = true;
      for (const t of [retryTimer, expiryTimer]) if (t !== null) deps.clearTimeout(t);
    },
  };
}

/** Timers that do not keep the server alive. */
export const signInTimers = {
  setTimeout: (fn: () => void, ms: number): unknown => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * The use of cloud secrets has ended on this computer (it left the workspace,
 * or cloud.deviceSync is off): deletes the stored ones and removes every git
 * sign-in made from one, trying until all of it is done.
 */
export function endCloudSecrets(why: 'left' | 'off', log: (msg: string) => void, timers: Pick<CloudSignInDeps, 'setTimeout' | 'clearTimeout'> = signInTimers): CloudSignIns {
  let stopped = false;
  let timer: unknown = null;
  let told = false;
  const file = cloudSecretsPath();
  const removeFile = (): void => {
    timer = null;
    if (stopped) return;
    try {
      sweepSecretTemp(file);
      deleteSecretFile(file);
      log(`cloud secrets: ${cloudSignInEndText(why)}; the stored cloud secrets are deleted, and the git sign-ins made from them are removed`);
    } catch {
      if (!told) log('cloud secrets: the file with the stored cloud secrets could not be deleted (another program may hold it); it is tried again until it works');
      told = true;
      timer = timers.setTimeout(removeFile, RETRY_FIRST_MS);
    }
  };
  removeFile();
  const signIns = createCloudSignIns({ store: null, join: () => null, log, ...timers });
  signIns.endAll(why);
  return { ...signIns, stop() { stopped = true; if (timer !== null) timers.clearTimeout(timer); signIns.stop(); } };
}
