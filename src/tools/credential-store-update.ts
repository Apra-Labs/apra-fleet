import { z } from 'zod';
import { BoundSecretError, cloudSecretList, credentialResolve, credentialUpdate, isLiveSecret, type CredentialUpdatePatch } from '../services/credential-store.js';
import { networkPolicySchema, toolRefusal } from './credential-store-set.js';
import { logLine } from '../utils/log-helpers.js';

export const credentialStoreUpdateSchema = z.object({
  name: z.string().min(1).describe('Name of the credential to update'),
  members: z.string().optional().describe('New member scope ("*" or comma-separated friendly names)'),
  ttl_seconds: z.number().min(0).optional().describe('New TTL in seconds from now. Pass 0 to remove expiry.'),
  network_policy: networkPolicySchema.optional().describe('New network egress policy: "allow" or "deny"'),
});

export type CredentialStoreUpdateInput = z.infer<typeof credentialStoreUpdateSchema>;

export async function credentialStoreUpdate(input: CredentialStoreUpdateInput): Promise<string | { text: string; isError: true }> {
  if (input.members === undefined && input.ttl_seconds === undefined && input.network_policy === undefined) {
    return '❌ No fields to update — specify at least one of: members, ttl_seconds, network_policy.';
  }

  if (isLiveSecret(input.name)) {
    return toolRefusal(`[FAIL] '${input.name}' is a live secret and cannot be updated through this tool. Use the CLI: apra-fleet secret --update ${input.name}.`);
  }

  // A cloud secret that counts here, or would as soon as its value arrives.
  const cloud = cloudSecretList().find((c) => c.meta.name === input.name && (c.wins !== 'local' || c.newer));
  if (cloud) {
    return toolRefusal(`[FAIL] '${input.name}' is a secret of the cloud workspace and cannot be changed on this computer. Change its members, expiry or network policy in the cloud console. To stop using it here, delete it with credential_store_delete: that detaches it from this computer only${cloud.wins ? ', but it also deletes the local secret of the same name' : ''}.`);
  }

  const existing = credentialResolve(input.name);
  if (!existing) {
    return `❌ Credential "${input.name}" not found.`;
  }

  const updates: CredentialUpdatePatch = {};
  if (input.members !== undefined) updates.members = input.members;
  if (input.ttl_seconds !== undefined) {
    updates.expiresAt = input.ttl_seconds === 0 ? null : Date.now() + input.ttl_seconds * 1000;
  }
  if (input.network_policy !== undefined) updates.network_policy = input.network_policy;

  let updated: ReturnType<typeof credentialUpdate>;
  try {
    updated = credentialUpdate(input.name, updates);
  } catch (err) {
    if (!(err instanceof BoundSecretError)) throw err;
    return toolRefusal(`[FAIL] ${err.message}`);
  }
  if (!updated) {
    return `❌ Credential "${input.name}" not found.`;
  }
  logLine('credential_store_update', `name=${input.name}`);

  const output: Record<string, unknown> = {
    members: updated.members,
    expiresAt: input.ttl_seconds === 0 ? null : updated.expiresAt,
    network_policy: updated.network_policy,
  };
  return `✅ Credential "${input.name}" updated. ${JSON.stringify(output)}`;
}
