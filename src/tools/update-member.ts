import { secretInstruction, suggestedSecretName } from '../services/secret-instruction.js';
import { z } from 'zod';
import { updateAgent as updateInRegistry, hasDuplicateFolder } from '../services/registry.js';
import { encryptPassword } from '../utils/crypto.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { resolveCommandSecret } from '../services/live-secret-cache.js';
import { credentialResolve, isLiveSecret, type CredentialMeta } from '../services/credential-store.js';
import { cloudSignInsBeforeMove } from '../services/vcs-cloud-sign-in-removal.js';
import { noteCloudSecretCopy } from '../services/cloud-secret-gate.js';
import { isValidIcon, resolveIcon, DEFAULT_ICON } from '../services/icons.js';
import { writeStatusline } from '../services/statusline.js';
import { logLine, logWarn } from '../utils/log-helpers.js';
import { findSecretTokens, legacyTokenWarning } from '../services/secret-token.js';
import { invalidatePreflightCache } from '../services/preflight-check.js';
import type { Agent } from '../types.js';
import { CURATED_CHEAP_MODELS, CURATED_STANDARD_MODELS, CURATED_PREMIUM_MODELS } from '../cli/config.js';
import { validateOpenCodeModelTiers } from '../utils/opencode-model-validation.js';
import { validateProviderModelTiers } from '../services/provider-models.js';
import { getProvider } from '../providers/index.js';
import { provisionAgents, remoteAgentsDir } from '../services/agent-provisioner.js';
import { recheckProjectAgentShadows, invalidateProjectAgentShadowCache } from '../services/agent-shadow.js';
import { getStrategy } from '../services/strategy.js';
import { seedWorkspaceTrust } from '../utils/workspace-trust.js';
import { ensureAgyProject } from '../services/agy-project.js';
import { beadsStatusNote, refreshMemberFleetMcp, getMemberFleetMcpDeps, fleetInstallWarning } from '../services/member-fleet-install.js';
import { composePermissions, removeComposedMemberConfig, missingClaudeAllowRules } from './compose-permissions.js';
import { memberMcpAllowRules } from '../services/member-config-io.js';
import { isFullyQualifiedPath, workFolderNotAbsoluteError } from '../utils/work-folder-validation.js';
import { servedTiersNote } from '../services/model-tier-resolution.js';

