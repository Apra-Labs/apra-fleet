import { z } from 'zod';
import { secretInstruction } from '../services/secret-instruction.js';
import { hasPersistentRecord, isLiveSecret, secretBoundBy, sessionSetBlockedByExpiredPersistent, sessionValueOverPersistentRefusal } from '../services/credential-store.js';

/** A caller passing `confirm` is told the rule, not given a bare enum error. */
export const networkPolicySchema = z.enum(['allow', 'deny'], {
  error: (issue) => issue.input === 'confirm'
    ? 'network_policy is allow or deny; a stored confirm reads as allow.'
    : undefined, // zod's own wording
});

export const credentialStoreSetSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).describe('Credential name (alphanumeric, underscores, hyphens, max 64 chars)'),
  prompt: z.string().describe('Accepted and ignored: fleet never prompts for a secret'),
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
    return `[FAIL] '${name}' is in use by: ${consumers.join(', ')}, so it cannot have a session value. Use persist: true, or apra-fleet secret --set ${name}.`;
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
  // The session-tier refusals come first, as before.
  const refusal = input.persist === false ? sessionValueRefusal(input.name) : null;
  if (refusal) return toolRefusal(refusal);
  // Fleet never collects a value itself: the caller stores it at the fleet machine.
  const memoryOnly = input.persist === false
    ? ` For a memory-only secret add --persist:false to the secret --set command.`
    : '';
  return toolRefusal(`[FAIL] ${secretInstruction(input.name)}${memoryOnly}`);
}
