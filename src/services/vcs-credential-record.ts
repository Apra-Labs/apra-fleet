/**
 * Per-label VCS credential record of a member (Agent.vcsCredentials).
 *
 * A member can hold several VCS credentials at once, one per label (e.g.
 * 'github' for push and 'github-issues' for issue work). Every reader goes
 * through listVcsCredentials()/getVcsCredentials() so the migration rule for
 * older registry entries lives in exactly one place:
 *
 *  1. `vcsCredentials` present (even empty): it is authoritative.
 *  2. Otherwise `vcsCredentialLabel` set (written by releases that tracked ONE
 *     label): read as a one-label map built from the legacy single fields
 *     (provider = vcsProvider, scopeUrl = vcsCredentialScopeUrl or the
 *     provider's default host URL, expiresAt = vcsTokenExpiresAt).
 *  3. Otherwise only `vcsProvider` set (a pre-label registry, or a member whose
 *     provider was declared at registration): one UNLABELED entry, revoked with
 *     no label and no scope URL -- exactly what releases before this map did.
 *
 * Reading never writes. The writers below re-read the member from the
 * registry right before updating, so a concurrent provision of another label
 * on the same member is not clobbered by a stale in-memory copy (updateAgent is
 * a shallow merge, and the read-modify-save below is synchronous).
 *
 * The legacy single fields are still written, mirroring the most recently
 * provisioned remaining label, so older readers (checkVcsTokenExpiry,
 * member_detail) keep working. `vcsProvider` is never cleared here: it also
 * records the provider declared at registration, not only a deployed
 * credential.
 *
 * A GitHub App sign-in removed because it expired leaves a mark
 * (Agent.expiredAppSignIns, expireVcsCredential). A new sign-in for the same
 * provider and scope or label removes it, and so does revoke_vcs_auth.
 */
import type { Agent, CloudSignIn, CloudSignInEnd, ExpiredAppSignIn, VcsCredentialRecord } from '../types.js';
import { getAgent, peekAgents, updateAgent } from './registry.js';
import { PROVIDER_HOSTS } from './vcs/constants.js';

/** One credential entry; `label` is undefined only for the legacy unlabeled case (rule 3). */
export interface VcsCredentialEntry {
  label: string | undefined;
  provider: VcsCredentialRecord['provider'];
  scopeUrl: string | undefined;
  expiresAt?: string;
  /** See VcsCredentialRecord.memberScoped; never set on a migrated legacy entry. */
  memberScoped?: boolean;
  /** See VcsCredentialRecord.cloudSecret. */
  cloudSecret?: CloudSignIn;
  /** The name of the live secret its token comes from (VcsCredentialRecord.liveSecret). */
  liveSecret?: string;
}

const REMOVAL_TEXT: Record<CloudSignInEnd, string> = {
  withdrawn: 'the cloud secret was withdrawn or deleted',
  detached: 'the cloud secret was deleted on this computer',
  'not-for-member': 'the cloud secret is no longer shared with this member',
  expired: 'the cloud secret has expired',
  refused: 'the cloud no longer accepts this computer',
  left: 'this computer left the cloud workspace',
  off: 'cloud device sync was turned off',
  incomplete: 'setting it up did not complete',
};

/** Why a sign-in made from a cloud secret is to be removed, as a clause. */
export function cloudSignInEndText(why: CloudSignInEnd): string {
  return REMOVAL_TEXT[why] ?? 'its cloud secret is gone';
}

/** The credentials that may be used: without those that wait for their removal. */
export function usableVcsCredentials(agent: Agent): VcsCredentialEntry[] {
  return listVcsCredentials(agent).filter((e) => !e.cloudSecret?.removal);
}

/** A sign-in file was written but could not be restricted to its user: what that means and what to do. */
export const UNRESTRICTED_SIGN_IN_TEXT = 'the git sign-in works, but its file could not be restricted to your user, so other accounts of that computer may be able to read the token in it. '
  + 'The usual cause is a home folder that takes no file permissions (exFAT, some network folders). Use a home folder on a disk that does, or a token with few rights that expires soon.';

/** True when any member has a sign-in made from a cloud secret. Changes no file. */
export function anyCloudSignIn(): boolean {
  try { return peekAgents().some((a) => Object.values(a.vcsCredentials ?? {}).some((r) => r.cloudSecret || r.unsettled)); } catch { return false; }
}

/**
 * Changes the record of a sign-in made from cloud secret `id`, or drops it
 * (`change` returns null). Does nothing when the label holds something else by
 * now. The order of the labels stays. Returns whether it was still that one.
 */
export function updateCloudSignIn(agentId: string, label: string, id: string, change: (r: VcsCredentialRecord & { cloudSecret: CloudSignIn }) => VcsCredentialRecord | null): boolean {
  return changeVcsRecord(agentId, label, (r) => (r.cloudSecret?.id === id ? change(r as VcsCredentialRecord & { cloudSecret: CloudSignIn }) : undefined));
}

/** Changes the record of a label in place; null drops it. False when there is none, or `change` returns undefined. */
export function changeVcsRecord(agentId: string, label: string, change: (r: VcsCredentialRecord) => VcsCredentialRecord | null | undefined): boolean {
  const fresh = getAgent(agentId);
  const rec = fresh?.vcsCredentials?.[label];
  if (!fresh || !rec) return false;
  const next = change(rec);
  if (next === undefined) return false;
  const map = getVcsCredentials(fresh);
  if (next) map[label] = next; else delete map[label];
  updateAgent(agentId, { vcsCredentials: map, ...mirrorFields(map) });
  return true;
}

