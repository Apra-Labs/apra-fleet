import { secretInstruction, suggestedSecretName } from '../services/secret-instruction.js';
import { z } from 'zod';
import { connectionFailureText } from '../utils/connection-failure.js';
import { asSentence } from '../utils/sentence.js';
import { getStrategy } from '../services/strategy.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell, touchAgent, checkVcsTokenExpiry } from '../utils/agent-helpers.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { getAgent } from '../services/registry.js';
import { UNRESTRICTED_SIGN_IN_TEXT, changeVcsRecord, forgetVcsCredential, getVcsCredentials, listVcsCredentials, recordVcsCredential } from '../services/vcs-credential-record.js';
import { removeCloudSignInFile, revokeVcsCredential, describeLegacyGlobalKey } from '../services/vcs-credential-revoke.js';
import type { VcsCredentialRevokeResult } from '../services/vcs-credential-revoke.js';
import { vcsGitEnvPrefix } from '../services/vcs-git-env.js';
import { GIT_HELPER_EARLIER_KEPT, GIT_HELPER_UNRESTRICTED, isSafeGitCredentialScope } from '../os/os-commands.js';
import { resolveCommandSecret } from '../services/live-secret-cache.js';
import { liveTokenDigest, noteLiveVcsSignIn, stopLiveVcsRenewal } from '../services/live-vcs-renewal.js';
import { tryRememberGitSecretNames, type CredentialMeta } from '../services/credential-store.js';
import { cutLineEnd } from '../os/git-sign-in-value.js';
import { cloudSecretsInUse, cloudSignInsChanged } from '../services/cloud-secret-gate.js';
import { asPersonsVcsChange } from '../services/vcs-sign-in-guard.js';
import { encryptPassword, sha256Hex } from '../utils/crypto.js';
import { vcsProviders as providers } from '../services/vcs/providers.js';
import { mapAccessLevel } from '../services/github-app.js';
import { scheduleCredentialCleanup, cancelCredentialCleanup } from '../services/credential-cleanup.js';
import { PROVIDER_HOSTS } from '../services/vcs/constants.js';
import { logLine, logWarn } from '../utils/log-helpers.js';
import { redactGitSignInOutput } from '../utils/redact-known-secrets.js';
import { findSecretTokens, legacyTokenWarning } from '../services/secret-token.js';
import type { Agent } from '../types.js';
import type { VcsProviderService, VcsDeployResult } from '../services/vcs/types.js';

/**
 * The three distinct {{secret.NAME}} resolution failures. Previously all three
 * collapsed into one emoji-prefixed prose string, so a caller could not tell
 * "no such credential" from "this member may not use it" from "it expired"
 * without matching the wording (apra-fleet-3swo.7.2).
 */
type SecretFieldFailure = 'secret_variable_not_found' | 'secret_variable_denied' | 'secret_variable_expired' | 'live_secret_failed';

type LiveField = { name: string; refreshAt: string; expiresAt?: string };

async function resolveSecretField(value: string, callingMember: string): Promise<{ resolved: string; legacyNames: string[]; names: string[]; cloud?: NonNullable<CredentialMeta['cloud']>; live?: LiveField } | { error: string; code: SecretFieldFailure }> {
  const tokens = findSecretTokens(value);
  const tokenNames = new Set(tokens.map((t) => t.name));
  const legacyNames = tokens.filter((t) => t.legacy).map((t) => t.name);
  let resolved = value;
  let cloud: CredentialMeta['cloud'];
  const localNames: string[] = [];
  let live: LiveField | undefined;
  for (const name of tokenNames) {
    const entry = await resolveCommandSecret(name, callingMember);
    if (!entry) return { error: `${secretInstruction(name)}${cloudSecretsInUse() ? ' Or give this computer the secret in the cloud console.' : ''}`, code: 'secret_variable_not_found' };
    if ('denied' in entry) return { error: entry.denied, code: 'secret_variable_denied' };
    if ('expired' in entry) return { error: entry.expired, code: 'secret_variable_expired' };
    if ('failed' in entry) return { error: `${asSentence(entry.failed)} Nothing was deployed.`, code: 'live_secret_failed' };
    if (entry.meta.kind === 'live') {
      // Only a whole value can be written again when the token is renewed.
      if (tokens[0].raw !== value || tokenNames.size !== 1) {
        return { error: `Credential '${name}' is a live secret: it must be the whole value of the field, {{secret.${name}}} and nothing else, so that the sign-in can be renewed with it. Nothing was deployed.`, code: 'secret_variable_denied' };
      }
      live = { name, refreshAt: entry.meta.refreshAt ?? new Date(Date.now() + 60_000).toISOString(), ...(entry.meta.expiresAt ? { expiresAt: entry.meta.expiresAt } : {}) };
    } else if (entry.meta.cloud) {
      // Only a whole value can be written again when the secret gets a new one.
      if (tokens[0].raw !== value) {
        return { error: `Credential '${name}' is a cloud secret: it must be the whole value of the field, {{secret.${name}}} and nothing else, so that the sign-in can be renewed with it. Nothing was deployed.`, code: 'secret_variable_denied' };
      }
      cloud = entry.meta.cloud;
    } else localNames.push(name);
    resolved = resolved.replaceAll(`{{secret.${name}}}`, () => entry.plaintext);
    resolved = resolved.replaceAll(`{{secure.${name}}}`, () => entry.plaintext); // legacy spelling
  }
  return { resolved, legacyNames, names: localNames, ...(cloud ? { cloud } : {}), ...(live ? { live } : {}) };
}

