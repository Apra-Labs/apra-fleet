import { z } from 'zod';
import { collectOobApiKey } from '../services/auth-socket.js';
import { decryptPassword } from '../utils/crypto.js';
import { credentialSetValue, getTasksHoldingStaleSecret, hasPersistentRecord, isLiveSecret, secretBoundBy, sessionSetBlockedByExpiredPersistent, sessionValueOverPersistentRefusal, staleTaskNotice } from '../services/credential-store.js';
import { logLine } from '../utils/log-helpers.js';

/** A caller still passing the removed `confirm` policy is told so, not given a bare enum error. */
export const networkPolicySchema = z.enum(['allow', 'deny'], {
  errorMap: (_issue, ctx) => ({
    message: ctx.data === 'confirm'
      ? 'network_policy confirm was removed. Use allow or deny.'
      : ctx.defaultError,
  }),
});

export const credentialStoreSetSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Credential name (alphanumeric, underscores, hyphens, max 64 chars)'),
  prompt: z.string().describe('Prompt to display to the user when collecting the secret'),
  persist: z.boolean().optional().describe('true = encrypt it and keep it across server restarts, false = hold it in memory for this server session only. Omitted: a new name is persistent, an existing secret keeps its tier. false on a persistent secret is refused (an error, nothing stored): re-set it with persist true (or omit persist), or delete the persistent record first with credential_store_delete, then set it again.'),
  network_policy: networkPolicySchema.optional().describe(
    'Network egress policy: "allow" = always proceed, "deny" = block network commands. Omitted: a new name gets "allow", an existing secret keeps its policy.'
  ),
  members: z.string().optional().describe(
    'Comma-separated list of member friendly names allowed to use this credential, or "*" for all members. Omitted: a new name gets "*", an existing secret keeps its members.'
  ),
  ttl_seconds: z.number().positive().optional().describe(
    'Time-to-live in seconds. If set, the credential expires after this many seconds and can no longer be resolved (the record is kept until deleted or re-set). Omitted: a new name does not expire, an existing secret keeps an unexpired expiry, and a value replacing an expired one does not expire.'
  ),
});

export type CredentialStoreSetInput = z.infer<typeof credentialStoreSetSchema>;

/**
 * Why a session value for `name` cannot be stored, or null. A persistent record
 * would shadow it (resolution reads that tier first), and removing the record
 * silently would lose it; a bound name must stay persistent.
 */
function sessionValueRefusal(name: string): string | null {
  const consumers = secretBoundBy(name);
  if (consumers.length > 0) {
    return `[FAIL] '${name}' is in use by: ${consumers.join(', ')}, so it cannot have a session value. Use persist: true, or apra-fleet secret --set ${name} --persist.`;
  }
  const expired = sessionSetBlockedByExpiredPersistent(name, false);
  if (expired) return `[FAIL] ${expired}`;
  if (hasPersistentRecord(name)) return `[FAIL] ${sessionValueOverPersistentRefusal(name)}`;
  return null;
}

/** A refusal: an MCP error result, so callers and the error registry see a failure. */
export function toolRefusal(text: string): { text: string; isError: true } {
  return { text, isError: true };
}

export async function credentialStoreSet(input: CredentialStoreSetInput): Promise<string | { text: string; isError: true }> {
  if (isLiveSecret(input.name)) {
    return toolRefusal(`[FAIL] '${input.name}' is a live secret and cannot be set through this tool. Replace or remove it from the CLI: apra-fleet secret --set / --delete ${input.name}.`);
  }
  // Refused before asking for a value; credentialSetValue holds the same rule.
  const refusal = input.persist === false ? sessionValueRefusal(input.name) : null;
  if (refusal) return toolRefusal(refusal);
  // Checked again when the value is delivered: a record can appear while this waits.
  // A delivery typed with --persist stores it persistently, so only a session store is checked.
  const result = await collectOobApiKey(input.name, 'credential_store_set', {
    prompt: input.prompt,
    storesSecret: true,
    takesGiven: true,
    validator: (persist) => (persist || input.persist !== false ? null : sessionValueRefusal(input.name)),
  });

  if (result.fallback) return result.refused ? { text: result.fallback, isError: true } : result.fallback;
  if (!result.password) return `❌ No secret received for ${input.name}. Please try again.`;

  const plaintext = decryptPassword(result.password);
  const allowedMembers: string[] | '*' | undefined = input.members === undefined || input.members === '*'
    ? input.members as '*' | undefined
    : input.members.split(',').map(s => s.trim()).filter(Boolean);
  // A field typed explicitly on `apra-fleet secret --set` replaces this call's; the rest are this call's.
  const given = result.given ?? {};
  let meta: ReturnType<typeof credentialSetValue>;
  try {
    meta = credentialSetValue(input.name, plaintext, {
      persist: given.persist ?? input.persist,
      network_policy: given.network_policy ?? input.network_policy,
      allowedMembers: given.allowedMembers ?? allowedMembers,
      ttl_seconds: input.ttl_seconds,
      ...(given.expiresAt !== undefined ? { expiresAt: given.expiresAt } : {}),
    });
  } catch (err) {
    return { text: `[FAIL] ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
  logLine('credential_store_set', `name=${input.name} persist=${meta.scope === 'persistent'}`);
  const flags = [
    given.persist ? '--persist' : '',
    given.network_policy ? `--${given.network_policy}` : '',
    given.allowedMembers ? '--members' : '',
    given.expiresAt !== undefined ? '--expires-at' : '',
  ].filter(Boolean);
  const members = Array.isArray(meta.allowedMembers) ? meta.allowedMembers.join(',') : meta.allowedMembers;
  const typedNote = flags.length > 0
    ? ` The user typed it with apra-fleet secret --set ${flags.join(' ')}, which replaced what this call asked for: it has policy ${meta.network_policy}, members ${members}.`
    : '';
  let restrictions = '';
  if (meta.kept) {
    restrictions += `\nKept existing restrictions: policy=${meta.network_policy}, members=${members}, expires=${meta.expiresAt ?? 'never'}. ` +
      'Pass network_policy, members or ttl_seconds, or use credential_store_update, to change them.';
  }
  if (meta.droppedExpiredAt) {
    restrictions += `\nWARNING: the old expiry (${meta.droppedExpiredAt}) had already passed and was not carried over; the secret now has no expiry. ` +
      'To set one, use credential_store_update with ttl_seconds.';
  }
  // Compared against the effective value after the write, so re-setting the
  // same value warns nothing.
  const notice = staleTaskNotice(meta.name, getTasksHoldingStaleSecret(meta.name));
  return `[OK] ${meta.name} stored [${meta.scope}]. Use {{secret.${meta.name}}} in commands.${typedNote}` + restrictions + notice;
}
