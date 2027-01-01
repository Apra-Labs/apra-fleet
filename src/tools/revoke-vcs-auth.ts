import { z } from 'zod';
import { connectionFailureText } from '../utils/connection-failure.js';
import { getStrategy } from '../services/strategy.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell, touchAgent } from '../utils/agent-helpers.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { PROVIDER_HOSTS } from '../services/vcs/constants.js';
import { logLine } from '../utils/log-helpers.js';
import { cancelCredentialCleanup } from '../services/credential-cleanup.js';
import { stopLiveVcsRenewal } from '../services/live-vcs-renewal.js';
import { getAgent } from '../services/registry.js';
import { listVcsCredentials, forgetVcsCredential, forgetExpiredAppSignIns, type VcsCredentialEntry } from '../services/vcs-credential-record.js';
import { removeCloudSignInFile, revokeVcsCredential, describeLegacyGlobalKey } from '../services/vcs-credential-revoke.js';
import type { VcsCredentialRevokeResult } from '../services/vcs-credential-revoke.js';
import { asPersonsVcsChange } from '../services/vcs-sign-in-guard.js';
import type { Agent } from '../types.js';


export const revokeVcsAuthSchema = z.object({
  ...memberIdentifier,
  provider: z.enum(['github', 'bitbucket', 'azure-devops']).describe('VCS provider whose credentials to revoke'),
  label: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional().describe('Credential label to revoke (e.g. "work-github"). If omitted, revokes every credential label recorded for this provider on the member (or the default, provider-named credential when none is recorded).'),
  scope_url: z.string().optional().describe('Git credential scope URL used when the credential was provisioned (e.g. "https://github.com/my-org"). Defaults to the scope URL recorded for that label at provision time, else "https://<host>".'),
});

export type RevokeVcsAuthInput = z.infer<typeof revokeVcsAuthSchema>;

export async function revokeVcsAuth(input: RevokeVcsAuthInput): Promise<string> {
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return agentOrError;
  const agent = agentOrError as Agent;

  const strategy = getStrategy(agent);
  const conn = await strategy.testConnection();
  if (!conn.ok) return `[FAIL] ${connectionFailureText(agent.friendlyName, conn)}`;

  const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
  const exec = async (cmd: string): Promise<string> => {
    const result = await strategy.execCommand(cmd, 15000);
    if (result.code !== 0 && result.stderr) throw new Error(result.stderr);
    return result.stdout;
  };

  // Which credentials to revoke:
  //  - explicit label: that label only, with the scope URL recorded for it at
  //    provision time (scope_url overrides; default https://<host>).
  //  - no label: every label recorded for this provider on the member; when
  //    none is recorded, the default provider-named credential, as before.
  // Each revoked label is dropped from the member record and its cleanup
  // timer is cancelled; other labels are untouched.
  const host = PROVIDER_HOSTS[input.provider];
  const recorded = listVcsCredentials(agent);
  // A label with no record is treated as a legacy entry: its own per-member
  // file (if any) and the shared legacy file/global key are removed -- the
  // latter only when no other member runs as the same user on the same host
  // (src/services/vcs-credential-revoke.ts).
  const targets: VcsCredentialEntry[] = [];
  if (input.label !== undefined) {
    const entry = recorded.find(e => e.label === input.label);
    targets.push({
      label: input.label, provider: input.provider,
      scopeUrl: input.scope_url ?? entry?.scopeUrl ?? `https://${host}`,
      ...(entry?.memberScoped ? { memberScoped: true } : {}),
    });
  } else {
    for (const entry of recorded.filter(e => e.provider === input.provider && e.label !== undefined)) {
      targets.push({ ...entry, scopeUrl: input.scope_url ?? entry.scopeUrl ?? `https://${host}` });
    }
    if (targets.length === 0) targets.push({ label: input.provider, provider: input.provider, scopeUrl: input.scope_url ?? `https://${host}` });
  }

  const messages: string[] = [];
  const notices: string[] = [];
  for (const target of targets) {
    let result;
    try {
      result = await asPersonsVcsChange(agent.id, target.label, async (): Promise<VcsCredentialRevokeResult> => {
        const r = await revokeVcsCredential(agent, target, cmds, exec);
        // The record of a sign-in from a cloud secret is all that knows of its file: it goes only when the file is gone.
        const rec = target.label === undefined ? undefined : getAgent(agent.id)?.vcsCredentials?.[target.label];
        if (r.success && (rec?.cloudSecret || rec?.unsettled)
          && !await removeCloudSignInFile(agent, { provider: rec.provider, label: target.label!, scopeUrl: rec.scopeUrl, memberScoped: true }, cmds, exec)) {
          return { success: false, message: `The file of the git sign-in "${target.label}" on "${agent.friendlyName}", made from a cloud secret, could not be removed (another program may hold it). The sign-in stays recorded. Try again.` };
        }
        // Within the guard: no new value is written between the removal and this.
        if (r.success && recorded.some(e => e.label === target.label)) forgetVcsCredential(agent.id, target.label);
        return r;
      });
    } catch (err: any) {
      return `[FAIL] Failed to revoke ${input.provider} credentials${target.label ? ` (label ${target.label})` : ''} on "${agent.friendlyName}": ${err.message}`;
    }
    if (!result.success) return `[FAIL] ${result.message}`;
    cancelCredentialCleanup(agent.id, target.label);
    if (target.label !== undefined) stopLiveVcsRenewal(agent.id, target.label);
    const left = result.legacyLeftForSharer
      ? `; the shared legacy helper file and global git config key were left in place because member "${result.legacyLeftForSharer.friendlyName}" runs as the same user on the same host`
      : '';
    if (!result.legacyLeftForSharer) {
      const notice = describeLegacyGlobalKey(result);
      if (notice) notices.push(notice);
    }
    messages.push(`${result.message}${target.label ? ` (label ${target.label})` : ''}${left}`);
  }

  forgetExpiredAppSignIns(agent.id, input.provider);

  touchAgent(agent.id);
  logLine('revoke_vcs_auth', `provider=${input.provider}`, agent);

  return `[OK] ${messages.join('; ')} on "${agent.friendlyName}"` + notices.map(n => `\n  ${n}`).join('');
}
