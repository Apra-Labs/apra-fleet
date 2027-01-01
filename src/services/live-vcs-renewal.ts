/**
 * Renewal of git sign-ins whose token came from a live secret
 * (VcsCredentialRecord.liveSecret).
 *
 * The helper file on a member holds a short-lived token, and a remote member cannot
 * ask the orchestrator for a value, so the fleet server writes a new one before the old
 * one runs out: at the start of every dispatch (renewLiveVcsSignIns) and, while a
 * dispatch runs, from a timer armed at refreshAt (beginLiveVcsDispatch; for a
 * long_running task, beginLiveVcsTask). An idle member
 * is never written to: when its token expires the file goes and the record stays
 * (credential-cleanup.ts), so its next dispatch makes a new one. The member never
 * runs the helper and never sees its script.
 */
import type { Agent, VcsCredentialRecord } from '../types.js';
import { getAgent } from './registry.js';
import { changeVcsRecord, getVcsCredentials } from './vcs-credential-record.js';
import { askLiveHelperAgain, getLiveTokenStatus, resolveCommandSecret } from './live-secret-cache.js';
import { lookupLiveSecret } from './credential-store.js';
import { asVcsUpkeep } from './vcs-sign-in-guard.js';
import { vcsProviders } from './vcs/providers.js';
import { getStrategy } from './strategy.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { scheduleCredentialCleanup } from './credential-cleanup.js';
import { logWarn } from '../utils/log-helpers.js';
import { decryptPassword, encryptPassword, sha256Hex } from '../utils/crypto.js';
import { redactGitSignInOutput } from '../utils/redact-known-secrets.js';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** The next try of a timer renewal that failed. */
export const LIVE_VCS_RETRY_MS = 60_000;

/** The next look when a provision, a revoke or a clean-up holds the sign-in. */
const LIVE_VCS_BUSY_MS = 5_000;

/** Renewals of one member and label run one after the other. */
const chains = new Map<string, Promise<unknown>>();
/** The token last written per member and label, to mask it in what the member prints. Memory only. */
const lastTokens = new Map<string, string>();
/** After a failed renewal: when a timer tries again. */
const retryAt = new Map<string, number>();

/** busy: nothing was done, because something else is writing or removing this sign-in. */
type Renewal = { ok: true; busy?: boolean } | { ok: false; reason: string };
type LiveRecord = VcsCredentialRecord & { liveSecret: NonNullable<VcsCredentialRecord['liveSecret']> };

function timerKey(agentId: string, label: string): string { return `${agentId}|${label}`; }

function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const next = previous.then(run, run);
  const tail = next.catch(() => undefined);
  chains.set(key, tail);
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}

/** LiveVcsSecret.digest of a token. */
export function liveTokenDigest(token: string): string {
  return encryptPassword(sha256Hex(token));
}

function isOnMember(rec: LiveRecord, token: string): boolean {
  if (!rec.liveSecret.digest) return false;
  try { return decryptPassword(rec.liveSecret.digest) === sha256Hex(token); } catch { return false; }
}

function liveRecord(agentId: string, label: string): LiveRecord | undefined {
  const agent = getAgent(agentId);
  const rec = agent ? getVcsCredentials(agent)[label] : undefined;
  return rec?.liveSecret ? rec as LiveRecord : undefined;
}

/** What a renewal must find unchanged after the mint: not revoked and not provisioned again. */
function identity(rec: LiveRecord): string {
  const { name, field, refreshAt } = rec.liveSecret;
  return JSON.stringify([rec.provider, rec.scopeUrl, name, field, refreshAt]);
}

/** provision_vcs_auth wrote a token from a live secret: a dispatch that runs gets its timer now. */
export function noteLiveVcsSignIn(agentId: string, label: string, token: string): void {
  lastTokens.set(timerKey(agentId, label), token);
  arm(agentId, label);
}

/** Mint and write the helper file of one label again. Moves refreshAt only once the write was confirmed. */
export async function renewLiveVcsSignIn(agentId: string, label: string): Promise<Renewal> {
  const key = timerKey(agentId, label);
  const outcome = await serialized(key, () => renewNow(agentId, label))
    .catch((): Renewal => ({ ok: false, reason: 'unexpected error while renewing' }));
  if (!outcome.ok) retryAt.set(key, Date.now() + LIVE_VCS_RETRY_MS);
  else if (!outcome.busy) retryAt.delete(key);
  return outcome;
}

