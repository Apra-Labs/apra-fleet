import { z } from 'zod';
import { cloudSecretList, credentialList, lookupLiveSecret, type CredentialMeta } from '../services/credential-store.js';
import { cloudSecretsBlockedWhy } from '../services/cloud-secret-gate.js';
import { getLiveTokenStatus } from '../services/live-secret-cache.js';

export const credentialStoreListSchema = z.object({});

function formatRemaining(expiresAt: string): string {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return 'expired';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m remaining`;
  if (m > 0) return `${m}m ${s}s remaining`;
  return `${s}s remaining`;
}

/**
 * A live secret has no stored expiry: its token's expiry is the cached token's,
 * or `per token` while no token is cached. Never `none`, which reads as never expires.
 */
function liveExpiry(name: string): string {
  const rec = lookupLiveSecret(name);
  const st = rec ? getLiveTokenStatus(name, rec) : null;
  const at = st?.expiresAt ?? st?.tokenExpiry ?? null;
  if (!at || Number.isNaN(new Date(at).getTime())) return 'per token (none cached)';
  return `per token: ${formatRemaining(at)}`;
}

const show = (e: CredentialMeta) => ({
  name: e.name,
  scope: e.source === 'cloud' ? 'cloud' : e.scope,
  ...(e.kind ? { kind: e.kind } : {}),
  network_policy: e.network_policy,
  ...(e.migratedFrom ? { migrated_from: e.migratedFrom } : {}),
  created_at: e.created_at,
  members: e.allowedMembers === '*' ? '*' : e.allowedMembers.join(', '),
  expiry: e.kind === 'live' ? liveExpiry(e.name) : e.expiresAt ? formatRemaining(e.expiresAt) : 'none',
});

/** The local secrets as they are stored, then the cloud secrets of this device. Where both have a name, `wins` says which one is used. */
export async function credentialStoreList(): Promise<string> {
  const cloud = cloudSecretList();
  const why = cloudSecretsBlockedWhy();
  const blocked = why === null ? {} : { unavailable: why === 'damaged'
    ? 'the file with the stored cloud secrets cannot be read, so no command can use a secret until the cloud has sent its list again; check the connection'
    : 'the sync of the cloud secrets could not start, so no command can use a secret; the fleet log has the reason' };
  const wins = new Map(cloud.map((c) => [c.meta.name, c.wins]));
  const display = [
    ...credentialList().map((e) => ({ ...show(e), ...(wins.get(e.name) ? { wins: wins.get(e.name) } : {}), ...blocked })),
    ...cloud.map((c) => ({ ...show(c.meta), ...(c.wins ? { wins: c.wins } : {}), ...(c.temporary ? { temporary: true } : {}), ...(c.unavailable !== undefined ? { unavailable: c.unavailable } : {}) })),
  ];
  // Nothing else would carry the reason: an empty list reads as "there are no secrets".
  if (why !== null && display.length === 0) return JSON.stringify([{ name: '(cloud secrets)', scope: 'cloud', ...blocked }], null, 2);
  return JSON.stringify(display, null, 2);
}
