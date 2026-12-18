import { z } from 'zod';
import { liveRefreshAt } from '../services/live-secret-cache.js';
import { provisionAuthForKind, ProvisionAuthError, type ProvisionKindFailure, type ProvisionKindResult } from '../services/provision-auth-kinds.js';

export const provisionKbAuthSchema = z.object({
  member_id: z.string().optional().describe('UUID of the member (or use member_name)'),
  member_name: z.string().optional().describe('Friendly name of the member (alternative to member_id)'),
  secret: z.string().min(1).describe('Name of a static or live secret on this fleet server (the orchestrator) that holds or mints the KB token. Its network_policy must not be deny, and it must be shared with the member. Never a value or a {{secret.NAME}} placeholder: just NAME.'),
  remote: z.string().describe('The KB server URL, http(s), as the member reaches it. For a local member it must be the remote the orchestrator KB config already names.'),
  keep_member_kb: z.boolean().optional().describe('Remote member only: leave a member KB config that names another remote, names this remote with its own token source, uses its local store or cannot be read as it is, refused (member-kb-other-remote, member-kb-other-token, member-kb-local-store, member-kb-unreadable) before anything is minted or pushed. A member with no KB config, or one already naming this remote and secret, is provisioned as usual. Default false: the member KB is pointed at this remote.'),
  overwrite_member_secret: z.boolean().optional().describe('Remote member only: replace a secret of this name on the member that a provision push did not store (one its user set, or a live secret). Default false: such a member is refused with member-secret-exists and nothing on it changes. A secret an earlier push stored is replaced either way.'),
  reason: z.enum(['rejected']).optional().describe('Pass "rejected" when the KB server refused the token this secret last gave out (E-KB-HTTP-AUTH reason rejected): a cached live token is dropped and a new one minted first, so the refused one is not pushed again.'),
});

export type ProvisionKbAuthInput = z.infer<typeof provisionKbAuthSchema>;

/** A refusal or failure, as a tool error result. Names only, never a value. */
export class ProvisionKbAuthToolError extends Error {
  readonly code = 'E-PROVISION-AUTH';
  readonly structuredContent: { ok: false; code: 'E-PROVISION-AUTH'; reason: ProvisionKindFailure; message: string; expiresAt?: string | null };
  constructor(err: ProvisionAuthError) {
    super(`E-PROVISION-AUTH: ${err.reason}: ${err.message}`);
    this.name = 'ProvisionKbAuthToolError';
    // expiresAt is present when the failure came after the value was resolved, so a
    // copy pushed to the member (kb-setup-failed) is known to expire then.
    this.structuredContent = {
      ok: false, code: 'E-PROVISION-AUTH', reason: err.reason, message: err.message,
      ...(err.expiresAt !== undefined ? { expiresAt: err.expiresAt } : {}),
    };
  }
}

/**
 * provision_kb_auth: provision_auth with kind kb. A local member gets nothing
 * pushed and the KB config is checked, never changed; a remote member gets the
 * token as a static secret with its expiry, its KB pointed at it if needed, and
 * one KB call to check it. See src/services/provision-kb.ts.
 */
export async function provisionKbAuth(input: ProvisionKbAuthInput): Promise<{ text: string; structuredContent: Record<string, unknown> }> {
  let result: ProvisionKindResult;
  try {
    result = await provisionAuthForKind({ kind: 'kb', ...input });
  } catch (err) {
    if (err instanceof ProvisionAuthError) throw new ProvisionKbAuthToolError(err);
    throw err;
  }
  const ok = result.verification.status === 'verified';
  const verified = result.verification.status === 'verified'
    ? 'verified'
    : `failed: ${result.verification.reason} (${result.verification.detail})`;
  const text = `${ok ? '[OK]' : '[WARN]'} KB token from secret "${result.secret}" provisioned to member "${result.member.name}"; ` +
    `expires ${result.expiresAt ?? 'never'}; verification ${verified}` +
    (result.memberChange ? `; ${result.memberChange.detail}` : '');
  return { text, structuredContent: { ok, ...result, refreshAt: refreshAtFor(result.expiresAt, Date.now()) } };
}

/**
 * When a caller keeping the member's copy fresh should push again: expiresAt
 * minus T, with T from config.json liveSecrets.* and the lifetime counted from
 * now. A live token is minted no later than now, so this is never earlier than
 * the cache's own refresh time, and a push at it gets a new token. Null when the
 * token has no expiry. Exported for tests.
 */
export function refreshAtFor(expiresAt: string | null, nowMs: number): string | null {
  if (!expiresAt) return null;
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) return null;
  return new Date(liveRefreshAt(nowMs, expiresAtMs)).toISOString();
}