export const updateMemberSchema = z.object({
  ...memberIdentifier,
  friendly_name: z.string()
    .min(1).max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Only letters, numbers, dots, dashes, and underscores')
    .optional()
    .describe('New friendly name'),
  host: z.string()
    .regex(/^[^<>\n\r]+$/, 'host must not contain angle brackets or newlines')
    .optional()
    .describe('New host (remote members only)'),
  port: z.number().optional().describe('New SSH port (remote members only)'),
  username: z.string().optional().describe('New SSH username (remote members only)'),
  auth_type: z.enum(['password', 'key']).optional().describe('New auth method (remote members only)'),
  password: z.string().optional().describe('New SSH password. Pass it as {{secret.NAME}} (store it first with apra-fleet secret --set NAME): omitting it when one is needed fails at once with that instruction. Supports {{secret.NAME}} token — value is resolved from the credential store before use. A live secret is accepted when it is the whole value: only its name is stored and a token is minted at each connect. A copy of a static secret stays on disk, also when the secret is kept in memory only (a local one stored without persist, or a temporary cloud secret).'),
  rotate_password: z.boolean().optional().describe(
    'Rotate the password of a member already using password auth; needs password (a {{secret.NAME}} token). '
    + 'Without it the call fails at once with the store-it instruction. Ignored if auth_type is not password.'
  ),
  key_path: z.string().optional().describe('Path to SSH private key. Used for both regular SSH connections and cloud instance lifecycle.'),
  work_folder: z.string()
    .regex(/^[^<>\n\r]+$/, 'work_folder must not contain angle brackets or newlines')
    .optional()
    .describe('New working directory on target machine. For non-local (remote/relay) members, must be a fully-qualified/absolute path (e.g. "/home/bella/repo" or "C:\\Users\\bella\\repo") -- "~" and relative paths are rejected, since they are never resolved for a non-local member. A folder may hold at most one LLM member and one LLM-less (llm_provider none) member.'),
  git_access: z.enum(['read', 'push', 'admin', 'issues', 'security', 'full']).optional().describe('Git access level for this member'),
  git_repos: z.array(z.string()).optional().describe('Git repositories this member can access (e.g. ["Apra-Labs/ApraPipes"])'),
  icon: z.string().optional().describe('Override the auto-assigned emoji icon. Use named aliases: blue-circle, green-square, red-circle, etc. (8 colors × 2 shapes: circle, square). Or pass raw emoji.'),
  // Cloud fields
  cloud_region: z.string().optional().describe('AWS region for the cloud instance'),
  cloud_profile: z.string().optional().describe('AWS CLI profile name'),
  cloud_idle_timeout_min: z.number().optional().describe('Minutes of inactivity before auto-stop'),
  cloud_activity_command: z.string().optional().describe('Custom shell command for workload detection. Must output "busy" or "idle". Pass empty string to clear.'),
  llm_provider: z.enum(['claude', 'codex', 'copilot', 'agy', 'opencode']).optional().describe('Change the LLM provider for this member.'),
  model_cheap: z.enum(CURATED_CHEAP_MODELS).optional().describe('Change custom cheap model'),
  model_standard: z.enum(CURATED_STANDARD_MODELS).optional().describe('Change custom standard model'),
  model_premium: z.enum(CURATED_PREMIUM_MODELS).optional().describe('Change custom premium model'),
  model_tiers: z.object({
    cheap: z.string().optional(),
    standard: z.string().optional(),
    premium: z.string().optional(),
  }).optional().describe('Per-member model tier map with free-form model IDs (e.g. "ollama/qwen3-coder:30b"). The tiers you list are the tiers this member serves; a one-entry map serves only that tier (direct dispatches of other tiers resolve to it via the nearest-tier rule: round down first, then up). At least one model required.'),
  unattended: z.preprocess(
    (v) => v === false ? 'false' : v,
    z.enum(['false', 'auto', 'dangerous'])
  ).optional().describe('Permission mode for unattended execution. Pass "false" to reset to interactive prompts; "auto" = auto-approve safe operations (Claude: --permission-mode auto; on a model without auto-mode support, such as Haiku, the dispatch runs acceptEdits instead); "dangerous" = skip all permission checks.'),
  category: z.string().max(64).optional().describe('Group label for this member (e.g. "doers", "reviewers"). Pass empty string to clear.'),
  tags: z.array(z.string().max(64, 'Each tag must be 64 characters or fewer'))
    .max(10, 'At most 10 tags are allowed')
    .optional()
    .describe('Free-form labels for this member (max 10 tags, each max 64 chars). Empty array clears all tags; non-empty array replaces existing tags.'),
  code_intel_provider: z.enum(['codebase-memory', 'gitnexus', 'none']).optional().describe('Change the code-intelligence provider for this member.'),
  unreservable: z.boolean().optional().describe('Mark this member as never exclusively reservable, so it can be shared by more than one sprint at once (e.g. a member filling fleet-sprint\'s shared "backlog" role). reserve/release/force_release become no-op successes and overlap guards skip it.'),
  shell: z.enum(['gitbash', 'pwsh7', 'powershell5']).optional().describe('Override the probed Windows shell for this member (gitbash, pwsh7, or powershell5). Windows members only -- ignored for non-windows members.'),
  vcs_provider: z.enum(['github', 'bitbucket', 'azure-devops', 'none']).optional().describe('Directly set (override) this member\'s VCS provider -- an explicit operator value, never auto-detected. Use this to correct a wrong auto-detect from register_member, or to set the provider for a member with no credentials to provision (so provision_vcs_auth is not required just to record it). Pass "none" to clear it, declaring the member deliberately has no VCS provider.'),
  fleet_install: z.enum(['auto', 'skip', 'replace-full']).optional().describe('Upgrade or skip the member\'s own apra-fleet install. "auto": for a remote member, probe it and install/upgrade apra-fleet when it is missing or older than this orchestrator (build-aware), self-register, write its per-folder apra-fleet MCP entry and verify a MEMBER session, even when nothing else changed; an install/upgrade that ran (or an install that only now became available) also adds the member apra-fleet tool rules to a claude member\'s permission allow-list through compose_permissions grant mode, keeping its role and grants (a NOTICE says so; a failure is a WARNING); local members only get the MEMBER-session probe. An install without the member-install marker (a full install) is never touched by "auto". "replace-full": everything "auto" does, plus an explicit opt-in to REPLACE such a full install with a member install (back up data and fleet.key to a timestamped dir, uninstall with the installed binary, stop the linux fleet-supervisor unit, move data aside, run the current installer in member mode, self-register); refused with no destructive command when the marker probe fails. "skip": no install (a refresh triggered by another change runs with install off). Omit to keep the default: install only on a provider change. The result reports the recoverable fleetMcp status (re-probe with member_detail refresh:true). An install/upgrade/replace requested with fleet_install "auto" or "replace-full" that does not happen (no release for this build, checksum, download or transfer failure, unsupported platform, full install present, a provider that gets no member install -- only claude and opencode members get one, ...) fails the call (isError, reason in the text and structuredContent) after saving the other settings, with a WARNING naming the consequence, the exact reason and OS-correct manual install steps (also in fleetMcp.manualInstall); nothing to install (up to date) is a success. An install implied by a provider change that does not happen stays a WARNING.'),
});

