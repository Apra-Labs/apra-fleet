/**
 * Renewal of git sign-ins whose token came from a live secret
 * (VcsCredentialRecord.liveSecret).
 *
 * The helper file on a member holds a short-lived token, and a remote member cannot
 * ask the orchestrator for a value, so the fleet server writes a new one before the old
 * one runs out: at the start of every dispatch (renewLiveVcsSignIns) and, while a
 * dispatch runs, from a timer armed at refreshAt (beginLiveVcsDispatch; for a
 * long_running task, beginLiveVcsTask). An idle member
 * is never written to. The member never runs the helper and never sees its script.
 */
import type { Agent } from '../types.js';
import { getAgent } from './registry.js';
import { changeVcsRecord, getVcsCredentials } from './vcs-credential-record.js';
import { resolveCommandSecret } from './live-secret-cache.js';
import { vcsProviders } from './vcs/providers.js';
import { getStrategy } from './strategy.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { scheduleCredentialCleanup } from './credential-cleanup.js';
import { logWarn } from '../utils/log-helpers.js';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** The next try of a timer renewal that failed. */
export const LIVE_VCS_RETRY_MS = 60_000;

/** Renewals of one member and label run one after the other. */
const chains = new Map<string, Promise<unknown>>();

type Renewal = { ok: true } | { ok: false; reason: string };

function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const next = previous.then(run, run);
  const tail = next.catch(() => undefined);
  chains.set(key, tail);
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}

/** Mint and write the helper file of one label again. Moves refreshAt only once the write was confirmed. */
export function renewLiveVcsSignIn(agentId: string, label: string): Promise<Renewal> {
  return serialized(`${agentId}|${label}`, () => renewNow(agentId, label));
}

async function renewNow(agentId: string, label: string): Promise<Renewal> {
  const agent = getAgent(agentId);
  const rec = agent ? getVcsCredentials(agent)[label] : undefined;
  const live = rec?.liveSecret;
  if (!agent || !rec || !live) return { ok: false, reason: 'the sign-in has no live secret any more' };
  // A renewal that an earlier one in the queue already did.
  if (Date.parse(live.refreshAt) > Date.now()) return { ok: true };

  const entry = await resolveCommandSecret(live.name, agent.friendlyName);
  if (!entry) return { ok: false, reason: `the live secret ${live.name} no longer exists` };
  if ('denied' in entry) return { ok: false, reason: entry.denied };
  if ('expired' in entry) return { ok: false, reason: entry.expired };
  if ('failed' in entry) return { ok: false, reason: `E-LIVE-SECRET: ${entry.failed}` };

  const service = vcsProviders[rec.provider];
  const creds = service.buildCredentials?.({ ...live.inputs, provider: rec.provider, [live.field]: entry.plaintext } as never);
  if (creds === undefined || typeof creds === 'string') {
    return { ok: false, reason: typeof creds === 'string' ? creds : 'the provider cannot assemble its credentials' };
  }
  const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
  const strategy = getStrategy(agent);
  const exec = async (cmd: string): Promise<string> => {
    const result = await strategy.execCommand(cmd, 15000);
    if (result.code !== 0 && result.stderr) throw new Error(result.stderr);
    return result.stdout;
  };
  let result;
  try {
    result = await service.deploy(agent, cmds, exec, creds, label, rec.scopeUrl);
  } catch (err: any) {
    return { ok: false, reason: `the new token could not be written: ${String(err?.message ?? err).split('\n')[0]}` };
  }
  if (!result.success) return { ok: false, reason: result.message };

  const expiresAt = (result.metadata?.expiresAt as string | undefined) ?? entry.meta.expiresAt;
  const refreshAt = entry.meta.refreshAt ?? new Date(Date.now() + 60_000).toISOString();
  changeVcsRecord(agentId, label, (r) => (r.liveSecret
    ? { ...r, ...(expiresAt ? { expiresAt } : {}), liveSecret: { ...r.liveSecret, refreshAt } }
    : undefined));
  scheduleCredentialCleanup(agentId, label, expiresAt);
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
    let outcome: Renewal;
    try { outcome = await renewLiveVcsSignIn(agent.id, label); } catch (err: any) {
      outcome = { ok: false, reason: 'unexpected error while renewing' };
    }
    if (outcome.ok) continue;
    const line = `VCS sign-in ${label} could not be renewed: ${outcome.reason}; git on the member may fail once the current token expires${rec.expiresAt ? ` at ${rec.expiresAt}` : ''}.`;
    logWarn('live_vcs_renewal', line, agent);
    warnings.push(`[WARN] ${line}`);
  }
  return warnings;
}

// --- timers while a dispatch runs ---

const running = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function timerKey(agentId: string, label: string): string { return `${agentId}|${label}`; }

function disarm(key: string): void {
  const t = timers.get(key);
  if (t) clearTimeout(t);
  timers.delete(key);
}

function arm(agentId: string, label: string, delayOverrideMs?: number): void {
  const key = timerKey(agentId, label);
  disarm(key);
  if ((running.get(agentId) ?? 0) <= 0) return;
  const agent = getAgent(agentId);
  const live = agent ? getVcsCredentials(agent)[label]?.liveSecret : undefined;
  if (!agent || !live) return;
  const wait = delayOverrideMs ?? Math.max(0, Date.parse(live.refreshAt) - Date.now());
  const timer = setTimeout(() => {
    timers.delete(key);
    void fire(agentId, label);
  }, Math.min(wait, MAX_TIMEOUT_MS));
  timer.unref?.();
  timers.set(key, timer);
}

async function fire(agentId: string, label: string): Promise<void> {
  if ((running.get(agentId) ?? 0) <= 0) return;
  // A long_running task leaves nothing here when it ends: ask the member first.
  await pruneEndedTasks(agentId);
  if ((running.get(agentId) ?? 0) <= 0) return;
  const agent = getAgent(agentId);
  const live = agent ? getVcsCredentials(agent)[label]?.liveSecret : undefined;
  if (!agent || !live) return;
  // An early wake-up (a capped delay) only arms again.
  if (Date.parse(live.refreshAt) > Date.now()) { arm(agentId, label); return; }
  let outcome: Renewal;
  try { outcome = await renewLiveVcsSignIn(agentId, label); } catch { outcome = { ok: false, reason: 'unexpected error while renewing' }; }
  if (outcome.ok) { arm(agentId, label); return; }
  logWarn('live_vcs_renewal', `VCS sign-in ${label} could not be renewed: ${outcome.reason}; trying again in one minute while a dispatch runs.`, agent);
  arm(agentId, label, LIVE_VCS_RETRY_MS);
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
  for (const key of [...timers.keys()]) {
    if (label === undefined ? key.startsWith(`${agentId}|`) : key === timerKey(agentId, label)) disarm(key);
  }
  // The member is gone: its long_running tasks no longer hold a dispatch open.
  if (label === undefined) for (const taskId of liveVcsTasksOf(agentId)) endLiveVcsTask(taskId);
}

/** Test helper: forget every timer and count. */
export function resetLiveVcsRenewal(): void {
  for (const key of [...timers.keys()]) disarm(key);
  running.clear();
  chains.clear();
  tasks.clear();
}

