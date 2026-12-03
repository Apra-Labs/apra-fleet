import { z } from 'zod';
import { collectOobApiKey } from '../services/auth-socket.js';
import { decryptPassword } from '../utils/crypto.js';
import { credentialSetKeepingRestrictions, getTasksHoldingStaleSecret, sessionSetBlockedByExpiredPersistent, staleTaskNotice } from '../services/credential-store.js';
import { logLine } from '../utils/log-helpers.js';

export const credentialStoreSetSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Credential name (alphanumeric, underscores, hyphens, max 64 chars)'),
  prompt: z.string().describe('Prompt to display to the user when collecting the secret'),
  persist: z.boolean().default(false).describe(
    'If true, encrypt and persist the credential across server restarts. ' +
    'A session set (false) is refused when the persistent tier holds an expired record for the name: re-set with persist=true, or delete it first.'
  ),
  network_policy: z.enum(['allow', 'confirm', 'deny']).optional().describe(
    'Network egress policy: "allow" = always proceed, "confirm" = prompt before network commands, "deny" = block network commands. ' +
    'Omitted: a new name gets "confirm"; re-setting an existing name (same tier) keeps its current policy.'
  ),
  members: z.string().optional().describe(
    'Comma-separated list of member friendly names allowed to use this credential, or "*" for all members. ' +
    'Omitted: a new name gets "*"; re-setting an existing name (same tier) keeps its current members.'
  ),
  ttl_seconds: z.number().positive().optional().describe(
    'Time-to-live in seconds. If set, the credential expires after this many seconds and can no longer be resolved. ' +
    'Omitted: a new name never expires; re-setting an existing name keeps its expiry if still in the future (an already-passed expiry is dropped and reported).'
  ),
});

export type CredentialStoreSetInput = z.infer<typeof credentialStoreSetSchema>;

export async function credentialStoreSet(input: CredentialStoreSetInput): Promise<string | { text: string; isError: true }> {
  // Refused before collecting the value, so the user is not asked for a
  // secret that could never be used (an expired persistent record would hide it).
  const blocked = sessionSetBlockedByExpiredPersistent(input.name, input.persist ?? false);
  if (blocked) return { text: `ERROR: ${blocked}`, isError: true };

  // The value is stored in the tier input.persist names (the delivered persist
  // flag is ignored here), so the validator checks that tier, not the flag.
  const result = await collectOobApiKey(input.name, 'credential_store_set', {
    prompt: input.prompt,
    validator: () => sessionSetBlockedByExpiredPersistent(input.name, input.persist ?? false),
  });

  if (result.fallback) return result.refused ? { text: result.fallback, isError: true } : result.fallback;
  if (!result.password) return `❌ No secret received for ${input.name}. Please try again.`;

  const plaintext = decryptPassword(result.password);
  const persist = input.persist ?? false;
  const allowedMembers: string[] | '*' | undefined = input.members === undefined
    ? undefined
    : input.members === '*'
      ? '*'
      : input.members.split(',').map(s => s.trim()).filter(Boolean);
  // Shared re-set rule (same helper as `apra-fleet secret --set`): omitted
  // fields keep the existing record's values in that tier; a new name gets
  // confirm and all members.
  let stored: ReturnType<typeof credentialSetKeepingRestrictions>;
  try {
    stored = credentialSetKeepingRestrictions(
      input.name,
      plaintext,
      persist,
      { network_policy: input.network_policy, allowedMembers, ttl_seconds: input.ttl_seconds },
      { network_policy: 'confirm', allowedMembers: '*' },
    );
  } catch (err) {
    return { text: `ERROR: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
  const { meta, kept, droppedExpiredAt } = stored;
  logLine('credential_store_set', `name=${input.name} persist=${persist}`);
  let restrictions = '';
  if (kept) {
    const members = Array.isArray(meta.allowedMembers) ? meta.allowedMembers.join(',') : meta.allowedMembers;
    restrictions += `\nKept existing restrictions: policy=${meta.network_policy}, members=${members}, expires=${meta.expiresAt ?? 'never'}. ` +
      'Pass network_policy, members or ttl_seconds, or use credential_store_update, to change them.';
  }
  if (droppedExpiredAt) {
    restrictions += `\nWARNING: the old expiry (${droppedExpiredAt}) had already passed and was not carried over; the secret now has no expiry. ` +
      `To set one, use credential_store_update with ttl_seconds.`;
  }
  // Compared against the effective value after the write, so re-setting the
  // same value or a session set shadowed by a persistent record warns nothing.
  const notice = staleTaskNotice(meta.name, getTasksHoldingStaleSecret(meta.name));
  return `✓ ${meta.name} stored [${meta.scope}]. Use {{secret.${meta.name}}} in commands.` + restrictions + notice;
}