async function renewNow(agentId: string, label: string): Promise<Renewal> {
  const rec = liveRecord(agentId, label);
  const agent = getAgent(agentId);
  // Revoked, removed, or already renewed by an earlier one in the queue.
  if (!agent || !rec || Date.parse(rec.liveSecret.refreshAt) > Date.now()) return { ok: true };
  const { name } = rec.liveSecret;

  // The mint runs outside the guard: a revoke does not wait for a slow helper.
  const entry = await resolveCommandSecret(name, agent.friendlyName);
  if (!entry) return { ok: false, reason: `the live secret ${name} no longer exists` };
  if ('denied' in entry) return { ok: false, reason: entry.denied };
  if ('expired' in entry) return { ok: false, reason: entry.expired };
  if ('failed' in entry) return { ok: false, reason: `E-LIVE-SECRET: ${entry.failed}` };
  if (entry.meta.kind !== 'live') return { ok: false, reason: `${name} is no longer a live secret; run provision_vcs_auth again` };

  const token = entry.plaintext;
  const refreshAt = entry.meta.refreshAt ?? new Date(Date.now() + LIVE_VCS_RETRY_MS).toISOString();
  const expiresAt = entry.meta.expiresAt;
  const onMember = isOnMember(rec, token);
  // A token that is due already is the old one: its helper failed, and it is served until it expires.
  const due = Date.parse(refreshAt) <= Date.now();
  // The helper prints the same token with a later expiry: still good, and nothing to write.
  const prolonged = onMember && !due && expiresAt !== undefined && !(Date.parse(expiresAt) <= Date.parse(rec.expiresAt ?? ''));
  let notRenewed: string | undefined;
  if (due) {
    const live = lookupLiveSecret(name);
    const why = live && getLiveTokenStatus(name, live).lastFailureReason;
    notRenewed = `E-LIVE-SECRET: no new token from live secret ${name}${why ? `: ${why}` : ''}`;
  } else if (onMember && !prolonged) {
    notRenewed = `the helper of live secret ${name} returned the same token again`;
    askLiveHelperAgain(name, token, Date.now() + LIVE_VCS_RETRY_MS / 2);
  }
  if (notRenewed && onMember) return { ok: false, reason: notRenewed };

  const written = await asVcsUpkeep(agentId, label, () => write(agentId, label, identity(rec), { token, refreshAt, expiresAt, skipFile: prolonged }));
  if (written === 'busy') return { ok: true, busy: true };
  return written.ok && notRenewed ? { ok: false, reason: notRenewed } : written;
}

/** Within the guard: write the token, unless the sign-in is another or gone by now. */
async function write(agentId: string, label: string, expected: string, next: { token: string; refreshAt: string; expiresAt?: string; skipFile: boolean }): Promise<Renewal> {
  const rec = liveRecord(agentId, label);
  const agent = getAgent(agentId);
  if (!agent || !rec || identity(rec) !== expected) return { ok: true };
  const key = timerKey(agentId, label);
  const { inputs, field } = rec.liveSecret;
  const redact = (text: string) => redactGitSignInOutput(text, [next.token, lastTokens.get(key)], typeof inputs.email === 'string' ? inputs.email : undefined);

  if (!next.skipFile) {
    const service = vcsProviders[rec.provider];
    const creds = service.buildCredentials?.({ ...inputs, provider: rec.provider, [field]: next.token } as never);
    if (creds === undefined || typeof creds === 'string') {
      return { ok: false, reason: typeof creds === 'string' ? redact(creds) : 'the provider cannot assemble its credentials' };
    }
    const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
    const strategy = getStrategy(agent);
    const exec = async (cmd: string): Promise<string> => {
      const result = await strategy.execCommand(cmd, 15000);
      if (result.code !== 0 && result.stderr) throw new Error(result.stderr);
      return result.stdout;
    };
    // Masked first, cut to its first line after: a wrapped token is found only in the whole text.
    const firstLine = (text: string) => redact(text).trim().split('\n')[0];
    try {
      const result = await service.deploy(agent, cmds, exec, creds, label, rec.scopeUrl);
      if (!result.success) return { ok: false, reason: firstLine(result.message) };
    } catch (err: any) {
      return { ok: false, reason: `the new token could not be written: ${firstLine(String(err?.message ?? err))}` };
    }
    lastTokens.set(key, next.token);
  }

  const kept = changeVcsRecord(agentId, label, (r) => (r.liveSecret
    ? { ...r, ...(next.expiresAt ? { expiresAt: next.expiresAt } : {}), liveSecret: { ...r.liveSecret, refreshAt: next.refreshAt, digest: liveTokenDigest(next.token) } }
    : undefined));
  if (kept) scheduleCredentialCleanup(agentId, label, next.expiresAt);
  return { ok: true };
}