function defaultScopeUrl(provider: VcsCredentialRecord['provider']): string {
  return `https://${PROVIDER_HOSTS[provider]}`;
}

/** The labeled credentials of a member (rules 1 and 2), in provisioning order (oldest first). */
export function getVcsCredentials(agent: Agent): Record<string, VcsCredentialRecord> {
  if (agent.vcsCredentials) return { ...agent.vcsCredentials };
  if (agent.vcsProvider && agent.vcsCredentialLabel !== undefined) {
    const record: VcsCredentialRecord = {
      provider: agent.vcsProvider,
      scopeUrl: agent.vcsCredentialScopeUrl ?? defaultScopeUrl(agent.vcsProvider),
    };
    if (agent.vcsTokenExpiresAt) record.expiresAt = agent.vcsTokenExpiresAt;
    return { [agent.vcsCredentialLabel]: record };
  }
  return {};
}

/** Every credential of a member to revoke, including the legacy unlabeled one (rule 3). */
export function listVcsCredentials(agent: Agent): VcsCredentialEntry[] {
  if (!agent.vcsCredentials && agent.vcsProvider && agent.vcsCredentialLabel === undefined) {
    return [{ label: undefined, provider: agent.vcsProvider, scopeUrl: agent.vcsCredentialScopeUrl, expiresAt: agent.vcsTokenExpiresAt }];
  }
  return Object.entries(getVcsCredentials(agent)).map(([label, r]) => ({
    label, provider: r.provider, scopeUrl: r.scopeUrl, expiresAt: r.expiresAt,
    ...(r.memberScoped ? { memberScoped: true } : {}),
    ...(r.cloudSecret ? { cloudSecret: r.cloudSecret } : {}),
    ...(r.liveSecret ? { liveSecret: r.liveSecret.name } : {}),
  }));
}

function mirrorFields(map: Record<string, VcsCredentialRecord>): Partial<Agent> {
  const labels = Object.keys(map);
  const last = labels[labels.length - 1];
  if (last === undefined) {
    return { vcsCredentialLabel: undefined, vcsCredentialScopeUrl: undefined, vcsTokenExpiresAt: undefined };
  }
  const r = map[last];
  return { vcsCredentialLabel: last, vcsCredentialScopeUrl: r.scopeUrl, vcsTokenExpiresAt: r.expiresAt };
}

/** The update that keeps only the marks `keep` accepts; nothing for a member without marks. */
function keepMarks(agent: Agent, keep: (m: ExpiredAppSignIn) => boolean): Partial<Agent> {
  if (!agent.expiredAppSignIns) return {};
  const left = agent.expiredAppSignIns.filter(keep);
  return { expiredAppSignIns: left.length > 0 ? left : undefined };
}

/** A scope URL as compared between marks and records. */
function sameScope(a: string, b: string): boolean {
  const norm = (u: string) => u.toLowerCase().replace(/\/+$/, '');
  return norm(a) === norm(b);
}

/** Record (or replace) the credential of one label; other labels are kept. */
export function recordVcsCredential(agentId: string, label: string, record: VcsCredentialRecord): Agent | undefined {
  const fresh = getAgent(agentId);
  if (!fresh) return undefined;
  const map = getVcsCredentials(fresh);
  delete map[label];
  map[label] = record;
  return updateAgent(agentId, {
    vcsCredentials: map, vcsProvider: record.provider, ...mirrorFields(map),
    ...keepMarks(fresh, m => m.provider !== record.provider || (m.label !== label && !sameScope(m.scopeUrl, record.scopeUrl))),
  });
}

/**
 * Drop the credential of one label because it EXPIRED and was removed from the
 * member. One that the GitHub App certainly made leaves a mark: a GitHub
 * credential with an expiry that comes from no live secret (then it is recorded
 * for a minted App token only, never for a personal access token), deployed as
 * the member's own file. When the label
 * was provisioned again meanwhile, that newer record is kept and no mark is
 * left.
 */
export function expireVcsCredential(agentId: string, label: string | undefined, expiresAt: string): Agent | undefined {
  const fresh = getAgent(agentId);
  if (!fresh) return undefined;
  const entry = listVcsCredentials(fresh).find(e => e.label === label);
  if (!entry || entry.expiresAt !== expiresAt) return fresh;
  const map = getVcsCredentials(fresh);
  if (label !== undefined) delete map[label];
  const update: Partial<Agent> = { vcsCredentials: map, ...mirrorFields(map) };
  if (label !== undefined && entry.provider === 'github' && !entry.liveSecret && entry.memberScoped && entry.scopeUrl) {
    update.expiredAppSignIns = [
      ...(fresh.expiredAppSignIns ?? []).filter(m => m.label !== label),
      { provider: 'github', label, scopeUrl: entry.scopeUrl, expiredAt: expiresAt, madeBy: 'github-app' },
    ];
  }
  return updateAgent(agentId, update);
}

/** A person revoked a sign-in of `provider`: none of its marks is left. */
export function forgetExpiredAppSignIns(agentId: string, provider: VcsCredentialRecord['provider']): void {
  const fresh = getAgent(agentId);
  if (fresh?.expiredAppSignIns) updateAgent(agentId, keepMarks(fresh, m => m.provider !== provider));
}

/**
 * Drop the credential of one label (undefined = the legacy unlabeled entry)
 * from the record; other labels are kept.
 */
export function forgetVcsCredential(agentId: string, label: string | undefined): Agent | undefined {
  const fresh = getAgent(agentId);
  if (!fresh) return undefined;
  const map = getVcsCredentials(fresh);
  if (label !== undefined) delete map[label];
  return updateAgent(agentId, { vcsCredentials: map, ...mirrorFields(map) });
}