/** What each GitHub App git_access level lets a member do, in plain words (grants: mapAccessLevel). */
export const GIT_ACCESS_ACTIONS = {
  read: 'clone and fetch only',
  push: 'clone and push, including workflow files; cannot create pull requests or dispatch workflows',
  'push+pr': 'clone, push, create pull requests, dispatch workflows and re-run CI jobs',
  admin: 'clone, push, change repository settings, dispatch workflows and re-run CI jobs; cannot create pull requests',
  issues: 'manage issues and discussions and create pull requests from existing branches; cannot clone private code, push or dispatch workflows',
  security: 'read and update Dependabot and code scanning alerts; cannot clone private code or push',
  full: 'clone, push, create pull requests, dispatch workflows, re-run CI jobs, manage issues and discussions, read and update Dependabot and code scanning alerts, and change repository settings',
} as const;

/** The GitHub permissions a level requests, read from mapAccessLevel so the text cannot drift from it. */
export function gitAccessGrants(level: string): string {
  const permissions = Object.entries(mapAccessLevel(level));
  const named = (value: string) => permissions.filter(([, v]) => v === value).map(([name]) => name).join(', ');
  return [`write: ${named('write')}`, `read: ${named('read')}`].filter((part) => !part.endsWith(': ')).join('; ');
}

const GIT_ACCESS_DESCRIPTION =
  'GitHub App mode only (ignored for a GitHub PAT, Bitbucket and Azure DevOps, whose token grants what it was created with). ' +
  "The level the minted token gets, overriding the member's configured one. Pick push+pr to create pull requests or dispatch workflows. Levels: " +
  Object.entries(GIT_ACCESS_ACTIONS).map(([level, actions]) => `${level} (${gitAccessGrants(level)}): ${actions}.`).join(' ') +
  ' The GitHub App itself must hold these permissions, or minting fails.';


/**
 * Every key a built-in provider's deploy() metadata may legitimately carry,
 * measured against src/services/vcs/{github,bitbucket,azure-devops}.ts:
 * github ('mode', 'access', 'repos', 'token', 'expiresAt', 'permissions',
 * 'ghCliAuth'), bitbucket ('workspace', 'email'), azure-devops ('org',
 * 'expiresAt'). An allowlist (rather than a value-pattern redactor) was
 * chosen because this set is small and stable and an allowlist fails closed
 * on a key it has never seen, where a redactor only catches patterns it
 * recognises (apra-fleet-3swo.59). `token` is included because every
 * provider that emits it already masks it to 4 chars + asterisks before
 * returning -- this allowlist governs which KEYS may pass through, not
 * whether a given value is itself safe to display.
 */
const PROVIDER_METADATA_KEY_ALLOWLIST: ReadonlySet<string> = new Set([
  'mode', 'access', 'repos', 'token', 'expiresAt', 'permissions', 'ghCliAuth',
  'workspace', 'email', 'org',
]);

/**
 * The single enforcement point for provider deploy() metadata reaching a
 * caller-visible channel (apra-fleet-3swo.59). Both structuredContent.metadata
 * and the rendered text call this -- there is deliberately no second,
 * independently-maintained copy of the key list. A key not on
 * PROVIDER_METADATA_KEY_ALLOWLIST is dropped outright (never passed through
 * as-is and never replaced with a redaction placeholder), so a future
 * fourth provider or an edited existing provider cannot silently publish a
 * new metadata key -- including a raw secret -- through this path just by
 * adding it to the object it returns.
 */
function filterProviderMetadata(metadata: Record<string, string> | null | undefined): Record<string, string> | null {
  if (!metadata) return null;
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (PROVIDER_METADATA_KEY_ALLOWLIST.has(key)) filtered[key] = value;
  }
  return filtered;
}

