/**
 * Keeps two writers of one git sign-in file (a member and a label) apart: a
 * provision, revoke or remove_member a person asked for, and the upkeep of the
 * sign-ins made from cloud secrets (cloud-secret-signins.ts) and from live
 * secrets (live-vcs-renewal.ts). A person's call waits for an
 * upkeep step that runs, and an upkeep step is skipped while a person's call
 * runs (it is tried again). Within this process only.
 */
const byPerson = new Map<string, number>();
const upkeep = new Map<string, Promise<unknown>>();

const keyOf = (agentId: string, label: string | undefined) => `${agentId}|${label ?? ''}`;

/** Runs a provision or a revoke. */
export async function asPersonsVcsChange<T>(agentId: string, label: string | undefined, fn: () => Promise<T>): Promise<T> {
  const key = keyOf(agentId, label);
  byPerson.set(key, (byPerson.get(key) ?? 0) + 1);
  try {
    const running = upkeep.get(key);
    if (running) await running.catch(() => {});
    return await fn();
  } finally {
    const n = (byPerson.get(key) ?? 1) - 1;
    if (n > 0) byPerson.set(key, n); else byPerson.delete(key);
  }
}

/** Runs one upkeep step, or returns 'busy' without running it. */
export async function asVcsUpkeep<T>(agentId: string, label: string, fn: () => Promise<T>): Promise<T | 'busy'> {
  const key = keyOf(agentId, label);
  if (byPerson.has(key) || upkeep.has(key)) return 'busy';
  const run = fn();
  upkeep.set(key, run);
  try { return await run; } finally { upkeep.delete(key); }
}
