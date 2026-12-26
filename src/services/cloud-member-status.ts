/**
 * The heartbeat's `memberStatus` (cloud contract: docs/api-contract.md
 * "Heartbeat"): busy, idle or unknown for each member of this device that is
 * linked to a member in the cloud, keyed by the CLOUD member id. Local ids,
 * names and folders never leave.
 *
 * Only what the server already holds is read: its in-flight prompts and the
 * statusline state. Nothing is asked of a member.
 */
import { peekAgents } from './registry.js';
import { inFlightAgents } from './in-flight-agents.js';
import { readLiveStatuses } from './statusline.js';
import type { Agent } from '../types.js';

export type CloudMemberStatus = 'busy' | 'idle' | 'unknown';
export const MAX_MEMBER_STATUS = 500;
const MEMBER_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface MemberStatusDeps {
  listAgents(): Pick<Agent, 'id' | 'cloudMember'>[];
  /** Local member id -> status word; null when the state can not be read. */
  statuses(): Record<string, string> | null;
  inFlight: ReadonlySet<string>;
}

const realDeps: MemberStatusDeps = { listAgents: peekAgents, statuses: readLiveStatuses, inFlight: inFlightAgents };

function statusWord(recorded: string | undefined): CloudMemberStatus {
  // The stall detector appends the silent time: busy(02:14).
  const word = recorded?.replace(/\(.*\)$/, '');
  // idle only when a server recorded that a member's work ended. Nothing
  // recorded says nothing: another program may be using the member.
  return word === 'idle' ? 'idle' : word === 'busy' ? 'busy' : 'unknown';
}

/** The whole map for one beat; {} when no member of this device is linked. */
export function collectMemberStatus(deviceId: string, deps: MemberStatusDeps = realDeps): Record<string, CloudMemberStatus> {
  const linked = new Map<string, string[]>();
  for (const a of deps.listAgents()) {
    const id = a.cloudMember?.id;
    if (a.cloudMember?.deviceId !== deviceId || typeof id !== 'string' || !MEMBER_ID_RE.test(id)) continue;
    linked.set(id, [...(linked.get(id) ?? []), a.id]);
  }
  const statuses = deps.statuses();
  const out: [string, CloudMemberStatus][] = [];
  for (const [cloudId, locals] of linked) {
    // Two local members that claim one cloud member: neither speaks for it.
    if (locals.length !== 1 || out.length >= MAX_MEMBER_STATUS) continue;
    const local = locals[0];
    out.push([cloudId, deps.inFlight.has(local) ? 'busy' : statuses === null ? 'unknown' : statusWord(statuses[local])]);
  }
  return Object.fromEntries(out);
}