export const provisionVcsAuthSchema = z.object({
  ...memberIdentifier,
  provider: z.enum(['github', 'bitbucket', 'azure-devops']).describe('VCS provider to configure'),
  label: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional().describe('Credential label (slug, e.g. "work-github"). Defaults to provider name. Enables multiple credentials per provider.'),
  non_interactive: z.boolean().optional().describe('Accepted and ignored: nothing waits for a secret any more. A missing secret field (api_token / pat / token) always returns ok=false with reason credential_missing and the store-it instruction.'),
  scope_url: z.string().optional().describe('Git credential scope URL (e.g. "https://github.com/my-org"). Defaults to "https://<host>". For an Azure DevOps repo on the legacy host, pass "https://ORG.visualstudio.com" so the PAT is bound to the host the member actually pushes to. Must be a plain scheme://host[:port][/path] URL (no quotes, spaces, dollar signs, equals signs, query, fragment or backslashes).'),

  // GitHub fields
  github_mode: z.enum(['github-app', 'pat']).optional().describe('GitHub auth mode: github-app (mint via configured app) or pat (personal access token)'),
  token: z.string().optional().describe('Personal access token (GitHub PAT or Azure DevOps PAT). Supports {{secret.NAME}} token -- value is resolved from the credential store before use.'),
  git_access: z.enum(['read', 'push', 'push+pr', 'admin', 'issues', 'security', 'full']).optional().describe(GIT_ACCESS_DESCRIPTION),
  repos: z.array(z.string()).optional().describe('GitHub App repository list override'),
  gh_login: z.boolean().optional().describe('GitHub only: also log the gh CLI in with the new token. gh keeps ONE login per OS user, so this replaces the token every other process of that user runs gh with (the operator sessions on a local member, other members on the same host user). Default: only for label "github" on a remote member that no other registered member shares; skipped otherwise, and metadata.ghCliAuth says why. true: always log gh in (refresh the host gh on purpose). false: never. A gh login made this way is a snapshot and is not refreshed; for unattended operator automation run gh as `apra-fleet operator-auth exec -- gh ...`. Git and vcs_credential_exec use the per-member, per-label credential either way.'),

  // Bitbucket fields
  email: z.string().optional().describe('OPTIONAL Bitbucket account email. Ignored for authentication (git uses the fixed token username x-bitbucket-api-token-auth, REST uses a Bearer token); kept only as metadata if given.'),
  api_token: z.string().optional().describe('Bitbucket API token (required for bitbucket). Store it as the fleet secret bitbucket_api_token and pass {{secret.bitbucket_api_token}} -- the value is resolved from the credential store before use.'),
  workspace: z.string().optional().describe('Bitbucket workspace slug (required for bitbucket). Verification GETs the member origin repository in this workspace over REST, then runs git ls-remote against the origin.'),

  // Azure DevOps fields
  org_url: z.string().optional().describe('Azure DevOps organization URL (e.g. https://dev.azure.com/myorg, or the legacy https://myorg.visualstudio.com)'),
  pat: z.string().optional().describe('Azure DevOps personal access token. Supports {{secret.NAME}} token -- value is resolved from the credential store before use.'),
  // apra-fleet-5co8.5.1: OPTIONAL, caller-supplied -- Azure DevOps exposes no
  // API to query a PAT's expiry back, so this must come from the operator
  // (the date they picked in the "Set expiration" step when creating the
  // PAT; see skills/fleet/auth-azdevops.md). Deliberately NOT the
  // credential-store's own TTL (credential_store_set ttl_seconds): that
  // mechanism DELETES the stored secret on a resolve past its TTL, which is
  // why e.g. the fleet-e2e-ado store entry is set up with no store-side TTL
  // at all -- conflating the two would silently start deleting a credential
  // whose PAT is merely nearing expiry, not gone. This field only ever flows
  // into deploy metadata to warn/cleanup, never to delete a stored secret.
  // A malformed value here is NOT harmless: it is truthy, so it reaches
  // vcsTokenExpiresAt verbatim and makes every checkVcsTokenExpiry comparison
  // NaN, silencing the day-scale expiry warning entirely (scheduleCredentialCleanup
  // itself now treats an unparseable expiresAt the same as an absent one --
  // it skips scheduling rather than falling back to any default TTL -- so
  // the risk here is the silenced warning, not an auto-revoke). Rejected at
  // the schema boundary so no caller can construct that state.
  pat_expires_at: z.string().refine((v) => !Number.isNaN(Date.parse(v)), {
    message: 'pat_expires_at must be a parseable date/time (ISO 8601, e.g. 2027-08-20T00:00:00Z)',
  }).optional().describe('ISO 8601 date/time the Azure DevOps PAT expires, as chosen when creating the token. Propagated to the member registry so provisioning can warn when the PAT is nearing expiry.'),
});

export type ProvisionVcsAuthInput = z.infer<typeof provisionVcsAuthSchema>;

/**
 * Machine-readable reason code for every outcome provision_vcs_auth previously
 * expressed only as prose (apra-fleet-3swo.7.2). Callers branch on
 * `structuredContent.reason`, never on the human summary in `text`.
 */
export type ProvisionVcsAuthReason =
  /** Credentials deployed and connectivity verified. */
  | 'ok'
  /** Deployed, but the connectivity check failed. ok=true -- the credential IS on the member. */
  | 'deployed_unverified'
  /** Deployed, but the connectivity check was not performed (no concrete repo URL). ok=true. */
  | 'deployed_verification_skipped'
  /** No member matched member_id/member_name. */
  | 'member_not_found'
  /** The member is unreachable. */
  | 'member_offline'
  /** A {{secret.NAME}} token names no stored credential. */
  | 'secret_variable_not_found'
  /** A {{secret.NAME}} token resolved to a credential this member may not use. */
  | 'secret_variable_denied'
  /** A {{secret.NAME}} token resolved to an expired credential. */
  | 'secret_variable_expired'
  /** A {{secret.NAME}} token names a live secret whose helper failed (leak-free text). */
  | 'live_secret_failed'
  /** The secret field is absent; the result carries the store-it instruction and nothing was prompted. */
  | 'credential_missing'
  /** The resolved provider implements no buildCredentials hook (a wiring bug). */
  | 'credential_assembly_unsupported'
  /** The provider rejected the supplied fields (e.g. a required field is absent), or a token cannot be written on the member (e.g. a line break in it). */
  | 'credential_assembly_failed'
  /** service.deploy() threw. */
  | 'deploy_threw'
  /** service.deploy() returned success:false. */
  | 'deploy_failed'
  /** App mode was asked for but this server has no app configured; nothing on the member was touched. */
  | 'app_not_configured'
  /** scope_url is not a plain scheme://host[:port][/path] URL; nothing was deployed. */
  | 'scope_url_invalid';