/**
 * Renew every live-secret sign-in of the member whose refreshAt has passed, before a
 * dispatch builds its command. Never throws and never blocks the dispatch: a failure is
 * logged and comes back as one warning line per sign-in, for the tool result.
 */
export async function renewLiveVcsSignIns(agent: Agent): Promise<string[]> {
  const warnings: string[] = [];
  let fresh: Agent | undefined;
  try { fresh = getAgent(agent.id) ?? agent; } catch { return warnings; }
  for (const [label, rec] of Object.entries(getVcsCredentials(fresh))) {
    const live = rec.liveSecret;
    if (!live || Date.parse(live.refreshAt) > Date.now()) continue;
    const outcome = await renewLiveVcsSignIn(agent.id, label);
    if (outcome.ok) continue;
    const expiresAt = liveRecord(agent.id, label)?.expiresAt;
    const effect = expiresAt && Date.parse(expiresAt) <= Date.now()
      ? `its token expired at ${expiresAt}, so git on the member has no sign-in`
      : `git on the member may fail once the current token expires${expiresAt ? ` at ${expiresAt}` : ''}`;
    const line = `VCS sign-in ${label} could not be renewed: ${outcome.reason}; ${effect}.`;
    logWarn('live_vcs_renewal', line, agent);
    warnings.push(`[WARN] ${line}`);
  }
  return warnings;
}

// --- timers while a dispatch runs ---

const running = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function disarm(key: string): void {
  const t = timers.get(key);
  if (t) clearTimeout(t);
  timers.delete(key);
}

function arm(agentId: string, label: string, delayOverrideMs?: number): void {
  const key = timerKey(agentId, label);
  disarm(key);
  if ((running.get(agentId) ?? 0) <= 0) return;
  const live = liveRecord(agentId, label)?.liveSecret;
  if (!live) return;
  // Not before the minute after a failed try is over, whoever made that try.
  setTimer(agentId, label, delayOverrideMs ?? Math.max(0, Date.parse(live.refreshAt) - Date.now(), (retryAt.get(key) ?? 0) - Date.now()));
}

function setTimer(agentId: string, label: string, wait: number): void {
  const key = timerKey(agentId, label);
  disarm(key);
  const timer = setTimeout(() => {
    timers.delete(key);
    void fire(agentId, label);
  }, Math.min(wait, MAX_TIMEOUT_MS));
  timer.unref?.();
  timers.set(key, timer);
}

/** Never rejects: nothing waits for it, and an unhandled rejection would end the server. */
async function fire(agentId: string, label: string): Promise<void> {
  try {
    await renewFromTimer(agentId, label);
  } catch (err) {
    if ((running.get(agentId) ?? 0) <= 0) return;
    // The kind of error only: the text of a JSON error quotes the file.
    const kind = (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.name : 'unknown');
    logWarn('live_vcs_renewal', `VCS sign-in ${label} could not be renewed: unexpected error (${kind}); trying again in one minute while a dispatch runs.`);
    // Not arm(): it reads the registry, which may be what failed.
    setTimer(agentId, label, LIVE_VCS_RETRY_MS);
  }
}

async function renewFromTimer(agentId: string, label: string): Promise<void> {
  if ((running.get(agentId) ?? 0) <= 0) return;
  // A long_running task leaves nothing here when it ends: ask the member first.
  await pruneEndedTasks(agentId);
  if ((running.get(agentId) ?? 0) <= 0) return;
  const agent = getAgent(agentId);
  const live = liveRecord(agentId, label)?.liveSecret;
  if (!agent || !live) return;
  // An early wake-up (a capped delay) only arms again.
  if (Date.parse(live.refreshAt) > Date.now()) { arm(agentId, label); return; }
  const outcome = await renewLiveVcsSignIn(agentId, label);
  if (outcome.ok) { arm(agentId, label, outcome.busy ? LIVE_VCS_BUSY_MS : undefined); return; }
  logWarn('live_vcs_renewal', `VCS sign-in ${label} could not be renewed: ${outcome.reason}; trying again in one minute while a dispatch runs.`, agent);
  arm(agentId, label);
}

