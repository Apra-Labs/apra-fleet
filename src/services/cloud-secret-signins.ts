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
 *  - A renewal counts only once the member confirmed, by a digest, that git gets
 *    the new value there.
 *  - A new value that cannot be written on the member (a line break in it) is
 *    not sent: the old sign-in stays until the secret has another version.
 *  - A deploy from a cloud secret over a sign-in of another kind that broke off
 *    leaves a note (`unsettled`). The file is taken for a cloud one only when
 *    its digest is that of the cloud value; else the note is dropped.
 *  - Each member is worked on by itself: one that hangs holds up no other.
 *  - A member that cannot be reached is tried again, first after a minute, then
 *    at growing intervals up to half an hour. The log names the member.
 *
 * No text here quotes what a member or a transport answered: it could hold the
 * value that was sent.
 */
import type { Agent, CloudSignIn, CloudSignInEnd, UnsettledCloudDeploy, VcsCredentialRecord } from '../types.js';
import type { CloudSecretStore } from './cloud-secret-store.js';
import { getOsCommands } from '../os/index.js';
import { cutLineEnd } from '../os/git-sign-in-value.js';
import { GIT_HELPER_NO_PASSWORD, GIT_HELPER_SHA256, GIT_HELPER_UNRESTRICTED } from '../os/os-commands.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { decryptPassword, sha256Hex } from '../utils/crypto.js';
import { logSafe } from './cloud-http.js';
import { cancelCredentialCleanup } from './credential-cleanup.js';
import { cloudSidePolicy } from './credential-store.js';
import { deleteSecretFile, sweepSecretTemp } from './cloud-secret-file.js';
import { cloudSecretsPath } from './cloud-secret-gate.js';
import { getAgent, getAllAgents } from './registry.js';
import { isGitProvider, writeLocalSignIn } from './vcs-local-sign-in.js';
import { getStrategy } from './strategy.js';
import { UNRESTRICTED_SIGN_IN_TEXT, changeVcsRecord, cloudSignInEndText, updateCloudSignIn } from './vcs-credential-record.js';
import { removeCloudSignInFile, vcsProviderServices } from './vcs-credential-revoke.js';
import { asVcsUpkeep } from './vcs-sign-in-guard.js';

export const RETRY_FIRST_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;
/** A command whose answer was lost can still run on the member for this long. */
export const SETTLE_AFTER_MS = 2 * 60_000;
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
  /** Resolves when no work is running (tests). */
  idle(): Promise<void>;
  stop(): void;
}

type CloudRecord = VcsCredentialRecord & { cloudSecret: CloudSignIn };
type NotedRecord = VcsCredentialRecord & { unsettled: UnsettledCloudDeploy };
interface Job { agent: Agent; label: string; name: string; what: 'remove' | 'renew' | 'settle' }

const COULD_NOT = { remove: 'could not be removed', renew: 'could not be written again with the new value', settle: 'could not be checked after a deploy from this secret broke off' };

function cloudRecords(agents: Agent[]): { agent: Agent; label: string; rec: CloudRecord }[] {
  return agents.flatMap((agent) => Object.entries(agent.vcsCredentials ?? {})
    .filter((e): e is [string, CloudRecord] => !!e[1].cloudSecret)
    .map(([label, rec]) => ({ agent, label, rec })));
}

function notedRecords(agents: Agent[]): { agent: Agent; label: string; rec: NotedRecord }[] {
  return agents.flatMap((agent) => Object.entries(agent.vcsCredentials ?? {})
    .filter((e): e is [string, NotedRecord] => !!e[1].unsettled)
    .map(([label, rec]) => ({ agent, label, rec })));
}