interface ProvisionVcsAuthFields {
  /** True when the credential was actually deployed onto the member. */
  ok: boolean;
  /** Machine-readable outcome code. Branch on this, never on `text`. */
  reason: ProvisionVcsAuthReason;
  /** The VCS provider requested ('github' | 'bitbucket' | 'azure-devops'). */
  provider: string;
  /** Credential label the helper was deployed under (defaults to the provider name). */
  credentialLabel: string;
  /** Git credential scope URL the helper was registered for, or null pre-resolution. */
  scopeUrl: string | null;
  /**
   * Token expiry as an ISO timestamp, or null meaning "no expiry tracked ->
   * OK" -- the same reading checkVcsTokenExpiry already applies server-side.
   */
  expiresAt: string | null;
  /** True only when testConnectivity() actually ran AND succeeded. */
  verified: boolean;
  /** True when testConnectivity() reported it did not perform the check. */
  verificationSkipped: boolean;
  /**
   * The provider's machine-readable verification cause when it reports one
   * (Bitbucket: 'ok', 'rest_unauthorized', 'rest_failed', 'git_auth_failed',
   * 'git_failed'), naming which channel failed; null when the provider
   * reports none or no check ran.
   */
  verificationReason: string | null;
  /**
   * The provider's own deploy metadata, filtered through
   * filterProviderMetadata()'s PROVIDER_METADATA_KEY_ALLOWLIST before it
   * reaches this field (the same filter also gates the rendered `text`).
   * Providers additionally mask the token value itself to its first four
   * characters plus asterisks (see src/services/vcs/github.ts), so this
   * payload never carries the plaintext token -- but the guarantee that no
   * OTHER unexpected key (e.g. a future provider's raw secret) reaches this
   * field now comes from that enforced allowlist, not from provider
   * convention alone.
   */
  metadata: Record<string, string> | null;
  /** Near-expiry warning text when one applies, else null. */
  expiryWarning: string | null;
  /** Set when the sign-in file was written but could not be restricted to its user, else null. */
  fileWarning: string | null;
  /**
   * Upgrade migration of a LEGACY helper this label held (an older release
   * registered it in the per-OS-user global git config), or null when there
   * was none. Only fleet's own values are ever removed from the global key.
   */
  legacyGlobalHelper: LegacyGlobalHelperOutcome | null;
  /** Registry id of the resolved member, or null. */
  memberId: string | null;
  /** Friendly name of the resolved member, or null. */
  memberName: string | null;
  /**
   * The human-readable cause of a non-ok outcome (e.g. "No repos specified
   * and none on agent config.", "Member \"x\" is offline: ..."), or null for
   * an ok result. Previously this text only ever reached the caller inside
   * `text`, so a structured-content-only caller saw nothing but the bare
   * `reason` code (e.g. 'deploy_failed') and lost the actual cause. Derived
   * from the same text rendered into `text`, after the known credential
   * values in play (raw, URL-encoded, base64 user:token, quote-escaped) and
   * any Authorization header value have been replaced with **** by
   * redactKnownSecrets(). Provider/OS error text is NOT otherwise sanitized,
   * which is why every result goes through that redaction.
   */
  message: string | null;
}

export interface LegacyGlobalHelperOutcome {
  /** The credential scope whose global key `credential.<scopeUrl>.helper` was looked at. */
  scopeUrl: string;
  /**
   * "removed": fleet's legacy value was removed from the global key.
   * "not_present": the key held no fleet value; nothing was changed.
   * "kept_for_member": left in place because another member runs as the same
   *   host user (keptForMember names it); fleet no longer refreshes it.
   * "failed": the cleanup failed or its result could not be confirmed;
   *   check the key (the notice says how).
   */
  outcome: 'removed' | 'not_present' | 'kept_for_member' | 'failed';
  /** Fleet's own values removed from the key. */
  removedValues: number;
  /** Values on the key fleet did not write (counted, never echoed); always kept. */
  keptValues: number;
  /** Friendly name of the member the legacy helper was kept for, else null. */
  keptForMember: string | null;
  /** The upgrade notice line also shown in `text`, or null when there is nothing to say. */
  notice: string | null;
}

function legacyGlobalHelperOutcome(scopeUrl: string, r: VcsCredentialRevokeResult): LegacyGlobalHelperOutcome {
  const notice = describeLegacyGlobalKey(r) || null;
  if (r.legacyLeftForSharer) {
    return { scopeUrl, outcome: 'kept_for_member', removedValues: 0, keptValues: 0, keptForMember: r.legacyLeftForSharer.friendlyName, notice };
  }
  const rep = r.legacyGlobalKey?.report ?? null;
  if (!rep || rep.failed) return { scopeUrl, outcome: 'failed', removedValues: 0, keptValues: 0, keptForMember: null, notice };
  return { scopeUrl, outcome: rep.removed > 0 ? 'removed' : 'not_present', removedValues: rep.removed, keptValues: rep.kept, keptForMember: null, notice };
}

export interface ProvisionVcsAuthStructured extends ProvisionVcsAuthFields {
  [key: string]: unknown;
}

export interface ProvisionVcsAuthResult {
  text: string;
  structuredContent: ProvisionVcsAuthStructured;
}

const VCS_OK_REASONS: ProvisionVcsAuthReason[] = ['ok', 'deployed_unverified', 'deployed_verification_skipped'];

/**
 * `text` is always a human-readable summary prefixed with a `[TAG]` marker
 * (`[FAIL]`, `[WARN]`, `[OK]`, `[SKIP]`) -- see every vcsResult() call site
 * below. Stripping the marker yields the plain cause string, which is the
 * same text already used to build `text` itself, so this introduces no new
 * information (and no new secret exposure) beyond what already rendered.
 */