/**
 * A dispatch to this member is running: arm a renewal timer for each of its live-secret
 * sign-ins. Returns the end of the dispatch; the timers stop when the last one ends.
 */
export function beginLiveVcsDispatch(agentId: string): () => void {
  running.set(agentId, (running.get(agentId) ?? 0) + 1);
  try {
    const agent = getAgent(agentId);
    if (agent) {
      for (const [label, rec] of Object.entries(getVcsCredentials(agent))) {
        if (rec.liveSecret && !timers.has(timerKey(agentId, label))) arm(agentId, label);
      }
    }
  } catch { /* a timer is best effort; dispatch-start renewal remains */ }
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (running.get(agentId) ?? 1) - 1;
    if (left > 0) { running.set(agentId, left); return; }
    running.delete(agentId);
    for (const key of [...timers.keys()]) if (key.startsWith(`${agentId}|`)) disarm(key);
  };
}

// --- long_running tasks ---

interface LiveVcsTask { agentId: string; end: () => void; stillRunning: () => Promise<boolean> }
const tasks = new Map<string, LiveVcsTask>();

/**
 * A long_running task was launched on this member: it counts as a running dispatch
 * until endLiveVcsTask, or until a timer finds through stillRunning that it ended
 * (nothing reports the end of a detached task by itself). A member with no
 * live-secret sign-in registers nothing.
 */
export function beginLiveVcsTask(agentId: string, taskId: string, stillRunning: () => Promise<boolean>): void {
  try {
    const agent = getAgent(agentId);
    if (!agent || !Object.values(getVcsCredentials(agent)).some((r) => r.liveSecret)) return;
  } catch { return; }
  endLiveVcsTask(taskId);
  tasks.set(taskId, { agentId, end: beginLiveVcsDispatch(agentId), stillRunning });
}

/** monitor_task saw this task running: renew for it from now on, if that is not done already. */
export function keepLiveVcsTask(agentId: string, taskId: string, stillRunning: () => Promise<boolean>): void {
  if (!tasks.has(taskId)) beginLiveVcsTask(agentId, taskId, stillRunning);
}

/** The task ended (monitor_task saw it finish, or its launch failed). */
export function endLiveVcsTask(taskId: string): void {
  const task = tasks.get(taskId);
  if (!task) return;
  tasks.delete(taskId);
  task.end();
}

/** Registered long_running tasks of a member (tests and diagnostics). */
export function liveVcsTasksOf(agentId: string): string[] {
  return [...tasks].filter(([, t]) => t.agentId === agentId).map(([id]) => id);
}

/** End each task of the member that the member says is over. A probe that fails keeps the task. */
async function pruneEndedTasks(agentId: string): Promise<void> {
  for (const [taskId, task] of [...tasks]) {
    if (task.agentId !== agentId) continue;
    let alive = true;
    try { alive = await task.stillRunning(); } catch { alive = true; }
    if (!alive) endLiveVcsTask(taskId);
  }
}

/** Stop a label's timer (revoke, remove_member, or a new sign-in of the label). */
export function stopLiveVcsRenewal(agentId: string, label?: string): void {
  for (const key of [...timers.keys(), ...lastTokens.keys(), ...retryAt.keys()]) {
    if (label === undefined ? !key.startsWith(`${agentId}|`) : key !== timerKey(agentId, label)) continue;
    disarm(key);
    lastTokens.delete(key);
    retryAt.delete(key);
  }
  // The member is gone: its long_running tasks no longer hold a dispatch open.
  if (label === undefined) for (const taskId of liveVcsTasksOf(agentId)) endLiveVcsTask(taskId);
}

/** Test helper: forget every timer and count. */
export function resetLiveVcsRenewal(): void {
  for (const key of [...timers.keys()]) disarm(key);
  running.clear();
  chains.clear();
  lastTokens.clear();
  retryAt.clear();
  tasks.clear();
}