export function createCloudSignIns(deps: CloudSignInDeps): CloudSignIns {
  const now = deps.now ?? (() => Date.now());
  const store = deps.store;
  let stopped = false;
  /** Members that are worked on now, and those that need another turn after it. */
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();
  /** Members with open work, and their next try. */
  const open = new Set<string>();
  const retries = new Map<string, { attempt: number; timer: unknown }>();
  let expiryTimer: unknown = null;
  /** Why every sign-in is to go, kept until the cloud sends a list again: marking them can fail and is then tried again. */
  let ending: CloudSignInEnd | null = null;
  const failing = new Set<string>();
  /** Members where a sign-in file could not be restricted: logged once. */
  const unrestricted = new Set<string>();
  /** New values that cannot be written on a member: logged once for each version. */
  const unusable = new Set<string>();

  function agents(): Agent[] {
    try { return getAllAgents(); } catch { return []; }
  }

  /** Why a sign-in must go, or null while nothing says so for certain. */
  function endOf(agent: Agent, cs: CloudSignIn): CloudSignInEnd | null {
    if (ending && !store?.manifestKnown()) return ending;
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
      // Shared with nobody: that needs no known id.
      if (entry.members.length === 0 || (ids.size > 0 && !entry.members.some((m) => ids.has(m as string)))) return 'not-for-member';
    }
    return null;
  }

  /** The value to write again, when the member holds another version and may have the new one, and it can be written there. */
  function renewal(agent: Agent, label: string, cs: CloudSignIn): { value: string; valueVersion: number } | null {
    if (!store || cs.removal) return null;
    const entry = store.secretById(cs.id).entry;
    const now_ = entry && entry.valueVersion !== cs.valueVersion ? store.usableValue(cs.id) : null;
    if (!entry || !now_ || now_.valueVersion === cs.valueVersion) return null;
    const { members } = cloudSidePolicy(store, entry);
    if (members !== '*' && !members.includes(agent.friendlyName)) return null;
    const value = cutLineEnd(now_.value);
    const problem = value === '' ? 'is empty' : getOsCommands(getAgentOS(agent), getAgentShell(agent)).gitSignInValueProblem(value);
    if (!problem) return { value, valueVersion: now_.valueVersion };
    const key = `${agent.id}|${label}|${cs.id}|${now_.valueVersion}`;
    if (!unusable.has(key)) {
      unusable.add(key);
      deps.log(`cloud secret ${logSafe(cs.name)}: its new value ${problem}, so the git sign-in "${label}" of member ${logSafe(agent.friendlyName)} is not renewed and keeps the old value. Save the secret again in the cloud console: only the token itself, in one line`);
    }
    return null;
  }

  function markNote(agentId: string, label: string, why: CloudSignInEnd): void {
    changeVcsRecord(agentId, label, (r) => (!r.unsettled || r.unsettled.cloudSecret.removal ? undefined
      : { ...r, unsettled: { ...r.unsettled, cloudSecret: { ...r.unsettled.cloudSecret, removal: { why, since: new Date(now()).toISOString() } } } }));
  }

  function mark(agentId: string, label: string, cs: CloudSignIn, why: CloudSignInEnd): void {
    updateCloudSignIn(agentId, label, cs.id, (r) => (r.cloudSecret.removal ? r : { ...r, cloudSecret: { ...r.cloudSecret, removal: { why, since: new Date(now()).toISOString() } } }));
  }

  /** Marks what must go, notes a changed expiry, and lists the work. */
  function plan(): Job[] {
    if (store?.manifestKnown()) ending = null;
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
    for (const { agent, label, rec } of notedRecords(agents())) {
      const why = rec.unsettled.cloudSecret.removal ? null : endOf(agent, rec.unsettled.cloudSecret);
      if (why) markNote(agent.id, label, why);
    }
    const fresh = agents();
    return [
      ...notedRecords(fresh).map(({ agent, label, rec }): Job => ({ agent, label, name: rec.unsettled.cloudSecret.name, what: 'settle' })),
      ...cloudRecords(fresh).flatMap(({ agent, label, rec }): Job[] => {
        const { name } = rec.cloudSecret;
        if (rec.cloudSecret.removal) return [{ agent, label, name, what: 'remove' }];
        return renewal(agent, label, rec.cloudSecret) ? [{ agent, label, name, what: 'renew' }] : [];
      }),
    ];
  }

  /** True: done. False: to be tried again. 'wait': it is too early to tell. */
  async function sendJob(job: Job): Promise<boolean | 'wait'> {
    const { agent, label } = job;
    const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
    const strategy = getStrategy(agent);
    const exec = async (cmd: string): Promise<string> => {
      const r = await strategy.execCommand(cmd, COMMAND_TIMEOUT_MS);
      if (r.code !== 0) throw new Error(r.stderr?.includes(GIT_HELPER_NO_PASSWORD) ? GIT_HELPER_NO_PASSWORD : 'the command failed on the member');
      if (r.stdout.includes(GIT_HELPER_UNRESTRICTED) && !unrestricted.has(agent.id)) {
        unrestricted.add(agent.id);
        deps.log(`cloud secrets: member ${logSafe(agent.friendlyName)}: ${UNRESTRICTED_SIGN_IN_TEXT}`);
      }
      return r.stdout;
    };
    // The record now, not the one the plan saw.
    const rec = getAgent(agent.id)?.vcsCredentials?.[label];
    const removeFile = (): Promise<boolean> => removeCloudSignInFile(agent, { provider: rec!.provider, label, scopeUrl: rec!.scopeUrl, memberScoped: true }, cmds, exec);
    /** Whether git gets the value with this digest on the member. */
    const holds = async (digest: string): Promise<boolean> => (await exec(cmds.gitCredentialHelperDigest(label, agent.id))).includes(GIT_HELPER_SHA256 + digest);
    if (rec?.unsettled) {
      const note = rec.unsettled;
      const drop = (): boolean => changeVcsRecord(agent.id, label, (r) => { const { unsettled: _done, ...rest } = r; return rest; });
      // A file that gives no password does not hold the value.
      if (await holds(decryptPassword(note.digest)).catch((e: Error) => { if (e.message !== GIT_HELPER_NO_PASSWORD) throw e; return false; })) {
        if (!rec.memberScoped) {
          // The recorded sign-in is the shared file of an older release; the member's own file is only the cloud one.
          if (!await removeFile()) return false;
          drop();
          return true;
        }
        changeVcsRecord(agent.id, label, () => ({ provider: note.provider, scopeUrl: note.scopeUrl, memberScoped: true, cloudSecret: note.cloudSecret }));
        cancelCredentialCleanup(agent.id, label);
        again.add(agent.id);
        deps.log(`cloud secret ${logSafe(note.cloudSecret.name)}: the git sign-in "${label}" of member ${logSafe(agent.friendlyName)} holds its value, although the deploy was reported as failed; it now follows this secret`);
        return true;
      }
      if (now() - Date.parse(note.since) < SETTLE_AFTER_MS) return 'wait';
      drop();
      return true;
    }
    if (!rec?.cloudSecret) return true;
    const id = rec.cloudSecret.id;
    if (rec.cloudSecret.removal) {
      const { why } = rec.cloudSecret.removal;
      if (!await removeFile()) return false;
      if (updateCloudSignIn(agent.id, label, id, () => null)) {
        cancelCredentialCleanup(agent.id, label);
        deps.log(`cloud secret ${logSafe(rec.cloudSecret.name)}: the git sign-in "${label}" of member ${logSafe(agent.friendlyName)} was removed: ${cloudSignInEndText(why)}`);
      }
      return true;
    }
    const next = renewal(agent, label, rec.cloudSecret);
    if (!next) return true;
    // A member that an order of the console made: its token is on no command line, at a renewal either.
    const deployed = agent.cloudOrder && agent.agentType === 'local' && isGitProvider(rec.provider) ? { success: await writeLocalSignIn(agent, rec.provider, label, next.value) } : await vcsProviderServices[rec.provider].deploy(agent, cmds, exec, {
      // One field per provider; the others only end up in the metadata, which is dropped here.
      type: 'pat', token: next.value, api_token: next.value, pat: next.value, workspace: '', org_url: rec.scopeUrl, ghLogin: 'cloud-secret',
    }, label, rec.scopeUrl);
    if (!deployed.success || !await holds(sha256Hex(next.value))) return false;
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
    if (jobs.length === 0) return 0;
    const { agent } = jobs[0];
    let reachable = false;
    try { reachable = (await getStrategy(agent).testConnection()).ok; } catch { /* not reachable */ }
    let left = 0;
    for (const job of jobs) {
      if (stopped) return left + 1;
      let r: boolean | 'busy' | 'wait' = false;
      if (reachable) {
        try { r = await asVcsUpkeep(agent.id, job.label, () => sendJob(job)); } catch { /* tried again */ }
      }
      const key = `${agent.id}|${job.label}|${job.what}`;
      if (r === true) { failing.delete(key); continue; }
      left++;
      if (r !== false || failing.has(key)) continue;
      failing.add(key);
      deps.log(`cloud secret ${logSafe(job.name)}: the git sign-in "${job.label}" of member ${logSafe(agent.friendlyName)} ${COULD_NOT[job.what]} (${reachable ? 'the command did not work there' : 'the member cannot be reached'}); it is tried again until it works`);
    }
    return left;
  }

  function armExpiry(): void {
    if (expiryTimer !== null) deps.clearTimeout(expiryTimer);
    expiryTimer = null;
    const next = cloudRecords(agents()).filter(({ rec }) => !rec.cloudSecret.removal && rec.cloudSecret.expiresAt !== undefined).map(({ rec }) => rec.cloudSecret.expiresAt!);
    if (stopped || next.length === 0) return;
    const ms = Math.min(...next) - now();
    // Past and still not marked: the records could not be written. Not at once again.
    expiryTimer = deps.setTimeout(() => { expiryTimer = null; reconcile(); }, ms > 0 ? Math.min(MAX_TIMER_MS, ms) : RETRY_FIRST_MS);
  }

  /** The work of one member, by the records as they are when it starts. */
  function work(id: string): void {
    if (stopped) return;
    if (running.has(id)) { again.add(id); return; }
    const before = retries.get(id);
    if (before) deps.clearTimeout(before.timer);
    const run = (async () => {
      let left = 1;
      try { left = await forMember(plan().filter((j) => j.agent.id === id)); } catch { /* tried again */ }
      if (left > 0) open.add(id); else open.delete(id);
    })().finally(() => {
      running.delete(id);
      if (stopped) return;
      if (again.delete(id)) { work(id); return; }
      armExpiry();
      if (!open.has(id)) { retries.delete(id); return; }
      const attempt = retries.get(id)?.attempt ?? 0;
      retries.set(id, { attempt: attempt + 1, timer: deps.setTimeout(() => work(id), Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(attempt, 10))) });
    });
    running.set(id, run);
  }

  function reconcile(): void {
    if (stopped) return;
    let ids: string[];
    // The records could not be written: each member with one is looked at (and tried again) by itself.
    try { ids = plan().map((j) => j.agent.id); } catch { ids = [...cloudRecords(agents()), ...notedRecords(agents())].map((r) => r.agent.id); }
    for (const id of new Set([...ids, ...open])) work(id);
    armExpiry();
  }

  return {
    reconcile,
    endAll(why) {
      ending = why;
      try {
        for (const { agent, label, rec } of cloudRecords(agents())) mark(agent.id, label, rec.cloudSecret, why);
        for (const { agent, label } of notedRecords(agents())) markNote(agent.id, label, why);
      } catch { /* the records could not be written: marked by a later try */ }
      reconcile();
    },
    open: () => open.size > 0 || running.size > 0,
    async idle() { while (running.size > 0) await Promise.all(running.values()); },
    stop() {
      stopped = true;
      for (const r of retries.values()) deps.clearTimeout(r.timer);
      if (expiryTimer !== null) deps.clearTimeout(expiryTimer);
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