function stripResultMarker(text: string): string {
  return text.replace(/^\[[A-Z]+\]\s*/, '');
}

export async function provisionVcsAuth(input: ProvisionVcsAuthInput): Promise<ProvisionVcsAuthResult> {
  const member = resolveMember(input.member_id, input.member_name);
  if (typeof member === 'string') return provision(input);
  try {
    return await asPersonsVcsChange((member as Agent).id, input.label ?? input.provider, () => provision(input));
  } finally {
    // The cloud secret may have changed or gone while this ran, or a sign-in was left incomplete.
    cloudSignInsChanged();
  }
}

async function provision(input: ProvisionVcsAuthInput): Promise<ProvisionVcsAuthResult> {
  const label = input.label ?? input.provider;
  // Secret values in play (resolved token/api_token/pat).
  // Every result built below is redacted against this list so a provider or OS
  // error that echoes the credential never reaches `text`, `message` or a log.
  const knownSecrets: string[] = [];
  const redact = (t: string): string => redactGitSignInOutput(t, knownSecrets, input.email);
  const vcsResult = (
    rawText: string,
    fields: Partial<ProvisionVcsAuthFields> & { reason: ProvisionVcsAuthReason },
  ): ProvisionVcsAuthResult => {
    const text = redact(rawText);
    const ok = fields.ok ?? VCS_OK_REASONS.includes(fields.reason);
    return {
      text,
      structuredContent: {
        ok,
        reason: fields.reason,
        provider: input.provider,
        credentialLabel: label,
        scopeUrl: fields.scopeUrl ?? null,
        expiresAt: fields.expiresAt ?? null,
        verified: fields.verified ?? false,
        verificationSkipped: fields.verificationSkipped ?? false,
        verificationReason: fields.verificationReason ?? null,
        metadata: fields.metadata ?? null,
        expiryWarning: fields.expiryWarning ?? null,
        fileWarning: fields.fileWarning ?? null,
        legacyGlobalHelper: fields.legacyGlobalHelper ?? null,
        memberId: fields.memberId ?? null,
        memberName: fields.memberName ?? null,
        message: fields.message != null ? redact(fields.message) : (ok ? null : stripResultMarker(text)),
      },
    };
  };

  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') {
    return vcsResult(agentOrError, {
      reason: 'member_not_found',
      memberId: input.member_id ?? null,
      memberName: input.member_name ?? null,
    });
  }
  const agent = agentOrError as Agent;
  const who = { memberId: agent.id, memberName: agent.friendlyName };

  const service = providers[input.provider];

  // Resolve {{secret.NAME}} / legacy {{secure.NAME}} tokens in credential fields
  const resolvedInput = { ...input };
  const legacyNames: string[] = [];
  const secretNames = new Set<string>();
  const cloudFields = new Map<string, NonNullable<CredentialMeta['cloud']>>();
  const secretsOf = new Map<string, string[]>();
  const liveFields = new Map<string, LiveField>();
  for (const field of ['token', 'api_token', 'pat'] as const) {
    if (resolvedInput[field]) {
      const r = await resolveSecretField(resolvedInput[field]!, agent.friendlyName);
      if ('error' in r) return vcsResult(`[FAIL] ${r.error}`, { ...who, reason: r.code });
      resolvedInput[field] = cutLineEnd(r.resolved);
      if (resolvedInput[field]) knownSecrets.push(resolvedInput[field]!);
      secretsOf.set(field, [...r.names, ...(r.cloud ? [r.cloud.name] : [])]);
      legacyNames.push(...r.legacyNames);
      for (const n of r.names) secretNames.add(n);
      if (r.cloud) cloudFields.set(field, r.cloud);
      if (r.live) liveFields.set(field, r.live);
    }
  }
  if (legacyNames.length > 0) {
    logWarn('provision_vcs_auth', legacyTokenWarning(legacyNames), agent);
  }
  // The helper says when its token expires; a date typed for it would be wrong after the first renewal.
  if (liveFields.has('pat')) delete resolvedInput.pat_expires_at;

  // An absent credential field is refused through the resolved provider, which
  // owns which field its secret lives in and when it counts as missing: no
  // provider name and no auth-mode knowledge is at this call site.
  //
  // Every required NON-secret field is validated first, so a call that would
  // fail credential assembly anyway never asks for a secret to be stored.
  const nonSecretError = service.validateNonSecretFields?.(resolvedInput) ?? null;
  if (nonSecretError) {
    return vcsResult(`[FAIL] ${nonSecretError}`, { ...who, reason: 'credential_assembly_failed' });
  }
  const missing = service.missingCredential;
  if (missing && missing.isMissing(resolvedInput)) {
    // Nothing waits: non_interactive is accepted and ignored.
    return vcsResult(
      `[FAIL] The "${missing.field}" field is missing. ${secretInstruction(suggestedSecretName(agent.friendlyName, missing.field))}`,
      { ...who, reason: 'credential_missing' },
    );
  }

  // buildCredentials is still optional on VcsProviderService while the seam is
  // being adopted; every provider registered above implements it, so an absent
  // implementation is a wiring bug, reported rather than silently deploying
  // undefined credentials.
  const assemblyUnsupported = !service.buildCredentials;
  const creds = service.buildCredentials
    ? service.buildCredentials(resolvedInput)
    : `Provider "${input.provider}" does not support credential assembly.`;
  if (typeof creds === 'string') {
    return vcsResult(`[FAIL] ${creds}`, {
      ...who,
      reason: assemblyUnsupported ? 'credential_assembly_unsupported' : 'credential_assembly_failed',
    });
  }

  // A token that cannot be written is refused here, before anything is sent or changed.
  const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
  for (const field of ['token', 'api_token', 'pat'] as const) {
    const value = resolvedInput[field];
    // A field this provider or mode does not use is no reason.
    if (!value || !Object.values(creds as object).includes(value)) continue;
    const problem = cmds.gitSignInValueProblem(value);
    if (!problem) continue;
    const names = secretsOf.get(field) ?? [];
    const from = names.length > 0 ? ` (secret ${names.map((n) => `"${n}"`).join(', ')})` : '';
    return vcsResult(
      `[FAIL] The value of "${field}"${from} ${problem}. Nothing was sent to the member and nothing was changed. ${names.length > 0 ? 'Store the secret again' : 'Pass the token again'}: only the token itself, in one line.`,
      { ...who, reason: 'credential_assembly_failed' },
    );
  }

  // The cloud secret whose value goes to the member, if one does: a field this
  // provider or mode does not use (a token next to the GitHub App) is none.
  const cloudField = [service.missingCredential?.field, ...cloudFields.keys()]
    .filter((f): f is 'token' | 'api_token' | 'pat' => f !== undefined && cloudFields.has(f))
    .filter((f) => Object.values(creds as object).includes(resolvedInput[f]))
    [0];
  const cloud = cloudField && cloudFields.get(cloudField);
  if (cloud && 'ghLogin' in (creds as object)) (creds as { ghLogin?: unknown }).ghLogin = 'cloud-secret';

  const host = PROVIDER_HOSTS[input.provider];
  const scopeUrl = input.scope_url ?? `https://${host}`;
  // The scope URL is registered for git through the member's dispatch
  // environment (src/services/vcs-git-env.ts), where it must survive several
  // quoting layers unescaped -- refuse anything but a plain URL up front.
  if (!isSafeGitCredentialScope(scopeUrl)) {
    return vcsResult(
      `[FAIL] scope_url "${scopeUrl}" is not a plain scheme://host[:port][/path] URL (no quotes, spaces, '$', '=', '?', '#' or backslashes). Nothing was deployed.`,
      { ...who, reason: 'scope_url_invalid' },
    );
  }

  // Cancel the cleanup timer of THIS label only: every other label this
  // member holds keeps its own timer (src/services/credential-cleanup.ts).
  // With no app to mint from nothing is replaced, so the timer stays too.
  const noApp = service.appNotConfigured?.(creds) ?? null;
  if (!noApp) cancelCredentialCleanup(agent.id, label);

  const strategy = getStrategy(agent);
  const conn = await strategy.testConnection();
  if (!conn.ok) {
    return vcsResult(`[FAIL] ${connectionFailureText(agent.friendlyName, conn)}`,
      { ...who, reason: 'member_offline', scopeUrl });
  }

  if (noApp) {
    return vcsResult(`[FAIL] ${noApp}`, { ...who, reason: 'app_not_configured', scopeUrl });
  }

  let unrestricted = false;
  const exec = async (cmd: string): Promise<string> => {
    const result = await strategy.execCommand(cmd, 15000);
    if (result.code !== 0 && result.stderr) throw new Error(result.stderr);
    if (result.stdout?.includes(GIT_HELPER_UNRESTRICTED)) unrestricted = true;
    return result.stdout;
  };

  // Legacy migration: remove the pre-label, single-file credential helper
  // (`.fleet-git-credential`, no label suffix) left by installs predating
  // labeled credentials.
  //
  // This used to call gitCredentialHelperRemove(host) with NO label, which
  // additionally ran `git config --global --unset-all
  // credential.https://<host>.helper`. That was actively destructive, and
  // scoping the call to `label` would NOT have fixed it: the credential-helper
  // config key is HOST/SCOPE-scoped, not label-scoped (the same fact PR #473
  // turned on), so every variant of that call unsets the registration for
  // whatever credential is currently live on that host. Because this ran
  // unconditionally BEFORE the deploy, any failure in between -- a dropped
  // connection, a GitHub App mint error, a racing second provision for the
  // same member -- left the member with its credential FILE present and fresh
  // but NO git-config registration, which is exactly the state observed
  // repeatedly on fleet-lin-dev1 on 2026-09-11 (git and `bd dolt push` both
  // failing with "could not read Username" while the token on disk was still
  // valid for the better part of an hour).
  //
  // Dropping the config half costs nothing: helpers are no longer registered
  // in any git config file at all (src/services/vcs-git-env.ts). The FILE
  // removal is kept so a pre-label install does not keep an orphaned,
  // still-valid token on disk -- the security wart PR #473 called out.
  try {
    await exec(cmds.gitCredentialHelperRemoveLegacyFile());
  } catch { /* best-effort */ }

  // What this label held before this provision (read fresh: a concurrent
  // provision of another label must not be lost). Provisioning a NEW label
  // never touches another label's credential -- a member can hold several
  // labels at once (src/services/vcs-credential-record.ts).
  const previous = getVcsCredentials(getAgent(agent.id) ?? agent)[label];
  // A pre-label (unlabeled) entry: recording this label replaces it in the
  // record, so its global key is migrated below like a labeled legacy one.
  const unlabeled = listVcsCredentials(getAgent(agent.id) ?? agent).find(e => e.label === undefined);

  const cloudSecret = cloud ? {
    id: cloud.id, name: cloud.name, valueVersion: cloud.valueVersion, workspaceId: cloud.workspaceId, deviceId: cloud.deviceId,
    ...(cloud.expiresAt !== null ? { expiresAt: cloud.expiresAt } : {}),
  } : undefined;
  // A sign-in from a cloud secret is known before its file is written, marked
  // for removal until it is complete: a failure or a crash leaves no file that
  // nobody takes back. The same over a sign-in from another cloud secret. One
  // made by hand, from a local secret or by the App stays recorded, with a note:
  // its file is only ever touched when it is found to hold the cloud value.
  const announced = cloudSecret !== undefined && (previous === undefined || (previous.cloudSecret !== undefined && previous.cloudSecret.id !== cloudSecret.id));
  if (announced) {
    recordVcsCredential(agent.id, label, {
      provider: input.provider, scopeUrl, memberScoped: true,
      cloudSecret: { ...cloudSecret, removal: { why: 'incomplete', since: new Date().toISOString() } },
    });
  }

  // The other way round: a sign-in made from a cloud secret is taken away, file
  // and record, right before the new one is written. So what the new one leaves
  // is never taken for a cloud one, and a token that cannot be minted changes nothing.
  let takeAway = cloudSecret === undefined && previous?.cloudSecret !== undefined;
  let tookAway = false;
  const deployExec = async (cmd: string): Promise<string> => {
    if (takeAway) {
      if (!await removeCloudSignInFile(agent, { provider: previous!.provider, label, scopeUrl: previous!.scopeUrl, memberScoped: true }, cmds, exec)) {
        throw new Error('the sign-in of this label was made from a cloud secret, and its file could not be removed from the member (another program may hold it). Nothing was changed. Try again.');
      }
      takeAway = false;
      tookAway = true;
      forgetVcsCredential(agent.id, label);
    }
    try {
      return await exec(cmd);
    } catch (err: any) {
      if (!tookAway) throw err;
      throw new Error(`${String(err.message).trim().replace(GIT_HELPER_EARLIER_KEPT, '')}. The earlier sign-in of this label, made from a cloud secret, is already removed: there is none now. Try again.`);
    }
  };

  let deployResult;
  try {
    if (cloudSecret && previous && !previous.cloudSecret) {
      const unsettled = { provider: input.provider, scopeUrl, cloudSecret, digest: encryptPassword(sha256Hex(resolvedInput[cloudField!]!)), since: new Date().toISOString() };
      changeVcsRecord(agent.id, label, (r) => ({ ...r, unsettled }));
    }
    deployResult = await service.deploy(agent, cmds, deployExec, creds, label, scopeUrl);
  } catch (err: any) {
    return vcsResult(`[FAIL] Failed to deploy ${input.provider} credentials on "${agent.friendlyName}": ${err.message}`,
      { ...who, reason: 'deploy_threw', scopeUrl });
  }

  if (!deployResult.success) {
    return vcsResult(`[FAIL] ${deployResult.message}`, { ...who, reason: 'deploy_failed', scopeUrl });
  }

  // Persist VCS provider, token expiry, and the exact label/scopeUrl this
  // deploy used, so a later cleanup timer (credential-cleanup.ts) revokes the
  // SAME credential-helper file/config-key pair, not an unlabeled/default-host
  // guess that could clobber a different, still-valid credential.
  // The record is per label: every other label this member holds is kept.
  // memberScoped: the helper is this member's own file, registered for git
  // through the dispatch environment rather than any git config file.
  // A token from a live secret: the record keeps the NAME and when to replace it (never the value).
  const liveField = ([...liveFields.keys()] as ('token' | 'api_token' | 'pat')[])
    .find((f) => Object.values(creds as object).includes(resolvedInput[f]));
  const live = liveField ? liveFields.get(liveField) : undefined;
  const expiresAt = live?.expiresAt ?? deployResult.metadata?.expiresAt;
  const liveInputs: Record<string, unknown> = { ...input };
  for (const k of ['token', 'api_token', 'pat', 'pat_expires_at', 'member_id', 'member_name', 'non_interactive']) delete liveInputs[k];
  const fresh = recordVcsCredential(agent.id, label, {
    provider: input.provider,
    scopeUrl,
    ...(expiresAt ? { expiresAt } : {}),
    memberScoped: true,
    // Names only (never values): which secrets back this git credential.
    ...(secretNames.size > 0 ? { secretNames: [...secretNames].sort() } : {}),
    ...(cloudSecret ? { cloudSecret } : {}),
    ...(live && liveField ? { liveSecret: { name: live.name, field: liveField, refreshAt: live.refreshAt, digest: liveTokenDigest(resolvedInput[liveField]!), inputs: liveInputs } } : {}),
  }) ?? agent;
  stopLiveVcsRenewal(agent.id, label);
  // A dispatch that runs already gets its renewal timer for this label now.
  if (live && liveField) noteLiveVcsSignIn(agent.id, label, resolvedInput[liveField]!);
  // The device-level git-backing set outlives this label (revoke, member removal).
  // Never fails provisioning; silent unless cloud device sync runs here.
  tryRememberGitSecretNames([...secretNames], (msg) => logWarn('provision_vcs_auth', msg, agent));

  // Migration of a LEGACY entry this label held (a release that wrote the
  // shared per-OS-user file and the global git config key): only now, after
  // the new helper is in place and recorded, so a failure above never leaves
  // the member with no working registration (the 2026-09-11 failure mode).
  // revokeVcsCredential removes the legacy file and global key only when no
  // other member runs as the same user on the same host -- it is shared by
  // all of them. legacyOnly: the per-member file of this label is the one
  // the deploy above just wrote, so it must never be removed here. A previous
  // member-scoped entry needs nothing: the same file was just overwritten and
  // its registration comes from the record.
  // The outcome is reported loudly (text + legacyGlobalHelper): a removed
  // global value changes what git OUTSIDE fleet dispatches authenticates with.
  let legacyGlobalHelper: LegacyGlobalHelperOutcome | null = null;
  const legacyEntry = previous && !previous.memberScoped
    ? { label, provider: previous.provider, scopeUrl: previous.scopeUrl }
    : unlabeled;
  if (legacyEntry) {
    const legacyScope = legacyEntry.scopeUrl ?? `https://${PROVIDER_HOSTS[legacyEntry.provider]}`;
    try {
      const r = await revokeVcsCredential(agent, legacyEntry, cmds, exec, { legacyOnly: true });
      legacyGlobalHelper = legacyGlobalHelperOutcome(legacyScope, r);
    } catch (err: any) {
      legacyGlobalHelper = {
        scopeUrl: legacyScope, outcome: 'failed', removedValues: 0, keptValues: 0, keptForMember: null,
        notice: `[WARN] Upgrade: the cleanup of fleet's legacy global git credential helper for ${legacyScope} failed (${err?.message ?? err}); the global git config was left as it was.`,
      };
    }
  }

  // Schedule auto-cleanup of this label when its token expires
  scheduleCredentialCleanup(agent.id, label, expiresAt);

  // Best-effort connectivity test
  let connectivity: VcsDeployResult;
  // git in the connectivity check finds the new helper the same way every
  // dispatch does: through the member's git credential environment.
  const gitEnv = vcsGitEnvPrefix(fresh, cmds);
  const execWithGitEnv = (cmd: string) => exec(gitEnv + cmd);
  try {
    connectivity = await service.testConnectivity(agent, execWithGitEnv, scopeUrl, creds);
  } catch {
    connectivity = { success: false, message: 'connectivity test threw' };
  }

  touchAgent(agent.id);
  logLine('provision_vcs_auth', `provider=${input.provider}`, agent);

  const filteredMetadata = filterProviderMetadata(deployResult.metadata);
  const meta = filteredMetadata
    ? Object.entries(filteredMetadata).map(([k, v]) => `  ${k}: ${v}`).join('\n')
    : '';

  // Check if the just-deployed token is already near expiry. `agent` was
  // resolved before the updateAgent() call above, so its own vcsProvider may
  // still be stale/absent (e.g. a member's first-ever azure-devops
  // provision) -- pass input.provider explicitly rather than relying on
  // `agent.vcsProvider` reflecting the write that just happened.
  const expiryWarning = deployResult.metadata?.expiresAt
    ? checkVcsTokenExpiry({ ...agent, vcsProvider: input.provider, vcsTokenExpiresAt: deployResult.metadata.expiresAt })
    : null;

  // apra-fleet-5co8.43: a skipped connectivity check must never read as a
  // verified credential just because `success` is also true on that result
  // -- branch on the machine-detectable `skipped` field (never string-match
  // `message`), kept generic here (no provider special-casing) since
  // `skipped` lives on the shared VcsDeployResult contract every provider's
  // testConnectivity() returns.
  const verificationLine = connectivity.skipped
    ? `[SKIP] Skipped: ${connectivity.message}`
    : connectivity.success
      ? connectivity.message
      : `[WARN] ${connectivity.message}`;

  // The credential IS deployed on all three branches below -- ok stays true
  // and `reason` distinguishes verified / unverified / not-checked, which is
  // exactly the distinction apra-fleet-5co8.43 established must never be
  // inferred from the message text.
  const reason: ProvisionVcsAuthReason = connectivity.skipped
    ? 'deployed_verification_skipped'
    : connectivity.success
      ? 'ok'
      : 'deployed_unverified';

  return vcsResult(
    `[OK] ${deployResult.message} on "${agent.friendlyName}"\n`
    + (meta ? meta + '\n' : '')
    + `  Verification: ${verificationLine}`
    + (expiryWarning ? `\n  ${expiryWarning}` : '')
    + (unrestricted ? `\n  [WARN] On this member ${UNRESTRICTED_SIGN_IN_TEXT}` : '')
    + (legacyNames.length > 0 ? `\n${legacyTokenWarning(legacyNames)}` : '')
    + (legacyGlobalHelper?.notice ? `\n  ${legacyGlobalHelper.notice}` : ''),
    {
      ...who,
      reason,
      scopeUrl,
      legacyGlobalHelper,
      expiresAt: live?.expiresAt ?? deployResult.metadata?.expiresAt ?? null,
      verified: !connectivity.skipped && connectivity.success === true,
      verificationSkipped: connectivity.skipped === true,
      verificationReason: connectivity.skipped ? null : (connectivity.reason ?? null),
      metadata: filteredMetadata,
      expiryWarning: expiryWarning ?? null,
      fileWarning: unrestricted ? UNRESTRICTED_SIGN_IN_TEXT : null,
    },
  );
}