export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;

/** A loud failure: the explicitly requested fleet_install did not happen. The
 *  MCP layer returns it with isError true; the other settings were saved. */
export interface UpdateMemberFailure {
  text: string;
  isError: true;
  structuredContent: Record<string, unknown>;
}

export async function updateMember(input: UpdateMemberInput): Promise<string | UpdateMemberFailure> {
  const existingOrError = resolveMember(input.member_id, input.member_name);
  if (typeof existingOrError === 'string') return existingOrError;
  const existing = existingOrError as Agent;

  // Check for duplicate folder whenever identity fields (host, port, or work_folder) change.
  // For remote members: fire on any identity-field change (host, port, or folder).
  // For local members: fire only on folder change (host/port are not part of local identity).
  const hostChanged = input.host !== undefined && input.host !== existing.host;
  const portChanged = input.port !== undefined && input.port !== existing.port;
  const folderChanged = input.work_folder !== undefined && input.work_folder !== existing.workFolder;

  // SF-17/SF-21: same fully-qualified requirement as register_member -- a
  // non-local member's work_folder is never tilde-resolved or made absolute
  // at runtime, so an update must not be able to introduce the state
  // registration rejects. Guard on `!== 'local'` -- not `=== 'remote'` -- a relay
  // member is not local either, and register_member cannot create one
  // directly, so update_member is the only path that can set its work_folder
  // -- missing it here would silently reopen exactly the bug this closes.
  if (existing.agentType !== 'local' && input.work_folder !== undefined && !isFullyQualifiedPath(input.work_folder)) {
    return workFolderNotAbsoluteError(input.work_folder, 'Member was NOT updated.');
  }

  // Same constraint as register_member: unreservable is reserved for
  // llm_provider: 'none' members. Evaluate the RESULTING state (this update's
  // values where given, else the existing row's), not just this call's inputs
  // in isolation -- either "set unreservable while already claude/codex/etc."
  // or "switch llm_provider away from none while already unreservable" must
  // both be rejected.
  const resultingUnreservable = input.unreservable ?? existing.unreservable ?? false;
  const resultingLlmProvider = input.llm_provider ?? existing.llmProvider ?? 'claude';
  if (resultingUnreservable && resultingLlmProvider !== 'none') {
    return '❌ "unreservable" requires llm_provider: "none" -- it is reserved for plain command-executor members that never receive an agent dispatch. Member was NOT updated.';
  }

  // A change of LLM kind can create a same-kind clash in an unchanged folder,
  // since a folder may hold one LLM member and one LLM-less member.
  const llmKindChanged = ((existing.llmProvider ?? 'claude') === 'none') !== (resultingLlmProvider === 'none');
  const needsUniquenessCheck = existing.agentType === 'remote'
    ? (hostChanged || portChanged || folderChanged || llmKindChanged)
    : (folderChanged || llmKindChanged);

  if (needsUniquenessCheck) {
    const newHost = input.host ?? existing.host;
    const newPort = input.port ?? existing.port;
    const newFolder = input.work_folder ?? existing.workFolder;
    if (hasDuplicateFolder(existing.agentType, newFolder, newHost, newPort, existing.id, resultingLlmProvider)) {
      const scope = existing.agentType === 'local' ? 'this machine' : `host ${newHost}:${newPort}`;
      const kind = resultingLlmProvider === 'none' ? 'LLM-less' : 'LLM';
      return `❌ Another ${kind} member already uses folder "${newFolder}" on ${scope} (a folder may hold one LLM member and one LLM-less member). Update rejected.`;
    }
  }

  // Resolve named alias (e.g. "blue-circle" → "🔵") before validation
  const resolvedIcon = input.icon !== undefined ? resolveIcon(input.icon) : undefined;

  // Validate icon if provided
  if (resolvedIcon !== undefined && !isValidIcon(resolvedIcon)) {
    return `❌ Invalid icon "${input.icon}". Use a named alias (e.g., blue-circle, red-square, green-square) or a valid emoji.`;
  }

  // Resolve {{secret.NAME}} / legacy {{secure.NAME}} tokens in password field
  let resolvedPassword = input.password;
  let passwordLegacyNames: string[] = [];
  let passwordFromCloud: CredentialMeta['cloud'];
  let livePasswordSecret: string | undefined;
  if (resolvedPassword) {
    const tokens = findSecretTokens(resolvedPassword);
    let resolved = resolvedPassword;
    const tokenNames = new Set(tokens.map((t) => t.name));
    passwordLegacyNames = tokens.filter((t) => t.legacy).map((t) => t.name);
    for (const name of tokenNames) {
      if (isLiveSecret(name)) {
        // Resolved per use: only the NAME is stored, and every connect mints.
        if (tokens.length !== 1 || tokens[0].raw !== input.password) {
          return { text: `[FAIL] '${name}' is a live secret: in the password field it must be the whole value, {{secret.${name}}} and nothing else, because only its name is stored. Member was NOT updated.`, isError: true, structuredContent: { error: 'secret_variable_denied' } };
        }
        const live = await resolveCommandSecret(name, existing.friendlyName);
        if (live && 'failed' in live) return { text: `[FAIL] E-LIVE-SECRET: ${live.failed} Member was NOT updated.`, isError: true, structuredContent: { error: 'E-LIVE-SECRET' } };
        if (live && 'denied' in live) return { text: `[FAIL] ${live.denied} Member was NOT updated.`, isError: true, structuredContent: { error: 'secret_variable_denied' } };
        livePasswordSecret = name;
        continue;
      }
      const entry = credentialResolve(name, existing.friendlyName);
      if (!entry) return `❌ ${secretInstruction(name)} Member was NOT updated.`;
      if ('denied' in entry) return { text: `[FAIL] ${entry.denied} Member was NOT updated.`, isError: true, structuredContent: { error: 'secret_variable_denied' } };
      if ('expired' in entry) return `❌ ${entry.expired} Member was NOT updated.`;
      passwordFromCloud ??= entry.meta.cloud;
      resolved = resolved.replaceAll(`{{secret.${name}}}`, () => entry.plaintext);
      resolved = resolved.replaceAll(`{{secure.${name}}}`, () => entry.plaintext); // legacy spelling
    }
    resolvedPassword = livePasswordSecret ? undefined : resolved;
    if (passwordLegacyNames.length > 0) {
      logWarn('update_member', legacyTokenWarning(passwordLegacyNames), { id: existing.id, friendlyName: existing.friendlyName });
    }
  }

  // Out-of-band password collection:
  // - switchingToPassword: changing from key → password auth without inline password
  // - rotatingPassword: explicit secure rotation on a member already using password auth
  let preEncryptedPassword: string | undefined;
  const switchingToPassword = input.auth_type === 'password' && existing.authType !== 'password';
  const rotatingPassword = !!input.rotate_password && existing.authType === 'password';
  if ((switchingToPassword || rotatingPassword) && !resolvedPassword && !livePasswordSecret && existing.agentType === 'remote') {
    return { text: `[FAIL] ${secretInstruction(suggestedSecretName(existing.friendlyName, 'ssh_password'))} Pass it as password. Member was NOT updated.`, isError: true, structuredContent: { error: 'secret_variable_not_found' } };
  }

  const updates: Record<string, unknown> = {};
  const warnings: string[] = [];
  if (passwordLegacyNames.length > 0) warnings.push(legacyTokenWarning(passwordLegacyNames));

  // --- model_tiers normalization ---
  if (input.model_tiers !== undefined) {
    const values = Object.values(input.model_tiers).filter(Boolean) as string[];
    if (values.length === 0) {
      return '[-] model_tiers was provided but contains no models. Supply at least one model. Member was NOT updated.';
    }
    // Stored as declared: the keys present are the tiers this member serves
    // (fleet-sprint routes by them). Never fill missing tiers here.
    const normalizedModelTiers: { cheap?: string; standard?: string; premium?: string } = { ...input.model_tiers };
    updates.modelTiers = normalizedModelTiers;

    // --- Validate opencode model_tiers against available models ---
    if (updates.modelTiers) {
      const effectiveProvider = (input.llm_provider ?? existing.llmProvider ?? 'claude');
      if (effectiveProvider === 'opencode') {
        const { warnings: tierWarnings } = await validateOpenCodeModelTiers(
          existing,
          updates.modelTiers as { cheap?: string; standard?: string; premium?: string },
        );
        warnings.push(...tierWarnings);
      } else {
        // Providers whose CLI lists its models (agy), run over the member's
        // current connection (later fields of this update are not applied yet).
        const provider = getProvider(effectiveProvider);
        if (provider.listModelsArgs) {
          const { warnings: tierWarnings } = await validateProviderModelTiers(
            { ...existing, ...updates } as Agent,
            provider,
            updates.modelTiers as { cheap?: string; standard?: string; premium?: string },
          );
          warnings.push(...tierWarnings);
        }
      }
    }
  }

  if (resolvedIcon) updates.icon = resolvedIcon;
  if (input.friendly_name) updates.friendlyName = input.friendly_name;
  if (input.llm_provider !== undefined) updates.llmProvider = input.llm_provider;
  if (input.category !== undefined) updates.category = input.category.trim() || undefined;
  if (input.tags !== undefined) updates.tags = input.tags.length === 0 ? undefined : input.tags;
  if (input.code_intel_provider !== undefined) updates.codeIntelProvider = input.code_intel_provider;
  if (input.unreservable !== undefined) updates.unreservable = input.unreservable;
  if (input.shell !== undefined) updates.shell = input.shell;
  // Explicit operator override -- never auto-detected (that only happens in
  // register_member). 'none' clears vcsProvider, matching how register_member
  // records it (Agent.vcsProvider has no 'none' member -- see src/types.ts).
  if (input.vcs_provider !== undefined) {
    updates.vcsProvider = input.vcs_provider === 'none' ? undefined : input.vcs_provider;
  }
  if (input.model_cheap !== undefined) updates.modelCheap = input.model_cheap;
  if (input.model_standard !== undefined) updates.modelStandard = input.model_standard;
  if (input.model_premium !== undefined) updates.modelPremium = input.model_premium;
  if (input.unattended !== undefined) updates.unattended = input.unattended === 'false' ? false : input.unattended;
  if (input.host) updates.host = input.host;
  if (input.port) updates.port = input.port;
  if (input.username) updates.username = input.username;
  if (input.auth_type) updates.authType = input.auth_type;
  // A member never holds both a live password name and a stored password.
  if (livePasswordSecret) {
    updates.passwordSecret = livePasswordSecret;
    updates.encryptedPassword = undefined;
  } else if (preEncryptedPassword) {
    updates.encryptedPassword = preEncryptedPassword;
    updates.passwordSecret = undefined;
  } else if (resolvedPassword) {
    updates.encryptedPassword = encryptPassword(resolvedPassword);
    updates.passwordSecret = undefined;
  } else if (input.auth_type === 'key') {
    updates.passwordSecret = undefined;
  }
  if (input.key_path) updates.keyPath = input.key_path;
  if (input.work_folder) updates.workFolder = input.work_folder;
  if (input.git_access) updates.gitAccess = input.git_access;
  if (input.git_repos) updates.gitRepos = input.git_repos;

  // Cloud field updates: merge into existing cloud config
  const cloudFields = ['cloud_region', 'cloud_profile', 'cloud_idle_timeout_min', 'cloud_activity_command'] as const;
  const passedCloudFields = cloudFields.filter(f => input[f] !== undefined);

  if (passedCloudFields.length > 0) {
    if (existing.cloud) {
      const updatedCloud = { ...existing.cloud };
      if (input.cloud_region) updatedCloud.region = input.cloud_region;
      if (input.cloud_profile !== undefined) updatedCloud.profile = input.cloud_profile || undefined;
      if (input.cloud_idle_timeout_min) updatedCloud.idleTimeoutMin = input.cloud_idle_timeout_min;
      if (input.cloud_activity_command !== undefined) {
        updatedCloud.activityCommand = input.cloud_activity_command || undefined;
      }
      updates.cloud = updatedCloud;
    } else {
      warnings.push(`Warning: cloud fields (${passedCloudFields.join(', ')}) are ignored for non-cloud members.`);
    }
  }

  // Switching a member TO agy: create (or re-verify) its own agy project
  // before recording the switch, so an agy member always has a bindable
  // --project id. Evaluated on the resulting member (new host/folder/shell).
  if (input.llm_provider === 'agy' && (existing.llmProvider ?? 'claude') !== 'agy') {
    const preview: Agent = { ...existing, ...updates };
    try {
      const ensured = await ensureAgyProject(preview, { persist: false });
      updates.agyProjectId = ensured.projectId;
      if (ensured.modelWarning) warnings.push(ensured.modelWarning);
    } catch (e: any) {
      return `ERROR: could not create the agy project for "${existing.friendlyName}": ${e?.message ?? String(e)}\nMember was NOT updated.`;
    }
  }

  if (existing.agentType === 'remote' && (hostChanged || portChanged || (!!input.username && input.username !== existing.username))) {
    warnings.push(...await cloudSignInsBeforeMove(existing, { ...existing, ...updates }));
  }

  const updated = updateInRegistry(existing.id, updates);
  if (updated && updates.encryptedPassword) noteCloudSecretCopy(preEncryptedPassword ? undefined : passwordFromCloud, 'ssh-password', existing.id);
  if (!updated) {
    return `Failed to update member "${existing.id}".`;
  }
  logLine('update_member', `id=${updated.id} name=${updated.friendlyName}`, updated);
  writeStatusline();

  // Invalidate preflight cache when connection or credential identity changes
  const identityChanged = hostChanged || portChanged ||
    input.username !== undefined ||
    input.auth_type !== undefined || resolvedPassword !== undefined || livePasswordSecret !== undefined ||
    preEncryptedPassword !== undefined || input.key_path !== undefined ||
    input.llm_provider !== undefined;
  if (identityChanged) {
    invalidatePreflightCache(existing.id);
  }

  // --- Re-provision role-agent files for remote members ---
  // Cheap (one probe round trip when up to date); also doubles as the manual retry
  // path when a prior registration/update left agent files stale or unprovisioned.
  // Does NOT start a stopped cloud member -- testConnection() failure just skips.
  // Short-circuits before the connectivity check for providers with no agents dir
  // (codex, copilot) -- no point spending a real SSH round trip just to skip.
  let agentProvisionResult: { pushed: string[]; skippedReason?: string; warning?: string } | undefined;
  if (updated.agentType === 'remote' && remoteAgentsDir(updated.llmProvider ?? 'claude') !== null) {
    const strategy = getStrategy(updated);
    const conn = await strategy.testConnection();
    if (!conn.ok) {
      warnings.push(`Could not reach member -- agent files not re-provisioned: ${conn.error ?? 'connection failed'}`);
    } else {
      agentProvisionResult = await provisionAgents(updated);
      if (agentProvisionResult.warning) warnings.push(agentProvisionResult.warning);

      // apra-fleet-eft.40.2: seed Claude workspace trust now that we know the member
      // is reachable (reuses the same connectivity check -- no extra round trip
      // when unreachable). Best-effort/non-fatal; non-Claude providers no-op.
      await seedWorkspaceTrust(updated, strategy, 'update_member');
    }
  } else if (updated.agentType !== 'remote') {
    // Local members have no connectivity concept -- always attempt (best-effort/non-fatal).
    await seedWorkspaceTrust(updated, undefined, 'update_member');
  }

  // Provider switch OR work-folder move: remove exactly what
  // compose_permissions wrote for the member as it was BEFORE this update (old
  // provider, old folder/host -- its permission files, its per-folder
  // apra-fleet MCP entry and the exclude lines), then re-compose for the
  // member as it is now, so the new folder gets its ?member= entry at once
  // (until then a session there would see the FULL user-scope entry) and the
  // old folder is left with no stale member entry. Skipped entirely when
  // neither the provider nor the work folder changed.
  const oldProvider = existing.llmProvider ?? 'claude';
  const newProvider = updated.llmProvider ?? 'claude';
  const providerChanged = oldProvider !== newProvider;
  const workFolderMoved = updated.workFolder !== existing.workFolder;
  if (providerChanged || workFolderMoved) {
    const why = providerChanged
      ? `Provider switch ${oldProvider} -> ${newProvider}`
      : `Work folder move ${existing.workFolder} -> ${updated.workFolder}`;
    const oldWhat = providerChanged ? `the old ${oldProvider} config` : `the config in the old work folder`;
    try {
      const removed = await removeComposedMemberConfig(existing);
      logLine('update_member', `${why}: removed old config (${removed.join('; ') || 'nothing to remove'})`, updated);
    } catch (e: any) {
      warnings.push(`${why}: could not remove ${oldWhat}: ${e?.message ?? String(e)}`);
    }
    let composeResult: string;
    try {
      composeResult = await composePermissions({ member_id: updated.id, role: 'doer', tags: updated.tags });
    } catch (e: any) {
      composeResult = `compose_permissions threw: ${e?.message ?? String(e)}`;
    }
    if (!composeResult.startsWith('\u2705')) {
      const asciiDetail = composeResult.replace(/^[^\x00-\x7F]+\s*/, '');
      warnings.push(providerChanged
        ? `ERROR: provider switched to ${newProvider} but compose_permissions failed -- the member has no ${newProvider} permission/MCP config: ${asciiDetail}`
        : `ERROR: work folder moved to ${updated.workFolder} but compose_permissions failed -- the new folder has no member permission/MCP config: ${asciiDetail}`);
    }
  }

  // fleetMcp: a provider change re-runs the member install with --llm <new
  // provider>; a name or work-folder change re-runs `register-member --id` on
  // the member's own install. Best-effort: the update itself already succeeded
  // and the outcome is a recorded, recoverable status (apra-fleet-b4g.56).
  const nameChanged = updated.friendlyName !== existing.friendlyName;
  let fleetMcpLine: string | undefined;
  // Set when an explicitly requested fleet_install ("auto"/"replace-full") on
  // a remote member did not happen: the call then fails loudly (isError).
  let installNotDone: { reason: string; detail?: string; fleetMcp?: unknown } | undefined;
  // "replace-full" is "auto" plus the opt-in full-install replacement.
  const fleetInstallAuto = input.fleet_install === 'auto' || input.fleet_install === 'replace-full';
  if (providerChanged || nameChanged || workFolderMoved || fleetInstallAuto) {
    try {
      // 'skip' disables the install; 'auto' installs a remote member (upgrading
      // only when missing/older); omitted keeps the provider-change-only default.
      const install = input.fleet_install === 'skip'
        ? false
        : (providerChanged || fleetInstallAuto) && updated.agentType !== 'local';
      const status = await refreshMemberFleetMcp(updated, getMemberFleetMcpDeps(), {
        install,
        forceInstall: providerChanged && input.fleet_install !== 'skip',
        // An install also (re)writes the per-folder MCP entry before it is
        // checked, so one fleet_install:"auto" call ends at fleetMcp=available.
        writeMcpEntry: install,
        replaceFull: install && input.fleet_install === 'replace-full',
      });
      fleetMcpLine = status.state === 'available'
        ? `available${status.version ? ` (apra-fleet ${status.version})` : ''}${(status.installFailure || status.replacedFullInstall) && status.detail ? ` -- ${status.installFailure ? 'warning: ' : ''}${status.detail}` : ''}`
        : `unavailable (${status.reason ?? 'unknown'})${status.detail ? ` -- ${status.detail}` : ''}`;
      fleetMcpLine += beadsStatusNote(status);
      // A requested install that did not happen is a WARNING with the
      // consequence, reason and manual steps (manualInstall is set exactly
      // then). An explicit fleet_install request additionally fails the call
      // (isError); an implicit one (provider change) keeps the update a success.
      const installWarning = fleetInstallWarning(updated.friendlyName, status);
      if (installWarning) {
        fleetMcpLine += installWarning.startsWith('NOTICE') ? ' (see NOTICE below)' : ' (see WARNING below)';
        warnings.unshift(installWarning);
      }
      if (install && fleetInstallAuto && (status.manualInstall || status.reason === 'home-unresolved')) {
        installNotDone = {
          reason: status.installFailure?.reason ?? status.reason ?? 'unknown',
          detail: status.installFailure?.detail ?? status.detail,
          fleetMcp: status,
        };
      } else if (install && fleetInstallAuto && (status.reason === 'provider-unsupported' || status.reason === 'no-per-project-mcp')) {
        // The provider gets no member install at all, so the explicit request
        // was not carried out: fail it rather than report a silent success.
        installNotDone = {
          reason: status.reason,
          detail: `${status.detail ? `${status.detail}; ` : ''}fleet makes a member apra-fleet install only for llm_provider "claude" or "opencode", and this member's provider is "${updated.llmProvider ?? 'claude'}"`,
          fleetMcp: status,
        };
      }
      // A fresh install/upgrade/replace -- or an install that only now became
      // usable (e.g. a failed autostart fixed by `apra-fleet start`) -- can
      // serve member tools a claude member's allow list does not grant yet
      // (opencode keeps no client-side tool list; agy/codex/copilot get no
      // member install here). Grant mode ADDS the member tool rules to the
      // existing allow list, so the member's role and reactive grants are kept.
      // Skipped when the provider or folder block above already composed.
      // Also runs whenever the install is available, not only on a recorded
      // transition: a member_detail refresh between `apra-fleet start` and
      // this update already recorded available. The grant is skipped (no
      // NOTICE, no file rewrite) when the allow list already has every rule.
      const mayNeedMemberRules = status.fleetInstalledAt !== existing.fleetMcp?.fleetInstalledAt
        || !!status.replacedFullInstall
        || status.state === 'available';
      if (install && mayNeedMemberRules && !providerChanged && !workFolderMoved && (updated.llmProvider ?? 'claude') === 'claude'
        && (await missingClaudeAllowRules(updated, memberMcpAllowRules())).length > 0) {
        let recompose: string;
        try {
          recompose = await composePermissions({ member_id: updated.id, role: 'doer', tags: updated.tags, grant: memberMcpAllowRules() });
        } catch (e: any) {
          recompose = `compose_permissions threw: ${e?.message ?? String(e)}`;
        }
        if (!recompose.startsWith('\u2705')) {
          const asciiDetail = recompose.replace(/^[^\x00-\x7F]+\s*/, '');
          warnings.push(`WARNING: apra-fleet was installed/upgraded on the member but compose_permissions failed -- its permission allow-list was not refreshed, so its LLM may refuse fleet tools the new install serves. Retry with compose_permissions {member_id, role}: ${asciiDetail}`);
        } else {
          warnings.push('NOTICE: the member apra-fleet tool rules were added to its permission allow-list (existing rules and grants kept).');
        }
      }
    } catch (e: any) {
      fleetMcpLine = `unavailable (probe-failed) -- ${e?.message ?? String(e)}`;
      if (fleetInstallAuto && updated.agentType !== 'local') {
        installNotDone = { reason: 'probe-failed', detail: e?.message ?? String(e) };
      }
    }
  }

  // Re-check project-level agent files that would shadow the managed role set
  // (the work folder or provider may have changed). The dispatch-time cache is
  // always invalidated; the check itself runs only when the member is reachable
  // (local members always). Never throws.
  invalidateProjectAgentShadowCache(updated.id);
  const shadowReachable = updated.agentType !== 'remote' || agentProvisionResult !== undefined
    || remoteAgentsDir(updated.llmProvider ?? 'claude') === null;
  if (shadowReachable) {
    const shadowWarning = await recheckProjectAgentShadows(updated);
    if (shadowWarning) warnings.push(shadowWarning);
  }

  let result = installNotDone
    ? `ERROR: fleet_install "${input.fleet_install}" did not happen on member "${updated.friendlyName}": ${installNotDone.reason}${installNotDone.detail ? ` -- ${installNotDone.detail}` : ''}\n` +
      `The member's other settings were saved; its apra-fleet install was not installed/upgraded/replaced. Fix the reason (details below), then retry update_member with fleet_install "${input.fleet_install}".\n\n`
    : `✅ Member "${updated.friendlyName}" updated.\n\n`;
  result += `  Icon:    ${updated.icon ?? DEFAULT_ICON}\n`;
  result += `  ID:      ${updated.id}\n`;
  result += `  Name:    ${updated.friendlyName}\n`;
  result += `  Type:    ${updated.agentType}\n`;
  if (updated.agentType === 'remote') {
    result += `  Host:    ${updated.host}:${updated.port}\n`;
  }
  result += `  Folder:  ${updated.workFolder}\n`;
  if (updated.authType) {
    result += `  Auth:    ${updated.authType}\n`;
  }
  result += `  Provider: ${updated.llmProvider ?? 'claude'}\n`;
  if (updated.llmProvider === 'agy' && updated.agyProjectId) {
    result += `  AGY project: ${updated.agyProjectId}\n`;
  }
  if (input.vcs_provider !== undefined) {
    result += `  VCS Provider: ${updated.vcsProvider ?? 'none'}\n`;
  }
  if (updated.modelCheap) result += `  Model Cheap: ${updated.modelCheap}\n`;
  if (updated.modelStandard) result += `  Model Standard: ${updated.modelStandard}\n`;
  if (updated.modelPremium) result += `  Model Premium: ${updated.modelPremium}\n`;
  if (agentProvisionResult) {
    if (agentProvisionResult.skippedReason) {
      result += `  Agents:  skipped (${agentProvisionResult.skippedReason})\n`;
    } else if (agentProvisionResult.pushed.length > 0) {
      result += `  Agents:  ${agentProvisionResult.pushed.length} file(s) provisioned\n`;
    } else {
      result += `  Agents:  up to date\n`;
    }
  }
  if (updated.modelTiers) {
    const mt = updated.modelTiers;
    result += `  Model Tiers: cheap=${mt.cheap ?? '-'} standard=${mt.standard ?? '-'} premium=${mt.premium ?? '-'}\n`;
    result += servedTiersNote(mt);
  }
  if (fleetMcpLine) result += `  fleetMcp: ${fleetMcpLine}\n`;

  if (warnings.length > 0) {
    result += '\n';
    for (const w of warnings) {
      result += `⚠️ ${w}\n`;
    }
  }

  if (installNotDone) {
    return {
      text: result,
      isError: true,
      structuredContent: {
        error: 'fleet-install-not-done',
        fleet_install: input.fleet_install,
        reason: installNotDone.reason,
        ...(installNotDone.detail ? { detail: installNotDone.detail } : {}),
        memberUpdated: true,
        memberId: updated.id,
        ...(installNotDone.fleetMcp ? { fleetMcp: installNotDone.fleetMcp } : {}),
      },
    };
  }
  return result;
}
